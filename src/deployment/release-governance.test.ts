import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { processStartToken } from "../runtime-identity.js";
import { writeRollbackCapsule } from "./rollback-capsule.js";
import { projectReleaseState } from "../release-states.js";
import { signEvidence, type EvidenceEnvelope } from "../evidence-envelope.js";
import {
  checkQualificationWindowDispatchAdmission,
  closeQualificationWindow,
  evaluateQualificationWindow,
  openQualificationWindow,
  qualificationWindowPath,
  readQualificationWindow,
  readQualificationWindowState,
} from "./qualification-window.js";
import { acceptProductionRelease } from "../qualification/production-acceptance.js";
import { projectLiveOperationalQualification } from "../qualification/live-projection.js";
import {
  writeDeploymentAdmissionEvidence,
  writeInferenceEvidence,
  writeTestReportEvidence,
} from "../release-evidence.js";
import { dispatchToRegisteredAgent } from "../bridge/dispatch/execution.js";
import { dispatchScheduledJob } from "../scheduling/scheduled-job-dispatch.js";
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
  const resolvedOut = execFileSync(process.execPath, [launcherPath], {
    env: { ...process.env, KONTROL_CLI_RESOLVE_ONLY: "true", KONTROL_STATE_DIR: stateDir },
    encoding: "utf8",
  });
  const resolvedJson = JSON.parse(resolvedOut) as { buildId?: string; mode?: string; source?: string; artifactPath?: string };
  assert.equal(resolvedJson.buildId, buildId);
  assert.equal(resolvedJson.mode, "production_launcher");
  assert.equal(resolvedJson.source, "committed_service");

  // ── 2b. K-REV-086: Production CLI launcher rejects PID-reused stale server.identity.json ──
  const staleArtifactPath = join(releasesRoot, "stale999988887777");
  mkdirSync(staleArtifactPath, { recursive: true });
  writeFileSync(join(staleArtifactPath, "cli.js"), "// stale cli\n");
  writeFileSync(join(staleArtifactPath, "build-meta.json"), JSON.stringify({
    buildId: "stale999988887777",
    contentSha256: "stale-sha",
  }));
  // Write a live PID (our own process.pid) paired with a mismatched Linux /proc start token
  // to simulate PID reuse after an old Kontrol process exited.
  writeFileSync(join(stateDir, "server.identity.json"), JSON.stringify({
    buildId: "stale999988887777",
    artifactPath: staleArtifactPath,
    pid: process.pid,
    processStartTime: "proc:999999999999999",
  }));
  const reusedPidOut = execFileSync(process.execPath, [launcherPath], {
    env: { ...process.env, KONTROL_CLI_RESOLVE_ONLY: "true", KONTROL_STATE_DIR: stateDir },
    encoding: "utf8",
  });
  const reusedPidJson = JSON.parse(reusedPidOut) as { buildId?: string; source?: string };
  assert.equal(reusedPidJson.buildId, buildId, "PID-reused stale identity must be ignored in favor of committed service.json");
  assert.equal(reusedPidJson.source, "committed_service", "PID-reused stale identity must fall back to committed_service");

  // On Linux, missing/empty or non-proc (`started:`) generation tokens MUST also be rejected.
  if (process.platform === "linux") {
    for (const badToken of [undefined, "", "started:2026-12-18T00:00:00.000Z"]) {
      writeFileSync(join(stateDir, "server.identity.json"), JSON.stringify({
        buildId: "stale999988887777",
        artifactPath: staleArtifactPath,
        pid: process.pid,
        ...(badToken !== undefined ? { processStartTime: badToken } : {}),
      }));
      const badTokenOut = execFileSync(process.execPath, [launcherPath], {
        env: { ...process.env, KONTROL_CLI_RESOLVE_ONLY: "true", KONTROL_STATE_DIR: stateDir },
        encoding: "utf8",
      });
      const badTokenJson = JSON.parse(badTokenOut) as { buildId?: string; source?: string };
      assert.equal(badTokenJson.buildId, buildId, `Linux launcher must reject missing/non-proc processStartTime (${String(badToken)})`);
      assert.equal(badTokenJson.source, "committed_service");
    }
  }

  // Matching live PID + current processStartToken MUST resolve as live_systemd.
  writeFileSync(join(stateDir, "server.identity.json"), JSON.stringify({
    buildId,
    artifactPath,
    pid: process.pid,
    processStartTime: processStartToken(process.pid),
  }));
  const matchingPidOut = execFileSync(process.execPath, [launcherPath], {
    env: { ...process.env, KONTROL_CLI_RESOLVE_ONLY: "true", KONTROL_STATE_DIR: stateDir },
    encoding: "utf8",
  });
  const matchingPidJson = JSON.parse(matchingPidOut) as { buildId?: string; source?: string };
  assert.equal(matchingPidJson.buildId, buildId);
  assert.equal(matchingPidJson.source, "live_systemd", "matching PID + processStartTime must resolve as live_systemd");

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
  const evidenceBase = {
    candidateBuildId: candidateId,
    contentSha256: digest,
  };
  const testReportPayload = {
    ...evidenceBase,
    status: "passed" as const,
    sourceSha: baseMeta.gitSha,
    testManifestSha256: "f".repeat(64),
  };
  const inferencePayload = {
    ...evidenceBase,
    adapter: "hermes-agent" as const,
    provider: "opencode-go",
    model: "test-model",
    providerConfigFingerprint: "fp".repeat(32),
    executionMode: "interactive_native",
    outcome: "passed" as const,
    observedAt: new Date().toISOString(),
  };
  const seal = <T>(stateDir: string, producer: string, executionId: string, payload: T): EvidenceEnvelope<T> => signEvidence(
    stateDir,
    {
      producer,
      candidateBuildId: candidateId,
      contentSha256: digest,
      executionId,
      observedAt: new Date().toISOString(),
      payload,
    },
  );
  const testReportEmpty = seal(emptyState, "test-manifest", "exec-empty", testReportPayload);
  // qualifiedState is created below; these sealed records are created after it exists.
  let testReport: EvidenceEnvelope<typeof testReportPayload>;
  let inference: EvidenceEnvelope<typeof inferencePayload>;
  const preliminary = projectReleaseState({ artifactPath: candidatePath, stateDir: emptyState });
  assert.equal(preliminary.gates.built.ok, true);
  assert.equal(preliminary.gates.verified.ok, false);
  assert.match(preliminary.gates.verified.blockers.join(" "), /test report/);
  assert.equal(preliminary.state, "BUILT", "no test report cannot advance to VERIFIED");

  const withTests = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: emptyState,
    evidence: { testReport: testReportEmpty },
  });
  assert.equal(withTests.gates.verified.ok, true, withTests.gates.verified.blockers.join("; "));
  assert.equal(withTests.gates.deploymentEligible.ok, false);
  assert.match(withTests.gates.deploymentEligible.blockers.join(" "), /inference preflight/);
  assert.equal(withTests.state, "VERIFIED");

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
  const previousPath = join(releasesRoot, "previous");
  mkdirSync(previousPath, { recursive: true });
  writeFileSync(join(previousPath, "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
  writeFileSync(join(previousPath, "build-meta.json"), JSON.stringify({
    buildId: previous.buildId,
    schemaVersion: LATEST_SCHEMA_VERSION,
    releaseFormatVersion: 5,
  }));
  previous.contentSha256 = treeContentSha256(previousPath);
  writeFileSync(join(previousPath, "build-meta.json"), JSON.stringify({
    buildId: previous.buildId,
    contentSha256: previous.contentSha256,
    schemaVersion: LATEST_SCHEMA_VERSION,
    releaseFormatVersion: 5,
  }));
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
  testReport = seal(qualifiedState, "test-manifest", "exec-1", testReportPayload);
  inference = seal(qualifiedState, "hermes-provider-preflight", "exec-2", inferencePayload);
  const fullEvidence = { testReport, inference };
  const eligible = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: qualifiedState,
    evidence: fullEvidence,
  });
  assert.equal(eligible.gates.deploymentEligible.ok, true, eligible.gates.deploymentEligible.blockers.join("; "));
  assert.equal(eligible.evidence.rollbackRecoversActive, true);
  assert.equal(eligible.state, "DEPLOYMENT_ELIGIBLE", "eligible does not require postdeployment receipts");
  assert.equal(eligible.gates.deployed, false, "committed_service is not a running deployment");

  // A stale runtime record or a mismatched executable cannot advance to deployed.
  writeFileSync(join(qualifiedState, "server.identity.json"), JSON.stringify({
    pid: 999999,
    instanceId: "stale",
    buildId: candidateId,
    buildSha: baseMeta.gitSha,
    processStartTime: "started:stale",
    startedAt: new Date().toISOString(),
    command: "node",
    artifactPath: candidatePath,
  }));
  const stale = projectReleaseState({ artifactPath: candidatePath, stateDir: qualifiedState, evidence: fullEvidence });
  assert.equal(stale.gates.deployed, false, "stale runtime identity is not live deployment evidence");

  writeFileSync(join(qualifiedState, "server.identity.json"), JSON.stringify({
    pid: process.pid,
    instanceId: "live",
    buildId: "differentbuild0001",
    buildSha: baseMeta.gitSha,
    processStartTime: processStartToken(process.pid),
    startedAt: new Date().toISOString(),
    command: "node",
    artifactPath: join(releasesRoot, "differentbuild0001"),
  }));
  const mismatched = projectReleaseState({ artifactPath: candidatePath, stateDir: qualifiedState, evidence: fullEvidence });
  assert.equal(mismatched.gates.deployed, false, "running executable must match the candidate build");

  writeFileSync(join(qualifiedState, "server.identity.json"), JSON.stringify({
    pid: process.pid,
    instanceId: "live-candidate",
    buildId: candidateId,
    buildSha: baseMeta.gitSha,
    processStartTime: processStartToken(process.pid),
    startedAt: new Date().toISOString(),
    command: "node",
    artifactPath: candidatePath,
  }));
  const unready = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: qualifiedState,
    evidence: {
      ...fullEvidence,
      liveRuntime: seal(qualifiedState, "live-runtime", "exec-unready", { ...evidenceBase, buildId: candidateId, toolSurfaceVersion: `1.0.4+${digest}`, ready: false, identitySource: "authenticated_mcp" }),
    },
  });
  assert.equal(unready.gates.deployed, false, "unreachable/unready server cannot be an active deployment");

  const liveRuntime = seal(qualifiedState, "live-runtime", "exec-live", {
    ...evidenceBase,
    buildId: candidateId,
    toolSurfaceVersion: `1.0.4+${digest}`,
    ready: true,
    identitySource: "authenticated_mcp" as const,
  });
  const deployed = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: qualifiedState,
    evidence: { ...fullEvidence, liveRuntime },
  });
  assert.equal(deployed.gates.deployed, true);
  assert.equal(deployed.state, "DEPLOYED_UNQUALIFIED");

  const qualified = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: qualifiedState,
    evidence: {
      ...fullEvidence,
      liveRuntime,
      operationalQualification: seal(qualifiedState, "live-qualification", "exec-qual", {
        ...evidenceBase,
        qualified: true,
        statusSource: "authenticated_mcp" as const,
        observedAt: new Date().toISOString(),
      }),
    },
  });
  assert.equal(qualified.state, "OPERATIONALLY_QUALIFIED");

  const accepted = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: qualifiedState,
    evidence: {
      ...fullEvidence,
      liveRuntime,
      operationalQualification: seal(qualifiedState, "live-qualification", "exec-qual", {
        ...evidenceBase,
        qualified: true,
        statusSource: "authenticated_mcp" as const,
        observedAt: new Date().toISOString(),
      }),
      productionAcceptance: seal(qualifiedState, "operator-acceptance", "exec-accept", {
        ...evidenceBase,
        decision: "accepted" as const,
        operatorAuthenticated: true,
        observedAt: new Date().toISOString(),
      }),
    },
  });
  assert.equal(accepted.state, "PRODUCTION_ACCEPTED");

  // Evidence bound to another candidate never advances state.
  const forged = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: qualifiedState,
    evidence: {
      testReport: { ...testReport, candidateBuildId: "othercandidate000" },
      inference: { ...inference, candidateBuildId: "othercandidate000" },
    },
  });
  assert.equal(forged.state, "BUILT");
  assert.match(forged.gates.verified.blockers.join(" "), /authenticity|different candidate/);

  // Same-candidate affirmative evidence with an invalid producer signature is rejected.
  const unsigned = projectReleaseState({
    artifactPath: candidatePath,
    stateDir: qualifiedState,
    evidence: {
      testReport: { ...testReport, signature: "0".repeat(64) },
      inference,
    },
  });
  assert.equal(unsigned.state, "BUILT");
  assert.match(unsigned.gates.verified.blockers.join(" "), /authenticity/);

  const invalid = projectReleaseState({
    artifactPath: join(dir, "missing-artifact"),
    stateDir: qualifiedState,
    evidence: { testReport, inference, liveRuntime },
  });
  assert.equal(invalid.state, "INVALID", "missing artifact must report INVALID, not BUILT");
  // ── K-152-003 / K-154-008 / K-154-009: qualification window hardening & enforcement ──
  const windowState = join(dir, "qualification-window-state");
  mkdirSync(windowState);
  const now = new Date("2026-11-26T10:00:00.000Z");
  const candidateDigest = digest;
  assert.throws(
    () => openQualificationWindow({
      stateDir: windowState,
      policy: {
        candidateBuildId: candidateId,
        candidateContentSha256: candidateDigest,
        deploymentId: "dep-1",
        requiredQualificationKinds: ["worker_cancellation"],
        expiresAt: "2026-11-26T11:00:00.000Z",
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: false },
      now,
    }),
    /explicit operator confirmation/,
  );
  assert.throws(
    () => openQualificationWindow({
      stateDir: windowState,
      policy: {
        candidateBuildId: candidateId,
        candidateContentSha256: candidateDigest,
        deploymentId: "dep-1",
        requiredQualificationKinds: ["worker_cancellation"],
        expiresAt: "not-a-timestamp",
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "operator-approval-bad-date" },
      now,
    }),
    /valid future timestamp/,
  );
  const window = openQualificationWindow({
    stateDir: windowState,
    policy: {
      candidateBuildId: candidateId,
      candidateContentSha256: candidateDigest,
      deploymentId: "dep-1",
      requiredQualificationKinds: ["worker_cancellation", "native_surface_round_trip"],
      expiresAt: "2026-11-26T11:00:00.000Z",
      failureDisposition: "retain_restricted_pending_operator",
    },
    authorization: { operatorConfirmed: true, confirmationId: "operator-approval-1" },
    now,
  });
  assert.deepEqual(readQualificationWindow(windowState), window);
  // No silent overwrite of an active window (K-154-009)
  assert.throws(
    () => openQualificationWindow({
      stateDir: windowState,
      policy: {
        candidateBuildId: candidateId,
        candidateContentSha256: candidateDigest,
        deploymentId: "dep-2",
        requiredQualificationKinds: ["worker_cancellation"],
        expiresAt: "2026-11-26T12:00:00.000Z",
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "operator-approval-2" },
      now,
    }),
    /Refusing to overwrite active qualification window/,
  );
  const activeWindow = evaluateQualificationWindow({
    window,
    activeBuildId: candidateId,
    activeContentSha256: candidateDigest,
    passedQualificationKinds: ["worker_cancellation"],
    now: new Date("2026-11-26T10:05:00.000Z"),
  });
  assert.equal(activeWindow.posture, "qualification_only");
  assert.equal(activeWindow.allowsQualificationWorkflows, true);
  assert.equal(activeWindow.allowsUnrelatedAutonomousDispatch, false);
  const wrongBuild = evaluateQualificationWindow({
    window,
    activeBuildId: "otherbuild000000",
    activeContentSha256: candidateDigest,
    passedQualificationKinds: [],
    now: new Date("2026-11-26T10:05:00.000Z"),
  });
  assert.equal(wrongBuild.posture, "pending_operator");
  const expired = evaluateQualificationWindow({
    window,
    activeBuildId: candidateId,
    activeContentSha256: candidateDigest,
    passedQualificationKinds: [],
    now: new Date("2026-11-26T11:01:00.000Z"),
  });
  assert.equal(expired.posture, "expired");

  // K-154-008: dispatch admission enforcement (ordinary denied, qualification allowed, expiry retains restriction, restart preserves, invalid fails closed)
  const ordinaryDenied = checkQualificationWindowDispatchAdmission({
    stateDir: windowState,
    activeBuildId: candidateId,
    activeContentSha256: candidateDigest,
    isAutonomous: false,
    now: new Date("2026-11-26T10:05:00.000Z"),
  });
  assert.equal(ordinaryDenied.allowed, false);
  assert.equal(ordinaryDenied.posture, "qualification_only");

  const qualAllowed = checkQualificationWindowDispatchAdmission({
    stateDir: windowState,
    activeBuildId: candidateId,
    activeContentSha256: candidateDigest,
    qualificationKind: "worker_cancellation",
    isAutonomous: false,
    now: new Date("2026-11-26T10:05:00.000Z"),
  });
  assert.equal(qualAllowed.allowed, true);
  assert.equal(qualAllowed.posture, "qualification_only");

  const unrelatedQualDenied = checkQualificationWindowDispatchAdmission({
    stateDir: windowState,
    activeBuildId: candidateId,
    activeContentSha256: candidateDigest,
    qualificationKind: "worker_handoff",
    isAutonomous: false,
    now: new Date("2026-11-26T10:05:00.000Z"),
  });
  assert.equal(unrelatedQualDenied.allowed, false);

  const expiredDenied = checkQualificationWindowDispatchAdmission({
    stateDir: windowState,
    activeBuildId: candidateId,
    activeContentSha256: candidateDigest,
    qualificationKind: "worker_cancellation",
    isAutonomous: false,
    now: new Date("2026-11-26T11:05:00.000Z"),
  });
  assert.equal(expiredDenied.allowed, false);
  assert.equal(expiredDenied.posture, "expired");

  // Direct canonical dispatch seams: dispatchToRegisteredAgent + dispatchScheduledJob
  const liveWindowState = join(dir, "live-window-dispatch");
  mkdirSync(liveWindowState);
  openQualificationWindow({
    stateDir: liveWindowState,
    policy: {
      candidateBuildId: candidateId,
      candidateContentSha256: candidateDigest,
      deploymentId: "dep-live-1",
      requiredQualificationKinds: ["worker_cancellation"],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      failureDisposition: "retain_restricted_pending_operator",
    },
    authorization: { operatorConfirmed: true, confirmationId: "operator-live-1" },
  });
  const restrictedBridge = {
    serverConfig: { stateDir: liveWindowState },
    workspaces: { getWorkspace: () => ({ id: "ws-1", root: dir, mode: "checkout" }) },
    agentRegistry: { listAlive: () => [] },
  } as never;
  const prevEnvBuildId = process.env.KONTROL_BUILD_ID;
  process.env.KONTROL_BUILD_ID = candidateId;
  try {
    const blockedOrdinaryDispatch = await dispatchToRegisteredAgent(restrictedBridge, {
      task: "ordinary unrelated task",
      workspaceSessionId: "ws-1",
    });
    assert.equal(blockedOrdinaryDispatch.status, "failed");
    assert.match(blockedOrdinaryDispatch.error ?? "", /qualification window/i);

    const allowedQualDispatch = await dispatchToRegisteredAgent(restrictedBridge, {
      task: "required cancellation qualification",
      workspaceSessionId: "ws-1",
      qualificationKind: "worker_cancellation",
    });
    // Passes the qualification window gate and reaches target resolution (no live agents in stub -> unavailable)
    assert.equal(allowedQualDispatch.status, "unavailable");
  } finally {
    if (prevEnvBuildId === undefined) delete process.env.KONTROL_BUILD_ID;
    else process.env.KONTROL_BUILD_ID = prevEnvBuildId;
  }

  const blockedScheduledDispatch = await dispatchScheduledJob(
    restrictedBridge,
    {} as never,
    { id: "job-1", projectId: "ws-1", executionMode: "read_only_audit", instructionJson: {} } as never,
  );
  assert.equal(blockedScheduledDispatch.status, "blocked");
  assert.equal(blockedScheduledDispatch.failureClass, "qualification_window_restricted");

  // Invalid/corrupt window file on disk must fail closed (K-154-008/009)
  const corruptWindowState = join(dir, "corrupt-window-state");
  mkdirSync(corruptWindowState);
  writeFileSync(qualificationWindowPath(corruptWindowState), JSON.stringify({
    version: 1,
    status: "active",
    candidateBuildId: candidateId,
    candidateContentSha256: candidateDigest,
    deploymentId: "dep-corrupt",
    requiredQualificationKinds: ["worker_cancellation"],
    expiresAt: "invalid-date",
    openedAt: now.toISOString(),
    failureDisposition: "rollback",
    authorization: { operatorConfirmed: true, confirmationId: "op-corrupt-1" },
  }));
  assert.equal(readQualificationWindowState(corruptWindowState).status, "invalid");
  assert.equal(readQualificationWindow(corruptWindowState), undefined);
  const corruptAdmission = checkQualificationWindowDispatchAdmission({
    stateDir: corruptWindowState,
    activeBuildId: candidateId,
    activeContentSha256: candidateDigest,
    qualificationKind: "worker_cancellation",
  });
  assert.equal(corruptAdmission.allowed, false);
  assert.equal(corruptAdmission.posture, "invalid");

  // ── K-154-010 & K-154-011: server-side live projection + authenticated production acceptance ──
  const acceptState = join(dir, "accept-state");
  mkdirSync(acceptState, { recursive: true });
  const acceptDb = openDatabase(acceptState);
  const prevHermesHome = process.env.HERMES_HOME;
  const prevKontrolHermesProfileHome = process.env.KONTROL_HERMES_PROFILE_HOME;
  try {
    const acceptBuildMeta = join(candidatePath, "build-meta.json");
    const toolSurface = "1.0.4";
    // Before receipts: projection is unqualified and acceptance is rejected
    const preProjection = projectLiveOperationalQualification({
      db: acceptDb,
      buildMetaPath: acceptBuildMeta,
      toolSurfaceVersionOverride: toolSurface,
    });
    assert.equal(preProjection.buildId, candidateId);
    assert.equal(preProjection.qualified, false);
    assert.equal(preProjection.assessmentMode, "live_authenticated");
    assert.equal(preProjection.identitySource, "authenticated_mcp");
    assert.match(preProjection.runtimeConfigFingerprint, /^[a-f0-9]{64}$/);

    const rejectedAccept = acceptProductionRelease({
      db: acceptDb,
      stateDir: acceptState,
      buildMetaPath: acceptBuildMeta,
      artifactPath: candidatePath,
      toolSurfaceVersionOverride: toolSurface,
      operatorPrincipalId: "operator-human-1",
      confirmationId: "confirm-accept-1",
    });
    assert.equal(rejectedAccept.ok, false);

    // Seed all required operational receipts for candidateId + exact subject fingerprints
    const acceptReceipts = new RuntimeQualificationReceiptStore(acceptDb.db);
    const validEvidenceByKind: Record<string, Record<string, unknown>> = {
      webui_round_trip: {
        authenticatedSettlement: true,
        protocols: {
          "kontrol.webui-agent-message.v1": { settled: true },
          "kontrol.review-browser-prompt.v1": { settled: true },
          "kontrol.webui-supervisor-decision.v1": { settled: true },
        },
      },
      workspace_app_human_control: {
        webuiAutomation: false,
        approveOnce: { operationConsequenceVerified: true, sawPresented: true, sawAcknowledged: true, decisionCommittedAt: "2026-11-26T10:00:00.000Z" },
        deny: { operationConsequenceVerified: true, sawPresented: true, sawAcknowledged: true, decisionCommittedAt: "2026-11-26T10:01:00.000Z" },
      },
      reviewed_task_real_agent: {
        firstSubmissionId: "sub-1",
        secondSubmissionId: "sub-2",
        reviewVerdicts: ["changes_requested", "approve"],
        executionIdentitySha256: "a".repeat(64),
        identitySource: "dispatch_attempt",
        executionIdentitySource: "peer_acceptance",
        fixtureVerification: { passed: true },
      },
      worker_cancellation: {
        observedStates: ["in_progress", "cancelled"],
        leaseReleased: true,
        remoteTerminationConfirmed: true,
        staleAttemptRejected: true,
        executionIdentitySha256: "a".repeat(64),
      },
      worker_handoff: {
        sourceAgentId: "agent-src",
        destinationAgentId: "agent-dst",
        sourceExecutionIdentitySha256: "a".repeat(64),
        destinationExecutionIdentitySha256: "b".repeat(64),
        committed: true,
        contextPacketShaVerified: true,
        staleSourceRejected: true,
        destinationSubmissionId: "sub-dst-2",
      },
      native_surface_round_trip: {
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
        acknowledgedAt: "2026-11-26T10:02:00.000Z",
        nonNativeClientIsolated: true,
        cursorReplayRecovered: true,
      },
    };
    for (const item of preProjection.items.filter((entry) => entry.required)) {
      acceptReceipts.record({
        kind: item.kind,
        buildId: candidateId,
        serverVersion: toolSurface,
        toolSurfaceVersion: toolSurface,
        subjectFingerprint: item.expectedSubjectFingerprint,
        status: "passed",
        assuranceClass: "live_server_issued",
        evidence: validEvidenceByKind[item.kind] ?? { syntheticTest: true },
      });
    }
    const postProjection = projectLiveOperationalQualification({
      db: acceptDb,
      buildMetaPath: acceptBuildMeta,
      toolSurfaceVersionOverride: toolSurface,
    });
    assert.equal(postProjection.qualified, true);

    // Seed authentic candidate-bound test report, Hermes preflight, deployment admission, and active window
    writeTestReportEvidence({
      stateDir: acceptState,
      buildId: candidateId,
      contentSha256: candidateDigest,
      executionId: "test-exec-1",
      report: {
        candidateBuildId: candidateId,
        contentSha256: candidateDigest,
        sourceSha: baseMeta.gitSha,
        status: "passed",
        testManifestSha256: "f".repeat(64),
      },
    });
    const acceptHermesHome = join(acceptState, "hermes-home");
    mkdirSync(acceptHermesHome, { recursive: true });
    const acceptHermesConfigPath = join(acceptHermesHome, "config.yaml");
    writeFileSync(acceptHermesConfigPath, "model:\n  provider: openai-codex\n  default: gpt-5.4\n", "utf8");
    const acceptHermesConfigSha = createHash("sha256").update(readFileSync(acceptHermesConfigPath)).digest("hex");
    process.env.HERMES_HOME = acceptHermesHome;
    delete process.env.KONTROL_HERMES_PROFILE_HOME;
    writeInferenceEvidence({
      stateDir: acceptState,
      buildId: candidateId,
      contentSha256: candidateDigest,
      executionId: "preflight-exec-1",
      evidence: {
        candidateBuildId: candidateId,
        contentSha256: candidateDigest,
        adapter: "hermes-agent",
        provider: "openai-codex",
        model: "gpt-5.4",
        providerConfigFingerprint: acceptHermesConfigSha,
        executionMode: "interactive_native",
        outcome: "passed",
        observedAt: new Date().toISOString(),
      },
    });
    writeDeploymentAdmissionEvidence({
      stateDir: acceptState,
      buildId: candidateId,
      contentSha256: candidateDigest,
      executionId: "deploy-accept-1",
      evidence: {
        deploymentId: "dep-accept-1",
        admittedAt: new Date().toISOString(),
        rollbackCapsuleValidated: true,
      },
    });
    openQualificationWindow({
      stateDir: acceptState,
      policy: {
        candidateBuildId: candidateId,
        candidateContentSha256: candidateDigest,
        deploymentId: "dep-accept-1",
        requiredQualificationKinds: postProjection.items.filter((i) => i.required).map((i) => i.kind),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-window-accept-1" },
    });

    // Before acceptance, ordinary dispatch is still denied (posture: pending_operator since all kinds passed)
    const preAcceptDispatch = checkQualificationWindowDispatchAdmission({
      stateDir: acceptState,
      db: acceptDb,
      buildMetaPath: acceptBuildMeta,
      toolSurfaceVersion: toolSurface,
      isAutonomous: false,
    });
    assert.equal(preAcceptDispatch.allowed, false);
    assert.equal(preAcceptDispatch.posture, "pending_operator");

    // Authenticated operator acceptance succeeds and transitions the window
    const acceptedResult = acceptProductionRelease({
      db: acceptDb,
      stateDir: acceptState,
      buildMetaPath: acceptBuildMeta,
      artifactPath: candidatePath,
      toolSurfaceVersionOverride: toolSurface,
      operatorPrincipalId: "operator-human-1",
      confirmationId: "confirm-accept-1",
      deploymentId: "dep-accept-1",
    });
    assert.equal(acceptedResult.ok, true, `expected acceptance to succeed: ${!acceptedResult.ok ? acceptedResult.blockers.join("; ") : ""}`);
    if (acceptedResult.ok) {
      assert.equal(acceptedResult.windowTransitioned, true);
      assert.equal(readQualificationWindow(acceptState)?.status, "accepted");
    }

    // After acceptance, ordinary dispatch is released for the matching generation/config!
    const postAcceptDispatch = checkQualificationWindowDispatchAdmission({
      stateDir: acceptState,
      db: acceptDb,
      buildMetaPath: acceptBuildMeta,
      toolSurfaceVersion: toolSurface,
      isAutonomous: false,
    });
    assert.equal(postAcceptDispatch.allowed, true);
    assert.equal(postAcceptDispatch.posture, "accepted");

    // Changing toolSurfaceVersion (runtime config) revokes dispatch release!
    const postAcceptConfigDrift = checkQualificationWindowDispatchAdmission({
      stateDir: acceptState,
      db: acceptDb,
      buildMetaPath: acceptBuildMeta,
      toolSurfaceVersion: "1.0.5-drifted",
      isAutonomous: false,
    });
    assert.equal(postAcceptConfigDrift.allowed, false);
    assert.equal(postAcceptConfigDrift.posture, "pending_operator");

    // Architectural correction (Req 7): Changing live Hermes config.yaml model/provider
    // MUST NOT revoke deployment-level production acceptance or block ordinary dispatch.
    writeFileSync(acceptHermesConfigPath, "model:\n  provider: openrouter\n  default: recursive/flint-v1.1:free\n", "utf8");
    const driftedHermesConfigSha = createHash("sha256").update(readFileSync(acceptHermesConfigPath)).digest("hex");
    const postAcceptProviderDrift = checkQualificationWindowDispatchAdmission({
      stateDir: acceptState,
      db: acceptDb,
      buildMetaPath: acceptBuildMeta,
      toolSurfaceVersion: toolSurface,
      isAutonomous: false,
    });
    assert.equal(postAcceptProviderDrift.allowed, true, "ordinary model/provider change must not block accepted deployment");
    assert.equal(postAcceptProviderDrift.posture, "accepted");

    // Re-accepting before preflight refresh keeps artifact acceptance valid while
    // surfacing providerConfigState=drifted in the returned projection.
    const driftedAcceptance = acceptProductionRelease({
      db: acceptDb,
      stateDir: acceptState,
      buildMetaPath: acceptBuildMeta,
      artifactPath: candidatePath,
      toolSurfaceVersionOverride: toolSurface,
      operatorPrincipalId: "operator-human-1",
      confirmationId: "confirm-accept-drift-check",
      deploymentId: "dep-accept-1",
    });
    assert.equal(driftedAcceptance.ok, true);
    if (driftedAcceptance.ok) {
      assert.equal(driftedAcceptance.projection.providerReadiness?.providerConfigState, "drifted");
      assert.equal(driftedAcceptance.projection.providerReadiness?.providerConfigDrift, true);
    }

    // Optional targeted preflight + acceptance refresh still succeeds without reopening the window.
    writeInferenceEvidence({
      stateDir: acceptState,
      buildId: candidateId,
      contentSha256: candidateDigest,
      executionId: "preflight-exec-2",
      evidence: {
        candidateBuildId: candidateId,
        contentSha256: candidateDigest,
        adapter: "hermes-agent",
        provider: "openrouter",
        model: "recursive/flint-v1.1:free",
        providerConfigFingerprint: driftedHermesConfigSha,
        executionMode: "interactive_native",
        outcome: "passed",
        observedAt: new Date().toISOString(),
      },
    });
    const refreshedAcceptance = acceptProductionRelease({
      db: acceptDb,
      stateDir: acceptState,
      buildMetaPath: acceptBuildMeta,
      artifactPath: candidatePath,
      toolSurfaceVersionOverride: toolSurface,
      operatorPrincipalId: "operator-human-1",
      confirmationId: "confirm-accept-2",
      deploymentId: "dep-accept-1",
    });
    assert.equal(refreshedAcceptance.ok, true);
    if (refreshedAcceptance.ok) {
      assert.equal(refreshedAcceptance.windowTransitioned, true);
      assert.equal(refreshedAcceptance.projection.providerReadiness?.providerConfigState, "matched");
      assert.equal(refreshedAcceptance.projection.providerReadiness?.providerConfigDrift, false);
    }
    const postRefreshDispatch = checkQualificationWindowDispatchAdmission({
      stateDir: acceptState,
      db: acceptDb,
      buildMetaPath: acceptBuildMeta,
      toolSurfaceVersion: toolSurface,
      isAutonomous: false,
    });
    assert.equal(postRefreshDispatch.allowed, true);
    assert.equal(postRefreshDispatch.posture, "accepted");

    // Changing runtime config fingerprint invalidates production acceptance in release state!
    const changedConfigState = projectReleaseState({
      artifactPath: candidatePath,
      stateDir: acceptState,
      runtimePrerequisites: { runtimeConfigFingerprint: "0".repeat(64) },
      evidence: {
        testReport: seal(acceptState, "test-manifest", "exec-t", {
          candidateBuildId: candidateId,
          contentSha256: candidateDigest,
          sourceSha: baseMeta.gitSha,
          status: "passed" as const,
          testManifestSha256: "f".repeat(64),
        }),
        inference: seal(acceptState, "hermes-provider-preflight", "exec-i", {
          candidateBuildId: candidateId,
          contentSha256: candidateDigest,
          adapter: "hermes-agent" as const,
          provider: "openai-codex",
          model: "gpt-5.4",
          providerConfigFingerprint: "e".repeat(64),
          executionMode: "interactive_native",
          outcome: "passed" as const,
          observedAt: new Date().toISOString(),
        }),
        liveRuntime: seal(acceptState, "live-runtime", "exec-l", {
          candidateBuildId: candidateId,
          contentSha256: candidateDigest,
          buildId: candidateId,
          toolSurfaceVersion: toolSurface,
          ready: true,
          identitySource: "authenticated_mcp" as const,
        }),
        operationalQualification: seal(acceptState, "live-qualification", "exec-q", {
          candidateBuildId: candidateId,
          contentSha256: candidateDigest,
          qualified: true,
          statusSource: "authenticated_mcp" as const,
          observedAt: new Date().toISOString(),
        }),
        productionAcceptance: acceptedResult.ok
          ? seal(acceptState, "operator-acceptance", acceptedResult.executionId, acceptedResult.acceptance)
          : undefined,
      },
    });
    assert.notEqual(changedConfigState.state, "PRODUCTION_ACCEPTED", "acceptance must not survive runtime config change");

    // Explicit close works for rollback/operator close
    closeQualificationWindow({ stateDir: liveWindowState, reason: "test close" });
    assert.equal(readQualificationWindow(liveWindowState)?.status, "closed");
    assert.equal(checkQualificationWindowDispatchAdmission({ stateDir: liveWindowState }).allowed, true);
  } finally {
    if (prevHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHermesHome;
    if (prevKontrolHermesProfileHome === undefined) delete process.env.KONTROL_HERMES_PROFILE_HOME;
    else process.env.KONTROL_HERMES_PROFILE_HOME = prevKontrolHermesProfileHome;
    acceptDb.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("release-governance.test.ts: all assertions passed");
