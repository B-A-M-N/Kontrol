import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrateDatabase } from "../db/migrations.js";
import * as schema from "../db/schema.js";
import { subjectFingerprint } from "./runtime-qualification.js";
import { RuntimeQualificationReceiptStore, canonicalEvidenceSha256 } from "./runtime-receipts.js";

const sqlite = new Database(":memory:");
migrateDatabase(sqlite);
const db = drizzle(sqlite, { schema });
const store = new RuntimeQualificationReceiptStore(db);

const buildId = "build-4764913c";
const subject = subjectFingerprint("reviewed_task_real_agent", {
  buildId,
  agentRegistrationId: "agent-hermes",
  runtimeGeneration: "runtime-a",
  providerConfigSha256: "config-a",
  provider: "nvidia",
  model: "nvidia/nemotron-3-ultra-550b-a55b",
});
const validHash = "a".repeat(64);

// 1. Direct store.record() enforces strict evidence by default for passed operational receipts.
assert.throws(
  () => store.record({
    kind: "reviewed_task_real_agent",
    buildId,
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-v1",
    subjectFingerprint: subject,
    status: "passed",
    evidence: { source: "test" },
  }),
  /distinct submission IDs/,
  "direct store.record() must reject deficient passed reviewed_task_real_agent evidence",
);

// Reversed verdict order must be rejected.
assert.throws(
  () => store.record({
    kind: "reviewed_task_real_agent",
    buildId,
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-v1",
    subjectFingerprint: subject,
    status: "passed",
    evidence: {
      firstSubmissionId: "sub-1",
      secondSubmissionId: "sub-2",
      reviewVerdicts: ["approve", "changes_requested"],
      executionIdentitySha256: validHash,
      identitySource: "dispatch_attempt",
      executionIdentitySource: "peer_acceptance",
      fixtureVerification: { passed: true },
    },
  }),
  /ordered changes_requested followed by approve/,
);

// Hermes with registry_snapshot provenance must be rejected in strict mode.
assert.throws(
  () => store.record({
    kind: "reviewed_task_real_agent",
    buildId,
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-v1",
    subjectFingerprint: subject,
    status: "passed",
    evidence: {
      firstSubmissionId: "sub-1",
      secondSubmissionId: "sub-2",
      reviewVerdicts: ["changes_requested", "approve"],
      executionIdentitySha256: validHash,
      identitySource: "dispatch_attempt",
      executionIdentitySource: "registry_snapshot",
      adapter: "hermes-native",
      fixtureVerification: { passed: true },
    },
  }),
  /peer-attested executionIdentitySource/,
);

// workspace_app_human_control without App presentation lifecycle must be rejected.
assert.throws(
  () => store.record({
    kind: "workspace_app_human_control",
    buildId,
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-v1",
    subjectFingerprint: subject,
    status: "passed",
    evidence: {
      approveOnce: { operationConsequenceVerified: true, sawPresented: false, sawAcknowledged: false },
      deny: { operationConsequenceVerified: true, sawPresented: false, sawAcknowledged: false },
    },
  }),
  /Workspace App presentation lifecycle/,
);

// 2. Legacy import is persisted historically but NEVER returned by current().
const legacy = store.record({
  kind: "reviewed_task_real_agent",
  buildId,
  serverVersion: "1.0.4",
  toolSurfaceVersion: "surface-v1",
  subjectFingerprint: subject,
  status: "passed",
  evidence: { continuationObserved: true },
}, { allowLegacy: true });
assert.equal(legacy.assuranceClass, "legacy_import");
assert.equal(store.list("reviewed_task_real_agent").length, 1);
assert.equal(store.current({ kind: "reviewed_task_real_agent", buildId, subjectFingerprint: subject }), undefined,
  "legacy_import receipt must NEVER satisfy operational current()");

// 3. Complete strict receipt passes, redacts secrets, and satisfies current().
const strictEvidence = {
  firstSubmissionId: "sub-1",
  secondSubmissionId: "sub-2",
  continuationObserved: true,
  reviewVerdicts: ["changes_requested", "approve"],
  executionIdentitySha256: validHash,
  identitySource: "dispatch_attempt",
  executionIdentitySource: "peer_acceptance",
  adapter: "hermes-native",
  fixtureVerification: { passed: true },
  api_key: "must-never-be-persisted",
  nested: { access_token: "must-never-be-persisted", ok: true },
};
const passed = store.record({
  kind: "reviewed_task_real_agent",
  buildId,
  serverVersion: "1.0.4",
  toolSurfaceVersion: "surface-v1",
  subjectFingerprint: subject,
  status: "passed",
  workSessionId: "ws-1",
  agentName: "hermes-agent",
  provider: "nvidia",
  model: "nvidia/nemotron-3-ultra-550b-a55b",
  evidence: strictEvidence,
});

