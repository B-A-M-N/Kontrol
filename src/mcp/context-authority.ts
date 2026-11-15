import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import type { ReviewerAuthorityReason } from "./reviewer-authority.js";

export type ReviewerContextScopeKind = "scoped" | "global_recovery" | "review_thread";

export interface ReviewerContextRecord {
  id: string;
  principalId: string;
  scopeKind: ReviewerContextScopeKind;
  scopeRef?: string;
  routeEpoch?: number;
  generation: number;
  ownerContextId: string;
  conversationLabel?: string;
  expiresAt: string;
  revokedAt?: string;
  createdAt: string;
}

export interface IssueReviewerContextInput {
  principalId: string;
  scopeKind: ReviewerContextScopeKind;
  scopeRef?: string;
  routeEpoch?: number;
  generation?: number;
  conversationLabel?: string;
  ttlMs?: number;
}

export type VerifyReviewerContextResult =
  | { ok: true; record: ReviewerContextRecord }
  | { ok: false; reason: ReviewerAuthorityReason };

export type LegacyOwnershipScopeKind =
  | "work_session"
  | "approval_request"
  | "policy_approval_grant"
  | "review_route";

function hashContextToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function toRecord(row: {
  id: string;
  principal_id: string;
  scope_kind: string;
  scope_ref: string | null;
  route_epoch: number | null;
  generation: number;
  owner_context_id: string;
  conversation_label: string | null;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
}): ReviewerContextRecord {
  return {
    id: row.id,
    principalId: row.principal_id,
    scopeKind: row.scope_kind as ReviewerContextScopeKind,
    ...(row.scope_ref ? { scopeRef: row.scope_ref } : {}),
    ...(row.route_epoch !== null && row.route_epoch !== undefined ? { routeEpoch: row.route_epoch } : {}),
    generation: row.generation,
    ownerContextId: row.owner_context_id,
    ...(row.conversation_label ? { conversationLabel: row.conversation_label } : {}),
    expiresAt: row.expires_at,
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    createdAt: row.created_at,
  };
}

export class ReviewerContextStore {
  constructor(private readonly db: DatabaseHandle) {}

  issueContext(input: IssueReviewerContextInput): { record: ReviewerContextRecord; token: string } {
    const principalId = input.principalId.trim();
    if (!principalId) {
      throw new Error("Reviewer context requires a verified principalId.");
    }
    const id = `rc_${randomUUID()}`;
    const secret = randomBytes(24).toString("base64url");
    const token = `krc_${id}.${secret}`;
    const tokenHash = hashContextToken(token);
    const generation = input.generation ?? 1;
    const ownerContextId = `v2:principal:${principalId}|ctx:${id}`;
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const ttlMs = input.ttlMs ?? 24 * 60 * 60 * 1000;
    const expiresAt = new Date(nowMs + Math.max(1_000, ttlMs)).toISOString();

    this.db.sqlite.prepare(`
      insert into reviewer_contexts (
        id, principal_id, scope_kind, scope_ref, route_epoch, generation,
        token_hash, owner_context_id, conversation_label, expires_at, revoked_at, created_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?)
    `).run(
      id,
      principalId,
      input.scopeKind,
      input.scopeRef ?? null,
      input.routeEpoch ?? null,
      generation,
      tokenHash,
      ownerContextId,
      input.conversationLabel ?? null,
      expiresAt,
      createdAt,
    );

    return {
      token,
      record: {
        id,
        principalId,
        scopeKind: input.scopeKind,
        ...(input.scopeRef ? { scopeRef: input.scopeRef } : {}),
        ...(input.routeEpoch !== undefined ? { routeEpoch: input.routeEpoch } : {}),
        generation,
        ownerContextId,
        ...(input.conversationLabel ? { conversationLabel: input.conversationLabel } : {}),
        expiresAt,
        createdAt,
      },
    };
  }

  verifyToken(
    token: string,
    expected?: {
      principalId?: string;
      scopeRef?: string;
      routeEpoch?: number;
      nowMs?: number;
    },
  ): VerifyReviewerContextResult {
    const trimmed = token.trim();
    if (!trimmed) return { ok: false, reason: "review_context_invalid" };
    const tokenHash = hashContextToken(trimmed);
    const row = this.db.sqlite.prepare(`
      select id, principal_id, scope_kind, scope_ref, route_epoch, generation,
             owner_context_id, conversation_label, expires_at, revoked_at, created_at
      from reviewer_contexts
      where token_hash = ?
    `).get(tokenHash) as {
      id: string;
      principal_id: string;
      scope_kind: string;
      scope_ref: string | null;
      route_epoch: number | null;
      generation: number;
      owner_context_id: string;
      conversation_label: string | null;
      expires_at: string;
      revoked_at: string | null;
      created_at: string;
    } | undefined;

    if (!row) return { ok: false, reason: "review_context_invalid" };
    if (row.revoked_at) return { ok: false, reason: "review_context_revoked" };
    const nowMs = expected?.nowMs ?? Date.now();
    if (Date.parse(row.expires_at) <= nowMs) {
      return { ok: false, reason: "review_context_expired" };
    }
    if (expected?.principalId !== undefined && row.principal_id !== expected.principalId) {
      return { ok: false, reason: "review_scope_forbidden" };
    }
    if (row.scope_ref && expected?.scopeRef !== undefined && row.scope_ref !== expected.scopeRef) {
      return { ok: false, reason: "review_scope_forbidden" };
    }
    if (row.route_epoch !== null && expected?.routeEpoch !== undefined && row.route_epoch !== expected.routeEpoch) {
      return { ok: false, reason: "review_scope_forbidden" };
    }
    return { ok: true, record: toRecord(row) };
  }

