/**
 * Live `kontrol qualify external-reviewer` workflow (K-WAKE-R12-004, K-WAKE-R13-001..004,
 * K-WAKE-R14-001..005, K-WAKE-R15-001..004).
 *
 * Drives the canonical two-round `external_reviewer_round_trip` qualification
 * lifecycle through existing Kontrol authorities without browser automation:
 *   1. Read-only preflight: active operator-confirmed deployment qualification window,
 *      packaged release identity (including schemaVersion and toolSurfaceVersion),
 *      and active external reviewer enrollment.
 *   2. Bind the connected MCP server's live runtime identity positively to the
 *      inspected candidate (`buildId`, `candidateContentSha256`, `toolSurfaceVersion`,
 *      `schemaVersion`, `schemaContractOk === true`, `activeQualificationDeploymentId`)
 *      BEFORE any mutation (K-WAKE-R14-001).
 *   3. Fresh run: enforce create-only journal admission (before and inside the lock)
 *      and durably persist qualification intent, `clientMutationId`, and complete
 *      dispatch reservation identity (`dispatchPrincipalId`, `workspaceId`,
 *      `dispatchReservationKey`) BEFORE crossing the dispatch boundary
 *      (K-WAKE-R14-002, K-WAKE-R15-001).
 *   4. Journal persistence uses process-lifetime recoverable locking (never blind
 *      age-based deletion), monotonically increasing revisions with compare-and-swap,
 *      explicit lifecycle transitions, and parent-directory fsync (K-WAKE-R15-002).
 *   5. Resume (`--resume <qualificationId|workSessionId>`): fails closed on corrupted
 *      or missing journals unless explicit `--reconcile-missing-journal` proves
 *      complete dispatch provenance (K-WAKE-R14-004, K-WAKE-R15-004). Terminal resume
 *      evaluates current operational eligibility through `RuntimeQualificationReceiptStore`
 *      with deployment acceptance context while preserving historical admission
 *      (K-WAKE-R15-003).
 *   6. Derive the receipt subject from the exact verified execution evidence used by
 *      the authoritative receipt verifier (K-WAKE-R14-005), admit the receipt
 *      idempotently (K-WAKE-R14-003), and persist `qualificationReceiptId`,
 *      `qualificationEvidenceSha256`, and `qualifiedAt` in the journal.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { inspectDatabase, type DatabaseHandle } from "../../../db/client.js";
import { resolveActiveGeneration } from "../../../deployment/active-generation.js";
import { readQualificationWindowState } from "../../../deployment/qualification-window.js";
import { mcpServerVersionFromBuildMeta } from "../../../mcp/tool-logging.js";
import { readBuildIdentity } from "../../../runtime-identity.js";
import { ExternalReviewerEnrollmentStore } from "../../../reviewer-invocation/enrollment-store.js";
import { ReviewerInvocationStore } from "../../../reviewer-invocation/invocation-store.js";
import { resolveExternalReviewerQualificationSubject } from "../../../qualification/runtime-qualification.js";
import { verifyExternalReviewerRoundTripEvidenceInDb } from "../../../qualification/external-reviewer-evidence.js";
import {
  CURRENT_QUALIFICATION_CONTRACT_VERSION,
  RuntimeQualificationReceiptStore,
  type QualificationAcceptanceContext,
} from "../../../qualification/runtime-receipts.js";
import type { SqliteQueryLike } from "../../../qualification/external-execution-observations.js";
import { QualificationProgressReporter } from "../../qualification-progress.js";
import {
  connectReviewerMcp,
  createBudgetedMcpCaller,
  fetchLiveServerIdentity,
  flagValue,
  sleep,
  type LiveServerIdentity,
} from "../context.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";
import { prepareQualificationWorkspace } from "../fixture-workspace.js";
import { importQualificationReceipt } from "../receipt-import.js";

const QUALIFICATION_TASK =
  "Create or update qualification-marker.txt with version=1, submit for external review, wait for changes_requested feedback, update to version=2, and resubmit for final approval.";
const QUALIFICATION_TASK_SHA256 = createHash("sha256").update(QUALIFICATION_TASK, "utf8").digest("hex");
const HEX_SHA256_RE = /^[a-f0-9]{64}$/i;

const VALID_EXECUTION_STATUSES = new Set<ExternalQualificationExecutionStatus>([
  "prepared",
  "dispatching",
  "dispatch_uncertain",
  "dispatched",
  "awaiting_settlement",
  "awaiting_external_observations",
  "qualified",
  "failed",
  "cancelled",
]);

const ALLOWED_STATUS_TRANSITIONS: Record<
  ExternalQualificationExecutionStatus,
  ReadonlySet<ExternalQualificationExecutionStatus>
> = {
  prepared: new Set(["prepared", "dispatching", "failed", "cancelled"]),
  dispatching: new Set(["dispatching", "dispatch_uncertain", "dispatched", "failed", "cancelled"]),
  dispatch_uncertain: new Set(["dispatch_uncertain", "dispatching", "dispatched", "failed", "cancelled"]),
  dispatched: new Set(["dispatched", "awaiting_settlement", "awaiting_external_observations", "qualified", "failed", "cancelled"]),
  awaiting_settlement: new Set(["awaiting_settlement", "awaiting_external_observations", "qualified", "failed", "cancelled"]),
  awaiting_external_observations: new Set(["awaiting_external_observations", "qualified", "failed", "cancelled"]),
  qualified: new Set(["qualified"]),
  failed: new Set(["failed"]),
  cancelled: new Set(["cancelled"]),
};

export type ExternalQualificationExecutionStatus =
  | "prepared"
  | "dispatching"
  | "dispatch_uncertain"
  | "dispatched"
  | "awaiting_settlement"
  | "awaiting_external_observations"
  | "qualified"
  | "failed"
  | "cancelled";

export interface ExternalReviewerQualificationPreflight {
  ok: boolean;
  blockers: string[];
  stateDir: string;
  deploymentId?: string;
  windowOpenedAt?: string;
  windowExpiresAt?: string;
  candidateBuildId?: string;
  candidateContentSha256?: string;
  expectedToolSurfaceVersion?: string;
  expectedSchemaVersion?: number;
  enrollmentId?: string;
  enrollmentGeneration?: number;
  enrollmentOwnerPrincipalId?: string;
  transport?: string;
}

export interface ExternalQualificationExecution {
  qualificationId: string;
  revision: number;
  deploymentId: string;
  candidateBuildId: string;
  candidateContentSha256: string;
  expectedToolSurfaceVersion: string;
  expectedSchemaVersion: number;
  enrollmentId: string;
  enrollmentGeneration: number;
  transport: string;
  agentName: string;
  clientMutationId: string;
  dispatchPrincipalId?: string;
  dispatchReservationKey?: string;
  workspacePath?: string;
  workspaceId?: string;
  workSessionId?: string;
  routeId?: string;
  firstInvocationId?: string;
  secondInvocationId?: string;
  observationReceiptIds?: string[];
  qualificationReceiptId?: string;
  qualificationEvidenceSha256?: string;
  qualifiedAt?: string;
  lastError?: string;
  status: ExternalQualificationExecutionStatus;
  createdAt: string;
  updatedAt: string;
}

export type QualificationJournalResult =
  | { status: "missing" }
  | { status: "invalid"; reason: string }
  | {
      status: "valid";
      record: ExternalQualificationExecution;
    };

export interface QualificationResumeResult {
  historicallyAdmitted: boolean;
  currentlyQualified: boolean;
  receiptId?: string;
  staleReason?: string;
}

export interface WriteJournalOptions {
  createOnly?: boolean;
  expectedRevision?: number;
}

interface JournalLockMetadata {
  pid: number;
  bootId: string;
  holderId: string;
  createdAt: string;
}

let cachedBootId: string | undefined;
function readHostBootId(): string {
  if (cachedBootId) return cachedBootId;
  try {
    const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (raw) {
      cachedBootId = raw;
      return raw;
    }
  } catch { /* non-Linux fallback */ }
  cachedBootId = "unknown-boot";
  return cachedBootId;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists under another UID; only ESRCH proves absence.
    return code !== "ESRCH";
  }
}

function executionJournalDir(stateDir: string): string {
  return join(stateDir, "qualification-executions");
}

function isSafeJournalId(id: string): boolean {
  return Boolean(id) && !id.includes("/") && !id.includes("\\") && !id.includes("..");
}

function executionJournalPath(stateDir: string, id: string): string {
  return join(executionJournalDir(stateDir), `external-reviewer-${id}.json`);
}

export function computeInitialDispatchReservationKey(
  ownerPrincipalId: string,
  workspaceSessionId: string,
  clientMutationId: string,
): string {
  return createHash("sha256")
    .update(["initial-dispatch-v1", ownerPrincipalId, workspaceSessionId, clientMutationId].join("\n"))
    .digest("hex");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function fsyncDirectory(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dirPath, "r");
    fsyncSync(fd);
  } catch {
    // Best-effort on filesystems that do not support directory fsync.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch { /* ignore */ }
    }
  }
}

