/**
 * Candidate-bound release evidence readers.
 *
 * These readers consume outputs of existing authorities only. They never
 * synthesize affirmative evidence from caller flags.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readBuildIdentity } from "./runtime-identity.js";
import { resolveActiveGeneration } from "./deployment/active-generation.js";
import { runQualifyStatus } from "./cli/qualification/status.js";
import type {
  LiveRuntimeEvidence,
  OperationalQualificationEvidence,
  ProviderPreflightEvidence,
  ReleaseEvidence,
  TestReportEvidence,
} from "./release-states.js";

function qualificationEvidenceDir(stateDir: string): string {
  return join(stateDir, "qualification");
}

export function providerPreflightEvidencePath(stateDir: string, buildId: string): string {
  return join(qualificationEvidenceDir(stateDir), `provider-preflight-${buildId}.json`);
}

export function candidateTestReportEvidencePath(stateDir: string, buildId: string): string {
  return join(qualificationEvidenceDir(stateDir), `test-report-${buildId}.json`);
}

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function boundFields(raw: Record<string, unknown> | undefined, buildId: string, digest: string): boolean {
  return Boolean(raw && raw.candidateBuildId === buildId && raw.contentSha256 === digest);
}

export async function readReleaseEvidence(input: {
  artifactPath: string;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ReleaseEvidence & { diagnostics: string[] }> {
  const { artifactPath, stateDir, env = process.env } = input;
  const meta = readBuildIdentity(join(artifactPath, "build-meta.json"));
  const buildId = meta.buildId ?? "unknown";
  const digest = meta.contentSha256 ?? "";
  const diagnostics: string[] = [];
  const evidence: ReleaseEvidence & { diagnostics: string[] } = { diagnostics };

  const testRaw = readJson(candidateTestReportEvidencePath(stateDir, buildId));
  if (boundFields(testRaw, buildId, digest) && testRaw!.status === "passed" && typeof testRaw!.sourceSha === "string") {
    evidence.testReport = testRaw as unknown as TestReportEvidence;
  } else {
    diagnostics.push("no candidate-bound passing test report");
  }

  const preflightRaw = readJson(providerPreflightEvidencePath(stateDir, buildId));
  if (boundFields(preflightRaw, buildId, digest)
    && preflightRaw!.outcome === "passed"
    && preflightRaw!.adapter === "hermes-agent"
    && typeof preflightRaw!.providerConfigFingerprint === "string") {
    evidence.inference = preflightRaw as unknown as ProviderPreflightEvidence;
  } else {
    diagnostics.push("no candidate-bound passing Hermes inference preflight");
  }

  const active = resolveActiveGeneration({ stateDir, env });
  if (!active || active.buildId !== buildId) {
    diagnostics.push("candidate is not the active generation; live qualification evidence is not applicable");
    return evidence;
  }

  try {
    const status = await runQualifyStatus([], env);
    if (status.assessmentMode !== "live_authenticated" || status.identitySource !== "authenticated_mcp") {
      diagnostics.push("live qualification status was not authenticated; refusing to use it as evidence");
      return evidence;
    }
    const observedAt = new Date().toISOString();
    evidence.liveRuntime = {
      candidateBuildId: buildId,
      contentSha256: digest,
      buildId: status.buildId,
      toolSurfaceVersion: status.toolSurfaceVersion,
      ready: status.serverReadiness === "READY",
      identitySource: "authenticated_mcp",
    } satisfies LiveRuntimeEvidence;
    evidence.operationalQualification = {
      candidateBuildId: buildId,
      contentSha256: digest,
      qualified: status.qualified,
      statusSource: "authenticated_mcp",
      observedAt,
    } satisfies OperationalQualificationEvidence;
  } catch (error) {
    diagnostics.push(`live qualification identity unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return evidence;
}