assert.equal(passed.status, "passed");
assert.equal(passed.assuranceClass, "live_server_issued");
assert.ok(!passed.evidenceJson.includes("must-never-be-persisted"), "credential-shaped evidence is redacted");
assert.equal(passed.evidenceSha256, canonicalEvidenceSha256({ ...strictEvidence, api_key: "[redacted]", nested: { access_token: "[redacted]", ok: true } }));
assert.ok(store.hasCurrent({ kind: "reviewed_task_real_agent", buildId, subjectFingerprint: subject }), "matching receipt is current");
assert.equal(store.hasCurrent({ kind: "reviewed_task_real_agent", buildId, subjectFingerprint: `${subject}-other` }), false, "different subject is stale");
assert.equal(store.hasCurrent({ kind: "reviewed_task_real_agent", buildId: "other-build", subjectFingerprint: subject }), false, "different build is stale");

const failed = store.record({
  kind: "reviewed_task_real_agent",
  buildId,
  serverVersion: "1.0.4",
  toolSurfaceVersion: "surface-v1",
  subjectFingerprint: subject,
  status: "failed",
  evidence: { reason: "model refused" },
});
assert.equal(store.current({ kind: "reviewed_task_real_agent", buildId, subjectFingerprint: subject })?.id, passed.id, "a later failure does not erase an earlier passing receipt");
assert.equal(failed.status, "failed");
assert.equal(store.list("reviewed_task_real_agent").length, 3);

const expired = store.record({
  kind: "worker_cancellation",
  buildId,
  serverVersion: "1.0.4",
  toolSurfaceVersion: "surface-v1",
  subjectFingerprint: subject,
  status: "passed",
  expiresAt: "2020-01-01T00:00:00.000Z",
  evidence: {
    observedStates: ["in_progress", "cancelled"],
    leaseReleased: true,
    remoteTerminationConfirmed: true,
    staleAttemptRejected: true,
    executionIdentitySha256: validHash,
  },
});
assert.equal(store.hasCurrent({ kind: "worker_cancellation", buildId, subjectFingerprint: subject }), false, "expired receipt is not current");
assert.ok(expired.id);

// 3b. P1 regression: agent_message_round_trip requires durable run/attempt correlation,
// not just three local timestamps.
assert.throws(
  () => store.record({
    kind: "agent_message_round_trip",
    buildId,
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-v1",
    subjectFingerprint: subject,
    status: "passed",
    evidence: {
      messageId: "msg-1",
      replyId: "rep-1",
      replyAcknowledged: true,
      postedAt: "2026-11-22T10:00:00.000Z",
      replyCommittedAt: "2026-11-22T10:00:01.000Z",
      acknowledgedAt: "2026-11-22T10:00:02.000Z",
    },
  }),
  /acknowledgedRunId/,
  "agent_message_round_trip without durable run/attempt correlation must be rejected",
);
assert.throws(
  () => store.record({
    kind: "agent_message_round_trip",
    buildId,
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-v1",
    subjectFingerprint: subject,
    status: "passed",
    evidence: {
      messageId: "msg-1",
      replyId: "rep-1",
      replyAcknowledged: true,
      postedAt: "2026-11-22T10:00:00.000Z",
      replyCommittedAt: "2026-11-22T10:00:01.000Z",
      acknowledgedAt: "2026-11-22T10:00:02.000Z",
      deliveryRunId: "run-1",
      acknowledgedRunId: "run-2",
      acknowledgedAttempt: 1,
    },
  }),
  /deliveryRunId must match acknowledgedRunId/,
);
const validMsgReceipt = store.record({
  kind: "agent_message_round_trip",
  buildId,
  serverVersion: "1.0.4",
  toolSurfaceVersion: "surface-v1",
  subjectFingerprint: subject,
  status: "passed",
  evidence: {
    messageId: "msg-1",
    replyId: "rep-1",
    replyAcknowledged: true,
    postedAt: "2026-11-22T10:00:00.000Z",
    replyCommittedAt: "2026-11-22T10:00:01.000Z",
    deliveryDispatchIdempotencyKey: "disp-key-1",
    deliveryRunId: "run-1",
    deliveryAttemptNumber: 2,
    acknowledgedAt: "2026-11-22T10:00:02.000Z",
    acknowledgedRunId: "run-1",
    acknowledgedAttempt: 2,
  },
});
assert.equal(validMsgReceipt.status, "passed");
assert.ok(store.hasCurrent({ kind: "agent_message_round_trip", buildId, subjectFingerprint: subject }));

