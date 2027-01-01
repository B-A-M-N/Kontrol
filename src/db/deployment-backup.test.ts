import assert from "node:assert/strict";
import { brandDeploymentId } from "../branded.js";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { databasePath, openDatabase } from "./client.js";
import {
  assertWalCheckpointComplete,
  captureMigrationBackup,
  createConsistentSqliteBackup,
  inspectDatabaseDeployment,
  readDeploymentMigrationRecord,
  restoreDeploymentDatabaseBackup,
} from "./deployment-backup.js";
import { LATEST_SCHEMA_VERSION, migrationChain } from "./migrations.js";

function createPreMigrationDatabase(stateDir: string, version: number) {
  const path = databasePath(stateDir);
  const sqlite = new Database(path);
  sqlite.exec("create table kontrol_schema_migrations (version integer primary key, name text not null, applied_at text not null)");
  for (const migration of migrationChain.slice(0, version)) {
    migration.up(sqlite);
    sqlite.prepare("insert into kontrol_schema_migrations (version, name, applied_at) values (?, ?, ?)")
      .run(migration.version, migration.name, new Date().toISOString());
  }
  sqlite.prepare(
    "insert into workspace_sessions (id, root, status, created_at, last_used_at) values (?, ?, 'active', ?, ?)",
  ).run("actual-a-workspace", "/tmp/actual-a-workspace", "2026-08-27T00:00:00.000Z", "2026-08-27T00:00:00.000Z");
  sqlite.close();
  return path;
}

// Exercise the real client migration path: A is schema 49, openDatabase as B
// upgrades it to schema 50 and records the exact pre-migration image. A later
// B-only table represents work performed after migration but before readiness.
const actual = mkdtempSync(join(tmpdir(), "kontrol-db-actual-ab-"));
const actualDeploymentId = brandDeploymentId("actual-ab-deployment");
try {
  createPreMigrationDatabase(actual, LATEST_SCHEMA_VERSION - 1);
  // P0.3: deployment identity is passed explicitly — the DB layer no longer
  // consumes ambient environment authority.
  const candidate = openDatabase(actual, {
    deploymentId: actualDeploymentId,
    expectedSchemaVersion: LATEST_SCHEMA_VERSION,
  });
  candidate.sqlite.exec("create table candidate_only_after_migration (id text primary key not null)");
  candidate.close();
  const journal = readDeploymentMigrationRecord(actual, actualDeploymentId);
  assert.equal(journal?.originalSchemaVersion, LATEST_SCHEMA_VERSION - 1);
  assert.equal(journal?.candidateSchemaVersion, LATEST_SCHEMA_VERSION);
  assert.equal(journal?.migrationOccurred, true);
  assert.equal(journal?.rollbackRestoreRequired, true);
  const actualRestore = restoreDeploymentDatabaseBackup({
    stateDir: actual,
    deploymentId: actualDeploymentId,
    maxReadableSchemaVersion: LATEST_SCHEMA_VERSION - 1,
    expectedOriginalSchemaVersion: LATEST_SCHEMA_VERSION - 1,
  });
  assert.equal(actualRestore.restored, true);
  const recoveredA = new Database(databasePath(actual), { readonly: true });
  try {
    assert.equal(
      (recoveredA.prepare("select max(version) as version from kontrol_schema_migrations").get() as { version: number }).version,
      LATEST_SCHEMA_VERSION - 1,
    );
    assert.equal(
      (recoveredA.prepare("select root from workspace_sessions where id = ?").get("actual-a-workspace") as { root: string }).root,
      "/tmp/actual-a-workspace",
    );
    assert.throws(() => recoveredA.prepare("select * from candidate_only_after_migration").get(), /no such table/);
  } finally {
    recoveredA.close();
  }
} finally {
  rmSync(actual, { recursive: true, force: true });
}
console.log("deployment-backup: real A(schema 49) -> B(schema 50) migration rollback passed");

