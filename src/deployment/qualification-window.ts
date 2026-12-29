/**
 * Qualification-window authority (K-152-003, K-154-008, K-154-009).
 *
 * A qualification window is an explicitly authorized, time-bounded state that
 * permits required qualification workflows after a controlled deployment while
 * restricting unrelated autonomous dispatch. It persists atomically beside
 * existing deployment state, binds to deployment transaction ID, candidate
 * digest, and canonical qualification contract, and fails closed on invalid or
 * expired state.
 */
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ServerConfig } from "../config.js";
import type { DatabaseHandle } from "../db/client.js";
import { readProductionAcceptanceEvidence, providerPreflightEvidencePath } from "../release-evidence.js";
import { readEvidenceEnvelope, verifyEvidence } from "../evidence-envelope.js";
import { assertArtifactContent } from "../release-integrity.js";
import { readBuildIdentity } from "../runtime-identity.js";
import type { ProviderPreflightEvidence } from "../release-states.js";
import {
  QUALIFICATION_KINDS,
  type QualificationKind,
} from "../qualification/runtime-receipts.js";
import type { OperationalQualificationStatus } from "../qualification/operational-status.js";
import { projectLiveOperationalQualification } from "../qualification/live-projection.js";

export interface QualificationWindowPolicy {
  candidateBuildId: string;
  candidateContentSha256: string;
  deploymentId: string;
  requiredQualificationKinds: QualificationKind[];
  expiresAt: string;
  failureDisposition: "rollback" | "retain_restricted_pending_operator";
}

export type QualificationWindowStatus = "active" | "accepted" | "closed";

export interface QualificationWindowRecord extends QualificationWindowPolicy {
  version: 1;
  status: QualificationWindowStatus;
  openedAt: string;
  authorization: {
    operatorConfirmed: true;
    confirmationId: string;
  };
  acceptedAt?: string;
  acceptanceExecutionId?: string;
  acceptedRuntimeConfigFingerprint?: string;
  closedAt?: string;
  closedReason?: string;
}

export type QualificationWindowPosture =
  | "qualification_only"
  | "pending_operator"
  | "expired"
  | "invalid"
  | "accepted"
  | "closed";

export type QualificationWindowReadResult =
  | { status: "none" }
  | { status: "valid"; record: QualificationWindowRecord }
  | { status: "invalid"; reason: string };

function isValidQualificationKind(kind: string): kind is QualificationKind {
  return (QUALIFICATION_KINDS as readonly string[]).includes(kind);
}
const HEX_DIGEST_RE = /^[a-f0-9]{16,64}$/;

export function qualificationWindowPath(stateDir: string): string {
  return join(stateDir, "qualification-window.json");
}

export function qualificationWindowArchiveDir(stateDir: string): string {
  return join(stateDir, "qualification-window-archive");
}

function qualificationWindowLockPath(stateDir: string): string {
  return join(stateDir, ".qualification-window.lock.sqlite");
}

/**
 * K-REV-060: Kernel-managed POSIX advisory locking (`fcntl(F_SETLK)` via
 * SQLite `BEGIN EXCLUSIVE` on a persistent lock database). The lock inode is
 * NEVER unlinked on release or recovery, eliminating stale-lock unlink races
 * and 30s mtime heuristics. If a holder is SIGKILLed at any point, the OS
 * kernel immediately closes its FD and releases the exclusive lock atomically.
 */
