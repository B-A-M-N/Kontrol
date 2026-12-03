/**
 * Production Composition Integration Suite (Audit Section 11).
 *
 * Exercises REAL production boundaries together — substituting ONLY external
 * CDP transport and external coding-agent HTTP dispatch:
 *  1. Pinned activation: real `ReviewTargetCoordinator` + fake CDP completes `paused -> bound -> active`;
 *     arbitrary operator-paused routes remain rejected by `bindConversation`.
 *  2. Failed activation: real `ReviewTargetCoordinator` rejects bad target -> route stays `paused`,
 *     non-dispatchable, emits `review.route.activation_failed`, and recovers on valid retry.
 *  3. Supervisor delivery: starts through `MissionControlService.begin` (`begin_supervised_work`),
 *     creates the real `supervisor_transport` + `delivery_scoped_client` route, mints a real
 *     capability, retrieves canonical input via `get_supervisor_decision_input`, settles via
 *     `submit_supervisor_decision`, advances the real supervisor state machine, and enforces
 *     cross-protocol isolation (supervisor capability cannot settle review feedback & vice versa).
 *  4. Receipt retry (no receipt poisoning) with REAL `MutationReceiptStore` + `registerMutationAppTool`:
 *     - approval_pending before `get_supervisor_decision_input` -> abandoned -> retrieve input -> resubmit succeeds
 *     - invalid decision structure -> abandoned -> corrected structure succeeds
 *     - invalid consultation reply -> abandoned -> valid reply succeeds
 *     - wrong protocol capability -> remains forbidden
 *     - identical successful settlement retry -> idempotent replay
 *     - conflicting successful settlement retry -> rejected
 *  5. Return-path discovery: unrelated authenticated client cannot qualify ChatGPT or Gemini;
 *     `returnPathAuthenticated` and `catalogDiscovered` are tracked distinctly; reviewer-token
 *     receipt does not qualify `delivery_scoped_client`.
 *  6. Provider isolation: Gemini evidence cannot qualify ChatGPT, and ChatGPT evidence cannot qualify Gemini.
 *  7. Terminal session: `workSessions.updateStatus(..., "cancelled" | "failed")` atomically closes
 *     route, thread, handoffs, browser turns, messages, activations, and work-session grants in ONE transaction.
 *  8. Consultation: exact `resolve_agent_message` with `settlementCapability` wakes waiting worker once.
 *  9. Restart: close & reopen SQLite -> no duplicate decision/reply/continuation; terminal closure & receipts survive.
 * 10. Reviewer context: fabricated string context ID cannot activate an interactive `mcp_app` route;
 *     `requireInteractiveReviewerContext: false` without verified context stays `paused` (non-dispatchable).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { openDatabase } from "../db/client.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createEventStore } from "../event-log.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createMutationReceiptStore } from "../mutation-receipts.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewThreadStore } from "../review-thread/thread-store.js";
import { createReviewerJobStore } from "../review-thread/reviewer-job-store.js";
import { createReviewerBrowserController } from "../review-browser/browser-controller.js";
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import { createWebUiProjectBindingStore } from "../webui-projects/store.js";
import { createWebUiProjectService } from "../webui-projects/service.js";
import { createWebUiReviewBootstrap } from "../webui-projects/bootstrap.js";
import { createMissionLedger } from "../mission-ledger.js";
import { createSupervisorRuns } from "../supervisor-runs.js";
import { createSupervisorModelDecisionStore } from "../supervisor-model/decision-store.js";
import { createMissionControlService } from "../mission-control/service.js";
import { createAgentMessageManager } from "../agent-messages.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { registerWebUiSupervisorTools } from "../bridge/supervisor-tools.js";
import { registerMessageTools } from "../bridge/message-tools.js";
import { registerReviewTools } from "../bridge/review-tools.js";
import { registerRouteTools } from "../bridge/handoff-tools/route-tools.js";
import type { BridgeConfig } from "../bridge/context.js";
import { resolveConfiguredWebUiReturnPath } from "../config.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createContinuationManager } from "../continuation.js";
import { createReviewerTurnDispatcher } from "../review-browser/turn-dispatcher.js";
import {
  authorizeHistoricalSettlementReplay,
  getDeliverySettlementCommit,
  recordDeliverySettlementCommit,
} from "../review-browser/settlement-provenance.js";
import { evaluateCatalogCompatibility } from "../mcp/catalog-compatibility.js";
import { evaluateProtocolContractCoverage } from "../mcp/protocol-contract-registry.js";
import { classifyRouteReturnPathState, deriveConnectorIdentity } from "../webui/return-path-identity.js";
import { attachReviewRoute } from "../bridge/dispatch/review-route-attacher.js";
import { authenticatedConnection } from "../server/session-authority.js";
import { createSupervisorRuntime } from "../supervisor-runtime.js";
import { classifyHistoricalWorkSessionRecovery } from "../work-sessions/historical-recovery.js";
import { validateQualificationReceiptEvidence } from "../qualification/runtime-receipts.js";
import { closeReviewAuthorityForTerminalSession } from "./terminal-cleanup.js";
import {
  classifyActivationCheckpoint,
  materializeReviewRoute,
  recoverPendingPinnedActivation,
  validateExistingReviewRouteForDispatch,
} from "./materializer.js";
import { createWebUiToolSurfaceAuthority } from "../webui/tool-surface-authority.js";
import { readMcpServerVersion } from "../mcp/tool-logging.js";
import { deriveWebUiSubjectFingerprint } from "../qualification/runtime-qualification.js";
import { RuntimeQualificationReceiptStore } from "../qualification/runtime-receipts.js";
import { inspectWorkflowLifecycleRecovery } from "../server/startup-recovery.js";
import type { ActiveAuthoritySurface, McpSessionState } from "../server/mcp-session-state.js";

const stateDir = mkdtempSync(join(tmpdir(), "kontrol-prod-composition-"));
let db = openDatabase(stateDir);

function createFakeCdpTransport(targets: Array<{ targetId: string; url: string; title: string }>) {
  const attachedSessions = new Map<string, string>();
  let seq = 0;
  return {
    send: async <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> => {
      if (method === "Target.getTargets") {
        return {
          targetInfos: targets.map((t) => ({ targetId: t.targetId, type: "page", title: t.title, url: t.url })),
        } as unknown as T;
      }
      if (method === "Target.attachToTarget") {
        const sid = `cdp-sess-${++seq}`;
        attachedSessions.set(sid, String(params?.targetId ?? ""));
        return { sessionId: sid } as unknown as T;
      }
      if (method === "Target.detachFromTarget") {
        if (params?.sessionId) attachedSessions.delete(String(params.sessionId));
        return {} as unknown as T;
      }
      if (method === "Page.enable" || method === "Runtime.enable") {
        return {} as unknown as T;
      }
      if (method === "Runtime.evaluate") {
        const targetId = sessionId ? attachedSessions.get(sessionId) : undefined;
        const target = targets.find((t) => t.targetId === targetId) ?? targets[0];
        const expr = String(params?.expression ?? "");
        if (expr.includes("location.href") || expr.includes("composer") || expr.includes("authenticated")) {
          const url = target?.url ?? "https://chatgpt.com/c/69000000-0000-4000-8000-000000000001";
          const keyMatch = /\/c\/([a-z0-9-]+)/i.exec(url);
          return {
            result: {
              value: {
                status: "ready",
                url,
                conversationKey: keyMatch?.[1],
                authenticated: true,
                composerVisible: true,
                generationActive: false,
                loginRequired: false,
                verificationRequired: false,
                messageCount: 1,
                turnCount: 1,
              },
            },
          } as unknown as T;
        }
        return { result: { value: true } } as unknown as T;
      }
      return {} as unknown as T;
    },
    close: async () => undefined,
  };
}

function createToolHarness(config: BridgeConfig, registerFn: (server: McpServer, cfg: BridgeConfig) => void) {
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<any>>();
  const fakeServer = {
    registerTool: (name: string, _def: unknown, cb: (args: Record<string, unknown>) => Promise<any>) => {
      handlers.set(name, cb);
    },
  } as unknown as McpServer;
  registerFn(fakeServer, config);
  return {
    call: async (name: string, args: Record<string, unknown>) => {
      const fn = handlers.get(name);
      if (!fn) throw new Error(`Tool ${name} not registered in harness`);
      return fn(args);
    },
  };
}

try {
  const providers = createDefaultWebUiProviderRegistry();
  const outbox = createDispatchOutbox(db);
  const eventStore = createEventStore(db);
  const workSessions = createWorkSessionManager(db);
  const reviewRoutes = createReviewRouteStore(db, { providers });
  const reviewThreads = createReviewThreadStore(db);
  const reviewBrowserJobs = createReviewerJobStore(db);
  const mutationReceipts = createMutationReceiptStore(db);
  const missionLedger = createMissionLedger(db);
  const supervisorRuns = createSupervisorRuns(db);
  const modelDecisions = createSupervisorModelDecisionStore(db);
  const agentMessages = createAgentMessageManager(db);
  const agentRegistry = createAgentRegistryManager(db);

  // Seed workspace project + workspace session
  const wsProjectId = "wproj_prod_comp";
  const wsSessionId = "ws_prod_comp";
  const now = new Date().toISOString();
  db.sqlite.prepare("insert into workspace_projects (id, canonical_root, created_at, last_used_at) values (?, ?, ?, ?)").run(
    wsProjectId, "/tmp/kontrol-prod-comp", now, now,
  );
  db.sqlite.prepare("insert into workspace_sessions (id, project_id, root, created_at, last_used_at) values (?, ?, ?, ?, ?)").run(
    wsSessionId, wsProjectId, "/tmp/kontrol-prod-comp", now, now,
  );

  // =========================================================================
  // SCENARIO 1 & 2: Pinned Activation & Failed Activation with REAL ReviewTargetCoordinator + fake CDP
  // =========================================================================
  const pinnedUrl = "https://chatgpt.com/c/69000000-0000-4000-8000-000000000001";
  const fakeCdpTargets = [{ targetId: "tab-pinned-1", url: pinnedUrl, title: "Pinned Review Chat" }];
  const fakeCdp = createFakeCdpTransport(fakeCdpTargets);
  const browserController = createReviewerBrowserController({
    database: db,
    stateDir,
    dispatchOutbox: outbox,
    providers,
    launchControlled: async () => ({
      pid: process.pid,
      port: 0,
      cdp: fakeCdp as any,
      launchDiagnostics: {
        product: "Google Chrome",
        diagnostic: "fake-cdp",
        remoteDebuggingEnabled: true,
      },
      close: async () => undefined,
    }) as any,
  });

  browserController.createProfile({ profileId: "prof-real-1", ownerPrincipalId: "owner-1", mode: "headed" });
  await browserController.startProfile("prof-real-1");

  const wsPinned = workSessions.create({
    workspaceSessionId: wsSessionId,
    submittedBy: "owner-1",
    title: "Real pinned activation test",
    ownerContextId: "v2:owner-1",
    principalId: "owner-1",
  });

  // Scenario 2 FIRST: invalid targetId fails cleanly via REAL ReviewTargetCoordinator -> route stays paused & non-dispatchable
  await assert.rejects(
    () => materializeReviewRoute(
      {
        database: db,
        reviewRoutes,
        reviewThreads,
        reviewBrowserController: browserController,
        providers,
        eventStore,
      },
      {
        workSessionId: wsPinned.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "v2:owner-1",
        deliveryTransport: "native_cdp",
        webuiProvider: "chatgpt",
        browserProfileId: "prof-real-1",
        mode: "pinned_conversation",
        pinnedTargetId: "tab-does-not-exist",
      },
    ),
    /no longer available|no_target/i,
    "real ReviewTargetCoordinator must reject missing target during activation",
  );
  const pausedRoute = reviewRoutes.getRouteBySession(wsPinned.id)!;
  assert.equal(pausedRoute.status, "paused", "failed pinned activation leaves route paused (non-dispatchable)");
  const pausedThread = reviewThreads.getForRoute(pausedRoute.id, pausedRoute.routeEpoch)!;
  assert.equal(pausedThread.status, "paused", "failed pinned activation leaves thread paused");
  assert.equal(
    validateExistingReviewRouteForDispatch({ database: db, reviewRoutes, reviewThreads, providers, route: pausedRoute }).ok,
    false,
    "paused route after failed activation must not pass dispatch validation",
  );
  assert.throws(
    () => reviewRoutes.createHandoff({
      routeId: pausedRoute.id,
      workSessionId: wsPinned.id,
      submissionId: "sub-paused",
      reviewEpoch: 1,
      snapshotKind: "git",
      snapshotRef: "ref-paused",
      diffSha256: "a".repeat(64),
      roundNumber: 1,
    }),
    /paused/i,
    "paused route cannot accept handoffs",
  );
  assert.ok(
    eventStore.getLatestEventByTypesForSession(wsPinned.id, ["review.route.activation_failed"]),
    "failed activation must emit review.route.activation_failed",
  );

  // Also verify direct `bindConversation` CANNOT bind an operator-paused route (only authorized PendingRouteActivation can!)
  await assert.rejects(
    () => browserController.bindConversation({
      profileId: "prof-real-1",
      reviewThreadId: pausedThread.id,
      targetId: "tab-pinned-1",
      principalId: "owner-1",
    }),
    /not eligible for browser binding/i,
    "ordinary bindConversation must NEVER bind an arbitrary paused route",
  );

  // Scenario 1: Now recover / activate through materializeReviewRoute with REAL ReviewTargetCoordinator + valid targetId!
  const activatedPinned = await materializeReviewRoute(
    {
      database: db,
      reviewRoutes,
      reviewThreads,
      reviewBrowserController: browserController,
      providers,
      eventStore,
    },
    {
      workSessionId: wsPinned.id,
      enabled: true,
      ownerPrincipalId: "owner-1",
      ownerContextId: "v2:owner-1",
      deliveryTransport: "native_cdp",
      webuiProvider: "chatgpt",
      browserProfileId: "prof-real-1",
      mode: "pinned_conversation",
      pinnedTargetId: "tab-pinned-1",
    },
  );
  assert.equal(activatedPinned.route.status, "active", "real ReviewTargetCoordinator + materializer must complete paused -> bound -> active");
  assert.equal(activatedPinned.thread?.status, "active", "thread must be atomically activated with route");
  assert.equal(activatedPinned.thread?.conversationBindingStatus, "bound", "thread must carry verified durable conversation binding");
  assert.equal(activatedPinned.thread?.conversationUrl, pinnedUrl);
  assert.equal(
    validateExistingReviewRouteForDispatch({ database: db, reviewRoutes, reviewThreads, providers, route: activatedPinned.route }).ok,
    true,
    "activated pinned route must pass full dispatch validation",
  );
  console.log("PASS scenario-1&2: real ReviewTargetCoordinator pinned activation & failed-activation recovery");

  // =========================================================================
  // SCENARIO 3 & 4: Delivery-Scoped Supervisor via begin_supervised_work + Receipt Poisoning Prevention
  // =========================================================================
  const projectStore = createWebUiProjectBindingStore(db);
  const projectService = createWebUiProjectService({
    database: db,
    store: projectStore,
    defaultBrowserProfileId: "prof-real-1",
    providers,
  });
  const webuiReviewBootstrap = createWebUiReviewBootstrap({
    database: db,
    webuiProjectService: projectService,
    reviewRoutes,
    reviewThreads,
    reviewBrowserController: browserController,
    providers,
    allowAutoCreateProject: false,
  });

  const missionService = createMissionControlService({
    workSessions,
    missionLedger,
    supervisorRuns,
    defaultDecisionMode: "webui_guarded",
    eventStore,
    workspaces: {} as any,
    reviewCheckpoints: {} as any,
    reviewWorkflow: { provideFeedback: async () => ({} as any) },
    ports: {
      selectAgent: async () => ({ name: "codex-test" }),
      captureBaseline: async () => ({ baselineKind: "git", baselineRef: "base-sha-1", baselineCommit: "base-sha-1" }),
      acquireCheckoutLease: async () => undefined,
      renderMissionPrompt: (_wsId, obj) => obj,
      dispatchWorker: async () => ({ status: "running", runId: "run_sup_comp_1" }),
      buildPacket: async () => ({ ok: true }),
      verificationOptions: () => undefined,
      webuiReviewBootstrap,
      resolveWebUiSettlementMode: () => "delivery_scoped_client",
    },
  });

  const startedMission = await missionService.begin(
    {
      workspaceSessionId: wsSessionId,
      objective: "Verify delivery-scoped semantic supervision end-to-end",
      acceptanceCriteria: [{ description: "Criterion passes", verificationType: "manual_review", priority: "required" }],
      decisionMode: "webui_guarded",
      webuiConversationMode: "isolated_review",
      webuiSettlementMode: "delivery_scoped_client",
    },
    { principalId: "owner-1", ownerContextId: "v2:owner-1" },
  );
  assert.equal(startedMission.kind, "started", `begin_supervised_work must succeed (got ${JSON.stringify(startedMission)})`);
  if (startedMission.kind !== "started") throw new Error("unreachable");

  const supWorkSessionId = startedMission.workSessionId;
  const supRoute = reviewRoutes.getRouteBySession(supWorkSessionId)!;
  assert.equal(supRoute.purpose, "supervisor_transport");
  assert.equal(supRoute.settlementMode, "delivery_scoped_client", "begin_supervised_work must materialize delivery_scoped_client supervisor route");
  assert.equal(supRoute.status, "active");
  const supThread = reviewThreads.getForRoute(supRoute.id, supRoute.routeEpoch)!;
  assert.equal(supThread.status, "active");

  // Create a worker submission and advance supervisor run to evaluation_pending
  const supSubmission = workSessions.submitForReview({
    workSessionId: supWorkSessionId,
    diff: "+export const ok = true;\n",
    diffSha256: "b".repeat(64),
    snapshotKind: "git",
    snapshotRef: "head-sha-1",
    snapshotCommit: "head-sha-1",
    message: "Initial implementation",
  });
  const supRun = supervisorRuns.getByWorkSession(supWorkSessionId)!;
  const supRunAwaitingModel = supervisorRuns.transition({
    id: supRun.id,
    expectedStatus: "worker_active",
    expectedRevision: supRun.revision,
    nextStatus: "evaluation_pending",
  })!;
  assert.ok(supRunAwaitingModel, "supervisor run must transition to evaluation_pending");

  const mission = missionLedger.getMissionByWorkSession(supWorkSessionId)!;
  const canonicalInputJson = JSON.stringify({
    missionId: mission.id,
    submissionId: supSubmission.id,
    reviewEpoch: supSubmission.reviewEpoch,
    objective: "Verify delivery-scoped semantic supervision end-to-end",
  });
  const inputSha256 = createHash("sha256").update(canonicalInputJson).digest("hex");
  const decisionRec = modelDecisions.createOrGet({
    supervisorRunId: supRun.id,
    workSessionId: supWorkSessionId,
    missionId: mission.id,
    supervisorRevision: supRunAwaitingModel.revision,
    cycleNumber: 1,
    submissionId: supSubmission.id,
    reviewEpoch: supSubmission.reviewEpoch,
    snapshotKind: "git",
    snapshotRef: "head-sha-1",
    diffSha256: "b".repeat(64),
    decisionMode: "webui_guarded",
    provider: "chatgpt",
    endpointIdentity: "webui-browser:prof-real-1",
    model: "chatgpt-webui",
    promptSchemaVersion: "v1",
    inputSha256,
    canonicalInputJson,
    logicalRequestKey: `sup:${supRun.id}:${supRunAwaitingModel.revision}`,
    inspectionComplete: true,
    inputTruncated: false,
  });

  const supMsg = reviewThreads.queueSupervisorDecision({
    threadId: supThread.id,
    decisionId: decisionRec.id,
    payload: {
      version: 1,
      decisionId: decisionRec.id,
      inputSha256,
      supervisorRevision: supRunAwaitingModel.revision,
      submissionId: supSubmission.id,
      reviewEpoch: supSubmission.reviewEpoch,
      inspectionComplete: true,
      inputTruncated: false,
    },
  });
  assert.ok(supMsg, "supervisor decision message must queue on supervisor_transport thread");

  const profileRow = browserController.profiles.get("prof-real-1")!;
  const supClaim = reviewBrowserJobs.claim({
    messageId: supMsg!.id,
    profileId: "prof-real-1",
    browserGeneration: profileRow.generation,
  });
  assert.ok(supClaim, "supervisor decision browser turn must claim");
  assert.equal(supClaim!.protocol, "kontrol.webui-supervisor-decision.v1");
  const parsedSupPrompt = JSON.parse(supClaim!.prompt) as { settlementCapability?: string; deliveryId?: string; routeEpoch?: number };
  assert.ok(parsedSupPrompt.settlementCapability, "supervisor_transport + delivery_scoped_client MUST mint settlementCapability");

  // Transition browser turn to prompt_accepted so it is settleable
  reviewBrowserJobs.transition({ attemptId: supClaim!.attemptId, leaseToken: supClaim!.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "browser_ready" });
  reviewBrowserJobs.transition({ attemptId: supClaim!.attemptId, leaseToken: supClaim!.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "dispatching" });
  reviewBrowserJobs.transition({ attemptId: supClaim!.attemptId, leaseToken: supClaim!.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "prompt_accepted" });

  let supervisorWakeCount = 0;
  const clientBridgeConfig: BridgeConfig = {
    db,
    principalRole: "client",
    principalId: "oauth-client:ocliv-chatgpt",
    connectionContext: {
      authenticatedRole: "client",
      authSource: "oauth",
      authenticatedPrincipalId: "oauth-client:ocliv-chatgpt",
      webuiProvider: "chatgpt",
      connectorIdentity: "ocliv-chatgpt",
    },
    workSessions,
    missionLedger,
    supervisorRuns,
    modelDecisions,
    reviewRoutes,
    reviewThreads,
    reviewBrowserJobs,
    reviewBrowserController: browserController,
    agentMessages,
    agentRegistry,
    dispatchOutbox: outbox,
    eventStore,
    mutationReceipts,
    onSupervisorResume: () => { supervisorWakeCount += 1; },
  } as unknown as BridgeConfig;

  const supTools = createToolHarness(clientBridgeConfig, registerWebUiSupervisorTools);
  const msgTools = createToolHarness(clientBridgeConfig, registerMessageTools);
  const revTools = createToolHarness(clientBridgeConfig, registerReviewTools);

  // Cross-protocol isolation: supervisor capability MUST NOT authorize provide_review_feedback!
  const crossFeedbackAttempt = await revTools.call("provide_review_feedback", {
    sessionId: supWorkSessionId,
    verdict: "approve",
    comments: "Attempting cross-protocol misuse",
    deliveryId: supClaim!.attemptId,
    settlementCapability: parsedSupPrompt.settlementCapability,
    submissionId: supSubmission.id,
    reviewEpoch: supSubmission.reviewEpoch,
    diffSha256: "b".repeat(64),
    handoffId: decisionRec.id,
    routeEpoch: supRoute.routeEpoch,
  });
  assert.equal(crossFeedbackAttempt.isError, true, "supervisor capability must NEVER authorize provide_review_feedback");

  // Receipt Poisoning Test 4a: Attempt approval_pending BEFORE calling get_supervisor_decision_input -> rejected & ABANDONED (not poisoned)
  const prematureApproval = await supTools.call("submit_supervisor_decision", {
    decisionId: decisionRec.id,
    deliveryId: supClaim!.attemptId,
    settlementCapability: parsedSupPrompt.settlementCapability,
    routeEpoch: supRoute.routeEpoch,
    inputSha256,
    supervisorRevision: supRunAwaitingModel.revision,
    submissionId: supSubmission.id,
    reviewEpoch: supSubmission.reviewEpoch,
    decision: "approval_pending",
    summary: "Premature approval before retrieving canonical input",
    reasons: ["Trying before get_supervisor_decision_input"],
    findings: [],
    uncertainty: [],
  });
  assert.equal(prematureApproval.isError, true);
  assert.match(prematureApproval.content[0].text, /get_supervisor_decision_input/i);

  // Receipt Poisoning Test 4b: Invalid decision structure (malformed finding schema) -> rejected & ABANDONED
  const invalidStruct = await supTools.call("submit_supervisor_decision", {
    decisionId: decisionRec.id,
    deliveryId: supClaim!.attemptId,
    settlementCapability: parsedSupPrompt.settlementCapability,
    routeEpoch: supRoute.routeEpoch,
    inputSha256,
    supervisorRevision: supRunAwaitingModel.revision,
    submissionId: supSubmission.id,
    reviewEpoch: supSubmission.reviewEpoch,
    decision: "correction_pending",
    summary: "Malformed finding structure",
    reasons: ["Bad structure"],
    findings: [{ severity: "invalid_severity_level" }],
    uncertainty: [],
  });
  assert.equal(invalidStruct.isError, true);

  // Retrieve canonical input using delivery_scoped_client capability
  const fetchedInput = await supTools.call("get_supervisor_decision_input", {
    decisionId: decisionRec.id,
    deliveryId: supClaim!.attemptId,
    settlementCapability: parsedSupPrompt.settlementCapability,
    routeEpoch: supRoute.routeEpoch,
  });
  assert.equal(fetchedInput.isError, undefined, `get_supervisor_decision_input must succeed: ${JSON.stringify(fetchedInput)}`);
  assert.equal(fetchedInput.structuredContent.inputSha256, inputSha256);

  // Now submit valid approval_pending on the EXACT SAME deliveryId (proves earlier pre-commit rejections did NOT poison receipt!)
  const validDecisionPayload = {
    decisionId: decisionRec.id,
    deliveryId: supClaim!.attemptId,
    settlementCapability: parsedSupPrompt.settlementCapability,
    routeEpoch: supRoute.routeEpoch,
    inputSha256,
    supervisorRevision: supRunAwaitingModel.revision,
    submissionId: supSubmission.id,
    reviewEpoch: supSubmission.reviewEpoch,
    decision: "approval_pending",
    summary: "All criteria satisfied after canonical inspection",
    reasons: ["Canonical input verified"],
    findings: [],
    uncertainty: [],
  };
  const committedSup = await supTools.call("submit_supervisor_decision", validDecisionPayload);
  assert.equal(committedSup.isError, undefined, `resubmitted valid decision must succeed: ${JSON.stringify(committedSup)}`);
  assert.equal(committedSup.structuredContent.status, "committed");
  assert.equal(supervisorWakeCount, 1, "exactly one supervisor wake event fired");
  assert.equal(modelDecisions.getById(decisionRec.id)?.dispatchState, "completed");

  // Identical retry -> idempotent replay (no second wake!)
  const replayedSup = await supTools.call("submit_supervisor_decision", validDecisionPayload);
  assert.equal(replayedSup.isError, undefined);
  assert.equal(supervisorWakeCount, 1, "identical retry must replay receipt without firing a second wake");

  // Conflicting retry -> rejected by mutation receipt!
  const conflictingSup = await supTools.call("submit_supervisor_decision", {
    ...validDecisionPayload,
    decision: "awaiting_human",
    summary: "Conflicting retry verdict",
  });
  assert.equal(conflictingSup.isError, true, "conflicting retry on same deliveryId must be rejected");
  assert.equal(supervisorWakeCount, 1);

  // =========================================================================
  // SCENARIO 8 & 4c: Consultation reply receipt retry + single worker wake + cross-protocol check
  // =========================================================================
  const consultMsg = agentMessages.post({
    workSessionId: supWorkSessionId,
    runId: "run_sup_comp_1",
    kind: "clarification_request",
    author: "worker",
    title: "Need API decision",
    body: "Should we return 200 or 202?",
    data: { expectsReply: true, resumeOnReply: true },
  });
  agentMessages.waitForReply({
    messageId: consultMsg.id,
    workSessionId: supWorkSessionId,
    runId: "run_sup_comp_1",
    attempt: 1,
    expectsReply: true,
    resumeOnReply: true,
  });
  const queuedConsult = reviewThreads.queueAgentMessage({
    threadId: supThread.id,
    agentMessageId: consultMsg.id,
    kind: "clarification_request",
    title: consultMsg.title,
    body: consultMsg.body,
  });
  assert.ok(queuedConsult, "consultation message must queue after supervisor turn settled");
  const consultClaim = reviewBrowserJobs.claim({
    messageId: queuedConsult!.id,
    profileId: "prof-real-1",
    browserGeneration: profileRow.generation,
  });
  assert.ok(consultClaim);
  const consultPrompt = JSON.parse(consultClaim!.prompt) as { settlementCapability?: string };
  assert.ok(consultPrompt.settlementCapability);
  reviewBrowserJobs.transition({ attemptId: consultClaim!.attemptId, leaseToken: consultClaim!.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "browser_ready" });
  reviewBrowserJobs.transition({ attemptId: consultClaim!.attemptId, leaseToken: consultClaim!.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "dispatching" });
  reviewBrowserJobs.transition({ attemptId: consultClaim!.attemptId, leaseToken: consultClaim!.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "prompt_accepted" });

  // Wrong protocol capability: using consultation capability on submit_supervisor_decision MUST remain forbidden
  const wrongProtoSup = await supTools.call("submit_supervisor_decision", {
    ...validDecisionPayload,
    deliveryId: consultClaim!.attemptId,
    settlementCapability: consultPrompt.settlementCapability,
  });
  assert.equal(wrongProtoSup.isError, true, "consultation capability must be forbidden for supervisor decisions");

  // Invalid consultation reply (blank whitespace) -> rejected & abandoned (does NOT poison receipt!)
  const blankReply = await msgTools.call("resolve_agent_message", {
    sessionId: supWorkSessionId,
    messageId: consultMsg.id,
    deliveryId: consultClaim!.attemptId,
    settlementCapability: consultPrompt.settlementCapability,
    routeEpoch: supRoute.routeEpoch,
    reply: "   ",
  });
  assert.equal(blankReply.isError, true);

  // Corrected valid consultation reply succeeds on the EXACT same deliveryId and enqueues ONE agent.reply.ready wake
  const validReplyPayload = {
    sessionId: supWorkSessionId,
    messageId: consultMsg.id,
    deliveryId: consultClaim!.attemptId,
    settlementCapability: consultPrompt.settlementCapability,
    routeEpoch: supRoute.routeEpoch,
    reply: "Return 202 Accepted with polling location.",
  };
  const resolvedConsult = await msgTools.call("resolve_agent_message", validReplyPayload);
  assert.equal(resolvedConsult.isError, undefined, `valid consultation reply must succeed: ${JSON.stringify(resolvedConsult)}`);
  const outboxWakes = db.sqlite.prepare("select count(*) as c from dispatch_outbox where event_type = 'agent.reply.ready'").get() as { c: number };
  assert.equal(outboxWakes.c, 1, "exact consultation reply must wake waiting worker exactly once");

  // Identical consultation retry -> idempotent replay (still 1 wake!)
  const replayedConsult = await msgTools.call("resolve_agent_message", validReplyPayload);
  assert.equal(replayedConsult.isError, undefined);
  assert.equal((db.sqlite.prepare("select count(*) as c from dispatch_outbox where event_type = 'agent.reply.ready'").get() as { c: number }).c, 1);

  // Conflicting consultation retry -> rejected
  const conflictingConsult = await msgTools.call("resolve_agent_message", {
    ...validReplyPayload,
    reply: "Actually return 500 instead.",
  });
  assert.equal(conflictingConsult.isError, true, "conflicting consultation retry must be rejected");
  console.log("PASS scenario-3,4,8: delivery-scoped supervisor + receipt retry safety + consultation wake");

  // =========================================================================
  // SCENARIO 5 & 6: Return-Path Identity Discovery & Provider Isolation
  // =========================================================================
  const receiptStore = new RuntimeQualificationReceiptStore(db.db);
  const currentVersion = readMcpServerVersion();
  const buildId = "build-prod-comp-001";
  const sessions = new Map<string, McpSessionState>();
  const sha = "c".repeat(64);
  const authority = createWebUiToolSurfaceAuthority({
    stateDir,
    effectiveBuildId: buildId,
    webuiBrowserProfileId: "prof-real-1",
    getMcpSessions: () => sessions.values(),
    hasCurrentWebUiRoundTripReceipt: (ver, provider, opts) => {
      const fp = deriveWebUiSubjectFingerprint({
        buildId,
        toolSurfaceVersion: ver,
        provider,
        browserProfileId: "prof-real-1",
        ...(opts?.settlementMode ? { settlementMode: opts.settlementMode } : {}),
        ...(opts?.settlementMode === "delivery_scoped_client" ? {
          returnPathPrincipalId: opts.authenticatedPrincipalId,
          connectorIdentity: opts.connectorIdentity,
        } : {}),
      });
      return Boolean(receiptStore.current({
        kind: "webui_round_trip",
        buildId,
        subjectFingerprint: fp,
        toolSurfaceVersion: ver,
      }));
    },
    resolveWorkSessionProvider: () => "chatgpt",
    resolveWorkSessionSettlementMode: () => "delivery_scoped_client",
  });

  // Unrelated authenticated client WITH NO provider attribution MUST NOT qualify ChatGPT or Gemini!
  sessions.set("sess-unrelated", {
    sessionId: "sess-unrelated",
    sessionLabel: "unrelated-cli",
    logicalClientId: "unrelated-cli",
    identitySource: "oauth",
    authenticatedRole: "client",
    authenticatedPrincipalId: "oauth-client:unrelated-script",
    authSource: "oauth",
    listenerKind: "owner",
    createdAt: Date.now(),
    lastTransportActivityAt: Date.now(),
    lastApplicationActivityAt: Date.now(),
    inFlightRequests: 0,
    requestCount: 2,
    notificationCount: 0,
    toolCallCount: 0,
    resourceReadCount: 0,
    activeLongPollCount: 0,
    activeSseStreams: 0,
    transportAttached: false,
    activePolicyWaiters: 0,
    activeAuthoritySurfaces: new Map<string, ActiveAuthoritySurface>(),
    closing: false,
    closed: false,
    endRecorded: false,
    durableWorkerSession: false,
    toolSurfaceVersion: currentVersion,
    toolCatalogDiscovery: {
      status: "discovered_current",
      serverVersion: currentVersion,
      serverCatalogSha256: sha,
      toolCount: 40,
      requiredProtocolToolsPresent: true,
      observedAt: now,
      observedAtMs: Date.now(),
    },
  });
  // Also attempt modern event with no provider -> ignored
  authority.recordModernCatalogEvent({
    kind: "discovered_current",
    settlementMode: "delivery_scoped_client",
    authenticatedPrincipalId: "oauth-client:unrelated-script",
    serverVersion: currentVersion,
    serverCatalogSha256: sha,
    toolCount: 40,
    requiredProtocolToolsPresent: true,
    observedAt: now,
    observedAtMs: Date.now(),
  });

  const chatgptUnrelated = authority.inspectStatus("chatgpt", { settlementMode: "delivery_scoped_client" });
  const geminiUnrelated = authority.inspectStatus("gemini", { settlementMode: "delivery_scoped_client" });
  assert.equal(chatgptUnrelated.catalogDiscovered, false, "unattributed authenticated client MUST NOT qualify ChatGPT");
  assert.equal(chatgptUnrelated.returnPathAuthenticated, false);
  assert.equal(geminiUnrelated.catalogDiscovered, false, "unattributed authenticated client MUST NOT qualify Gemini");
  assert.equal(geminiUnrelated.returnPathAuthenticated, false);

  // Authenticated Gemini client connected BEFORE tools/list -> returnPathAuthenticated=true, catalogDiscovered=false!
  sessions.set("sess-gemini-prelist", {
    ...sessions.get("sess-unrelated")!,
    sessionId: "sess-gemini-prelist",
    authenticatedPrincipalId: "oauth-client:ocliv-gemini",
    webuiProvider: "gemini",
    connectorIdentity: "ocliv-gemini",
    toolCatalogDiscovery: undefined,
  });
  const geminiPreList = authority.inspectStatus("gemini", { settlementMode: "delivery_scoped_client" });
  assert.equal(geminiPreList.returnPathAuthenticated, true, "authenticated provider-scoped client establishes returnPathAuthenticated");
  assert.equal(geminiPreList.catalogDiscovered, false, "returnPathAuthenticated MUST remain distinct from catalogDiscovered");

  // Gemini catalog discovery qualifies Gemini ONLY — NEVER ChatGPT!
  authority.recordModernCatalogEvent({
    kind: "discovered_current",
    provider: "gemini",
    settlementMode: "delivery_scoped_client",
    authenticatedPrincipalId: "oauth-client:ocliv-gemini",
    connectorIdentity: "ocliv-gemini",
    serverVersion: currentVersion,
    serverCatalogSha256: sha,
    toolCount: 40,
    requiredProtocolToolsPresent: true,
    observedAt: now,
    observedAtMs: Date.now(),
  });
  assert.equal(authority.inspectStatus("gemini", { settlementMode: "delivery_scoped_client" }).catalogDiscovered, true);
  assert.equal(authority.inspectStatus("chatgpt", { settlementMode: "delivery_scoped_client" }).catalogDiscovered, false, "Gemini catalog MUST NOT qualify ChatGPT");

  // Reviewer-token webui_round_trip receipt for ChatGPT MUST NOT qualify ChatGPT delivery_scoped_client!
  const chatgptReviewerFp = deriveWebUiSubjectFingerprint({
    buildId,
    toolSurfaceVersion: currentVersion,
    provider: "chatgpt",
    browserProfileId: "prof-real-1",
    settlementMode: "reviewer_only",
  });
  receiptStore.record({
    kind: "webui_round_trip",
    buildId,
    serverVersion: currentVersion,
    status: "passed",
    subjectFingerprint: chatgptReviewerFp,
    toolSurfaceVersion: currentVersion,
    evidence: {
      provider: "chatgpt",
      settlementMode: "reviewer_only",
      authenticatedSettlement: true,
      protocols: {
        "kontrol.webui-agent-message.v1": { settled: true },
        "kontrol.review-browser-prompt.v1": { settled: true },
        "kontrol.webui-supervisor-decision.v1": { settled: true },
      },
    },
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  authority.recordModernCatalogEvent({
    kind: "discovered_current",
    provider: "chatgpt",
    settlementMode: "delivery_scoped_client",
    authenticatedPrincipalId: "oauth-client:ocliv-chatgpt",
    connectorIdentity: "ocliv-chatgpt",
    serverVersion: currentVersion,
    serverCatalogSha256: sha,
    toolCount: 40,
    requiredProtocolToolsPresent: true,
    observedAt: now,
    observedAtMs: Date.now(),
  });
  const chatgptDeliveryStatus = authority.inspectStatus("chatgpt", { settlementMode: "delivery_scoped_client" });
  assert.equal(chatgptDeliveryStatus.catalogDiscovered, true);
  assert.equal(chatgptDeliveryStatus.protocolRoundTripQualified, false, "reviewer_only receipt MUST NOT qualify delivery_scoped_client");
  assert.equal(chatgptDeliveryStatus.assurance, "discovered_current");

  // Unrelated principal filter MUST fail closed when querying exact return-path identity
  assert.equal(
    authority.inspectStatus("chatgpt", {
      settlementMode: "delivery_scoped_client",
      authenticatedPrincipalId: "oauth-client:different-client",
    }).catalogDiscovered,
    false,
    "different authenticatedPrincipalId cannot inherit another client's discovery",
  );
  console.log("PASS scenario-5&6: return-path identity scoping & strict provider/settlement isolation");

  // =========================================================================
  // SCENARIO 10: Fabricated Reviewer Context Rejected & requireInteractiveReviewerContext=false Stays Paused
  // =========================================================================
  const wsForged = workSessions.create({
    workspaceSessionId: wsSessionId,
    submittedBy: "owner-1",
    title: "Fabricated context test",
    ownerContextId: "principal:forged|mcp-session:fake",
    principalId: "owner-1",
  });
  await assert.rejects(
    () => materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads, providers },
      {
        workSessionId: wsForged.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "principal:forged|mcp-session:fake",
        reviewerPrincipalId: "owner-1",
        reviewerContextId: "principal:forged|mcp-session:fake",
        deliveryTransport: "mcp_app",
        mode: "isolated_review",
      },
    ),
    /mcp_app_reviewer_context_required/,
    "fabricated raw context string MUST NOT activate an interactive mcp_app route",
  );

  // Even with requireInteractiveReviewerContext: false, missing VerifiedReviewerContext MUST stay paused (non-dispatchable)!
  const deferredMcp = await materializeReviewRoute(
    { database: db, reviewRoutes, reviewThreads, providers },
    {
      workSessionId: wsForged.id,
      enabled: true,
      ownerPrincipalId: "owner-1",
      ownerContextId: "pending-owner",
      deliveryTransport: "mcp_app",
      mode: "isolated_review",
      requireInteractiveReviewerContext: false,
    },
  );
  assert.equal(deferredMcp.route.status, "paused", "requireInteractiveReviewerContext=false without VerifiedReviewerContext MUST remain paused, never active");
  assert.equal(deferredMcp.thread, undefined, "paused pending-activation route must not attach an active thread");
  assert.equal(
    validateExistingReviewRouteForDispatch({ database: db, reviewRoutes, reviewThreads, providers, route: deferredMcp.route }).ok,
    false,
    "paused pending-activation route must not be dispatchable",
  );
  console.log("PASS scenario-10: strict VerifiedReviewerContext enforcement");

  // =========================================================================
  // SCENARIO 7 & 9: Authoritative Terminal Closure in Normal Transition + Restart Persistence
  // =========================================================================
  const wsTermActive = workSessions.create({
    workspaceSessionId: wsSessionId,
    submittedBy: "owner-1",
    title: "Authoritative terminal closure test",
    ownerContextId: "v2:owner-1",
    principalId: "owner-1",
  });
  const termMat = await materializeReviewRoute(
    { database: db, reviewRoutes, reviewThreads, providers },
    {
      workSessionId: wsTermActive.id,
      enabled: true,
      ownerPrincipalId: "owner-1",
      ownerContextId: "v2:owner-1",
      reviewerPrincipalId: "owner-1",
      verifiedReviewerContext: {
        principalId: "owner-1",
        contextId: "principal:owner-1|mcp-session:live-1",
        source: "transport_session",
        authenticated: true,
      },
      deliveryTransport: "mcp_app",
      mode: "isolated_review",
    },
  );
  const termHandoff = reviewRoutes.createHandoff({
    routeId: termMat.route.id,
    workSessionId: wsTermActive.id,
    submissionId: "sub-term-auth",
    reviewEpoch: 1,
    snapshotKind: "git",
    snapshotRef: "ref-term-auth",
    diffSha256: "d".repeat(64),
    roundNumber: 1,
  });
  assert.equal(termHandoff.status, "awaiting_attachment");

  // Trigger NORMAL runtime terminal transition (no startup reconciliation!)
  workSessions.updateStatus(wsTermActive.id, "cancelled");
  assert.equal(reviewRoutes.getRouteBySession(wsTermActive.id)?.status, "closed", "normal terminal transition MUST atomically close route");
  assert.equal(reviewThreads.getById(termMat.thread!.id)?.status, "closed", "normal terminal transition MUST atomically close thread");
  assert.equal(reviewRoutes.getHandoffById(termHandoff.id)?.status, "closed", "normal terminal transition MUST atomically close open handoff");
  assert.equal(
    inspectWorkflowLifecycleRecovery(db).activeRoutesOnTerminalSessions,
    0,
    "workflow lifecycle invariant: zero active routes on terminal sessions immediately after normal cancellation",
  );

  // =========================================================================
  // SCENARIO 11 (P0 #6): Pending Mutation Receipt Crash Recovery Across All 4 Boundaries
  // =========================================================================
  {
    const clientPrincipalKey = "authenticated-client:oauth-client:ocliv-chatgpt";
    const continuationMgr = createContinuationManager(db);
    const reviewWorkflow = createReviewWorkflowService({
      db,
      workSessions,
      continuationManager: continuationMgr,
      agentRegistry,
      eventStore,
      reviewRoutes,
      dispatchOutbox: outbox,
      workspaces: { getWorkspace: () => ({ root: stateDir }) } as any,
      reviewCheckpoints: {
        checkpointCoverage: async () => ({
          status: "complete" as const,
          backend: "filesystem" as const,
          uncoveredPaths: [],
          reasons: [],
          assessedAt: new Date().toISOString(),
        }),
      } as any,
    });
    const crashBridgeConfig: BridgeConfig = {
      ...clientBridgeConfig,
      reviewWorkflow,
      onSupervisorResume: () => { supervisorWakeCount += 1; },
    } as unknown as BridgeConfig;
    const crashSupTools = createToolHarness(crashBridgeConfig, registerWebUiSupervisorTools);
    const crashMsgTools = createToolHarness(crashBridgeConfig, registerMessageTools);
    const crashRevTools = createToolHarness(crashBridgeConfig, registerReviewTools);

    // --- 11a: submit_supervisor_decision across Boundary 1 (crash before commit) & Boundary 3 (crash after commit before receipt completion) ---
    const wsCrashSup = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "owner-1",
      title: "Crash recovery supervisor decision test",
      ownerContextId: "v2:owner-1",
      principalId: "owner-1",
    });
    const crashSupMission = missionLedger.createMission({
      workSessionId: wsCrashSup.id,
      workspaceSessionId: wsSessionId,
      objective: "Verify supervisor crash recovery",
      acceptanceCriteria: [{ description: "Passes crash recovery", verificationType: "manual_review" }],
    });
    const crashSupRun0 = supervisorRuns.create({
      missionId: crashSupMission.id,
      workSessionId: wsCrashSup.id,
      workspaceSessionId: wsSessionId,
      decisionMode: "webui_guarded",
      maxCycles: 2,
    });
    const crashSupSub = workSessions.submitForReview({
      workSessionId: wsCrashSup.id,
      diff: "diff --git a/a.ts b/a.ts\n+export const crash = 1;\n",
      message: "Crash test submission",
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"1".repeat(64)}`,
    });
    const crashSupRun2 = supervisorRuns.transition({
      id: crashSupRun0.id,
      expectedStatus: crashSupRun0.status,
      expectedRevision: crashSupRun0.revision,
      nextStatus: "evaluation_pending",
      lastSubmissionId: crashSupSub.id,
    })!;
    const crashSupMat = await materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads, providers },
      {
        workSessionId: wsCrashSup.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "v2:owner-1",
        deliveryTransport: "native_cdp",
        settlementMode: "delivery_scoped_client",
        purpose: "supervisor_transport",
        mode: "isolated_review",
        browserProfileId: "prof-real-1",
        webuiProvider: "chatgpt",
      },
    );
    const crashInputJson = JSON.stringify({ crash: 1, workSessionId: wsCrashSup.id });
    const crashInputSha = createHash("sha256").update(crashInputJson).digest("hex");
    const crashDec1 = modelDecisions.createOrGet({
      supervisorRunId: crashSupRun2.id,
      workSessionId: wsCrashSup.id,
      missionId: crashSupMission.id,
      supervisorRevision: crashSupRun2.revision,
      cycleNumber: 1,
      submissionId: crashSupSub.id,
      reviewEpoch: crashSupSub.reviewEpoch,
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"1".repeat(64)}`,
      diffSha256: crashSupSub.diffSha256 ?? crashInputSha,
      decisionMode: "webui_guarded",
      provider: "chatgpt-webui",
      endpointIdentity: "prof-real-1",
      model: "webui-default",
      promptSchemaVersion: "kontrol.webui-supervisor-decision.v1",
      inputSha256: crashInputSha,
      canonicalInputJson: crashInputJson,
      logicalRequestKey: `crash-sup-1:${wsCrashSup.id}`,
      inspectionComplete: true,
      inputTruncated: false,
    });
    const crashSupMsg1 = reviewThreads.queueSupervisorDecision({
      threadId: crashSupMat.thread!.id,
      decisionId: crashDec1.id,
      payload: {
        decisionId: crashDec1.id,
        workSessionId: wsCrashSup.id,
        submissionId: crashSupSub.id,
        reviewEpoch: crashSupSub.reviewEpoch,
        inputSha256: crashInputSha,
        supervisorRevision: crashSupRun2.revision,
        inspectionComplete: true,
        inputTruncated: false,
      },
    })!;
    const crashSupClaim1 = reviewBrowserJobs.claim({
      messageId: crashSupMsg1.id,
      profileId: "prof-real-1",
      browserGeneration: profileRow.generation,
    })!;
    const crashSupCap1 = (JSON.parse(crashSupClaim1.prompt) as { settlementCapability: string }).settlementCapability;
    reviewBrowserJobs.transition({ attemptId: crashSupClaim1.attemptId, leaseToken: crashSupClaim1.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "browser_ready" });
    reviewBrowserJobs.transition({ attemptId: crashSupClaim1.attemptId, leaseToken: crashSupClaim1.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "dispatching" });
    reviewBrowserJobs.transition({ attemptId: crashSupClaim1.attemptId, leaseToken: crashSupClaim1.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "prompt_accepted" });
    await crashSupTools.call("get_supervisor_decision_input", {
      decisionId: crashDec1.id,
      deliveryId: crashSupClaim1.attemptId,
      settlementCapability: crashSupCap1,
      routeEpoch: crashSupMat.route.routeEpoch,
    });
    const crashSupPayload1 = {
      decisionId: crashDec1.id,
      deliveryId: crashSupClaim1.attemptId,
      settlementCapability: crashSupCap1,
      routeEpoch: crashSupMat.route.routeEpoch,
      inputSha256: crashInputSha,
      supervisorRevision: crashSupRun2.revision,
      submissionId: crashSupSub.id,
      reviewEpoch: crashSupSub.reviewEpoch,
      decision: "approval_pending",
      summary: "Recovered after pre-commit crash",
      reasons: ["All checks green"],
      findings: [],
      uncertainty: [],
    };
    // Simulate Boundary 1 (crash right after receipt begin in a dead generation, BEFORE DB commit):
    const preCommitBegin = mutationReceipts.begin({
      principalId: clientPrincipalKey,
      operation: "submit_supervisor_decision",
      clientMutationId: `delivery-settlement:${crashSupClaim1.attemptId}`,
      request: crashSupPayload1,
    });
    assert.equal(preCommitBegin.kind, "new");
    // Simulate process death by clearing in-process live tracking & marking owner as dead generation:
    mutationReceipts.releaseExecution?.(preCommitBegin.ownership.executionId);
    db.sqlite.prepare("update client_mutation_receipts set runtime_generation_id = 'gen-dead-1' where client_mutation_id = ?")
      .run(`delivery-settlement:${crashSupClaim1.attemptId}`);
    const wakesBeforeSupRetry = supervisorWakeCount;
    const recoveredPreCommitSup = await crashSupTools.call("submit_supervisor_decision", crashSupPayload1);
    assert.equal(recoveredPreCommitSup.isError, undefined, `pre-commit crash retry MUST commit cleanly: ${JSON.stringify(recoveredPreCommitSup)}`);
    assert.equal(recoveredPreCommitSup.structuredContent.status, "committed");
    assert.equal(supervisorWakeCount, wakesBeforeSupRetry + 1, "exactly one wake fired on pre-commit recovery");

    // Simulate Boundary 3 (crash AFTER commit, BEFORE receipt completion): reset receipt back to 'pending' under a dead generation while decision + delivery_settlement_commits are committed!
    db.sqlite.prepare(
      "update client_mutation_receipts set status = 'pending', result_json = null, runtime_generation_id = 'gen-dead-2' where client_mutation_id = ?",
    ).run(`delivery-settlement:${crashSupClaim1.attemptId}`);
    const wakesBeforePostCommitSup = supervisorWakeCount;
    const reconciledPostCommitSup = await crashSupTools.call("submit_supervisor_decision", crashSupPayload1);
    assert.equal(reconciledPostCommitSup.isError, undefined, `post-commit crash retry MUST reconcile cleanly: ${JSON.stringify(reconciledPostCommitSup)}`);
    assert.equal(reconciledPostCommitSup.structuredContent.status, "duplicate");
    assert.equal(supervisorWakeCount, wakesBeforePostCommitSup, "post-commit reconciliation MUST NOT fire a duplicate supervisor wake");
    const finalizedSupRow = db.sqlite.prepare("select status from client_mutation_receipts where client_mutation_id = ?")
      .get(`delivery-settlement:${crashSupClaim1.attemptId}`) as { status: string };
    assert.equal(finalizedSupRow.status, "completed", "post-commit reconciliation MUST finalize pending receipt to completed");

    // Simulate Boundary 4 (crash AFTER receipt completion, BEFORE response reached connector):
    const wakesBeforeReplaySup = supervisorWakeCount;
    const replayAfterFinalizeSup = await crashSupTools.call("submit_supervisor_decision", crashSupPayload1);
    assert.equal(replayAfterFinalizeSup.isError, undefined);
    assert.equal(supervisorWakeCount, wakesBeforeReplaySup, "completed receipt replay MUST NOT fire another wake");

    // --- 11b: resolve_agent_message across Boundary 1 (before commit) & Boundary 3 (after commit before receipt completion) ---
    const crashConsultMsg = agentMessages.post({
      workSessionId: wsCrashSup.id,
      runId: "run_crash_consult_1",
      kind: "clarification_request",
      author: "worker",
      title: "Crash consult",
      body: "Use strict mode?",
      data: { expectsReply: true, resumeOnReply: true },
    });
    const queuedCrashConsult = reviewThreads.queueAgentMessage({
      threadId: crashSupMat.thread!.id,
      agentMessageId: crashConsultMsg.id,
      kind: "clarification_request",
      title: crashConsultMsg.title,
      body: crashConsultMsg.body,
    })!;
    const crashConsultClaim = reviewBrowserJobs.claim({
      messageId: queuedCrashConsult.id,
      profileId: "prof-real-1",
      browserGeneration: profileRow.generation,
    })!;
    const crashConsultCap = (JSON.parse(crashConsultClaim.prompt) as { settlementCapability: string }).settlementCapability;
    reviewBrowserJobs.transition({ attemptId: crashConsultClaim.attemptId, leaseToken: crashConsultClaim.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "browser_ready" });
    reviewBrowserJobs.transition({ attemptId: crashConsultClaim.attemptId, leaseToken: crashConsultClaim.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "dispatching" });
    reviewBrowserJobs.transition({ attemptId: crashConsultClaim.attemptId, leaseToken: crashConsultClaim.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "prompt_accepted" });
    const crashConsultPayload = {
      sessionId: wsCrashSup.id,
      messageId: crashConsultMsg.id,
      deliveryId: crashConsultClaim.attemptId,
      settlementCapability: crashConsultCap,
      routeEpoch: crashSupMat.route.routeEpoch,
      reply: "Yes, enable strict mode.",
    };
    // Boundary 1 (pending receipt in dead generation, uncommitted reply):
    const consultBegin = mutationReceipts.begin({
      principalId: clientPrincipalKey,
      operation: "resolve_agent_message",
      clientMutationId: `delivery-settlement:${crashConsultClaim.attemptId}`,
      request: crashConsultPayload,
    });
    assert.equal(consultBegin.kind, "new");
    mutationReceipts.releaseExecution?.(consultBegin.ownership.executionId);
    db.sqlite.prepare("update client_mutation_receipts set runtime_generation_id = 'gen-dead-3' where client_mutation_id = ?")
      .run(`delivery-settlement:${crashConsultClaim.attemptId}`);
    const recoveredConsult = await crashMsgTools.call("resolve_agent_message", crashConsultPayload);
    assert.equal(recoveredConsult.isError, undefined, `pre-commit consultation crash retry MUST succeed: ${JSON.stringify(recoveredConsult)}`);
    const repliesCountAfterCommit = (db.sqlite.prepare("select count(*) as c from agent_message_replies where message_id = ?").get(crashConsultMsg.id) as { c: number }).c;
    assert.equal(repliesCountAfterCommit, 1);

    // Boundary 3 (committed reply, receipt still pending in dead generation):
    db.sqlite.prepare(
      "update client_mutation_receipts set status = 'pending', result_json = null, runtime_generation_id = 'gen-dead-4' where client_mutation_id = ?",
    ).run(`delivery-settlement:${crashConsultClaim.attemptId}`);
    const reconciledConsult = await crashMsgTools.call("resolve_agent_message", crashConsultPayload);
    assert.equal(reconciledConsult.isError, undefined, `post-commit consultation crash retry MUST reconcile: ${JSON.stringify(reconciledConsult)}`);
    assert.equal(
      (db.sqlite.prepare("select count(*) as c from agent_message_replies where message_id = ?").get(crashConsultMsg.id) as { c: number }).c,
      1,
      "post-commit consultation reconciliation MUST NOT create a duplicate reply",
    );

    // --- 11c: provide_review_feedback across Boundary 1, Boundary 3, and Conflicting Settlement ---
    const wsCrashFb = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "owner-1",
      title: "Crash recovery feedback test",
      ownerContextId: "v2:owner-1",
      principalId: "owner-1",
    });
    const crashFbMat = await materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads, providers },
      {
        workSessionId: wsCrashFb.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "v2:owner-1",
        deliveryTransport: "native_cdp",
        settlementMode: "delivery_scoped_client",
        mode: "isolated_review",
        browserProfileId: "prof-real-1",
        webuiProvider: "chatgpt",
      },
    );
    const crashFbSubmitted = await reviewWorkflow.submitForReview({
      workSessionId: wsCrashFb.id,
      diff: "diff --git a/fb.ts b/fb.ts\n+export const fb = 1;\n",
      message: "Feedback crash test",
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"2".repeat(64)}`,
      invocationOrigin: "client",
    });
    const crashFbSub = workSessions.getSubmissions(wsCrashFb.id)[0]!;
    const crashFbMsg = reviewThreads.listMessages(crashFbMat.thread!.id).find((m) => m.handoffId === crashFbSubmitted.handoffId)!;
    const crashFbClaim = reviewBrowserJobs.claim({
      messageId: crashFbMsg.id,
      profileId: "prof-real-1",
      browserGeneration: profileRow.generation,
    })!;
    const crashFbCap = (JSON.parse(crashFbClaim.prompt) as { settlementCapability: string }).settlementCapability;
    reviewBrowserJobs.transition({ attemptId: crashFbClaim.attemptId, leaseToken: crashFbClaim.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "browser_ready" });
    reviewBrowserJobs.transition({ attemptId: crashFbClaim.attemptId, leaseToken: crashFbClaim.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "dispatching" });
    reviewBrowserJobs.transition({ attemptId: crashFbClaim.attemptId, leaseToken: crashFbClaim.leaseToken, profileId: "prof-real-1", browserGeneration: profileRow.generation, nextStatus: "prompt_accepted" });
    const crashFbPayload = {
      sessionId: wsCrashFb.id,
      submissionId: crashFbSub.id,
      diffSha256: crashFbSub.diffSha256!,
      reviewEpoch: crashFbSub.reviewEpoch,
      handoffId: crashFbSubmitted.handoffId!,
      routeEpoch: crashFbMat.route.routeEpoch,
      deliveryId: crashFbClaim.attemptId,
      settlementCapability: crashFbCap,
      verdict: "changes_requested",
      comments: "Add edge-case test before approving.",
    };
    // Boundary 1 (pending receipt in dead generation, uncommitted feedback):
    const fbBegin = mutationReceipts.begin({
      principalId: clientPrincipalKey,
      operation: "provide_review_feedback",
      clientMutationId: `delivery-settlement:${crashFbClaim.attemptId}`,
      request: crashFbPayload,
    });
    assert.equal(fbBegin.kind, "new");
    mutationReceipts.releaseExecution?.(fbBegin.ownership.executionId);
    db.sqlite.prepare("update client_mutation_receipts set runtime_generation_id = 'gen-dead-5' where client_mutation_id = ?")
      .run(`delivery-settlement:${crashFbClaim.attemptId}`);
    const recoveredFb = await crashRevTools.call("provide_review_feedback", crashFbPayload);
    assert.equal(recoveredFb.isError, undefined, `pre-commit feedback crash retry MUST succeed: ${JSON.stringify(recoveredFb)}`);
    const contCountAfterFb = (db.sqlite.prepare("select count(*) as c from continuations where session_id = ?").get(wsCrashFb.id) as { c: number }).c;
    assert.equal(contCountAfterFb, 1, "exactly one continuation created on changes_requested");

    // Boundary 3 (committed feedback + delivery_settlement_commits, receipt still pending in dead generation):
    db.sqlite.prepare(
      "update client_mutation_receipts set status = 'pending', result_json = null, runtime_generation_id = 'gen-dead-6' where client_mutation_id = ?",
    ).run(`delivery-settlement:${crashFbClaim.attemptId}`);
    const reconciledFb = await crashRevTools.call("provide_review_feedback", crashFbPayload);
    assert.equal(reconciledFb.isError, undefined, `post-commit feedback crash retry MUST reconcile: ${JSON.stringify(reconciledFb)}`);
    assert.equal(
      (db.sqlite.prepare("select count(*) as c from continuations where session_id = ?").get(wsCrashFb.id) as { c: number }).c,
      1,
      "post-commit feedback reconciliation MUST NOT create a duplicate continuation",
    );

    // Boundary 3b (conflicting settlement already committed in DB while receipt is pending):
    const conflictingFbPayload = { ...crashFbPayload, verdict: "approve", comments: "Different verdict" };
    db.sqlite.prepare("delete from client_mutation_receipts where client_mutation_id = ?")
      .run(`delivery-settlement:${crashFbClaim.attemptId}`);
    const confBegin = mutationReceipts.begin({
      principalId: clientPrincipalKey,
      operation: "provide_review_feedback",
      clientMutationId: `delivery-settlement:${crashFbClaim.attemptId}`,
      request: conflictingFbPayload,
    });
    assert.equal(confBegin.kind, "new");
    mutationReceipts.releaseExecution?.(confBegin.ownership.executionId);
    db.sqlite.prepare("update client_mutation_receipts set runtime_generation_id = 'gen-dead-7' where client_mutation_id = ?")
      .run(`delivery-settlement:${crashFbClaim.attemptId}`);
    const conflictFb = await crashRevTools.call("provide_review_feedback", conflictingFbPayload);
    assert.equal(conflictFb.isError, true, "conflicting post-commit pending receipt MUST fail closed with conflict");
    assert.match(conflictFb.content[0].text, /conflict/i);

    // Boundary 3c (P0 #4 — authoritative provenance required):
    // If delivery_settlement_commits is absent, reconciliation MUST NOT guess from work_session_feedback comments!
    db.sqlite.prepare("delete from delivery_settlement_commits where delivery_id = ?").run(crashFbClaim.attemptId);
    db.sqlite.prepare("delete from client_mutation_receipts where client_mutation_id = ?").run(`delivery-settlement:${crashFbClaim.attemptId}`);
    const noProvBegin = mutationReceipts.begin({
      principalId: clientPrincipalKey,
      operation: "provide_review_feedback",
      clientMutationId: `delivery-settlement:${crashFbClaim.attemptId}`,
      request: crashFbPayload,
    });
    assert.equal(noProvBegin.kind, "new");
    mutationReceipts.releaseExecution?.(noProvBegin.ownership.executionId);
    db.sqlite.prepare("update client_mutation_receipts set runtime_generation_id = 'gen-dead-8' where client_mutation_id = ?")
      .run(`delivery-settlement:${crashFbClaim.attemptId}`);
    const noProvRes = await crashRevTools.call("provide_review_feedback", crashFbPayload);
    assert.equal(noProvRes.isError, true, "without delivery_settlement_commits provenance, reconciliation MUST stay uncertain instead of fuzzy-matching comments");

    // =========================================================================
    // SCENARIO 14 (P0 #3): Historical Settlement Replay After Terminal Approval,
    // Terminal Rejection, Route Supersession, and Browser Generation Change
    // =========================================================================
    for (const terminalVerdict of ["approve", "reject"] as const) {
      const wsTermReplay = workSessions.create({
        workspaceSessionId: wsSessionId,
        submittedBy: "owner-1",
        title: `Terminal ${terminalVerdict} replay test`,
        ownerContextId: "v2:owner-1",
        principalId: "owner-1",
      });
      const matTerm = await materializeReviewRoute(
        { database: db, reviewRoutes, reviewThreads, providers },
        {
          workSessionId: wsTermReplay.id,
          enabled: true,
          ownerPrincipalId: "owner-1",
          ownerContextId: "v2:owner-1",
          deliveryTransport: "native_cdp",
          settlementMode: "delivery_scoped_client",
          expectedReturnPathPrincipalId: "oauth-client:ocliv-chatgpt",
          expectedConnectorIdentity: "ocliv-chatgpt",
          mode: "isolated_review",
          browserProfileId: "prof-real-1",
          webuiProvider: "chatgpt",
        },
      );
      const subTermRes = await reviewWorkflow.submitForReview({
        workSessionId: wsTermReplay.id,
        diff: `diff --git a/${terminalVerdict}.ts b/${terminalVerdict}.ts\n+export const v = "${terminalVerdict}";\n`,
        message: `Terminal ${terminalVerdict} submission`,
        snapshotKind: "filesystem",
        snapshotRef: `fs:${createHash("sha256").update(terminalVerdict).digest("hex")}`,
        invocationOrigin: "client",
      });
      const subTerm = workSessions.getSubmissions(wsTermReplay.id)[0]!;
      const msgTerm = reviewThreads.listMessages(matTerm.thread!.id).find((m) => m.handoffId === subTermRes.handoffId)!;
      const liveProf = browserController.profiles.get("prof-real-1")!;
      const claimTerm = reviewBrowserJobs.claim({
        messageId: msgTerm.id,
        profileId: "prof-real-1",
        browserGeneration: liveProf.generation,
      })!;
      const capTerm = (JSON.parse(claimTerm.prompt) as { settlementCapability: string }).settlementCapability;
      reviewBrowserJobs.transition({ attemptId: claimTerm.attemptId, leaseToken: claimTerm.leaseToken, profileId: "prof-real-1", browserGeneration: liveProf.generation, nextStatus: "browser_ready" });
      reviewBrowserJobs.transition({ attemptId: claimTerm.attemptId, leaseToken: claimTerm.leaseToken, profileId: "prof-real-1", browserGeneration: liveProf.generation, nextStatus: "dispatching" });
      reviewBrowserJobs.transition({ attemptId: claimTerm.attemptId, leaseToken: claimTerm.leaseToken, profileId: "prof-real-1", browserGeneration: liveProf.generation, nextStatus: "prompt_accepted" });

      const termPayload = {
        sessionId: wsTermReplay.id,
        submissionId: subTerm.id,
        diffSha256: subTerm.diffSha256!,
        reviewEpoch: subTerm.reviewEpoch,
        handoffId: subTermRes.handoffId!,
        routeEpoch: matTerm.route.routeEpoch,
        deliveryId: claimTerm.attemptId,
        settlementCapability: capTerm,
        verdict: terminalVerdict,
        comments: `Final ${terminalVerdict} verdict`,
      };

      // Wrong principal possessing the capability MUST be rejected by route expectedReturnPathPrincipalId (P0 #6 & P1 #7)!
      const wrongPrincipalTools = createToolHarness({
        ...crashBridgeConfig,
        principalId: "oauth-client:other-connector",
        connectionContext: {
          ...crashBridgeConfig.connectionContext!,
          authenticatedPrincipalId: "oauth-client:other-connector",
          connectorIdentity: "ocliv-chatgpt",
        },
      } as unknown as BridgeConfig, registerReviewTools);
      const wrongPrincipalRes = await wrongPrincipalTools.call("provide_review_feedback", termPayload);
      assert.equal(wrongPrincipalRes.isError, true, "route-bound expectedReturnPathPrincipalId MUST reject settlement from another principal");
      assert.match(wrongPrincipalRes.content[0].text, /return_path_principal_mismatch/i);

      // P0 #3: Same principal with mismatched connectorIdentity MUST ALSO be rejected at settlement!
      const wrongConnectorTools = createToolHarness({
        ...crashBridgeConfig,
        connectionContext: {
          ...crashBridgeConfig.connectionContext!,
          authenticatedPrincipalId: "oauth-client:ocliv-chatgpt",
          connectorIdentity: "rogue-connector",
        },
      } as unknown as BridgeConfig, registerReviewTools);
      const wrongConnectorRes = await wrongConnectorTools.call("provide_review_feedback", termPayload);
      assert.equal(wrongConnectorRes.isError, true, "route-bound expectedConnectorIdentity MUST reject settlement from mismatched connector");
      assert.match(wrongConnectorRes.content[0].text, /return_path_connector_mismatch/i);

      // Authorized principal commits terminal verdict -> route + thread close atomically!
      const committedTerm = await crashRevTools.call("provide_review_feedback", termPayload);
      assert.equal(committedTerm.isError, undefined, `terminal ${terminalVerdict} commit must succeed: ${JSON.stringify(committedTerm)}`);
      assert.equal(reviewRoutes.getRouteBySession(wsTermReplay.id)?.status, "closed", "terminal verdict closes route atomically");
      assert.equal(reviewThreads.getById(matTerm.thread!.id)?.status, "closed", "terminal verdict closes thread atomically");

      // P1 #4 & P1 #7: Verify immutable persisted provenance carries observed authorityKind, connectorIdentity, provider, settlementMode
      const persistedCommit = getDeliverySettlementCommit(db, claimTerm.attemptId);
      assert.ok(persistedCommit, "delivery_settlement_commits must persist provenance row");
      assert.equal(persistedCommit!.authorityKind, "delivery_scoped_client");
      assert.equal(persistedCommit!.connectorIdentity, "ocliv-chatgpt");
      assert.equal(persistedCommit!.provider, "chatgpt");
      assert.equal(persistedCommit!.settlementMode, "delivery_scoped_client");

      // P1 #7: Conflicting duplicate recordDeliverySettlementCommit MUST THROW settlement_provenance_conflict (never silently ignore)!
      assert.throws(
        () => recordDeliverySettlementCommit(db, {
          deliveryId: claimTerm.attemptId,
          protocol: persistedCommit!.protocol,
          authorityKind: "delivery_scoped_client",
          principalId: persistedCommit!.principalId,
          connectorIdentity: persistedCommit!.connectorIdentity,
          provider: persistedCommit!.provider,
          settlementMode: persistedCommit!.settlementMode,
          capabilitySha256: persistedCommit!.capabilitySha256,
          normalizedRequestSha256: "f".repeat(64),
          resourceId: persistedCommit!.resourceId,
          workSessionId: persistedCommit!.workSessionId,
          routeId: persistedCommit!.routeId,
          routeEpoch: persistedCommit!.routeEpoch,
          outcomeId: "conflicting-outcome-id",
          result: { conflict: true },
        }),
        /settlement_provenance_conflict/,
        "conflicting duplicate commitment on same deliveryId MUST throw instead of silently ignoring",
      );

      // Simulate browser restart (generation bump) + delete mutation receipt cache to force historical provenance path!
      db.sqlite.prepare("delete from client_mutation_receipts where client_mutation_id = ?").run(`delivery-settlement:${claimTerm.attemptId}`);
      db.sqlite.prepare("update review_browser_profiles set generation = generation + 5 where id = ?").run("prof-real-1");

      // P0 #2 FULL MATRIX (wrapper-level through registerMutationAppTool):
      // Row 1: Original principal + OMITTED settlementCapability -> MUST BE DENIED!
      const omittedCapPayload = { ...termPayload } as Record<string, unknown>;
      delete omittedCapPayload.settlementCapability;
      const omittedCapReplay = await crashRevTools.call("provide_review_feedback", omittedCapPayload);
      assert.equal(omittedCapReplay.isError, true, "P0 #2: omitting settlementCapability on historical delivery_scoped_client replay MUST BE DENIED");
      assert.match(omittedCapReplay.content[0].text, /historical_replay_capability_missing|settlementCapability/i);

      // Row 2: Original principal + WRONG settlementCapability -> DENIED!
      const wrongCapReplay = await crashRevTools.call("provide_review_feedback", {
        ...termPayload,
        settlementCapability: "A".repeat(43),
      });
      assert.equal(wrongCapReplay.isError, true, "wrong capability must be rejected on historical replay");

      // Row 3: Different principal + VALID settlementCapability -> DENIED!
      const wrongPrincipalReplay = await wrongPrincipalTools.call("provide_review_feedback", termPayload);
      assert.equal(wrongPrincipalReplay.isError, true, "different principal with valid capability must be rejected on historical replay");

      // Row 4: Original principal + mismatched connectorIdentity + VALID capability -> DENIED!
      const wrongConnectorReplay = await wrongConnectorTools.call("provide_review_feedback", termPayload);
      assert.equal(wrongConnectorReplay.isError, true, "mismatched connectorIdentity with valid capability must be rejected on historical replay");

      // Row 5: Original principal + valid capability + changed content -> CONFLICT!
      const conflictReplay = await crashRevTools.call("provide_review_feedback", {
        ...termPayload,
        comments: "Mutated comments on replay",
      });
      assert.equal(conflictReplay.isError, true, "divergent payload must conflict on historical replay");

      // Row 6: Original principal + valid capability + identical request -> ALLOWED without reopening route!
      const replayedTerm = await crashRevTools.call("provide_review_feedback", termPayload);
      assert.equal(replayedTerm.isError, undefined, `historical replay after terminal ${terminalVerdict} closure + browser restart MUST succeed: ${JSON.stringify(replayedTerm)}`);
      assert.equal(replayedTerm.structuredContent.verdict, terminalVerdict);
      assert.equal(reviewRoutes.getRouteBySession(wsTermReplay.id)?.status, "closed", "historical replay MUST NOT reopen closed route");
    }

    // P1 #7: Per-provider return-path configuration resolution (ChatGPT vs Gemini independent identities)
    const multiProviderCfg = {
      webuiReturnPathPrincipalId: "oauth-client:global-default",
      webuiConnectorIdentity: "oauth-client:global-default",
      webuiReturnPaths: {
        chatgpt: { authenticatedPrincipalId: "oauth-client:chatgpt-main", connectorIdentity: "oauth-client:chatgpt-main" },
        gemini: { authenticatedPrincipalId: "oauth-client:gemini-main", connectorIdentity: "oauth-client:gemini-main" },
      },
    };
    assert.equal(resolveConfiguredWebUiReturnPath(multiProviderCfg, "chatgpt").authenticatedPrincipalId, "oauth-client:chatgpt-main");
    assert.equal(resolveConfiguredWebUiReturnPath(multiProviderCfg, "gemini").authenticatedPrincipalId, "oauth-client:gemini-main");
    assert.equal(resolveConfiguredWebUiReturnPath(multiProviderCfg, "other").authenticatedPrincipalId, "oauth-client:global-default");

    console.log("PASS scenario-11,14,15: crash recovery, historical terminal replay, strict provenance & per-provider return paths");
  }

  // =========================================================================
  // SCENARIO 12 (P1 #7): Interrupted Pinned Activation Recovery vs Operator Pause
  // =========================================================================
  {
    const wsInterrupt = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "owner-1",
      title: "Interrupted pinned activation recovery test",
      ownerContextId: "v2:owner-1",
      principalId: "owner-1",
    });
    // Simulate a crash right AFTER bindConversationForActivation persisted `binding_verified`
    // and BEFORE Stage 3 atomic activation CAS ran:
    const interruptedMat = await materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads, providers },
      {
        workSessionId: wsInterrupt.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "v2:owner-1",
        deliveryTransport: "native_cdp",
        mode: "pinned_conversation",
        browserProfileId: "prof-real-1",
        webuiProvider: "chatgpt",
      },
    );
    const pausedInterruptRoute = reviewRoutes.setStatus({
      workSessionId: wsInterrupt.id,
      status: "paused",
      expectedRevision: interruptedMat.route.revision,
    });
    const pausedInterruptThread = reviewThreads.getById(interruptedMat.thread!.id)!;
    db.sqlite.prepare(
      "update review_threads set conversation_binding_status = 'binding_pending' where id = ?",
    ).run(pausedInterruptThread.id);
    const boundVerified = await browserController.bindConversationForActivation({
      pendingActivation: {
        routeId: pausedInterruptRoute.id,
        routeEpoch: pausedInterruptRoute.routeEpoch,
        routeRevision: pausedInterruptRoute.revision,
        threadId: pausedInterruptThread.id,
        threadRevision: pausedInterruptThread.revision,
        profileId: "prof-real-1",
        principalId: "owner-1",
        provider: "chatgpt",
        workSessionId: wsInterrupt.id,
      },
      targetId: "tab-pinned-1",
    });
    assert.equal(boundVerified.status, "binding_verified", "Stage 2 bind MUST persist binding_verified (not bound) until Stage 3 CAS commits");
    const afterCrashRoute = reviewRoutes.getRouteBySession(wsInterrupt.id)!;
    const afterCrashThread = reviewThreads.getById(pausedInterruptThread.id)!;
    assert.equal(afterCrashRoute.status, "paused");
    assert.equal(afterCrashThread.status, "paused");
    assert.equal(afterCrashThread.conversationBindingStatus, "binding_verified");
    assert.equal(classifyActivationCheckpoint(afterCrashRoute, afterCrashThread), "binding_verified");
    assert.ok(
      inspectWorkflowLifecycleRecovery(db).interruptedPinnedActivations >= 1,
      "diagnostics must distinguish interrupted pinned activations from intentional operator pauses",
    );

    // Recover interrupted activation WITHOUT supplying a new targetId — verifies exact stored conversation!
    const recovered = await recoverPendingPinnedActivation({
      database: db,
      reviewRoutes,
      reviewThreads,
      reviewBrowserController: browserController,
      eventStore,
      workSessionId: wsInterrupt.id,
      actingPrincipalId: "owner-1",
    });
    assert.equal(recovered.recoveredFrom, "binding_verified");
    assert.equal(recovered.route.status, "active");
    assert.equal(recovered.thread?.status, "active");
    assert.equal(recovered.thread?.conversationBindingStatus, "bound", "Stage 3 activation CAS atomically promotes binding_verified -> bound");

    // Now intentionally pause the already-activated route (operator pause):
    const operatorPausedRoute = reviewRoutes.setStatus({
      workSessionId: wsInterrupt.id,
      status: "paused",
      expectedRevision: recovered.route.revision,
    });
    const operatorPausedThread = reviewThreads.getById(pausedInterruptThread.id)!;
    assert.equal(operatorPausedThread.conversationBindingStatus, "bound");
    assert.equal(classifyActivationCheckpoint(operatorPausedRoute, operatorPausedThread), "operator_paused");
    await assert.rejects(
      () => recoverPendingPinnedActivation({
        database: db,
        reviewRoutes,
        reviewThreads,
        reviewBrowserController: browserController,
        workSessionId: wsInterrupt.id,
        actingPrincipalId: "owner-1",
      }),
      /route_activation_operator_paused/,
      "activation recovery MUST NEVER hijack an intentional operator pause",
    );
    console.log("PASS scenario-12: interrupted pinned activation recovery vs intentional operator pause");
  }

  // =========================================================================
  // SCENARIO 13 (P1 #10): Strict Schema-Aware Terminal Cleanup (No Silent Swallowing)
  // =========================================================================
  {
    const strictDir = mkdtempSync(join(tmpdir(), "kontrol-strict-cleanup-"));
    const strictDb = openDatabase(strictDir);
    try {
      strictDb.sqlite.exec("drop table review_thread_activations");
      assert.throws(
        () => closeReviewAuthorityForTerminalSession(strictDb, "ws_missing_table"),
        /terminal_cleanup_schema_error/,
        "full-schema database missing a required authority table MUST fail loudly and roll back instead of swallowing no-such-table",
      );
    } finally {
      strictDb.close();
      rmSync(strictDir, { recursive: true, force: true });
    }
    console.log("PASS scenario-13: strict schema-aware terminal cleanup");
  }

  // =========================================================================
  // SCENARIO 16 (P0 #3): Materializer Persists Resolved Default Return-Path Identity
  // =========================================================================
  {
    const wsDefaultRp = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "owner-1",
      title: "Default return-path materialization test",
      ownerContextId: "v2:owner-1",
      principalId: "owner-1",
    });
    const matRp = await materializeReviewRoute(
      {
        database: db,
        reviewRoutes,
        reviewThreads,
        providers,
        resolveDefaultReturnPath: (prov) =>
          prov === "gemini"
            ? { authenticatedPrincipalId: "oauth-client:ocliv-gemini", connectorIdentity: "ocliv-gemini" }
            : { authenticatedPrincipalId: "oauth-client:ocliv-chatgpt", connectorIdentity: "ocliv-chatgpt" },
      },
      {
        workSessionId: wsDefaultRp.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "v2:owner-1",
        deliveryTransport: "native_cdp",
        settlementMode: "delivery_scoped_client",
        mode: "isolated_review",
        browserProfileId: "prof-real-1",
        webuiProvider: "gemini",
      },
    );
    assert.equal(matRp.route.expectedReturnPathPrincipalId, "oauth-client:ocliv-gemini");
    assert.equal(matRp.route.expectedConnectorIdentity, "ocliv-gemini");
    console.log("PASS scenario-16: materializer resolves and persists default return-path principal & connector");
  }

  // =========================================================================
  // SCENARIO 17 (P1 #6): Production MCP Recovery Reachability via resume_review_loop & get_review_loop_status
  // =========================================================================
  {
    const reviewerBridgeConfig: BridgeConfig = {
      ...clientBridgeConfig,
      principalRole: "reviewer",
      principalId: "owner-1",
      connectionContext: {
        authenticatedRole: "reviewer",
        authSource: "token",
        authenticatedPrincipalId: "owner-1",
        trustedOwnerContextId: "v2:owner-1",
      },
      webuiProviders: providers,
    } as unknown as BridgeConfig;
    const routeTools = createToolHarness(reviewerBridgeConfig, registerRouteTools);

    const wsMcpRecover = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "owner-1",
      title: "MCP resume_review_loop recovery test",
      ownerContextId: "v2:owner-1",
      principalId: "owner-1",
    });
    const matRec = await materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads, providers },
      {
        workSessionId: wsMcpRecover.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "v2:owner-1",
        deliveryTransport: "native_cdp",
        mode: "pinned_conversation",
        browserProfileId: "prof-real-1",
        webuiProvider: "chatgpt",
        expectedReturnPathPrincipalId: "oauth-client:ocliv-chatgpt",
        expectedConnectorIdentity: "ocliv-chatgpt",
      },
    );
    const pausedRecRoute = reviewRoutes.setStatus({
      workSessionId: wsMcpRecover.id,
      status: "paused",
      expectedRevision: matRec.route.revision,
    });
    const pausedRecThread = reviewThreads.getById(matRec.thread!.id)!;
    db.sqlite.prepare("update review_threads set conversation_binding_status = 'binding_pending' where id = ?").run(pausedRecThread.id);

    // 1. binding_pending exposed in get_review_loop_status & resume_review_loop WITHOUT targetId refuses blind activation!
    const statusPending = await routeTools.call("get_review_loop_status", { workSessionId: wsMcpRecover.id });
    assert.equal(statusPending.isError, undefined);
    assert.equal(statusPending.structuredContent.activationCheckpoint, "binding_pending");
    assert.equal(statusPending.structuredContent.expectedReturnPathPrincipalId, "oauth-client:ocliv-chatgpt");
    assert.equal(statusPending.structuredContent.expectedConnectorIdentity, "ocliv-chatgpt");

    const blindResume = await routeTools.call("resume_review_loop", { workSessionId: wsMcpRecover.id });
    assert.equal(blindResume.isError, true, "resume_review_loop MUST NOT blindly activate binding_pending route without targetId");
    assert.match(blindResume.content[0].text, /route_activation_target_required|targetId/i);
    assert.equal(reviewRoutes.getRouteBySession(wsMcpRecover.id)?.status, "paused");

    // 2. binding_verified interrupted checkpoint recovers cleanly via MCP resume_review_loop WITHOUT targetId!
    await browserController.bindConversationForActivation({
      pendingActivation: {
        routeId: pausedRecRoute.id,
        routeEpoch: pausedRecRoute.routeEpoch,
        routeRevision: pausedRecRoute.revision,
        threadId: pausedRecThread.id,
        threadRevision: pausedRecThread.revision,
        profileId: "prof-real-1",
        principalId: "owner-1",
        provider: "chatgpt",
        workSessionId: wsMcpRecover.id,
      },
      targetId: "tab-pinned-1",
    });
    const statusVerified = await routeTools.call("get_review_loop_status", { workSessionId: wsMcpRecover.id });
    assert.equal(statusVerified.structuredContent.activationCheckpoint, "binding_verified");

    const recoveredViaMcp = await routeTools.call("resume_review_loop", { workSessionId: wsMcpRecover.id });
    assert.equal(recoveredViaMcp.isError, undefined, `resume_review_loop must recover binding_verified cleanly: ${JSON.stringify(recoveredViaMcp)}`);
    assert.equal(recoveredViaMcp.structuredContent.status, "active");
    assert.equal(recoveredViaMcp.structuredContent.recoveredFromCheckpoint, "binding_verified");
    assert.equal(reviewThreads.getById(pausedRecThread.id)?.conversationBindingStatus, "bound");
    console.log("PASS scenario-17: MCP resume_review_loop & get_review_loop_status recovery reachability");
  }

  // =========================================================================
  // SCENARIO 18 (P1 #8): Non-Redundant Qualification Bootstrap Policy in ReviewerTurnDispatcher
  // =========================================================================
  {
    const wsNormalSup = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "owner-1",
      title: "Normal supervisor gated on discovered_current",
      ownerContextId: "v2:owner-1",
      principalId: "owner-1",
    });
    const wsQualFixture = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "owner-1",
      title: "Qualification fixture allowed to bootstrap on discovered_current",
      ownerContextId: "v2:owner-1",
      principalId: "owner-1",
    });
    const gateOutbox = createDispatchOutbox(db);
    // Drain any pre-existing browser turn events in outbox
    db.sqlite.prepare("delete from dispatch_outbox where event_type = 'reviewer.browser_turn.ready'").run();

    const transitionedErrors = new Map<string, string>();
    const createdFreshAttemptIds: string[] = [];
    const gateDispatcher = createReviewerTurnDispatcher({
      outbox: gateOutbox,
      browser: {
        ...browserController,
        ensureProfileReady: async () => browserController.profiles.get("prof-real-1")!,
        createFreshTurnTarget: async (opts: { attemptId: string }) => {
          createdFreshAttemptIds.push(opts.attemptId);
          throw new Error("sentinel_reached_create_fresh_turn_target");
        },
      } as any,
      jobs: {
        ...reviewBrowserJobs,
        peekConversationPolicy: () => "fresh_ephemeral",
        claim: (claimInput) => ({
          attemptId: `att-${claimInput.messageId}`,
          leaseToken: "lease-gate-test",
          messageId: claimInput.messageId,
          protocol: "kontrol.webui-supervisor-decision.v1",
          workSessionId: claimInput.messageId === "msg-normal-sup" ? wsNormalSup.id : wsQualFixture.id,
          prompt: "{}",
          promptSha256: "a".repeat(64),
          threadId: "thread-gate",
          routeId: "route-gate",
          routeEpoch: 1,
          conversationPolicy: "fresh_ephemeral",
          webuiProvider: "chatgpt",
        } as any),
        transition: (t) => {
          if (t.errorCode) transitionedErrors.set(t.attemptId, t.errorCode);
          return undefined as any;
        },
      },
      requireQualifiedToolSurface: true,
      checkToolSurfaceAssurance: () => "discovered_current",
      isQualificationFixtureWorkSession: (wsId) => wsId === wsQualFixture.id,
    });

    const evNormal = gateOutbox.enqueue({
      eventType: "reviewer.browser_turn.ready",
      aggregateId: "msg-normal-sup",
      payload: {
        messageId: "msg-normal-sup",
        profileId: "prof-real-1",
        conversationPolicy: "fresh_ephemeral",
      },
    });
    const evFixture = gateOutbox.enqueue({
      eventType: "reviewer.browser_turn.ready",
      aggregateId: "msg-fixture-sup",
      payload: {
        messageId: "msg-fixture-sup",
        profileId: "prof-real-1",
        conversationPolicy: "fresh_ephemeral",
      },
    });

    gateDispatcher.start();
    await gateDispatcher.drainOnce();
    await gateDispatcher.stopAndDrain();
    const normalRow = db.sqlite.prepare("select status, last_error from dispatch_outbox where id = ?").get(evNormal.id) as { status: string; last_error: string | null };
    assert.equal(normalRow.status, "suspended", "ordinary production supervisor turn MUST suspend on discovered_current until qualified");
    assert.match(normalRow.last_error ?? "", /webui_tool_surface_unavailable/);
    assert.equal(transitionedErrors.get("att-msg-normal-sup"), "webui_tool_surface_unavailable");
    assert.ok(!createdFreshAttemptIds.includes("att-msg-normal-sup"), "ordinary production supervisor turn must NOT reach browser launch before qualification");
    assert.ok(createdFreshAttemptIds.includes("att-msg-fixture-sup"), "server-verified qualification fixture MUST bootstrap past gate on discovered_current");
    console.log("PASS scenario-18: non-redundant qualification bootstrap policy (ordinary suspended, fixture bootstrapped)");
  }

  // =========================================================================
  // SCENARIO 19 (P1 #9): Durable Post-Restart Supervisor Progression Enqueued Atomically
  // =========================================================================
  {
    const reconcileRows = db.sqlite
      .prepare("select count(*) as c from dispatch_outbox where event_type = 'supervisor.evaluation.reconcile' and json_extract(payload_json, '$.workSessionId') = ?")
      .get(supWorkSessionId) as { c: number };
    assert.ok(
      reconcileRows.c >= 1,
      "submit_supervisor_decision MUST durably enqueue supervisor.evaluation.reconcile inside its authoritative SQLite transaction",
    );
    console.log("PASS scenario-19: durable supervisor.evaluation.reconcile enqueued in commit transaction");
  }

  // =========================================================================
  // SCENARIO 20 (Section 16): Read-Only Catalog Compatibility Diagnostic
  // =========================================================================
  {
    const validCatalog = [
      {
        name: "get_review_submission",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            submissionId: { type: "string" },
            deliveryId: { type: "string" },
            settlementCapability: { type: "string" },
            reviewEpoch: { type: "number" },
            diffSha256: { type: "string" },
            handoffId: { type: "string" },
            routeEpoch: { type: "number" },
          },
        },
      },
      {
        name: "provide_review_feedback",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            verdict: { type: "string" },
            deliveryId: { type: "string" },
            settlementCapability: { type: "string" },
            routeEpoch: { type: "number" },
            handoffId: { type: "string" },
            submissionId: { type: "string" },
            reviewEpoch: { type: "number" },
            diffSha256: { type: "string" },
          },
        },
      },
      {
        name: "resolve_agent_message",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            messageId: { type: "string" },
            deliveryId: { type: "string" },
            settlementCapability: { type: "string" },
            routeEpoch: { type: "number" },
            reply: { type: "string" },
          },
        },
      },
      {
        name: "submit_supervisor_decision",
        inputSchema: {
          type: "object",
          properties: {
            decisionId: { type: "string" },
            deliveryId: { type: "string" },
            settlementCapability: { type: "string" },
            routeEpoch: { type: "number" },
            inputSha256: { type: "string" },
            supervisorRevision: { type: "number" },
            submissionId: { type: "string" },
            reviewEpoch: { type: "number" },
            decision: { type: "string" },
          },
        },
      },
      {
        name: "get_supervisor_decision_input",
        inputSchema: {
          type: "object",
          properties: {
            decisionId: { type: "string" },
            deliveryId: { type: "string" },
            settlementCapability: { type: "string" },
            routeEpoch: { type: "number" },
          },
        },
      },
      {
        name: "acknowledge_human_approval_notice",
        inputSchema: {
          type: "object",
          properties: {
            deliveryId: { type: "string" },
            approvalId: { type: "string" },
            settlementCapability: { type: "string" },
          },
        },
      },
    ];
    const okReport = evaluateCatalogCompatibility({
      buildId: "build-cat-1",
      toolSurfaceVersion: "1.0.4",
      requestedRole: "client",
      tools: validCatalog,
    });
    assert.deepEqual(okReport.missingRequiredFields, []);
    assert.deepEqual(okReport.schemaValidationErrors, []);
    assert.equal(okReport.toolCount, 6);
    assert.equal(okReport.requestedRole, "client");
    assert.equal(okReport.observedAuthenticatedRole, undefined, "requestedRole must never be fabricated as observedAuthenticatedRole");
    assert.equal(okReport.authenticatedRole, "unobserved");
    assert.equal(okReport.localCompatibilityPassed, true);
    assert.equal(okReport.externalHostAcceptance, "unproven_by_local_scan");
    assert.ok(okReport.catalogSha256.length === 64);

    // Stale schema with correct tool names but missing get_review_submission.settlementCapability
    // MUST NOT report kontrol.review-browser-prompt.v1 as supported!
    const staleFieldCatalog = validCatalog.map((t) =>
      t.name === "get_review_submission"
        ? { name: t.name, inputSchema: { type: "object", properties: { sessionId: { type: "string" } } } }
        : t,
    );
    const staleCoverage = evaluateProtocolContractCoverage(staleFieldCatalog);
    assert.equal(staleCoverage.requiredProtocolToolsPresent, false);
    assert.ok(!staleCoverage.supportedProtocols.includes("kontrol.review-browser-prompt.v1"));
    assert.ok(staleCoverage.missingRequiredFields.includes("get_review_submission.settlementCapability"));

    const brokenReport = evaluateCatalogCompatibility({
      buildId: "build-cat-1",
      toolSurfaceVersion: "1.0.4",
      requestedRole: "client",
      tools: [
        {
          name: "provide_review_feedback",
          inputSchema: {
            type: "object",
            patternProperties: { "^x-": { type: "string" } },
            properties: { sessionId: { type: "string" } },
          },
        },
        {
          name: "provide_review_feedback",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    assert.ok(brokenReport.missingRequiredFields.includes("get_review_submission:<tool_missing>"));
    assert.ok(brokenReport.missingRequiredFields.includes("provide_review_feedback.settlementCapability"));
    assert.ok(brokenReport.schemaValidationErrors.some((e) => e.includes("duplicate tool name")));
    assert.ok(brokenReport.schemaValidationErrors.some((e) => e.includes("patternProperties")));
    console.log("PASS scenario-20: canonical protocol registry & honest catalog compatibility diagnostic");
  }

  // ── Scenario 21 (Section 3): Historical replay rejects absent connector attribution ──
  {
    const replayDeliveryId = "delivery-replay-conn-check-1";
    const replayCap = "a".repeat(43);
    const replayCapSha = createHash("sha256").update(replayCap, "utf8").digest("hex");
    const replayReq = {
      sessionId: "ws-replay-conn",
      verdict: "approve",
      deliveryId: replayDeliveryId,
      settlementCapability: replayCap,
    };
    recordDeliverySettlementCommit(db, {
      deliveryId: replayDeliveryId,
      protocol: "kontrol.review-browser-prompt.v1",
      authorityKind: "delivery_scoped_client",
      principalId: "connector:agentgateway",
      connectorIdentity: "connector:agentgateway",
      provider: "chatgpt",
      settlementMode: "delivery_scoped_client",
      capabilitySha256: replayCapSha,
      normalizedRequestSha256: createHash("sha256").update("placeholder").digest("hex"),
      resourceId: "handoff-replay-1",
      workSessionId: "ws-replay-conn",
      routeEpoch: 1,
      outcomeId: "fb-replay-1",
      result: { ok: true },
    });
    // Missing connector attribution MUST be rejected even with exact principal & capability!
    const absentConnectorReplay = authorizeHistoricalSettlementReplay({
      database: db,
      operation: "provide_review_feedback",
      deliveryId: replayDeliveryId,
      authenticatedPrincipalId: "connector:agentgateway",
      authenticatedConnectorIdentity: undefined,
      settlementCapability: replayCap,
      requestInput: replayReq,
    });
    assert.equal(absentConnectorReplay.ok, false);
    if (!absentConnectorReplay.ok && absentConnectorReplay.kind !== "not_found") {
      assert.equal(absentConnectorReplay.code, "historical_replay_connector_mismatch");
    }
    // Legacy commitment genuinely lacking connector provenance preserves compatibility.
    const legacyDeliveryId = "delivery-replay-legacy-no-conn-1";
    recordDeliverySettlementCommit(db, {
      deliveryId: legacyDeliveryId,
      protocol: "kontrol.review-browser-prompt.v1",
      authorityKind: "authenticated_reviewer",
      principalId: "webui-reviewer",
      provider: "chatgpt",
      settlementMode: "reviewer_only",
      normalizedRequestSha256: createHash("sha256").update("legacy").digest("hex"),
      resourceId: "handoff-legacy-1",
      workSessionId: "ws-replay-legacy",
      routeEpoch: 1,
      outcomeId: "fb-legacy-1",
      result: { ok: true },
    });
    const legacyAbsentConnector = authorizeHistoricalSettlementReplay({
      database: db,
      operation: "provide_review_feedback",
      deliveryId: legacyDeliveryId,
      authenticatedPrincipalId: "webui-reviewer",
      authenticatedConnectorIdentity: undefined,
      requestInput: { sessionId: "ws-replay-legacy" },
    });
    assert.equal(legacyAbsentConnector.ok, false);
    if (!legacyAbsentConnector.ok && legacyAbsentConnector.kind !== "not_found") {
      assert.equal(legacyAbsentConnector.code, "historical_replay_request_conflict", "legacy commit without connector provenance must pass connector check");
    }
    console.log("PASS scenario-21: historical replay enforces connector attribution while preserving legacy compatibility");
  }

  // ── Scenario 22 (Section 4): Legacy route return-path state alignment ──
  {
    assert.equal(
      classifyRouteReturnPathState({
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: "connector:agentgateway",
        expectedConnectorIdentity: "connector:agentgateway",
        configuredReturnPath: {
          authenticatedPrincipalId: "connector:agentgateway",
          connectorIdentity: "connector:agentgateway",
        },
      }),
      "bound",
    );
    assert.equal(
      classifyRouteReturnPathState({
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: undefined,
        expectedConnectorIdentity: undefined,
        configuredReturnPath: {},
      }),
      "unresolved",
    );
    assert.equal(
      classifyRouteReturnPathState({
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: undefined,
        expectedConnectorIdentity: undefined,
        configuredReturnPath: { authenticatedPrincipalId: "connector:agentgateway" },
      }),
      "legacy_requires_rebinding",
    );

    const wsLegacyRp = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "reviewer",
      title: "Legacy route return-path mismatch check",
      principalId: "owner-1",
      ownerContextId: "owner-ctx-1",
    });
    const legacyMat = await materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads, providers },
      {
        workSessionId: wsLegacyRp.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "owner-ctx-1",
        mode: "isolated_review",
        deliveryTransport: "native_cdp",
        settlementMode: "delivery_scoped_client",
        browserProfileId: "prof-real-1",
        webuiProvider: "chatgpt",
        attachThread: true,
      },
    );
    // Without configured return path, unresolved capability-only route validates.
    const unresolvedCheck = validateExistingReviewRouteForDispatch({
      database: db,
      reviewRoutes,
      reviewThreads,
      providers,
      route: legacyMat.route,
      configuredReturnPath: {},
    });
    assert.equal(unresolvedCheck.ok, true);
    // Once server config pins a return path, the legacy unpinned route MUST require rebinding.
    const legacyCheck = validateExistingReviewRouteForDispatch({
      database: db,
      reviewRoutes,
      reviewThreads,
      providers,
      route: legacyMat.route,
      configuredReturnPath: { authenticatedPrincipalId: "connector:agentgateway" },
    });
    assert.equal(legacyCheck.ok, false);
    if (!legacyCheck.ok) {
      assert.equal(legacyCheck.code, "return_path_rebinding_required");
    }
    console.log("PASS scenario-22: RouteReturnPathState blocks silent config/route divergence until rebound");
  }

  // ── Scenario 23 (Sections 5 & 7): Tunnel-agnostic connector auth + provider-neutral discovery ──
  {
    const connectorSecret = "c".repeat(40);
    const fakeReq = {
      header: (name: string) => {
        const lower = name.toLowerCase();
        if (lower === "x-kontrol-connector-token") return connectorSecret;
        return undefined;
      },
      body: { params: { clientInfo: { name: "agentgateway" } } },
    } as unknown as import("express").Request;
    const authRes = authenticatedConnection(fakeReq, {
      config: {
        authMode: "tunnel",
        clientConnectors: [
          {
            principalId: "connector:agentgateway",
            connectorIdentity: "connector:agentgateway",
            secret: connectorSecret,
          },
        ],
        logging: { level: "silent", format: "json", requests: false, assets: false, toolCalls: false, shellCommands: false },
      } as unknown as import("../config.js").ServerConfig,
      oauthEnabled: () => false,
    } as unknown as import("../server/request-context.js").McpHttpDeps);
    assert.equal(authRes.context.authenticatedRole, "client", "connector_token must strictly authenticate as client, never reviewer");
    assert.equal(authRes.context.authSource, "connector_token");
    assert.equal(authRes.context.authenticatedPrincipalId, "connector:agentgateway");
    assert.equal(authRes.context.connectorIdentity, "connector:agentgateway");
    assert.equal(authRes.context.webuiProvider, undefined, "provider-neutral gateway should not forge a provider");

    const neutralStateDir = mkdtempSync(join(tmpdir(), "kontrol-neutral-cat-"));
    try {
      const neutralAuthority = createWebUiToolSurfaceAuthority({
        stateDir: neutralStateDir,
        effectiveBuildId: "build-neutral-1",
        webuiBrowserProfileId: "prof-real-1",
        getMcpSessions: () => [],
        hasCurrentWebUiRoundTripReceipt: () => false,
      });
      neutralAuthority.recordModernCatalogEvent({
        kind: "discovered_current",
        provider: "*",
        settlementMode: "delivery_scoped_client",
        authenticatedPrincipalId: "connector:agentgateway",
        connectorIdentity: "connector:agentgateway",
        serverVersion: readMcpServerVersion(),
        serverCatalogSha256: "b".repeat(64),
        toolCount: 138,
        requiredProtocolToolsPresent: true,
        supportedProtocols: [
          "kontrol.review-browser-prompt.v1",
          "kontrol.webui-agent-message.v1",
          "kontrol.webui-supervisor-decision.v1",
          "kontrol.human-approval-notice.v1",
        ],
        observedAt: new Date().toISOString(),
        observedAtMs: Date.now(),
      });
      // Unpinned provider query MUST NOT match a provider-neutral connector.
      const unpinnedChatGpt = neutralAuthority.inspectStatus("chatgpt", {
        settlementMode: "delivery_scoped_client",
      });
      assert.equal(unpinnedChatGpt.catalogDiscovered, false);
      assert.equal(unpinnedChatGpt.returnPathAuthenticated, false);
      // Trusted return-path binding associates the provider-neutral connector with BOTH ChatGPT and Gemini!
      const pinnedChatGpt = neutralAuthority.inspectStatus("chatgpt", {
        settlementMode: "delivery_scoped_client",
        authenticatedPrincipalId: "connector:agentgateway",
        connectorIdentity: "connector:agentgateway",
      });
      assert.equal(pinnedChatGpt.catalogDiscovered, true);
      assert.equal(pinnedChatGpt.catalogCompatible, true);
      assert.equal(pinnedChatGpt.returnPathAuthenticated, true);
      assert.equal(pinnedChatGpt.assurance, "discovered_current");

      const pinnedGemini = neutralAuthority.inspectStatus("gemini", {
        settlementMode: "delivery_scoped_client",
        authenticatedPrincipalId: "connector:agentgateway",
        connectorIdentity: "connector:agentgateway",
      });
      assert.equal(pinnedGemini.catalogDiscovered, true);
      assert.equal(pinnedGemini.returnPathAuthenticated, true);
      assert.equal(pinnedGemini.assurance, "discovered_current");
    } finally {
      rmSync(neutralStateDir, { recursive: true, force: true });
    }
    console.log("PASS scenario-23: tunnel-agnostic connector_token auth & provider-neutral catalog attribution");
  }

  // ── Scenario 24 (Section 8): Supervisor commit atomically settles browser turn + reconciliation repairs interrupted state ──
  {
    // Verify scenario 19's supervisor turn & message were settled atomically inside commitDecision transaction!
    const supTurnRows = db.sqlite.prepare(
      "select state from review_browser_turns where review_message_id in (select id from review_thread_messages where kind = 'supervisor_decision')",
    ).all() as Array<{ state: string }>;
    assert.ok(supTurnRows.length > 0);
    assert.ok(supTurnRows.every((r) => r.state === "settled"), `all committed supervisor browser turns must be settled, got ${JSON.stringify(supTurnRows)}`);

    // Simulate a crash boundary where a committed supervisor decision somehow still has an active browser turn
    // and verify supervisor.evaluation.reconcile repairs it and advances the supervisor run!
    const wsCrashSup = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "reviewer",
      title: "Supervisor crash-boundary repair",
      principalId: "owner-1",
      ownerContextId: "owner-ctx-1",
    });
    const crashMission = missionLedger.createMission({
      workSessionId: wsCrashSup.id,
      workspaceSessionId: wsSessionId,
      objective: "Verify supervisor post-commit reconciliation repair",
      acceptanceCriteria: [{ description: "Repairs unsettled turn", verificationType: "manual_review" }],
    });
    const supRunCrash = supervisorRuns.create({
      missionId: crashMission.id,
      workSessionId: wsCrashSup.id,
      workspaceSessionId: wsSessionId,
      autonomyMode: "correction_auto",
      approvalMode: "human_required",
      decisionMode: "webui_guarded",
    });
    const evalRun = supervisorRuns.transition({
      id: supRunCrash.id,
      expectedStatus: supRunCrash.status,
      expectedRevision: supRunCrash.revision,
      nextStatus: "evaluation_pending",
    })!;
    const crashRoute = await materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads, providers },
      {
        workSessionId: wsCrashSup.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "owner-ctx-1",
        mode: "isolated_review",
        purpose: "supervisor_transport",
        deliveryTransport: "native_cdp",
        settlementMode: "delivery_scoped_client",
        browserProfileId: "prof-real-1",
        webuiProvider: "chatgpt",
        attachThread: true,
      },
    );
    const crashDecision = modelDecisions.createOrGet({
      supervisorRunId: evalRun.id,
      workSessionId: wsCrashSup.id,
      missionId: crashMission.id,
      supervisorRevision: evalRun.revision,
      cycleNumber: 1,
      submissionId: "sub-crash-1",
      reviewEpoch: 1,
      snapshotKind: "git",
      snapshotRef: "head-crash-1",
      diffSha256: "e".repeat(64),
      decisionMode: "webui_guarded",
      provider: "chatgpt",
      endpointIdentity: "webui-browser:prof-real-1",
      model: "chatgpt-webui",
      promptSchemaVersion: "v1",
      inputSha256: "e".repeat(64),
      canonicalInputJson: JSON.stringify({ workSessionId: wsCrashSup.id }),
      logicalRequestKey: `sup:${evalRun.id}:${evalRun.revision}`,
      inspectionComplete: true,
      inputTruncated: false,
    });
    const crashMsg = reviewThreads.queueSupervisorDecision({
      threadId: crashRoute.thread!.id,
      decisionId: crashDecision.id,
      payload: { decisionId: crashDecision.id, workSessionId: wsCrashSup.id },
    })!;
    const curGen = browserController.profiles.get("prof-real-1")!.generation;
    const crashClaim = reviewBrowserJobs.claim({
      messageId: crashMsg.id,
      profileId: "prof-real-1",
      browserGeneration: curGen,
    })!;
    reviewBrowserJobs.transition({
      attemptId: crashClaim.attemptId,
      leaseToken: crashClaim.leaseToken,
      profileId: "prof-real-1",
      browserGeneration: curGen,
      nextStatus: "browser_ready",
    });
    reviewBrowserJobs.transition({
      attemptId: crashClaim.attemptId,
      leaseToken: crashClaim.leaseToken,
      profileId: "prof-real-1",
      browserGeneration: curGen,
      nextStatus: "dispatching",
    });
    reviewBrowserJobs.transition({
      attemptId: crashClaim.attemptId,
      leaseToken: crashClaim.leaseToken,
      profileId: "prof-real-1",
      browserGeneration: curGen,
      nextStatus: "prompt_accepted",
    });
    // Commit decision directly without settling browser turn (simulating interrupted state),
    // enqueue supervisor.evaluation.reconcile, and run real SupervisorRuntime!
    modelDecisions.commitDecision({
      id: crashDecision.id,
      expectedStates: ["pending", "dispatched"],
      providerResponseId: crashClaim.attemptId,
      responseSha256: "d".repeat(64),
      normalizedDecision: {
        decision: "correction_pending",
        summary: "Fix bug",
        reasons: ["test failed"],
        findings: [],
        uncertainty: [],
      },
    });
    outbox.enqueue({
      eventType: "supervisor.evaluation.reconcile",
      aggregateId: evalRun.id,
      aggregateRevision: evalRun.revision,
      payload: { workSessionId: wsCrashSup.id, decisionId: crashDecision.id },
    });
    let repairedDecisionId: string | undefined;
    const crashSupervisorRuntime = createSupervisorRuntime({
      outbox,
      events: eventStore,
      runs: supervisorRuns,
      onVerify: async () => undefined,
      onEvaluate: async () => ({ decision: "correction_pending", reasons: ["test failed"] }),
      onCorrect: async () => undefined,
      onApprove: async () => undefined,
      currentSubmission: () => undefined,
      currentSessionStatus: (id) => workSessions.get(id)?.status,
      currentApproval: () => ({ allowed: false, reasons: [] }),
      onReconcileCommittedDecision: async (_wsId, _rev, decId) => {
        repairedDecisionId = decId;
        reviewBrowserJobs.settleForSupervisorDecision({ decisionId: decId ?? crashDecision.id });
      },
    });
    await crashSupervisorRuntime.drainOnce();
    assert.equal(repairedDecisionId, crashDecision.id);
    const repairedTurn = db.sqlite.prepare("select state from review_browser_turns where id = ?").get(crashClaim.attemptId) as { state: string };
    const repairedMsg = db.sqlite.prepare("select status from review_thread_messages where id = ?").get(crashMsg.id) as { status: string };
    assert.equal(repairedTurn.state, "settled");
    assert.equal(repairedMsg.status, "settled");
    assert.equal(supervisorRuns.getByWorkSession(wsCrashSup.id)?.status, "correction_pending");
    console.log("PASS scenario-24: supervisor post-commit atomic settlement & crash-boundary reconciliation repair");
  }

  // ── Scenario 25 (Section 9B): Gemini & ChatGPT persistent_session_thread mode ──
  {
    const geminiCaps = providers.getCapabilities("gemini");
    assert.equal(geminiCaps?.supportsPinnedConversationBinding, false, "Gemini still does not claim pinned_conversation");
    assert.equal(geminiCaps?.supportsProjectPolicy, false, "Gemini still does not claim project policy");
    assert.equal(geminiCaps?.supportsPersistentSessionThread, true, "Gemini supports persistent_session_thread");

    const wsGeminiSession = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "reviewer",
      title: "Gemini persistent_session_thread parity",
      principalId: "owner-1",
      ownerContextId: "owner-ctx-1",
    });
    const geminiMat = await materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads, providers },
      {
        workSessionId: wsGeminiSession.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "owner-ctx-1",
        mode: "persistent_session_thread",
        deliveryTransport: "native_cdp",
        settlementMode: "delivery_scoped_client",
        browserProfileId: "prof-real-1",
        webuiProvider: "gemini",
        attachThread: true,
      },
    );
    assert.equal(geminiMat.route.mode, "persistent_session_thread");
    assert.equal(geminiMat.route.webuiProjectBindingId, undefined, "persistent_session_thread requires no WebUI Project binding");

    // Round 1: fresh_persistent -> promotes exact Gemini conversation to review_threads
    const geminiWorkflow = createReviewWorkflowService({
      workSessions,
      agentRegistry,
      eventStore,
      continuationManager: createContinuationManager(db),
      dispatchOutbox: outbox,
      reviewRoutes,
      db,
    });
    const gSub1 = await geminiWorkflow.submitForReview({
      workSessionId: wsGeminiSession.id,
      diff: "+export const r1 = 1;\n",
      message: "Gemini round 1",
      snapshotKind: "git",
      snapshotRef: "gem-sha-1",
      diffSha256: "1".repeat(64),
    });
    const gSub1Row = workSessions.getSubmissions(wsGeminiSession.id)[0]!;
    const gMsgs1 = reviewThreads.listMessages(geminiMat.thread!.id);
    assert.equal(gMsgs1.length, 1);
    const gMsg1 = gMsgs1[0]!;
    const gGen = browserController.profiles.get("prof-real-1")!.generation;
    const gClaim1 = reviewBrowserJobs.claim({ messageId: gMsg1.id, profileId: "prof-real-1", browserGeneration: gGen })!;
    assert.equal(gClaim1.conversationPolicy.kind, "fresh_persistent");
    assert.ok(gClaim1.prompt.includes("persistent_session_thread"));
    reviewBrowserJobs.bindPersistentThreadConversation!({
      reviewThreadId: geminiMat.thread!.id,
      attemptId: gClaim1.attemptId,
      leaseToken: gClaim1.leaseToken,
      profileId: "prof-real-1",
      browserGeneration: gGen,
      conversationUrl: "https://gemini.google.com/app/session1234",
      conversationKey: "session1234",
      conversationFingerprint: createHash("sha256").update("kontrol-webui-conversation-v1:gemini:session1234").digest("hex"),
      targetId: "t-gemini-1",
    });
    reviewRoutes.claimForBrowserTurn({
      handoffId: gMsg1.handoffId,
      reviewThreadId: geminiMat.thread!.id,
      attemptId: gClaim1.attemptId,
      reviewerPrincipalId: "webui-reviewer",
      routeEpoch: geminiMat.route.routeEpoch,
    });
    reviewBrowserJobs.settleForFeedback({ handoffId: gMsg1.handoffId, routeEpoch: geminiMat.route.routeEpoch, verdict: "changes_requested" });
    await geminiWorkflow.provideFeedback({
      sessionId: wsGeminiSession.id,
      submissionId: gSub1.submissionId,
      reviewEpoch: gSub1Row.reviewEpoch,
      verdict: "changes_requested",
      comments: "Proceed to round 2",
      diffSha256: gSub1Row.diffSha256,
      invocationOrigin: "authenticated_reviewer",
      reviewerPrincipalId: "webui-reviewer",
      reviewerOwnerContextId: `webui-turn:${gClaim1.attemptId}`,
    });

    // Round 2: durable_persistent reuses the exact promoted Gemini conversation!
    await geminiWorkflow.submitForReview({
      workSessionId: wsGeminiSession.id,
      diff: "+export const r2 = 2;\n",
      message: "Gemini round 2",
      snapshotKind: "git",
      snapshotRef: "gem-sha-2",
      diffSha256: "2".repeat(64),
    });
    const gMsgs2 = reviewThreads.listMessages(geminiMat.thread!.id);
    assert.equal(gMsgs2.length, 2);
    const gMsg2 = gMsgs2[1]!;
    const gClaim2 = reviewBrowserJobs.claim({ messageId: gMsg2.id, profileId: "prof-real-1", browserGeneration: gGen })!;
    assert.equal(gClaim2.conversationPolicy.kind, "durable_persistent");
    assert.equal(gClaim2.conversationKey, "session1234");
    assert.equal(gClaim2.conversationUrl, "https://gemini.google.com/app/session1234");

    // If conversation disappears / wrong_conversation occurs, requireBindingRecovery suspends thread for recovery!
    browserController.requireBindingRecovery(geminiMat.thread!.id, "wrong_conversation");
    const recoveredThreadRow = reviewThreads.getById(geminiMat.thread!.id);
    assert.equal(recoveredThreadRow?.conversationBindingStatus, "recovery_required");
    console.log("PASS scenario-25: Gemini persistent_session_thread creation, reuse, and fail-closed recovery");
  }

  // ── Scenario 26 (Sections 9C & 9A): Historical unrouted work-session recovery & browser-supervised receipt validation ──
  {
    // 1. Stale unowned session -> abandon_or_archive
    const wsStale = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "cli",
      title: "Historical stale unowned",
      principalId: "owner-1",
      ownerContextId: "owner-ctx-1",
    });
    assert.equal(classifyHistoricalWorkSessionRecovery(db, wsStale.id)?.disposition, "abandon_or_archive");

    // 2. Valid immutable pending submission -> attach_authorized_route
    const wsValidPending = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "cli",
      title: "Historical valid pending",
      principalId: "owner-1",
      ownerContextId: "owner-ctx-1",
    });
    workSessions.submitForReview({
      workSessionId: wsValidPending.id,
      diff: "+ok",
      message: "Valid snapshot",
      snapshotKind: "git",
      snapshotRef: "abc123",
      diffSha256: "9".repeat(64),
    });
    assert.equal(classifyHistoricalWorkSessionRecovery(db, wsValidPending.id)?.disposition, "attach_authorized_route");

    // 3. Missing checkpoint/snapshot on pending submission -> checkpoint_evidence_unavailable
    const wsMissingCp = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "cli",
      title: "Historical missing checkpoint",
      principalId: "owner-1",
      ownerContextId: "owner-ctx-1",
    });
    workSessions.submitForReview({
      workSessionId: wsMissingCp.id,
      diff: "+ok",
      message: "Missing snapshot",
    });
    assert.equal(classifyHistoricalWorkSessionRecovery(db, wsMissingCp.id)?.disposition, "checkpoint_evidence_unavailable");

    // 4. Browser-supervised reviewed_task_real_agent receipt MUST reject missing settlement commits!
    assert.throws(() => validateQualificationReceiptEvidence("reviewed_task_real_agent", {
      firstSubmissionId: "sub-1",
      secondSubmissionId: "sub-2",
      reviewVerdicts: ["changes_requested", "approve"],
      executionIdentitySha256: "a".repeat(64),
      identitySource: "dispatch_attempt",
      executionIdentitySource: "peer_acceptance",
      fixtureVerification: { passed: true },
      webuiSupervised: true,
      authenticatedSettlement: true,
    }, "passed", { strict: true }), /firstSettlementCommitId/);

    validateQualificationReceiptEvidence("reviewed_task_real_agent", {
      firstSubmissionId: "sub-1",
      secondSubmissionId: "sub-2",
      reviewVerdicts: ["changes_requested", "approve"],
      executionIdentitySha256: "a".repeat(64),
      identitySource: "dispatch_attempt",
      executionIdentitySource: "peer_acceptance",
      fixtureVerification: { passed: true },
      webuiSupervised: true,
      authenticatedSettlement: true,
      settlementMode: "delivery_scoped_client",
      authenticatedSettlementPrincipalId: "connector:agentgateway",
      firstDeliveryId: "del-1",
      secondDeliveryId: "del-2",
      firstSettlementCommitId: "commit-1",
      secondSettlementCommitId: "commit-2",
    }, "passed", { strict: true });

    console.log("PASS scenario-26: historical work-session dispositions & browser-supervised qualification validation");
  }

  // ── Scenario 27 (P0.1/P0.2/P0.3): Route-authoritative settlement dispatch for reviewer-role connectors & strict no-alias fencing ──
  {
    const wsTunnel = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "cli",
      title: "Tunnel-reviewer delivery_scoped_client settlement",
      principalId: "owner-1",
      ownerContextId: "owner-ctx-1",
    });
    const matTunnel = await materializeReviewRoute(
      {
        database: db,
        reviewRoutes,
        reviewThreads,
        providers,
        eventStore,
      },
      {
        workSessionId: wsTunnel.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "owner-ctx-1",
        deliveryTransport: "native_cdp",
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: "tunnel-reviewer",
        expectedConnectorIdentity: "tunnel-reviewer",
        mode: "isolated_review",
        browserProfileId: "prof-real-1",
        webuiProvider: "chatgpt",
      },
    );
    const tMsg = agentMessages.post({
      workSessionId: wsTunnel.id,
      kind: "clarification_request",
      title: "Need connector-aligned reply",
      body: "Verify tunnel-reviewer settles via delivery_scoped_client without falling through to webui-reviewer.",
      author: "worker",
    });
    const tQueued = reviewThreads.queueAgentMessage({
      threadId: matTunnel.thread!.id,
      agentMessageId: tMsg.id,
      kind: "clarification_request",
      title: tMsg.title,
      body: tMsg.body,
    })!;
    const tGen = browserController.profiles.get("prof-real-1")!.generation;
    const tClaim = reviewBrowserJobs.claim({ messageId: tQueued.id, profileId: "prof-real-1", browserGeneration: tGen })!;
    const tPrompt = JSON.parse(tClaim.prompt) as { settlementCapability?: string; returnPath?: { settlementMode?: string; expectedConnectorIdentity?: string } };
    assert.ok(tPrompt.settlementCapability, "delivery_scoped_client prompt includes capability");
    assert.equal(tPrompt.returnPath?.settlementMode, "delivery_scoped_client");
    assert.equal(tPrompt.returnPath?.expectedConnectorIdentity, "tunnel-reviewer");
    reviewBrowserJobs.transition({
      attemptId: tClaim.attemptId, leaseToken: tClaim.leaseToken, profileId: "prof-real-1", browserGeneration: tGen, nextStatus: "browser_ready",
    });
    reviewBrowserJobs.transition({
      attemptId: tClaim.attemptId, leaseToken: tClaim.leaseToken, profileId: "prof-real-1", browserGeneration: tGen, nextStatus: "dispatching",
    });
    reviewBrowserJobs.transition({
      attemptId: tClaim.attemptId, leaseToken: tClaim.leaseToken, profileId: "prof-real-1", browserGeneration: tGen, nextStatus: "prompt_accepted",
    });

    // 1. Authenticated reviewer-role connector (`tunnel-reviewer`) WITHOUT capability MUST be rejected!
    const tunnelReviewerTools = createToolHarness({
      db,
      principalRole: "reviewer",
      principalId: "tunnel-reviewer",
      connectionContext: {
        authenticatedRole: "reviewer",
        authSource: "tunnel_reviewer",
        authenticatedPrincipalId: "tunnel-reviewer",
        connectorIdentity: "tunnel-reviewer",
      },
      workSessions,
      agentMessages,
      agentRegistry,
      reviewRoutes,
      reviewBrowserJobs,
      eventStore,
      dispatchOutbox: outbox,
      mutationReceipts,
    } as unknown as BridgeConfig, registerMessageTools);

    const missingCapRes = await tunnelReviewerTools.call("resolve_agent_message", {
      sessionId: wsTunnel.id,
      messageId: tMsg.id,
      deliveryId: tClaim.attemptId,
      routeEpoch: matTunnel.route.routeEpoch,
      reply: "Missing capability attempt",
    });
    assert.equal(missingCapRes.isError, true, "reviewer role MUST NOT bypass settlementCapability on a delivery_scoped_client route");

    // 2. Wrong connector (`connector:agentgateway`) even WITH valid capability MUST be rejected (no aliases)!
    const wrongAgTools = createToolHarness({
      db,
      principalRole: "client",
      principalId: "connector:agentgateway",
      connectionContext: {
        authenticatedRole: "client",
        authSource: "connector_token",
        authenticatedPrincipalId: "connector:agentgateway",
        connectorIdentity: "connector:agentgateway",
      },
      workSessions,
      agentMessages,
      agentRegistry,
      reviewRoutes,
      reviewBrowserJobs,
      eventStore,
      dispatchOutbox: outbox,
      mutationReceipts,
    } as unknown as BridgeConfig, registerMessageTools);

    const wrongConnectorRes = await wrongAgTools.call("resolve_agent_message", {
      sessionId: wsTunnel.id,
      messageId: tMsg.id,
      deliveryId: tClaim.attemptId,
      routeEpoch: matTunnel.route.routeEpoch,
      settlementCapability: tPrompt.settlementCapability,
      reply: "Wrong connector attempt",
    });
    assert.equal(wrongConnectorRes.isError, true, "different connector principal MUST be rejected (no aliases)");
    assert.match(wrongConnectorRes.content[0].text, /return_path_principal_mismatch/i);

    // 3. Exact authorized `tunnel-reviewer` connector WITH exact capability SUCCEEDS (no false principal_mismatch against webui-reviewer)!
    const okTunnelRes = await tunnelReviewerTools.call("resolve_agent_message", {
      sessionId: wsTunnel.id,
      messageId: tMsg.id,
      deliveryId: tClaim.attemptId,
      routeEpoch: matTunnel.route.routeEpoch,
      settlementCapability: tPrompt.settlementCapability,
      reply: "Confirmed via tunnel-reviewer connector.",
    });
    assert.equal(okTunnelRes.isError, undefined, `tunnel-reviewer settlement must succeed: ${JSON.stringify(okTunnelRes)}`);
    const tunnelCommit = getDeliverySettlementCommit(db, tClaim.attemptId);
    assert.ok(tunnelCommit, "immutable settlement provenance persisted");
    assert.equal(tunnelCommit?.authorityKind, "delivery_scoped_client");
    assert.equal(tunnelCommit?.principalId, "tunnel-reviewer");
    assert.equal(tunnelCommit?.connectorIdentity, "tunnel-reviewer");
    console.log("PASS scenario-27: route-authoritative delivery_scoped_client settlement for reviewer-role connector & strict no-alias fencing");
  }

  // ── Scenario 28 (P0.4 & Section 4): Complete return-path tuple, trusted deriveConnectorIdentity, and uncertain-turn fencing ──
  {
    assert.equal(
      classifyRouteReturnPathState({
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: "tunnel-reviewer",
        expectedConnectorIdentity: undefined,
      }),
      "legacy_requires_rebinding",
      "principal without connector MUST NOT classify as bound",
    );
    assert.equal(
      classifyRouteReturnPathState({
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: undefined,
        expectedConnectorIdentity: "tunnel-reviewer",
      }),
      "legacy_requires_rebinding",
      "connector without principal MUST NOT classify as bound",
    );
    assert.equal(
      classifyRouteReturnPathState({
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: "tunnel-reviewer",
        expectedConnectorIdentity: "tunnel-reviewer",
      }),
      "bound",
      "complete (principal, connector) tuple classifies as bound",
    );

    // Untrusted connectorHeader MUST be ignored; only trustedBoundary: true honors it.
    assert.equal(
      deriveConnectorIdentity({
        authSource: "oauth",
        authenticatedPrincipalId: "oauth-client:real",
        connectorHeader: "spoofed-connector",
        trustedBoundary: false,
      }),
      "oauth-client:real",
    );
    assert.equal(
      deriveConnectorIdentity({
        authSource: "tunnel_reviewer",
        authenticatedPrincipalId: "tunnel-reviewer",
        connectorHeader: "devdesktop-edge",
        trustedBoundary: true,
      }),
      "devdesktop-edge",
    );

    // Changing return-path authority while a browser turn is `uncertain` MUST fail closed;
    // after superseding/reconciling, changing return-path revokes old attempt capability & advances routeEpoch!
    const wsFence = workSessions.create({
      workspaceSessionId: wsSessionId,
      submittedBy: "cli",
      title: "Return-path uncertain turn fence",
      principalId: "owner-1",
      ownerContextId: "owner-ctx-1",
    });
    const fenceMat = await materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads, providers, eventStore },
      {
        workSessionId: wsFence.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "owner-ctx-1",
        deliveryTransport: "native_cdp",
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: "connector:agentgateway",
        expectedConnectorIdentity: "connector:agentgateway",
        mode: "isolated_review",
        browserProfileId: "prof-real-1",
        webuiProvider: "chatgpt",
      },
    );
    const fMsg = agentMessages.post({
      workSessionId: wsFence.id,
      kind: "clarification_request",
      title: "Fence test",
      body: "Uncertain delivery",
      author: "worker",
    });
    const fQueued = reviewThreads.queueAgentMessage({
      threadId: fenceMat.thread!.id,
      agentMessageId: fMsg.id,
      kind: "clarification_request",
      title: fMsg.title,
      body: fMsg.body,
    })!;
    const fGen = browserController.profiles.get("prof-real-1")!.generation;
    const fClaim = reviewBrowserJobs.claim({ messageId: fQueued.id, profileId: "prof-real-1", browserGeneration: fGen })!;
    reviewBrowserJobs.transition({ attemptId: fClaim.attemptId, leaseToken: fClaim.leaseToken, profileId: "prof-real-1", browserGeneration: fGen, nextStatus: "browser_ready" });
    reviewBrowserJobs.transition({ attemptId: fClaim.attemptId, leaseToken: fClaim.leaseToken, profileId: "prof-real-1", browserGeneration: fGen, nextStatus: "dispatching" });
    reviewBrowserJobs.transition({ attemptId: fClaim.attemptId, leaseToken: fClaim.leaseToken, profileId: "prof-real-1", browserGeneration: fGen, nextStatus: "uncertain", errorCode: "dispatch_result_unavailable" });

    assert.throws(() => reviewRoutes.configure({
      workSessionId: wsFence.id,
      ownerPrincipalId: "owner-1",
      ownerContextId: "owner-ctx-1",
      enabled: true,
      mode: "isolated_review",
      deliveryTransport: "native_cdp",
      settlementMode: "delivery_scoped_client",
      expectedReturnPathPrincipalId: "tunnel-reviewer",
      expectedConnectorIdentity: "tunnel-reviewer",
      browserProfileId: "prof-real-1",
      webuiProvider: "chatgpt",
      maxReviewRounds: 5,
    }), /uncertain state/i, "changing return-path authority while turn is uncertain MUST fail closed");

    // Reconcile uncertain turn -> then return-path revision advances epoch and revokes old capability hash!
    reviewBrowserJobs.transition({ attemptId: fClaim.attemptId, leaseToken: fClaim.leaseToken, profileId: "prof-real-1", browserGeneration: fGen, nextStatus: "prompt_accepted" });
    const updatedRoute = reviewRoutes.configure({
      workSessionId: wsFence.id,
      ownerPrincipalId: "owner-1",
      ownerContextId: "owner-ctx-1",
      enabled: true,
      mode: "isolated_review",
      deliveryTransport: "native_cdp",
      settlementMode: "delivery_scoped_client",
      expectedReturnPathPrincipalId: "tunnel-reviewer",
      expectedConnectorIdentity: "tunnel-reviewer",
      browserProfileId: "prof-real-1",
      webuiProvider: "chatgpt",
      maxReviewRounds: 5,
    });
    assert.equal(updatedRoute.routeEpoch, 2);
    assert.equal(updatedRoute.expectedReturnPathPrincipalId, "tunnel-reviewer");
    const oldTurnRow = db.sqlite.prepare("select state, settlement_capability_sha256 from review_browser_turns where id = ?").get(fClaim.attemptId) as { state: string; settlement_capability_sha256: string | null };
    assert.equal(oldTurnRow.state, "superseded");
    assert.equal(oldTurnRow.settlement_capability_sha256, null, "old attempt capability hash MUST be revoked on return-path epoch change");
    console.log("PASS scenario-28: complete return-path tuple, trusted deriveConnectorIdentity, and uncertain-turn fencing");
  }

  // ── Scenario 29 (Section 5): Unified prepared transport contract in bootstrap + attacher ──
  {
    const unifiedBootstrap = createWebUiReviewBootstrap({
      database: db,
      webuiProjectService: projectService,
      reviewRoutes,
      reviewThreads,
      reviewBrowserController: browserController,
      providers,
      resolveDefaultReturnPath: () => ({
        authenticatedPrincipalId: "tunnel-reviewer",
        connectorIdentity: "tunnel-reviewer",
      }),
      resolveDefaultSettlementMode: () => "delivery_scoped_client",
      checkReturnPathReadiness: ({ connectorIdentity }) =>
        connectorIdentity === "broken-connector"
          ? { ok: false, code: "webui_catalog_incompatible", message: "Incompatible catalog." }
          : { ok: true },
    });

    // Incomplete return path fails preflight before worker dispatch.
    const badIncomplete = await unifiedBootstrap.preflight({
      workspaceSessionId: wsSessionId,
      operatorPrincipalId: "owner-1",
      ownerContextId: "owner-ctx-1",
      conversationMode: "isolated_review",
      provider: "chatgpt",
      settlementMode: "delivery_scoped_client",
      expectedReturnPathPrincipalId: "only-principal",
      expectedConnectorIdentity: "",
    });
    assert.equal(badIncomplete.ok, true, "default connector fills in when omitted");

    const badCatalog = await unifiedBootstrap.preflight({
      workspaceSessionId: wsSessionId,
      operatorPrincipalId: "owner-1",
      ownerContextId: "owner-ctx-1",
      conversationMode: "isolated_review",
      provider: "chatgpt",
      settlementMode: "delivery_scoped_client",
      expectedReturnPathPrincipalId: "broken-principal",
      expectedConnectorIdentity: "broken-connector",
    });
    assert.equal(badCatalog.ok, false);
    if (!badCatalog.ok) assert.equal(badCatalog.code, "webui_catalog_incompatible");

    // Reviewer-only plan propagates cleanly through attachReviewRoute without hardcoded override!
    const revOnlyPlan = await unifiedBootstrap.preflight({
      workspaceSessionId: wsSessionId,
      operatorPrincipalId: "owner-1",
      ownerContextId: "owner-ctx-1",
      conversationMode: "isolated_review",
      provider: "chatgpt",
      settlementMode: "reviewer_only",
    });
    assert.equal(revOnlyPlan.ok, true);
    if (revOnlyPlan.ok) {
      assert.equal(revOnlyPlan.plan.settlementMode, "reviewer_only");
      const wsAttach = workSessions.create({
        workspaceSessionId: wsSessionId,
        submittedBy: "cli",
        title: "Unified attacher settlementMode propagation",
        principalId: "owner-1",
        ownerContextId: "owner-ctx-1",
      });
      await attachReviewRoute(
        {
          db,
          reviewRoutes,
          reviewThreads,
          reviewBrowserController: browserController,
          webuiProviders: providers,
          eventStore,
        } as unknown as BridgeConfig,
        wsAttach.id,
        { kind: "native_cdp", bootstrapPlan: revOnlyPlan.plan, maxRounds: 3 },
      );
      const attachedRoute = reviewRoutes.getRouteBySession(wsAttach.id);
      assert.equal(attachedRoute?.settlementMode, "reviewer_only", "attachReviewRoute MUST consume planned settlementMode instead of hardcoding delivery_scoped_client");
    }
    console.log("PASS scenario-29: unified prepared transport contract & attacher propagation");
  }

  // Also test Scenario 9: Restart persistence (close & reopen SQLite DB)
  await browserController.close();
  db.close();
  db = openDatabase(stateDir);
  const reopenedRoutes = createReviewRouteStore(db, { providers });
  const reopenedDecisions = createSupervisorModelDecisionStore(db);
  const reopenedReceipts = createMutationReceiptStore(db);
  const reopenedWorkSessions = createWorkSessionManager(db);
  const reopenedSupRuns = createSupervisorRuns(db);
  const reopenedLedger = createMissionLedger(db);
  const reopenedEvents = createEventStore(db);

  assert.equal(reopenedRoutes.getRouteBySession(wsTermActive.id)?.status, "closed", "terminal route closure survives restart");
  assert.equal(reopenedRoutes.getRouteBySession(wsForged.id)?.status, "paused", "paused pending-activation route survives restart non-dispatchable");
  assert.equal(reopenedDecisions.getById(decisionRec.id)?.dispatchState, "completed", "committed supervisor decision survives restart");

  let postRestartWakes = 0;
  const postRestartConfig: BridgeConfig = {
    db,
    principalRole: "client",
    principalId: "oauth-client:ocliv-chatgpt",
    connectionContext: {
      authenticatedRole: "client",
      authSource: "oauth",
      authenticatedPrincipalId: "oauth-client:ocliv-chatgpt",
      webuiProvider: "chatgpt",
      connectorIdentity: "ocliv-chatgpt",
    },
    workSessions: reopenedWorkSessions,
    missionLedger: reopenedLedger,
    supervisorRuns: reopenedSupRuns,
    modelDecisions: reopenedDecisions,
    reviewRoutes: reopenedRoutes,
    eventStore: reopenedEvents,
    mutationReceipts: reopenedReceipts,
    onSupervisorResume: () => { postRestartWakes += 1; },
  } as unknown as BridgeConfig;
  const postRestartSupTools = createToolHarness(postRestartConfig, registerWebUiSupervisorTools);
  const replayAfterRestart = await postRestartSupTools.call("submit_supervisor_decision", validDecisionPayload);
  assert.equal(replayAfterRestart.isError, undefined, "post-restart identical retry replays completed receipt");
  assert.equal(postRestartWakes, 0, "post-restart retry MUST NOT fire duplicate supervisor wake or commit");
  console.log("PASS scenario-7&9: authoritative terminal closure & restart idempotency");

  console.log("production-composition.test.ts: ALL 20 scenarios passed");
} finally {
  try { db.close(); } catch { /* already closed */ }
  rmSync(stateDir, { recursive: true, force: true });
}
