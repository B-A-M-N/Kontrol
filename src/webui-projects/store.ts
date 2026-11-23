/**
 * Durable SQLite store for local workspace_projects <-> WebUI Project bindings.
 *
 * Enforces:
 * - CAS-owned provisioning leases (`acquired: true | false`, `provisioningNonce`)
 * - Tombstone detach/supersede (never hard-deletes rows referenced by historical turns/routes)
 * - Refusal to detach while active routes, active/uncertain browser turns, or pending decisions reference the binding
 * - Immutable remote project key per binding ID (different remote key supersedes old binding and mints a new ID)
 * - Material vs non-material revision semantics (title/lastVerifiedAt/URL normalization do not bump revision)
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  reviewBrowserTurns,
  reviewRoutes,
  supervisorModelDecisions,
  webuiProjectBindings,
  workspaceProjects,
  workspaceSessions,
  type WebUiProjectBindingRow,
} from "../db/schema.js";
import { webuiProjectFingerprint } from "./context-policy.js";
import type {
  WebUiContextIsolationAssurance,
  WebUiProjectBinding,
  WebUiProjectBindingStatus,
  WebUiProjectMemoryMode,
  WebUiProjectProvider,
  WebUiProjectSharingStatus,
} from "./types.js";

const TOMBSTONE_STATUSES = ["detached", "superseded"] as const;
const ACTIVE_TURN_STATES = [
  "leased",
  "browser_ready",
  "dispatching",
  "prompt_accepted",
  "model_generating",
  "generation_finished",
  "awaiting_feedback",
  "uncertain",
] as const;

function rowToBinding(row: WebUiProjectBindingRow): WebUiProjectBinding {
  return {
    id: row.id,
    workspaceProjectId: row.workspaceProjectId,
    browserProfileId: row.browserProfileId,
    provider: (row.provider as WebUiProjectProvider) ?? "chatgpt",
    webuiProjectKey: row.webuiProjectKey ?? undefined,
    webuiProjectUrl: row.webuiProjectUrl ?? undefined,
    webuiProjectTitle: row.webuiProjectTitle ?? undefined,
    projectFingerprint: row.projectFingerprint ?? undefined,
    localProjectIncarnationSha256: row.localProjectIncarnationSha256 ?? undefined,
    contextPolicyVersion: row.contextPolicyVersion,
    contextPolicySha256: row.contextPolicySha256,
    memoryMode: (row.memoryMode as WebUiProjectMemoryMode) ?? "unknown",
    memoryModeVerifiedAt: row.memoryModeVerifiedAt ?? undefined,
    contextIsolationAssurance: (row.contextIsolationAssurance as WebUiContextIsolationAssurance) ?? "unverified",
    sharingStatus: (row.sharingStatus as WebUiProjectSharingStatus) ?? "unknown",
    verifiedAuthRevision: row.verifiedAuthRevision ?? undefined,
    verifiedAccountIdentitySha256: row.verifiedAccountIdentitySha256 ?? undefined,
    accountIdentityAssurance: (row.accountIdentityAssurance as "verified" | "unverified") ?? "unverified",
    provisioningNonce: row.provisioningNonce ?? undefined,
    provisioningHolderId: row.provisioningHolderId ?? undefined,
    provisioningLeaseExpiresAt: row.provisioningLeaseExpiresAt ?? undefined,
    suggestedTitle: row.suggestedTitle ?? undefined,
    lastError: row.lastError ?? undefined,
    provisioningStartedAt: row.provisioningStartedAt ?? undefined,
    status: row.status as WebUiProjectBindingStatus,
    revision: row.revision,
    verifiedAt: row.verifiedAt ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function computeIsolationAssurance(
  memoryMode: WebUiProjectMemoryMode,
  explicit?: WebUiContextIsolationAssurance,
): WebUiContextIsolationAssurance {
  if (explicit) return explicit;
  if (memoryMode === "project_only" || memoryMode === "memory_disabled") return "verified";
  if (memoryMode === "default") return "degraded";
  return "unverified";
}

export type BeginProvisioningResult =
  | { acquired: true; binding: WebUiProjectBinding; provisioningNonce: string }
  | { acquired: false; binding: WebUiProjectBinding; reason: string };

export interface WebUiProjectBindingStore {
  getById(id: string): WebUiProjectBinding | undefined;
  getForWorkspaceProject(input: {
    workspaceProjectId: string;
    browserProfileId: string;
    provider?: WebUiProjectProvider;
  }): WebUiProjectBinding | undefined;
  getForWorkspaceSession(
    workspaceSessionId: string,
    browserProfileId?: string,
    provider?: WebUiProjectProvider,
  ): WebUiProjectBinding | undefined;
  listForWorkspaceProject(workspaceProjectId: string, options?: { includeTombstones?: boolean }): WebUiProjectBinding[];
  listActive(): WebUiProjectBinding[];
  listReadinessRelevant(filter?: {
    provider?: WebUiProjectProvider;
    workspaceProjectId?: string;
  }): WebUiProjectBinding[];
  /** Returns a human-readable reason if any active route, active/uncertain browser turn, or pending/dispatched supervisor decision references this binding. */
  getActiveReferenceReason(bindingId: string): string | undefined;

  /**
   * P0.3: CAS-owned provisioning lease acquisition.
   * Only returns `{ acquired: true }` when this caller owns the exclusive
   * `provisioningNonce` for a fresh provisioning transition. Concurrent callers
   * or retries while already `provisioning` or `uncertain` receive `{ acquired: false }`.
   */
  beginProvisioning(input: {
    workspaceProjectId: string;
    browserProfileId: string;
    provider?: WebUiProjectProvider;
    suggestedTitle: string;
    localProjectIncarnationSha256?: string;
    contextPolicyVersion: number;
    contextPolicySha256: string;
    holderId?: string;
    leaseMs?: number;
  }): BeginProvisioningResult;
  /** Item #7: Transition expired provisioning leases to `uncertain` (never blindly retryable). */
  reconcileExpiredProvisioning(input?: { now?: string }): { transitioned: number; bindingIds: string[] };

  /**
   * P0.4 / P0.25: Reserve a durable `verification_pending` row BEFORE writing
   * managed instructions so the real binding ID is baked into the managed block
   * and the row is NEVER marked `active` until instructions are read back and verified.
   * If an existing live binding has a DIFFERENT `webuiProjectKey`, supersedes it
   * and mints a brand-new binding ID.
   */
  reserveVerificationPending(input: {
    workspaceProjectId: string;
    browserProfileId: string;
    provider?: WebUiProjectProvider;
    webuiProjectKey: string;
    webuiProjectUrl: string;
    webuiProjectTitle?: string;
    localProjectIncarnationSha256?: string;
    contextPolicyVersion: number;
    contextPolicySha256: string;
    memoryMode: WebUiProjectMemoryMode;
    contextIsolationAssurance?: WebUiContextIsolationAssurance;
    sharingStatus: WebUiProjectSharingStatus;
    verifiedAuthRevision?: number;
    verifiedAccountIdentitySha256?: string;
    accountIdentityAssurance?: "verified" | "unverified";
    expectedProvisioningNonce?: string;
    expectedId?: string;
    expectedRevision?: number;
  }): WebUiProjectBinding;

  /**
   * P0.4: Promote a `verification_pending` (or leased `provisioning`) binding to `active`
   * using strict expected-revision / optional provisioning-nonce CAS.
   */
  activateBinding(input: {
    id: string;
    expectedRevision: number;
    expectedProvisioningNonce?: string;
    webuiProjectKey: string;
    webuiProjectUrl: string;
    webuiProjectTitle?: string;
    localProjectIncarnationSha256?: string;
    contextPolicyVersion: number;
    contextPolicySha256: string;
    memoryMode: WebUiProjectMemoryMode;
    contextIsolationAssurance?: WebUiContextIsolationAssurance;
    sharingStatus: WebUiProjectSharingStatus;
    verifiedAuthRevision?: number;
    verifiedAccountIdentitySha256?: string;
    accountIdentityAssurance?: "verified" | "unverified";
  }): WebUiProjectBinding;

  /**
   * Direct verified binding creation/update for already-verified callers.
   * Still enforces P0.25 (never repoints an existing binding ID to a different
   * remote project key — supersedes the old binding and creates a new ID).
   */
  createVerifiedBinding(input: {
    id?: string;
    workspaceProjectId: string;
    browserProfileId: string;
    provider?: WebUiProjectProvider;
    webuiProjectKey: string;
    webuiProjectUrl: string;
    webuiProjectTitle?: string;
    localProjectIncarnationSha256?: string;
    contextPolicyVersion: number;
    contextPolicySha256: string;
    memoryMode?: WebUiProjectMemoryMode;
    contextIsolationAssurance?: WebUiContextIsolationAssurance;
    sharingStatus?: WebUiProjectSharingStatus;
    verifiedAuthRevision?: number;
    verifiedAccountIdentitySha256?: string;
    accountIdentityAssurance?: "verified" | "unverified";
    expectedProvisioningNonce?: string;
  }): WebUiProjectBinding;

  markUncertain(id: string, reason: string, cas?: { expectedRevision?: number; expectedProvisioningNonce?: string }): WebUiProjectBinding | undefined;
  markStale(id: string, reason: string, status?: "stale" | "stale_local_project"): WebUiProjectBinding | undefined;
  markUnavailable(id: string, reason: string): WebUiProjectBinding | undefined;
  markFailed(id: string, reason: string, cas?: { expectedRevision?: number; expectedProvisioningNonce?: string }): WebUiProjectBinding | undefined;

  /**
   * P1.7: Updates verified metadata. Only bumps `revision` on MATERIAL changes
   * (auth revision, isolation assurance, sharing status, memory mode, or status
   * transition to active). Harmless refreshes (title, lastVerifiedAt, URL
   * normalization) preserve `revision` so active routes are not needlessly fenced.
   */
  touchVerified(id: string, input: {
    webuiProjectUrl?: string;
    webuiProjectTitle?: string;
    verifiedAuthRevision?: number;
    verifiedAccountIdentitySha256?: string;
    accountIdentityAssurance?: "verified" | "unverified";
    memoryMode?: WebUiProjectMemoryMode;
    contextIsolationAssurance?: WebUiContextIsolationAssurance;
    sharingStatus?: WebUiProjectSharingStatus;
    expectedRevision?: number;
  }): WebUiProjectBinding | undefined;

  updateContextPolicy(id: string, input: {
    contextPolicyVersion: number;
    contextPolicySha256: string;
    expectedRevision?: number;
  }): WebUiProjectBinding | undefined;

  /**
   * P0.24: Tombstones a binding (`status = "detached"`). Never hard-deletes.
   * Refuses if any active route, active/uncertain browser turn, or pending
   * supervisor decision currently references the binding.
   */
  detach(id: string): { detached: boolean; reason?: string; binding?: WebUiProjectBinding };
}