function withQualificationWindowLock<T>(stateDir: string, fn: () => T): T {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lockPath = qualificationWindowLockPath(stateDir);
  const lockDb = new Database(lockPath, { timeout: 10_000 });
  try {
    try { chmodSync(lockPath, 0o600); } catch { /* best-effort */ }
    lockDb.pragma("busy_timeout = 10000");
    lockDb.pragma("journal_mode = DELETE");
    lockDb.exec("BEGIN EXCLUSIVE");
    try {
      const result = fn();
      lockDb.exec("COMMIT");
      return result;
    } catch (error) {
      try { lockDb.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  } finally {
    try { lockDb.close(); } catch { /* ignore */ }
  }
}

function writeJsonAtomicFsync(path: string, payload: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const suffix = createHash("sha256").update(`${process.pid}:${Date.now()}:${Math.random()}`).digest("hex").slice(0, 10);
  const tempPath = `${path}.${process.pid}.${suffix}.tmp`;
  const data = `${JSON.stringify(payload, null, 2)}\n`;
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    writeFileSync(fd, data, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, path);
  chmodSync(path, 0o600);
}

function writeWindowAtomic(path: string, record: QualificationWindowRecord): void {
  writeJsonAtomicFsync(path, record);
}

function normalizeRequiredKinds(kinds: readonly QualificationKind[]): QualificationKind[] {
  if (!Array.isArray(kinds) || kinds.length === 0) {
    throw new Error("Qualification window requires at least one required qualification kind.");
  }
  const seen = new Set<QualificationKind>();
  for (const kind of kinds) {
    if (typeof kind !== "string" || !isValidQualificationKind(kind)) {
      throw new Error(`Qualification window contains unknown qualification kind: ${String(kind)}`);
    }
    seen.add(kind as QualificationKind);
  }
  return [...seen].sort() as QualificationKind[];
}

function validateRecordShape(raw: unknown): { ok: true; record: QualificationWindowRecord } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "qualification window is not a JSON object" };
  }
  const parsed = raw as Partial<QualificationWindowRecord>;
  if (parsed.version !== 1) return { ok: false, reason: "unsupported qualification window version" };
  if (parsed.status !== "active" && parsed.status !== "accepted" && parsed.status !== "closed") {
    return { ok: false, reason: `invalid qualification window status: ${String(parsed.status)}` };
  }
  if (parsed.authorization?.operatorConfirmed !== true
    || typeof parsed.authorization.confirmationId !== "string"
    || !/^[A-Za-z0-9._:/-]{4,128}$/.test(parsed.authorization.confirmationId.trim())) {
    return { ok: false, reason: "invalid operator authorization in qualification window" };
  }
  if (typeof parsed.candidateBuildId !== "string" || !parsed.candidateBuildId.trim()) {
    return { ok: false, reason: "missing candidateBuildId in qualification window" };
  }
  if (typeof parsed.candidateContentSha256 !== "string" || !HEX_DIGEST_RE.test(parsed.candidateContentSha256)) {
    return { ok: false, reason: "missing or invalid candidateContentSha256 in qualification window" };
  }
  if (typeof parsed.deploymentId !== "string" || !parsed.deploymentId.trim()) {
    return { ok: false, reason: "missing deploymentId in qualification window" };
  }
  if (!Array.isArray(parsed.requiredQualificationKinds) || parsed.requiredQualificationKinds.length === 0) {
    return { ok: false, reason: "missing requiredQualificationKinds in qualification window" };
  }
  for (const kind of parsed.requiredQualificationKinds) {
    if (typeof kind !== "string" || !isValidQualificationKind(kind)) {
      return { ok: false, reason: `invalid qualification kind in window: ${String(kind)}` };
    }
  }
  if (typeof parsed.expiresAt !== "string" || !Number.isFinite(Date.parse(parsed.expiresAt))) {
    return { ok: false, reason: "invalid expiresAt timestamp in qualification window" };
  }
  if (typeof parsed.openedAt !== "string" || !Number.isFinite(Date.parse(parsed.openedAt))) {
    return { ok: false, reason: "invalid openedAt timestamp in qualification window" };
  }
  if (parsed.failureDisposition !== "rollback" && parsed.failureDisposition !== "retain_restricted_pending_operator") {
    return { ok: false, reason: "invalid failureDisposition in qualification window" };
  }
  return { ok: true, record: parsed as QualificationWindowRecord };
}

