import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { mkdir, readFile as readFileAsync, readdir, lstat, readlink, symlink, writeFile } from "node:fs/promises";

const execFileAsync = promisify(execFileCallback);
const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;

export interface SnapshotReadResult {
  snapshotKind: WorkspaceSnapshotKind;
  snapshotRef: string;
  relativePath: string;
  binary: boolean;
  truncated: boolean;
  totalBytes: number;
  content?: string;
  offset?: number;
  limit?: number;
}

export interface CompleteSnapshotFileResult {
  snapshotKind: WorkspaceSnapshotKind;
  snapshotRef: string;
  relativePath: string;
  complete: boolean;
  binary: boolean;
  totalBytes: number;
  content?: Buffer;
  reason?: string;
}

export interface ReviewSnapshotReader {
  readFile(input: {
    workspaceId: string;
    root: string;
    snapshotKind: WorkspaceSnapshotKind;
    snapshotRef: string;
    relativePath: string;
    offset?: number;
    limit?: number;
  }): Promise<SnapshotReadResult>;
  readCompleteFile?(input: {
    workspaceId: string;
    root: string;
    snapshotKind: WorkspaceSnapshotKind;
    snapshotRef: string;
    relativePath: string;
    maxBytes?: number;
  }): Promise<CompleteSnapshotFileResult>;
}
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { join, relative, resolve, dirname, sep } from "node:path";
import { git, getGitEligibility, safeWorkspaceRefSegment } from "./git.js";
import { FilesystemSnapshotStore, type FilesystemSnapshotLimits } from "./filesystem-snapshot-store.js";
import type Database from "better-sqlite3";
import {
  classifyFilesystemCoverage,
  classifyGitCoverage,
  workspaceRelativePath,
  type CheckpointCoverage,
} from "./checkpoint-coverage.js";

export type ReviewSince = "last_shown" | "last_review" | "workspace_open" | "work_session";

export interface ReviewSummary {
  files: number;
  additions: number;
  removals: number;
}

export interface ReviewFile {
  path: string;
  previousPath?: string;
  type: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
  additions: number;
  removals: number;
}

export type WorkspaceSnapshotKind = "git" | "filesystem";

export interface WorkspaceSnapshot {
  kind: WorkspaceSnapshotKind;
  ref: string;
  createdAt: string;
}

export type WorkspaceSnapshotIdentity = Pick<WorkspaceSnapshot, "kind" | "ref">;

/** Normalize snapshot identity at compatibility boundaries. The legacy
 * snapshotCommit alias is accepted only when it agrees with snapshotRef. */
export function normalizeWorkspaceSnapshotIdentity(input: {
  snapshotKind?: WorkspaceSnapshotKind | string | null;
  snapshotRef?: string | null;
  snapshotCommit?: string | null;
}): WorkspaceSnapshotIdentity | undefined {
  const modernRef = input.snapshotRef?.trim() || undefined;
  const legacyRef = input.snapshotCommit?.trim() || undefined;
  if (modernRef && legacyRef && modernRef !== legacyRef) {
    throw new Error("Conflicting snapshotRef and legacy snapshotCommit values.");
  }
  const ref = modernRef ?? legacyRef;
  if (!ref) {
    if (input.snapshotKind) throw new Error("Snapshot kind was supplied without a snapshot reference.");
    return undefined;
  }
  const inferredKind: WorkspaceSnapshotKind = ref.startsWith("fs:") ? "filesystem" : "git";
  const kind = input.snapshotKind ?? inferredKind;
  if (kind !== "git" && kind !== "filesystem") throw new Error(`Unsupported snapshot kind: ${String(kind)}.`);
  if ((kind === "filesystem") !== ref.startsWith("fs:")) {
    throw new Error(`Snapshot kind ${kind} conflicts with snapshot reference ${ref}.`);
  }
  return { kind, ref };
}

export interface CheckpointBackend {
  readonly kind: WorkspaceSnapshotKind;
  capture(root: string): Promise<WorkspaceSnapshot>;
  diff(root: string, baseline: WorkspaceSnapshot, current: WorkspaceSnapshot): Promise<Pick<ReviewChangesResult, "summary" | "files" | "patch">>;
  compare(root: string, expected: WorkspaceSnapshot): Promise<boolean>;
  materialize?(snapshot: WorkspaceSnapshot, destination: string): Promise<void>;
}

export interface ReviewChangesResult {
  result: string;
  summary: ReviewSummary;
  files: ReviewFile[];
  patch: string;
  /** Explicit backend-neutral identity of the captured workspace snapshot. */
  snapshot: WorkspaceSnapshot;
  snapshotKind: WorkspaceSnapshotKind;
  snapshotRef: string;
  /** @deprecated Compatibility projection for legacy Git-bound callers. */
  snapshotCommit: string;
}

interface WorkspaceReviewState {
  root: string;
  gitRoot?: string;
  workspaceRelativePath?: string;
  openRef: string;
  presentationRef: string;
  legacyBaselineRef: string;
  diagnostic?: string;
  checkpointError?: CheckpointErrorSummary;
  ready?: boolean;
  backend?: CheckpointBackend;
  filesystemBaselines?: {
    open: WorkspaceSnapshot;
    presentation: WorkspaceSnapshot;
    legacy: WorkspaceSnapshot;
    sessions: Map<string, WorkspaceSnapshot>;
    presentations: Map<string, WorkspaceSnapshot>;
  };
}

export interface CheckpointErrorSummary {
  code: string;
  operation: string;
  stderr: string;
}

class CheckpointCaptureError extends Error {
  constructor(readonly summary: CheckpointErrorSummary) {
    super(`Review checkpoint failed during ${summary.operation}: ${summary.stderr || "Git returned no diagnostic output."}`);
    this.name = "CheckpointCaptureError";
  }
}

export class GitCheckpointCaptureCoordinator {
  private readonly flights = new Map<string, Promise<unknown>>();
  private readonly lanes = new Map<string, Promise<void>>();

  run<T>(repositoryKey: string, captureKey: string, capture: () => Promise<T>): Promise<T> {
    const key = `${resolve(repositoryKey)}\0${captureKey}`;
    const existing = this.flights.get(key);
    if (existing) return existing as Promise<T>;
    let flight!: Promise<T>;
    flight = this.runInRepositoryLane(resolve(repositoryKey), capture).finally(() => {
      if (this.flights.get(key) === flight) this.flights.delete(key);
    });
    this.flights.set(key, flight);
    return flight;
  }