function createSchemaChangingFixture(prefix: string) {
  const stateDir = mkdtempSync(join(tmpdir(), prefix));
  const deploymentId = `${prefix}-deployment`;
  const path = databasePath(stateDir);
  const initial = openDatabase(stateDir);
  initial.sqlite.prepare(
    "insert into workspace_sessions (id, root, status, created_at, last_used_at) values (?, ?, 'active', ?, ?)",
  ).run("rollback-workspace", "/tmp/rollback-workspace", "2026-08-27T00:00:00.000Z", "2026-08-27T00:00:00.000Z");
  const captured = captureMigrationBackup(initial.sqlite, path, stateDir, deploymentId, LATEST_SCHEMA_VERSION + 1);
  initial.close();
  assert.ok(captured?.backupPath, "schema-changing candidate must capture a deployment-bound backup");
  const inspection = inspectDatabaseDeployment(stateDir, deploymentId, LATEST_SCHEMA_VERSION + 1);

  // This is the B release fixture: a future migration has advanced the live
  // schema after A was stopped, but B will fail before becoming committed.
  const candidate = new Database(path);
  candidate.exec("create table candidate_only_v51 (id text primary key not null)");
  candidate.prepare("insert into kontrol_schema_migrations (version, name, applied_at) values (?, ?, ?)")
    .run(LATEST_SCHEMA_VERSION + 1, "candidate-fixture-v51", new Date().toISOString());
  candidate.close();
  return { stateDir, deploymentId, path, backupPath: captured.backupPath, inspection };
}

// A supports the current schema and has durable data. B migrates to a future
// schema, then rollback must restore A's exact pre-migration image.
const fixture = createSchemaChangingFixture("kontrol-db-rollback-");
try {
  assert.equal(fixture.inspection.originalSchemaVersion, LATEST_SCHEMA_VERSION);
  assert.equal(fixture.inspection.rollbackRestoreRequired, true);
  const restored = restoreDeploymentDatabaseBackup({
    stateDir: fixture.stateDir,
    deploymentId: fixture.deploymentId,
    maxReadableSchemaVersion: LATEST_SCHEMA_VERSION,
    expectedOriginalSchemaVersion: LATEST_SCHEMA_VERSION,
  });
  assert.equal(restored.restored, true);
  assert.ok(restored.failedDatabasePath && existsSync(restored.failedDatabasePath));
  const recovered = new Database(fixture.path, { readonly: true });
  try {
    const version = recovered.prepare("select max(version) as version from kontrol_schema_migrations").get() as { version: number };
    assert.equal(version.version, LATEST_SCHEMA_VERSION, "rollback restored A's readable schema");
    assert.equal(
      (recovered.prepare("select root from workspace_sessions where id = ?").get("rollback-workspace") as { root: string }).root,
      "/tmp/rollback-workspace",
      "rollback preserved A's durable rows",
    );
    assert.throws(() => recovered.prepare("select * from candidate_only_v51").get(), /no such table/);
  } finally {
    recovered.close();
  }
} finally {
  rmSync(fixture.stateDir, { recursive: true, force: true });
}
console.log("deployment-backup: schema-changing A/B rollback restored the exact pre-migration database");

// A corrupt bound backup must fail before the live migrated database is moved,
// leaving the operator a forensic copy of the current state.
const corrupt = createSchemaChangingFixture("kontrol-db-corrupt-backup-");
try {
  writeFileSync(corrupt.backupPath, "not a sqlite database\n");
  assert.throws(
    () => restoreDeploymentDatabaseBackup({
      stateDir: corrupt.stateDir,
      deploymentId: corrupt.deploymentId,
      maxReadableSchemaVersion: LATEST_SCHEMA_VERSION,
      expectedOriginalSchemaVersion: LATEST_SCHEMA_VERSION,
    }),
    /not a database|file is not a database|SQLITE_NOTADB|schema mismatch/i,
    "corrupt backup must fail closed",
  );
  const stillMigrated = new Database(corrupt.path, { readonly: true });
  try {
    const version = stillMigrated.prepare("select max(version) as version from kontrol_schema_migrations").get() as { version: number };
    assert.equal(version.version, LATEST_SCHEMA_VERSION + 1, "corrupt backup must not overwrite the migrated live DB");
  } finally {
    stillMigrated.close();
  }
} finally {
  rmSync(corrupt.stateDir, { recursive: true, force: true });
}
console.log("deployment-backup: corrupt backup failed closed without touching the migrated database");