// 3c. P1 #5 regression: when the target worker advertises `native-reply-resume`
// (or requiresSleepingResume=true), sleepingResume evidence is MANDATORY!
assert.throws(
  () => store.record({
    kind: "agent_message_round_trip",
    buildId,
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-v1",
    subjectFingerprint: subject,
    status: "passed",
    evidence: {
      messageId: "msg-sr-1",
      replyId: "rep-sr-1",
      replyAcknowledged: true,
      postedAt: "2026-11-22T10:00:00.000Z",
      replyCommittedAt: "2026-11-22T10:00:01.000Z",
      acknowledgedAt: "2026-11-22T10:00:02.000Z",
      acknowledgedRunId: "run-sr-1",
      acknowledgedAttempt: 1,
      execution: { capabilities: ["native-reply-resume"] },
    },
  }),
  /sleepingResume evidence/,
  "agent_message_round_trip must reject missing sleepingResume when worker declares native-reply-resume",
);
const validSleepingResumeReceipt = store.record({
  kind: "agent_message_round_trip",
  buildId,
  serverVersion: "1.0.4",
  toolSurfaceVersion: "surface-v1",
  subjectFingerprint: subject,
  status: "passed",
  evidence: {
    messageId: "msg-sr-2",
    replyId: "rep-sr-2",
    replyAcknowledged: true,
    postedAt: "2026-11-22T10:00:00.000Z",
    replyCommittedAt: "2026-11-22T10:00:01.000Z",
    acknowledgedAt: "2026-11-22T10:00:02.000Z",
    acknowledgedRunId: "run-sr-2",
    acknowledgedAttempt: 1,
    requiresSleepingResume: true,
    execution: { capabilities: ["native-reply-resume"] },
    sleepingResume: {
      originalAttempt: 1,
      resumedAttempt: 2,
      deliveryDispatchIdempotencyKey: "reply_sr_2_rev_1_run_2_attempt_2",
      deliveryRunId: "run-sr-2",
      destinationAgentId: "agent-hermes",
      acknowledgedRunId: "run-sr-2",
      acknowledgedAttempt: 2,
      noDuplicateAttempt: true,
    },
  },
});
assert.equal(validSleepingResumeReceipt.status, "passed");

sqlite.close();

// 4. Migration 134 -> 135 -> 136 regression: preexisting receipts MUST become
// legacy_import / contract_version 1 and MUST NEVER satisfy store.current().
{
  const { migrationChain } = await import("../db/migrations.js");
  const legacySqlite = new Database(":memory:");
  legacySqlite.exec(`
    create table if not exists kontrol_schema_migrations (
      version integer primary key not null,
      name text not null,
      applied_at text not null
    );
  `);
  for (const m of migrationChain.filter((entry) => entry.version <= 134)) {
    m.up(legacySqlite);
    legacySqlite.prepare("insert into kontrol_schema_migrations (version, name, applied_at) values (?, ?, ?)")
      .run(m.version, m.name, "2026-01-01T00:00:00.000Z");
  }
  legacySqlite.prepare(`
    insert into runtime_qualification_receipts
      (id, kind, build_id, server_version, tool_surface_version, subject_fingerprint, evidence_json, evidence_sha256, status, created_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("legacy-pre-135", "reviewed_task_real_agent", buildId, "1.0.4", "surface-v1", subject, "{}", validHash, "passed", "2026-01-01T00:00:00.000Z");

  migrateDatabase(legacySqlite);
  const upgradedRow = legacySqlite.prepare("select id, assurance_class, contract_version from runtime_qualification_receipts where id = ?")
    .get("legacy-pre-135") as { id: string; assurance_class: string; contract_version: number };
  assert.equal(upgradedRow.assurance_class, "legacy_import", "migration 135 must backfill pre-v135 receipts as legacy_import");
  assert.equal(upgradedRow.contract_version, 1, "migration 135 must backfill pre-v135 receipts as contract_version 1");

  const legacyStore = new RuntimeQualificationReceiptStore(drizzle(legacySqlite, { schema }));
  assert.equal(
    legacyStore.current({ kind: "reviewed_task_real_agent", buildId, subjectFingerprint: subject }),
    undefined,
    "pre-v135 receipt must NEVER satisfy store.current() after migration 135/136",
  );
  legacySqlite.close();
}

console.log("runtime-receipts.test.ts: all assertions passed");
