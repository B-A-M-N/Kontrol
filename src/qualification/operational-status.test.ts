import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { evaluateOperationalQualification } from "./operational-status.js";
import { resolveQualificationContext } from "./qualification-context.js";
import { RuntimeQualificationReceiptStore } from "./runtime-receipts.js";
import {
  deriveAgentSubjectFingerprint,
  deriveApprovalSubjectFingerprint,
  deriveNativeSurfaceSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
  normalizeWebUiSubjectMaterial,
  readCurrentWebUiSubjectMaterial,
} from "./runtime-qualification.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../cli/qualification/deadline-policy.js";
import { classifyStaleCancellationProbeOutcome } from "../cli/qualification/workflows/cancellation.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-op-status-"));
const db = openDatabase(dir);
const validHashA = "a".repeat(64);
const validHashB = "b".repeat(64);

try {
  // 1. Fresh DB: zero receipts -> incomplete. K17: only capability-independent
  //    kinds are required by default (reviewed_task_real_agent, worker_cancellation);
  //    WebUI / human-control / native-surface / handoff are OPTIONAL unless the
  //    deployment contract declares them. Optional kinds report "unavailable".
  const initial = evaluateOperationalQualification({
    db,
    buildIdentity: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
  });
  assert.equal(initial.qualified, false);
  assert.equal(initial.items.length, 10);
  const byKind = Object.fromEntries(initial.items.map((i) => [i.kind, i]));
  assert.equal(byKind.external_reviewer_round_trip?.required, false);
  assert.equal(byKind.multi_participant_federation?.required, false);
  // K17: optional legacy-compatible transports are capability-dependent now.
  assert.equal(byKind.native_surface_round_trip?.required, false);
  assert.equal(byKind.native_surface_round_trip?.state, "unavailable");
  assert.equal(byKind.webui_round_trip?.required, false);
  assert.equal(byKind.webui_round_trip?.state, "unavailable");
  assert.equal(byKind.workspace_app_human_control?.required, false);
  assert.equal(byKind.workspace_app_human_control?.state, "unavailable");
  assert.equal(byKind.reviewed_task_real_agent?.required, true);
  assert.equal(byKind.reviewed_task_real_agent?.state, "missing");
  assert.equal(byKind.reviewed_task_real_agent?.availableToExecute, false);
  assert.equal(byKind.worker_cancellation?.required, true);
  assert.equal(byKind.worker_cancellation?.state, "missing");
  // worker_handoff is required when handoff is supported (declared capability);
  // undeclared, it stays optional.
  assert.equal(byKind.worker_handoff?.required, false);
  assert.equal(byKind.worker_handoff?.state, "unavailable");
  assert.equal(byKind.agent_message_round_trip?.required, false);
  assert.equal(byKind.agent_message_round_trip?.state, "unavailable");

  // 1b. Declaring the browser capabilities in the deployment contract makes
  //     them REQUIRED again (operator-controlled contract, never runtime health).
  const withBrowserCaps = evaluateOperationalQualification({
    db,
    buildIdentity: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
    requiredCapabilities: ["webui_round_trip", "workspace_app_human_control", "native_surface_round_trip", "worker_handoff"],
  });
  const capsByKind = Object.fromEntries(withBrowserCaps.items.map((i) => [i.kind, i]));
  assert.equal(capsByKind.webui_round_trip?.required, true, "declared webui capability must require webui_round_trip");
  assert.equal(capsByKind.workspace_app_human_control?.required, true);
  assert.equal(capsByKind.native_surface_round_trip?.required, true);
  assert.equal(capsByKind.worker_handoff?.required, true);

  // 2. P0 regression: an OFFLINE agent configured/registered with native-reply-resume
  //    MUST STILL require agent_message_round_trip — killing an agent must never weaken requirements!
  const withConfiguredCapability = evaluateOperationalQualification({
    db,
    buildIdentity: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
    configuredAgents: [{ name: "hermes-agent", capabilities: ["native-reply-resume"] }],
  });
  const msgWithConfig = withConfiguredCapability.items.find((i) => i.kind === "agent_message_round_trip")!;
  assert.equal(msgWithConfig.required, true, "configured native-reply-resume agent must require agent_message_round_trip even when offline");
  assert.equal(msgWithConfig.state, "missing");
  assert.equal(msgWithConfig.availableToExecute, false, "offline agent must be reported as unavailable to execute");

  // Also test persisted offline row in agent_registry (stale heartbeat, not alive).
  db.sqlite.prepare(`
    insert into agent_registry (id, name, role, url, capabilities_json, last_heartbeat, created_at, ttl_seconds)
    values (?, ?, 'agent', 'http://127.0.0.1:9999', ?, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 60)
  `).run("agent-offline-resume", "hermes-offline", JSON.stringify(["native-reply-resume"]));

  const withOfflinePersisted = evaluateOperationalQualification({
    db,
    buildIdentity: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
  });
  const msgWithOfflinePersisted = withOfflinePersisted.items.find((i) => i.kind === "agent_message_round_trip")!;
  assert.equal(msgWithOfflinePersisted.required, true, "persisted offline native-reply-resume agent must keep requirement intact");
  assert.equal(msgWithOfflinePersisted.state, "missing");
  assert.equal(msgWithOfflinePersisted.availableToExecute, false);

  // Clean up offline row for the next test
  db.sqlite.prepare("delete from agent_registry where id = ?").run("agent-offline-resume");

  // 3. Seed current strict operational receipts for all 5 default required kinds -> qualified: true.
  const store = new RuntimeQualificationReceiptStore(db.db);
  const webuiSubject = readCurrentWebUiSubjectMaterial(db.sqlite, {
    buildId: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
  });
  store.record({
    kind: "webui_round_trip",
    buildId: "build-op-1",
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-op-1",
    subjectFingerprint: deriveWebUiSubjectFingerprint(webuiSubject),
    status: "passed",
    evidence: {
      authenticatedSettlement: true,
      protocols: {
        "kontrol.webui-agent-message.v1": { settled: true },
        "kontrol.review-browser-prompt.v1": { settled: true },
        "kontrol.webui-supervisor-decision.v1": { settled: true },
      },
    },
  });
  store.record({
    kind: "workspace_app_human_control",
    buildId: "build-op-1",
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-op-1",
    subjectFingerprint: deriveApprovalSubjectFingerprint({ buildId: "build-op-1", toolSurfaceVersion: "surface-op-1" }),
    status: "passed",
    evidence: {
      webuiAutomation: false,
      approveOnce: { operationConsequenceVerified: true, sawPresented: true, sawAcknowledged: true, decisionCommittedAt: "2026-11-22T10:00:00.000Z" },
      deny: { operationConsequenceVerified: true, sawPresented: true, sawAcknowledged: true, decisionCommittedAt: "2026-11-22T10:01:00.000Z" },
    },
  });
  store.record({
    kind: "reviewed_task_real_agent",
    buildId: "build-op-1",
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-op-1",
    subjectFingerprint: deriveAgentSubjectFingerprint("reviewed_task_real_agent", { buildId: "build-op-1" }),
    status: "passed",
    evidence: {
      firstSubmissionId: "sub-1",
      secondSubmissionId: "sub-2",
      reviewVerdicts: ["changes_requested", "approve"],
      executionIdentitySha256: validHashA,
      identitySource: "dispatch_attempt",
      executionIdentitySource: "peer_acceptance",
      fixtureVerification: { passed: true },
    },
  });
  store.record({
    kind: "worker_cancellation",
    buildId: "build-op-1",
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-op-1",
    subjectFingerprint: deriveAgentSubjectFingerprint("worker_cancellation", { buildId: "build-op-1" }),
    status: "passed",
    evidence: {
      observedStates: ["in_progress", "cancelled"],
      leaseReleased: true,
      remoteTerminationConfirmed: true,
      staleAttemptRejected: true,
      executionIdentitySha256: validHashA,
    },
  });
  store.record({
    kind: "worker_handoff",
    buildId: "build-op-1",
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-op-1",
    subjectFingerprint: deriveAgentSubjectFingerprint("worker_handoff", { buildId: "build-op-1" }),
    status: "passed",
    evidence: {
      sourceAgentId: "agent-src",
      destinationAgentId: "agent-dst",
      sourceExecutionIdentitySha256: validHashA,
      destinationExecutionIdentitySha256: validHashB,
      committed: true,
      contextPacketShaVerified: true,
      staleSourceRejected: true,
      destinationSubmissionId: "sub-dst-2",
    },
  });
  store.record({
    kind: "native_surface_round_trip",
    buildId: "build-op-1",
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-op-1",
    subjectFingerprint: deriveNativeSurfaceSubjectFingerprint({ buildId: "build-op-1", toolSurfaceVersion: "surface-op-1" }),
    status: "passed",
    evidence: {
      capabilityNegotiated: true,
      protocolVersion: 1,
      adapterEventProjected: true,
      agentId: "agent-1",
      agentIdentityAuthoritative: true,
      sanitizationVerified: true,
      approvalLifecycle: {
        approvalId: "apr-1",
        sawPresented: true,
        sawAcknowledged: true,
        decisionCommitted: true,
      },
      hostReplyAccepted: true,
      hostReplyDelivered: true,
      hostReplyAcknowledged: true,
      replyId: "rep-1",
      replyMessageId: "msg-1",
      acknowledgedRunId: "run-1",
      acknowledgedAttempt: 1,
      acknowledgedAt: "2026-11-22T10:02:00.000Z",
      nonNativeClientIsolated: true,
      cursorReplayRecovered: true,
    },
  });

  const qualifiedStatus = evaluateOperationalQualification({
    db,
    buildIdentity: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
  });
  assert.equal(qualifiedStatus.qualified, true, "all capability-independent required kinds qualified must report qualified=true");
  for (const item of qualifiedStatus.items.filter((i) => i.required)) {
    assert.equal(item.state, "qualified");
    assert.ok(item.receiptId);
  }

  // 4. Different buildId turns prior receipts STALE.
  const staleStatus = evaluateOperationalQualification({
    db,
    buildIdentity: "build-op-2",
    toolSurfaceVersion: "surface-op-1",
  });
  assert.equal(staleStatus.qualified, false);
  assert.equal(staleStatus.items.find((i) => i.kind === "webui_round_trip")?.state, "stale");

  // 5. P1 #7/#8: Provider-scoped WebUI subject fingerprint and review_browser_provider_auth
  //    ensure ChatGPT and Gemini never share receipts or auth revisions on one Chromium profile.
  const nowIso = new Date().toISOString();
  db.sqlite.prepare(`
    insert into review_browser_profiles (id, owner_principal_id, browser_engine, mode, status, auth_state, auth_revision, generation, created_at, updated_at)
    values ('prof-multi', 'owner-1', 'chromium', 'headed', 'ready', 'authenticated', 2, 1, ?, ?)
  `).run(nowIso, nowIso);
  db.sqlite.prepare(`
    insert into review_browser_provider_auth (profile_id, provider, auth_state, auth_revision, account_identity_assurance, created_at, updated_at)
    values ('prof-multi', 'chatgpt', 'authenticated', 2, 'verified', ?, ?),
           ('prof-multi', 'gemini', 'authenticated', 7, 'verified', ?, ?)
  `).run(nowIso, nowIso, nowIso, nowIso);
  const chatgptSubject = readCurrentWebUiSubjectMaterial(db.sqlite, {
    buildId: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
    configuredProfileId: "prof-multi",
    provider: "chatgpt",
  });
  const geminiSubject = readCurrentWebUiSubjectMaterial(db.sqlite, {
    buildId: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
    configuredProfileId: "prof-multi",
    provider: "gemini",
  });
  assert.equal(chatgptSubject.provider, "chatgpt");
  assert.equal(chatgptSubject.browserAuthRevision, "2");
  assert.equal(geminiSubject.provider, "gemini");
  assert.equal(geminiSubject.browserAuthRevision, "7");
  assert.notEqual(
    deriveWebUiSubjectFingerprint(chatgptSubject),
    deriveWebUiSubjectFingerprint(geminiSubject),
    "ChatGPT and Gemini must produce distinct WebUI qualification subject fingerprints",
  );
  const geminiStatus = evaluateOperationalQualification({
    db,
    buildIdentity: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
    configuredProfileId: "prof-multi",
    webuiProvider: "gemini",
  });
  assert.equal(
    geminiStatus.items.find((i) => i.kind === "webui_round_trip")?.state,
    "stale",
    "a ChatGPT WebUI receipt must never qualify Gemini",
  );

  // 6. P2 #14: Binding-first WebUI subject resolution: when configuredProfileId is omitted
  //    and a newer profile exists for Gemini, resolving ChatGPT for a workspaceSessionId
  //    must follow workspaceSession -> workspaceProjectId -> binding(provider='chatgpt') -> browserProfileId
  //    rather than picking the most recently updated browser profile.
  const laterIso = new Date(Date.now() + 10_000).toISOString();
  db.sqlite.prepare(`
    insert into workspace_projects (id, canonical_root, created_at, last_used_at)
    values ('wproj-bind-first', '/tmp/bind-first', ?, ?)
  `).run(nowIso, nowIso);
  db.sqlite.prepare(`
    insert into workspace_sessions (id, project_id, root, mode, status, created_at, last_used_at)
    values ('ws-bind-first', 'wproj-bind-first', '/tmp/bind-first', 'checkout', 'active', ?, ?)
  `).run(nowIso, nowIso);
  db.sqlite.prepare(`
    insert into review_browser_profiles (id, owner_principal_id, browser_engine, mode, status, auth_state, auth_revision, generation, created_at, updated_at)
    values ('prof-newer-gemini', 'owner-1', 'chromium', 'headed', 'ready', 'authenticated', 1, 1, ?, ?)
  `).run(laterIso, laterIso);
  db.sqlite.prepare(`
    insert into review_browser_provider_auth (profile_id, provider, auth_state, auth_revision, account_identity_assurance, created_at, updated_at)
    values ('prof-newer-gemini', 'gemini', 'authenticated', 9, 'verified', ?, ?)
  `).run(laterIso, laterIso);
  db.sqlite.prepare(`
    insert into webui_project_bindings (
      id, workspace_project_id, browser_profile_id, provider, webui_project_key, webui_project_url,
      context_policy_version, context_policy_sha256, memory_mode, context_isolation_assurance,
      sharing_status, verified_auth_revision, status, revision, created_at, updated_at
    ) values (
      'bind-chatgpt-prof-multi', 'wproj-bind-first', 'prof-multi', 'chatgpt', 'g-p-cg1', 'https://chatgpt.com/g/g-p-cg1/project',
      1, 'ctx-sha-cg1', 'project_only', 'verified', 'private', 2, 'active', 3, ?, ?
    ), (
      'bind-gemini-prof-newer', 'wproj-bind-first', 'prof-newer-gemini', 'gemini', 'gem-proj-1', 'https://gemini.google.com/gem/1',
      1, 'ctx-sha-gem1', 'project_only', 'verified', 'private', 9, 'active', 1, ?, ?
    )
  `).run(nowIso, nowIso, laterIso, laterIso);

  const resolvedChatGpt = readCurrentWebUiSubjectMaterial(db.sqlite, {
    buildId: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
    provider: "chatgpt",
    workspaceSessionId: "ws-bind-first",
  });
  assert.equal(resolvedChatGpt.webuiProjectBindingId, "bind-chatgpt-prof-multi");
  assert.equal(resolvedChatGpt.browserProfileId, "prof-multi", "must resolve profile from exact provider binding, not newer unrelated profile");
  assert.equal(resolvedChatGpt.browserAuthRevision, "2");

  // 7. K-148-001: Single QualificationContext produces byte-identical subject material
  //    across CLI/MCP/Workspace App AND exposes field-level mismatch diagnostics!
  const sharedServerCfg = {
    deploymentProfile: "workspace_only" as const,
    webuiBrowserProfileId: "prof-multi",
    webuiSettlementMode: "delivery_scoped_client" as const,
    webuiReturnPathPrincipalId: "tunnel-reviewer",
    webuiConnectorIdentity: "tunnel-reviewer",
  };
  const ctxA = resolveQualificationContext({ serverConfig: sharedServerCfg, env: {} });
  const ctxB = resolveQualificationContext({ serverConfig: sharedServerCfg, env: {} });
  const statusA = evaluateOperationalQualification({
    db,
    buildIdentity: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
    ...ctxA,
  });
  const statusB = evaluateOperationalQualification({
    db,
    buildIdentity: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
    ...ctxB,
  });
  assert.deepEqual(
    statusA.items.map((i) => ({ kind: i.kind, fp: i.expectedSubjectFingerprint, mat: i.subjectMaterial })),
    statusB.items.map((i) => ({ kind: i.kind, fp: i.expectedSubjectFingerprint, mat: i.subjectMaterial })),
    "K-148-001: identical effective inputs MUST produce byte-identical subject material across entry points",
  );
  // Field-level mismatch diagnostics when buildId changes
  const staleBuildStatus = evaluateOperationalQualification({
    db,
    buildIdentity: "build-op-2",
    toolSurfaceVersion: "surface-op-1",
    ...ctxA,
  });
  const staleCancel = staleBuildStatus.items.find((i) => i.kind === "worker_cancellation");
  assert.equal(staleCancel?.state, "stale");
  assert.ok(
    staleCancel?.mismatchedFields?.some((m) => m.field === "buildId" && m.expected === "build-op-2"),
    `K-148-001: stale receipt MUST expose field-level mismatch diagnostics, got ${JSON.stringify(staleCancel)}`,
  );

  // 8. K-149-008: Same-build worker_cancellation staleness after adapter restart
  //    MUST pinpoint exact `runtimeGeneration` drift in mismatchedFields AND expose subjectMaterial!
  const reg = createAgentRegistryManager(db);
  try {
    const registered = reg.register({
      name: "hermes-agent",
      url: "http://127.0.0.1:4301",
      role: "agent",
      capabilities: ["code-edit"],
      runtimeMetadata: {
        adapterGeneration: "gen-1",
        runtimeGeneration: "rt-restarted-2",
        provider: "openai",
        model: "gpt-5",
        providerConfigSha256: "cfg-1",
      },
    });
    const oldCancelFp = deriveAgentSubjectFingerprint("worker_cancellation", {
      buildId: "build-op-1",
      agentId: registered.id,
      agentGeneration: "gen-1",
      runtimeGeneration: "rt-old-1",
      provider: "openai",
      model: "gpt-5",
      providerConfigSha256: "cfg-1",
    });
    store.record({
      kind: "worker_cancellation",
      buildId: "build-op-1",
      serverVersion: "1.0.0",
      toolSurfaceVersion: "surface-op-1",
      subjectFingerprint: oldCancelFp,
      status: "passed",
      agentId: registered.id,
      agentName: "hermes-agent",
      agentGeneration: "gen-1",
      provider: "openai",
      model: "gpt-5",
      providerConfigSha256: "cfg-1",
      evidence: {
        observedStates: ["in_progress", "cancelled"],
        leaseReleased: true,
        remoteTerminationConfirmed: true,
        staleAttemptRejected: true,
        executionIdentitySha256: "c".repeat(64),
        execution: {
          agentId: registered.id,
          adapterGeneration: "gen-1",
          runtimeGeneration: "rt-old-1",
          provider: "openai",
          model: "gpt-5",
          providerConfigSha256: "cfg-1",
        },
      },
    });
    const sameBuildDriftStatus = evaluateOperationalQualification({
      db,
      buildIdentity: "build-op-1",
      toolSurfaceVersion: "surface-op-1",
      targetAgentName: "hermes-agent",
      ...ctxA,
    });
    const driftCancel = sameBuildDriftStatus.items.find((i) => i.kind === "worker_cancellation");
    assert.equal(driftCancel?.state, "stale", "K-149-008: adapter runtimeGeneration restart on same build MUST mark receipt stale");
    assert.equal(driftCancel?.subjectMaterial?.runtimeGeneration, "rt-restarted-2", "K-149-008: non-WebUI items must expose canonical subjectMaterial");
    assert.ok(
      driftCancel?.mismatchedFields?.some((m) => m.field === "runtimeGeneration" && m.expected === "rt-restarted-2" && m.actual === "rt-old-1"),
      `K-149-008: same-build staleness MUST diagnose runtimeGeneration drift, got ${JSON.stringify(driftCancel)}`,
    );
  } finally {
    reg.close();
  }

  // 9. K-149-009: Real cross-entry-point WebUI subject parity (CLI evaluateOperationalQualification
  //    vs MCP readCurrentWebUiSubjectMaterial/deriveWebUiSubjectFingerprint on the exact same DB).
  const cliWebUi = statusA.items.find((i) => i.kind === "webui_round_trip")!;
  const mcpRaw = readCurrentWebUiSubjectMaterial(db.sqlite, {
    buildId: "build-op-1",
    toolSurfaceVersion: "surface-op-1",
    provider: ctxA.webuiProvider,
    settlementMode: ctxA.webuiSettlementMode,
    returnPathPrincipalId: ctxA.webuiReturnPathPrincipalId,
    connectorIdentity: ctxA.webuiConnectorIdentity,
    configuredProfileId: ctxA.configuredProfileId,
  });
  assert.equal(cliWebUi.expectedSubjectFingerprint, deriveWebUiSubjectFingerprint(mcpRaw), "K-149-009: CLI and MCP WebUI fingerprints must match byte-for-byte");
  assert.deepEqual(cliWebUi.subjectMaterial, normalizeWebUiSubjectMaterial(mcpRaw), "K-149-009: CLI and MCP WebUI subjectMaterial must match");

  // 10. K-149-006: Monotonic QualificationRunBudget enforces bounded phase & call timeouts across phases
  let fakeClock = 1_000;
  const budget = createQualificationRunBudget(
    resolveQualificationDeadlinePolicy(
      ["--timeout-ms", "15000", "--settlement-timeout-ms", "10000", "--absolute-timeout-ms", "20000"],
      { KONTROL_QUALIFY_CLEANUP_TIMEOUT_MS: "5000" },
    ),
    () => fakeClock,
  );
  // absolute = max(execution + review + cleanup, requested) = 30_000
  assert.equal(budget.remainingMs(), 30_000);
  assert.equal(budget.phaseDeadlineMs("execution"), 16_000);
  fakeClock = 30_000;
  assert.equal(budget.remainingMs(), 1_000);
  assert.equal(budget.callTimeoutMs(60_000), 1_000, "K-149-006: call timeout must clamp to remaining absolute budget");
  fakeClock = 31_001;
  assert.throws(() => budget.assertNotExpired("review"), /absolute deadline.*exhausted/i);

  // 11. K-149-007: Typed stale-cancellation fence classifier rejects generic auth/malformed/5xx and accepts specific cancellation rejections
  assert.equal(classifyStaleCancellationProbeOutcome({ isError: true, text: "401 invalid_signature" }).accepted, false);
  assert.equal(classifyStaleCancellationProbeOutcome({ isError: true, text: "MCP -32602 invalid_params" }).accepted, false);
  assert.equal(classifyStaleCancellationProbeOutcome({ isError: true, text: "503 Service Unavailable ECONNREFUSED" }).accepted, false);
  const specificOk = classifyStaleCancellationProbeOutcome({ isError: true, text: "worker_session_cancelled: work session is cancelled", httpStatus: 403 });
  assert.equal(specificOk.accepted, true);
  // Server demotes a fenced worker token to client: role error is accepted ONLY with the server's own fence event.
  const roleMsg = "Forbidden: post_agent_message requires a different role (current: client).";
  assert.equal(classifyStaleCancellationProbeOutcome({ isError: true, text: roleMsg }).accepted, false, "role error without server fence event must not qualify");
  const fenced = classifyStaleCancellationProbeOutcome({ isError: true, text: roleMsg, serverFenceEventObserved: true });
  assert.equal(fenced.accepted, true);
  if (fenced.accepted) assert.equal(fenced.rejectionCode, "worker_attempt_token_fenced");
  if (specificOk.accepted) assert.equal(specificOk.rejectionCode, "worker_session_cancelled");
  const supersededOk = classifyStaleCancellationProbeOutcome({
    isError: true,
    text: 'Error POSTing to endpoint: {"jsonrpc":"2.0","error":{"code":-32001,"message":"Unauthorized: worker credential rejected (worker_attempt_superseded)."},"id":0}',
    httpStatus: 401,
  });
  assert.equal(supersededOk.accepted, true, "server worker_attempt_superseded rejection must classify as stale_worker_attempt");
  if (supersededOk.accepted) assert.equal(supersededOk.rejectionCode, "stale_worker_attempt");

  // 10. K-REV-082: Separate ordinary worker messaging/sync-reply availability from sleeping-worker reply resumption.
  const msgDir = mkdtempSync(join(tmpdir(), "kontrol-krev082-"));
  const msgDb = openDatabase(msgDir);
  const msgReg = createAgentRegistryManager(msgDb);
  try {
    // Worker with only read-only capability is NOT available for agent_message_round_trip
    msgReg.register({
      name: "readonly-worker",
      url: "http://127.0.0.1:4901",
      role: "agent",
      capabilities: ["file-read"],
    });
    const readonlyEval = evaluateOperationalQualification({
      db: msgDb,
      buildIdentity: "build-krev082",
      toolSurfaceVersion: "1.0.4+test",
      deploymentProfile: "native_orchestration",
    });
    assert.equal(
      readonlyEval.items.find((i) => i.kind === "agent_message_round_trip")?.availableToExecute,
      false,
      "read-only worker without messaging capability must not be marked availableToExecute",
    );

    // Worker with worker-messaging + sync-reply (NO native-reply-resume) IS available for ordinary messaging
    msgReg.register({
      name: "sync-msg-worker",
      url: "http://127.0.0.1:4902",
      role: "agent",
      capabilities: ["worker-messaging", "sync-reply"],
    });
    const ordinaryEval = evaluateOperationalQualification({
      db: msgDb,
      buildIdentity: "build-krev082",
      toolSurfaceVersion: "1.0.4+test",
      deploymentProfile: "native_orchestration",
    });
    assert.equal(
      ordinaryEval.items.find((i) => i.kind === "agent_message_round_trip")?.availableToExecute,
      true,
      "worker advertising worker-messaging + sync-reply must be availableToExecute for ordinary agent_message_round_trip",
    );

    // When sleeping-worker resumption (native-reply-resume) IS explicitly required, sync-only worker is NOT sufficient
    const sleepingEval = evaluateOperationalQualification({
      db: msgDb,
      buildIdentity: "build-krev082",
      toolSurfaceVersion: "1.0.4+test",
      deploymentProfile: "native_orchestration",
      requiredCapabilities: ["native-reply-resume"],
    });
    assert.equal(
      sleepingEval.items.find((i) => i.kind === "agent_message_round_trip")?.availableToExecute,
      false,
      "when native-reply-resume is explicitly required, a sync-only worker must not satisfy availability",
    );
  } finally {
    msgReg.close();
    msgDb.close();
    rmSync(msgDir, { recursive: true, force: true });
  }
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log("operational-status.test.ts: all assertions passed");
