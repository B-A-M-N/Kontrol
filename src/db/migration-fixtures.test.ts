// P1 #13: released-schema migration fixtures.
//
// Synthetic "previous release" databases are produced by running the real
// migration chain up to a target version, populating durable objects
// (workspaces, agents, submissions), then completing the remaining chain and
// asserting the data survives. Also covers: dirty WAL recovery, interrupted
// migration resumption, corrupt database fail-closed, future version
// rejection, and backup restoration.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { inspectDatabaseSchemaContract, migrateDatabase, LATEST_SCHEMA_VERSION, migrationChain as migrations } from "./migrations.js";

function newSqlite(): Database.Database {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  return sqlite;
}

function appliedVersions(sqlite: Database.Database): number[] {
  return (
    sqlite.prepare("select version from kontrol_schema_migrations order by version").all() as Array<{
      version: number;
    }>
  ).map((row) => row.version);
}

/** Migrate only up to `targetVersion`, exactly like a release from that era. */
function migrateUpTo(sqlite: Database.Database, targetVersion: number): void {
  // Create the ledger table first (migrateDatabase normally does this).
  sqlite.exec(`
    create table if not exists kontrol_schema_migrations (
      version integer primary key,
      name text not null,
      applied_at text not null
    );
  `);
  const record = sqlite.prepare(
    "insert into kontrol_schema_migrations (version, name, applied_at) values (?, ?, ?)",
  );
  for (const migration of migrations) {
    if (migration.version > targetVersion) break;
    migration.up(sqlite);
    record.run(migration.version, migration.name, new Date().toISOString());
  }
}

// ── Fixture A: several-versions-old release → current, with durable data ────
{
  const sqlite = newSqlite();
  try {
    const cutoff = Math.min(36, LATEST_SCHEMA_VERSION - 3);
    migrateUpTo(sqlite, cutoff);
    assert.deepEqual(appliedVersions(sqlite).slice(-1), [cutoff]);

    // Populate durable objects using only tables that exist at that vintage.
    sqlite.prepare(
      "insert into workspace_sessions (id, root, status, created_at, last_used_at) values (?, ?, 'active', ?, ?)",
    ).run("ws_fixture", "/tmp/ws", "2025-01-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z");
    sqlite.prepare(
      "insert into agent_registry (id, name, url, last_heartbeat, created_at, role) values (?, ?, ?, ?, ?, 'agent')",
    ).run("agent_fixture", "fixture-agent", "http://fixture", "2025-01-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z");

    // Complete the chain to current via the real entrypoint.
    migrateDatabase(sqlite);
    assert.ok(appliedVersions(sqlite).includes(LATEST_SCHEMA_VERSION));

    // Durable objects survived.
    const ws = sqlite.prepare("select id, status from workspace_sessions where id = ?").get("ws_fixture") as { id: string; status: string } | undefined;
    assert.equal(ws?.id, "ws_fixture", "workspace row survived migration");
    assert.equal(ws?.status, "active");
    assert.equal(
      (sqlite.prepare("select count(*) as n from agent_registry where id = 'agent_fixture'").get() as { n: number }).n,
      1,
      "agent registry row survived migration",
    );

    // New columns are usable post-migration.
    assert.ok(
      (sqlite.prepare("pragma table_info(work_session_submissions)").all() as Array<{ name: string }>).some((c) => c.name === "files_json"),
      "submission file metadata column present after upgrade",
    );
    assert.ok(
      (sqlite.prepare("pragma table_info(agent_registry)").all() as Array<{ name: string }>).some((c) => c.name === "agent_credential_hash"),
      "agent credential column present after upgrade",
    );
  } finally {
    sqlite.close();
  }
}
console.log("migration-fixtures: previous-release upgrade with data survival passed");

// ── Fixture B: interrupted migration resumes cleanly ─────────────────────────
{
  const sqlite = newSqlite();
  try {
    // Simulate a crash mid-chain: apply up to N-3, then run migrateDatabase —
    // its immediate transaction must complete the remaining versions atomically.
    const partial = LATEST_SCHEMA_VERSION - 3;
    migrateUpTo(sqlite, partial);

    // Corrupt the ledger by removing one middle entry to simulate an
    // interrupted apply; re-running must heal idempotently.
    sqlite.prepare("delete from kontrol_schema_migrations where version = ?").run(partial - 1);

    migrateDatabase(sqlite);
    const versions = appliedVersions(sqlite);
    assert.ok(versions.includes(LATEST_SCHEMA_VERSION), "chain completed after interruption");
    assert.ok(versions.includes(partial - 1), "missing intermediate version re-applied");

    const expected = versions.every((v, idx) => idx === 0 || v > versions[idx - 1]);
    assert.ok(expected, "ledger is consistent after healing");
  } finally {
    sqlite.close();
  }
}
console.log("migration-fixtures: interrupted-migration resume passed");