export function readQualificationWindowState(stateDir: string): QualificationWindowReadResult {
  const path = qualificationWindowPath(stateDir);
  if (!existsSync(path)) return { status: "none" };
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) {
      return { status: "invalid", reason: "qualification window path is not a regular file" };
    }
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const validated = validateRecordShape(parsed);
    if (!validated.ok) return { status: "invalid", reason: validated.reason };
    return { status: "valid", record: validated.record };
  } catch (error) {
    return {
      status: "invalid",
      reason: `unreadable qualification window: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function readQualificationWindow(stateDir: string): QualificationWindowRecord | undefined {
  const state = readQualificationWindowState(stateDir);
  return state.status === "valid" ? state.record : undefined;
}

export function openQualificationWindow(input: {
  stateDir: string;
  policy: QualificationWindowPolicy;
  authorization: { operatorConfirmed: boolean; confirmationId?: string };
  now?: Date;
}): QualificationWindowRecord {
  const confirmationId = input.authorization.confirmationId?.trim() ?? "";
  if (!input.authorization.operatorConfirmed || !confirmationId) {
    throw new Error("Qualification window requires explicit operator confirmation with a confirmationId.");
  }
  if (!/^[A-Za-z0-9._:/-]{4,128}$/.test(confirmationId)) {
    throw new Error("Qualification window confirmationId is invalid.");
  }
  if (!input.policy.candidateBuildId?.trim()) {
    throw new Error("Qualification window requires candidateBuildId.");
  }
  if (!input.policy.candidateContentSha256 || !HEX_DIGEST_RE.test(input.policy.candidateContentSha256)) {
    throw new Error("Qualification window requires a valid candidateContentSha256 digest.");
  }
  if (!input.policy.deploymentId?.trim()) {
    throw new Error("Qualification window requires a deploymentId.");
  }
  const nowMs = input.now?.getTime() ?? Date.now();
  const expiresAtMs = Date.parse(input.policy.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new Error("Qualification window expiresAt must be a valid future timestamp.");
  }
  const normalizedKinds = normalizeRequiredKinds(input.policy.requiredQualificationKinds);

  return withQualificationWindowLock(input.stateDir, () => {
    const existing = readQualificationWindowState(input.stateDir);
    if (existing.status === "invalid") {
      throw new Error(`Refusing to overwrite invalid qualification window (${existing.reason}); inspect or explicitly close it first.`);
    }
    if (existing.status === "valid" && existing.record.status === "active") {
      throw new Error(
        `Refusing to overwrite active qualification window for deployment ${existing.record.deploymentId} (candidate ${existing.record.candidateBuildId}); accept, roll back, or explicitly close it first.`,
      );
    }
    const record: QualificationWindowRecord = {
      version: 1,
      status: "active",
      candidateBuildId: input.policy.candidateBuildId.trim(),
      candidateContentSha256: input.policy.candidateContentSha256,
      deploymentId: input.policy.deploymentId.trim(),
      requiredQualificationKinds: normalizedKinds,
      expiresAt: input.policy.expiresAt,
      failureDisposition: input.policy.failureDisposition,
      openedAt: (input.now ?? new Date()).toISOString(),
      authorization: {
        operatorConfirmed: true,
        confirmationId,
      },
    };
    writeWindowAtomic(qualificationWindowPath(input.stateDir), record);
    return record;
  });
}

export interface ReconcileQualificationWindowInput {
  stateDir: string;
  policy: QualificationWindowPolicy;
  authorization: { operatorConfirmed: boolean; confirmationId?: string };
  reason: string;
  /**
   * When true (default), verifies committed `deployment.<deploymentId>.json`,
   * live `server.identity.json`, and installed artifact byte integrity
   * (`assertArtifactContent` + `build-meta.json`) before atomic replacement.
   * Only internal upgrade commit (`src/service.ts`), which has already proven
   * those exact invariants in the same transaction, may pass `false`.
   */
  verifyLiveBinding?: boolean;
  now?: Date;
}

export interface ReconcileQualificationWindowResult {
  record: QualificationWindowRecord;
  supersededPrevious: boolean;
  archivedPreviousPath?: string;
  previousRecord?: QualificationWindowRecord;
}

function verifyLiveDeploymentBinding(input: {
  stateDir: string;
  deploymentId: string;
  candidateBuildId: string;
  candidateContentSha256: string;
}): void {
  const safeDeploymentId = input.deploymentId.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(safeDeploymentId)) {
    throw new Error(`Invalid deploymentId format: ${safeDeploymentId}`);
  }
  const txPath = join(input.stateDir, `deployment.${safeDeploymentId}.json`);
  if (!existsSync(txPath)) {
    throw new Error(`Deployment transaction record not found: ${txPath}`);
  }
  let tx: Record<string, unknown>;
  try {
    tx = JSON.parse(readFileSync(txPath, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Unreadable deployment transaction ${txPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (tx.stage !== "commit") {
    throw new Error(`Deployment transaction ${safeDeploymentId} is in stage "${String(tx.stage)}", expected "commit".`);
  }
  if (tx.outcome === "rolled_back") {
    throw new Error(`Deployment transaction ${safeDeploymentId} was rolled back and cannot anchor an active qualification window.`);
  }
  const txCandidate = (tx.candidate ?? {}) as Record<string, unknown>;
  if (txCandidate.buildId !== input.candidateBuildId) {
    throw new Error(
      `Deployment transaction ${safeDeploymentId} candidate buildId (${String(txCandidate.buildId)}) does not match requested ${input.candidateBuildId}.`,
    );
  }
  if (txCandidate.contentSha256 !== input.candidateContentSha256) {
    throw new Error(
      `Deployment transaction ${safeDeploymentId} candidate contentSha256 (${String(txCandidate.contentSha256)}) does not match requested ${input.candidateContentSha256}.`,
    );
  }

  const identityPath = join(input.stateDir, "server.identity.json");
  if (!existsSync(identityPath)) {
    throw new Error(`Live server identity not found: ${identityPath}`);
  }
  let identity: Record<string, unknown>;
  try {
    identity = JSON.parse(readFileSync(identityPath, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Unreadable server identity ${identityPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (identity.buildId !== input.candidateBuildId) {
    throw new Error(
      `Live server buildId (${String(identity.buildId)}) does not match requested ${input.candidateBuildId}.`,
    );
  }
  const artifactPath = typeof identity.artifactPath === "string" ? identity.artifactPath.trim() : "";
  if (!artifactPath || !existsSync(artifactPath)) {
    throw new Error(`Live server artifactPath is missing or unreadable: ${artifactPath || "<empty>"}`);
  }
  assertArtifactContent(artifactPath);
  const artifactMeta = readBuildIdentity(join(artifactPath, "build-meta.json"));
  if (artifactMeta.buildId !== input.candidateBuildId) {
    throw new Error(
      `Verified artifact buildId (${artifactMeta.buildId}) does not match requested ${input.candidateBuildId}.`,
    );
  }
  if (artifactMeta.contentSha256 !== input.candidateContentSha256) {
    throw new Error(
      `Verified artifact contentSha256 (${String(artifactMeta.contentSha256)}) does not match requested ${input.candidateContentSha256}.`,
    );
  }
}

/**
 * K-REV-058 / K-REV-059: Operator-authorized atomic qualification-window
 * reconciliation. Atomically replaces a superseded or expired window with a
 * new `status: "active"` v1-compatible window bound to the verified committed
 * deployment, build, content digest, and live artifact — durably archiving the
 * superseded window first with ZERO intermediate closed/absent/fail-open state.
 */
export function reconcileQualificationWindow(
  input: ReconcileQualificationWindowInput,
): ReconcileQualificationWindowResult {
  const confirmationId = input.authorization.confirmationId?.trim() ?? "";
  if (!input.authorization.operatorConfirmed || !confirmationId) {
    throw new Error("Qualification window reconciliation requires explicit operator confirmation with a confirmationId.");
  }
  if (!/^[A-Za-z0-9._:/-]{4,128}$/.test(confirmationId)) {
    throw new Error("Qualification window reconciliation confirmationId is invalid.");
  }
  const reason = input.reason?.trim() ?? "";
  if (!reason) {
    throw new Error("Qualification window reconciliation requires a non-empty audit reason.");
  }
  if (!input.policy.candidateBuildId?.trim()) {
    throw new Error("Qualification window reconciliation requires candidateBuildId.");
  }
  if (!input.policy.candidateContentSha256 || !HEX_DIGEST_RE.test(input.policy.candidateContentSha256)) {
    throw new Error("Qualification window reconciliation requires a valid candidateContentSha256 digest.");
  }
  if (!input.policy.deploymentId?.trim()) {
    throw new Error("Qualification window reconciliation requires deploymentId.");
  }
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const expiresAtMs = Date.parse(input.policy.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new Error("Qualification window reconciliation expiresAt must be a valid future timestamp.");
  }
  const normalizedKinds = normalizeRequiredKinds(input.policy.requiredQualificationKinds);

  if (input.verifyLiveBinding !== false) {
    verifyLiveDeploymentBinding({
      stateDir: input.stateDir,
      deploymentId: input.policy.deploymentId,
      candidateBuildId: input.policy.candidateBuildId.trim(),
      candidateContentSha256: input.policy.candidateContentSha256,
    });
  }

  return withQualificationWindowLock(input.stateDir, () => {
    const existing = readQualificationWindowState(input.stateDir);
    if (existing.status === "invalid") {
      throw new Error(
        `Refusing to reconcile invalid/corrupt qualification window (${existing.reason}); inspect it first.`,
      );
    }

    let archivedPreviousPath: string | undefined;
    let previousRecord: QualificationWindowRecord | undefined;
    let supersededPrevious = false;

    if (existing.status === "valid") {
      const prev = existing.record;
      const sameBinding = prev.deploymentId === input.policy.deploymentId.trim()
        && prev.candidateBuildId === input.policy.candidateBuildId.trim()
        && prev.candidateContentSha256 === input.policy.candidateContentSha256;
      const prevExpired = nowMs >= Date.parse(prev.expiresAt);

      if (prev.status === "active" && sameBinding && !prevExpired) {
        throw new Error(
          `Refusing to overwrite active, non-expired qualification window for current deployment ${prev.deploymentId} (expires ${prev.expiresAt}).`,
        );
      }
      if (prev.status === "accepted" && sameBinding) {
        throw new Error(
          `Refusing to reopen qualification window for already-accepted deployment ${prev.deploymentId}.`,
        );
      }

      // Durably archive the superseded/expired/closed prior window BEFORE atomic replacement.
      previousRecord = prev;
      supersededPrevious = true;
      const rawPrevBytes = readFileSync(qualificationWindowPath(input.stateDir));
      const originalSha256 = createHash("sha256").update(rawPrevBytes).digest("hex");
      const safeTs = now.toISOString().replace(/[:.]/g, "-");
      const safePrevDep = prev.deploymentId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
      archivedPreviousPath = join(
        qualificationWindowArchiveDir(input.stateDir),
        `superseded-${safeTs}-${safePrevDep}.json`,
      );
      writeJsonAtomicFsync(archivedPreviousPath, {
        archiveVersion: 1,
        archivedAt: now.toISOString(),
        reason,
        supersededByDeploymentId: input.policy.deploymentId.trim(),
        supersededByBuildId: input.policy.candidateBuildId.trim(),
        supersededByContentSha256: input.policy.candidateContentSha256,
        supersededByConfirmationId: confirmationId,
        originalSha256,
        record: prev,
      });
    }

    const record: QualificationWindowRecord = {
      version: 1,
      status: "active",
      candidateBuildId: input.policy.candidateBuildId.trim(),
      candidateContentSha256: input.policy.candidateContentSha256,
      deploymentId: input.policy.deploymentId.trim(),
      requiredQualificationKinds: normalizedKinds,
      expiresAt: input.policy.expiresAt,
      failureDisposition: input.policy.failureDisposition,
      openedAt: now.toISOString(),
      authorization: {
        operatorConfirmed: true,
        confirmationId,
      },
    };
    // Atomic POSIX rename directly over qualification-window.json:
    // ZERO intermediate closed, absent, or unrestricted dispatch state.
    writeWindowAtomic(qualificationWindowPath(input.stateDir), record);
    return {
      record,
      supersededPrevious,
      ...(archivedPreviousPath ? { archivedPreviousPath } : {}),
      ...(previousRecord ? { previousRecord } : {}),
    };
  });
}

export function transitionQualificationWindowOnAcceptance(input: {
  stateDir: string;
  candidateBuildId: string;
  candidateContentSha256: string;
  deploymentId?: string;
  acceptanceExecutionId: string;
  runtimeConfigFingerprint?: string;
  now?: Date;
}): { transitioned: boolean; record?: QualificationWindowRecord } {
  return withQualificationWindowLock(input.stateDir, () => {
    const existing = readQualificationWindowState(input.stateDir);
    if (existing.status === "none") return { transitioned: false };
    if (existing.status === "invalid") {
      throw new Error(`Cannot accept release while qualification window is invalid: ${existing.reason}`);
    }
    const current = existing.record;
    if (current.status === "closed") return { transitioned: false, record: current };
    if (current.candidateBuildId !== input.candidateBuildId
      || current.candidateContentSha256 !== input.candidateContentSha256) {
      throw new Error(
        `Qualification window is bound to candidate ${current.candidateBuildId}/${current.candidateContentSha256}, not ${input.candidateBuildId}/${input.candidateContentSha256}.`,
      );
    }
    if (input.deploymentId && current.deploymentId !== input.deploymentId) {
      throw new Error(
        `Qualification window is bound to deployment ${current.deploymentId}, not ${input.deploymentId}.`,
      );
    }
    if (current.status === "accepted") {
      const sameExecution = current.acceptanceExecutionId === input.acceptanceExecutionId;
      const sameRuntimeConfig =
        !input.runtimeConfigFingerprint
        || current.acceptedRuntimeConfigFingerprint === input.runtimeConfigFingerprint;
      if (sameExecution && sameRuntimeConfig) {
        return { transitioned: false, record: current };
      }
      const refreshed: QualificationWindowRecord = {
        ...current,
        acceptedAt: (input.now ?? new Date()).toISOString(),
        acceptanceExecutionId: input.acceptanceExecutionId,
        ...(input.runtimeConfigFingerprint ? { acceptedRuntimeConfigFingerprint: input.runtimeConfigFingerprint } : {}),
      };
      writeWindowAtomic(qualificationWindowPath(input.stateDir), refreshed);
      return { transitioned: true, record: refreshed };
    }
    const updated: QualificationWindowRecord = {
      ...current,
      status: "accepted",
      acceptedAt: (input.now ?? new Date()).toISOString(),
      acceptanceExecutionId: input.acceptanceExecutionId,
      ...(input.runtimeConfigFingerprint ? { acceptedRuntimeConfigFingerprint: input.runtimeConfigFingerprint } : {}),
    };
    writeWindowAtomic(qualificationWindowPath(input.stateDir), updated);
    return { transitioned: true, record: updated };
  });
}

export function closeQualificationWindow(input: {
  stateDir: string;
  reason: string;
  deploymentId?: string;
  candidateBuildId?: string;
  now?: Date;
}): { closed: boolean; record?: QualificationWindowRecord } {
  return withQualificationWindowLock(input.stateDir, () => {
    const existing = readQualificationWindowState(input.stateDir);
    if (existing.status === "none") return { closed: false };
    if (existing.status === "invalid") {
      // Explicit operator/rollback close removes the corrupt file? Better: fail unless forced.
      throw new Error(`Cannot close invalid qualification window without inspection: ${existing.reason}`);
    }
    const current = existing.record;
    if (current.status === "closed") return { closed: false, record: current };
    if (input.deploymentId && current.deploymentId !== input.deploymentId) {
      return { closed: false, record: current };
    }
    if (input.candidateBuildId && current.candidateBuildId !== input.candidateBuildId) {
      return { closed: false, record: current };
    }
    const updated: QualificationWindowRecord = {
      ...current,
      status: "closed",
      closedAt: (input.now ?? new Date()).toISOString(),
      closedReason: input.reason,
    };
    writeWindowAtomic(qualificationWindowPath(input.stateDir), updated);
    return { closed: true, record: updated };
  });
}

export interface QualificationWindowEvaluation {
  posture: QualificationWindowPosture;
  allowsQualificationWorkflows: boolean;
  allowsUnrelatedAutonomousDispatch: boolean;
  restrictsDispatch: boolean;
  missingQualificationKinds?: QualificationKind[];
  pendingOperatorReason?: string;
}

export function evaluateQualificationWindow(input: {
  window?: QualificationWindowRecord;
  windowState?: QualificationWindowReadResult;
  activeBuildId?: string;
  activeContentSha256?: string;
  passedQualificationKinds?: readonly QualificationKind[];
  operationalStatus?: OperationalQualificationStatus;
  acceptanceVerified?: boolean;
  now?: Date;
}): QualificationWindowEvaluation {
  if (input.windowState?.status === "invalid") {
    return {
      posture: "invalid",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
      restrictsDispatch: true,
      pendingOperatorReason: `qualification window invalid (fail-closed): ${input.windowState.reason}`,
    };
  }
  const window = input.windowState?.status === "valid" ? input.windowState.record : input.window;
  if (!window || window.status === "closed") {
    return {
      posture: "closed",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: true,
      restrictsDispatch: false,
    };
  }

  if (window.status === "accepted") {
    if (input.acceptanceVerified === true
      && (!input.activeBuildId || input.activeBuildId === window.candidateBuildId)
      && (!input.activeContentSha256 || input.activeContentSha256 === window.candidateContentSha256)) {
      return {
        posture: "accepted",
        allowsQualificationWorkflows: true,
        allowsUnrelatedAutonomousDispatch: true,
        restrictsDispatch: false,
      };
    }
    return {
      posture: "pending_operator",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
      restrictsDispatch: true,
      pendingOperatorReason: "production acceptance could not be verified for the active generation/configuration",
    };
  }

  const expiresAtMs = Date.parse(window.expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    return {
      posture: "invalid",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
      restrictsDispatch: true,
      pendingOperatorReason: "qualification window has an invalid expiresAt timestamp",
    };
  }
  const now = (input.now ?? new Date()).getTime();
  if (now >= expiresAtMs) {
    return {
      posture: "expired",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
      restrictsDispatch: true,
      pendingOperatorReason: `qualification window expired at ${window.expiresAt}`,
    };
  }
  if (input.activeBuildId !== window.candidateBuildId) {
    return {
      posture: "pending_operator",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
      restrictsDispatch: true,
      pendingOperatorReason: `qualification window build mismatch: running build ${String(input.activeBuildId)} is not the window candidate ${window.candidateBuildId}`,
    };
  }
  if (input.activeContentSha256 && input.activeContentSha256 !== window.candidateContentSha256) {
    return {
      posture: "pending_operator",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
      restrictsDispatch: true,
      pendingOperatorReason: `running artifact digest ${input.activeContentSha256} does not match window candidate digest ${window.candidateContentSha256}`,
    };
  }

  // Derive completion from actual current-generation receipts when operationalStatus is provided.
  let passed: Set<QualificationKind>;
  let contractSatisfied = true;
  if (input.operationalStatus) {
    if (input.operationalStatus.buildId !== window.candidateBuildId) {
      passed = new Set();
      contractSatisfied = false;
    } else {
      passed = new Set(
        input.operationalStatus.items
          .filter((item) => item.state === "qualified")
          .map((item) => item.kind),
      );
      contractSatisfied = input.operationalStatus.qualified === true;
    }
  } else {
    passed = new Set(input.passedQualificationKinds ?? []);
  }

  const missing = window.requiredQualificationKinds.filter((kind) => !passed.has(kind));
  if (missing.length === 0 && contractSatisfied) {
    return {
      posture: "pending_operator",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
      restrictsDispatch: true,
      missingQualificationKinds: [],
      pendingOperatorReason: "all required qualification kinds passed; operator acceptance required",
    };
  }
  return {
    posture: "qualification_only",
    allowsQualificationWorkflows: true,
    allowsUnrelatedAutonomousDispatch: false,
    restrictsDispatch: true,
    missingQualificationKinds: missing,
  };
}

export interface DispatchWindowAdmissionResult {
  allowed: boolean;
  posture: QualificationWindowPosture;
  reason?: string;
}

/**
 * Canonical dispatch admission gate for qualification windows (K-154-008).
 *
 * - Returns `{ allowed: true, posture: "closed" }` when no window file exists.
 * - Fails closed when the window file is corrupt/invalid.
 * - During an active window, permits ONLY explicit required qualification
 *   workflows and denies unrelated ordinary or autonomous dispatch.
 * - Retains restriction on expiry and across restarts.
 * - Releases restriction on acceptance ONLY when signed acceptance evidence is
 *   authentic and matches the active build, digest, and runtime configuration.
 */
export type ProviderConfigState = "matched" | "drifted" | "unknown";

export interface ProviderConfigReadinessProjection {
  providerConfigState: ProviderConfigState;
  expectedProviderConfigFingerprint?: string;
  effectiveProviderConfigFingerprint?: string;
  providerConfigDrift: boolean;
}

/**
 * Evaluate provider/adapter configuration readiness independently of
 * deployment-level production acceptance.
 *
 * - Missing expected (verified preflight) or effective (live Hermes)
 *   fingerprint produces `unknown`, never a silent `matched`.
 * - Matching fingerprints produce `matched` (`providerConfigDrift: false`).
 * - Divergent fingerprints produce `drifted` (`providerConfigDrift: true`)
 *   without revoking the immutable core artifact's deployment acceptance.
 */
export function evaluateProviderConfigReadiness(input: {
  expectedProviderConfigFingerprint?: string;
  effectiveProviderConfigFingerprint?: string;
}): ProviderConfigReadinessProjection {
  const expected = input.expectedProviderConfigFingerprint?.trim() || undefined;
  const effective = input.effectiveProviderConfigFingerprint?.trim() || undefined;
  if (!expected || !effective) {
    return {
      providerConfigState: "unknown",
      ...(expected ? { expectedProviderConfigFingerprint: expected } : {}),
      ...(effective ? { effectiveProviderConfigFingerprint: effective } : {}),
      providerConfigDrift: false,
    };
  }
  if (expected === effective) {
    return {
      providerConfigState: "matched",
      expectedProviderConfigFingerprint: expected,
      effectiveProviderConfigFingerprint: effective,
      providerConfigDrift: false,
    };
  }
  return {
    providerConfigState: "drifted",
    expectedProviderConfigFingerprint: expected,
    effectiveProviderConfigFingerprint: effective,
    providerConfigDrift: true,
  };
}

/**
 * Resolve server-side provider configuration readiness from the active
 * qualification window's verified preflight fingerprint and the live Hermes
 * configuration fingerprint.
 */
export function inspectServerProviderConfigReadiness(
  stateDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ProviderConfigReadinessProjection {
  const windowState = stateDir ? readQualificationWindowState(stateDir) : { status: "none" as const };
  const expectedProviderConfigFingerprint = stateDir && windowState.status === "valid"
    ? readVerifiedPreflightProviderFingerprint(
        stateDir,
        windowState.record.candidateBuildId,
        windowState.record.candidateContentSha256,
      )
    : undefined;
  const effectiveProviderConfigFingerprint = readEffectiveHermesProviderConfigFingerprint(env);
  return evaluateProviderConfigReadiness({
    expectedProviderConfigFingerprint,
    effectiveProviderConfigFingerprint,
  });
}

/**
 * K-REV-064: Compute the SHA-256 fingerprint of the live effective Hermes
 * provider config (`<HERMES_HOME>/config.yaml`) independently of stored
 * preflight evidence so config drift is detected immediately.
 */
export function readEffectiveHermesProviderConfigFingerprint(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const home = resolve(
    env.KONTROL_HERMES_PROFILE_HOME?.trim()
    || env.HERMES_HOME?.trim()
    || join(homedir(), ".hermes"),
  );
  const configPath = join(home, "config.yaml");
  if (!existsSync(configPath)) return undefined;
  try {
    return createHash("sha256").update(readFileSync(configPath)).digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * K-REV-063 / K-REV-064: Canonical signed-acceptance verification predicate
 * shared by both `checkQualificationWindowDispatchAdmission()` and read-only
 * status projections (`get_operational_qualification_status`).
 */
export function verifyProductionAcceptanceForWindow(input: {
  stateDir: string;
  record: QualificationWindowRecord;
  activeBuildId?: string;
  activeContentSha256?: string;
  runtimeConfigFingerprint?: string;
  effectiveProviderConfigFingerprint?: string;
}): boolean {
  if (input.record.status !== "accepted") return false;
  const acceptanceEnvelope = readProductionAcceptanceEvidence(
    input.stateDir,
    input.record.candidateBuildId,
    input.record.candidateContentSha256,
  );
  const acceptance = acceptanceEnvelope?.payload;
  const runtimeFingerprintMatches =
    !input.runtimeConfigFingerprint
    || !input.record.acceptedRuntimeConfigFingerprint
    || (
      acceptance?.runtimeConfigFingerprint === input.runtimeConfigFingerprint
      && input.record.acceptedRuntimeConfigFingerprint === input.runtimeConfigFingerprint
    );
  // Architectural correction: ordinary model/provider config changes do NOT
  // invalidate deployment-level production acceptance; they are surfaced as
  // adapter-level provider readiness without revoking deployment dispatch.
  return Boolean(
    acceptance
    && acceptance.decision === "accepted"
    && acceptance.operatorAuthenticated === true
    && input.activeBuildId === input.record.candidateBuildId
    && (!input.activeContentSha256 || input.activeContentSha256 === input.record.candidateContentSha256)
    && (!acceptance.deploymentId || acceptance.deploymentId === input.record.deploymentId)
    && runtimeFingerprintMatches,
  );
}

/**
 * Resolve the verified providerConfigFingerprint from an authentic candidate-bound
 * Hermes provider-preflight envelope when present.
 */
export function readVerifiedPreflightProviderFingerprint(
  stateDir: string,
  candidateBuildId: string,
  candidateContentSha256: string,
): string | undefined {
  const preflightEnv = readEvidenceEnvelope<ProviderPreflightEvidence>(
    providerPreflightEvidencePath(stateDir, candidateBuildId),
  );
  const preflightPayload = preflightEnv && preflightEnv.producer === "hermes-provider-preflight"
    && preflightEnv.candidateBuildId === candidateBuildId
    && preflightEnv.contentSha256 === candidateContentSha256
    ? verifyEvidence(stateDir, preflightEnv)
    : undefined;
  return preflightPayload?.providerConfigFingerprint;
}

export function checkQualificationWindowDispatchAdmission(input: {
  stateDir?: string;
  db?: DatabaseHandle;
  serverConfig?: ServerConfig;
  buildMetaPath?: string;
  activeBuildId?: string;
  activeContentSha256?: string;
  toolSurfaceVersion?: string;
  effectiveProviderConfigFingerprint?: string;
  qualificationKind?: QualificationKind;
  isAutonomous?: boolean;
  now?: Date;
}): DispatchWindowAdmissionResult {
  if (!input.stateDir) {
    return { allowed: true, posture: "closed" };
  }
  const windowState = readQualificationWindowState(input.stateDir);
  if (windowState.status === "none") {
    return { allowed: true, posture: "closed" };
  }
  if (windowState.status === "invalid") {
    return {
      allowed: false,
      posture: "invalid",
      reason: `Qualification window state is invalid (fail-closed): ${windowState.reason}`,
    };
  }
  const record = windowState.record;
  if (record.status === "closed") {
    return { allowed: true, posture: "closed" };
  }

  const providerConfigFingerprint = readVerifiedPreflightProviderFingerprint(
    input.stateDir,
    record.candidateBuildId,
    record.candidateContentSha256,
  );

  const projection = input.db
    ? projectLiveOperationalQualification({
        db: input.db,
        serverConfig: input.serverConfig,
        buildMetaPath: input.buildMetaPath,
        buildIdOverride: input.activeBuildId,
        contentSha256Override: input.activeContentSha256,
        toolSurfaceVersionOverride: input.toolSurfaceVersion,
        providerConfigFingerprint,
      })
    : undefined;

  const buildMetaFallback = !projection && input.buildMetaPath ? readBuildIdentity(input.buildMetaPath) : undefined;
  const activeBuildId = input.activeBuildId ?? projection?.buildId ?? buildMetaFallback?.buildId ?? process.env.KONTROL_BUILD_ID;
  const activeContentSha256 = input.activeContentSha256 ?? projection?.contentSha256 ?? buildMetaFallback?.contentSha256;

  if (record.status === "accepted") {
    const effectiveProviderConfigFingerprint =
      input.effectiveProviderConfigFingerprint ?? readEffectiveHermesProviderConfigFingerprint();
    const acceptanceVerified = verifyProductionAcceptanceForWindow({
      stateDir: input.stateDir,
      record,
      activeBuildId,
      activeContentSha256,
      runtimeConfigFingerprint: projection?.runtimeConfigFingerprint,
      effectiveProviderConfigFingerprint,
    });
    const evaluated = evaluateQualificationWindow({
      windowState,
      activeBuildId,
      activeContentSha256,
      acceptanceVerified,
      now: input.now,
    });
    if (evaluated.posture === "accepted") {
      return { allowed: true, posture: "accepted" };
    }
    return {
      allowed: false,
      posture: evaluated.posture,
      reason: evaluated.pendingOperatorReason ?? "Production acceptance is no longer valid; dispatch remains restricted.",
    };
  }

  const evaluated = evaluateQualificationWindow({
    windowState,
    activeBuildId,
    activeContentSha256,
    operationalStatus: projection,
    now: input.now,
  });

  if (evaluated.posture === "qualification_only") {
    if (
      !input.isAutonomous
      && input.qualificationKind
      && record.requiredQualificationKinds.includes(input.qualificationKind)
    ) {
      return { allowed: true, posture: "qualification_only" };
    }
    return {
      allowed: false,
      posture: "qualification_only",
      reason: `Active qualification window (${record.deploymentId}) restricts dispatch to required qualification workflows (${record.requiredQualificationKinds.join(", ")}); unrelated dispatch is denied until operator acceptance.`,
    };
  }

  return {
    allowed: false,
    posture: evaluated.posture,
    reason: evaluated.pendingOperatorReason ?? "Qualification window restricts dispatch pending operator action.",
  };
}
