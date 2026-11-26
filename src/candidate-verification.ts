/** Candidate-bound regression evidence producer. */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { verifyArtifactContent } from "./release-integrity.js";
import { readBuildIdentity } from "./runtime-identity.js";
import { writeTestReportEvidence } from "./release-evidence.js";
import type { TestReportEvidence } from "./release-states.js";

const DEFAULT_SUITE_TIMEOUT_MS = 180 * 60_000;
const TAIL_LIMIT = 4_000;

function runQuick(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    exitCode: result.status ?? 1,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

function runStreamingSuite(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{
  exitCode: number;
  signal?: string;
  timedOut: boolean;
  durationMs: number;
  resultDigest: string;
  tail: string;
}> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const hash = createHash("sha256");
    let tail = "";
    let timedOut = false;
    const appendChunk = (chunk: Buffer) => {
      hash.update(chunk);
      tail = (tail + chunk.toString("utf8")).slice(-TAIL_LIMIT);
    };
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try { process.kill(-child.pid, "SIGTERM"); } catch { /* ignore */ }
        setTimeout(() => {
          if (child.pid) {
            try { process.kill(-child.pid, "SIGKILL"); } catch { /* ignore */ }
          }
        }, 5_000).unref();
      }
    }, timeoutMs);
    timer.unref();
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        ...(signal ? { signal } : {}),
        timedOut,
        durationMs: Date.now() - startedAt,
        resultDigest: hash.digest("hex"),
        tail: tail.trim(),
      });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      appendChunk(Buffer.from(error.message));
      resolve({
        exitCode: 1,
        timedOut,
        durationMs: Date.now() - startedAt,
        resultDigest: hash.digest("hex"),
        tail: tail.trim(),
      });
    });
  });
}

export async function runCandidateVerification(input: {
  artifactPath: string;
  stateDir: string;
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  status: "passed" | "failed" | "incomplete";
  evidence?: TestReportEvidence;
  blockers: string[];
  suites: Array<{ name: string; exitCode: number; durationMs: number; resultDigest: string; timedOut?: boolean; signal?: string }>;
  failureTail?: string;
}> {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(input.env ?? process.env));
  const meta = readBuildIdentity(join(input.artifactPath, "build-meta.json"));
  const buildId = meta.buildId ?? "unknown";
  const digest = meta.contentSha256 ?? "";
  const blockers: string[] = [];
  const suites: Array<{ name: string; exitCode: number; durationMs: number; resultDigest: string; timedOut?: boolean; signal?: string }> = [];
  if (!buildId || buildId === "unknown" || !digest) return { status: "incomplete", blockers: ["candidate build metadata incomplete"], suites };

  const before = verifyArtifactContent(input.artifactPath);
  if (!before.ok || before.contentSha256 !== digest) {
    return { status: "failed", blockers: ["candidate artifact content verification failed"], suites };
  }

  const head = runQuick("git", ["rev-parse", "HEAD"], input.repoRoot, env, 30_000);
  const dirty = runQuick("git", ["status", "--porcelain"], input.repoRoot, env, 30_000);
  if (head.exitCode !== 0 || dirty.exitCode !== 0) {
    return { status: "incomplete", blockers: ["unable to verify committed source"], suites };
  }
  const sourceSha = head.output.trim();
  if (sourceSha !== meta.gitSha) blockers.push(`source HEAD ${sourceSha} does not match candidate ${String(meta.gitSha)}`);
  if (dirty.output.trim().length > 0) blockers.push("source tree is dirty; candidate evidence requires clean source");
  if (blockers.length > 0) return { status: "incomplete", blockers, suites };

  const configuredTimeout = Number(env.KONTROL_VERIFY_CANDIDATE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : DEFAULT_SUITE_TIMEOUT_MS;

  const tests = await runStreamingSuite("npm", ["run", "test"], input.repoRoot, env, timeoutMs);
  suites.push({
    name: "npm run test",
    exitCode: tests.exitCode,
    durationMs: tests.durationMs,
    resultDigest: tests.resultDigest,
    ...(tests.timedOut ? { timedOut: true } : {}),
    ...(tests.signal ? { signal: tests.signal } : {}),
  });
  if (tests.timedOut) blockers.push(`regression suite timed out after ${timeoutMs}ms`);
  else if (tests.exitCode !== 0) blockers.push(`regression suite exited ${tests.exitCode}`);

  const after = verifyArtifactContent(input.artifactPath);
  if (!after.ok || after.contentSha256 !== digest) blockers.push("candidate artifact changed during verification");
  const finalHead = runQuick("git", ["rev-parse", "HEAD"], input.repoRoot, env, 30_000);
  if (finalHead.output.trim() !== sourceSha) blockers.push("source changed during verification");
  const finalDirty = runQuick("git", ["status", "--porcelain"], input.repoRoot, env, 30_000);
  if (finalDirty.output.trim().length > 0) blockers.push("source tree became dirty during verification");

  const status = blockers.length === 0 ? "passed" : (tests.exitCode === 0 ? "incomplete" : "failed");
  if (status !== "passed") {
    return {
      status,
      blockers,
      suites,
      ...(tests.exitCode !== 0 && tests.tail ? { failureTail: tests.tail } : {}),
    };
  }

  const evidence: TestReportEvidence = {
    candidateBuildId: buildId,
    contentSha256: digest,
    sourceSha,
    status: "passed",
    testManifestSha256: suites[0].resultDigest,
  };
  writeTestReportEvidence({
    stateDir: input.stateDir,
    buildId,
    contentSha256: digest,
    executionId: `test-${sourceSha.slice(0, 12)}-${tests.resultDigest.slice(0, 12)}`,
    report: evidence,
  });
  return {
    status,
    evidence,
    blockers,
    suites,
  };
}
