// Initial-dispatch reservation (migration 119): one logical intent
// (owner + workspace + clientMutationId) binds to exactly one work
// session. A lost initial response is recoverable: the retry adopts the
// recorded session. Key reuse with different task content fails.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRegistryManager } from "../acp-registry.js";
import { openDatabase } from "../db/client.js";
import { createWorkSessionManager } from "../work-sessions/index.js";
import { resolveDispatchPolicy } from "./dispatch/intent.js";

function reservationKey(owner: string, workspaceSessionId: string, clientMutationId: string): string {
  return createHash("sha256").update(["initial-dispatch-v1", owner, workspaceSessionId, clientMutationId].join("\n")).digest("hex");
}

const root = mkdtempSync(join(tmpdir(), "kontrol-initial-dispatch-"));
try {
  const db = openDatabase(root);
  const registry = createAgentRegistryManager(db);
  db.sqlite.prepare(
    "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'managed', 1, ?, ?)",
  ).run("ws-1", root, new Date().toISOString(), new Date().toISOString());
  const workSessions = createWorkSessionManager(db);

  const key = reservationKey("owner-a", "ws-1", "mut-1");
  const fingerprint = createHash("sha256").update("task one").digest("hex");
  assert.equal(registry.getInitialDispatchReservation(key), undefined, "no reservation initially");

  const first = workSessions.create({ workspaceSessionId: "ws-1", submittedBy: "test", title: "t" });
  // Lost response: the session exists, the caller never saw its id.
  const bound1 = registry.bindInitialDispatchReservation({ reservationKey: key, workSessionId: first.id, taskFingerprint: fingerprint });
  assert.equal(bound1.workSessionId, first.id);

  // Retry with the same key adopts the recorded session (no second one).
  const adopted = registry.bindInitialDispatchReservation({ reservationKey: key, workSessionId: "ws-NEVER-USED", taskFingerprint: fingerprint });
  assert.equal(adopted.workSessionId, first.id, "retry recovers the original session");

  // Same key with different content fails explicitly.
  assert.throws(
    () => registry.bindInitialDispatchReservation({ reservationKey: key, workSessionId: "ws-other", taskFingerprint: createHash("sha256").update("different task").digest("hex") }),
    /already used with different task content/,
    "key reuse with different content is refused",
  );

  // A different owner or workspace is an independent intent.
  const otherKey = reservationKey("owner-b", "ws-1", "mut-1");
  assert.equal(registry.getInitialDispatchReservation(otherKey), undefined, "owner isolation");
  const second = workSessions.create({ workspaceSessionId: "ws-1", submittedBy: "test", title: "t2" });
  const bound2 = registry.bindInitialDispatchReservation({ reservationKey: otherKey, workSessionId: second.id, taskFingerprint: fingerprint });
  assert.equal(bound2.workSessionId, second.id, "independent intent binds independently");

  registry.close();
  db.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}