function validateExternalQualificationExecution(
  raw: unknown,
): { ok: true; record: ExternalQualificationExecution } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "Journal content must be a JSON object." };
  }
  const obj = raw as Record<string, unknown>;
  const requiredStrings = [
    "qualificationId",
    "deploymentId",
    "candidateBuildId",
    "candidateContentSha256",
    "expectedToolSurfaceVersion",
    "enrollmentId",
    "transport",
    "agentName",
    "clientMutationId",
    "createdAt",
    "updatedAt",
  ] as const;
  for (const field of requiredStrings) {
    if (!isNonEmptyString(obj[field])) {
      return { ok: false, reason: `Journal missing or invalid required string field "${field}".` };
    }
  }
  if (!isPositiveInt(obj.revision)) {
    return { ok: false, reason: `Journal field "revision" must be a positive integer.` };
  }
  if (!HEX_SHA256_RE.test(String(obj.candidateContentSha256))) {
    return { ok: false, reason: `Journal field "candidateContentSha256" is not a valid 64-char hex digest.` };
  }
  if (!isPositiveInt(obj.expectedSchemaVersion)) {
    return { ok: false, reason: `Journal field "expectedSchemaVersion" must be a positive integer.` };
  }
  if (!isPositiveInt(obj.enrollmentGeneration)) {
    return { ok: false, reason: `Journal field "enrollmentGeneration" must be a positive integer.` };
  }
  if (
    typeof obj.status !== "string"
    || !VALID_EXECUTION_STATUSES.has(obj.status as ExternalQualificationExecutionStatus)
  ) {
    return { ok: false, reason: `Journal has invalid status "${String(obj.status)}".` };
  }
  const optionalStrings = [
    "dispatchPrincipalId",
    "dispatchReservationKey",
    "workspacePath",
    "workspaceId",
    "workSessionId",
    "routeId",
    "firstInvocationId",
    "secondInvocationId",
    "qualificationReceiptId",
    "qualificationEvidenceSha256",
    "qualifiedAt",
    "lastError",
  ] as const;
  for (const field of optionalStrings) {
    if (obj[field] !== undefined && !isNonEmptyString(obj[field])) {
      return { ok: false, reason: `Journal optional field "${field}" must be a non-empty string when present.` };
    }
  }
  if (
    obj.dispatchReservationKey !== undefined
    && !HEX_SHA256_RE.test(String(obj.dispatchReservationKey))
  ) {
    return { ok: false, reason: `Journal field "dispatchReservationKey" is not a valid 64-char hex digest.` };
  }
  if (
    obj.qualificationEvidenceSha256 !== undefined
    && !HEX_SHA256_RE.test(String(obj.qualificationEvidenceSha256))
  ) {
    return { ok: false, reason: `Journal field "qualificationEvidenceSha256" is not a valid 64-char hex digest.` };
  }
  if (obj.observationReceiptIds !== undefined) {
    if (
      !Array.isArray(obj.observationReceiptIds)
      || obj.observationReceiptIds.some((id) => !isNonEmptyString(id))
    ) {
      return { ok: false, reason: `Journal field "observationReceiptIds" must be an array of non-empty strings.` };
    }
  }
  return { ok: true, record: obj as unknown as ExternalQualificationExecution };
}

function parseJournalFile(filePath: string): QualificationJournalResult {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      status: "invalid",
      reason: `Failed to read journal "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      status: "invalid",
      reason: `Corrupted journal JSON at "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const validated = validateExternalQualificationExecution(parsed);
  if (!validated.ok) {
    return { status: "invalid", reason: `${validated.reason} (${filePath})` };
  }
  return { status: "valid", record: validated.record };
}

/**
 * K-WAKE-R14-004: Explicitly distinguish missing, invalid/corrupted, and valid
 * qualification execution journals. Supports lookup by either `qualificationId`
 * or `workSessionId`.
 */