// A same-schema restart does not need a database restore or a backup file.
const sameSchema = mkdtempSync(join(tmpdir(), "kontrol-db-same-schema-"));
try {
  const db = openDatabase(sameSchema);
  const deploymentId = "same-schema-deployment";
  const captured = captureMigrationBackup(db.sqlite, databasePath(sameSchema), sameSchema, deploymentId, LATEST_SCHEMA_VERSION);
  db.close();
  assert.equal(captured?.backupPath, undefined);
  const result = restoreDeploymentDatabaseBackup({
    stateDir: sameSchema,
    deploymentId,
    maxReadableSchemaVersion: LATEST_SCHEMA_VERSION,
  });
  assert.equal(result.restored, false);
  assert.equal(result.required, false);
  assert.equal(readDeploymentMigrationRecord(sameSchema, deploymentId)?.rollbackRestoreRequired, false);
} finally {
  rmSync(sameSchema, { recursive: true, force: true });
}
console.log("deployment-backup: rollback window close verified");

// Rollback-window completion (historical e70aa942 contract): the window
// closes only when a migration backup exists, the migration occurred, the
// restore is still required, nothing failed/was restored, and the live DB
// still matches the candidate schema. Any uncertainty retains the backup.
const window = mkdtempSync(join(tmpdir(), "kontrol-db-window-"));
try {
  const dbPath = createPreMigrationDatabase(window, LATEST_SCHEMA_VERSION - 1);
  const deploymentId = brandDeploymentId("window-close-deployment");
  const sqlite = new Database(dbPath);
  const captured = captureMigrationBackup(sqlite, dbPath, window, deploymentId, LATEST_SCHEMA_VERSION);
  assert.ok(captured?.backupPath, "schema-raising deployment captures a backup");
  // Simulate the candidate completing the migration against the live DB.
  const { migrateDatabase } = await import("./migrations.js");
  migrateDatabase(sqlite);
  const { markMigrationCompleted, markMigrationRollbackWindowComplete } = await import("./deployment-backup.js");
  markMigrationCompleted(window, deploymentId, LATEST_SCHEMA_VERSION);
  sqlite.close();
  // Without a durably committed owning deployment record the window must
  // NOT close: closing first would strand a failed commit without
  // rollback authority.
  assert.throws(() => markMigrationRollbackWindowComplete(window, deploymentId), /not durably committed/,
    "window close requires the owning deployment record at stage=commit");
  assert.equal(readDeploymentMigrationRecord(window, deploymentId)?.rollbackRestoreRequired, true,
    "failed close attempt keeps rollback authority");
  // A pre-commit stage also refuses.
  writeFileSync(join(window, `deployment.${deploymentId}.json`), JSON.stringify({
    deploymentId, stage: "prepared", candidate: { buildId: "candidate-build" },
  }));
  assert.throws(() => markMigrationRollbackWindowComplete(window, deploymentId), /not durably committed/);
  // Only the committed record closes the window.
  writeFileSync(join(window, `deployment.${deploymentId}.json`), JSON.stringify({
    deploymentId, stage: "commit", candidate: { buildId: "candidate-build" },
  }));
  assert.equal(markMigrationRollbackWindowComplete(window, deploymentId), true);
  assert.equal(readDeploymentMigrationRecord(window, deploymentId)?.rollbackRestoreRequired, false);
  // A second close is a no-op (window already complete).
  assert.equal(markMigrationRollbackWindowComplete(window, deploymentId), false);
} finally {
  rmSync(window, { recursive: true, force: true });
}