// ── Fixture B2: legacy direct approval rows get a bounded reconnect window ─
{
  const sqlite = newSqlite();
  try {
    migrateUpTo(sqlite, 49);
    sqlite.prepare(`
      insert into approval_requests
        (id, kind, workspace_session_id, title, options_json, status, created_at)
      values (?, 'tool', ?, 'legacy shell', '[]', 'pending', ?)
    `).run("legacy-direct", "legacy-workspace", "2020-01-01T00:00:00.000Z");
    migrateDatabase(sqlite);
    const row = sqlite.prepare("select origin, orphaned_at, reattach_deadline from approval_requests where id = ?").get("legacy-direct") as {
      origin: string;
      orphaned_at: string;
      reattach_deadline: string;
    };
    assert.equal(row.origin, "direct_mcp");
    assert.equal(row.orphaned_at, "2020-01-01T00:00:00.000Z");
    assert.equal(row.reattach_deadline, "2020-01-01T00:05:00.000Z");
  } finally {
    sqlite.close();
  }
}
console.log("migration-fixtures: legacy approval reconciliation passed");

// ── Fixture C: dirty WAL sidecars do not block startup ───────────────────────
{
  const stateDir = mkdtempSync(join(tmpdir(), "kontrol-mig-wal-"));
  const dbPath = join(stateDir, "kontrol.sqlite");
  try {
    const raw = new Database(dbPath);
    raw.pragma("journal_mode = WAL");
    migrateDatabase(raw);
    raw.close();

    if (!existsSync(`${dbPath}-wal`)) writeFileSync(`${dbPath}-wal`, "");
    if (!existsSync(`${dbPath}-shm`)) writeFileSync(`${dbPath}-shm`, "");

    const reopened = new Database(dbPath);
    reopened.pragma("journal_mode = WAL");
    migrateDatabase(reopened); // must not throw
    reopened.close();
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}
console.log("migration-fixtures: dirty WAL recovery passed");

// ── Fixture D: corrupt database fails closed on integrity check ──────────────
{
  const stateDir = mkdtempSync(join(tmpdir(), "kontrol-mig-corrupt-"));
  try {
    writeFileSync(join(stateDir, "kontrol.sqlite"), Buffer.from("this is definitely not a sqlite database".repeat(10)));
    const raw = new Database(join(stateDir, "kontrol.sqlite"));
    assert.throws(
      () => migrateDatabase(raw),
      /malformed|not a database|integrity/i,
      "corrupt db must fail closed",
    );
    raw.close();
  } catch (error) {
    // better-sqlite3 may reject at open time — also acceptable fail-closed.
    assert.match(String(error), /file is not a database|malformed|SQLITE_NOTADB/i);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}
console.log("migration-fixtures: corrupt database fail-closed passed");

// ── Fixture: legacy v1 mission contract fingerprint survives migration ──────
{
  const sqlite = newSqlite();
  try {
    // Produce a "previous release" schema with no fingerprint-versioning
    // column; v63 was the last pre-fingerprinting state.
    migrateUpTo(sqlite, 63);
    // Seed a legacy mission exactly as the pre-versioning ledger would have.
    sqlite.pragma("foreign_keys = OFF");
    sqlite.prepare(`
      insert into mission_contracts
        (id, work_session_id, workspace_session_id, revision, objective, desired_outcome,
         constraints_json, non_goals_json, user_locked_fields_json, correction_rounds,
         max_correction_rounds, final_verification_json, review_coverage_json, created_at, updated_at)
      values ('legacy-mission', 'legacy-session', 'legacy-ws', 1, 'legacy objective', 'legacy objective',
              '[]', '[]', '[]', 0, 5, '[]', '[]', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')
    `).run();
    sqlite.prepare(`
      insert into mission_acceptance_criteria
        (id, mission_id, description, priority, verification_type, verification_command,
         affected_areas_json, depends_on_json, status, created_at, updated_at)
      values ('legacy-crit', 'legacy-mission', 'works', 'required', 'test', 'npm --version',
              '[]', '[]', 'unverified', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')
    `).run();
    sqlite.pragma("foreign_keys = ON");
    // Simulate a v1 fingerprint stored by the pre-versioning ledger.
    const { createHash } = await import("node:crypto");
    const canonicalPayload = JSON.stringify({
      workSessionId: "legacy-session",
      workspaceSessionId: "legacy-ws",
      objective: "legacy objective",
      desiredOutcome: "legacy objective",
      constraints: [],
      nonGoals: [],
      userLockedFields: ["objective", "desiredOutcome", "constraints", "nonGoals"],
      supervisorInstructions: null,
      baselineKind: null,
      baselineRef: null,
      maxCorrectionRounds: 5,
      finalVerification: [],
      reviewCoverage: [],
      acceptanceCriteria: [{
        id: "legacy-crit",
        description: "works",
        priority: "required",
        verificationType: "test",
        verificationCommand: "npm --version",
        runtimeProbe: null,
        affectedAreas: [],
        dependsOnCriterionIds: [],
        verificationGroup: null,
        verificationScope: "full",
        finalOnly: false,
        mutatesWorkspace: false,
        commandVersion: null,
      }],
    });
    // canonicalize() sorts keys and drops undefined. We replicate that exactly:
    const canonicalize = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(canonicalize);
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value as Record<string, unknown>)
          .filter(([, child]) => child !== undefined)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => [key, canonicalize(child)]));
      }
      return value;
    };
    const v1Fingerprint = createHash("sha256").update(JSON.stringify(canonicalize(JSON.parse(canonicalPayload)))).digest("hex");
    sqlite.prepare("update mission_contracts set contract_fingerprint = ? where id = ?").run(v1Fingerprint, "legacy-mission");
    // Complete the full migration chain.
    migrateDatabase(sqlite);
    const stored = sqlite.prepare("select contract_fingerprint from mission_contracts where id = ?").get("legacy-mission") as { contract_fingerprint: string | null };
    assert.ok(stored.contract_fingerprint, "legacy mission has a stored fingerprint after migration");
    // Import the authority helper and confirm the v1 fingerprint still matches.
    const { fingerprintMissionContractV1, fingerprintMissionContract } = await import("../mission/contract-authority.js");
    const reconstructed = fingerprintMissionContractV1({
      workSessionId: "legacy-session",
      workspaceSessionId: "legacy-ws",
      objective: "legacy objective",
    }, [{ id: "legacy-crit", description: "works", verificationType: "test", verificationCommand: "npm --version" } as any]);
    assert.equal(reconstructed, v1Fingerprint, "v1 fingerprint reconstruction matches the stored legacy hash");
    // The v2 fingerprint differs (adds version wrapper + outcomeEvidence), so
    // without the compatibility check the ledger would throw on retry.
    const v2Fingerprint = fingerprintMissionContract({
      workSessionId: "legacy-session",
      workspaceSessionId: "legacy-ws",
      objective: "legacy objective",
    }, [{ id: "legacy-crit", description: "works", verificationType: "test", verificationCommand: "npm --version" } as any]);
    assert.notEqual(v2Fingerprint, v1Fingerprint, "v2 fingerprint is distinct from v1");
  } finally {
    sqlite.close();
  }
}
console.log("migration-fixtures: legacy mission fingerprint survives migration passed");

