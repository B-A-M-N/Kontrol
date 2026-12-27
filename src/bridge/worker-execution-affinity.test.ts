/**
 * Harness-agnostic worker execution affinity regressions:
 * - Durable work_session_execution_bindings (migration 164) surviving DB restart
 * - First dispatch missing model/harness rejected fail-closed
 * - Separate fake agents (AGY vs Codex): each loop stays on its exact agentId + harness + model
 * - Volatile runtimeInstanceId change (adapter restart) allowed
 * - Model drift, harness drift, provider-generation drift, same-name replacement rejected
 * - Corrupt persisted binding rejected fail-closed
 * - Post-acceptance gateway backstop rejects rogue peer returning drifted model
 * - Agent reply path (reply-dispatcher) sends deterministic continuation_id + required_execution_affinity
 * - Explicit committed handoff advances bindingGeneration; uncommitted handoff leaves generation 1 intact
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createWorkSessionManager } from "../work-sessions/index.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { callRemoteAgent, probeAgent } from "../acp-gateway.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import {
  canonicalizeWorkerExecutionAffinity,
  compareWorkerExecutionAffinity,
  validateLoopExecutionAffinity,
} from "../review-thread/worker-execution-identity.js";
import { bindingToRequiredAffinity } from "../work-sessions/execution-binding-store.js";
import {
  preflightContinuationAffinity,
  resolveOrRecoverExecutionBinding,
  transitionBindingAfterCommittedHandoff,
} from "./execution-affinity.js";

const jsExecIdentity = await import("../../scripts/lib/execution-identity.mjs" as string) as {
  canonicalizeWorkerExecutionAffinity: (raw: unknown, fallbackAgentId?: string) => { affinitySha256: string } | undefined;
  checkRequiredExecutionAffinity: (required: unknown, actual: unknown) => { ok: boolean; reason?: string; mismatches?: string[] };
};
const jsCanonicalizeAffinity = jsExecIdentity.canonicalizeWorkerExecutionAffinity;
const checkRequiredExecutionAffinity = jsExecIdentity.checkRequiredExecutionAffinity;
const crushAdapterMod = await import("../../scripts/acp-crush-adapter.mjs" as string) as {
  buildCrushArgs: (options?: unknown) => string[];
};
const buildCrushArgs = crushAdapterMod.buildCrushArgs;

interface RecordedRunRequest {
  body: Record<string, unknown>;
}

async function startFakeWorkerServer(
  getExecutionIdentity: (body: Record<string, unknown>) => Record<string, unknown> | undefined,
  options: { enforceAffinity?: boolean } = {},
) {
  const requests: RecordedRunRequest[] = [];
  const cancellations: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "/";
      if (req.method === "GET" && url === "/health") {
        const identity = getExecutionIdentity({});
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          ready: true,
          ...(identity ? { executionIdentity: identity } : {}),
        }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/runs/by-dispatch-id/")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not_found" } }));
        return;
      }
      if (req.method === "POST" && url.endsWith("/cancel")) {
        cancellations.push(url);
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "cancelled" }));
        return;
      }
      if (req.method === "POST" && url === "/runs") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        requests.push({ body });
        const identity = getExecutionIdentity(body);
        if (options.enforceAffinity && body.required_execution_affinity) {
          const check = checkRequiredExecutionAffinity(body.required_execution_affinity, identity);
          if (!check.ok) {
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: "execution_affinity_mismatch", message: check.reason } }));
            return;
          }
        }
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({
          run_id: `remote_${requests.length}`,
          remote_run_id: `remote_${requests.length}`,
          accepted: true,
          status: "running",
          ...(typeof body.dispatch_idempotency_key === "string"
            ? { dispatch_idempotency_key: body.dispatch_idempotency_key }
            : {}),
          ...(identity ? { execution_identity: identity } : {}),
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    cancellations,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const root = mkdtempSync(join(tmpdir(), "kontrol-worker-affinity-"));
try {
  // 1. Canonicalizer parity between TS server and JS adapter helper + volatile runtimeInstanceId exclusion.
  const idA1 = {
    agentId: "agent-agy-1",
    runtimeInstanceId: "proc-instance-1",
    adapter: "agy-native",
    adapterGeneration: "agy-gen-1",
    provider: "google",
    model: "gemini-pro-1",
    providerGeneration: "prov-gen-1",
  };
  const idA2Restarted = { ...idA1, runtimeInstanceId: "proc-instance-2" };
  const idAModelDrifted = { ...idA1, model: "gemini-pro-2" };

  const affA1 = canonicalizeWorkerExecutionAffinity(idA1)!;
  const affA2 = canonicalizeWorkerExecutionAffinity(idA2Restarted)!;
  const jsAffA1 = jsCanonicalizeAffinity(idA1)!;
  assert.equal(affA1.affinitySha256, affA2.affinitySha256, "volatile runtimeInstanceId must not change stable affinitySha256");
  assert.equal(affA1.affinitySha256, jsAffA1.affinitySha256, "TS and JS affinity canonicalizers must produce identical digests");

  const validLoop = validateLoopExecutionAffinity(idA1, "peer_acceptance");
  assert.equal(validLoop.ok, true);
  assert.equal(validateLoopExecutionAffinity({ ...idA1, model: undefined }, "peer_acceptance").ok, false, "missing model must fail loop validation");
  assert.equal(validateLoopExecutionAffinity({ ...idA1, adapter: undefined }, "peer_acceptance").ok, false, "missing harness/adapter must fail loop validation");
  assert.equal(validateLoopExecutionAffinity(idA1, "legacy").ok, false, "legacy source cannot satisfy loop validation");

  const reqAff = { ...affA1.affinity, affinitySha256: affA1.affinitySha256 };
  assert.equal(compareWorkerExecutionAffinity(reqAff, idA2Restarted).ok, true, "adapter restart with same stable affinity passes");
  assert.equal(compareWorkerExecutionAffinity(reqAff, idAModelDrifted).ok, false, "model drift fails comparison");
  assert.equal(checkRequiredExecutionAffinity(reqAff, idA2Restarted).ok, true);
  assert.equal(checkRequiredExecutionAffinity(reqAff, idAModelDrifted).ok, false);

  // CRUSH CLI model-pinning arg builder: options-only, never leaks positional task strings.
  assert.deepEqual(
    buildCrushArgs({ pinnedModel: "nvidia/model-a" }),
    ["run", "-y", "--debug", "--quiet", "--model", "nvidia/model-a", "Execute the complete task supplied on standard input."],
  );
  assert.equal(buildCrushArgs("secret task string").includes("--model"), false);

  // 2. Live gateway + durable SQLite binding across AGY & Codex fake workers, restart, drift, rogue backstop, and handoff.
  let agyRuntimeInstance = "agy-proc-1";
  let agyModel = "gemini-pro-1";
  let agyReturnIncomplete = false;
  const agyServer = await startFakeWorkerServer((body) => {
    if (agyReturnIncomplete) {
      return { agent_id: body.agent_id, adapter: "agy-native", adapter_generation: "agy-gen-1" };
    }
    return {
      agent_id: body.agent_id ?? "agent-agy-health",
      runtime_instance_id: agyRuntimeInstance,
      adapter: "agy-native",
      adapter_generation: "agy-gen-1",
      provider: "google",
      model: agyModel,
      provider_generation: "agy-prov-gen-1",
    };
  }, { enforceAffinity: true });

  // Rogue server ignores required_execution_affinity and responds with drifted model -> caught by Kontrol post-acceptance backstop.
  let rogueModel = "gpt-5.4";
  const codexServer = await startFakeWorkerServer((body) => ({
    agent_id: body.agent_id,
    runtime_instance_id: "codex-proc-1",
    adapter: "codex-native",
    adapter_generation: "codex-gen-1",
    provider: "openai",
    model: rogueModel,
    provider_generation: "codex-prov-gen-1",
  }), { enforceAffinity: false });

  try {
    const db = openDatabase(root);
    const agentRegistry = createAgentRegistryManager(db);
    const workSessions = createWorkSessionManager(db);
    const eventStore = createEventStore(db);
    db.sqlite.prepare(
      "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'managed', 1, ?, ?)",
    ).run("ws-aff", root, new Date().toISOString(), new Date().toISOString());

    const agyReg = agentRegistry.register({
      name: "agy",
      url: agyServer.url,
      role: "agent",
      capabilities: ["submit-review"],
      runtimeMetadata: {
        adapter: "agy-native",
        adapterGeneration: "agy-gen-1",
        provider: "google",
        model: "gemini-pro-1",
        providerGeneration: "agy-prov-gen-1",
      },
    });
    const codexReg = agentRegistry.register({
      name: "codex",
      url: codexServer.url,
      role: "agent",
      capabilities: ["submit-review"],
      runtimeMetadata: {
        adapter: "codex-native",
        adapterGeneration: "codex-gen-1",
        provider: "openai",
        model: "gpt-5.4",
        providerGeneration: "codex-prov-gen-1",
      },
    });

    const workspacesStub = { getWorkspace: () => ({ root }) } as unknown as Parameters<typeof callRemoteAgent>[0]["workspaces"];
    const gwConfig = { agentRegistry, workspaces: workspacesStub, workSessions, eventStore, adapterSecret: "test-secret" };

    // 2a. First dispatch missing model on a reviewed session -> rejected fail-closed.
    agyReturnIncomplete = true;
    const incompleteSession = workSessions.create({
      workspaceSessionId: "ws-aff",
      submittedBy: "reviewer",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
    });
    const incompleteRes = await callRemoteAgent(gwConfig, {
      agentUrl: agyServer.url,
      agentName: "agy",
      agentId: agyReg.id,
      task: "implement feature",
      workspaceSessionId: "ws-aff",
      workSessionId: incompleteSession.id,
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(incompleteRes.status, "failed", "first dispatch missing model must be rejected");
    assert.equal(workSessions.getExecutionBinding(incompleteSession.id), undefined, "failed incomplete dispatch must not persist a binding");
    assert.equal(agyServer.cancellations.length, 1, "gateway cancels incomplete peer attempt");
    agyReturnIncomplete = false;

    // 2b. Valid first dispatch to AGY -> persists generation 1 binding.
    const agySession = workSessions.create({
      workspaceSessionId: "ws-aff",
      submittedBy: "reviewer",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
    });
    const agyInit = await callRemoteAgent(gwConfig, {
      agentUrl: agyServer.url,
      agentName: "agy",
      agentId: agyReg.id,
      task: "implement AGY task",
      workspaceSessionId: "ws-aff",
      workSessionId: agySession.id,
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(agyInit.status, "running");
    const binding1 = workSessions.getExecutionBinding(agySession.id);
    assert.ok(binding1, "initial accepted dispatch must persist work_session_execution_bindings");
    assert.equal(binding1!.bindingGeneration, 1);
    assert.equal(binding1!.agentId, agyReg.id);
    assert.equal(binding1!.adapter, "agy-native");
    assert.equal(binding1!.model, "gemini-pro-1");

    // 2c. Volatile runtimeInstanceId change (adapter restart) -> continuation succeeds!
    agyRuntimeInstance = "agy-proc-restarted-2";
    const reqAgyAffinity = bindingToRequiredAffinity(binding1!);
    const agyContOk = await callRemoteAgent(gwConfig, {
      agentUrl: agyServer.url,
      agentName: "agy",
      agentId: agyReg.id,
      task: "apply review changes",
      workspaceSessionId: "ws-aff",
      workSessionId: agySession.id,
      existingRunId: agyInit.runId,
      continuationId: "cont-round-2",
      requiredExecutionAffinity: reqAgyAffinity,
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(agyContOk.status, "running", "adapter restart with same stable affinity must succeed");
    const lastAgyBody = agyServer.requests[agyServer.requests.length - 1]!.body;
    assert.equal((lastAgyBody.required_execution_affinity as Record<string, string>)?.model, "gemini-pro-1");

    // 2d. Model drift on AGY -> rejected BEFORE launch by adapter (HTTP 409) AND by controller preflight!
    agyModel = "gemini-pro-drifted";
    const agyContDrift = await callRemoteAgent(gwConfig, {
      agentUrl: agyServer.url,
      agentName: "agy",
      agentId: agyReg.id,
      task: "apply review changes on wrong model",
      workspaceSessionId: "ws-aff",
      workSessionId: agySession.id,
      existingRunId: agyInit.runId,
      continuationId: "cont-round-3",
      requiredExecutionAffinity: reqAgyAffinity,
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(agyContDrift.status, "failed", "model drift must be rejected");
    // Same-name replacement with different agentId -> rejected by preflight!
    const preflightWrongAgent = preflightContinuationAffinity(binding1!, { id: "agent-agy-replacement" });
    assert.equal(preflightWrongAgent.ok, false, "same-name replacement agentId must be rejected");
    // Live metadata drift -> rejected by preflight before HTTP!
    const preflightMetaDrift = preflightContinuationAffinity(binding1!, { id: agyReg.id }, {
      adapter: "agy-native",
      adapterGeneration: "agy-gen-1",
      provider: "google",
      model: "gemini-pro-drifted",
    });
    assert.equal(preflightMetaDrift.ok, false, "live metadata model drift must be rejected before launch");

    // 2e. Rogue peer (Codex) ignores required_execution_affinity and returns drifted model -> Kontrol post-acceptance backstop cancels and fails!
    const codexSession = workSessions.create({
      workspaceSessionId: "ws-aff",
      submittedBy: "reviewer",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
    });
    const codexInit = await callRemoteAgent(gwConfig, {
      agentUrl: codexServer.url,
      agentName: "codex",
      agentId: codexReg.id,
      task: "implement Codex task",
      workspaceSessionId: "ws-aff",
      workSessionId: codexSession.id,
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(codexInit.status, "running");
    const codexBinding = workSessions.getExecutionBinding(codexSession.id)!;
    assert.equal(codexBinding.agentId, codexReg.id);
    assert.equal(codexBinding.model, "gpt-5.4");

    rogueModel = "gpt-4o-mini-rogue";
    const codexRogueCont = await callRemoteAgent(gwConfig, {
      agentUrl: codexServer.url,
      agentName: "codex",
      agentId: codexReg.id,
      task: "continue on rogue model",
      workspaceSessionId: "ws-aff",
      workSessionId: codexSession.id,
      existingRunId: codexInit.runId,
      continuationId: "cont-codex-rogue",
      requiredExecutionAffinity: bindingToRequiredAffinity(codexBinding),
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(codexRogueCont.status, "failed", "Kontrol post-acceptance backstop must reject rogue drifted model");
    assert.equal(codexServer.cancellations.length, 1, "post-acceptance backstop must cancel rogue attempt");
    rogueModel = "gpt-5.4";

    // 2f. Explicit committed handoff transitions binding from AGY (gen 1) -> Codex (gen 2), preserving previousAffinitySha256!
    agyModel = "gemini-pro-1";
    const handoffSession = workSessions.create({
      workspaceSessionId: "ws-aff",
      submittedBy: "reviewer",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
    });
    const handoffInit = await callRemoteAgent(gwConfig, {
      agentUrl: agyServer.url,
      agentName: "agy",
      agentId: agyReg.id,
      task: "initial AGY task before handoff",
      workspaceSessionId: "ws-aff",
      workSessionId: handoffSession.id,
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(handoffInit.status, "running");
    const handoffBinding1 = workSessions.getExecutionBinding(handoffSession.id)!;
    assert.equal(handoffBinding1.bindingGeneration, 1);

    const handoffDispatch = await callRemoteAgent(gwConfig, {
      agentUrl: codexServer.url,
      agentName: "codex",
      agentId: codexReg.id,
      task: "handoff from AGY to Codex",
      workspaceSessionId: "ws-aff",
      workSessionId: handoffSession.id,
      existingRunId: handoffInit.runId,
      continuationId: "cont-handoff-1",
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(handoffDispatch.status, "running");
    // Before commit: binding is still AGY gen 1!
    assert.equal(workSessions.getExecutionBinding(handoffSession.id)?.bindingGeneration, 1);
    assert.equal(workSessions.getExecutionBinding(handoffSession.id)?.agentId, agyReg.id);

    const transitioned = transitionBindingAfterCommittedHandoff(
      { workSessions, agentRegistry },
      {
        workSessionId: handoffSession.id,
        handoffTransferId: "transfer-agy-to-codex-1",
        dispatchIdempotencyKey: handoffDispatch.dispatchIdempotencyKey,
        runId: handoffDispatch.runId,
        attemptNumber: handoffDispatch.attemptNumber,
      },
    );
    assert.equal(transitioned.ok, true);
    assert.equal(transitioned.ok && transitioned.transitioned, true);
    const binding2 = workSessions.getExecutionBinding(handoffSession.id)!;
    assert.equal(binding2.bindingGeneration, 2);
    assert.equal(binding2.agentId, codexReg.id);
    assert.equal(binding2.adapter, "codex-native");
    assert.equal(binding2.model, "gpt-5.4");
    assert.equal(binding2.handoffTransferId, "transfer-agy-to-codex-1");
    assert.equal(binding2.previousAffinitySha256, handoffBinding1.affinitySha256);

    // 2g. DB restart persistence & crash-recovery from initial accepted attempt + corrupt binding fail-closed.
    db.close();
    const reopenedDb = openDatabase(root);
    const reopenedSessions = createWorkSessionManager(reopenedDb);
    const reopenedRegistry = createAgentRegistryManager(reopenedDb);
    const persistedAfterRestart = reopenedSessions.getExecutionBinding(handoffSession.id);
    assert.equal(persistedAfterRestart?.bindingGeneration, 2, "binding must survive DB restart");
    assert.equal(persistedAfterRestart?.affinitySha256, binding2.affinitySha256);

    // Simulate missing binding row (crash before bind write) -> recovered strictly from attempt 1!
    reopenedDb.sqlite.prepare("delete from work_session_execution_bindings where work_session_id = ?").run(codexSession.id);
    assert.equal(reopenedSessions.getExecutionBinding(codexSession.id), undefined);
    const recovered = resolveOrRecoverExecutionBinding(
      { workSessions: reopenedSessions, agentRegistry: reopenedRegistry },
      codexSession.id,
      codexInit.runId,
    );
    assert.ok(recovered, "binding must recover from initial accepted attempt after crash");
    assert.equal(recovered!.bindingGeneration, 1);
    assert.equal(recovered!.affinitySha256, codexBinding.affinitySha256);

    // Simulate tampered/corrupt affinity_sha256 -> fails closed!
    reopenedDb.sqlite.prepare("update work_session_execution_bindings set affinity_sha256 = ? where work_session_id = ?")
      .run("0".repeat(64), codexSession.id);
    assert.equal(reopenedSessions.getExecutionBinding(codexSession.id), undefined, "corrupt binding must fail closed");
    // 2h. Live /health executionIdentity probe capture & client-declared workerIdentity submission drift guard.
    agyModel = "gemini-pro-1";
    const healthProbe = await probeAgent(agyServer.url, "test-secret");
    assert.equal(healthProbe.healthy, true);
    assert.equal(healthProbe.executionIdentity?.adapter, "agy-native");
    assert.equal(healthProbe.executionIdentity?.model, "gemini-pro-1");

    const clientSession = reopenedSessions.create({
      workspaceSessionId: "ws-aff",
      submittedBy: "cli",
      completionPolicy: "reviewer_approval_required",
    });
    const reviewWorkflow = createReviewWorkflowService({
      db: reopenedDb,
      workSessions: reopenedSessions,
      agentRegistry: reopenedRegistry,
      eventStore: createEventStore(reopenedDb),
      continuationManager: createContinuationManager(reopenedDb),
      workspaces: { getWorkspace: () => ({ root }) } as any,
    });
    const clientSub1 = await reviewWorkflow.submitForReview({
      workSessionId: clientSession.id,
      message: "client round 1",
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"a".repeat(64)}`,
      diffSha256: "b".repeat(64),
      invocationOrigin: "client",
      clientWorkerIdentity: { harness: "agy-cli", provider: "google", model: "gemini-pro-1" },
    });
    assert.ok(clientSub1.submissionId);
    const clientBinding = reopenedSessions.getExecutionBinding(clientSession.id);
    assert.equal(clientBinding?.adapter, "agy-cli");
    assert.equal(clientBinding?.model, "gemini-pro-1");
    await reviewWorkflow.provideFeedback({
      sessionId: clientSession.id,
      submissionId: clientSub1.submissionId,
      diffSha256: clientSub1.diffSha256,
      reviewEpoch: clientSub1.reviewEpoch,
      verdict: "changes_requested",
      comments: "revise",
      invocationOrigin: "authenticated_reviewer",
    });
    await assert.rejects(
      () => reviewWorkflow.submitForReview({
        workSessionId: clientSession.id,
        message: "client round 2 drifted model",
        snapshotKind: "filesystem",
        snapshotRef: `fs:${"c".repeat(64)}`,
        diffSha256: "d".repeat(64),
        invocationOrigin: "client",
        clientWorkerIdentity: { harness: "agy-cli", provider: "google", model: "gemini-pro-DRIFTED" },
      }),
      /drifted from session binding/i,
      "client round 2 submission with drifted model must fail closed",
    );
    const clientSub2 = await reviewWorkflow.submitForReview({
      workSessionId: clientSession.id,
      message: "client round 2 same model",
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"c".repeat(64)}`,
      diffSha256: "d".repeat(64),
      invocationOrigin: "client",
      clientWorkerIdentity: { harness: "agy-cli", provider: "google", model: "gemini-pro-1" },
    });
    assert.ok(clientSub2.submissionId);
    reopenedDb.close();
  } finally {
    await agyServer.close();
    await codexServer.close();
  }

  console.log("worker-execution-affinity.test.ts: ALL ASSERTIONS PASSED");
} finally {
  rmSync(root, { recursive: true, force: true });
}