// Concurrent WAL reader regression (release-review backup safety finding):
// A second connection holds an open read transaction started BEFORE the latest
// commit, which blocks SQLite wal_checkpoint(TRUNCATE) (busy=1, checkpointed<log).
// 1. assertWalCheckpointComplete() MUST fail closed on the blocked checkpoint.
// 2. captureMigrationBackup() MUST still produce a consistent standalone backup
//    containing the latest committed WAL record (not merely passing quick_check),
//    and rollback restoration MUST recover that latest committed record.
// 3. Capturing from inside an active transaction MUST fail closed without leaving
//    a partial backup behind.
const walRace = mkdtempSync(join(tmpdir(), "kontrol-db-wal-reader-"));
try {
  const dbPath = createPreMigrationDatabase(walRace, LATEST_SCHEMA_VERSION - 1);
  const writer = new Database(dbPath);
  writer.pragma("journal_mode = WAL");
  writer.pragma("busy_timeout = 500");

  // Second connection starts a read transaction BEFORE the latest commit.
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
  reader.prepare("begin").run();
  const seenBefore = reader.prepare("select id from workspace_sessions order by id").all() as Array<{ id: string }>;
  assert.deepEqual(seenBefore.map((r) => r.id), ["actual-a-workspace"]);

  // Writer commits a new record into the WAL while reader pins an older frame.
  writer.prepare(
    "insert into workspace_sessions (id, root, status, created_at, last_used_at) values (?, ?, 'active', ?, ?)",
  ).run("latest-wal-committed-workspace", "/tmp/latest-wal-committed-workspace", "2026-12-31T23:59:59.000Z", "2026-12-31T23:59:59.000Z");

  // Prove the checkpoint really is blocked by the concurrent reader and fails closed.
  assert.throws(
    () => assertWalCheckpointComplete(writer),
    /WAL checkpoint incomplete/,
    "assertWalCheckpointComplete must fail closed when a concurrent reader blocks WAL truncation",
  );

  // Prove captureMigrationBackup still produces a consistent standalone snapshot
  // containing the latest WAL-only committed record (no silent WAL loss!).
  const walDeploymentId = brandDeploymentId("wal-reader-deployment");
  const captured = captureMigrationBackup(writer, dbPath, walRace, walDeploymentId, LATEST_SCHEMA_VERSION);
  assert.ok(captured?.backupPath && existsSync(captured.backupPath), "backup file must be created atomically");

  // Inspect the standalone backup directly (no -wal/-shm sidecars) and verify
  // BOTH quick_check AND the latest committed WAL record exist!
  const backupInspect = new Database(captured.backupPath, { readonly: true, fileMustExist: true });
  try {
    const qc = backupInspect.prepare("pragma quick_check").get() as { quick_check?: string };
    assert.equal(qc.quick_check, "ok");
    const backupRow = backupInspect.prepare("select root from workspace_sessions where id = ?")
      .get("latest-wal-committed-workspace") as { root?: string } | undefined;
    assert.equal(
      backupRow?.root,
      "/tmp/latest-wal-committed-workspace",
      "backup MUST contain latest WAL-committed record even while concurrent reader blocks wal_checkpoint(TRUNCATE)",
    );
  } finally {
    backupInspect.close();
  }

  // Release the reader, prove assertWalCheckpointComplete now succeeds, advance
  // the schema to LATEST_SCHEMA_VERSION with a candidate-only mutation, then
  // restore and verify the latest pre-migration WAL record survives rollback!
  reader.prepare("rollback").run();
  reader.close();
  const cpOk = assertWalCheckpointComplete(writer);
  assert.equal(cpOk.busy, 0);

  // Also verify fail-closed when called inside an active transaction.
  const txTarget = join(walRace, "in-tx-should-not-exist.bak");
  writer.prepare("begin immediate").run();
  try {
    assert.throws(
      () => createConsistentSqliteBackup(writer, txTarget, LATEST_SCHEMA_VERSION - 1),
      /transaction is active/i,
    );
    assert.equal(existsSync(txTarget), false, "failed snapshot must not publish partial backup file");
  } finally {
    writer.prepare("rollback").run();
  }

  // Simulate post-backup candidate migration, then rollback and verify recovery.
  const { migrateDatabase } = await import("./migrations.js");
  migrateDatabase(writer);
  writer.prepare("delete from workspace_sessions where id = ?").run("latest-wal-committed-workspace");
  writer.close();

  const restored = restoreDeploymentDatabaseBackup({
    stateDir: walRace,
    deploymentId: walDeploymentId,
    maxReadableSchemaVersion: LATEST_SCHEMA_VERSION - 1,
    expectedOriginalSchemaVersion: LATEST_SCHEMA_VERSION - 1,
  });
  assert.equal(restored.restored, true);
  assert.ok(restored.failedDatabasePath && existsSync(restored.failedDatabasePath));

  const recovered = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const recoveredVersion = (recovered.prepare("select max(version) as version from kontrol_schema_migrations").get() as { version: number }).version;
    assert.equal(recoveredVersion, LATEST_SCHEMA_VERSION - 1);
    const recoveredRow = recovered.prepare("select root from workspace_sessions where id = ?")
      .get("latest-wal-committed-workspace") as { root?: string } | undefined;
    assert.equal(
      recoveredRow?.root,
      "/tmp/latest-wal-committed-workspace",
      "rollback MUST restore latest committed WAL record that existed before migration",
    );
  } finally {
    recovered.close();
  }
} finally {
  rmSync(walRace, { recursive: true, force: true });
}
console.log("deployment-backup: concurrent WAL reader snapshot & rollback preservation passed");