export function readExternalQualificationJournal(
  stateDir: string,
  idOrWorkSessionId: string,
): QualificationJournalResult {
  const key = idOrWorkSessionId.trim();
  if (!isSafeJournalId(key)) {
    return { status: "invalid", reason: `Invalid qualification journal identifier "${idOrWorkSessionId}".` };
  }
  const directPath = executionJournalPath(stateDir, key);
  if (existsSync(directPath)) {
    return parseJournalFile(directPath);
  }

  const dir = executionJournalDir(stateDir);
  if (!existsSync(dir)) {
    return { status: "missing" };
  }

  let entries: string[];
  try {
    entries = readdirSync(dir).filter((name) => name.startsWith("external-reviewer-") && name.endsWith(".json"));
  } catch (err) {
    return {
      status: "invalid",
      reason: `Failed to inspect qualification journal directory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const matches: ExternalQualificationExecution[] = [];
  for (const name of entries) {
    const candidatePath = join(dir, name);
    let rawText: string;
    try {
      rawText = readFileSync(candidatePath, "utf8");
    } catch {
      continue;
    }
    if (!rawText.includes(key)) continue;
    const res = parseJournalFile(candidatePath);
    if (res.status === "invalid") {
      return res;
    }
    if (res.status === "valid" && (res.record.qualificationId === key || res.record.workSessionId === key)) {
      matches.push(res.record);
    }
  }

  if (matches.length === 1) {
    return { status: "valid", record: matches[0]! };
  }
  if (matches.length > 1) {
    return {
      status: "invalid",
      reason: `Ambiguous qualification journals: ${matches.length} records match "${key}".`,
    };
  }
  return { status: "missing" };
}

export function readExternalQualificationExecution(
  stateDir: string,
  idOrWorkSessionId: string,
): ExternalQualificationExecution | undefined {
  const res = readExternalQualificationJournal(stateDir, idOrWorkSessionId);
  return res.status === "valid" ? res.record : undefined;
}

function parseLockMetadata(lockPath: string): JournalLockMetadata | undefined {
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    if (!raw) return undefined;
    const obj = JSON.parse(raw) as Partial<JournalLockMetadata>;
    if (
      typeof obj.pid === "number"
      && Number.isInteger(obj.pid)
      && obj.pid > 0
      && typeof obj.bootId === "string"
      && obj.bootId.length > 0
      && typeof obj.holderId === "string"
      && obj.holderId.length > 0
    ) {
      return obj as JournalLockMetadata;
    }
  } catch { /* ignore unreadable/partially-written lockfile */ }
  return undefined;
}

function isLockOwnerPositivelyDead(meta: JournalLockMetadata): boolean {
  const currentBootId = readHostBootId();
  if (currentBootId !== "unknown-boot" && meta.bootId !== "unknown-boot" && meta.bootId !== currentBootId) {
    return true;
  }
  return !isPidAlive(meta.pid);
}

/**
 * K-WAKE-R15-002: Process-lifetime recoverable journal lock.
 * Records `{ pid, bootId, holderId, createdAt }` inside the lockfile and ONLY
 * reclaims an existing lock when its owning process/boot is positively proven
 * dead (never by timestamp age).
 */
export function acquireQualificationJournalLock(
  stateDir: string,
  qualificationId: string,
): { lockPath: string; fd: number; holderId: string } {
  if (!isSafeJournalId(qualificationId)) {
    throw new Error(`Invalid qualificationId "${qualificationId}".`);
  }
  const dir = executionJournalDir(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = executionJournalPath(stateDir, qualificationId);
  const lockPath = `${filePath}.lock`;
  const holderId = randomUUID();
  const maxAttempts = 40;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      const meta: JournalLockMetadata = {
        pid: process.pid,
        bootId: readHostBootId(),
        holderId,
        createdAt: new Date().toISOString(),
      };
      try {
        writeSync(fd, `${JSON.stringify(meta)}\n`, undefined, "utf8");
        fsyncSync(fd);
      } catch (writeErr) {
        try { closeSync(fd); } catch { /* ignore */ }
        try { unlinkSync(lockPath); } catch { /* ignore */ }
        throw writeErr;
      }
      return { lockPath, fd, holderId };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        throw err;
      }
      const existingMeta = parseLockMetadata(lockPath);
      if (existingMeta && isLockOwnerPositivelyDead(existingMeta)) {
        // K-WAKE-R16-002: Ownership-safe dead-lock reclamation.
        // Serialize reclamation per exact dead holderId via O_EXCL and re-verify
        // that lockPath still belongs to that exact dead holderId before unlinking,
        // so concurrent reclaimers can NEVER displace a newly acquired live lock.
        const reclaimGatePath = `${lockPath}.reclaim-${existingMeta.holderId}`;
        let gateFd: number | undefined;
        try {
          gateFd = openSync(reclaimGatePath, "wx", 0o600);
          const gateMeta: JournalLockMetadata = {
            pid: process.pid,
            bootId: readHostBootId(),
            holderId,
            createdAt: new Date().toISOString(),
          };
          writeSync(gateFd, `${JSON.stringify(gateMeta)}\n`, undefined, "utf8");
          fsyncSync(gateFd);
          const currentLockMeta = parseLockMetadata(lockPath);
          if (currentLockMeta && currentLockMeta.holderId === existingMeta.holderId && isLockOwnerPositivelyDead(currentLockMeta)) {
            try {
              unlinkSync(lockPath);
            } catch { /* already gone */ }
          }
        } catch (reclaimErr) {
          const rCode = (reclaimErr as NodeJS.ErrnoException | undefined)?.code;
          if (rCode === "EEXIST") {
            const gateOwner = parseLockMetadata(reclaimGatePath);
            if (gateOwner && isLockOwnerPositivelyDead(gateOwner)) {
              try { unlinkSync(reclaimGatePath); } catch { /* ignore */ }
            }
          }
        } finally {
          if (gateFd !== undefined) {
            try { closeSync(gateFd); } catch { /* ignore */ }
            try { unlinkSync(reclaimGatePath); } catch { /* ignore */ }
          }
        }
        continue;
      }
      // Brief synchronous spin-wait bounded to ~200ms total for live concurrent writers.
      const until = Date.now() + 5;
      while (Date.now() < until) {
        /* wait */
      }
    }
  }
  throw new Error(`Qualification journal lock busy at "${lockPath}"; refusing concurrent write.`);
}

export function releaseQualificationJournalLock(handle: { lockPath: string; fd: number; holderId: string }): void {
  try {
    closeSync(handle.fd);
  } catch { /* ignore */ }
  try {
    const current = parseLockMetadata(handle.lockPath);
    if (!current || current.holderId === handle.holderId) {
      unlinkSync(handle.lockPath);
    }
  } catch { /* ignore */ }
}

/**
 * K-WAKE-R14-004, K-WAKE-R15-001, K-WAKE-R15-002:
 * Atomic, permission-restricted (0o700 dir / 0o600 file), recoverable-lock
 * protected journal write with create-only admission, monotonic revision
 * compare-and-swap, explicit lifecycle transition enforcement, and parent
 * directory fsync.
 */
export function writeExternalQualificationExecution(
  stateDir: string,
  record: ExternalQualificationExecution,
  options?: WriteJournalOptions,
): string {
  const validated = validateExternalQualificationExecution(record);
  if (!validated.ok) {
    throw new Error(`Refusing to persist invalid qualification journal: ${validated.reason}`);
  }
  if (!isSafeJournalId(record.qualificationId)) {
    throw new Error(`Invalid qualificationId "${record.qualificationId}".`);
  }
  const dir = executionJournalDir(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = executionJournalPath(stateDir, record.qualificationId);
  const lockHandle = acquireQualificationJournalLock(stateDir, record.qualificationId);
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    const fileExists = existsSync(filePath);
    if (options?.createOnly) {
      if (fileExists) {
        throw new Error(
          `Qualification journal "${record.qualificationId}" already exists; use --resume ${record.qualificationId}.`,
        );
      }
      if (record.revision !== 1) {
        throw new Error(
          `Create-only qualification journal "${record.qualificationId}" must start at revision 1 (got ${record.revision}).`,
        );
      }
    } else if (fileExists) {
      const currentRes = parseJournalFile(filePath);
      if (currentRes.status !== "valid") {
        throw new Error(
          `Refusing to overwrite corrupted qualification journal "${record.qualificationId}": ${currentRes.status === "invalid" ? currentRes.reason : "missing"}`,
        );
      }
      const current = currentRes.record;
      const expectedRev = options?.expectedRevision ?? current.revision;
      if (current.revision !== expectedRev) {
        throw new Error(
          `Qualification journal "${record.qualificationId}" revision conflict: expected revision ${expectedRev}, found revision ${current.revision} (status=${current.status}).`,
        );
      }
      if (record.revision !== current.revision + 1) {
        throw new Error(
          `Qualification journal "${record.qualificationId}" must increment revision monotonically from ${current.revision} to ${current.revision + 1} (got ${record.revision}).`,
        );
      }
      const allowedNext = ALLOWED_STATUS_TRANSITIONS[current.status];
      if (!allowedNext.has(record.status)) {
        throw new Error(
          `Disallowed qualification lifecycle transition "${current.status}" -> "${record.status}" for "${record.qualificationId}".`,
        );
      }
    } else if (options?.expectedRevision !== undefined) {
      throw new Error(
        `Qualification journal "${record.qualificationId}" expected revision ${options.expectedRevision} does not exist.`,
      );
    }

    const payload = `${JSON.stringify(record, null, 2)}\n`;
    const fd = openSync(tmpPath, "w", 0o600);
    try {
      writeSync(fd, payload, undefined, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
    fsyncDirectory(dir);
    return filePath;
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch { /* ignore cleanup error */ }
    throw err;
  } finally {
    releaseQualificationJournalLock(lockHandle);
  }
}

/**
 * Pure read-only preflight validator for `kontrol qualify external-reviewer`
 * (K-WAKE-R13-004, K-WAKE-R14-001: uses `inspectDatabase`, never writable `openDatabase`).
 */
export function preflightExternalReviewerQualification(input: {
  stateDir: string;
  enrollmentId: string;
  artifactPath?: string;
  now?: Date;
}): ExternalReviewerQualificationPreflight {
  const blockers: string[] = [];
  const now = input.now ?? new Date();
  const winState = readQualificationWindowState(input.stateDir);
  let deploymentId: string | undefined;
  let windowOpenedAt: string | undefined;
  let windowExpiresAt: string | undefined;
  let candidateBuildId: string | undefined;
  let candidateContentSha256: string | undefined;

  if (winState.status === "none") {
    blockers.push("No active deployment qualification window (qualification-window.json) found.");
  } else if (winState.status === "invalid") {
    blockers.push(`Deployment qualification window is invalid: ${winState.reason}`);
  } else {
    const rec = winState.record;
    if (rec.status !== "active") {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" is in status "${rec.status}", expected "active".`);
    }
    if (!rec.authorization?.operatorConfirmed) {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" lacks operator confirmation.`);
    }
    if (Date.parse(rec.expiresAt) <= now.getTime()) {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" expired at ${rec.expiresAt}.`);
    }
    if (!rec.requiredQualificationKinds.includes("external_reviewer_round_trip")) {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" does not include external_reviewer_round_trip.`);
    }
    deploymentId = rec.deploymentId;
    windowOpenedAt = rec.openedAt;
    windowExpiresAt = rec.expiresAt;
    candidateBuildId = rec.candidateBuildId;
    candidateContentSha256 = rec.candidateContentSha256;
  }

  const active = resolveActiveGeneration({ stateDir: input.stateDir });
  const artifactPath = input.artifactPath ?? active?.artifactPath;
  const buildMeta = artifactPath ? readBuildIdentity(join(artifactPath, "build-meta.json")) : undefined;
  const expectedToolSurfaceVersion = buildMeta ? mcpServerVersionFromBuildMeta(buildMeta) : undefined;
  const expectedSchemaVersion =
    typeof buildMeta?.schemaVersion === "number" && Number.isInteger(buildMeta.schemaVersion) && buildMeta.schemaVersion > 0
      ? buildMeta.schemaVersion
      : undefined;

  if (!buildMeta?.buildId || !buildMeta?.contentSha256) {
    blockers.push("Active candidate artifact build-meta.json with buildId and contentSha256 is required.");
  } else {
    if (candidateBuildId && buildMeta.buildId !== candidateBuildId) {
      blockers.push(`Active buildId "${buildMeta.buildId}" does not match qualification window candidateBuildId "${candidateBuildId}".`);
    }
    if (candidateContentSha256 && buildMeta.contentSha256 !== candidateContentSha256) {
      blockers.push("Active artifact contentSha256 does not match qualification window candidateContentSha256.");
    }
    if (!expectedToolSurfaceVersion || !expectedToolSurfaceVersion.trim()) {
      blockers.push("Active candidate artifact build-meta.json must resolve a non-empty toolSurfaceVersion.");
    }
    if (expectedSchemaVersion === undefined) {
      blockers.push("Active candidate artifact build-meta.json must declare a positive integer schemaVersion.");
    }
  }

  let enrollmentGeneration: number | undefined;
  let enrollmentOwnerPrincipalId: string | undefined;
  let transport: string | undefined;
  let db: DatabaseHandle | undefined;
  try {
    db = inspectDatabase(input.stateDir);
    const enrollments = new ExternalReviewerEnrollmentStore(db);
    const enr = enrollments.get(input.enrollmentId);
    if (!enr) {
      blockers.push(`External reviewer enrollment "${input.enrollmentId}" was not found.`);
    } else if (enr.status !== "active") {
      blockers.push(`External reviewer enrollment "${input.enrollmentId}" is "${enr.status}", expected "active".`);
    } else {
      enrollmentGeneration = enr.generation;
      enrollmentOwnerPrincipalId = enr.ownerPrincipalId;
      transport = enr.transport;
    }
  } catch (err) {
    blockers.push(`Read-only database inspection failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    db?.close();
  }

  return {
    ok: blockers.length === 0,
    blockers,
    stateDir: input.stateDir,
    deploymentId,
    windowOpenedAt,
    windowExpiresAt,
    candidateBuildId,
    candidateContentSha256,
    expectedToolSurfaceVersion,
    expectedSchemaVersion,
    enrollmentId: input.enrollmentId,
    enrollmentGeneration,
    enrollmentOwnerPrincipalId,
    transport,
  };
}

/**
 * K-WAKE-R13-004 & K-WAKE-R14-001: Positively bind the connected MCP server's
 * complete live runtime identity to the locally inspected candidate and
 * deployment BEFORE any mutating call. Missing, malformed, or mismatched fields
 * all fail closed.
 */
export function assertExactQualificationTarget(input: {
  liveRuntimeIdentity: Pick<
    LiveServerIdentity,
    | "buildId"
    | "toolSurfaceVersion"
    | "candidateContentSha256"
    | "schemaVersion"
    | "schemaContractOk"
    | "activeQualificationDeploymentId"
  >;
  candidateBuildId: string;
  candidateContentSha256: string;
  expectedToolSurfaceVersion: string;
  expectedDeploymentId: string;
  expectedSchemaVersion: number;
}): void {
  const { liveRuntimeIdentity: live } = input;
  if (
    !isNonEmptyString(input.candidateBuildId)
    || !isNonEmptyString(live.buildId)
    || live.buildId === "unknown"
    || live.buildId !== input.candidateBuildId
  ) {
    throw new Error(
      `Qualification target buildId unverified: connected "${String(live.buildId ?? "missing")}" does not match candidate buildId "${String(input.candidateBuildId ?? "missing")}"; refusing to mutate target server.`,
    );
  }
  if (
    !HEX_SHA256_RE.test(input.candidateContentSha256 ?? "")
    || !isNonEmptyString(live.candidateContentSha256)
    || !HEX_SHA256_RE.test(live.candidateContentSha256)
    || live.candidateContentSha256 !== input.candidateContentSha256
  ) {
    throw new Error(
      `Qualification candidate identity unverified: connected candidateContentSha256 "${String(live.candidateContentSha256 ?? "missing")}" does not match expected candidate digest "${String(input.candidateContentSha256 ?? "missing")}"; refusing to mutate target server.`,
    );
  }
  if (
    !isNonEmptyString(input.expectedToolSurfaceVersion)
    || input.expectedToolSurfaceVersion === "unknown"
    || !isNonEmptyString(live.toolSurfaceVersion)
    || live.toolSurfaceVersion === "unknown"
    || live.toolSurfaceVersion !== input.expectedToolSurfaceVersion
  ) {
    throw new Error(
      `Qualification toolSurfaceVersion unverified: connected "${String(live.toolSurfaceVersion ?? "missing")}" does not match candidate toolSurfaceVersion "${String(input.expectedToolSurfaceVersion ?? "missing")}"; refusing to mutate target server.`,
    );
  }
  if (live.schemaContractOk !== true) {
    throw new Error(
      `Qualification schema contract unverified (schemaContractOk=${String(live.schemaContractOk)}, schemaVersion=${String(live.schemaVersion ?? "missing")}); refusing to mutate target server.`,
    );
  }
  if (
    !isPositiveInt(input.expectedSchemaVersion)
    || !isPositiveInt(live.schemaVersion)
    || live.schemaVersion !== input.expectedSchemaVersion
  ) {
    throw new Error(
      `Qualification schema version unverified: connected schemaVersion=${String(live.schemaVersion ?? "missing")} does not match expected schemaVersion=${String(input.expectedSchemaVersion)}; refusing to mutate target server.`,
    );
  }
  if (
    !isNonEmptyString(input.expectedDeploymentId)
    || !isNonEmptyString(live.activeQualificationDeploymentId)
    || live.activeQualificationDeploymentId !== input.expectedDeploymentId
  ) {
    throw new Error(
      `Qualification deployment identity unverified: connected activeQualificationDeploymentId "${String(live.activeQualificationDeploymentId ?? "missing")}" does not match expected deployment "${String(input.expectedDeploymentId ?? "missing")}"; refusing to mutate target server.`,
    );
  }
}

export interface ResolvedExecutionObservations {
  complete: boolean;
  observationIds: string[];
  missingInvocationIds: string[];
}

/**
 * K-WAKE-R13-002: Discover or validate independently recorded external execution
 * observations from SQLite. Never creates or synthesizes observations.
 */
export function resolveExistingExecutionObservations(
  sqlite: SqliteQueryLike,
  input: {
    deploymentId: string;
    buildId: string;
    candidateContentSha256: string;
    enrollmentId: string;
    enrollmentGeneration: number;
    invocations: Array<{ id: string; claimGeneration?: number; pickedUpAt?: string }>;
    providedObservationIds?: Array<string | undefined>;
  },
): ResolvedExecutionObservations {
  const resolved: string[] = [];
  const missing: string[] = [];

  for (let idx = 0; idx < input.invocations.length; idx++) {
    const inv = input.invocations[idx]!;
    const explicitId = input.providedObservationIds?.[idx]?.trim();
    if (explicitId) {
      const row = sqlite.prepare(`
        select id,
               invocation_id as invocationId,
               enrollment_id as enrollmentId,
               enrollment_generation as enrollmentGeneration,
               claim_generation as claimGeneration,
               build_id as buildId,
               deployment_id as deploymentId,
               candidate_content_sha256 as candidateContentSha256,
               observed_invocation_claimed_at as observedInvocationClaimedAt,
               observation_kind as observationKind
          from external_execution_observations
         where id = ?
         limit 1
      `).get(explicitId) as {
        id?: string;
        invocationId?: string;
        enrollmentId?: string;
        enrollmentGeneration?: number;
        claimGeneration?: number | null;
        buildId?: string;
        deploymentId?: string | null;
        candidateContentSha256?: string | null;
        observedInvocationClaimedAt?: string;
        observationKind?: string;
      } | undefined;
      if (
        !row?.id
        || row.invocationId !== inv.id
        || row.enrollmentId !== input.enrollmentId
        || row.enrollmentGeneration !== input.enrollmentGeneration
        || (inv.claimGeneration !== undefined && row.claimGeneration !== inv.claimGeneration)
        || row.buildId !== input.buildId
        || row.deploymentId !== input.deploymentId
        || row.candidateContentSha256 !== input.candidateContentSha256
        || (inv.pickedUpAt && row.observedInvocationClaimedAt !== inv.pickedUpAt)
        || (row.observationKind !== "provider_attested" && row.observationKind !== "operator_controlled")
      ) {
        throw new Error(
          `Provided observation "${explicitId}" is not a valid independently recorded observation for invocation "${inv.id}" (deployment=${input.deploymentId}, build=${input.buildId}, enrollment=${input.enrollmentId}@${input.enrollmentGeneration}).`,
        );
      }
      resolved.push(row.id);
      continue;
    }

    const row = sqlite.prepare(`
      select id
        from external_execution_observations
       where invocation_id = ?
         and enrollment_id = ?
         and enrollment_generation = ?
         and build_id = ?
         and deployment_id = ?
         and candidate_content_sha256 = ?
         and observation_kind in ('provider_attested', 'operator_controlled')
         and (? is null or claim_generation = ?)
         and (? is null or observed_invocation_claimed_at = ?)
       order by created_at desc
       limit 1
    `).get(
      inv.id,
      input.enrollmentId,
      input.enrollmentGeneration,
      input.buildId,
      input.deploymentId,
      input.candidateContentSha256,
      inv.claimGeneration ?? null,
      inv.claimGeneration ?? null,
      inv.pickedUpAt ?? null,
      inv.pickedUpAt ?? null,
    ) as { id?: string } | undefined;

    if (row?.id) {
      resolved.push(row.id);
    } else {
      missing.push(inv.id);
    }
  }

  return {
    complete: missing.length === 0 && resolved.length === input.invocations.length,
    observationIds: resolved,
    missingInvocationIds: missing,
  };
}

function validatePersistedExternalRouteAndSession(
  sqlite: SqliteQueryLike,
  input: {
    workSessionId: string;
    expectedEnrollmentId: string;
    expectedTransport: string;
    expectedRouteId?: string;
    requireActiveRoute: boolean;
    requireQualificationTaskProvenance?: boolean;
    expectedDispatchPrincipalId?: string;
    windowOpenedAt?: string;
    windowExpiresAt?: string;
    providedMutationId?: string;
  },
): {
  routeId: string;
  workspaceSessionId?: string;
  dispatchPrincipalId?: string;
  dispatchReservationKey?: string;
} {
  const ws = sqlite.prepare(`
    select id,
           workspace_session_id as workspaceSessionId,
           completion_policy as completionPolicy,
           workflow_mode as workflowMode,
           principal_id as principalId,
           owner_context_id as ownerContextId,
           task_text as taskText,
           task_sha256 as taskSha256,
           created_at as createdAt
      from work_sessions
     where id = ?
     limit 1
  `).get(input.workSessionId) as {
    id?: string;
    workspaceSessionId?: string;
    completionPolicy?: string;
    workflowMode?: string;
    principalId?: string | null;
    ownerContextId?: string | null;
    taskText?: string | null;
    taskSha256?: string | null;
    createdAt?: string | null;
  } | undefined;
  if (!ws?.id) {
    throw new Error(`Work session "${input.workSessionId}" was not found in durable state.`);
  }
  if (ws.completionPolicy !== "reviewer_approval_required" && ws.completionPolicy !== "webui_approval_required") {
    throw new Error(
      `Work session "${input.workSessionId}" has completionPolicy "${String(ws.completionPolicy)}", expected "reviewer_approval_required".`,
    );
  }
  if (ws.workflowMode !== "kontrol_enforced") {
    throw new Error(
      `Work session "${input.workSessionId}" has workflowMode "${String(ws.workflowMode)}", expected "kontrol_enforced".`,
    );
  }

  const persistedPrincipal = ws.principalId ?? ws.ownerContextId ?? undefined;
  let dispatchReservationKey: string | undefined;

  if (input.requireQualificationTaskProvenance) {
    // K-WAKE-R15-004: Complete missing-journal reconciliation provenance.
    const taskMatches = ws.taskText === QUALIFICATION_TASK || ws.taskSha256 === QUALIFICATION_TASK_SHA256;
    if (!taskMatches) {
      throw new Error(
        `Unrecoverable missing journal for work session "${input.workSessionId}": session task does not match canonical external_reviewer_round_trip qualification task.`,
      );
    }
    if (!isNonEmptyString(ws.workspaceSessionId)) {
      throw new Error(
        `Unrecoverable missing journal for work session "${input.workSessionId}": workspace_session_id is missing.`,
      );
    }
    if (
      input.expectedDispatchPrincipalId
      && persistedPrincipal
      && persistedPrincipal !== input.expectedDispatchPrincipalId
    ) {
      throw new Error(
        `Unrecoverable missing journal for work session "${input.workSessionId}": session principal "${persistedPrincipal}" does not match authenticated dispatch principal "${input.expectedDispatchPrincipalId}".`,
      );
    }
    const createdMs = ws.createdAt ? Date.parse(ws.createdAt) : NaN;
    const openedMs = input.windowOpenedAt ? Date.parse(input.windowOpenedAt) : NaN;
    const expiresMs = input.windowExpiresAt ? Date.parse(input.windowExpiresAt) : NaN;
    if (
      !Number.isFinite(createdMs)
      || (Number.isFinite(openedMs) && createdMs < openedMs)
      || (Number.isFinite(expiresMs) && createdMs > expiresMs)
    ) {
      throw new Error(
        `Unrecoverable missing journal for work session "${input.workSessionId}": session createdAt "${String(ws.createdAt ?? "missing")}" is outside active qualification deployment window [${String(input.windowOpenedAt ?? "?")}, ${String(input.windowExpiresAt ?? "?")}].`,
      );
    }

    const acceptedAttempt = sqlite.prepare(`
      select r.run_id as runId, a.status as attemptStatus
        from acp_runs r
        join acp_run_dispatch_attempts a on a.run_id = r.run_id
       where r.work_session_id = ?
         and a.status = 'accepted'
       order by a.attempt_number desc
       limit 1
    `).get(input.workSessionId) as { runId?: string; attemptStatus?: string } | undefined;
    if (!acceptedAttempt?.runId) {
      throw new Error(
        `Unrecoverable missing journal for work session "${input.workSessionId}": no accepted ACP dispatch attempt found.`,
      );
    }

    const reservation = sqlite.prepare(`
      select reservation_key as reservationKey,
             task_fingerprint as taskFingerprint
        from initial_dispatch_reservations
       where work_session_id = ?
       limit 1
    `).get(input.workSessionId) as { reservationKey?: string; taskFingerprint?: string } | undefined;
    if (!reservation?.reservationKey || !reservation?.taskFingerprint) {
      throw new Error(
        `Unrecoverable missing journal for work session "${input.workSessionId}": original initial_dispatch_reservations provenance record not found.`,
      );
    }
    const effectivePrincipal = input.expectedDispatchPrincipalId ?? persistedPrincipal;
    if (input.providedMutationId && effectivePrincipal) {
      const expectedKey = computeInitialDispatchReservationKey(
        effectivePrincipal,
        ws.workspaceSessionId,
        input.providedMutationId,
      );
      if (reservation.reservationKey !== expectedKey) {
        throw new Error(
          `Unrecoverable missing journal for work session "${input.workSessionId}": provided mutationId does not match persisted initial_dispatch_reservations key.`,
        );
      }
    }
    dispatchReservationKey = reservation.reservationKey;
  }

  const route = sqlite.prepare(`
    select id,
           status,
           reviewer_transport as reviewerTransport,
           enrollment_id as enrollmentId,
           settlement_mode as settlementMode
      from review_routes
     where work_session_id = ?
     order by updated_at desc
     limit 1
  `).get(input.workSessionId) as {
    id?: string;
    status?: string;
    reviewerTransport?: string | null;
    enrollmentId?: string | null;
    settlementMode?: string | null;
  } | undefined;
  if (!route?.id) {
    throw new Error(`No persisted external review route found for work session "${input.workSessionId}".`);
  }
  if (input.expectedRouteId && route.id !== input.expectedRouteId) {
    throw new Error(
      `Returned reviewRouteId "${input.expectedRouteId}" does not match persisted route "${route.id}" for work session "${input.workSessionId}".`,
    );
  }
  if (input.requireActiveRoute && route.status !== "active") {
    throw new Error(`Persisted review route "${route.id}" is "${String(route.status)}", expected "active".`);
  }
  if (route.enrollmentId !== input.expectedEnrollmentId) {
    throw new Error(
      `Persisted review route "${route.id}" is bound to enrollment "${String(route.enrollmentId)}", expected "${input.expectedEnrollmentId}".`,
    );
  }
  if (route.reviewerTransport !== input.expectedTransport) {
    throw new Error(
      `Persisted review route "${route.id}" uses transport "${String(route.reviewerTransport)}", expected "${input.expectedTransport}".`,
    );
  }
  if (route.settlementMode !== "reviewer_only") {
    throw new Error(
      `Persisted review route "${route.id}" uses settlementMode "${String(route.settlementMode)}", expected "reviewer_only".`,
    );
  }
  return {
    routeId: route.id,
    workspaceSessionId: ws.workspaceSessionId,
    dispatchPrincipalId: persistedPrincipal,
    dispatchReservationKey,
  };
}

function assertJournalMatchesPreflight(
  prior: ExternalQualificationExecution,
  preflight: ExternalReviewerQualificationPreflight,
  enrollmentId: string,
  resumeId: string,
  currentDispatchPrincipalId: string,
): void {
  if (prior.enrollmentId !== enrollmentId) {
    throw new Error(
      `Resumed qualification "${resumeId}" belongs to enrollment "${prior.enrollmentId}", not "${enrollmentId}".`,
    );
  }
  if (prior.enrollmentGeneration !== preflight.enrollmentGeneration) {
    throw new Error(
      `Resumed qualification "${resumeId}" belongs to enrollment generation ${prior.enrollmentGeneration}, not current generation ${String(preflight.enrollmentGeneration)}.`,
    );
  }
  if (prior.transport !== preflight.transport) {
    throw new Error(
      `Resumed qualification "${resumeId}" uses transport "${prior.transport}", not current transport "${String(preflight.transport)}".`,
    );
  }
  if (prior.deploymentId !== preflight.deploymentId) {
    throw new Error(
      `Resumed qualification "${resumeId}" belongs to deployment "${prior.deploymentId}", not current deployment "${String(preflight.deploymentId)}".`,
    );
  }
  if (prior.candidateBuildId !== preflight.candidateBuildId) {
    throw new Error(
      `Resumed qualification "${resumeId}" belongs to build "${prior.candidateBuildId}", not current candidate build "${String(preflight.candidateBuildId)}".`,
    );
  }
  if (prior.candidateContentSha256 !== preflight.candidateContentSha256) {
    throw new Error(
      `Resumed qualification "${resumeId}" belongs to candidate digest "${prior.candidateContentSha256}", not current candidate digest "${String(preflight.candidateContentSha256)}".`,
    );
  }
  if (prior.expectedToolSurfaceVersion !== preflight.expectedToolSurfaceVersion) {
    throw new Error(
      `Resumed qualification "${resumeId}" belongs to toolSurfaceVersion "${prior.expectedToolSurfaceVersion}", not current "${String(preflight.expectedToolSurfaceVersion)}".`,
    );
  }
  if (prior.expectedSchemaVersion !== preflight.expectedSchemaVersion) {
    throw new Error(
      `Resumed qualification "${resumeId}" belongs to schemaVersion ${prior.expectedSchemaVersion}, not current ${String(preflight.expectedSchemaVersion)}.`,
    );
  }
  if (
    !isNonEmptyString(prior.dispatchPrincipalId)
    || prior.dispatchPrincipalId !== currentDispatchPrincipalId
  ) {
    throw new Error(
      `Resumed qualification "${resumeId}" belongs to dispatch principal "${String(prior.dispatchPrincipalId ?? "missing")}", not current authenticated principal "${currentDispatchPrincipalId}"; refusing to resume across credentials.`,
    );
  }
}

/**
 * K-WAKE-R15-003: Evaluate both historical admission AND current operational
 * eligibility via the canonical `RuntimeQualificationReceiptStore.current()`
 * authority with exact deployment acceptance context.
 */
export function evaluateResumedReceiptEligibility(
  db: DatabaseHandle,
  input: {
    receiptId: string;
    buildId: string;
    toolSurfaceVersion: string;
    workSessionId: string;
    routeId: string;
    enrollmentId: string;
    stateDir: string;
    expectedEvidenceSha256?: string;
    acceptanceContext: QualificationAcceptanceContext;
    now?: Date;
  },
): {
  eligibility: QualificationResumeResult;
  receipt?: Record<string, unknown>;
} {
  const now = input.now ?? new Date();
  const row = db.sqlite.prepare(`
    select id,
           kind,
           build_id as buildId,
           tool_surface_version as toolSurfaceVersion,
           subject_fingerprint as subjectFingerprint,
           status,
           assurance_class as assuranceClass,
           contract_version as contractVersion,
           evidence_json as evidenceJson,
           evidence_sha256 as evidenceSha256,
           created_at as createdAt,
           expires_at as expiresAt,
           work_session_id as workSessionId,
           route_id as routeId
      from runtime_qualification_receipts
     where id = ?
     limit 1
  `).get(input.receiptId) as {
    id?: string;
    kind?: string;
    buildId?: string;
    toolSurfaceVersion?: string;
    subjectFingerprint?: string;
    status?: string;
    assuranceClass?: string;
    contractVersion?: number;
    evidenceJson?: string;
    evidenceSha256?: string;
    createdAt?: string;
    expiresAt?: string | null;
    workSessionId?: string | null;
    routeId?: string | null;
  } | undefined;

  if (
    !row?.id
    || row.kind !== "external_reviewer_round_trip"
    || row.status !== "passed"
    || row.buildId !== input.buildId
    || row.toolSurfaceVersion !== input.toolSurfaceVersion
    || row.workSessionId !== input.workSessionId
    || row.routeId !== input.routeId
    || (input.expectedEvidenceSha256 && row.evidenceSha256 !== input.expectedEvidenceSha256)
  ) {
    return {
      eligibility: {
        historicallyAdmitted: false,
        currentlyQualified: false,
      },
    };
  }

  const receiptSummary = {
    id: row.id,
    kind: row.kind,
    buildId: row.buildId,
    subjectFingerprint: row.subjectFingerprint ?? "",
    status: row.status,
    assuranceClass: row.assuranceClass,
    contractVersion: row.contractVersion,
    evidenceSha256: row.evidenceSha256 ?? "",
    createdAt: row.createdAt ?? "",
    ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
  };

  if (row.assuranceClass !== "live_server_issued" && row.assuranceClass !== "strict_import") {
    return {
      eligibility: {
        historicallyAdmitted: true,
        currentlyQualified: false,
        receiptId: row.id,
        staleReason: `Historical receipt "${row.id}" has non-operational assuranceClass "${String(row.assuranceClass)}".`,
      },
      receipt: receiptSummary,
    };
  }
  if (typeof row.contractVersion !== "number" || row.contractVersion < CURRENT_QUALIFICATION_CONTRACT_VERSION) {
    return {
      eligibility: {
        historicallyAdmitted: true,
        currentlyQualified: false,
        receiptId: row.id,
        staleReason: `Historical receipt "${row.id}" contractVersion ${String(row.contractVersion)} is below required ${CURRENT_QUALIFICATION_CONTRACT_VERSION}.`,
      },
      receipt: receiptSummary,
    };
  }
  if (row.expiresAt && Date.parse(row.expiresAt) <= now.getTime()) {
    return {
      eligibility: {
        historicallyAdmitted: true,
        currentlyQualified: false,
        receiptId: row.id,
        staleReason: `Historical receipt "${row.id}" expired at ${row.expiresAt}.`,
      },
      receipt: receiptSummary,
    };
  }

  let ev: Record<string, unknown> = {};
  try {
    ev = JSON.parse(row.evidenceJson ?? "{}") as Record<string, unknown>;
  } catch {
    return {
      eligibility: {
        historicallyAdmitted: true,
        currentlyQualified: false,
        receiptId: row.id,
        staleReason: `Historical receipt "${row.id}" evidenceJson could not be parsed.`,
      },
      receipt: receiptSummary,
    };
  }

  if (
    ev.verifiedQualificationExecutionMode !== "deployment_qualification"
    || ev.verifiedDeploymentId !== input.acceptanceContext.deploymentId
    || ev.verifiedCandidateContentSha256 !== input.acceptanceContext.candidateContentSha256
  ) {
    return {
      eligibility: {
        historicallyAdmitted: true,
        currentlyQualified: false,
        receiptId: row.id,
        staleReason: `Historical receipt "${row.id}" deployment provenance (mode=${String(ev.verifiedQualificationExecutionMode)}, deployment=${String(ev.verifiedDeploymentId)}) does not match active deployment "${input.acceptanceContext.deploymentId}".`,
      },
      receipt: receiptSummary,
    };
  }

  const protocol = typeof ev.verifiedProtocol === "string" && ev.verifiedProtocol.trim()
    ? ev.verifiedProtocol.trim()
    : undefined;
  const subscriptionId = typeof ev.verifiedSubscriptionId === "string" && ev.verifiedSubscriptionId.trim()
    ? ev.verifiedSubscriptionId.trim()
    : undefined;
  const currentSubject = resolveExternalReviewerQualificationSubject(db.sqlite, {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    enrollmentId: input.enrollmentId,
    stateDir: input.stateDir,
    ...(protocol ? { protocol } : {}),
    ...(subscriptionId ? { subscriptionId } : {}),
  });
  if (!currentSubject.ok) {
    return {
      eligibility: {
        historicallyAdmitted: true,
        currentlyQualified: false,
        receiptId: row.id,
        staleReason: `Current qualification subject could not be resolved (${currentSubject.code}).`,
      },
      receipt: receiptSummary,
    };
  }
  if (row.subjectFingerprint !== currentSubject.fingerprint) {
    return {
      eligibility: {
        historicallyAdmitted: true,
        currentlyQualified: false,
        receiptId: row.id,
        staleReason: `Historical receipt "${row.id}" subjectFingerprint "${String(row.subjectFingerprint)}" is stale (current subject="${currentSubject.fingerprint}").`,
      },
      receipt: receiptSummary,
    };
  }

  const store = new RuntimeQualificationReceiptStore(db.db);
  const currentReceipt = store.current({
    kind: "external_reviewer_round_trip",
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    subjectFingerprint: currentSubject.fingerprint,
    at: now.toISOString(),
    acceptanceContext: input.acceptanceContext,
  });
  if (!currentReceipt) {
    return {
      eligibility: {
        historicallyAdmitted: true,
        currentlyQualified: false,
        receiptId: row.id,
        staleReason: `Historical receipt "${row.id}" is not currently operationally eligible under active deployment window "${input.acceptanceContext.deploymentId}".`,
      },
      receipt: receiptSummary,
    };
  }

  return {
    eligibility: {
      historicallyAdmitted: true,
      currentlyQualified: true,
      receiptId: row.id,
    },
    receipt: receiptSummary,
  };
}

export interface ExternalReviewerQualificationDeps {
  client?: Client;
  stateDir?: string;
  artifactPath?: string;
  importReceipt?: typeof importQualificationReceipt;
}

export async function executeExternalReviewerQualification(
  args: string[],
  deps?: ExternalReviewerQualificationDeps,
): Promise<Record<string, unknown>> {
  const enrollmentId = flagValue(args, "--enrollment-id")?.trim();
  if (!enrollmentId) {
    throw new Error("kontrol qualify external-reviewer requires --enrollment-id <id>");
  }
  // K20-001: cross-provider qualification scenario. The second round is
  // claimed and settled through a SECOND, genuinely distinct authenticated
  // reviewer enrollment (its own provider installation) under an authorized
  // route replacement. Omitted = ordinary single-provider qualification.
  const secondEnrollmentId = flagValue(args, "--second-enrollment-id")?.trim();
  const secondEnrollmentGeneration = flagValue(args, "--second-enrollment-generation")
    ? Number(flagValue(args, "--second-enrollment-generation"))
    : undefined;
  const replacementTransactionId = flagValue(args, "--replacement-transaction-id")?.trim();
  const round1Provider = flagValue(args, "--round1-provider")?.trim();
  const round2Provider = flagValue(args, "--round2-provider")?.trim();
  if (Boolean(secondEnrollmentId) !== Boolean(replacementTransactionId)) {
    throw new Error(
      "cross-provider qualification requires BOTH --second-enrollment-id and --replacement-transaction-id (the authorized route replacement), or neither for single-provider qualification",
    );
  }
  const resumeId = flagValue(args, "--resume")?.trim();
  const reconcileMissingJournal = args.includes("--reconcile-missing-journal");
  const agentName = flagValue(args, "--agent")?.trim() ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const providedObs1 = flagValue(args, "--obs1")?.trim();
  const providedObs2 = flagValue(args, "--obs2")?.trim();
  const providedMutationId = flagValue(args, "--mutation-id")?.trim();
  const providedQualificationId = flagValue(args, "--qualification-id")?.trim();
  const noWait = args.includes("--no-wait");
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });
  const deadlinePolicy = resolveQualificationDeadlinePolicy(args);
  const budget = createQualificationRunBudget(deadlinePolicy);
  const callBudgeted = createBudgetedMcpCaller(budget);

  const ownsClient = !deps?.client;
  let client: Client;
  let stateDir: string;
  if (deps?.client) {
    client = deps.client;
    stateDir = deps.stateDir ?? process.env.KONTROL_STATE_DIR ?? "";
    if (!stateDir) throw new Error("executeExternalReviewerQualification requires stateDir when injecting client");
  } else {
    const conn = await connectReviewerMcp(budget);
    client = conn.client;
    stateDir = deps?.stateDir ?? conn.config.stateDir;
  }

  try {
    progress.emit("core_readiness", "started", `Validating active deployment window and enrollment ${enrollmentId}`);
    const preflight = preflightExternalReviewerQualification({
      stateDir,
      enrollmentId,
      artifactPath: deps?.artifactPath,
    });
    if (!preflight.ok) {
      throw new Error(`External reviewer qualification preflight failed:\n  - ${preflight.blockers.join("\n  - ")}`);
    }

    const live = await fetchLiveServerIdentity(client, budget);
    assertExactQualificationTarget({
      liveRuntimeIdentity: live,
      candidateBuildId: preflight.candidateBuildId!,
      candidateContentSha256: preflight.candidateContentSha256!,
      expectedToolSurfaceVersion: preflight.expectedToolSurfaceVersion!,
      expectedDeploymentId: preflight.deploymentId!,
      expectedSchemaVersion: preflight.expectedSchemaVersion!,
    });

    // K-WAKE-R16-001: Require positively authenticated dispatch principal identity
    // from the connected runtime (never fall back to enrollment owner metadata).
    const currentDispatchPrincipalId = live.authenticatedPrincipalId?.trim();
    if (!currentDispatchPrincipalId) {
      throw new Error(
        "Authenticated dispatch principal identity unavailable from connected runtime; refusing to mutate or resume qualification.",
      );
    }
    const acceptanceContext: QualificationAcceptanceContext = {
      deploymentId: preflight.deploymentId!,
      candidateContentSha256: preflight.candidateContentSha256!,
      openedAt: preflight.windowOpenedAt!,
      expiresAt: preflight.windowExpiresAt!,
    };

    const advanceJournal = (
      current: ExternalQualificationExecution,
      patch: Partial<Omit<ExternalQualificationExecution, "revision" | "updatedAt">>,
    ): ExternalQualificationExecution => {
      const next: ExternalQualificationExecution = {
        ...current,
        ...patch,
        revision: current.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      writeExternalQualificationExecution(stateDir, next, { expectedRevision: current.revision });
      return next;
    };

    const dispatchAndConfirm = async (
      current: ExternalQualificationExecution,
    ): Promise<{ execution: ExternalQualificationExecution; workSessionId: string; routeId: string }> => {
      let workspaceId = current.workspaceId;
      let workspacePath = current.workspacePath;
      if (!workspaceId) {
        if (!workspacePath) {
          const ws = prepareQualificationWorkspace(args, "external-reviewer");
          workspacePath = ws.workspacePath;
        }
        const openRes = await callBudgeted(client, "open_workspace", {
          path: workspacePath,
          mode: "checkout",
        }, { phase: "admission" });
        workspaceId = String(openRes.workspaceId ?? "");
        if (!workspaceId) throw new Error("open_workspace did not return a workspaceId");
      }

      const effectivePrincipal = current.dispatchPrincipalId ?? currentDispatchPrincipalId;
      const computedReservationKey = effectivePrincipal
        ? computeInitialDispatchReservationKey(effectivePrincipal, workspaceId, current.clientMutationId)
        : undefined;
      if (
        current.dispatchReservationKey
        && computedReservationKey
        && current.dispatchReservationKey !== computedReservationKey
      ) {
        throw new Error(
          `Qualification "${current.qualificationId}" dispatch reservation identity mismatch (principal/workspace/clientMutationId changed); refusing to create a second reservation.`,
        );
      }

      const dispatching = advanceJournal(current, {
        workspacePath,
        workspaceId,
        ...(effectivePrincipal ? { dispatchPrincipalId: effectivePrincipal } : {}),
        ...(computedReservationKey ? { dispatchReservationKey: computedReservationKey } : {}),
        status: "dispatching",
      });

      progress.emit("worker_execution", "started", `Dispatching ${dispatching.agentName} for external_reviewer_round_trip`);
      let dispatchRes: Record<string, unknown>;
      try {
        dispatchRes = await callBudgeted(client, "submit_to_coding_agent", {
          workspaceId,
          agentName: dispatching.agentName,
          taskKind: "implementation",
          dispatchIntent: "required_delegate",
          completionPolicy: "webui_approval_required",
          workflowMode: "kontrol_enforced",
          qualificationKind: "external_reviewer_round_trip",
          review: {
            transport: dispatching.transport,
            enrollmentId: dispatching.enrollmentId,
            conversationMode: "isolated_invocation",
            settlementMode: "reviewer_only",
          },
          clientMutationId: dispatching.clientMutationId,
          task: QUALIFICATION_TASK,
        }, { phase: "execution" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        advanceJournal(dispatching, {
          status: "dispatch_uncertain",
          lastError: message,
        });
        throw new Error(
          `submit_to_coding_agent outcome is uncertain for qualification "${dispatching.qualificationId}" (clientMutationId=${dispatching.clientMutationId}): ${message}. Resume with: kontrol qualify external-reviewer --enrollment-id ${dispatching.enrollmentId} --resume ${dispatching.qualificationId}`,
        );
      }

      const dispatchStatus = String(dispatchRes.status ?? "");
      if (dispatchStatus === "unavailable" || dispatchStatus === "failed") {
        const reason = String(dispatchRes.reason ?? dispatchRes.error ?? "unknown");
        advanceJournal(dispatching, {
          status: "failed",
          lastError: `${dispatchStatus}: ${reason}`,
        });
        throw new Error(
          `submit_to_coding_agent did not establish an accepted required_delegate execution (status=${dispatchStatus}, reason=${reason}).`,
        );
      }
      if (dispatchStatus === "uncertain") {
        const reason = String(dispatchRes.reason ?? dispatchRes.error ?? "unknown");
        advanceJournal(dispatching, {
          status: "dispatch_uncertain",
          lastError: `uncertain: ${reason}`,
        });
        throw new Error(
          `submit_to_coding_agent returned uncertain for qualification "${dispatching.qualificationId}" (reason=${reason}). Resume with: kontrol qualify external-reviewer --enrollment-id ${dispatching.enrollmentId} --resume ${dispatching.qualificationId}`,
        );
      }

      const resolvedWorkSessionId = String(dispatchRes.workSessionId ?? "");
      if (!resolvedWorkSessionId) {
        advanceJournal(dispatching, {
          status: "dispatch_uncertain",
          lastError: "submit_to_coding_agent did not return workSessionId",
        });
        throw new Error(
          `submit_to_coding_agent did not return workSessionId for qualification "${dispatching.qualificationId}". Resume with: kontrol qualify external-reviewer --enrollment-id ${dispatching.enrollmentId} --resume ${dispatching.qualificationId}`,
        );
      }
      const returnedRouteId = typeof dispatchRes.reviewRouteId === "string" && dispatchRes.reviewRouteId.trim()
        ? dispatchRes.reviewRouteId.trim()
        : undefined;

      const inspectDb = inspectDatabase(stateDir);
      let resolvedRouteId: string;
      try {
        const verified = validatePersistedExternalRouteAndSession(inspectDb.sqlite, {
          workSessionId: resolvedWorkSessionId,
          expectedEnrollmentId: dispatching.enrollmentId,
          expectedTransport: dispatching.transport,
          expectedRouteId: returnedRouteId,
          requireActiveRoute: false,
        });
        resolvedRouteId = verified.routeId;
      } finally {
        inspectDb.close();
      }

      const dispatched = advanceJournal(dispatching, {
        workSessionId: resolvedWorkSessionId,
        routeId: resolvedRouteId,
        lastError: undefined,
        status: "dispatched",
      });
      return { execution: dispatched, workSessionId: resolvedWorkSessionId, routeId: resolvedRouteId };
    };

    let workSessionId: string;
    let routeId: string;
    let execution: ExternalQualificationExecution;

    if (resumeId) {
      const journalRes = readExternalQualificationJournal(stateDir, resumeId);
      if (journalRes.status === "invalid") {
        throw new Error(
          `Refusing to resume corrupted qualification journal for "${resumeId}": ${journalRes.reason}`,
        );
      }

      if (journalRes.status === "missing") {
        if (!reconcileMissingJournal) {
          throw new Error(
            `No qualification execution journal found for "${resumeId}". Refusing to silently reconstruct qualification state; pass --reconcile-missing-journal to explicitly verify and reconcile work-session provenance.`,
          );
        }
        const inspectDb = inspectDatabase(stateDir);
        let verified: {
          routeId: string;
          workspaceSessionId?: string;
          dispatchPrincipalId?: string;
          dispatchReservationKey?: string;
        };
        try {
          verified = validatePersistedExternalRouteAndSession(inspectDb.sqlite, {
            workSessionId: resumeId,
            expectedEnrollmentId: enrollmentId,
            expectedTransport: preflight.transport!,
            requireActiveRoute: false,
            requireQualificationTaskProvenance: true,
            expectedDispatchPrincipalId: currentDispatchPrincipalId,
            windowOpenedAt: preflight.windowOpenedAt,
            windowExpiresAt: preflight.windowExpiresAt,
            providedMutationId,
          });
        } finally {
          inspectDb.close();
        }
        const nowIso = new Date().toISOString();
        workSessionId = resumeId;
        routeId = verified.routeId;
        execution = {
          qualificationId: `extqual_reconciled_${workSessionId}`,
          revision: 1,
          deploymentId: preflight.deploymentId!,
          candidateBuildId: preflight.candidateBuildId!,
          candidateContentSha256: preflight.candidateContentSha256!,
          expectedToolSurfaceVersion: preflight.expectedToolSurfaceVersion!,
          expectedSchemaVersion: preflight.expectedSchemaVersion!,
          enrollmentId,
          enrollmentGeneration: preflight.enrollmentGeneration!,
          transport: preflight.transport!,
          agentName,
          clientMutationId: providedMutationId || `ext-qual:reconciled:${workSessionId}`,
          ...(verified.dispatchPrincipalId ?? currentDispatchPrincipalId
            ? { dispatchPrincipalId: verified.dispatchPrincipalId ?? currentDispatchPrincipalId }
            : {}),
          ...(verified.dispatchReservationKey ? { dispatchReservationKey: verified.dispatchReservationKey } : {}),
          workspaceId: verified.workspaceSessionId,
          workSessionId,
          routeId,
          status: "awaiting_settlement",
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        writeExternalQualificationExecution(stateDir, execution, { createOnly: true });
        progress.emit("settlement", "started", `Reconciled and resuming external reviewer qualification on ${workSessionId} (route ${routeId})`);
      } else {
        const prior = journalRes.record;
        assertJournalMatchesPreflight(prior, preflight, enrollmentId, resumeId, currentDispatchPrincipalId);
        if (prior.status === "failed" || prior.status === "cancelled") {
          throw new Error(
            `Qualification "${prior.qualificationId}" is in terminal status "${prior.status}" (${prior.lastError ?? "no detail"}) and cannot be resumed.`,
          );
        }

        if (
          !prior.workSessionId
          && (prior.status === "prepared" || prior.status === "dispatching" || prior.status === "dispatch_uncertain")
        ) {
          // K-WAKE-R14-002 & K-WAKE-R15-001: Recover original clientMutationId and
          // complete reservation identity, then reconcile against the canonical
          // dispatch authority without silently creating a new task.
          const reconciled = await dispatchAndConfirm(prior);
          execution = reconciled.execution;
          workSessionId = reconciled.workSessionId;
          routeId = reconciled.routeId;
          progress.emit("settlement", "started", `Reconciled external reviewer qualification ${execution.qualificationId} onto ${workSessionId} (route ${routeId})`);
        } else {
          if (!prior.workSessionId) {
            throw new Error(
              `Qualification journal "${prior.qualificationId}" in status "${prior.status}" is missing workSessionId.`,
            );
          }
          workSessionId = prior.workSessionId;
          const inspectDb = inspectDatabase(stateDir);
          try {
            const verified = validatePersistedExternalRouteAndSession(inspectDb.sqlite, {
              workSessionId,
              expectedEnrollmentId: enrollmentId,
              expectedTransport: preflight.transport!,
              expectedRouteId: prior.routeId,
              requireActiveRoute: false,
            });
            routeId = verified.routeId;

            // K-WAKE-R14-003 & K-WAKE-R15-003: Evaluate both historical admission
            // AND current operational eligibility via canonical receipt authority.
            if (prior.status === "qualified" && prior.qualificationReceiptId) {
              const { eligibility, receipt } = evaluateResumedReceiptEligibility(inspectDb, {
                receiptId: prior.qualificationReceiptId,
                buildId: live.buildId,
                toolSurfaceVersion: live.toolSurfaceVersion,
                workSessionId,
                routeId,
                enrollmentId,
                stateDir,
                expectedEvidenceSha256: prior.qualificationEvidenceSha256,
                acceptanceContext,
              });
              const receiptPath = join(stateDir, "qualification-receipts", `external-reviewer-${workSessionId}.json`);
              if (eligibility.historicallyAdmitted && eligibility.currentlyQualified) {
                progress.emit("terminal_verification", "ok", `Qualification ${prior.qualificationId} already admitted operationally eligible receipt ${eligibility.receiptId}`);
                return {
                  ok: true,
                  status: "qualified",
                  alreadyQualified: true,
                  resumeEligibility: eligibility,
                  qualificationId: prior.qualificationId,
                  workSessionId,
                  routeId,
                  deploymentId: preflight.deploymentId,
                  receiptPath,
                  receipt,
                };
              }
              if (eligibility.historicallyAdmitted && !eligibility.currentlyQualified) {
                // Preserve historical admission evidence; never rewrite or manufacture a replacement.
                progress.emit("terminal_verification", "failed", `Historical receipt ${eligibility.receiptId} is no longer operationally eligible: ${eligibility.staleReason}`);
                return {
                  ok: false,
                  status: "stale_qualification",
                  alreadyQualified: false,
                  resumeEligibility: eligibility,
                  qualificationId: prior.qualificationId,
                  workSessionId,
                  routeId,
                  deploymentId: preflight.deploymentId,
                  receiptPath,
                  receipt,
                };
              }
            }
          } finally {
            inspectDb.close();
          }
          execution = prior;
          progress.emit("settlement", "started", `Resuming external reviewer qualification on ${workSessionId} (route ${routeId})`);
        }
      }
    } else {
      const qualificationId = providedQualificationId || `extqual_${randomUUID()}`;
      // K-WAKE-R15-001: Reject existing or invalid journal BEFORE opening a
      // workspace or issuing any mutating call, then enforce create-only inside
      // the journal lock.
      const existing = readExternalQualificationJournal(stateDir, qualificationId);
      if (existing.status === "invalid") {
        throw new Error(`Existing qualification journal for "${qualificationId}" is invalid: ${existing.reason}`);
      }
      if (existing.status === "valid") {
        throw new Error(
          `Qualification "${qualificationId}" already exists (status=${existing.record.status}); use --resume ${qualificationId}.`,
        );
      }

      const qualificationMutationId = providedMutationId || `ext-qual:${preflight.deploymentId}:${enrollmentId}:${qualificationId}`;
      const nowIso = new Date().toISOString();

      // Create-only journal reservation BEFORE workspace open / worker dispatch.
      const prepared: ExternalQualificationExecution = {
        qualificationId,
        revision: 1,
        deploymentId: preflight.deploymentId!,
        candidateBuildId: preflight.candidateBuildId!,
        candidateContentSha256: preflight.candidateContentSha256!,
        expectedToolSurfaceVersion: preflight.expectedToolSurfaceVersion!,
        expectedSchemaVersion: preflight.expectedSchemaVersion!,
        enrollmentId,
        enrollmentGeneration: preflight.enrollmentGeneration!,
        transport: preflight.transport!,
        agentName,
        clientMutationId: qualificationMutationId,
        ...(currentDispatchPrincipalId ? { dispatchPrincipalId: currentDispatchPrincipalId } : {}),
        status: "prepared",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      writeExternalQualificationExecution(stateDir, prepared, { createOnly: true });

      const dispatched = await dispatchAndConfirm(prepared);
      execution = dispatched.execution;
      workSessionId = dispatched.workSessionId;
      routeId = dispatched.routeId;
      progress.emit("settlement", "started", `Waiting for two independently initiated external reviewer rounds on ${workSessionId}`);
    }

    const deadlineMs = noWait ? Date.now() : Date.now() + deadlinePolicy.reviewMs;
    const readSettledInvocations = () => {
      const db = inspectDatabase(stateDir);
      try {
        const invStore = new ReviewerInvocationStore(db);
        return invStore
          .listByWorkSession(workSessionId)
          .filter((i) => i.state === "settled" && i.submissionId)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      } finally {
        db.close();
      }
    };

    let settled = readSettledInvocations();
    while (settled.length < 2 && Date.now() < deadlineMs) {
      await sleep(2000);
      settled = readSettledInvocations();
    }

    if (settled.length < 2) {
      execution = advanceJournal(execution, {
        ...(settled[0] ? { firstInvocationId: settled[0].id } : {}),
        status: "awaiting_settlement",
      });
      return {
        ok: false,
        status: "awaiting_settlement",
        qualificationId: execution.qualificationId,
        workSessionId,
        routeId,
        deploymentId: preflight.deploymentId,
        observedSettledInvocations: settled.map((i) => i.id),
        nextCommand: `kontrol qualify external-reviewer --enrollment-id ${enrollmentId} --resume ${workSessionId}`,
      };
    }

    const inv1 = settled[0]!;
    const inv2 = settled[1]!;

    const db = inspectDatabase(stateDir);
    try {
      const observations = resolveExistingExecutionObservations(db.sqlite, {
        deploymentId: preflight.deploymentId!,
        buildId: live.buildId,
        candidateContentSha256: preflight.candidateContentSha256!,
        enrollmentId,
        enrollmentGeneration: preflight.enrollmentGeneration!,
        invocations: [
          { id: inv1.id, claimGeneration: inv1.claimGeneration, pickedUpAt: inv1.pickedUpAt },
          { id: inv2.id, claimGeneration: inv2.claimGeneration, pickedUpAt: inv2.pickedUpAt },
        ],
        providedObservationIds: [providedObs1, providedObs2],
      });

      if (!observations.complete) {
        execution = advanceJournal(execution, {
          firstInvocationId: inv1.id,
          secondInvocationId: inv2.id,
          observationReceiptIds: observations.observationIds,
          status: "awaiting_external_observations",
        });
        return {
          ok: false,
          status: "awaiting_external_observations",
          qualificationId: execution.qualificationId,
          workSessionId,
          routeId,
          deploymentId: preflight.deploymentId,
          invocationIds: [inv1.id, inv2.id],
          missingObservationInvocationIds: observations.missingInvocationIds,
          resolvedObservationReceiptIds: observations.observationIds,
          nextCommand: `kontrol qualify external-reviewer --enrollment-id ${enrollmentId} --resume ${workSessionId} --obs1 <observation-id-1> --obs2 <observation-id-2>`,
        };
      }

      // K20-001: resolve the second enrollment's authoritative generation
      // from durable state when not supplied explicitly.
      const readEnrollmentGeneration = (sqlite: SqliteQueryLike, id: string): number => {
        const row = sqlite.prepare(
          "select generation from external_reviewer_enrollments where id = ? limit 1",
        ).get(id) as { generation?: number } | undefined;
        if (!row || typeof row.generation !== "number" || row.generation < 1) {
          throw new Error(`Second enrollment "${id}" not found or has no valid generation`);
        }
        return row.generation;
      };

      const loadSubProvenance = (subId: string) => {
        const row = db.sqlite.prepare(`
          select s.id as submissionId,
                 s.producer_run_id as runId,
                 s.producer_attempt_number as attemptNumber,
                 s.producer_agent_id as agentId,
                 s.producer_execution_identity_sha256 as executionIdentitySha256,
                 a.execution_identity_source as identitySource
            from work_session_submissions s
            left join acp_run_dispatch_attempts a
              on a.run_id = s.producer_run_id and a.attempt_number = s.producer_attempt_number
           where s.id = ?
           limit 1
        `).get(subId) as Record<string, unknown> | undefined;
        if (!row) throw new Error(`Missing canonical submission provenance for ${subId}`);
        return row;
      };

      const evidence: Record<string, unknown> = {
        enrollmentId,
        enrollmentGeneration: preflight.enrollmentGeneration,
        transport: preflight.transport,
        firstInvocationId: inv1.id,
        firstSubmissionId: inv1.submissionId,
        firstSettlementReceiptId: inv1.id,
        secondInvocationId: inv2.id,
        secondSubmissionId: inv2.submissionId,
        secondSettlementReceiptId: inv2.id,
        workerExecutionIdentities: [
          loadSubProvenance(inv1.submissionId!),
          loadSubProvenance(inv2.submissionId!),
        ],
        browserAutomationUsed: false,
        // K20-001: per-round enrollment identity for the cross-provider
        // scenario — the second round's claim/settlement is bound to its OWN
        // authenticated enrollment resolved from durable state, never
        // inherited from the primary.
        ...(secondEnrollmentId ? {
          secondEnrollmentId,
          secondEnrollmentGeneration: secondEnrollmentGeneration
            ?? readEnrollmentGeneration(db.sqlite, secondEnrollmentId),
        } : {}),
        ...(replacementTransactionId ? {
          crossProviderReplacement: {
            replacementTransactionId,
            round1Provider: round1Provider ?? `${preflight.transport}:${enrollmentId}`,
            round2Provider: round2Provider ?? `${preflight.transport}:${secondEnrollmentId}`,
          },
        } : {}),
        executionOriginEvidence: {
          observationReceiptIds: observations.observationIds,
        },
      };

      // K-WAKE-R14-005: Derive the receipt subject from the exact verified
      // execution evidence used by the authoritative receipt verifier (including
      // verified.protocol and verified.subscriptionId for mcp_events).
      const verifiedEvidence = verifyExternalReviewerRoundTripEvidenceInDb(db.sqlite, evidence, {
        expectedBuildId: live.buildId,
        expectedCandidateContentSha256: preflight.candidateContentSha256!,
        stateDir,
        executionMode: "deployment_qualification",
      });
      if (!verifiedEvidence.ok) {
        throw new Error(
          `Canonical external reviewer evidence verification failed (${verifiedEvidence.code}): ${verifiedEvidence.reason}`,
        );
      }

      const subj = resolveExternalReviewerQualificationSubject(db.sqlite, {
        buildId: live.buildId,
        toolSurfaceVersion: live.toolSurfaceVersion,
        enrollmentId: verifiedEvidence.enrollmentId,
        stateDir,
        protocol: verifiedEvidence.protocol,
        ...(verifiedEvidence.subscriptionId ? { subscriptionId: verifiedEvidence.subscriptionId } : {}),
      });
      if (!subj.ok) {
        throw new Error(`Unable to resolve canonical external qualification subject: ${subj.code} (${subj.missingFields.join(", ")})`);
      }

      const receiptPayload = {
        kind: "external_reviewer_round_trip",
        buildId: live.buildId,
        serverVersion: live.serverVersion,
        toolSurfaceVersion: live.toolSurfaceVersion,
        subjectFingerprint: subj.fingerprint,
        status: "passed",
        workSessionId: verifiedEvidence.workSessionId,
        routeId: verifiedEvidence.routeId,
        evidence,
      };

      const receiptDir = join(stateDir, "qualification-receipts");
      mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
      const receiptPath = join(receiptDir, `external-reviewer-${workSessionId}.json`);
      const receiptTmp = `${receiptPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      const receiptFd = openSync(receiptTmp, "w", 0o600);
      try {
        writeSync(receiptFd, `${JSON.stringify(receiptPayload, null, 2)}\n`, undefined, "utf8");
        fsyncSync(receiptFd);
      } finally {
        closeSync(receiptFd);
      }
      renameSync(receiptTmp, receiptPath);
      fsyncDirectory(receiptDir);

      const importer = deps?.importReceipt ?? importQualificationReceipt;
      const imported = importer(receiptPath, { strict: true });

      const nowIso = new Date().toISOString();
      const qualificationReceiptId = isNonEmptyString(imported.id) ? imported.id : undefined;
      const qualificationEvidenceSha256 =
        isNonEmptyString(imported.evidenceSha256) && HEX_SHA256_RE.test(imported.evidenceSha256)
          ? imported.evidenceSha256
          : undefined;
      const qualifiedAt = isNonEmptyString(imported.createdAt) ? imported.createdAt : nowIso;

      execution = advanceJournal(execution, {
        firstInvocationId: inv1.id,
        secondInvocationId: inv2.id,
        observationReceiptIds: observations.observationIds,
        ...(qualificationReceiptId ? { qualificationReceiptId } : {}),
        ...(qualificationEvidenceSha256 ? { qualificationEvidenceSha256 } : {}),
        qualifiedAt,
        status: "qualified",
      });

      progress.emit("terminal_verification", "ok", `Admitted external_reviewer_round_trip receipt ${String(imported.id)}`);
      return {
        ok: true,
        status: "qualified",
        qualificationId: execution.qualificationId,
        workSessionId,
        routeId,
        deploymentId: preflight.deploymentId,
        receiptPath,
        receipt: imported,
      };
    } finally {
      db.close();
    }
  } finally {
    if (ownsClient) {
      await client.close();
    }
  }
}

export async function runQualifyExternalReviewer(args: string[]): Promise<Record<string, unknown>> {
  return executeExternalReviewerQualification(args);
}