// Canonical dispatch intent fingerprint (CanonicalDispatchIntentV2):
// one normalized intent -> one fingerprint and one dispatch key. Mutating ANY
// material dispatch or mission-contract field alters the fingerprint so a
// reused clientMutationId is refused, while default-equivalent omitted fields
// normalize identically.
{
  const { canonicalIntentFingerprint } = await import("./dispatch-service.js");
  const base = {
    task: "same task text",
    agentName: "codex",
    completionPolicy: "webui_approval_required" as const,
    workflowMode: "kontrol_enforced" as const,
    taskKind: "implementation" as const,
    review: {
      transport: "native_cdp" as const,
      provider: "chatgpt" as const,
      conversationMode: "persistent_project_thread" as const,
      maxRounds: 4,
      pinnedTargetId: "target-1",
    },
    mission: {
      objective: "ship it",
      desiredOutcome: "done",
      constraints: [{ rule: "no-regressions" }],
      nonGoals: ["rewrite-ui"],
      acceptanceCriteria: [{ id: "a", description: "passes" }],
      supervisorInstructions: "review carefully",
      maxCorrectionRounds: 5,
      finalVerification: ["npm test"],
      reviewCoverage: ["src/bridge"],
      completionClaim: "real_world_outcome" as const,
      outcomeEvidence: "outcome_verified" as const,
      outcomeExpectedBehavior: "live button confirms approval",
      autonomyMode: "manual" as const,
      approvalMode: "human_required" as const,
      decisionMode: "webui_guarded" as const,
      workflowMode: "kontrol_enforced" as const,
      maxWallTimeMinutes: 30,
      workOrder: { summary: "wo-1" },
    },
    missionBaseline: { baselineKind: "git", baselineRef: "main", baselineCommit: "abc" },
  };
  assert.notEqual(
    canonicalIntentFingerprint({ task: "enrollment-only", review: { enrollmentId: "enr-1" } }).intentFingerprint,
    canonicalIntentFingerprint({ task: "enrollment-only" }).intentFingerprint,
    "enrollment-only input must not alias absent reviewer routing",
  );
  const a = canonicalIntentFingerprint(base);
  const b = canonicalIntentFingerprint(base);
  assert.equal(a.intent.version, 4);
  assert.notEqual(a.intentFingerprint, a.legacyV3IntentFingerprint, "v4 fingerprint must not collide with legacy v3");
  assert.equal(a.intentFingerprint, b.intentFingerprint, "same intent -> same fingerprint");
  assert.equal(a.canonicalIntent, b.canonicalIntent);

  // Default-equivalent normalization: omitted defaults and empty review/arrays
  // normalize to the exact same fingerprint as explicit defaults.
  const implicitDefaults = canonicalIntentFingerprint({ task: "plain task" });
  const explicitDefaults = canonicalIntentFingerprint({
    task: "plain task",
    completionPolicy: "webui_approval_required",
    workflowMode: "kontrol_enforced",
    review: {},
  });
  assert.equal(
    implicitDefaults.intentFingerprint,
    explicitDefaults.intentFingerprint,
    "omitted defaults and empty review object must normalize identically",
  );

  const implicitMissionDefaults = canonicalIntentFingerprint({
    task: "mission task",
    mission: { objective: "o" },
  });
  const explicitMissionDefaults = canonicalIntentFingerprint({
    task: "mission task",
    completionPolicy: "webui_approval_required",
    workflowMode: "kontrol_enforced",
    mission: {
      objective: "o",
      constraints: [],
      nonGoals: [],
      acceptanceCriteria: [],
      finalVerification: [],
      reviewCoverage: [],
      completionClaim: "implementation",
      decisionMode: "deterministic",
    },
  });
  assert.equal(
    implicitMissionDefaults.intentFingerprint,
    explicitMissionDefaults.intentFingerprint,
    "omitted mission defaults must normalize identically to explicit defaults",
  );
  assert.equal(
    canonicalIntentFingerprint({ task: "m", mission: { objective: "o", decisionMode: "cloud_guarded" } }).intentFingerprint,
    canonicalIntentFingerprint({ task: "m", mission: { objective: "o", decisionMode: "webui_guarded" } }).intentFingerprint,
    "legacy cloud_guarded normalizes identically to webui_guarded",
  );

  // Every single material mission field mutation MUST change the fingerprint.
  const missionMutations: Array<[string, Record<string, unknown>]> = [
    ["objective", { objective: "ship something else" }],
    ["desiredOutcome", { desiredOutcome: "different outcome" }],
    ["constraints", { constraints: [{ rule: "strict-only" }] }],
    ["nonGoals", { nonGoals: ["rewrite-cli"] }],
    ["acceptanceCriteria", { acceptanceCriteria: [{ id: "b", description: "passes" }] }],
    ["supervisorInstructions", { supervisorInstructions: "different instructions" }],
    ["maxCorrectionRounds", { maxCorrectionRounds: 9 }],
    ["finalVerification", { finalVerification: ["npm run lint"] }],
    ["reviewCoverage", { reviewCoverage: ["src/server.ts"] }],
    ["completionClaim", { completionClaim: "implementation" }],
    ["outcomeEvidence", { outcomeEvidence: "integration_verified" }],
    ["outcomeExpectedBehavior", { outcomeExpectedBehavior: "different observed behavior" }],
    ["autonomyMode", { autonomyMode: "full" }],
    ["approvalMode", { approvalMode: "policy_auto" }],
    ["decisionMode", { decisionMode: "deterministic" }],
    ["mission.workflowMode", { workflowMode: "direct" }],
    ["maxWallTimeMinutes", { maxWallTimeMinutes: 90 }],
    ["workOrder", { workOrder: { summary: "wo-2" } }],
  ];
  for (const [label, patch] of missionMutations) {
    const mutated = canonicalIntentFingerprint({
      ...base,
      mission: { ...base.mission, ...patch } as typeof base.mission,
    });
    assert.notEqual(
      mutated.intentFingerprint,
      a.intentFingerprint,
      `mutating mission.${label} must change canonicalIntentFingerprint`,
    );
  }

  // Every non-mission execution & review intent mutation MUST change the fingerprint.
  const nonMissionBase = {
    task: "ordinary task",
    agentName: "codex",
    completionPolicy: "webui_approval_required" as const,
    workflowMode: "kontrol_enforced" as const,
    taskKind: "implementation" as const,
    review: {
      transport: "native_cdp" as const,
      provider: "chatgpt" as const,
      conversationMode: "persistent_project_thread" as const,
      maxRounds: 3,
      pinnedTargetId: "target-a",
    },
  };
  const nonMissionFp = canonicalIntentFingerprint(nonMissionBase).intentFingerprint;
  assert.equal(canonicalIntentFingerprint({ ...nonMissionBase, completionPolicy: "agent_completion" }).intentFingerprint,
    nonMissionFp, "enforced dispatch promotes agent completion to the same persisted reviewer policy");
  const dispatchMutations: Array<[string, Parameters<typeof canonicalIntentFingerprint>[0]]> = [
    ["agentName", { ...nonMissionBase, agentName: "hermes-agent" }],
    ["agentName omitted", { ...nonMissionBase, agentName: undefined }],
    ["completionPolicy without enforcement", { ...nonMissionBase, completionPolicy: "agent_completion", workflowMode: "direct" }],
    ["workflowMode", { ...nonMissionBase, workflowMode: "direct" }],
    ["taskKind", { ...nonMissionBase, taskKind: "audit" }],
    ["review.transport", { ...nonMissionBase, review: { ...nonMissionBase.review, transport: "mcp_app" } }],
    ["review.provider", { ...nonMissionBase, review: { ...nonMissionBase.review, provider: "gemini" } }],
    ["review.conversationMode", { ...nonMissionBase, review: { ...nonMissionBase.review, conversationMode: "isolated_review" } }],
    ["review.maxRounds", { ...nonMissionBase, review: { ...nonMissionBase.review, maxRounds: 5 } }],
    ["review.pinnedTargetId", { ...nonMissionBase, review: { ...nonMissionBase.review, pinnedTargetId: "target-b" } }],
    ["review omitted", { ...nonMissionBase, review: undefined }],
  ];
  for (const [label, mutatedInput] of dispatchMutations) {
    assert.notEqual(
      canonicalIntentFingerprint(mutatedInput).intentFingerprint,
      nonMissionFp,
      `mutating ${label} must change canonicalIntentFingerprint`,
    );
  }

  const noMission = canonicalIntentFingerprint({ task: "same task text" });
  assert.notEqual(noMission.intentFingerprint, a.intentFingerprint,
    "adding a mission contract to the same task changes the intent");

  // P0: ordinary coding delegation rejects forged agent_completion even when
  // bypassing MCP schema validation, and defaults omitted policy to
  // reviewer_approval_required + kontrol_enforced.
  const defaultPolicy = resolveDispatchPolicy({ disallowAgentCompletion: true });
  assert.equal(defaultPolicy.ok, true);
  if (defaultPolicy.ok) {
    assert.equal(defaultPolicy.completionPolicy, "reviewer_approval_required");
    assert.equal(defaultPolicy.workflowMode, "kontrol_enforced");
  }
  const forgedAgentCompletion = resolveDispatchPolicy({
    completionPolicy: "agent_completion",
    disallowAgentCompletion: true,
  });
  assert.equal(forgedAgentCompletion.ok, false, "forged direct agent_completion must be rejected");
  const existingAgentCompletion = resolveDispatchPolicy(
    { disallowAgentCompletion: true },
    { completionPolicy: "agent_completion", workflowMode: "direct" },
  );
  assert.equal(existingAgentCompletion.ok, false, "ordinary coding delegation cannot attach to an agent_completion session");
  const downgradeAttempt = resolveDispatchPolicy(
    { completionPolicy: "agent_completion" },
    { completionPolicy: "reviewer_approval_required", workflowMode: "kontrol_enforced" },
  );
  assert.equal(downgradeAttempt.ok, false, "caller cannot downgrade persisted reviewer_approval_required session");
}

console.log("initial-dispatch-reservation.test.ts: all assertions passed");
