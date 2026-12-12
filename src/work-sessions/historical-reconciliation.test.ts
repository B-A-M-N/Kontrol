import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { acpRuns, workSessions, workspaceSessions } from "../db/schema.js";
import { eq } from "drizzle-orm";
import {
  classifyHistoricalWorkSessionRecovery,
  reconcileDeadHistoricalExecution,
} from "./historical-recovery.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-k-rev-065-"));
const handle = openDatabase(dir);
try {
  const now = new Date("2026-12-12T02:00:00.000Z");
  const wsId = "ws_hist_065";
  handle.db.insert(workspaceSessions).values({
    id: wsId,
    root: dir,
    createdAt: "2026-07-01T00:00:00.000Z",
    lastUsedAt: "2026-07-01T00:00:00.000Z",
  }).run();

  const seedSession = (id: string, status: string) => {
    handle.db.insert(workSessions).values({
      id,
      workspaceSessionId: wsId,
      task: "historical test task",
      submittedBy: "reviewer",
      status,
      reviewEpoch: 1,
      createdAt: "2026-07-22T00:00:00.000Z",
      updatedAt: "2026-07-22T00:00:00.000Z",
    }).run();
  };

  // 1. Legacy unbound expired running run (agent_id: null)
  seedSession("wsess_legacy_running", "in_progress");
  handle.db.insert(acpRuns).values({
    runId: "acp_run_legacy_1",
    agentId: null,
    agentName: "hermes-agent",
    workspaceSessionId: wsId,
    workSessionId: "wsess_legacy_running",
    remoteRunId: "hermes_dead_1",
    status: "running",
    workerLeaseUntil: "2026-07-22T00:23:22.062Z",
    createdAt: "2026-07-22T00:16:32.026Z",
  }).run();

  // 2. Active lease run (must be REFUSED)
  seedSession("wsess_active_lease", "in_progress");
  handle.db.insert(acpRuns).values({
    runId: "acp_run_active_lease",
    agentId: "agent_old_gone",
    agentName: "hermes-agent",
    workspaceSessionId: wsId,
    workSessionId: "wsess_active_lease",
    remoteRunId: "hermes_live_1",
    status: "running",
    workerLeaseUntil: "2026-12-12T03:00:00.000Z",
    createdAt: "2026-12-12T01:55:00.000Z",
  }).run();

  // 3. Live registered agent run (must be REFUSED)
  seedSession("wsess_live_agent", "in_progress");
  handle.db.insert(acpRuns).values({
    runId: "acp_run_live_agent",
    agentId: "agent_still_alive",
    agentName: "hermes-agent",
    workspaceSessionId: wsId,
    workSessionId: "wsess_live_agent",
    remoteRunId: "hermes_live_2",
    status: "running",
    workerLeaseUntil: "2026-10-18T05:30:39.592Z",
    createdAt: "2026-10-18T05:30:09.475Z",
  }).run();

  // 4. Historical dispatch_uncertain run with deregistered agent (must succeed when confirmed)
  seedSession("wsess_uncertain", "in_progress");
  handle.db.insert(acpRuns).values({
    runId: "acp_run_uncertain_1",
    agentId: "agent_canary_gone",
    agentName: "canary-fixture",
    workspaceSessionId: wsId,
    workSessionId: "wsess_uncertain",
    remoteRunId: null,
    status: "dispatch_uncertain",
    createdAt: "2026-11-04T17:23:55.622Z",
  }).run();

  // 5. Historical cancelling run with remote_run_id: null (must succeed when confirmed)
  seedSession("wsess_cancelling", "cancelling");
  handle.db.insert(acpRuns).values({
    runId: "acp_run_cancelling_1",
    agentId: "part_ephemeral_gone",
    agentName: "Qualify Worker fed",
    workspaceSessionId: wsId,
    workSessionId: "wsess_cancelling",
    remoteRunId: null,
    status: "cancelling",
    createdAt: "2026-11-24T22:26:17.625Z",
  }).run();

  const alive = new Set(["agent_still_alive"]);

  // Refuse without confirmNoLiveExecution
  const noConfirm = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_legacy_running",
    aliveAgentIds: alive,
    confirmNoLiveExecution: false,
    reason: "verified owned-processes empty",
    now,
  });
  assert.equal(noConfirm.ok, false);
  assert.match(noConfirm.reason ?? "", /confirmNoLiveExecution/);

  // Refuse when workerLeaseUntil is unexpired
  const activeLeaseRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_active_lease",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "attempting premature reconcile",
    now,
  });
  assert.equal(activeLeaseRes.ok, false);
  assert.match(activeLeaseRes.reason ?? "", /active worker lease/);

  // Refuse when agentId is still alive
  const liveAgentRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_live_agent",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "attempting live agent reconcile",
    now,
  });
  assert.equal(liveAgentRes.ok, false);
  assert.match(liveAgentRes.reason ?? "", /live registered agent/);

  // Succeed for legacy unbound expired running run
  assert.equal(classifyHistoricalWorkSessionRecovery(handle, "wsess_legacy_running")?.disposition, "recover_execution_ownership");
  const legacyRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_legacy_running",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "K-REV-065 verified owned-processes empty and lease expired",
    now,
  });
  assert.equal(legacyRes.ok, true);
  assert.deepEqual(legacyRes.reconciledRunIds, ["acp_run_legacy_1"]);
  const updatedLegacy = handle.db.select().from(acpRuns).where(eq(acpRuns.runId, "acp_run_legacy_1")).get();
  assert.equal(updatedLegacy?.status, "cancelled");
  assert.match(updatedLegacy?.errorMessage ?? "", /operator_reconciled_dead_execution/);

  // Succeed for historical dispatch_uncertain run
  assert.equal(classifyHistoricalWorkSessionRecovery(handle, "wsess_uncertain")?.disposition, "preserve_fence_requires_resolution");
  const uncertainRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_uncertain",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "K-REV-065 canary fixture deregistered; never replay",
    now,
  });
  assert.equal(uncertainRes.ok, true);
  assert.deepEqual(uncertainRes.reconciledRunIds, ["acp_run_uncertain_1"]);
  assert.equal(handle.db.select().from(acpRuns).where(eq(acpRuns.runId, "acp_run_uncertain_1")).get()?.status, "cancelled");

  // Succeed for historical cancelling run
  const cancellingRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_cancelling",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "K-REV-065 ephemeral federated worker gone",
    now,
  });
  assert.equal(cancellingRes.ok, true);
  assert.deepEqual(cancellingRes.reconciledRunIds, ["acp_run_cancelling_1"]);
  assert.equal(handle.db.select().from(acpRuns).where(eq(acpRuns.runId, "acp_run_cancelling_1")).get()?.status, "cancelled");

  console.log("historical-reconciliation.test.ts: all assertions passed");
} finally {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
}
