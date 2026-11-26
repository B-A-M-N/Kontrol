import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inspectDeploymentTransaction,
  installProductionCliLauncher,
  renderServiceComponentUnit,
  retireStaleTmuxGeneration,
  type ServicePaths,
} from "../service.js";
import { resolveActiveGeneration } from "./active-generation.js";
import { LATEST_SCHEMA_VERSION } from "../db/migrations.js";
import { treeContentSha256 } from "../release-integrity.js";
import { servicePaths } from "../service.js";
import { writeRollbackCapsule } from "./rollback-capsule.js";
import { projectReleaseState } from "../release-states.js";
import { openDatabase } from "../db/client.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createEventStore } from "../event-log.js";
import { makeReviewBarrier } from "../acp/http/review-barrier.js";
import { evaluateOperationalQualification } from "../qualification/operational-status.js";
import { RuntimeQualificationReceiptStore } from "../qualification/runtime-receipts.js";
import { deriveAgentSubjectFingerprint } from "../qualification/runtime-qualification.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-release-gov-"));
try {
  // ── 1. retireStaleTmuxGeneration + resolveActiveGeneration ──
  const stateDir = join(dir, "state");
  const releasesRoot = join(dir, "releases");
  const buildId = "aaaabbbbccccdddd";
  const artifactPath = join(releasesRoot, buildId);
  mkdirSync(artifactPath, { recursive: true });
  writeFileSync(join(artifactPath, "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
  writeFileSync(join(artifactPath, "build-meta.json"), JSON.stringify({ buildId, contentSha256: "a".repeat(64) }));
  mkdirSync(stateDir, { recursive: true });

  // Seed a stale active tmux generation from a different artifact track (checkout).
  writeFileSync(join(stateDir, "generation.json"), JSON.stringify({
    status: "active",
    activeBuildId: "oldtmux1234567890",
    artifactPath: "/tmp/some-checkout/releases/oldtmux1234567890",
  }));
  writeFileSync(join(stateDir, "service.json"), JSON.stringify({
    buildId,
    artifactPath,
    serviceName: "kontrol-core.service",
    deploymentId: "tx-1",
    installedAt: new Date().toISOString(),
  }));

  const beforeRetire = resolveActiveGeneration({ stateDir });
  assert.equal(beforeRetire?.buildId, buildId);
  assert.equal(beforeRetire?.ignoredGenerationTrack, "/tmp/some-checkout/releases/oldtmux1234567890");

  const retired = retireStaleTmuxGeneration(stateDir, { buildId, artifactPath });
  assert.equal(retired, true);
  const genAfter = JSON.parse(readFileSync(join(stateDir, "generation.json"), "utf8")) as Record<string, unknown>;
  assert.equal(genAfter.status, "inactive");
  assert.equal(genAfter.retiredBy, "systemd");
  assert.equal(genAfter.supersededBySystemdBuildId, buildId);

  const afterRetire = resolveActiveGeneration({ stateDir });
  assert.equal(afterRetire?.buildId, buildId);
  assert.equal(afterRetire?.ignoredGenerationTrack, undefined, "retired tmux generation is no longer reported as a competing track");

  // ── 2. installProductionCliLauncher (independent of source checkout) ──
  const paths: ServicePaths = {
    dataRoot: dir,
    releasesRoot,
    statePath: join(stateDir, "service.json"),
    stateDir,
    unitPath: join(dir, "kontrol-core.service"),
    environmentFile: join(dir, "environment"),
    serviceName: "kontrol-core.service",
  };
  const launcherPath = installProductionCliLauncher(paths);
  assert.equal(existsSync(launcherPath), true);
  const resolvedOut = execFileSync(launcherPath, [], {
    env: { ...process.env, KONTROL_CLI_RESOLVE_ONLY: "true", KONTROL_STATE_DIR: stateDir },
    encoding: "utf8",
  });
  const resolvedJson = JSON.parse(resolvedOut) as { buildId?: string; mode?: string; source?: string; artifactPath?: string };
  assert.equal(resolvedJson.buildId, buildId);
  assert.equal(resolvedJson.mode, "production_launcher");
  assert.equal(resolvedJson.source, "committed_service");

  // ── 3. inspectDeploymentTransaction distinguishes commit, rollback, rollback_failed, failed, unknown ──
  writeFileSync(join(stateDir, "server.identity.json"), JSON.stringify({
    buildId,
    artifactPath,
    pid: process.pid,
  }));
  writeFileSync(join(stateDir, "deployment.tx-commit.json"), JSON.stringify({
    deploymentId: "tx-commit",
    operation: "upgrade",
    stage: "commit",
    outcome: "committed",
    previous: { buildId: "prev111122223333" },
    candidate: { buildId },
    updatedAt: new Date().toISOString(),
  }));
  const txCommit = inspectDeploymentTransaction(paths, "tx-commit");
  assert.equal(txCommit.status, "commit");

  writeFileSync(join(stateDir, "deployment.tx-rollback.json"), JSON.stringify({
    deploymentId: "tx-rollback",
    operation: "upgrade",
    stage: "commit",
    outcome: "rolled_back",
    previous: { buildId },
    candidate: { buildId: "badcand1234567890" },
    error: "candidate readiness failed",
    updatedAt: new Date().toISOString(),
  }));
  const txRollback = inspectDeploymentTransaction(paths, "tx-rollback");
  assert.equal(txRollback.status, "rollback");

  writeFileSync(join(stateDir, "deployment.tx-rbfail.json"), JSON.stringify({
    deploymentId: "tx-rbfail",
    operation: "upgrade",
    stage: "rollback_failed",
    error: "rollback failed",
    updatedAt: new Date().toISOString(),
  }));
  assert.equal(inspectDeploymentTransaction(paths, "tx-rbfail").status, "rollback_failed");
  assert.equal(inspectDeploymentTransaction(paths, "tx-nonexistent").status, "unknown");

  // ── 4. renderServiceComponentUnit injects build/artifact/generation + non-secret env ──
  const unitText = renderServiceComponentUnit(
    {
      name: "adapter-hermes",
      kind: "adapter",
      command: ["node", "@ARTIFACT/scripts/acp-hermes-native-adapter.mjs"],
      port: 9911,
      required: true,
      env: { HERMES_ACP_ADAPTER_PORT: "9911" },
    },
    {
      artifactPath,
      buildId,
      environmentFile: paths.environmentFile,
      workingDirectory: dir,
    },
  );
  assert.match(unitText, new RegExp(`KONTROL_EXPECTED_BUILD_ID=${buildId}`));
  assert.match(unitText, new RegExp(`KONTROL_LAUNCH_GENERATION_ID=${buildId}`));
  assert.match(unitText, /HERMES_ACP_ADAPTER_PORT=9911/);

  // ── 5. evaluateCompletion naturally terminalizes agent_completion + releases lease ──
  const dbDir = join(dir, "db");
  const db = openDatabase(dbDir);
  const workspaceStore = new SqliteWorkspaceStore(db);
  const workSessions = createWorkSessionManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const eventStore = createEventStore(db);
  try {
    const ws = workspaceStore.createSession({ id: "ws-agent-comp", root: dir });
    const session = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "reviewer",
      completionPolicy: "agent_completion",
    });
    const lease = workSessions.acquireWorkspaceLease({
      canonicalRoot: dir,
      workspaceSessionId: ws.id,
      workSessionId: session.id,
      leaseKind: "modify",
    });
    assert.equal(lease.acquired, true);
    const run = agentRegistry.createRun({
      agentName: "hermes-agent",
      agentId: "agent-1",
      workspaceSessionId: ws.id,
      workSessionId: session.id,
      inputTask: "done",
    });
    const barrier = makeReviewBarrier({
      workspaces: { getWorkspace: () => ({ id: ws.id, root: dir, mode: "checkout" }) } as never,
      workSessions,
      agentRegistry,
      eventStore,
      effectiveWebhookPolicy: { enabled: false, allowedHosts: [] },
      sseClients: new Map(),
      sseHistory: new Map(),
      agentMap: new Map(),
      database: db,
    });
    await barrier.evaluateCompletion(run.runId, session.id);
    assert.equal(workSessions.get(session.id)?.status, "completed", "agent_completion must naturally reach completed");
    assert.equal(workSessions.getActiveWorkspaceLease(dir), undefined, "agent_completion must naturally release checkout lease");

    // Sleeping-resume guard: an active agent_reply_waits row with resume_on_reply=1
    // must keep an agent_completion session open so ReplyDispatcher can resume attempt 2.
    const sleepingSession = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "reviewer",
      completionPolicy: "agent_completion",
    });
    const sleepingRun = agentRegistry.createRun({
      agentName: "hermes-agent",
      agentId: "agent-1",
      workspaceSessionId: ws.id,
      workSessionId: sleepingSession.id,
      inputTask: "ask and sleep",
    });
    const nowIso = new Date().toISOString();
    db.sqlite.prepare(
      "insert into agent_messages (id, work_session_id, kind, status, title, body, created_at) values (?, ?, 'clarification_request', 'open', 'Q', 'A?', ?)",
    ).run("msg-sleep-1", sleepingSession.id, nowIso);
    db.sqlite.prepare(
      "insert into agent_reply_waits (id, message_id, work_session_id, run_id, worker_attempt, expects_reply, resume_on_reply, active, created_at, updated_at) values (?, ?, ?, ?, 1, 1, 1, 1, ?, ?)",
    ).run("wait-sleep-1", "msg-sleep-1", sleepingSession.id, sleepingRun.runId, nowIso, nowIso);
    await barrier.evaluateCompletion(sleepingRun.runId, sleepingSession.id);
    assert.equal(workSessions.get(sleepingSession.id)?.status, "in_progress", "active resume_on_reply wait must keep session open");

    // ── 6. evaluateOperationalQualification rejects cross-generation adapter drift ──
    const driftedAgent = agentRegistry.register({
      name: "hermes-agent",
      url: "http://127.0.0.1:9911",
      role: "agent",
      capabilities: ["code", "native-reply-resume"],
      runtimeMetadata: {
        adapter: "hermes-native",
        adapterGeneration: "stalebuild000000",
        adapterBuildId: "stalebuild000000",
      },
    });
    const fp = deriveAgentSubjectFingerprint("worker_cancellation", {
      buildId,
      agentId: driftedAgent.id,
      agentGeneration: "stalebuild000000",
    });
    const receiptStore = new RuntimeQualificationReceiptStore(db.db);
    receiptStore.record({
      kind: "worker_cancellation",
      buildId,
      serverVersion: "1.0.4",
      toolSurfaceVersion: "1.0.4",
      subjectFingerprint: fp,
      status: "passed",
      assuranceClass: "strict_import",
      agentId: driftedAgent.id,
      evidence: {
        observedStates: ["in_progress", "cancelled"],
        leaseReleased: true,
        remoteTerminationConfirmed: true,
        staleAttemptRejected: true,
        executionIdentitySha256: "c".repeat(64),
      },
    });
    const statusWithDrift = evaluateOperationalQualification({
      db,
      buildIdentity: buildId,
      toolSurfaceVersion: "1.0.4",
      targetAgentName: "hermes-agent",
    });
    const cancelItem = statusWithDrift.items.find((i) => i.kind === "worker_cancellation");
    assert.equal(cancelItem?.state, "stale", "cross-generation adapter build drift must prevent qualified state");
    assert.match(cancelItem?.reason ?? "", /cross-generation drift/);
  } finally {
    agentRegistry.close();
    workspaceStore.close();
    db.close();
  }
  // ── K-152-002: deployment eligibility is separate from operational qualification ──
  const candidatePath = join(dir, "candidate-release");
  mkdirSync(candidatePath);
  writeFileSync(join(candidatePath, "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
  const candidateId = "ccccddddeeeeffff";
  const baseMeta = {
    version: "1.0.4",
    gitSha: "abc123def456",
    gitDirty: 0,
    buildId: candidateId,
    schemaVersion: LATEST_SCHEMA_VERSION,
    releaseFormatVersion: 5,
    buildTimestamp: new Date().toISOString(),
    workspaceAppBuildId: "ef2c1aae01a9",
  };
  writeFileSync(join(candidatePath, "build-meta.json"), JSON.stringify(baseMeta));
  const digest = treeContentSha256(candidatePath);
  writeFileSync(join(candidatePath, "build-meta.json"), JSON.stringify({ ...baseMeta, contentSha256: digest }));

  const emptyState = join(dir, "release-state-empty");
  mkdirSync(emptyState);
  const preliminary = projectReleaseState({ artifactPath: candidatePath, stateDir: emptyState });
  assert.equal(preliminary.gates.built.ok, true);
  assert.equal(preliminary.gates.verified.ok, true, `artifact must verify: ${preliminary.gates.verified.blockers.join("; ")}`);
  assert.equal(preliminary.gates.deploymentEligible.ok, false);
  assert.match(preliminary.gates.deploymentEligible.blockers.join(" "), /inferenceVerified/);
  assert.equal(preliminary.state, "VERIFIED", "verified is not deployment eligible until runtime prerequisites pass");

  const qualifiedState = join(dir, "release-state");
  mkdirSync(qualifiedState);
  const statePaths = { ...servicePaths(process.env), stateDir: qualifiedState, dataRoot: qualifiedState };
  const previous = {
    artifactPath: join(releasesRoot, "previous"),
    buildId: "oldbuild1234567890",
    contentSha256: "a".repeat(64),
    schemaVersion: LATEST_SCHEMA_VERSION,
    minReadableSchemaVersion: 0,
    maxReadableSchemaVersion: LATEST_SCHEMA_VERSION,
    serviceName: "kontrol-core.service",
    deploymentId: "dep-1",
    installedAt: new Date().toISOString(),
  };
  writeFileSync(join(qualifiedState, "service.json"), JSON.stringify(previous));
  writeFileSync(join(qualifiedState, "deployment.dep-1.json"), JSON.stringify({
    deploymentId: "dep-1",
    operation: "upgrade",
    stage: "commit",
    outcome: "committed",
    updatedAt: new Date().toISOString(),
    previous,
  }));
  writeRollbackCapsule({
    paths: statePaths,
    deploymentId: "dep-1",
    previous,
    preMutationLiveSchema: LATEST_SCHEMA_VERSION,
    unitSnapshot: new Map(),
    environmentSnapshot: null,
    previousMembers: [],
    previousEnablement: new Map(),
  });
  const eligible = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: qualifiedState,
    runtimePrerequisites: { inferenceVerified: true, schemaContractOk: true },
  });
  assert.equal(eligible.gates.deploymentEligible.ok, true, eligible.gates.deploymentEligible.blockers.join("; "));
  assert.equal(eligible.state, "DEPLOYMENT_ELIGIBLE", "eligible does not require postdeployment receipts");
  assert.equal(eligible.gates.operationalQualified, false);

  writeFileSync(join(qualifiedState, "service.json"), JSON.stringify({
    ...previous,
    buildId: candidateId,
    artifactPath: candidatePath,
  }));
  const deployed = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: qualifiedState,
    runtimePrerequisites: { inferenceVerified: true, schemaContractOk: true },
  });
  assert.equal(deployed.gates.deployed, true);
  assert.equal(deployed.state, "DEPLOYED_UNQUALIFIED");
  const accepted = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: qualifiedState,
    runtimePrerequisites: { inferenceVerified: true, schemaContractOk: true },
    operationalQualified: true,
    productionAccepted: true,
  });
  assert.equal(accepted.state, "PRODUCTION_ACCEPTED");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("release-governance.test.ts: all assertions passed");