// Backup temporary filename collision & retry regression (PR #5 Finding D):
// 1. Pre-existing colliding temp file is NEVER overwritten or deleted; bounded
//    retry advances to a fresh 128-bit nonce and publishes atomically.
// 2. Exhausting collision retries fails closed without touching colliding files.
const collisionDir = mkdtempSync(join(tmpdir(), "kontrol-db-nonce-collision-"));
try {
  const dbPath = createPreMigrationDatabase(collisionDir, LATEST_SCHEMA_VERSION - 1);
  const sqlite = new Database(dbPath);
  try {
    const collidingNonce = "colliding_nonce_123456";
    const collidingPath = join(collisionDir, `.b-${collidingNonce}.tmp`);
    writeFileSync(collidingPath, "sentinel-other-worker-snapshot", { mode: 0o600 });

    const nonces = [collidingNonce, "fresh_nonce_abcdef1234"];
    let idx = 0;
    const dest1 = join(collisionDir, "backup-retry-ok.bak");
    createConsistentSqliteBackup(sqlite, dest1, LATEST_SCHEMA_VERSION - 1, {
      nonceGenerator: () => nonces[idx++]!,
      maxCollisionRetries: 4,
    });
    assert.equal(existsSync(dest1), true, "backup succeeds on fresh nonce after collision");
    assert.equal(
      (await import("node:fs")).readFileSync(collidingPath, "utf8"),
      "sentinel-other-worker-snapshot",
      "colliding temporary file owned by another attempt must NEVER be overwritten or unlinked",
    );

    // Exhausting collision retries fails closed cleanly.
    const dest2 = join(collisionDir, "backup-retry-fail.bak");
    assert.throws(
      () =>
        createConsistentSqliteBackup(sqlite, dest2, LATEST_SCHEMA_VERSION - 1, {
          nonceGenerator: () => collidingNonce,
          maxCollisionRetries: 3,
        }),
      /Failed to allocate unique temporary SQLite backup filename after 3 attempts/,
    );
    assert.equal(existsSync(dest2), false, "exhausted collision retries must not publish destination");
    assert.equal(existsSync(collidingPath), true, "colliding file remains intact after failure");
  } finally {
    sqlite.close();
  }
} finally {
  rmSync(collisionDir, { recursive: true, force: true });
}
console.log("deployment-backup: 128-bit temp nonce collision handling & preservation passed");
console.log("deployment-backup.test.ts: all assertions passed");