// ── Fixture: historical v64/v69 edits repaired by a forward-only migration ──
{
  const sqlite = newSqlite();
  try {
    migrateUpTo(sqlite, 88);
    const now = "2025-10-20T12:00:00.000Z";
    sqlite.prepare("insert into workspace_sessions (id, root, status, created_at, last_used_at) values (?, ?, 'active', ?, ?)")
      .run("schema-drift-ws", "/tmp/schema-drift", now, now);
    sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, created_at, updated_at) values (?, ?, ?, ?, ?)")
      .run("schema-drift-session", "schema-drift-ws", "fixture", now, now);
    sqlite.prepare(`
      insert into mission_contracts (id, work_session_id, workspace_session_id, objective, desired_outcome, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?)
    `).run("schema-drift-mission", "schema-drift-session", "schema-drift-ws", "preserve mission", "preserve data", now, now);
    sqlite.prepare(`
      insert into review_routes (id, work_session_id, owner_principal_id, owner_context_id, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?)
    `).run("schema-drift-route", "schema-drift-session", "fixture-principal", "fixture-owner", now, now);

    sqlite.exec(`
      alter table mission_contracts drop column outcome_evidence;
      alter table review_routes drop column warning_acknowledged_at;
    `);
    assert.ok(appliedVersions(sqlite).includes(88), "fixture records all historical migrations through v88");
    assert.equal((sqlite.prepare("pragma table_info(mission_contracts)").all() as Array<{ name: string }>).some((c) => c.name === "outcome_evidence"), false);
    assert.equal((sqlite.prepare("pragma table_info(review_routes)").all() as Array<{ name: string }>).some((c) => c.name === "warning_acknowledged_at"), false);

    migrateDatabase(sqlite, { deployedBuildId: "schema-drift-repair-fixture" });
    assert.ok(appliedVersions(sqlite).includes(89), "forward-only v89 repair is recorded");
    assert.ok((sqlite.prepare("pragma table_info(mission_contracts)").all() as Array<{ name: string }>).some((c) => c.name === "outcome_evidence"));
    assert.ok((sqlite.prepare("pragma table_info(review_routes)").all() as Array<{ name: string }>).some((c) => c.name === "warning_acknowledged_at"));
    assert.deepEqual(
      sqlite.prepare("select id, objective, desired_outcome from mission_contracts where id = ?").get("schema-drift-mission"),
      { id: "schema-drift-mission", objective: "preserve mission", desired_outcome: "preserve data" },
      "mission data remains unchanged by nullable-column repair",
    );
    assert.deepEqual(
      sqlite.prepare("select id, owner_context_id, status from review_routes where id = ?").get("schema-drift-route"),
      { id: "schema-drift-route", owner_context_id: "fixture-owner", status: "disabled" },
      "review-route data remains unchanged by nullable-column repair",
    );
    migrateDatabase(sqlite, { deployedBuildId: "schema-drift-repair-fixture" });
    assert.equal(appliedVersions(sqlite).filter((version) => version === 89).length, 1, "rerun is idempotent");
  } finally {
    sqlite.close();
  }
}
console.log("migration-fixtures: v88 historical schema drift repaired without data loss");

