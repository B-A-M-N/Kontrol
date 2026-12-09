/**
 * Operator-authorized qualification-window inspection and atomic reconciliation
 * CLI (`kontrol qualify window status | reconcile`) — K-REV-058 / K-REV-059 / K-REV-060.
 *
 * Compatible with already-deployed Kontrol instances (e.g. e36350dacbe79991)
 * without rebuilding or restarting the running server: writes a v1-compatible
 * `status: "active"` QualificationWindowRecord atomically via kernel-locked
 * `renameSync`, durably archiving any superseded/expired window first with
 * ZERO intermediate closed, absent, or unrestricted dispatch state.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  evaluateQualificationWindow,
  reconcileQualificationWindow,
  readQualificationWindowState,
} from "../../deployment/qualification-window.js";
import { resolveContractRequiredQualificationKinds } from "../../operational-capability-contract.mjs";
import { QUALIFICATION_KINDS, type QualificationKind } from "../../qualification/runtime-receipts.js";
import { flagValue } from "./context.js";

function resolveStateDir(args: string[], env: NodeJS.ProcessEnv): string {
  const explicit = flagValue(args, "--state-dir")?.trim();
  if (explicit) return resolve(explicit);
  if (env.KONTROL_STATE_DIR?.trim()) return resolve(env.KONTROL_STATE_DIR.trim());
  const xdg = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(xdg, "kontrol");
}

function readCommittedDeploymentIdentity(stateDir: string, deploymentId: string): {
  buildId: string;
  contentSha256: string;
} {
  if (!/^[A-Za-z0-9._-]+$/.test(deploymentId)) {
    throw new Error(`Invalid deploymentId: ${deploymentId}`);
  }
  const txPath = join(stateDir, `deployment.${deploymentId}.json`);
  if (!existsSync(txPath)) {
    throw new Error(`Committed deployment record not found: ${txPath}`);
  }
  const tx = JSON.parse(readFileSync(txPath, "utf8")) as Record<string, unknown>;
  if (tx.stage !== "commit" || tx.outcome === "rolled_back") {
    throw new Error(`Deployment ${deploymentId} is not a committed active deployment (stage=${String(tx.stage)}, outcome=${String(tx.outcome ?? "none")}).`);
  }
  const candidate = (tx.candidate ?? {}) as Record<string, unknown>;
  const buildId = typeof candidate.buildId === "string" ? candidate.buildId.trim() : "";
  const contentSha256 = typeof candidate.contentSha256 === "string" ? candidate.contentSha256.trim() : "";
  if (!buildId || !contentSha256) {
    throw new Error(`Deployment ${deploymentId} is missing candidate buildId or contentSha256.`);
  }
  return { buildId, contentSha256 };
}

export async function runQualifyWindowCommand(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const [action] = args;
  const jsonFlag = args.includes("--json");
  const stateDir = resolveStateDir(args, env);

  if (action === "status") {
    const windowState = readQualificationWindowState(stateDir);
    const identityPath = join(stateDir, "server.identity.json");
    const liveIdentity = existsSync(identityPath)
      ? JSON.parse(readFileSync(identityPath, "utf8")) as Record<string, unknown>
      : undefined;
    const evaluation = evaluateQualificationWindow({
      windowState,
      activeBuildId: typeof liveIdentity?.buildId === "string" ? liveIdentity.buildId : undefined,
    });
    const out = {
      stateDir,
      windowState,
      evaluation,
      liveBuildId: typeof liveIdentity?.buildId === "string" ? liveIdentity.buildId : undefined,
    };
    if (jsonFlag) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(`state dir:  ${stateDir}`);
    console.log(`state:      ${windowState.status}`);
    console.log(`posture:    ${evaluation.posture}`);
    if (windowState.status === "valid") {
      console.log(`deployment: ${windowState.record.deploymentId}`);
      console.log(`buildId:    ${windowState.record.candidateBuildId}`);
      console.log(`expiresAt:  ${windowState.record.expiresAt}`);
      console.log(`kinds:      ${windowState.record.requiredQualificationKinds.join(", ")}`);
    }
    if (evaluation.pendingOperatorReason) {
      console.log(`reason:     ${evaluation.pendingOperatorReason}`);
    }
    return;
  }

  if (action === "reconcile") {
    const deploymentId = flagValue(args, "--deployment-id")?.trim();
    const confirmationId = flagValue(args, "--confirmation-id")?.trim();
    const expiresAt = flagValue(args, "--expires-at")?.trim();
    const reason = flagValue(args, "--reason")?.trim()
      || `operator-authorized atomic qualification-window reconciliation for ${deploymentId ?? "unknown"}`;
    const explicitBuildId = flagValue(args, "--build-id")?.trim();
    const explicitContentSha = flagValue(args, "--content-sha256")?.trim();
    const deploymentProfile = flagValue(args, "--profile")?.trim()
      || env.KONTROL_DEPLOYMENT_PROFILE?.trim()
      || "workspace_only";
    const failureDispositionRaw = flagValue(args, "--failure-disposition")?.trim()
      || "retain_restricted_pending_operator";
    if (failureDispositionRaw !== "rollback" && failureDispositionRaw !== "retain_restricted_pending_operator") {
      throw new Error(`Invalid --failure-disposition: ${failureDispositionRaw}`);
    }

    if (!deploymentId) throw new Error("window reconcile requires --deployment-id <id>");
    if (!confirmationId) throw new Error("window reconcile requires --confirmation-id <id>");
    if (!expiresAt) throw new Error("window reconcile requires --expires-at <ISO-8601-future-timestamp>");

    const committed = readCommittedDeploymentIdentity(stateDir, deploymentId);
    if (explicitBuildId && explicitBuildId !== committed.buildId) {
      throw new Error(`--build-id (${explicitBuildId}) does not match committed deployment buildId (${committed.buildId}).`);
    }
    if (explicitContentSha && explicitContentSha !== committed.contentSha256) {
      throw new Error(`--content-sha256 (${explicitContentSha}) does not match committed deployment contentSha256 (${committed.contentSha256}).`);
    }

    // Derive required kinds from the canonical deployment profile contract;
    // operator may add extra kinds via --required-kinds, never drop contract minimums.
    const contractKinds = resolveContractRequiredQualificationKinds({
      deploymentProfile,
    }) as QualificationKind[];
    const extraKindsRaw = flagValue(args, "--required-kinds")?.trim();
    const combinedKinds = new Set<QualificationKind>(contractKinds);
    if (extraKindsRaw) {
      for (const token of extraKindsRaw.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (!(QUALIFICATION_KINDS as readonly string[]).includes(token)) {
          throw new Error(`Unknown qualification kind in --required-kinds: ${token}`);
        }
        combinedKinds.add(token as QualificationKind);
      }
    }

    const result = reconcileQualificationWindow({
      stateDir,
      policy: {
        candidateBuildId: committed.buildId,
        candidateContentSha256: committed.contentSha256,
        deploymentId,
        requiredQualificationKinds: [...combinedKinds].sort(),
        expiresAt,
        failureDisposition: failureDispositionRaw,
      },
      authorization: {
        operatorConfirmed: true,
        confirmationId,
      },
      reason,
      verifyLiveBinding: true,
    });

    if (jsonFlag) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`qualification window reconciled atomically:`);
    console.log(`  deploymentId:      ${result.record.deploymentId}`);
    console.log(`  candidateBuildId:  ${result.record.candidateBuildId}`);
    console.log(`  contentSha256:     ${result.record.candidateContentSha256}`);
    console.log(`  expiresAt:         ${result.record.expiresAt}`);
    console.log(`  requiredKinds:     ${result.record.requiredQualificationKinds.join(", ")}`);
    console.log(`  confirmationId:    ${result.record.authorization.confirmationId}`);
    if (result.archivedPreviousPath) {
      console.log(`  archivedPrevious:  ${result.archivedPreviousPath}`);
    }
    return;
  }

  throw new Error(
    "Usage: kontrol qualify window status [--state-dir <path>] [--json] | " +
    "kontrol qualify window reconcile --deployment-id <id> --confirmation-id <id> --expires-at <iso> [--build-id <id>] [--content-sha256 <sha>] [--profile <name>] [--required-kinds <csv>] [--reason <text>] [--state-dir <path>] [--json]",
  );
}