  getContext(id: string): ReviewerContextRecord | undefined {
    const row = this.db.sqlite.prepare(`
      select id, principal_id, scope_kind, scope_ref, route_epoch, generation,
             owner_context_id, conversation_label, expires_at, revoked_at, created_at
      from reviewer_contexts
      where id = ?
    `).get(id) as Parameters<typeof toRecord>[0] | undefined;
    return row ? toRecord(row) : undefined;
  }

  revokeContext(id: string, principalId?: string): boolean {
    const now = new Date().toISOString();
    const res = principalId
      ? this.db.sqlite.prepare(`
          update reviewer_contexts
          set revoked_at = coalesce(revoked_at, ?)
          where id = ? and principal_id = ? and revoked_at is null
        `).run(now, id, principalId)
      : this.db.sqlite.prepare(`
          update reviewer_contexts
          set revoked_at = coalesce(revoked_at, ?)
          where id = ? and revoked_at is null
        `).run(now, id);
    return res.changes > 0;
  }

  migrateLegacyOwnership(input: {
    legacyOwnerContextId: string;
    targetOwnerContextId: string;
    migratedByPrincipalId: string;
    scopeKind: LegacyOwnershipScopeKind;
    scopeId: string;
  }): { status: "migrated" | "already_migrated"; migrationId: string } {
    const legacy = input.legacyOwnerContextId.trim();
    const target = input.targetOwnerContextId.trim();
    const principal = input.migratedByPrincipalId.trim();
    if (!legacy || legacy.startsWith("v2:")) {
      throw new Error("Legacy ownership migration requires a non-v2 legacy ownerContextId.");
    }
    if (!target.startsWith(`v2:principal:${principal}|`)) {
      throw new Error("Target ownerContextId must be a v2 identity owned by the migrating principal.");
    }
    if (!principal) {
      throw new Error("Migration requires an authenticated principal.");
    }

    const tx = this.db.sqlite.transaction(() => {
      const existing = this.db.sqlite.prepare(`
        select id, legacy_owner_context_id, target_owner_context_id
        from ownership_migrations
        where scope_kind = ? and scope_id = ?
      `).get(input.scopeKind, input.scopeId) as {
        id: string;
        legacy_owner_context_id: string;
        target_owner_context_id: string;
      } | undefined;

      if (existing) {
        if (existing.legacy_owner_context_id === legacy && existing.target_owner_context_id === target) {
          return { status: "already_migrated" as const, migrationId: existing.id };
        }
        throw new Error(`Ambiguous ownership migration for ${input.scopeKind}:${input.scopeId}.`);
      }

      if (input.scopeKind === "work_session") {
        const row = this.db.sqlite.prepare("select owner_context_id from work_sessions where id = ?").get(input.scopeId) as { owner_context_id: string | null } | undefined;
        if (!row) throw new Error(`Unknown work_session: ${input.scopeId}.`);
        if (row.owner_context_id !== legacy) {
          throw new Error(`Ambiguous ownership state for work_session:${input.scopeId}.`);
        }
        this.db.sqlite.prepare("update work_sessions set owner_context_id = ? where id = ? and owner_context_id = ?")
          .run(target, input.scopeId, legacy);
      } else if (input.scopeKind === "approval_request") {
        const row = this.db.sqlite.prepare("select owner_context_id from approval_requests where approval_id = ?").get(input.scopeId) as { owner_context_id: string | null } | undefined;
        if (!row) throw new Error(`Unknown approval_request: ${input.scopeId}.`);
        if (row.owner_context_id !== legacy) {
          throw new Error(`Ambiguous ownership state for approval_request:${input.scopeId}.`);
        }
        this.db.sqlite.prepare("update approval_requests set owner_context_id = ? where approval_id = ? and owner_context_id = ?")
          .run(target, input.scopeId, legacy);
      } else if (input.scopeKind === "policy_approval_grant") {
        const row = this.db.sqlite.prepare("select principal_id from policy_approval_grants where id = ?").get(input.scopeId) as { principal_id: string } | undefined;
        if (!row) throw new Error(`Unknown policy_approval_grant: ${input.scopeId}.`);
        if (row.principal_id !== legacy) {
          throw new Error(`Ambiguous ownership state for policy_approval_grant:${input.scopeId}.`);
        }
        this.db.sqlite.prepare("update policy_approval_grants set principal_id = ? where id = ? and principal_id = ?")
          .run(target, input.scopeId, legacy);
      } else if (input.scopeKind === "review_route") {
        const row = this.db.sqlite.prepare("select owner_context_id from review_routes where id = ?").get(input.scopeId) as { owner_context_id: string } | undefined;
        if (!row) throw new Error(`Unknown review_route: ${input.scopeId}.`);
        if (row.owner_context_id !== legacy) {
          throw new Error(`Ambiguous ownership state for review_route:${input.scopeId}.`);
        }
        this.db.sqlite.prepare("update review_routes set owner_context_id = ? where id = ? and owner_context_id = ?")
          .run(target, input.scopeId, legacy);
      }

      const migrationId = `mig_${randomUUID()}`;
      this.db.sqlite.prepare(`
        insert into ownership_migrations (
          id, legacy_owner_context_id, target_owner_context_id,
          migrated_by_principal_id, scope_kind, scope_id, created_at
        ) values (?, ?, ?, ?, ?, ?, ?)
      `).run(migrationId, legacy, target, principal, input.scopeKind, input.scopeId, new Date().toISOString());
      return { status: "migrated" as const, migrationId };
    });

    return tx();
  }
}
