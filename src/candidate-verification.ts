/** Candidate-bound regression evidence producer. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { verifyArtifactContent } from "./release-integrity.js";
import { readBuildIdentity } from "./runtime-identity.js";
import { writeTestReportEvidence } from "./release-evidence.js";
import type { TestReportEvidence } from "./release-states.js";

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  const startedAt = Date.now();
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env,
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return {
    exitCode: result.status ?? 1,
    durationMs: Date.now() - startedAt,
    resultDigest: createHash("sha256").update(output).digest("hex"),
    output,
  };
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
  suites: Array<{ name: string; exitCode: number; durationMs: number; resultDigest: string }>;
}> {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(input.env ?? process.env));
  const meta = readBuildIdentity(join(input.artifactPath, "build-meta.json"));
  const buildId = meta.buildId ?? "unknown";
  const digest = meta.contentSha256 ?? "";
  const blockers: string[] = [];
  const suites: Array<{ name: string; exitCode: number; durationMs: number; resultDigest: string }> = [];
  if (!buildId || buildId === "unknown" || !digest) return { status: "incomplete", blockers: ["candidate build metadata incomplete"], suites };

  const before = verifyArtifactContent(input.artifactPath);
  if (!before.ok || before.contentSha256 !== digest) {
    return { status: "failed", blockers: ["candidate artifact content verification failed"], suites };
  }

  const head = run("git", ["rev-parse", "HEAD"], input.repoRoot, env, 30_000);
  const dirty = run("git", ["status", "--porcelain"], input.repoRoot, env, 30_000);
  if (head.exitCode !== 0 || dirty.exitCode !== 0) {
    return { status: "incomplete", blockers: ["unable to verify committed source"], suites };
  }
  const sourceSha = head.output.trim();
  if (sourceSha !== meta.gitSha) blockers.push(`source HEAD ${sourceSha} does not match candidate ${String(meta.gitSha)}`);
  if (dirty.output.trim().length > 0) blockers.push("source tree is dirty; candidate evidence requires clean source");

  const tests = run("npm", ["run", "test"], input.repoRoot, env, 30 * 60_000);
  suites.push({
    name: "npm run test",
    exitCode: tests.exitCode,
    durationMs: tests.durationMs,
    resultDigest: tests.resultDigest,
  });
  if (tests.exitCode !== 0) blockers.push(`regression suite exited ${tests.exitCode}`);

  const after = verifyArtifactContent(input.artifactPath);
  if (!after.ok || after.contentSha256 !== digest) blockers.push("candidate artifact changed during verification");
  const finalHead = run("git", ["rev-parse", "HEAD"], input.repoRoot, env, 30_000);
  if (finalHead.output.trim() !== sourceSha) blockers.push("source changed during verification");

  const status = blockers.length === 0 ? "passed" : (tests.exitCode === 0 ? "incomplete" : "failed");
  if (status !== "passed") return { status, blockers, suites };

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