export function createWebUiProjectBindingStore(database: DatabaseHandle): WebUiProjectBindingStore {
  const now = () => new Date().toISOString();

  function getById(id: string): WebUiProjectBinding | undefined {
    const row = database.db.select().from(webuiProjectBindings).where(eq(webuiProjectBindings.id, id)).get();
    return row ? rowToBinding(row) : undefined;
  }

  function getForWorkspaceProject(input: {
    workspaceProjectId: string;
    browserProfileId: string;
    provider?: WebUiProjectProvider;
  }): WebUiProjectBinding | undefined {
    const provider = input.provider ?? "chatgpt";
    const row = database.db.select().from(webuiProjectBindings).where(and(
      eq(webuiProjectBindings.workspaceProjectId, input.workspaceProjectId),
      eq(webuiProjectBindings.browserProfileId, input.browserProfileId),
      eq(webuiProjectBindings.provider, provider),
      notInArray(webuiProjectBindings.status, [...TOMBSTONE_STATUSES]),
    )).get();
    return row ? rowToBinding(row) : undefined;
  }

  function getForWorkspaceSession(
    workspaceSessionId: string,
    browserProfileId?: string,
    provider?: WebUiProjectProvider,
  ): WebUiProjectBinding | undefined {
    const ws = database.db.select({ projectId: workspaceSessions.projectId, canonicalRoot: workspaceSessions.root })
      .from(workspaceSessions)
      .where(eq(workspaceSessions.id, workspaceSessionId))
      .get();
    let projectId = ws?.projectId ?? undefined;
    if (!projectId && ws?.canonicalRoot) {
      projectId = database.db.select({ id: workspaceProjects.id })
        .from(workspaceProjects)
        .where(eq(workspaceProjects.canonicalRoot, ws.canonicalRoot))
        .get()?.id;
    }
    if (!projectId) return undefined;
    const normProvider = provider?.trim().toLowerCase();
    if (browserProfileId && normProvider) {
      return getForWorkspaceProject({ workspaceProjectId: projectId, browserProfileId, provider: normProvider });
    }
    const conditions = [
      eq(webuiProjectBindings.workspaceProjectId, projectId),
      notInArray(webuiProjectBindings.status, [...TOMBSTONE_STATUSES]),
      ...(browserProfileId ? [eq(webuiProjectBindings.browserProfileId, browserProfileId)] : []),
      ...(normProvider ? [eq(webuiProjectBindings.provider, normProvider)] : []),
    ];
    const rows = database.db.select().from(webuiProjectBindings)
      .where(and(...conditions))
      .orderBy(desc(webuiProjectBindings.updatedAt))
      .all();
    // P1 #5: When multiple non-tombstoned bindings exist across distinct
    // providers or browser profiles and the caller did not disambiguate,
    // fail closed (return undefined) rather than picking by updated_at timing.
    if (rows.length > 1) {
      return undefined;
    }
    return rows[0] ? rowToBinding(rows[0]) : undefined;
  }

  function hasActiveReferences(bindingId: string): string | undefined {
    const activeRoute = database.db.select({ id: reviewRoutes.id })
      .from(reviewRoutes)
      .where(and(
        eq(reviewRoutes.webuiProjectBindingId, bindingId),
        eq(reviewRoutes.status, "active"),
      ))
      .get();
    if (activeRoute) {
      return `Binding ${bindingId} is referenced by active review route ${activeRoute.id}.`;
    }
    const activeTurn = database.db.select({ id: reviewBrowserTurns.id, state: reviewBrowserTurns.state })
      .from(reviewBrowserTurns)
      .where(and(
        eq(reviewBrowserTurns.webuiProjectBindingId, bindingId),
        inArray(reviewBrowserTurns.state, [...ACTIVE_TURN_STATES]),
      ))
      .get();
    if (activeTurn) {
      return `Binding ${bindingId} is referenced by active/uncertain browser turn ${activeTurn.id} (${activeTurn.state}).`;
    }
    // Check pending/dispatched supervisor decisions on any route using this binding.
    const pendingDecision = database.sqlite.prepare(`
      select smd.id as id
      from supervisor_model_decisions smd
      join review_routes rr on rr.work_session_id = smd.work_session_id
      where rr.webui_project_binding_id = ?
        and smd.dispatch_state in ('pending', 'dispatched')
      limit 1
    `).get(bindingId) as { id: string } | undefined;
    if (pendingDecision) {
      return `Binding ${bindingId} is referenced by pending supervisor decision ${pendingDecision.id}.`;
    }
    return undefined;
  }

  function supersedeRow(id: string, reason: string, time: string): void {
    database.db.update(webuiProjectBindings).set({
      status: "superseded",
      provisioningNonce: null,
      lastError: reason,
      revision: sql`${webuiProjectBindings.revision} + 1`,
      updatedAt: time,
    }).where(eq(webuiProjectBindings.id, id)).run();
  }

  return {
    getById,
    getForWorkspaceProject,
    getForWorkspaceSession,
    getActiveReferenceReason: hasActiveReferences,

    listForWorkspaceProject(workspaceProjectId, options) {
      const where = options?.includeTombstones
        ? eq(webuiProjectBindings.workspaceProjectId, workspaceProjectId)
        : and(
          eq(webuiProjectBindings.workspaceProjectId, workspaceProjectId),
          notInArray(webuiProjectBindings.status, [...TOMBSTONE_STATUSES]),
        );
      return database.db.select().from(webuiProjectBindings)
        .where(where)
        .orderBy(desc(webuiProjectBindings.updatedAt))
        .all()
        .map(rowToBinding);
    },

    listActive() {
      return database.db.select().from(webuiProjectBindings)
        .where(eq(webuiProjectBindings.status, "active"))
        .orderBy(desc(webuiProjectBindings.updatedAt))
        .all()
        .map(rowToBinding);
    },

    listReadinessRelevant(filter) {
      const normProvider = filter?.provider?.trim().toLowerCase();
      const conditions = [
        inArray(webuiProjectBindings.status, ["active", "provisioning", "verification_pending", "uncertain"]),
        ...(normProvider ? [eq(webuiProjectBindings.provider, normProvider)] : []),
        ...(filter?.workspaceProjectId ? [eq(webuiProjectBindings.workspaceProjectId, filter.workspaceProjectId)] : []),
      ];
      return database.db.select().from(webuiProjectBindings)
        .where(and(...conditions))
        .orderBy(desc(webuiProjectBindings.updatedAt))
        .all()
        .map(rowToBinding);
    },

    beginProvisioning(input): BeginProvisioningResult {
      const provider = input.provider ?? "chatgpt";
      const nowMs = Date.now();
      const time = new Date(nowMs).toISOString();
      const leaseMs = Math.max(30_000, Math.min(input.leaseMs ?? 5 * 60_000, 30 * 60_000));
      const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
      const holderId = input.holderId ?? `proc-${process.pid}`;
      return database.sqlite.transaction((): BeginProvisioningResult => {
        const existing = getForWorkspaceProject({
          workspaceProjectId: input.workspaceProjectId,
          browserProfileId: input.browserProfileId,
          provider,
        });
        if (existing) {
          if (existing.status === "uncertain") {
            return {
              acquired: false,
              binding: existing,
              reason: `WebUI project binding ${existing.id} is uncertain; reconcile remote state before creating another project.`,
            };
          }
          if (existing.status === "provisioning") {
            // Item #7: If the provisioning lease expired, transition to uncertain so
            // an operator can reconcile instead of wedging forever or blindly duplicating.
            if (existing.provisioningLeaseExpiresAt && Date.parse(existing.provisioningLeaseExpiresAt) <= nowMs) {
              database.db.update(webuiProjectBindings).set({
                status: "uncertain",
                lastError: "Provisioning lease expired; reconcile remote Project state before retrying.",
                revision: existing.revision + 1,
                updatedAt: time,
              }).where(and(eq(webuiProjectBindings.id, existing.id), eq(webuiProjectBindings.revision, existing.revision))).run();
              const updated = getById(existing.id) ?? existing;
              return {
                acquired: false,
                binding: updated,
                reason: `WebUI project binding ${existing.id} provisioning lease expired and transitioned to uncertain; reconcile before retrying.`,
              };
            }
            return {
              acquired: false,
              binding: existing,
              reason: `WebUI project binding ${existing.id} is already being provisioned by another holder.`,
            };
          }
          if (existing.status === "active" || existing.status === "verification_pending") {
            return {
              acquired: false,
              binding: existing,
              reason: `WebUI project binding ${existing.id} is already ${existing.status}.`,
            };
          }
          if (existing.webuiProjectKey) {
            supersedeRow(existing.id, "Superseded by new provisioning attempt.", time);
          } else {
            const nonce = `prov_${randomUUID()}`;
            const res = database.db.update(webuiProjectBindings).set({
              status: "provisioning",
              provisioningNonce: nonce,
              provisioningHolderId: holderId,
              provisioningLeaseExpiresAt: leaseExpiresAt,
              suggestedTitle: input.suggestedTitle,
              localProjectIncarnationSha256: input.localProjectIncarnationSha256 ?? existing.localProjectIncarnationSha256 ?? null,
              contextPolicyVersion: input.contextPolicyVersion,
              contextPolicySha256: input.contextPolicySha256,
              provisioningStartedAt: time,
              lastError: null,
              revision: existing.revision + 1,
              updatedAt: time,
            }).where(and(
              eq(webuiProjectBindings.id, existing.id),
              eq(webuiProjectBindings.revision, existing.revision),
              eq(webuiProjectBindings.status, existing.status),
            )).run();
            if (res.changes !== 1) {
              return { acquired: false, binding: getById(existing.id) ?? existing, reason: "Provisioning CAS conflict." };
            }
            return { acquired: true, binding: getById(existing.id)!, provisioningNonce: nonce };
          }
        }
        const id = `wprojbind_${randomUUID()}`;
        const nonce = `prov_${randomUUID()}`;
        database.db.insert(webuiProjectBindings).values({
          id,
          workspaceProjectId: input.workspaceProjectId,
          browserProfileId: input.browserProfileId,
          provider,
          localProjectIncarnationSha256: input.localProjectIncarnationSha256 ?? null,
          contextPolicyVersion: input.contextPolicyVersion,
          contextPolicySha256: input.contextPolicySha256,
          provisioningNonce: nonce,
          provisioningHolderId: holderId,
          provisioningLeaseExpiresAt: leaseExpiresAt,
          suggestedTitle: input.suggestedTitle,
          provisioningStartedAt: time,
          status: "provisioning",
          revision: 1,
          createdAt: time,
          updatedAt: time,
        }).run();
        return { acquired: true, binding: getById(id)!, provisioningNonce: nonce };
      })();
    },

    reconcileExpiredProvisioning(input) {
      const nowIso = input?.now ?? now();
      const nowMs = Date.parse(nowIso);
      return database.sqlite.transaction(() => {
        const rows = database.db.select().from(webuiProjectBindings)
          .where(eq(webuiProjectBindings.status, "provisioning"))
          .all();
        const bindingIds: string[] = [];
        for (const row of rows) {
          const expires = row.provisioningLeaseExpiresAt ? Date.parse(row.provisioningLeaseExpiresAt) : 0;
          if (!row.provisioningLeaseExpiresAt || expires <= nowMs) {
            database.db.update(webuiProjectBindings).set({
              status: "uncertain",
              lastError: "Provisioning lease expired during crash/restart recovery; reconcile remote Project state before retrying.",
              revision: row.revision + 1,
              updatedAt: nowIso,
            }).where(and(eq(webuiProjectBindings.id, row.id), eq(webuiProjectBindings.revision, row.revision))).run();
            bindingIds.push(row.id);
          }
        }
        return { transitioned: bindingIds.length, bindingIds };
      })();
    },

    reserveVerificationPending(input) {
      const provider = input.provider ?? "chatgpt";
      const projectKey = input.webuiProjectKey.trim();
      const projectUrl = input.webuiProjectUrl.trim();
      if (!projectKey || !projectUrl) {
        throw new Error("WebUI project binding requires a non-empty stable webuiProjectKey and webuiProjectUrl.");
      }
      const fingerprint = webuiProjectFingerprint(provider, projectKey);
      const time = now();
      const memoryMode = input.memoryMode;
      const isolation = computeIsolationAssurance(memoryMode, input.contextIsolationAssurance);

      return database.sqlite.transaction(() => {
        const existing = (input.expectedId ? getById(input.expectedId) : undefined)
          ?? getForWorkspaceProject({
            workspaceProjectId: input.workspaceProjectId,
            browserProfileId: input.browserProfileId,
            provider,
          });

        if (existing) {
          if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
            throw new Error(`WebUI project binding ${existing.id} revision conflict (expected ${input.expectedRevision}, actual ${existing.revision}).`);
          }
          if (input.expectedProvisioningNonce !== undefined && existing.provisioningNonce !== input.expectedProvisioningNonce) {
            throw new Error(`WebUI project binding ${existing.id} provisioning nonce mismatch.`);
          }
          // P0.25: Never repoint a binding ID to a DIFFERENT remote project key.
          if (existing.webuiProjectKey && existing.webuiProjectKey !== projectKey) {
            const refErr = hasActiveReferences(existing.id);
            if (refErr) {
              throw new Error(`Cannot replace WebUI project binding ${existing.id} with a different remote project while in use: ${refErr}`);
            }
            supersedeRow(existing.id, `Superseded by new remote WebUI Project ${projectKey}.`, time);
          } else {
            database.db.update(webuiProjectBindings).set({
              webuiProjectKey: projectKey,
              webuiProjectUrl: projectUrl,
              webuiProjectTitle: input.webuiProjectTitle ?? existing.webuiProjectTitle ?? null,
              projectFingerprint: fingerprint,
              localProjectIncarnationSha256: input.localProjectIncarnationSha256 ?? existing.localProjectIncarnationSha256 ?? null,
              contextPolicyVersion: input.contextPolicyVersion,
              contextPolicySha256: input.contextPolicySha256,
              memoryMode,
              memoryModeVerifiedAt: memoryMode !== "unknown" ? time : null,
              contextIsolationAssurance: isolation,
              sharingStatus: input.sharingStatus,
              verifiedAuthRevision: input.verifiedAuthRevision ?? existing.verifiedAuthRevision ?? null,
              verifiedAccountIdentitySha256: input.verifiedAccountIdentitySha256 ?? existing.verifiedAccountIdentitySha256 ?? null,
              accountIdentityAssurance: input.accountIdentityAssurance ?? (input.verifiedAccountIdentitySha256 ? "verified" : existing.accountIdentityAssurance ?? "unverified"),
              lastError: null,
              status: "verification_pending",
              revision: existing.revision + 1,
              updatedAt: time,
            }).where(and(
              eq(webuiProjectBindings.id, existing.id),
              eq(webuiProjectBindings.revision, existing.revision),
            )).run();
            return getById(existing.id)!;
          }
        }

        const id = `wprojbind_${randomUUID()}`;
        database.db.insert(webuiProjectBindings).values({
          id,
          workspaceProjectId: input.workspaceProjectId,
          browserProfileId: input.browserProfileId,
          provider,
          webuiProjectKey: projectKey,
          webuiProjectUrl: projectUrl,
          webuiProjectTitle: input.webuiProjectTitle ?? null,
          projectFingerprint: fingerprint,
          localProjectIncarnationSha256: input.localProjectIncarnationSha256 ?? null,
          contextPolicyVersion: input.contextPolicyVersion,
          contextPolicySha256: input.contextPolicySha256,
          memoryMode,
          memoryModeVerifiedAt: memoryMode !== "unknown" ? time : null,
          contextIsolationAssurance: isolation,
          sharingStatus: input.sharingStatus,
          verifiedAuthRevision: input.verifiedAuthRevision ?? null,
          verifiedAccountIdentitySha256: input.verifiedAccountIdentitySha256 ?? null,
          accountIdentityAssurance: input.accountIdentityAssurance ?? (input.verifiedAccountIdentitySha256 ? "verified" : "unverified"),
          status: "verification_pending",
          revision: 1,
          createdAt: time,
          updatedAt: time,
        }).run();
        return getById(id)!;
      })();
    },

    activateBinding(input) {
      const projectKey = input.webuiProjectKey.trim();
      const projectUrl = input.webuiProjectUrl.trim();
      if (!projectKey || !projectUrl) {
        throw new Error("Cannot activate WebUI project binding without stable webuiProjectKey and webuiProjectUrl.");
      }
      const time = now();
      const isolation = computeIsolationAssurance(input.memoryMode, input.contextIsolationAssurance);
      return database.sqlite.transaction(() => {
        const existing = getById(input.id);
        if (!existing) throw new Error(`Unknown WebUI project binding: ${input.id}`);
        if (existing.revision !== input.expectedRevision) {
          throw new Error(`WebUI project binding ${input.id} revision conflict during activation.`);
        }
        if (input.expectedProvisioningNonce !== undefined && existing.provisioningNonce !== input.expectedProvisioningNonce) {
          throw new Error(`WebUI project binding ${input.id} provisioning nonce mismatch during activation.`);
        }
        if (existing.webuiProjectKey && existing.webuiProjectKey !== projectKey) {
          throw new Error(`Cannot activate binding ${input.id} with a different remote project key (${projectKey} != ${existing.webuiProjectKey}).`);
        }
        const fingerprint = webuiProjectFingerprint(existing.provider, projectKey);
        const res = database.db.update(webuiProjectBindings).set({
          webuiProjectKey: projectKey,
          webuiProjectUrl: projectUrl,
          webuiProjectTitle: input.webuiProjectTitle ?? existing.webuiProjectTitle ?? null,
          projectFingerprint: fingerprint,
          localProjectIncarnationSha256: input.localProjectIncarnationSha256 ?? existing.localProjectIncarnationSha256 ?? null,
          contextPolicyVersion: input.contextPolicyVersion,
          contextPolicySha256: input.contextPolicySha256,
          memoryMode: input.memoryMode,
          memoryModeVerifiedAt: input.memoryMode !== "unknown" ? time : null,
          contextIsolationAssurance: isolation,
          sharingStatus: input.sharingStatus,
          verifiedAuthRevision: input.verifiedAuthRevision ?? existing.verifiedAuthRevision ?? null,
          verifiedAccountIdentitySha256: input.verifiedAccountIdentitySha256 ?? existing.verifiedAccountIdentitySha256 ?? null,
          accountIdentityAssurance: input.accountIdentityAssurance ?? (input.verifiedAccountIdentitySha256 ? "verified" : existing.accountIdentityAssurance ?? "unverified"),
          provisioningNonce: null,
          lastError: null,
          status: "active",
          revision: existing.revision + 1,
          verifiedAt: time,
          updatedAt: time,
        }).where(and(
          eq(webuiProjectBindings.id, existing.id),
          eq(webuiProjectBindings.revision, existing.revision),
        )).run();
        if (res.changes !== 1) throw new Error(`WebUI project binding ${input.id} lost CAS during activation.`);
        return getById(existing.id)!;
      })();
    },

    createVerifiedBinding(input) {
      const provider = input.provider ?? "chatgpt";
      const projectKey = input.webuiProjectKey.trim();
      const projectUrl = input.webuiProjectUrl.trim();
      if (!projectKey || !projectUrl) {
        throw new Error("Verified WebUI project binding requires a non-empty stable webuiProjectKey and webuiProjectUrl.");
      }
      const fingerprint = webuiProjectFingerprint(provider, projectKey);
      const time = now();
      const memoryMode = input.memoryMode ?? "unknown";
      const isolation = computeIsolationAssurance(memoryMode, input.contextIsolationAssurance);
      return database.sqlite.transaction(() => {
        const existing = (input.id ? getById(input.id) : undefined)
          ?? getForWorkspaceProject({
            workspaceProjectId: input.workspaceProjectId,
            browserProfileId: input.browserProfileId,
            provider,
          });
        if (existing) {
          if (input.expectedProvisioningNonce !== undefined && existing.provisioningNonce !== input.expectedProvisioningNonce) {
            throw new Error(`WebUI project binding ${existing.id} provisioning nonce mismatch.`);
          }
          // P0.25: Never repoint a binding ID to a different remote project key.
          if (existing.webuiProjectKey && existing.webuiProjectKey !== projectKey) {
            const refErr = hasActiveReferences(existing.id);
            if (refErr) {
              throw new Error(`Cannot repoint active WebUI project binding ${existing.id} to a different remote project: ${refErr}`);
            }
            supersedeRow(existing.id, `Superseded by new remote WebUI Project ${projectKey}.`, time);
          } else {
            database.db.update(webuiProjectBindings).set({
              webuiProjectKey: projectKey,
              webuiProjectUrl: projectUrl,
              webuiProjectTitle: input.webuiProjectTitle ?? existing.webuiProjectTitle ?? null,
              projectFingerprint: fingerprint,
              localProjectIncarnationSha256: input.localProjectIncarnationSha256 ?? existing.localProjectIncarnationSha256 ?? null,
              contextPolicyVersion: input.contextPolicyVersion,
              contextPolicySha256: input.contextPolicySha256,
              memoryMode,
              memoryModeVerifiedAt: memoryMode !== "unknown" ? time : null,
              contextIsolationAssurance: isolation,
              sharingStatus: input.sharingStatus ?? existing.sharingStatus,
              verifiedAuthRevision: input.verifiedAuthRevision ?? existing.verifiedAuthRevision ?? null,
              verifiedAccountIdentitySha256: input.verifiedAccountIdentitySha256 ?? existing.verifiedAccountIdentitySha256 ?? null,
              accountIdentityAssurance: input.accountIdentityAssurance ?? (input.verifiedAccountIdentitySha256 ? "verified" : existing.accountIdentityAssurance ?? "unverified"),
              provisioningNonce: null,
              lastError: null,
              status: "active",
              revision: existing.revision + 1,
              verifiedAt: time,
              updatedAt: time,
            }).where(eq(webuiProjectBindings.id, existing.id)).run();
            return getById(existing.id)!;
          }
        }
        const id = `wprojbind_${randomUUID()}`;
        database.db.insert(webuiProjectBindings).values({
          id,
          workspaceProjectId: input.workspaceProjectId,
          browserProfileId: input.browserProfileId,
          provider,
          webuiProjectKey: projectKey,
          webuiProjectUrl: projectUrl,
          webuiProjectTitle: input.webuiProjectTitle ?? null,
          projectFingerprint: fingerprint,
          localProjectIncarnationSha256: input.localProjectIncarnationSha256 ?? null,
          contextPolicyVersion: input.contextPolicyVersion,
          contextPolicySha256: input.contextPolicySha256,
          memoryMode,
          memoryModeVerifiedAt: memoryMode !== "unknown" ? time : null,
          contextIsolationAssurance: isolation,
          sharingStatus: input.sharingStatus ?? "unknown",
          verifiedAuthRevision: input.verifiedAuthRevision ?? null,
          verifiedAccountIdentitySha256: input.verifiedAccountIdentitySha256 ?? null,
          accountIdentityAssurance: input.accountIdentityAssurance ?? (input.verifiedAccountIdentitySha256 ? "verified" : "unverified"),
          status: "active",
          revision: 1,
          verifiedAt: time,
          createdAt: time,
          updatedAt: time,
        }).run();
        return getById(id)!;
      })();
    },

    markUncertain(id, reason, cas) {
      const time = now();
      return database.sqlite.transaction(() => {
        const existing = getById(id);
        if (!existing) return undefined;
        if (cas?.expectedRevision !== undefined && existing.revision !== cas.expectedRevision) return undefined;
        if (cas?.expectedProvisioningNonce !== undefined && existing.provisioningNonce !== cas.expectedProvisioningNonce) return undefined;
        database.db.update(webuiProjectBindings).set({
          status: "uncertain",
          lastError: reason,
          revision: existing.revision + 1,
          updatedAt: time,
        }).where(and(eq(webuiProjectBindings.id, id), eq(webuiProjectBindings.revision, existing.revision))).run();
        return getById(id);
      })();
    },

    markStale(id, reason, status = "stale") {
      const time = now();
      database.db.update(webuiProjectBindings).set({
        status,
        lastError: reason,
        revision: sql`${webuiProjectBindings.revision} + 1`,
        updatedAt: time,
      }).where(eq(webuiProjectBindings.id, id)).run();
      return getById(id);
    },

    markUnavailable(id, reason) {
      const time = now();
      database.db.update(webuiProjectBindings).set({
        status: "unavailable",
        lastError: reason,
        revision: sql`${webuiProjectBindings.revision} + 1`,
        updatedAt: time,
      }).where(eq(webuiProjectBindings.id, id)).run();
      return getById(id);
    },

    markFailed(id, reason, cas) {
      const time = now();
      return database.sqlite.transaction(() => {
        const existing = getById(id);
        if (!existing) return undefined;
        if (cas?.expectedRevision !== undefined && existing.revision !== cas.expectedRevision) return undefined;
        if (cas?.expectedProvisioningNonce !== undefined && existing.provisioningNonce !== cas.expectedProvisioningNonce) return undefined;
        database.db.update(webuiProjectBindings).set({
          status: "failed",
          provisioningNonce: null,
          lastError: reason,
          revision: existing.revision + 1,
          updatedAt: time,
        }).where(and(eq(webuiProjectBindings.id, id), eq(webuiProjectBindings.revision, existing.revision))).run();
        return getById(id);
      })();
    },

    touchVerified(id, input) {
      const time = now();
      return database.sqlite.transaction(() => {
        const existing = getById(id);
        if (!existing) return undefined;
        if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
          throw new Error(`WebUI project binding ${id} revision conflict during refresh.`);
        }
        const nextMemoryMode = input.memoryMode ?? existing.memoryMode;
        const nextIsolation = input.contextIsolationAssurance
          ?? (input.memoryMode ? computeIsolationAssurance(input.memoryMode) : existing.contextIsolationAssurance);
        const nextSharing = input.sharingStatus ?? existing.sharingStatus;
        const nextAuthRev = input.verifiedAuthRevision ?? existing.verifiedAuthRevision;
        const nextAccountSha = input.verifiedAccountIdentitySha256 ?? existing.verifiedAccountIdentitySha256;
        const nextAccountAssurance = input.accountIdentityAssurance
          ?? (input.verifiedAccountIdentitySha256 ? "verified" : existing.accountIdentityAssurance ?? "unverified");

        // P1.7: Only advance material binding revision when eligibility/security
        // properties change (auth revision, account identity, isolation assurance, memory mode,
        // sharing status, or transitioning from non-active -> active).
        // Harmless title / URL normalization / lastVerifiedAt refreshes keep revision stable.
        const materialChange =
          existing.status !== "active"
          || nextAuthRev !== existing.verifiedAuthRevision
          || nextAccountSha !== existing.verifiedAccountIdentitySha256
          || nextAccountAssurance !== existing.accountIdentityAssurance
          || nextIsolation !== existing.contextIsolationAssurance
          || nextMemoryMode !== existing.memoryMode
          || nextSharing !== existing.sharingStatus;

        database.db.update(webuiProjectBindings).set({
          webuiProjectUrl: input.webuiProjectUrl ?? existing.webuiProjectUrl ?? null,
          webuiProjectTitle: input.webuiProjectTitle ?? existing.webuiProjectTitle ?? null,
          verifiedAuthRevision: nextAuthRev ?? null,
          verifiedAccountIdentitySha256: nextAccountSha ?? null,
          accountIdentityAssurance: nextAccountAssurance,
          memoryMode: nextMemoryMode,
          memoryModeVerifiedAt: input.memoryMode && input.memoryMode !== "unknown" ? time : existing.memoryModeVerifiedAt ?? null,
          contextIsolationAssurance: nextIsolation,
          sharingStatus: nextSharing,
          status: "active",
          lastError: null,
          verifiedAt: time,
          revision: materialChange ? existing.revision + 1 : existing.revision,
          updatedAt: time,
        }).where(and(eq(webuiProjectBindings.id, id), eq(webuiProjectBindings.revision, existing.revision))).run();
        return getById(id);
      })();
    },

    updateContextPolicy(id, input) {
      const time = now();
      return database.sqlite.transaction(() => {
        const existing = getById(id);
        if (!existing) return undefined;
        if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
          throw new Error(`WebUI project binding ${id} revision conflict during context policy update.`);
        }
        const changed = existing.contextPolicyVersion !== input.contextPolicyVersion
          || existing.contextPolicySha256 !== input.contextPolicySha256;
        database.db.update(webuiProjectBindings).set({
          contextPolicyVersion: input.contextPolicyVersion,
          contextPolicySha256: input.contextPolicySha256,
          revision: changed ? existing.revision + 1 : existing.revision,
          updatedAt: time,
        }).where(and(eq(webuiProjectBindings.id, id), eq(webuiProjectBindings.revision, existing.revision))).run();
        return getById(id);
      })();
    },

    detach(id) {
      const time = now();
      return database.sqlite.transaction(() => {
        const existing = getById(id);
        if (!existing) return { detached: false, reason: `Unknown WebUI project binding: ${id}` };
        if (existing.status === "detached" || existing.status === "superseded") {
          return { detached: true, binding: existing };
        }
        const refErr = hasActiveReferences(id);
        if (refErr) {
          return { detached: false, reason: refErr, binding: existing };
        }
        database.db.update(webuiProjectBindings).set({
          status: "detached",
          provisioningNonce: null,
          lastError: "Detached by operator.",
          revision: existing.revision + 1,
          updatedAt: time,
        }).where(and(eq(webuiProjectBindings.id, id), eq(webuiProjectBindings.revision, existing.revision))).run();
        return { detached: true, binding: getById(id) };
      })();
    },
  };
}
