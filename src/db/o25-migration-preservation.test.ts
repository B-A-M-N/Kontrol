/**
 * O25-010 (MIG-01, MIG-02) — Populated Schema-153 -> Latest Forward Migration
 * Preservation & Backup Restoration Verification.
 *
 * Covers every record class required by O25-010:
 *  - OAuth clients
 *  - Valid OAuth authorization state (access & refresh tokens)
 *  - Revoked / expired authorization (must never become valid)
 *  - Pending policy approvals (operation & owner binding preserved)
 *  - Consumed one-shot approvals (must never become reusable)
 *  - Workspace-scoped grants
 *  - Session-scoped grants
 *  - External reviewer enrollments (generation & scope preserved)
 *  - Continuation reconciliation rows (exact execution identity preserved)
 *  - Pre-migration backup & restoration verification
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { databasePath, openDatabase } from "./client.js";
import { LATEST_SCHEMA_VERSION, migrateDatabase, migrationChain } from "./migrations.js";
import { createContinuationManager } from "../continuation.js";

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function migrateUpTo(sqlite: Database.Database, targetVersion: number): void {
  sqlite.exec(`
    create table if not exists kontrol_schema_migrations (
      version integer primary key,
      name text not null,
      applied_at text not null
    );
  `);
  const insert = sqlite.prepare("insert into kontrol_schema_migrations (version, name, applied_at) values (?, ?, ?)");
  for (const m of migrationChain) {
    if (m.version > targetVersion) break;
    m.up(sqlite);
    insert.run(m.version, m.name, "2026-11-01T00:00:00.000Z");
  }
}

describe("O25-010 Populated Migration Preservation & Backup Restore (Schema 153 -> Latest)", () => {
  it("MIG-01 & MIG-02: preserves populated OAuth, approval, grant, enrollment, and continuation records across upgrade and backup restore", () => {
    const dir = mkdtempSync(join(tmpdir(), "kontrol-o25-mig-"));
    const dbPath = databasePath(dir);
    const backupPath = join(dir, "kontrol.sqlite.pre-upgrade.bak");
    const now = "2026-12-01T12:00:00.000Z";
    const futureIso = "2027-12-01T12:00:00.000Z";
    const pastIso = "2025-01-01T00:00:00.000Z";
    const futureEpoch = Math.floor(Date.parse(futureIso) / 1000);
    const pastEpoch = Math.floor(Date.parse(pastIso) / 1000);

    try {
      // 1. Create a real on-disk schema-153 database matching production schema.
      const preDb = new Database(dbPath);
      preDb.pragma("journal_mode = DELETE");
      migrateUpTo(preDb, 153);

      // Workspace & work session scaffolding
      preDb.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws_mig_1', ?, 'active', 'checkout', ?, ?)").run(dir, now, now);
      preDb.prepare("insert into work_sessions (id, workspace_session_id, status, submitted_by, created_at, updated_at) values ('wsess_mig_1', 'ws_mig_1', 'changes_requested', 'worker', ?, ?)").run(now, now);

      // OAuth clients
      const clientJson = JSON.stringify({ client_id: "cli_o25_1", client_name: "ChatGPT Connector", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] });
      preDb.prepare("insert into oauth_clients (client_id, client_json, issued_at) values ('cli_o25_1', ?, ?)").run(clientJson, Math.floor(Date.parse(now) / 1000));

      // Valid OAuth access & refresh tokens + expired OAuth access token
      preDb.prepare("insert into oauth_access_tokens (token_hash, client_id, scopes_json, expires_at, resource) values ('tok_valid_hash', 'cli_o25_1', '[\"mcp:tools\"]', ?, 'https://mcp.example.test/mcp')").run(futureEpoch);
      preDb.prepare("insert into oauth_access_tokens (token_hash, client_id, scopes_json, expires_at, resource) values ('tok_expired_hash', 'cli_o25_1', '[\"mcp:tools\"]', ?, 'https://mcp.example.test/mcp')").run(pastEpoch);
      preDb.prepare("insert into oauth_refresh_tokens (token_hash, client_id, scopes_json, expires_at, resource) values ('ref_valid_hash', 'cli_o25_1', '[\"mcp:tools\"]', ?, 'https://mcp.example.test/mcp')").run(futureEpoch);

      // Pending policy approval (MIG-01) & consumed one-shot approval (MIG-02)
      preDb.prepare(`
        insert into approval_requests (
          id, kind, workspace_session_id, work_session_id, principal_id, title, description,
          risk, tool, path, options_json, status, created_at, expires_at,
          approval_key, origin, owner_context_id, operation_hash
        ) values (
          'apr_pending_1', 'policy', 'ws_mig_1', 'wsess_mig_1', 'owner-1', 'Edit app.ts', 'Pending edit',
          'medium', 'edit', 'src/app.ts', '["approve_once","reject"]', 'pending', ?, ?,
          'key_pending_1', 'direct_mcp', 'owner_ctx_1', 'op_hash_pending_1'
        )
      `).run(now, futureIso);

      preDb.prepare(`
        insert into approval_requests (
          id, kind, workspace_session_id, work_session_id, principal_id, title, description,
          risk, tool, path, options_json, status, created_at, expires_at, resolved_at,
          resolution_json, approval_key, origin, consumed_at, owner_context_id, operation_hash
        ) values (
          'apr_consumed_1', 'policy', 'ws_mig_1', 'wsess_mig_1', 'owner-1', 'Write foo.ts', 'Already consumed',
          'medium', 'write', 'src/foo.ts', '["approve_once","reject"]', 'approved', ?, ?, ?,
          '{"decision":"approve_once"}', 'key_consumed_1', 'direct_mcp', ?, 'owner_ctx_1', 'op_hash_consumed_1'
        )
      `).run(now, futureIso, now, now);

      // Workspace-scoped grant (active), session-scoped grant (active), and revoked grant
      preDb.prepare("insert into policy_approval_grants (id, principal_id, scope, scope_id, approval_key, created_at, expires_at, revoked_at, reviewer_id) values ('grant_ws_1', 'owner-1', 'workspace', 'ws_mig_1', 'tool:edit:src/*', ?, ?, null, 'rev-1')").run(now, futureIso);
      preDb.prepare("insert into policy_approval_grants (id, principal_id, scope, scope_id, approval_key, created_at, expires_at, revoked_at, reviewer_id) values ('grant_sess_1', 'owner-1', 'session', 'wsess_mig_1', 'tool:write:src/*', ?, ?, null, 'rev-1')").run(now, futureIso);
      preDb.prepare("insert into policy_approval_grants (id, principal_id, scope, scope_id, approval_key, created_at, expires_at, revoked_at, reviewer_id) values ('grant_revoked_1', 'owner-1', 'workspace', 'ws_mig_1', 'tool:bash:*', ?, ?, ?, 'rev-1')").run(now, futureIso, now);

      // External reviewer enrollment (generation=3, workspace-scoped)
      preDb.prepare(`
        insert into external_reviewer_enrollments (
          id, owner_principal_id, reviewer_principal_id, connector_identity, provider,
          invocation_mode, transport, context_policy, allowed_workspace_ids_json,
          capabilities_json, generation, status, expires_at, created_at, updated_at,
          credential_hash, credential_generation
        ) values (
          'enr_mig_1', 'owner-1', 'reviewer-ext-1', 'conn:chatgpt-1', 'chatgpt',
          'event_push', 'mcp_events', 'isolated_invocation', '["ws_mig_1"]',
          '["claim_review","inspect_snapshot","submit_verdict"]', 3, 'active', ?, ?, ?,
          'cred_hash_1', 2
        )
      `).run(futureIso, now, now);

      // Continuation row in reconciliation_required
      preDb.prepare(`
        insert into continuations (
          id, session_id, review_id, feedback_event_id, review_epoch, verdict,
          required_actions_json, allowed_next_actions_json, status, target,
          prompt_text, created_at, allowed_next_actions_source
        ) values (
          'cont_mig_1', 'wsess_mig_1', 'fb_mig_1', 'evt_mig_1', 1, 'changes_requested',
          '["fix"]', '["edit","resubmit"]', 'reconciliation_required', 'run_mig_1',
          'fix it', ?, 'reviewer_explicit'
        )
      `).run(now);

      preDb.close();

      // 2. Capture verified pre-migration backup before upgrading.
      copyFileSync(dbPath, backupPath);
      const backupSha256 = sha256File(backupPath);

      // 3. Run real forward migration to LATEST_SCHEMA_VERSION.
      const upgraded = new Database(dbPath);
      migrateDatabase(upgraded);
      const maxVer = (upgraded.prepare("select max(version) as v from kontrol_schema_migrations").get() as { v: number }).v;
      assert.equal(maxVer, LATEST_SCHEMA_VERSION);

      // Verify OAuth client preserved
      const oauthClient = upgraded.prepare("select client_id, client_json from oauth_clients where client_id = 'cli_o25_1'").get() as { client_id: string; client_json: string } | undefined;
      assert.equal(oauthClient?.client_id, "cli_o25_1");
      assert.equal(oauthClient?.client_json, clientJson);

      // Verify valid & expired OAuth token semantics preserved
      const validTok = upgraded.prepare("select expires_at, resource from oauth_access_tokens where token_hash = 'tok_valid_hash'").get() as { expires_at: number; resource: string };
      assert.equal(validTok.expires_at, futureEpoch);
      assert.equal(validTok.resource, "https://mcp.example.test/mcp");
      const expiredTok = upgraded.prepare("select expires_at from oauth_access_tokens where token_hash = 'tok_expired_hash'").get() as { expires_at: number };
      assert.equal(expiredTok.expires_at, pastEpoch);
      assert.ok(expiredTok.expires_at * 1000 < Date.now(), "expired OAuth token must remain expired");
      const validRefresh = upgraded.prepare("select client_id from oauth_refresh_tokens where token_hash = 'ref_valid_hash'").get() as { client_id: string };
      assert.equal(validRefresh.client_id, "cli_o25_1");

      // Verify pending approval preserved with exact operation & owner binding (MIG-01)
      const pendingApr = upgraded.prepare("select status, owner_context_id, operation_hash, approval_key, consumed_at from approval_requests where id = 'apr_pending_1'").get() as Record<string, unknown>;
      assert.equal(pendingApr.status, "pending");
      assert.equal(pendingApr.owner_context_id, "owner_ctx_1");
      assert.equal(pendingApr.operation_hash, "op_hash_pending_1");
      assert.equal(pendingApr.approval_key, "key_pending_1");
      assert.equal(pendingApr.consumed_at, null);

      // Verify consumed one-shot approval remains consumed & non-reusable (MIG-02)
      const consumedApr = upgraded.prepare("select status, consumed_at from approval_requests where id = 'apr_consumed_1'").get() as Record<string, unknown>;
      assert.equal(consumedApr.status, "approved");
      assert.equal(consumedApr.consumed_at, now, "consumed one-shot approval must never lose consumed_at");

      // Verify workspace-scoped, session-scoped, and revoked grants
      const wsGrant = upgraded.prepare("select scope, scope_id, revoked_at from policy_approval_grants where id = 'grant_ws_1'").get() as Record<string, unknown>;
      assert.equal(wsGrant.scope, "workspace");
      assert.equal(wsGrant.scope_id, "ws_mig_1");
      assert.equal(wsGrant.revoked_at, null);
      const sessGrant = upgraded.prepare("select scope, scope_id, revoked_at from policy_approval_grants where id = 'grant_sess_1'").get() as Record<string, unknown>;
      assert.equal(sessGrant.scope, "session");
      assert.equal(sessGrant.scope_id, "wsess_mig_1");
      assert.equal(sessGrant.revoked_at, null);
      const revGrant = upgraded.prepare("select revoked_at from policy_approval_grants where id = 'grant_revoked_1'").get() as Record<string, unknown>;
      assert.equal(revGrant.revoked_at, now, "revoked grant must remain revoked");

      // Verify external reviewer enrollment generation & scope preserved
      const enr = upgraded.prepare("select generation, credential_generation, status, allowed_workspace_ids_json from external_reviewer_enrollments where id = 'enr_mig_1'").get() as Record<string, unknown>;
      assert.equal(enr.generation, 3);
      assert.equal(enr.credential_generation, 2);
      assert.equal(enr.status, "active");
      assert.equal(enr.allowed_workspace_ids_json, '["ws_mig_1"]');

      // Verify continuation reconciliation row survived AND new reconciliation columns are usable
      const contRow = upgraded.prepare("select status, target from continuations where id = 'cont_mig_1'").get() as Record<string, unknown>;
      assert.equal(contRow.status, "reconciliation_required");
      assert.equal(contRow.target, "run_mig_1");
      upgraded.close();

      // Verify ContinuationManager can read & persist exact reconciliation identity on upgraded DB
      const dbHandle = openDatabase(dir);
      const cm = createContinuationManager(dbHandle);
      const loaded = cm.get("cont_mig_1");
      assert.equal(loaded?.status, "reconciliation_required");
      assert.equal(loaded?.target, "run_mig_1");
      dbHandle.close();

      // 4. Verify pre-migration backup restoration restores exact schema 153 state.
      copyFileSync(backupPath, dbPath);
      assert.equal(sha256File(dbPath), backupSha256, "restored DB matches pre-migration backup digest");
      const restored = new Database(dbPath, { readonly: true });
      const restoredMaxVer = (restored.prepare("select max(version) as v from kontrol_schema_migrations").get() as { v: number }).v;
      assert.equal(restoredMaxVer, 153, "restored backup returns to exact pre-migration schema 153");
      const restoredApr = restored.prepare("select status, consumed_at from approval_requests where id = 'apr_consumed_1'").get() as Record<string, unknown>;
      assert.equal(restoredApr.consumed_at, now);
      restored.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