  private async runInRepositoryLane<T>(repositoryKey: string, capture: () => Promise<T>): Promise<T> {
    const previous = this.lanes.get(repositoryKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    const lane = previous.then(() => gate);
    this.lanes.set(repositoryKey, lane);
    await previous;
    try {
      return await capture();
    } finally {
      release();
      if (this.lanes.get(repositoryKey) === lane) this.lanes.delete(repositoryKey);
    }
  }
}

const gitCheckpointCaptures = new GitCheckpointCaptureCoordinator();

/**
 * P0 #4: Single-flight, awaitable initialization. The state object exists
 * immediately (so the workspace is visible), but the `initialization` promise
 * must be awaited before any review operation can proceed. This eliminates
 * the race where reviewChanges() could run against a half-initialized state.
 */
interface WorkspaceReviewStateWithInit extends WorkspaceReviewState {
  initialization: Promise<void>;
  /** P1 (audit): structured-mutation paths recorded since the last
   * checkpoint advance. Classified against the active backend at submission
   * time so a review diff that silently omits excluded/ignored material can
   * be flagged instead of looking complete. */
  reviewMutationsByWorkSession: Map<string, Map<string, string>>;
  unscopedReviewMutations: Map<string, string>;
}

export interface ReviewCheckpointManager {
  initializeWorkspace(input: { workspaceId: string; root: string }): Promise<void>;
  /** Lightweight snapshot-only capture without computing a diff or numstat. */
  captureCurrentSnapshot?(input: { workspaceId: string; root: string }): Promise<WorkspaceSnapshotIdentity>;
  getSnapshotInfo(input: { workspaceId: string; root: string; initialize?: boolean; kindHint?: WorkspaceSnapshotKind }): Promise<{ kind: WorkspaceSnapshotKind; available: boolean; pending?: boolean; diagnostic?: string; checkpointError?: CheckpointErrorSummary }>;
  reviewChanges(input: {
    workspaceId: string;
    root: string;
    since?: ReviewSince;
    markReviewed?: boolean;
    workSessionId?: string;
    presentationOwnerId?: string;
  }): Promise<ReviewChangesResult>;
  reviewChangesAgainstCommit(input: {
    workspaceId: string;
    root: string;
    baselineCommit: string;
  }): Promise<ReviewChangesResult>;
  reviewChangesAgainstSnapshot(input: {
    workspaceId: string;
    root: string;
    baseline: WorkspaceSnapshot;
  }): Promise<ReviewChangesResult>;
  /** Advance only this presentation owner's baseline after an explicit ack of
   * the exact snapshot they were shown. Returns false if the workspace moved. */
  acknowledgePresentation(input: {
    workspaceId: string;
    root: string;
    snapshot: WorkspaceSnapshotIdentity;
    presentationOwnerId: string;
  }): Promise<boolean>;
  /** Cheap exact-tree binding check for verifiers; does not build a diff. */
  assertTreeMatchesCommit(input: { workspaceId: string; root: string; baselineCommit: string }): Promise<boolean>;
  assertSnapshotMatches(input: { workspaceId: string; root: string; expected: WorkspaceSnapshot }): Promise<boolean>;
  materializeSnapshot(input: { workspaceId: string; root: string; snapshot: WorkspaceSnapshot; destination: string }): Promise<void>;
  readFile(input: {
    workspaceId: string;
    root: string;
    snapshotKind: WorkspaceSnapshotKind;
    snapshotRef: string;
    relativePath: string;
    offset?: number;
    limit?: number;
  }): Promise<SnapshotReadResult>;
  readCompleteFile(input: {
    workspaceId: string;
    root: string;
    snapshotKind: WorkspaceSnapshotKind;
    snapshotRef: string;
    relativePath: string;
    maxBytes?: number;
  }): Promise<CompleteSnapshotFileResult>;
  /**
   * Commit the review checkpoint to an exact previously-captured snapshot.
   * Advances baselineRef to `snapshotCommit` WITHOUT recomputing the working
   * tree (which may have changed since capture). Call only after the review
   * submission was persisted, so a failure cannot silently drop the diff.
   */
  commitReviewed(input: { workspaceId: string; root: string; snapshotCommit: string; workSessionId?: string }): Promise<void>;
  commitReviewedSnapshot(input: { workspaceId: string; root: string; snapshot: WorkspaceSnapshot; workSessionId?: string }): Promise<void>;
  /**
   * Awaits the workspace's initial filesystem baseline (or git refs) before any
   * mutation-capable operation proceeds. Resolves immediately once the workspace
   * is ready (or ineligible for filesystem capture). Used as a central mutation
   * preflight so mutations cannot race the initial baseline.
   */
  awaitWorkspaceReady(input: { workspaceId: string; root: string }): Promise<void>;
  /** Graceful shutdown: stop accepting new captures, drain active ones. */
  drain(): Promise<void>;
  /**
   * P1 (audit): record the workspace-relative paths a structured mutation
   * (write/edit/apply_patch) actually touched, so a submission can state
   * which of them the checkpoint cannot represent. Paths are retained until
   * `clearRecordedMutations` (called when a checkpoint advances).
   */
  recordMutations(input: { workspaceId: string; root: string; paths: string[]; workSessionId?: string }): Promise<void>;
  /** Persist intent before a structured filesystem effect so a crash cannot erase provenance. */
  beginMutationIntent(input: { workspaceId: string; root: string; paths: string[]; workSessionId?: string }): Promise<string>;
  /** Applied effects are auditable; unresolved effects remain unknown and block approval. */
  resolveMutationIntent(input: { workspaceId: string; operationId: string; outcome: "applied" | "unknown" }): Promise<void>;
  /**
   * Classify every recorded mutation path against the ACTIVE checkpoint
   * backend and return the coverage record for the submission. Empty
   * uncoveredPaths = the checkpoint fully represents every structured
   * mutation.
   */
  checkpointCoverage(input: { workspaceId: string; root: string; workSessionId?: string }): Promise<CheckpointCoverage>;
  /** Drop one work-session ledger, or the direct/unscoped ledger when omitted. */
  clearRecordedMutations(input: { workspaceId: string; workSessionId?: string }): Promise<void>;
  /**
   * Explicit, audited recovery for unknown shell mutation provenance.
   * Verifies the inspected snapshot against the live workspace, records a
   * fresh coverage assessment, and supersedes the scope's unknown
   * provenance operations. Original unknown rows are preserved as evidence;
   * they are never deleted or rewritten. Pending (unresolved) provenance
   * must be resolved first and cannot be reassessed.
   */
  reassessUnknownProvenance(input: {
    workspaceId: string;
    root: string;
    workSessionId?: string;
    snapshot: WorkspaceSnapshot;
    reviewerAuthority: "authenticated_reviewer" | "internal_supervisor";
    reviewerPrincipalId?: string;
    reviewerOwnerContextId?: string;
    reason: string;
  }): Promise<{ reassessmentId: string; operationIds: string[]; coverage: CheckpointCoverage }>;
  /** Raw store surface for maintenance/CLI (GC, stats, reconciliation). */
  getSnapshotStore(): FilesystemSnapshotStore;
  /** Drop a terminal work-session's baseline pin so GC can reclaim it. */
  releaseWorkSessionBaseline(input: { workspaceId: string; workSessionId: string }): Promise<void>;
  /**
   * K-O28-007: Capture and pin the exact pre-dispatch working-tree snapshot
   * for a work session (after acquiring the mutation lease, before launching
   * the worker) without committing, stashing, or mutating user changes.
   */
  captureWorkSessionBaseline?(input: {
    workspaceId: string;
    root: string;
    workSessionId: string;
  }): Promise<{ snapshotKind: WorkspaceSnapshotKind; snapshotRef: string }>;
}

const REVIEW_REF_PREFIX = "refs/kontrol/review";

export function createReviewCheckpointManager(options: {
  snapshotStoreRoot?: string;
  snapshotLimits?: FilesystemSnapshotLimits;
  /** P1.6: additional excluded directory names (added to the defaults). */
  excludedDirectories?: Iterable<string>;
  fsStore?: FilesystemSnapshotStore;
  mutationProvenanceSqlite?: Database.Database;
} = {}): ReviewCheckpointManager {
  const states = new Map<string, WorkspaceReviewStateWithInit>();
  // Created lazily on first filesystem use so tests that never capture an
  // ordinary directory don't touch a store at all. The facade exposes the
  // review-policy surface (capture/diff/compare/materialize); raw store
  // operations (GC, stats, reconciliation) go through `.store`.
  let fsBackend: FilesystemCheckpointBackend | undefined;
  const getFsBackend = (): FilesystemCheckpointBackend => {
    if (!fsBackend) {
      fsBackend = new FilesystemCheckpointBackend({
        storeRoot: options.snapshotStoreRoot ?? join(tmpdir(), "kontrol-workspace-snapshots"),
        store: options.fsStore,
        limits: options.snapshotLimits,
        excludedDirectories: options.excludedDirectories,
      });
    }
    return fsBackend;
  };
  // Alias used by review-change paths that need the raw store.
  const getFsStore = (): FilesystemSnapshotStore => getFsBackend().store;

  /**
   * P1 #15: Retryable initialization. Track state explicitly.
   * If initialization fails with a transient error (not "not a git repo"),
   * the next call will retry. Permanent errors (not a git repo) are cached.
   */
  async function ensureInitialized(workspaceId: string, root: string): Promise<WorkspaceReviewStateWithInit> {
    const existing = states.get(workspaceId);
    if (existing) {
      await existing.initialization;
      // P1 #15: If previous init failed with transient error, retry
      if (existing.diagnostic && !existing.gitRoot) {
        // Check if it's a retryable error (not "not a git repo")
        if (!existing.diagnostic.includes("not a git repo") && !existing.diagnostic.includes("requires a Git workspace")) {
          states.delete(workspaceId);
        } else {
          return existing;
        }
      } else {
        return existing;
      }
    }
    // Create the state immediately so the workspace is visible, but the
    // initialization promise gates all review operations.
    let resolveInit!: () => void;
    const initPromise = new Promise<void>((resolve) => { resolveInit = resolve; });
    const refs = reviewRefs(workspaceId);
    const state: WorkspaceReviewStateWithInit = {
      root,
      ...refs,
      initialization: initPromise,
      reviewMutationsByWorkSession: new Map(),
      unscopedReviewMutations: new Map(),
    };
    states.set(workspaceId, state);

    try {
      const eligibility = await getGitEligibility(root);
      if (!eligibility.ok || !eligibility.gitRoot) {
        const store = getFsStore();
        state.backend = getFsBackend();
        // P0 #2: Load the persisted baseline FIRST. Only capture a fresh tree
        // when there is no valid persisted baseline for this root. The old code
        // captured unconditionally, so every restart wrote another unreferenced
        // full-tree snapshot before checking whether a baseline existed.
        const persisted = await store.loadBaselines(workspaceId);
        if (persisted && persisted.root === resolve(root) && await store.validateSnapshot(persisted.open)) {
          state.filesystemBaselines = {
            open: persisted.open,
            presentation: persisted.presentation,
            legacy: persisted.legacy,
            sessions: new Map(Object.entries(persisted.sessions)),
            presentations: new Map(Object.entries(persisted.presentations ?? { default: persisted.presentation })),
          };
        } else {
          await store.runStartupReconciliation();
          const open = await store.capture(root);
          state.filesystemBaselines = {
            open,
            presentation: open,
            legacy: open,
            sessions: new Map(),
            presentations: new Map([["default", open]]),
          };
          await store.saveBaselines(workspaceId, root, state.filesystemBaselines);
        }
        state.diagnostic = undefined;
        state.ready = true;
        resolveInit();
        return state;
      }

      state.gitRoot = eligibility.gitRoot;
      state.workspaceRelativePath = gitScopePath(eligibility.gitRoot, root);
      // Git refs are the durable checkpoint journal for this workspace. A
      // fresh manager is created after a server restart, so replacing these
      // refs unconditionally would advance the review baseline to the current
      // tree and hide edits that were made before the restart. Capture a new
      // baseline only for a workspace with no persisted open ref; initialize
      // missing compatibility/presentation refs from that durable baseline.
      const hadOpenBaseline = await hasRef(eligibility.gitRoot, state.openRef);
      if (!hadOpenBaseline) {
        const commit = await createWorkingTreeSnapshot(eligibility.gitRoot, state.workspaceRelativePath);
        await git(eligibility.gitRoot, ["update-ref", state.openRef, commit]);
      } else {
        // A ref that exists but no longer resolves is corruption, not an
        // invitation to silently replace the review baseline.
        await git(eligibility.gitRoot, ["rev-parse", "--verify", `${state.openRef}^{commit}`]);
      }
      await ensureRef(eligibility.gitRoot, state.presentationRef, state.openRef);
      await ensureRef(eligibility.gitRoot, state.legacyBaselineRef, state.openRef);
      // P1 #15: Clear diagnostic on success
      state.diagnostic = undefined;
      state.backend = new GitCheckpointBackend();
      state.ready = true;
    } catch (error) {
      // P0.5: a failed initialization must leave NO backend behind. The
      // filesystem backend object is assigned before baseline capture, so an
      // exception here previously left state.backend set and getSnapshotInfo
      // reported a "working" backend whose baseline never existed.
      state.backend = undefined;
      state.filesystemBaselines = undefined;
      state.diagnostic = error instanceof Error ? error.message : String(error);
      state.checkpointError = error instanceof CheckpointCaptureError ? error.summary : undefined;
      state.ready = false;
    } finally {
      resolveInit();
    }
    return state;
  }

  /** Operation IDs superseded by an audited reassessment in this scope. */
  function loadReassessedOperationIds(workspaceId: string, workSessionId: string): Set<string> {
    const ids = new Set<string>();
    if (!options.mutationProvenanceSqlite) return ids;
    let rows: Array<{ operationIdsJson: string }> = [];
    try {
      rows = options.mutationProvenanceSqlite.prepare(`
        select operation_ids_json as operationIdsJson from review_mutation_reassessments
         where workspace_id = ? and work_session_id in (?, '')
      `).all(workspaceId, workSessionId) as Array<{ operationIdsJson: string }>;
    } catch {
      // A database predating migration 117 has no reassessments; it must
      // not make unknown provenance look resolved.
      return ids;
    }
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.operationIdsJson) as unknown;
        if (Array.isArray(parsed)) for (const id of parsed) if (typeof id === "string") ids.add(id);
      } catch { /* malformed reassessment evidence cannot supersede provenance */ }
    }
    return ids;
  }

  /** Classify known mutation paths against the active backend. */
  async function classifyCoveragePaths(state: WorkspaceReviewStateWithInit, paths: string[]): Promise<CheckpointCoverage> {
    if (paths.length === 0) {
      return { status: "complete", uncoveredPaths: [], reasons: [], backend: state.backend?.kind ?? "unknown", assessedAt: new Date().toISOString() };
    }
    if (state.backend?.kind === "git" && state.gitRoot) {
      // Cheap per-path ignore probe via git's own machinery.
      // `check-ignore -q` exits 0 when the path IS ignored and 1 when it is
      // not; the git() helper throws on non-zero, so exit code 1 means "not
      // ignored". Any other failure conservatively counts as ignored (a
      // false positive merely marks a path for explicit reviewer attention;
      // a false negative would hide it).
      const isIgnored = async (path: string): Promise<boolean> => {
        try {
          await git(state.gitRoot!, ["check-ignore", "-q", "--", join(state.workspaceRelativePath ?? ".", path)]);
          return true;
        } catch (error) {
          return (error as { code?: unknown } | undefined)?.code !== 1;
        }
      };
      // classifyGitCoverage consumes a sync predicate; resolve the async
      // probes up front so the classifier itself stays pure.
      const ignoredPaths = new Set<string>();
      for (const path of paths) {
        if (await isIgnored(path)) ignoredPaths.add(path);
      }
      return classifyGitCoverage(paths, (path) => ignoredPaths.has(path), options.excludedDirectories);
    }
    return classifyFilesystemCoverage(paths, options.excludedDirectories);
  }

  return {
    async initializeWorkspace({ workspaceId, root }) {
      await ensureInitialized(workspaceId, root);
    },

    async getSnapshotInfo({ workspaceId, root, initialize = true, kindHint }) {
      if (!initialize) {
        const existing = states.get(workspaceId);
        if (!existing) {
          return {
            kind: kindHint ?? ((await getGitEligibility(root)).ok ? "git" : "filesystem"),
            available: false,
            pending: true,
            diagnostic: "Review checkpoint capture is deferred until a review or mutation requires an exact baseline.",
          };
        }
        if (!existing.ready && !existing.diagnostic) {
          return {
            kind: existing.gitRoot ? "git" : existing.backend?.kind ?? "filesystem",
            available: false,
            pending: true,
            diagnostic: "Review checkpoint capture is in progress.",
          };
        }
        return {
          kind: existing.backend?.kind ?? (existing.gitRoot ? "git" : "filesystem"),
          available: Boolean(existing.backend && (existing.backend.kind !== "filesystem" || existing.filesystemBaselines)),
          diagnostic: existing.diagnostic,
          checkpointError: existing.checkpointError,
        };
      }
      const state = await ensureInitialized(workspaceId, root);
      return {
        kind: state.backend?.kind ?? "filesystem",
        available: Boolean(state.backend),
        diagnostic: state.diagnostic,
        checkpointError: state.checkpointError,
      };
    },

    async captureCurrentSnapshot({ workspaceId, root }): Promise<WorkspaceSnapshotIdentity> {
      const state = await ensureInitialized(workspaceId, root);
      if (state.backend?.kind === "filesystem") {
        const current = await state.backend.capture(state.root);
        return { kind: current.kind, ref: current.ref };
      }
      if (!state?.gitRoot) {
        throw new Error(state?.diagnostic ?? "Checkpoint backend unavailable.");
      }
      const scope = state.workspaceRelativePath ?? ".";
      const current = await createWorkingTreeSnapshot(state.gitRoot, scope);
      const snap = gitSnapshot(current);
      return { kind: snap.kind, ref: snap.ref };
    },

    async reviewChanges({ workspaceId, root, since = "last_shown", markReviewed = true, workSessionId, presentationOwnerId }) {
      const state = await ensureInitialized(workspaceId, root);
      const presentationOwner = presentationOwnerId ?? "default";

      if (state.backend?.kind === "filesystem") {
        const baselines = state.filesystemBaselines!;
        const baseline = since === "workspace_open"
          ? baselines.open
          : since === "work_session" || since === "last_review"
            ? (workSessionId ? baselines.sessions.get(workSessionId) : undefined) ?? baselines.open
            : baselines.presentations.get(presentationOwner) ?? (presentationOwner === "default" ? baselines.presentation : baselines.open);
        const current = await state.backend.capture(state.root);
        const diff = await state.backend.diff(state.root, baseline, current);
        if (markReviewed) {
          if (since === "work_session" || since === "last_review") {
            if (workSessionId) baselines.sessions.set(workSessionId, current);
          } else {
            baselines.presentations.set(presentationOwner, current);
            if (presentationOwner === "default") baselines.presentation = current;
          }
          await getFsStore().saveBaselines(workspaceId, state.root, baselines);
        }
        return formatReviewResult(diff, current, since === "workspace_open" ? "workspace open" : "last shown changes");
      }

      if (!state?.gitRoot) {
        throw new Error(state?.diagnostic ?? "show_changes checkpoint backend unavailable.");
      }

      const baselineRef = await resolveBaselineRef(state, workspaceId, since, workSessionId, presentationOwner);
      const baseline = (await git(state.gitRoot, ["rev-parse", "--verify", `${baselineRef}^{commit}`])).stdout.trim();
      const scope = state.workspaceRelativePath ?? ".";
      const current = await createWorkingTreeSnapshot(state.gitRoot, scope);
      const diffArgs = ["diff", "--binary", "--no-color", baseline, current, "--", scope];
      const patch = (await git(state.gitRoot, diffArgs, {
        maxBuffer: 50 * 1024 * 1024,
      })).stdout;
      const numstat = (await git(state.gitRoot, ["diff", "--numstat", "-z", baseline, current, "--", scope], {
        maxBuffer: 50 * 1024 * 1024,
      })).stdout;
      const files = parseNumstat(numstat);
      const summary = summarizeFiles(files);

      if (markReviewed) {
        await git(state.gitRoot, ["update-ref", checkpointRefForMark(state, workspaceId, since, workSessionId, presentationOwner), current]);
      }

      return {
        result:
          summary.files === 0
            ? `No changes since ${since === "workspace_open" ? "workspace open" : "last shown changes"}.`
            : `Changed ${summary.files} ${summary.files === 1 ? "file" : "files"} (+${summary.additions} -${summary.removals}).`,
        summary,
        files,
        patch,
        snapshot: gitSnapshot(current),
        snapshotKind: "git" as const,
        snapshotRef: current,
        snapshotCommit: current,
      };
    },

    async acknowledgePresentation({ workspaceId, root, snapshot, presentationOwnerId }) {
      const state = await ensureInitialized(workspaceId, root);
      if (!state.backend) return false;
      if (state.backend.kind !== snapshot.kind
        || !await state.backend.compare(root, { ...snapshot, createdAt: new Date(0).toISOString() })) return false;
      if (state.backend.kind === "filesystem") {
        const current = { ...snapshot, createdAt: new Date().toISOString() };
        const baselines = state.filesystemBaselines!;
        baselines.presentations.set(presentationOwnerId, current);
        if (presentationOwnerId === "default") baselines.presentation = current;
        await getFsStore().saveBaselines(workspaceId, root, baselines);
        return true;
      }
      const ref = presentationRefForOwner(state, workspaceId, presentationOwnerId);
      await ensureRef(state.gitRoot!, ref, state.openRef);
      const previous = (await git(state.gitRoot!, ["rev-parse", "--verify", `${ref}^{commit}`])).stdout.trim();
      // update-ref with an expected old value is the cross-process CAS. The
      // snapshot comparison above prevents acknowledging a stale display.
      await git(state.gitRoot!, ["update-ref", ref, snapshot.ref, previous]);
      return true;
    },

    async reviewChangesAgainstSnapshot({ workspaceId, root, baseline }) {
      const state = await ensureInitialized(workspaceId, root);
      if (baseline.kind === "filesystem") {
        if (state.backend?.kind !== "filesystem") throw new Error("Filesystem snapshot cannot be compared with a Git workspace.");
        const current = await state.backend.capture(root);
        const diff = await state.backend.diff(root, baseline, current);
        return formatReviewResult(diff, current, "mission baseline");
      }
      return this.reviewChangesAgainstCommit({ workspaceId, root, baselineCommit: baseline.ref });
    },

    async reviewChangesAgainstCommit({ workspaceId, root, baselineCommit }) {
      const state = await ensureInitialized(workspaceId, root);
      if (!state?.gitRoot) {
        throw new Error(state?.diagnostic ?? "show_changes requires a Git workspace in this version.");
      }
      const baseline = (await git(state.gitRoot, ["rev-parse", "--verify", `${baselineCommit}^{commit}`])).stdout.trim();
      const scope = state.workspaceRelativePath ?? ".";
      const current = await createWorkingTreeSnapshot(state.gitRoot, scope);
      const patch = (await git(state.gitRoot, ["diff", "--binary", "--no-color", baseline, current, "--", scope], {
        maxBuffer: 50 * 1024 * 1024,
      })).stdout;
      const numstat = (await git(state.gitRoot, ["diff", "--numstat", "-z", baseline, current, "--", scope], {
        maxBuffer: 50 * 1024 * 1024,
      })).stdout;
      const files = parseNumstat(numstat);
      const summary = summarizeFiles(files);
      return {
        result:
          summary.files === 0
            ? "No changes since mission baseline."
            : `Changed ${summary.files} ${summary.files === 1 ? "file" : "files"} (+${summary.additions} -${summary.removals}) since mission baseline.`,
        summary,
        files,
        patch,
        snapshot: gitSnapshot(current),
        snapshotKind: "git" as const,
        snapshotRef: current,
        snapshotCommit: current,
      };
    },

    async assertSnapshotMatches({ workspaceId, root, expected }) {
      const state = await ensureInitialized(workspaceId, root);
      if (!state.backend || state.backend.kind !== expected.kind) return false;
      return state.backend.compare(root, expected);
    },

    async materializeSnapshot({ workspaceId, root, snapshot, destination }) {
      const state = await ensureInitialized(workspaceId, root);
      if (!state.backend?.materialize) throw new Error(`Snapshot backend ${snapshot.kind} cannot materialize this snapshot.`);
      await state.backend.materialize(snapshot, destination);
    },

    async assertTreeMatchesCommit({ workspaceId, root, baselineCommit }) {
      const state = await ensureInitialized(workspaceId, root);
      if (!state?.gitRoot) throw new Error(state?.diagnostic ?? "show_changes requires a Git workspace in this version.");
      const expectedTree = (await git(state.gitRoot, ["rev-parse", "--verify", `${baselineCommit}^{tree}`])).stdout.trim();
      const currentTree = await createWorkingTreeTree(state.gitRoot, state.workspaceRelativePath ?? ".");
      return currentTree === expectedTree;
    },

    async commitReviewed({ workspaceId, root, snapshotCommit, workSessionId }) {
      return this.commitReviewedSnapshot({ workspaceId, root, snapshot: gitSnapshot(snapshotCommit), workSessionId });
    },

    async commitReviewedSnapshot({ workspaceId, root, snapshot, workSessionId }) {
      const state = await ensureInitialized(workspaceId, root);
      if (snapshot.kind === "filesystem") {
        if (state.backend?.kind !== "filesystem") throw new Error("Filesystem snapshot cannot be committed to a Git workspace.");
        const baselines = state.filesystemBaselines!;
        if (workSessionId) baselines.sessions.set(workSessionId, snapshot);
        else {
          baselines.presentation = snapshot;
          baselines.presentations.set("default", snapshot);
        }
        await getFsStore().saveBaselines(workspaceId, state.root, baselines);
        await this.clearRecordedMutations({ workspaceId, workSessionId });
        return;
      }
      if (!state?.gitRoot) {
        throw new Error(state?.diagnostic ?? "show_changes checkpoint backend unavailable.");
      }
      // Advance baseline to the EXACT captured snapshot (no recompute — the tree
      // may have changed between capture and persistence).
      await git(state.gitRoot, ["update-ref", sessionBaselineRef(workspaceId, workSessionId), snapshot.ref]);
      await this.clearRecordedMutations({ workspaceId, workSessionId });
    },

    async awaitWorkspaceReady({ workspaceId, root }) {
      const state = await ensureInitialized(workspaceId, root);
      // `ensureInitialized` already awaited the initialization promise; if the
      // state is permanently ineligible (not a git repo and not capturable),
      // there is nothing more to wait for.
      if (state.backend?.kind !== "filesystem") return;
      // Filesystem workspaces are ready once their baselines are saved.
      if (state.filesystemBaselines) return;
      await state.initialization;
    },

    async drain() {
      await getFsStore().close();
    },

    getSnapshotStore() {
      return getFsStore();
    },

    async releaseWorkSessionBaseline({ workspaceId, workSessionId }) {
      await getFsStore().releaseWorkSessionBaseline(workspaceId, workSessionId);
    },

    async captureWorkSessionBaseline({ workspaceId, root, workSessionId }) {
      const state = await ensureInitialized(workspaceId, root);
      if (state.backend?.kind === "filesystem") {
        const current = await state.backend.capture(state.root);
        await this.commitReviewedSnapshot({ workspaceId, root, snapshot: current, workSessionId });
        return { snapshotKind: current.kind, snapshotRef: current.ref };
      }
      if (!state?.gitRoot) {
        throw new Error(state?.diagnostic ?? "Checkpoint backend unavailable for work-session baseline capture.");
      }
      const scope = state.workspaceRelativePath ?? ".";
      const current = await createWorkingTreeSnapshot(state.gitRoot, scope);
      const snapshot = gitSnapshot(current);
      await this.commitReviewedSnapshot({ workspaceId, root, snapshot, workSessionId });
      return { snapshotKind: snapshot.kind, snapshotRef: snapshot.ref };
    },

    async beginMutationIntent({ workspaceId, root, paths, workSessionId }) {
      const state = await ensureInitialized(workspaceId, root);
      const ledger = workSessionId ? mutationLedgerForSession(state, workSessionId) : state.unscopedReviewMutations;
      const operationId = randomUUID();
      const now = new Date().toISOString();
      const insert = options.mutationProvenanceSqlite?.prepare(`
        insert into review_mutation_provenance
          (id, workspace_id, work_session_id, operation_id, path, state, created_at)
        values (?, ?, ?, ?, ?, 'pending', ?)
      `);
      for (const path of (paths.length > 0 ? paths : [undefined])) {
        const rel = path === undefined ? undefined : workspaceRelativePath(root, path);
        if (rel) ledger.set(rel, rel);
        insert?.run(randomUUID(), workspaceId, workSessionId ?? "", operationId, rel ?? null, now);
      }
      return operationId;
    },

    async resolveMutationIntent({ workspaceId, operationId, outcome }) {
      options.mutationProvenanceSqlite?.prepare(`
        update review_mutation_provenance
           set state = ?, resolved_at = ?
         where workspace_id = ? and operation_id = ? and state = 'pending'
      `).run(outcome, new Date().toISOString(), workspaceId, operationId);
    },

    async recordMutations({ workspaceId, root, paths, workSessionId }) {
      const operationId = await this.beginMutationIntent({ workspaceId, root, paths, workSessionId });
      await this.resolveMutationIntent({ workspaceId, operationId, outcome: "applied" });
    },

    async checkpointCoverage({ workspaceId, root, workSessionId }): Promise<CheckpointCoverage> {
      const state = await ensureInitialized(workspaceId, root);
      const memoryPaths = [...new Set([
        ...state.unscopedReviewMutations.keys(),
        ...(workSessionId ? state.reviewMutationsByWorkSession.get(workSessionId)?.keys() ?? [] : []),
      ])];
      const durableRows = options.mutationProvenanceSqlite?.prepare(`
        select path, state, operation_id as operationId from review_mutation_provenance
         where workspace_id = ? and work_session_id in (?, '')
      `).all(workspaceId, workSessionId ?? "") as Array<{ path: string | null; state: string; operationId: string }> | undefined;
      // Unknown provenance superseded by an audited reassessment no longer
      // blocks coverage; the original rows remain as preserved evidence.
      // Pending (unresolved) provenance can never be superseded.
      const reassessedOps = loadReassessedOperationIds(workspaceId, workSessionId ?? "");
      if (durableRows?.some((row) => {
        if (row.state === "unknown" && reassessedOps.has(row.operationId)) return false;
        return row.state !== "applied" || !row.path;
      })) {
        return {
          status: "unknown",
          uncoveredPaths: [],
          reasons: ["A structured mutation outcome is unresolved; inspect the exact workspace state and submit a new assessment."],
          backend: state.backend?.kind ?? "unknown",
          assessedAt: new Date().toISOString(),
          errorCode: "mutation_outcome_unknown",
        };
      }
      const paths = [...new Set([
        ...memoryPaths,
        ...(durableRows ?? []).map((row) => row.path).filter((path): path is string => Boolean(path)),
      ])];
      return classifyCoveragePaths(state, paths);
    },

    async clearRecordedMutations({ workspaceId, workSessionId }) {
      const state = states.get(workspaceId);
      if (state) clearMutationScope(state, workSessionId);
      // Only applied provenance is cleared when the checkpoint advances.
      // Unknown rows are preserved evidence: clearing the ledger must
      // never convert unknown provenance into complete coverage. Unknown
      // rows leave the blocking state only via an audited reassessment.
      options.mutationProvenanceSqlite?.prepare(`
        delete from review_mutation_provenance where workspace_id = ? and work_session_id = ? and state = 'applied'
      `).run(workspaceId, workSessionId ?? "");
    },

    async reassessUnknownProvenance({ workspaceId, root, workSessionId, snapshot, reviewerAuthority, reviewerPrincipalId, reviewerOwnerContextId, reason }) {
      const sqlite = options.mutationProvenanceSqlite;
      if (!sqlite) throw new Error("Mutation provenance store unavailable; unknown provenance cannot be reassessed.");
      if (!reason?.trim()) throw new Error("Reassessment requires an explicit reason.");
      const state = await ensureInitialized(workspaceId, root);
      const rows = sqlite.prepare(`
        select operation_id as operationId, state from review_mutation_provenance
         where workspace_id = ? and work_session_id in (?, '')
      `).all(workspaceId, workSessionId ?? "") as Array<{ operationId: string; state: string }>;
      if (rows.some((row) => row.state === "pending")) {
        throw new Error("Unresolved (pending) mutation provenance must be resolved before it can be reassessed.");
      }
      const alreadyReassessed = loadReassessedOperationIds(workspaceId, workSessionId ?? "");
      const operationIds = [...new Set(
        rows.filter((row) => row.state === "unknown").map((row) => row.operationId),
      )].filter((operationId) => !alreadyReassessed.has(operationId));
      if (operationIds.length === 0) {
        throw new Error("No unreassessed unknown mutation provenance in scope.");
      }
      // The reassessment is only as good as the inspection it binds: the
      // live workspace must still equal the snapshot the reviewer verified.
      const matches = Boolean(state.backend && state.backend.kind === snapshot.kind
        && await state.backend.compare(root, snapshot));
      if (!matches) {
        throw new Error("Reassessment snapshot does not match the live workspace; inspect the current tree and reassess against it.");
      }
      // Fresh assessment over the paths whose provenance is known (memory
      // ledger + applied durable rows). The unknown rows' own paths, when
      // structured, still classify here because the snapshot verification
      // above bound their current content.
      const appliedPaths = rows.length > 0
        ? (sqlite.prepare(`
            select path from review_mutation_provenance
             where workspace_id = ? and work_session_id in (?, '') and state = 'applied'
          `).all(workspaceId, workSessionId ?? "") as Array<{ path: string | null }>).map((row) => row.path).filter((path): path is string => Boolean(path))
        : [];
      const memoryPaths = [...new Set([
        ...state.unscopedReviewMutations.keys(),
        ...(workSessionId ? state.reviewMutationsByWorkSession.get(workSessionId)?.keys() ?? [] : []),
      ])];
      const coverage = await classifyCoveragePaths(state, [...new Set([...memoryPaths, ...appliedPaths])]);
      const reassessmentId = randomUUID();
      sqlite.prepare(`
        insert into review_mutation_reassessments
          (id, workspace_id, work_session_id, operation_ids_json, snapshot_kind, snapshot_ref,
           fresh_coverage_status, reviewer_authority, reviewer_principal_id, reviewer_owner_context_id, reason, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        reassessmentId,
        workspaceId,
        workSessionId ?? "",
        JSON.stringify(operationIds),
        snapshot.kind,
        snapshot.ref,
        coverage.status,
        reviewerAuthority,
        reviewerPrincipalId ?? null,
        reviewerOwnerContextId ?? null,
        reason.trim(),
        new Date().toISOString(),
      );
      return { reassessmentId, operationIds, coverage };
    },

    async readCompleteFile(input: {
      workspaceId: string;
      root: string;
      snapshotKind: WorkspaceSnapshotKind;
      snapshotRef: string;
      relativePath: string;
      maxBytes?: number;
    }): Promise<CompleteSnapshotFileResult> {
      const normalizedPath = input.relativePath.replace(/^\.\//, "").trim();
      if (!normalizedPath || normalizedPath.includes("..") || normalizedPath.startsWith("/") || normalizedPath.includes("\\") || normalizedPath.includes("\0")) {
        throw new Error("relativePath must be a normalized workspace-relative path.");
      }
      const effectiveMaxBytes = Math.max(
        1,
        Math.min(input.maxBytes ?? MAX_SNAPSHOT_FILE_BYTES, MAX_SNAPSHOT_FILE_BYTES),
      );
      let rawBuf: Buffer;
      if (input.snapshotKind === "git") {
        const state = states.get(input.workspaceId);
        const cwd = state?.gitRoot ?? input.root;
        const gitPath = state?.workspaceRelativePath && state.workspaceRelativePath !== "."
          ? `${state.workspaceRelativePath.replace(/\/+$/, "")}/${normalizedPath}`
          : normalizedPath;
        const sizeRes = await execFileAsync("git", ["cat-file", "-s", `${input.snapshotRef}:${gitPath}`], {
          cwd,
          encoding: "utf8",
          timeout: 10_000,
          maxBuffer: 64 * 1024,
        });
        const blobBytes = Number(sizeRes.stdout.trim());
        if (Number.isFinite(blobBytes) && blobBytes > effectiveMaxBytes) {
          return {
            snapshotKind: "git",
            snapshotRef: input.snapshotRef,
            relativePath: normalizedPath,
            complete: false,
            binary: false,
            totalBytes: blobBytes,
            reason: "file_exceeds_max_snapshot_size",
          };
        }
        const res = await execFileAsync("git", ["show", `${input.snapshotRef}:${gitPath}`], {
          cwd,
          encoding: "buffer",
          timeout: 15_000,
          maxBuffer: effectiveMaxBytes + 1024,
        });
        rawBuf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout);
      } else {
        const fsStore = getFsStore();
        const manifest = await fsStore.readManifest({ kind: "filesystem", ref: input.snapshotRef, createdAt: "" });
        const entry = manifest.entries.find((e) => e.path === normalizedPath && e.type === "file");
        if (!entry) {
          throw new Error(`Path "${normalizedPath}" was not found in filesystem snapshot ${input.snapshotRef}.`);
        }
        if (typeof entry.size === "number" && entry.size > effectiveMaxBytes) {
          return {
            snapshotKind: "filesystem",
            snapshotRef: input.snapshotRef,
            relativePath: normalizedPath,
            complete: false,
            binary: false,
            totalBytes: entry.size,
            reason: "file_exceeds_max_snapshot_size",
          };
        }
        rawBuf = await fsStore.readBlobBuffer(entry.sha256);
      }

      const totalBytes = rawBuf.byteLength;
      if (totalBytes > effectiveMaxBytes) {
        return {
          snapshotKind: input.snapshotKind,
          snapshotRef: input.snapshotRef,
          relativePath: normalizedPath,
          complete: false,
          binary: false,
          totalBytes,
          reason: "file_exceeds_max_snapshot_size",
        };
      }

      const probeLen = Math.min(totalBytes, 8192);
      const isBinary = rawBuf.subarray(0, probeLen).includes(0);
      if (isBinary) {
        return {
          snapshotKind: input.snapshotKind,
          snapshotRef: input.snapshotRef,
          relativePath: normalizedPath,
          complete: false,
          binary: true,
          totalBytes,
          reason: "binary_file_uninspectable",
        };
      }

      return {
        snapshotKind: input.snapshotKind,
        snapshotRef: input.snapshotRef,
        relativePath: normalizedPath,
        complete: true,
        binary: false,
        totalBytes,
        content: rawBuf,
      };
    },

    async readFile(input: {
      workspaceId: string;
      root: string;
      snapshotKind: WorkspaceSnapshotKind;
      snapshotRef: string;
      relativePath: string;
      offset?: number;
      limit?: number;
    }): Promise<SnapshotReadResult> {
      const complete = await this.readCompleteFile({
        workspaceId: input.workspaceId,
        root: input.root,
        snapshotKind: input.snapshotKind,
        snapshotRef: input.snapshotRef,
        relativePath: input.relativePath,
      });
      if (complete.binary) {
        return {
          snapshotKind: complete.snapshotKind,
          snapshotRef: complete.snapshotRef,
          relativePath: complete.relativePath,
          binary: true,
          truncated: false,
          totalBytes: complete.totalBytes,
        };
      }
      if (!complete.complete || !complete.content) {
        return {
          snapshotKind: complete.snapshotKind,
          snapshotRef: complete.snapshotRef,
          relativePath: complete.relativePath,
          binary: false,
          truncated: true,
          totalBytes: complete.totalBytes,
        };
      }

      const fullText = complete.content.toString("utf8");
      const offset = Math.max(0, input.offset ?? 0);
      const limit = input.limit !== undefined ? Math.max(1, Math.min(input.limit, 200_000)) : undefined;
      const sliced = limit !== undefined ? fullText.slice(offset, offset + limit) : (offset > 0 ? fullText.slice(offset) : fullText);
      const truncated = limit !== undefined ? (offset + limit < fullText.length) : false;

      return {
        snapshotKind: complete.snapshotKind,
        snapshotRef: complete.snapshotRef,
        relativePath: complete.relativePath,
        binary: false,
        truncated,
        totalBytes: complete.totalBytes,
        content: sliced,
        ...(offset > 0 ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };
    },
  };
}

function gitSnapshot(ref: string): WorkspaceSnapshot {
  return { kind: "git", ref, createdAt: new Date().toISOString() };
}

interface FilesystemManifestEntry {
  path: string;
  type: "file" | "symlink";
  sha256: string;
  size: number;
  executable: boolean;
  target?: string;
}

interface FilesystemManifest {
  version: 1;
  entries: FilesystemManifestEntry[];
}

const FS_REF_PREFIX = "fs:sha256:";
const MAX_FS_DIFF_BYTES = 512 * 1024;
const MAX_FS_TEXT_BYTES = 128 * 1024;

/**
 * Content-addressed checkpoint backend for ordinary directories. It uses
 * lstat/readdir and never follows a workspace symlink, never initializes Git,
 * and never writes into the workspace itself.
 */
export class FilesystemCheckpointBackend implements CheckpointBackend {
  readonly kind = "filesystem" as const;
  /** The transactional store backing this backend. */
  readonly store: FilesystemSnapshotStore;

  constructor(options: { storeRoot?: string; store?: FilesystemSnapshotStore; limits?: FilesystemSnapshotLimits; excludedDirectories?: Iterable<string> } = {}) {
    this.store = options.store ?? new FilesystemSnapshotStore({ storeRoot: options.storeRoot, limits: options.limits, excludedDirectories: options.excludedDirectories });
  }

  async capture(root: string, context?: { workSessionStatus?: string; createdAt?: string }): Promise<WorkspaceSnapshot> {
    return this.store.capture(root, context);
  }

  async diff(_root: string, baseline: WorkspaceSnapshot, current: WorkspaceSnapshot): Promise<Pick<ReviewChangesResult, "summary" | "files" | "patch">> {
    const before = await this.store.readManifest(baseline);
    const after = await this.store.readManifest(current);
    const beforeByPath = new Map(before.entries.map((entry) => [entry.path, entry]));
    const afterByPath = new Map(after.entries.map((entry) => [entry.path, entry]));
    const paths = [...new Set([...beforeByPath.keys(), ...afterByPath.keys()])].sort();
    const files: ReviewFile[] = [];
    const patches: string[] = [];
    let patchBytes = 0;
    for (const path of paths) {
      const oldEntry = beforeByPath.get(path);
      const newEntry = afterByPath.get(path);
      if (oldEntry && newEntry && entriesEqual(oldEntry, newEntry)) continue;
      const oldBytes = oldEntry?.type === "file" ? await this.store.readBlobBuffer(oldEntry.sha256) : undefined;
      const newBytes = newEntry?.type === "file" ? await this.store.readBlobBuffer(newEntry.sha256) : undefined;
      const additions = newBytes ? countLines(newBytes) : 0;
      const removals = oldBytes ? countLines(oldBytes) : 0;
      files.push({ path, type: !oldEntry ? "new" : !newEntry ? "deleted" : "change", additions, removals });
      const rendered = renderFilesystemPatch(path, oldEntry, newEntry, oldBytes, newBytes);
      if (patchBytes < MAX_FS_DIFF_BYTES) {
        const remaining = MAX_FS_DIFF_BYTES - patchBytes;
        const bounded = Buffer.from(rendered, "utf8").subarray(0, remaining).toString("utf8");
        patches.push(bounded);
        patchBytes += Buffer.byteLength(bounded, "utf8");
      }
    }
    if (patchBytes >= MAX_FS_DIFF_BYTES) patches.push("\n[filesystem diff truncated at 512 KiB]\n");
    return { summary: summarizeFiles(files), files, patch: patches.join("") };
  }

  async compare(root: string, expected: WorkspaceSnapshot): Promise<boolean> {
    if (expected.kind !== "filesystem") return false;
    // Bound the comparison: capture the current tree and compare manifests
    // directly. Reuses the store's transactional capture so nothing is
    // leaked if the comparison is interrupted.
    try {
      const current = await this.store.capture(root);
      return current.ref === expected.ref;
    } catch {
      return false;
    }
  }

  async materialize(snapshot: WorkspaceSnapshot, destination: string): Promise<void> {
    const manifest = await this.store.readManifest(snapshot);
    const targetRoot = resolve(destination);
    await mkdir(targetRoot, { recursive: true, mode: 0o700 });
    for (const entry of manifest.entries) {
      const output = safeSnapshotPath(targetRoot, entry.path);
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      if (entry.type === "symlink") {
        await symlink(entry.target ?? "", output);
      } else {
        // Stream the blob out rather than forcing it through a whole-file Buffer.
        const buffer = await this.store.readBlobBuffer(entry.sha256);
        await writeFile(output, buffer, { mode: entry.executable ? 0o755 : 0o644 });
      }
    }
  }

  async loadBaselines(workspaceId: string): Promise<{ root: string; open: WorkspaceSnapshot; presentation: WorkspaceSnapshot; legacy: WorkspaceSnapshot; sessions: Record<string, WorkspaceSnapshot>; presentations?: Record<string, WorkspaceSnapshot> } | undefined> {
    return this.store.loadBaselines(workspaceId);
  }

  async saveBaselines(workspaceId: string, root: string, baselines: { open: WorkspaceSnapshot; presentation: WorkspaceSnapshot; legacy: WorkspaceSnapshot; sessions: Map<string, WorkspaceSnapshot>; presentations?: Map<string, WorkspaceSnapshot> }): Promise<void> {
    return this.store.saveBaselines(workspaceId, root, baselines);
  }

  /** Delegate to the transactional store; the commitReviewedSnapshot path uses this. */
  async validateSnapshot(snapshot: WorkspaceSnapshot): Promise<boolean> {
    return this.store.validateSnapshot(snapshot);
  }

  async releaseWorkSessionBaseline(workspaceId: string, workSessionId: string): Promise<void> {
    return this.store.releaseWorkSessionBaseline(workspaceId, workSessionId);
  }

  async pruneSessionBaselines(workspaceId: string, nonterminalIds: Set<string>): Promise<{ dropped: number }> {
    return this.store.pruneSessionBaselines(workspaceId, nonterminalIds);
  }
}

/** Git implementation kept behind the same backend contract for callers that
 * need to materialize or compare a submitted snapshot without naming commits. */
export class GitCheckpointBackend implements CheckpointBackend {
  readonly kind = "git" as const;

  async capture(root: string): Promise<WorkspaceSnapshot> {
    const eligibility = await getGitEligibility(root);
    if (!eligibility.ok || !eligibility.gitRoot) throw new Error(eligibility.message ?? "Git snapshot unavailable.");
    const scope = gitScopePath(eligibility.gitRoot, root);
    return gitSnapshot(await createWorkingTreeSnapshot(eligibility.gitRoot, scope));
  }

  async diff(root: string, baseline: WorkspaceSnapshot, current: WorkspaceSnapshot): Promise<Pick<ReviewChangesResult, "summary" | "files" | "patch">> {
    if (baseline.kind !== "git" || current.kind !== "git") throw new Error("Git backend requires Git snapshots.");
    const eligibility = await getGitEligibility(root);
    if (!eligibility.ok || !eligibility.gitRoot) throw new Error("Git snapshot unavailable.");
    const scope = gitScopePath(eligibility.gitRoot, root);
    const patch = (await git(eligibility.gitRoot, ["diff", "--binary", "--no-color", baseline.ref, current.ref, "--", scope], { maxBuffer: 50 * 1024 * 1024 })).stdout;
    const numstat = (await git(eligibility.gitRoot, ["diff", "--numstat", "-z", baseline.ref, current.ref, "--", scope], { maxBuffer: 50 * 1024 * 1024 })).stdout;
    const files = parseNumstat(numstat);
    return { summary: summarizeFiles(files), files, patch };
  }

  async compare(root: string, expected: WorkspaceSnapshot): Promise<boolean> {
    if (expected.kind !== "git") return false;
    const eligibility = await getGitEligibility(root);
    if (!eligibility.ok || !eligibility.gitRoot) return false;
    const expectedTree = (await git(eligibility.gitRoot, ["rev-parse", "--verify", `${expected.ref}^{tree}`])).stdout.trim();
    const currentTree = await createWorkingTreeTree(eligibility.gitRoot, gitScopePath(eligibility.gitRoot, root));
    return currentTree === expectedTree;
  }
}

function gitScopePath(gitRoot: string, workspaceRoot: string): string {
  let canonicalGitRoot = resolve(gitRoot);
  let canonicalWorkspaceRoot = resolve(workspaceRoot);
  const toReal = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
  try { canonicalGitRoot = toReal(canonicalGitRoot); } catch { /* fallback */ }
  try { canonicalWorkspaceRoot = toReal(canonicalWorkspaceRoot); } catch { /* fallback */ }
  const rel = relative(canonicalGitRoot, canonicalWorkspaceRoot);
  if (!rel || rel === ".") return ".";
  return rel.replace(/\\/g, "/");
}

function hashBytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function entriesEqual(left: FilesystemManifestEntry, right: FilesystemManifestEntry): boolean {
  return left.type === right.type && left.sha256 === right.sha256 && left.size === right.size && left.executable === right.executable && left.target === right.target;
}

function countLines(value: Buffer): number {
  if (value.byteLength === 0) return 0;
  return value.toString("utf8").split("\n").length - (value[value.byteLength - 1] === 10 ? 1 : 0);
}

function isText(value: Buffer): boolean {
  return !value.subarray(0, Math.min(value.byteLength, MAX_FS_TEXT_BYTES)).includes(0);
}

function renderFilesystemPatch(path: string, oldEntry: FilesystemManifestEntry | undefined, newEntry: FilesystemManifestEntry | undefined, oldBytes: Buffer | undefined, newBytes: Buffer | undefined): string {
  if (oldEntry?.type === "symlink" || newEntry?.type === "symlink") {
    return `--- a/${path}\n+++ b/${path}\n@@ symlink target changed @@\n- ${oldEntry?.target ?? ""}\n+ ${newEntry?.target ?? ""}\n`;
  }
  const oldContent = oldBytes ?? Buffer.alloc(0);
  const newContent = newBytes ?? Buffer.alloc(0);
  if ((oldBytes && !isText(oldBytes)) || (newBytes && !isText(newBytes))) return `Binary files a/${path} and b/${path} differ\n`;
  const oldText = oldContent.byteLength > MAX_FS_TEXT_BYTES ? `${oldContent.subarray(0, MAX_FS_TEXT_BYTES).toString("utf8")}\n[old file truncated]\n` : oldContent.toString("utf8");
  const newText = newContent.byteLength > MAX_FS_TEXT_BYTES ? `${newContent.subarray(0, MAX_FS_TEXT_BYTES).toString("utf8")}\n[new file truncated]\n` : newContent.toString("utf8");
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  return `--- a/${path}\n+++ b/${path}\n@@\n${oldLines.map((line) => `-${line}`).join("\n")}\n${newLines.map((line) => `+${line}`).join("\n")}\n`;
}

function formatReviewResult(diff: Pick<ReviewChangesResult, "summary" | "files" | "patch">, current: WorkspaceSnapshot, baselineLabel: string): ReviewChangesResult {
  return {
    result: diff.summary.files === 0
      ? `No changes since ${baselineLabel}.`
      : `Changed ${diff.summary.files} ${diff.summary.files === 1 ? "file" : "files"} (+${diff.summary.additions} -${diff.summary.removals}) since ${baselineLabel}.`,
    ...diff,
    snapshot: current,
    snapshotKind: current.kind,
    snapshotRef: current.ref,
    snapshotCommit: current.ref,
  };
}

function safeSnapshotPath(root: string, path: string): string {
  const output = resolve(root, path);
  if (output !== root && !output.startsWith(`${root}${sep}`)) throw new Error(`Snapshot path escapes materialization root: ${path}`);
  return output;
}

function reviewRefs(workspaceId: string): Pick<WorkspaceReviewState, "openRef" | "presentationRef" | "legacyBaselineRef"> {
  const segment = safeWorkspaceRefSegment(workspaceId);
  return {
    openRef: `${REVIEW_REF_PREFIX}/${segment}/open`,
    presentationRef: `refs/kontrol/presentation/${segment}/last-shown`,
    legacyBaselineRef: `${REVIEW_REF_PREFIX}/${segment}/baseline`,
  };
}

function presentationRefForOwner(state: WorkspaceReviewState, workspaceId: string, ownerId: string): string {
  if (ownerId === "default") return state.presentationRef;
  const workspaceSegment = safeWorkspaceRefSegment(workspaceId);
  const ownerSegment = createHash("sha256").update(ownerId).digest("hex").slice(0, 32);
  return `refs/kontrol/presentation/${workspaceSegment}/owners/${ownerSegment}`;
}

async function resolveBaselineRef(
  state: WorkspaceReviewState,
  workspaceId: string,
  since: ReviewSince,
  workSessionId: string | undefined,
  presentationOwnerId: string,
): Promise<string> {
  if (since === "workspace_open") return state.openRef;
  if (since === "work_session" || since === "last_review") {
    const ref = sessionBaselineRef(workspaceId, workSessionId);
    await ensureRef(state.gitRoot!, ref, state.openRef);
    return ref;
  }
  const ref = presentationRefForOwner(state, workspaceId, presentationOwnerId);
  await ensureRef(state.gitRoot!, ref, state.openRef);
  return ref;
}

function checkpointRefForMark(
  state: WorkspaceReviewState,
  workspaceId: string,
  since: ReviewSince,
  workSessionId: string | undefined,
  presentationOwnerId: string,
): string {
  if (since === "work_session" || since === "last_review") return sessionBaselineRef(workspaceId, workSessionId);
  return presentationRefForOwner(state, workspaceId, presentationOwnerId);
}

function mutationLedgerForSession(state: WorkspaceReviewStateWithInit, workSessionId: string): Map<string, string> {
  let ledger = state.reviewMutationsByWorkSession.get(workSessionId);
  if (!ledger) {
    ledger = new Map();
    state.reviewMutationsByWorkSession.set(workSessionId, ledger);
  }
  return ledger;
}

function clearMutationScope(state: WorkspaceReviewStateWithInit, workSessionId: string | undefined): void {
  if (workSessionId) state.reviewMutationsByWorkSession.delete(workSessionId);
  else state.unscopedReviewMutations.clear();
}

function sessionBaselineRef(workspaceId: string, workSessionId: string | undefined): string {
  const workspaceSegment = safeWorkspaceRefSegment(workspaceId);
  const sessionSegment = workSessionId ? safeWorkspaceRefSegment(workSessionId) : "_legacy";
  return `refs/kontrol/session/${workspaceSegment}/${sessionSegment}/baseline`;
}

async function hasRef(gitRoot: string, ref: string): Promise<boolean> {
  try {
    await git(gitRoot, ["show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch (error) {
    const exitCode = error !== null && typeof error === "object"
      ? (error as { code?: unknown }).code
      : undefined;
    if (exitCode === 1) return false;
    throw error;
  }
}

async function ensureRef(gitRoot: string, ref: string, fallbackRef: string): Promise<void> {
  try {
    await git(gitRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
    return;
  } catch {
    const fallback = (await git(gitRoot, ["rev-parse", "--verify", `${fallbackRef}^{commit}`])).stdout.trim();
    await git(gitRoot, ["update-ref", ref, fallback]);
  }
}

async function createWorkingTreeSnapshot(gitRoot: string, workspaceRelativePath = "."): Promise<string> {
  const tree = await createWorkingTreeTree(gitRoot, workspaceRelativePath);
  const parent = (await checkpointGit(gitRoot, "git rev-parse HEAD", ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
  const tempDir = await mkdtemp(join(tmpdir(), "kontrol-review-index-"));
  const indexPath = join(tempDir, "index");
  const env = checkpointEnv(indexPath);

  try {
    return (await checkpointGit(gitRoot, "git commit-tree", ["commit-tree", tree, "-p", parent, "-m", "Kontrol review snapshot"], { env })).stdout.trim();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function createWorkingTreeTree(gitRoot: string, workspaceRelativePath = "."): Promise<string> {
  const canonicalRoot = resolve(gitRoot);
  const scope = workspaceRelativePath || ".";
  return gitCheckpointCaptures.run(canonicalRoot, scope, () => createWorkingTreeTreeUncoordinated(canonicalRoot, scope));
}

async function createWorkingTreeTreeUncoordinated(gitRoot: string, workspaceRelativePath: string): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), "kontrol-review-index-"));
  const indexPath = join(tempDir, "index");
  const env = checkpointEnv(indexPath);

  try {
    await checkpointGit(gitRoot, "git read-tree", ["read-tree", "HEAD"], { env }, tempDir);
    await checkpointGit(gitRoot, "git add", ["add", "-A", "--", workspaceRelativePath], { env }, tempDir);
    return (await checkpointGit(gitRoot, "git write-tree", ["write-tree"], { env }, tempDir)).stdout.trim();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function checkpointGit(
  gitRoot: string,
  operation: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv } = {},
  temporaryRoot?: string,
) {
  try {
    return await git(gitRoot, args, options);
  } catch (error) {
    const entry = error !== null && typeof error === "object" ? error as { code?: unknown; stderr?: unknown } : undefined;
    const rawStderr = typeof entry?.stderr === "string" ? entry.stderr : "";
    const stderr = sanitizeCheckpointStderr(rawStderr, gitRoot, temporaryRoot);
    const rawCode = entry?.code;
    const code = typeof rawCode === "number" ? `exit_${rawCode}`
      : typeof rawCode === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(rawCode) ? rawCode
        : "git_failed";
    throw new CheckpointCaptureError({ code, operation, stderr });
  }
}

function sanitizeCheckpointStderr(stderr: string, gitRoot: string, temporaryRoot?: string): string {
  let safe = stderr
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replaceAll(resolve(gitRoot), "<workspace>");
  if (temporaryRoot) safe = safe.replaceAll(temporaryRoot, "<temporary-index>");
  safe = safe
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/((?:token|password|secret|authorization|credential)[=:]\s*)\S+/gi, "$1[redacted]")
    .replace(/[\r\n\t\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const limit = 1_000;
  if (Buffer.byteLength(safe, "utf8") <= limit) return safe;
  let bounded = "";
  for (const char of safe) {
    if (Buffer.byteLength(bounded + char, "utf8") > limit - 3) break;
    bounded += char;
  }
  return `${bounded}...`;
}

function checkpointEnv(indexPath: string): NodeJS.ProcessEnv {
  return {
    GIT_INDEX_FILE: indexPath,
    GIT_AUTHOR_NAME: "Kontrol",
    GIT_AUTHOR_EMAIL: "kontrol@users.noreply.local",
    GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Kontrol",
    GIT_COMMITTER_EMAIL: "kontrol@users.noreply.local",
    GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
  };
}

function parseNumstat(output: string): ReviewFile[] {
  const fields = output.split("\0").filter((field) => field.length > 0);
  const files: ReviewFile[] = [];

  for (let index = 0; index < fields.length;) {
    const header = fields[index++] ?? "";
    const parts = header.split("\t");
    const additions = parseStatNumber(parts[0]);
    const removals = parseStatNumber(parts[1]);

    if (parts.length >= 3) {
      const path = parts[2] ?? "";
      if (path) files.push({ path, type: fileType(path, undefined, additions, removals), additions, removals });
      continue;
    }

    const previousPath = fields[index++];
    const path = fields[index++];
    if (!path) continue;

    files.push({
      path,
      previousPath,
      type: fileType(path, previousPath, additions, removals),
      additions,
      removals,
    });
  }

  return files;
}

function parseStatNumber(value: string | undefined): number {
  if (!value || value === "-") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function fileType(
  path: string,
  previousPath: string | undefined,
  additions: number,
  removals: number,
): ReviewFile["type"] {
  if (previousPath) return additions === 0 && removals === 0 ? "rename-pure" : "rename-changed";
  if (additions > 0 && removals === 0) return "new";
  if (additions === 0 && removals > 0) return "deleted";
  return "change";
}

function summarizeFiles(files: ReviewFile[]): ReviewSummary {
  return files.reduce<ReviewSummary>(
    (summary, file) => ({
      files: summary.files + 1,
      additions: summary.additions + file.additions,
      removals: summary.removals + file.removals,
    }),
    { files: 0, additions: 0, removals: 0 },
  );
}