// ── Fixture: startup rejects drift that appears after a migration is recorded ─
{
  const sqlite = newSqlite();
  try {
    migrateDatabase(sqlite);
    sqlite.exec("alter table mission_contracts drop column outcome_evidence");
    assert.throws(
      () => migrateDatabase(sqlite, { deployedBuildId: "deliberately-broken-fixture" }),
      /Database schema contract failed:.*deliberately-broken-fixture.*outcome_evidence/,
      "a fully recorded migration ledger cannot conceal missing deployed columns",
    );
  } finally {
    sqlite.close();
  }
}
console.log("migration-fixtures: schema contract fails closed on post-migration drift");

// ── Fixture D (Item A): schema-164 -> v165 preserves duplicate review_id continuations,
//    rehearses backup/restore, rollback on injected failure, and idempotent re-run ──
{
  const stateDir = mkdtempSync(join(tmpdir(), "kontrol-mig-v165-"));
  const dbPath = join(stateDir, "kontrol.sqlite");
  const backupPath = join(stateDir, "kontrol-v164.backup.sqlite");
  try {
    const sqlite = new Database(dbPath);
    sqlite.pragma("foreign_keys = ON");
    migrateUpTo(sqlite, 164);
    const now = "2026-12-30T10:00:00.000Z";
    sqlite.prepare("insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values ('ws_dup', ?, 'active', 'checkout', 'false', ?, ?)")
      .run(stateDir, now, now);
    for (const sid of ["sess_dup_1", "sess_dup_2", "sess_dup_3", "sess_clean"]) {
      sqlite.prepare("insert into work_sessions (id, workspace_session_id, status, completion_policy, workflow_mode, submitted_by, created_at, updated_at) values (?, 'ws_dup', 'changes_requested', 'reviewer_approval_required', 'kontrol_enforced', 'cli', ?, ?)")
        .run(sid, now, now);
    }
    // Group 1: earlier completed (2020) + newer pending (2026) on same review_id
    sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('c_g1_old', 'sess_dup_1', 'fb_g1', 'ev_g1_a', 1, 'changes_requested', 'old', 'completed', '2020-01-01T00:00:00.000Z')").run();
    sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('c_g1_new', 'sess_dup_1', 'fb_g1', 'ev_g1_b', 1, 'changes_requested', 'new pending', 'pending', '2026-12-30T09:00:00.000Z')").run();
    // Group 2: claimed + dispatched with outbox reference
    sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('c_g2_claimed', 'sess_dup_2', 'fb_g2', 'ev_g2_a', 1, 'changes_requested', 'claimed', 'claimed', ?)").run(now);
    sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('c_g2_disp', 'sess_dup_2', 'fb_g2', 'ev_g2_b', 1, 'changes_requested', 'dispatched', 'dispatched', ?)").run(now);
    sqlite.prepare("insert into dispatch_outbox (id, event_type, aggregate_id, aggregate_revision, payload_json, status, attempt_count, available_at, created_at) values ('out_g2', 'continuation.ready', 'c_g2_claimed', 1, '{}', 'pending', 0, ?, ?)").run(now, now);
    // Group 3: identical timestamps
    sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('c_g3_a', 'sess_dup_3', 'fb_g3', 'ev_g3_a', 1, 'changes_requested', 'same ts a', 'pending', ?)").run(now);
    sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('c_g3_b', 'sess_dup_3', 'fb_g3', 'ev_g3_b', 1, 'changes_requested', 'same ts b', 'pending', ?)").run(now);
    // Clean single row
    sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('c_clean', 'sess_clean', 'fb_clean', 'ev_clean', 1, 'changes_requested', 'clean', 'pending', ?)").run(now);
    sqlite.close();

    // Isolated backup before upgrade rehearsal!
    copyFileSync(dbPath, backupPath);

    // 1. Injected failure test: verify migration rolls back atomically leaving v164 readable!
    const failPath2 = join(stateDir, "kontrol-fail2.sqlite");
    copyFileSync(backupPath, failPath2);
    const failDb2 = new Database(failPath2);
    failDb2.exec(`
      create trigger fail_v165_ledger
      before insert on kontrol_schema_migrations
      when NEW.version = 165
      begin select raise(abort, 'injected_v165_ledger_failure'); end;
    `);
    assert.throws(() => migrateDatabase(failDb2), /injected_v165_ledger_failure/, "injected v165 failure aborts migration");
    // Prior v164 schema and all 7 continuation rows remain intact & readable!
    const vAfterFail = appliedVersions(failDb2);
    assert.equal(vAfterFail.includes(165), false, "failed v165 is not recorded");
    assert.equal((failDb2.prepare("select count(*) as c from continuations").get() as { c: number }).c, 7, "all 7 v164 continuations intact after rollback");
    failDb2.close();

    // 2. Forward upgrade on primary DB preserves EVERY continuation ID without deletion!
    const upgradeDb = new Database(dbPath);
    upgradeDb.pragma("foreign_keys = ON");
    migrateDatabase(upgradeDb);

    const preservedIds = (upgradeDb.prepare("select id from continuations order by id").all() as Array<{ id: string }>).map((r) => r.id);
    assert.deepEqual(
      preservedIds,
      ["c_clean", "c_g1_new", "c_g1_old", "c_g2_claimed", "c_g2_disp", "c_g3_a", "c_g3_b"],
      "v165 migration preserves exact set of all 7 continuation IDs (ZERO deletes)",
    );
    const conflictRows = upgradeDb.prepare("select continuation_id as cid, review_id as rid, has_outbox_ref as hasOutboxRef, disposition from continuation_migration_conflicts order by continuation_id").all() as Array<{
      cid: string; rid: string; hasOutboxRef: number; disposition: string;
    }>;
    assert.equal(conflictRows.length, 6, "all 6 duplicate rows across 3 groups preserved in continuation_migration_conflicts");
    assert.ok(conflictRows.every((r) => r.disposition === "pending_owner_reconciliation"));
    assert.equal(conflictRows.find((r) => r.cid === "c_g2_claimed")?.hasOutboxRef, 1, "outbox reference recorded");

    const cleanRow = upgradeDb.prepare("select migration_conflict_group as grp from continuations where id = 'c_clean'").get() as { grp: string | null };
    assert.equal(cleanRow.grp, null, "clean continuation has NULL conflict group and is covered by partial unique index");
    // Partial unique index prevents duplicate clean review_id inserts!
    assert.throws(() => {
      upgradeDb.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('c_clean_dup', 'sess_clean', 'fb_clean', 'ev_clean_2', 1, 'changes_requested', 'dup', 'pending', ?)").run(now);
    }, /UNIQUE/i, "partial unique index enforces uniqueness on clean rows");

    // 3. Restart idempotence: re-running migrateDatabase is a no-op with same exact set!
    migrateDatabase(upgradeDb);
    const afterRerun = (upgradeDb.prepare("select id from continuations order by id").all() as Array<{ id: string }>).map((r) => r.id);
    assert.deepEqual(afterRerun, preservedIds, "restart migration is strictly idempotent");
    upgradeDb.close();

    // 4. Backup restoration rehearsal: backup copy remains clean v164 and restores cleanly!
    const restoredPath = join(stateDir, "kontrol-restored.sqlite");
    copyFileSync(backupPath, restoredPath);
    const restoredDb = new Database(restoredPath);
    assert.equal(Math.max(...appliedVersions(restoredDb)), 164, "backup preserves schema v164");
    assert.equal((restoredDb.prepare("select count(*) as c from continuations").get() as { c: number }).c, 7);
    restoredDb.close();
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}
console.log("migration-fixtures: v164 -> v165 non-destructive duplicate preservation, rollback, and backup rehearsal passed");

// ── Fixture E (Corrective Review 95884e88 Item 2): disposable database initialized
//    by earlier candidate 61619a89c027630c (schema 165 without corrective tables)
//    is explicitly rejected by schema contract BEFORE forward v166 migration,
//    and upgrades cleanly via v166 without touching production 164. ──
{
  const sqlite = newSqlite();
  try {
    migrateUpTo(sqlite, 164);
    const now = "2026-12-30T12:00:00.000Z";
    // Simulate early candidate 61619a89c027630c schema-165 state: base v165 tables
    // WITHOUT continuation_migration_conflicts, origin_transfer_invitations,
    // origin_credential_exchanges, work_session_admission_reservations,
    // origin_transfer_intents, or required_route_transport, plus a non-partial
    // continuations_review_id_unique index.
    sqlite.exec(`
      alter table work_sessions add column author_origin_id text;
      alter table work_sessions add column active_origin_id text;
      alter table work_sessions add column active_origin_generation integer;
      alter table work_sessions add column required_review_target text;
      alter table work_sessions add column required_route_preset_id text;
      alter table work_sessions add column required_route_preset_revision integer;
      alter table work_sessions add column required_route_id text;
      alter table continuations add column target_kind text;
      alter table continuations add column target_origin_id text;
      alter table continuations add column target_origin_generation integer;
      alter table continuations add column source_submission_id text;
      alter table continuations add column transfer_id text;
      alter table continuations add column claim_generation integer not null default 0;
      alter table continuations add column claim_expires_at text;
      create table workspace_review_presets (
        id text primary key, workspace_project_id text not null, workspace_session_id text,
        preset_name text not null, review_target text not null default 'webui',
        delivery_transport text not null default 'native_cdp', webui_provider text,
        webui_project_binding_id text, webui_project_binding_revision integer,
        browser_profile_id text, conversation_mode text, settlement_mode text,
        max_review_rounds integer not null default 3, owner_principal_id text not null,
        owner_context_id text, status text not null default 'active',
        revision integer not null default 1, created_at text not null, updated_at text not null
      );
      create table mcp_client_origins (
        id text primary key, workspace_session_id text not null, work_session_id text not null,
        authenticated_principal_id text not null, owner_context_id text, connector_instance_id text,
        resume_secret_hash text, resume_secret_salt text, binding_generation integer not null default 1,
        transport_capabilities_json text not null default '{}', declared_harness text,
        declared_provider text, declared_model text, declared_agent_id text,
        identity_assurance text not null default 'unverified', status text not null default 'active',
        rebind_required_reason text, created_at text not null, updated_at text not null, revoked_at text
      );
      create table submission_origin_links (
        submission_id text primary key, work_session_id text not null, origin_id text not null,
        binding_generation integer not null, review_epoch integer not null, snapshot_kind text,
        snapshot_ref text, diff_sha256 text, report_sha256 text, author_label text not null default 'unknown',
        identity_assurance text not null default 'unverified', created_at text not null
      );
      create table origin_return_inbox (
        id text primary key, kind text not null, work_session_id text not null,
        workspace_session_id text not null, continuation_id text, feedback_id text,
        source_submission_id text, review_epoch integer not null default 0, verdict text not null,
        destination_origin_id text not null, destination_generation integer not null,
        transfer_id text, status text not null default 'available', claim_generation integer not null default 0,
        claimed_by_origin_id text, claimed_at text, claim_expires_at text, acknowledged_at text,
        resolved_at text, resulting_submission_id text, allowed_next_actions_json text not null default '[]',
        required_actions_json text not null default '[]', prompt_ref text, snapshot_kind text,
        snapshot_ref text, reviewed_diff_hash text, summary_text text, wake_attempts integer not null default 0,
        wake_failures integer not null default 0, last_wake_error text, created_at text not null, updated_at text not null
      );
      create unique index continuations_review_id_unique on continuations(review_id);
    `);
    sqlite.prepare("insert into kontrol_schema_migrations (version, name, applied_at) values (165, 'enforced-mcp-review-origins-and-return-inbox', ?)").run(now);

    // Before v166 forward migration, schema contract MUST refuse this incompatible 165 DB!
    const preContract = inspectDatabaseSchemaContract(sqlite);
    assert.equal(preContract.ok, false, "early candidate 61619a89c027630c schema-165 DB is explicitly refused before v166 upgrade");
    assert.ok(preContract.missing.some((m) => m.table === "continuation_migration_conflicts"));

    // Forward v166 migration cleanly repairs missing tables/columns and partial unique index!
    migrateDatabase(sqlite);
    const postContract = inspectDatabaseSchemaContract(sqlite);
    assert.equal(postContract.ok, true, "forward v166 cleanly upgrades early-165 DB to full schema contract");
    assert.equal(postContract.appliedVersion, LATEST_SCHEMA_VERSION);
    assert.deepEqual(postContract.missing, []);
    const idxDef = sqlite.prepare("select sql from sqlite_master where type = 'index' and name = 'continuations_review_id_unique'").get() as { sql?: string };
    assert.match(idxDef.sql ?? "", /where\s+migration_conflict_group\s+is\s+null/i, "v166 replaces non-partial unique index with partial unique index");
  } finally {
    sqlite.close();
  }
}
console.log("migration-fixtures: early-165 (61619a89) incompatibility refusal + clean v166 forward upgrade passed");

// ── 11. v166 -> v167 forward upgrade preserves reservations and backfills pending_event_id ──
{
  const sqlite = new Database(":memory:");
  try {
    migrateUpTo(sqlite, 166);
    const now = new Date().toISOString();
    const env = {
      eventId: "adm_ev_backfill_1",
      eventType: "admission.reservation.finalized",
      reservationId: "adm_v166_1",
      workSessionId: "ws_v166_1",
      reservationRevision: 3,
      occurredAt: now,
      payload: { reservationId: "adm_v166_1", source: "live" },
    };
    sqlite.prepare(`
      insert into work_session_admission_reservations (
        id, workspace_session_id, work_session_id, owner_principal_id, request_digest,
        stage, planned_route_json, expires_at, revision, event_delivery_pending,
        pending_event_envelope_json, recovery_attempts, created_at, updated_at
      ) values ('adm_v166_1', 'w1', 'ws_v166_1', 'owner-1', 'dig', 'finalized', '{}', ?, 3, 1, ?, 0, ?, ?)
    `).run(now, JSON.stringify(env), now, now);

    migrateDatabase(sqlite);
    const postContract = inspectDatabaseSchemaContract(sqlite);
    assert.equal(postContract.ok, true, "v166 -> v167 upgrades cleanly to full schema contract");
    assert.equal(postContract.appliedVersion, LATEST_SCHEMA_VERSION);
    const row = sqlite.prepare(`
      select pending_event_id as pendingEventId, event_delivery_revision as deliveryRevision,
             reconciliation_state as reconciliationState
        from work_session_admission_reservations
       where id = 'adm_v166_1'
    `).get() as { pendingEventId?: string | null; deliveryRevision?: number; reconciliationState?: string };
    assert.equal(row.pendingEventId, "adm_ev_backfill_1", "v167 backfills pending_event_id from pending_event_envelope_json");
    assert.equal(row.deliveryRevision, 0);
    assert.equal(row.reconciliationState, "normal");
  } finally {
    sqlite.close();
  }
}
console.log("migration-fixtures: v166 -> v167 forward upgrade and pending_event_id backfill passed");

console.log("migration-fixtures.test.ts: all assertions passed");
