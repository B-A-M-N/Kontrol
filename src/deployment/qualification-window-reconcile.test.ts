/**
 * Regression suite for K-REV-058, K-REV-059, K-REV-060, and K-REV-061:
 *   - Operator-authenticated atomic qualification-window reconciliation
 *   - Exact deployment, build, content digest, and live artifact verification
 *   - Durable archival of superseded windows with ZERO intermediate fail-open state
 *   - Kernel-managed POSIX advisory locking (concurrent subprocesses + SIGKILL recovery)
 *   - Upgrade replacement and rollback isolation semantics
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  checkQualificationWindowDispatchAdmission,
  closeQualificationWindow,
  evaluateProviderConfigReadiness,
  evaluateQualificationWindow,
  openQualificationWindow,
  qualificationWindowArchiveDir,
  qualificationWindowPath,
  readQualificationWindowState,
  readVerifiedPreflightProviderFingerprint,
  reconcileQualificationWindow,
  transitionQualificationWindowOnAcceptance,
  verifyProductionAcceptanceForWindow,
} from "./qualification-window.js";
import {
  productionAcceptanceEvidencePath,
  providerPreflightEvidencePath,
  writeProductionAcceptanceEvidence,
} from "../release-evidence.js";
import { signEvidence, writeEvidenceAtomic } from "../evidence-envelope.js";
import { treeContentSha256 } from "../release-integrity.js";

function createVerifiedArtifact(root: string, buildId: string): { artifactPath: string; contentSha256: string } {
  const artifactPath = join(root, "releases", buildId);
  mkdirSync(artifactPath, { recursive: true, mode: 0o700 });
  writeFileSync(join(artifactPath, "cli.js"), `export const buildId = ${JSON.stringify(buildId)};\n`, "utf8");
  const contentSha256 = treeContentSha256(artifactPath);
  writeFileSync(
    join(artifactPath, "build-meta.json"),
    JSON.stringify({
      releaseFormatVersion: 5,
      buildId,
      gitSha: "48c822bed15e3c28b26874e6bbabde61b7c5f83c",
      gitDirty: 0,
      contentSha256,
      version: "1.0.4",
      builtAt: "2026-12-08T15:39:24.513Z",
    }, null, 2),
    "utf8",
  );
  return { artifactPath, contentSha256 };
}

function seedCommittedDeployment(
  stateDir: string,
  deploymentId: string,
  buildId: string,
  contentSha256: string,
  artifactPath: string,
  overrides: Record<string, unknown> = {},
): void {
  writeFileSync(
    join(stateDir, `deployment.${deploymentId}.json`),
    JSON.stringify({
      deploymentId,
      operation: "upgrade",
      stage: "commit",
      candidate: { buildId, contentSha256, artifactPath },
      ...overrides,
    }, null, 2),
    "utf8",
  );
  writeFileSync(
    join(stateDir, "server.identity.json"),
    JSON.stringify({
      pid: process.pid,
      buildId,
      artifactPath,
      generationId: `gen-test-${buildId}`,
      instanceId: `srv-test-${buildId}`,
    }, null, 2),
    "utf8",
  );
}

async function runTests(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "kontrol-qwin-reconcile-"));
  try {
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });

    const oldArt = createVerifiedArtifact(root, "1100686036a57420");
    const newArt = createVerifiedArtifact(root, "e36350dacbe79991");
    const oldDepId = "systemd-upgrade-old-1100";
    const newDepId = "systemd-upgrade-new-e363";
    const now = new Date("2026-12-09T18:00:00.000Z");
    const pastExpires = "2026-11-28T19:57:59.000Z";
    const futureExpires = "2026-12-10T18:00:00.000Z";

    // Seed superseded expired window from old deployment
    openQualificationWindow({
      stateDir,
      policy: {
        candidateBuildId: "1100686036a57420",
        candidateContentSha256: oldArt.contentSha256,
        deploymentId: oldDepId,
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: pastExpires,
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-old-2026-11-28" },
      now: new Date("2026-11-28T15:00:00.000Z"),
    });

    // Seed committed new deployment + live server identity
    seedCommittedDeployment(stateDir, newDepId, "e36350dacbe79991", newArt.contentSha256, newArt.artifactPath);

    // 1. K-REV-058: Authorization & input guards fail closed
    assert.throws(() => reconcileQualificationWindow({
      stateDir,
      policy: {
        candidateBuildId: "e36350dacbe79991",
        candidateContentSha256: newArt.contentSha256,
        deploymentId: newDepId,
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: futureExpires,
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: false, confirmationId: "op-confirm-1" },
      reason: "reconcile",
      now,
    }), /explicit operator confirmation/i);

    assert.throws(() => reconcileQualificationWindow({
      stateDir,
      policy: {
        candidateBuildId: "e36350dacbe79991",
        candidateContentSha256: newArt.contentSha256,
        deploymentId: newDepId,
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: pastExpires,
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-confirm-1" },
      reason: "reconcile",
      now,
    }), /future timestamp/i);

    // Rejects mismatched contentSha256
    assert.throws(() => reconcileQualificationWindow({
      stateDir,
      policy: {
        candidateBuildId: "e36350dacbe79991",
        candidateContentSha256: "f".repeat(64),
        deploymentId: newDepId,
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: futureExpires,
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-confirm-1" },
      reason: "reconcile",
      now,
    }), /contentSha256/i);

    // Rejects rolled-back deployment
    seedCommittedDeployment(stateDir, "dep-rolled-back", "e36350dacbe79991", newArt.contentSha256, newArt.artifactPath, {
      outcome: "rolled_back",
    });
    assert.throws(() => reconcileQualificationWindow({
      stateDir,
      policy: {
        candidateBuildId: "e36350dacbe79991",
        candidateContentSha256: newArt.contentSha256,
        deploymentId: "dep-rolled-back",
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: futureExpires,
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-confirm-1" },
      reason: "reconcile",
      now,
    }), /rolled back/i);

    // Restore valid server.identity.json for newDepId
    seedCommittedDeployment(stateDir, newDepId, "e36350dacbe79991", newArt.contentSha256, newArt.artifactPath);

    // 2. K-REV-059: Atomic replacement + durable archival + ZERO fail-open interval
    const rawOldBytes = readFileSync(qualificationWindowPath(stateDir));
    const expectedOldSha = createHash("sha256").update(rawOldBytes).digest("hex");

    // Pre-reconcile admission must fail closed (expired)
    const beforeAdm = checkQualificationWindowDispatchAdmission({
      stateDir,
      activeBuildId: "e36350dacbe79991",
      activeContentSha256: newArt.contentSha256,
      now,
    });
    assert.equal(beforeAdm.allowed, false);
    assert.equal(beforeAdm.posture, "expired");

    const reconciled = reconcileQualificationWindow({
      stateDir,
      policy: {
        candidateBuildId: "e36350dacbe79991",
        candidateContentSha256: newArt.contentSha256,
        deploymentId: newDepId,
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: futureExpires,
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-reconcile-2026-12-09" },
      reason: "replace superseded Nov 28 window",
      now,
    });

    assert.equal(reconciled.supersededPrevious, true);
    assert.equal(reconciled.record.status, "active");
    assert.equal(reconciled.record.deploymentId, newDepId);
    assert.equal(reconciled.record.candidateBuildId, "e36350dacbe79991");
    assert.ok(reconciled.archivedPreviousPath && existsSync(reconciled.archivedPreviousPath));

    const archivePayload = JSON.parse(readFileSync(reconciled.archivedPreviousPath!, "utf8")) as Record<string, unknown>;
    assert.equal(archivePayload.originalSha256, expectedOldSha);
    assert.equal((archivePayload.record as Record<string, unknown>).deploymentId, oldDepId);
    assert.equal(archivePayload.supersededByDeploymentId, newDepId);

    // Post-reconcile admission: unrelated ordinary dispatch STILL denied; required qualification kind allowed
    const ordinaryAdm = checkQualificationWindowDispatchAdmission({
      stateDir,
      activeBuildId: "e36350dacbe79991",
      activeContentSha256: newArt.contentSha256,
      now,
    });
    assert.equal(ordinaryAdm.allowed, false);
    assert.equal(ordinaryAdm.posture, "qualification_only");

    const qualAdm = checkQualificationWindowDispatchAdmission({
      stateDir,
      activeBuildId: "e36350dacbe79991",
      activeContentSha256: newArt.contentSha256,
      qualificationKind: "worker_cancellation",
      now,
    });
    assert.equal(qualAdm.allowed, true);
    assert.equal(qualAdm.posture, "qualification_only");

    // 3. Refuses to overwrite active, non-expired window for the SAME deployment
    assert.throws(() => reconcileQualificationWindow({
      stateDir,
      policy: {
        candidateBuildId: "e36350dacbe79991",
        candidateContentSha256: newArt.contentSha256,
        deploymentId: newDepId,
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: "2026-12-11T18:00:00.000Z",
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-reconcile-dup" },
      reason: "should fail",
      now,
    }), /active, non-expired qualification window/i);

    // 4. K-REV-061: Rollback close for a DIFFERENT deploymentId NEVER closes current window
    const rollbackOther = closeQualificationWindow({
      stateDir,
      deploymentId: "some-failed-future-deployment",
      reason: "rollback other deployment",
      now,
    });
    assert.equal(rollbackOther.closed, false);
    const stillActive = readQualificationWindowState(stateDir);
    assert.equal(stillActive.status, "valid");
    if (stillActive.status === "valid") assert.equal(stillActive.record.status, "active");

    // 5. Refuses to reopen already-accepted window for SAME deployment
    transitionQualificationWindowOnAcceptance({
      stateDir,
      candidateBuildId: "e36350dacbe79991",
      candidateContentSha256: newArt.contentSha256,
      deploymentId: newDepId,
      acceptanceExecutionId: "exec-accept-1",
      now,
    });
    assert.throws(() => reconcileQualificationWindow({
      stateDir,
      policy: {
        candidateBuildId: "e36350dacbe79991",
        candidateContentSha256: newArt.contentSha256,
        deploymentId: newDepId,
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: "2026-12-11T18:00:00.000Z",
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-reopen" },
      reason: "should fail",
      now,
    }), /already-accepted deployment/i);

    // 6. K-REV-060: Real concurrent subprocess race + SIGKILL kernel-lock release
    const raceState = join(root, "race-state");
    mkdirSync(raceState, { recursive: true, mode: 0o700 });
    openQualificationWindow({
      stateDir: raceState,
      policy: {
        candidateBuildId: "1100686036a57420",
        candidateContentSha256: oldArt.contentSha256,
        deploymentId: oldDepId,
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: pastExpires,
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-race-old" },
      now: new Date("2026-11-28T15:00:00.000Z"),
    });
    seedCommittedDeployment(raceState, newDepId, "e36350dacbe79991", newArt.contentSha256, newArt.artifactPath);

    // 6a. Subprocess holds kernel lock and is SIGKILLed; verify lock releases immediately!
    const lockDbPath = join(raceState, ".qualification-window.lock.sqlite");
    const killerChild = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      `import Database from "better-sqlite3";
       const db = new Database(${JSON.stringify(lockDbPath)});
       db.pragma("journal_mode = DELETE");
       db.exec("BEGIN EXCLUSIVE");
       process.stdout.write("LOCKED\\n");
       setInterval(() => {}, 10_000);`,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((res, rej) => {
      killerChild.stdout.on("data", (d) => { if (String(d).includes("LOCKED")) res(); });
      killerChild.once("exit", (c) => rej(new Error(`lock holder exited early: ${c}`)));
    });
    killerChild.kill("SIGKILL");
    await new Promise<void>((res) => killerChild.once("exit", () => res()));

    // 6b. Launch 3 concurrent subprocesses racing to reconcile the exact same expired window!
    const workerCode = `
      import { reconcileQualificationWindow } from "./src/deployment/qualification-window.ts";
      try {
        reconcileQualificationWindow({
          stateDir: ${JSON.stringify(raceState)},
          policy: {
            candidateBuildId: "e36350dacbe79991",
            candidateContentSha256: ${JSON.stringify(newArt.contentSha256)},
            deploymentId: ${JSON.stringify(newDepId)},
            requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
            expiresAt: ${JSON.stringify(futureExpires)},
            failureDisposition: "retain_restricted_pending_operator",
          },
          authorization: { operatorConfirmed: true, confirmationId: "op-race-win" },
          reason: "concurrent race test",
          now: new Date(${JSON.stringify(now.toISOString())}),
        });
        process.stdout.write("WIN\\n");
      } catch (err) {
        process.stdout.write("LOSE:" + (err instanceof Error ? err.message : String(err)) + "\\n");
        process.exit(1);
      }
    `;
    const racers = [0, 1, 2].map(() => new Promise<{ code: number | null; out: string }>((res) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", workerCode], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => { out += String(d); });
      child.stderr.on("data", (d) => { out += String(d); });
      child.once("exit", (code) => res({ code, out }));
    }));
    const outcomes = await Promise.all(racers);
    const winners = outcomes.filter((o) => o.code === 0 && o.out.includes("WIN"));
    const losers = outcomes.filter((o) => o.code !== 0 && o.out.includes("active, non-expired"));
    assert.equal(winners.length, 1, `expected exactly 1 winner, got ${JSON.stringify(outcomes)}`);
    assert.equal(losers.length, 2, `expected 2 clean rejections, got ${JSON.stringify(outcomes)}`);
    assert.equal(readdirSync(qualificationWindowArchiveDir(raceState)).length, 1, "superseded window archived exactly once");

    // 7. Corrupt window file fails closed on reconcile
    const corruptState = join(root, "corrupt-state");
    mkdirSync(corruptState, { recursive: true, mode: 0o700 });
    seedCommittedDeployment(corruptState, newDepId, "e36350dacbe79991", newArt.contentSha256, newArt.artifactPath);
    writeFileSync(qualificationWindowPath(corruptState), "{corrupt", "utf8");
    assert.throws(() => reconcileQualificationWindow({
      stateDir: corruptState,
      policy: {
        candidateBuildId: "e36350dacbe79991",
        candidateContentSha256: newArt.contentSha256,
        deploymentId: newDepId,
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: futureExpires,
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-corrupt" },
      reason: "should fail closed",
      now,
    }), /invalid\/corrupt qualification window/i);

    // 8. K-REV-063: Canonical acceptance verification predicate shared by status & admission
    const accState = join(root, "acc-state");
    mkdirSync(accState, { recursive: true, mode: 0o700 });
    openQualificationWindow({
      stateDir: accState,
      policy: {
        candidateBuildId: "e36350dacbe79991",
        candidateContentSha256: newArt.contentSha256,
        deploymentId: newDepId,
        requiredQualificationKinds: ["reviewed_task_real_agent", "worker_cancellation"],
        expiresAt: futureExpires,
        failureDisposition: "retain_restricted_pending_operator",
      },
      authorization: { operatorConfirmed: true, confirmationId: "op-acc-1" },
      now,
    });
    const runtimeFp = "a".repeat(64);
    transitionQualificationWindowOnAcceptance({
      stateDir: accState,
      candidateBuildId: "e36350dacbe79991",
      candidateContentSha256: newArt.contentSha256,
      deploymentId: newDepId,
      acceptanceExecutionId: "accept-krev063",
      runtimeConfigFingerprint: runtimeFp,
      now,
    });
    writeProductionAcceptanceEvidence({
      stateDir: accState,
      buildId: "e36350dacbe79991",
      contentSha256: newArt.contentSha256,
      executionId: "accept-krev063",
      evidence: {
        candidateBuildId: "e36350dacbe79991",
        contentSha256: newArt.contentSha256,
        decision: "accepted",
        operatorAuthenticated: true,
        operatorPrincipalId: "reviewer-token",
        confirmationId: "op-acc-1",
        deploymentId: newDepId,
        runtimeConfigFingerprint: runtimeFp,
        providerConfigFingerprint: "c".repeat(64),
        toolSurfaceVersion: "1.0.4",
        observedAt: now.toISOString(),
      },
    });
    const accWinState = readQualificationWindowState(accState);
    assert.equal(accWinState.status, "valid");
    if (accWinState.status === "valid") {
      // Valid acceptance -> true & posture "accepted"
      const okVerified = verifyProductionAcceptanceForWindow({
        stateDir: accState,
        record: accWinState.record,
        activeBuildId: "e36350dacbe79991",
        activeContentSha256: newArt.contentSha256,
        runtimeConfigFingerprint: runtimeFp,
        effectiveProviderConfigFingerprint: "c".repeat(64),
      });
      assert.equal(okVerified, true);
      // Architectural correction (Req 7): ordinary model/provider config changes
      // MUST NOT revoke deployment-level production acceptance of the artifact,
      // while provider/adapter readiness surfaces the drift explicitly.
      const driftedProvider = verifyProductionAcceptanceForWindow({
        stateDir: accState,
        record: accWinState.record,
        activeBuildId: "e36350dacbe79991",
        activeContentSha256: newArt.contentSha256,
        runtimeConfigFingerprint: runtimeFp,
        effectiveProviderConfigFingerprint: "d".repeat(64),
      });
      assert.equal(driftedProvider, true, "ordinary model/provider config change must not revoke deployment acceptance");

      // Provider config readiness projection tests (3.1):
      const matchedReadiness = evaluateProviderConfigReadiness({
        expectedProviderConfigFingerprint: "c".repeat(64),
        effectiveProviderConfigFingerprint: "c".repeat(64),
      });
      assert.equal(matchedReadiness.providerConfigState, "matched");
      assert.equal(matchedReadiness.providerConfigDrift, false);

      const driftedReadiness = evaluateProviderConfigReadiness({
        expectedProviderConfigFingerprint: "c".repeat(64),
        effectiveProviderConfigFingerprint: "d".repeat(64),
      });
      assert.equal(driftedReadiness.providerConfigState, "drifted");
      assert.equal(driftedReadiness.providerConfigDrift, true);

      const missingExpected = evaluateProviderConfigReadiness({
        expectedProviderConfigFingerprint: undefined,
        effectiveProviderConfigFingerprint: "d".repeat(64),
      });
      assert.equal(missingExpected.providerConfigState, "unknown", "missing expected fingerprint must be unknown, not silent matched");
      assert.equal(missingExpected.providerConfigDrift, false);

      const missingEffective = evaluateProviderConfigReadiness({
        expectedProviderConfigFingerprint: "c".repeat(64),
        effectiveProviderConfigFingerprint: undefined,
      });
      assert.equal(missingEffective.providerConfigState, "unknown", "missing effective fingerprint must be unknown, not silent matched");
      assert.equal(missingEffective.providerConfigDrift, false);

      // A fresh candidate-bound preflight receipt restores provider readiness to
      // "matched" without re-deploying the immutable core artifact.
      const preflightEnvelope = signEvidence(accState, {
        producer: "hermes-provider-preflight",
        executionId: "preflight-refresh-1",
        candidateBuildId: "e36350dacbe79991",
        contentSha256: newArt.contentSha256,
        observedAt: now.toISOString(),
        payload: {
          candidateBuildId: "e36350dacbe79991",
          contentSha256: newArt.contentSha256,
          adapter: "hermes-agent",
          provider: "hermes",
          model: "gpt-5",
          executionMode: "confined",
          outcome: "passed",
          providerConfigFingerprint: "d".repeat(64),
          observedAt: now.toISOString(),
        },
      });
      writeEvidenceAtomic(
        providerPreflightEvidencePath(accState, "e36350dacbe79991"),
        preflightEnvelope,
      );
      const refreshedExpected = readVerifiedPreflightProviderFingerprint(
        accState,
        "e36350dacbe79991",
        newArt.contentSha256,
      );
      assert.equal(refreshedExpected, "d".repeat(64));
      const restoredReadiness = evaluateProviderConfigReadiness({
        expectedProviderConfigFingerprint: refreshedExpected,
        effectiveProviderConfigFingerprint: "d".repeat(64),
      });
      assert.equal(restoredReadiness.providerConfigState, "matched");
      assert.equal(restoredReadiness.providerConfigDrift, false);
      const okEval = evaluateQualificationWindow({
        windowState: accWinState,
        activeBuildId: "e36350dacbe79991",
        activeContentSha256: newArt.contentSha256,
        acceptanceVerified: okVerified,
      });
      assert.equal(okEval.posture, "accepted");
      assert.equal(okEval.restrictsDispatch, false);

      // Stale runtime fingerprint -> false & posture "pending_operator"
      const staleFp = verifyProductionAcceptanceForWindow({
        stateDir: accState,
        record: accWinState.record,
        activeBuildId: "e36350dacbe79991",
        activeContentSha256: newArt.contentSha256,
        runtimeConfigFingerprint: "b".repeat(64),
      });
      assert.equal(staleFp, false);

      // Changed deploymentId -> false
      const changedDep = verifyProductionAcceptanceForWindow({
        stateDir: accState,
        record: { ...accWinState.record, deploymentId: "different-deployment" },
        activeBuildId: "e36350dacbe79991",
        activeContentSha256: newArt.contentSha256,
        runtimeConfigFingerprint: runtimeFp,
      });
      assert.equal(changedDep, false);

      // Tampered acceptance signature -> false
      const envPath = productionAcceptanceEvidencePath(accState, "e36350dacbe79991");
      const envJson = JSON.parse(readFileSync(envPath, "utf8")) as Record<string, unknown>;
      envJson.signature = "0".repeat(64);
      writeFileSync(envPath, JSON.stringify(envJson, null, 2), "utf8");
      const badSig = verifyProductionAcceptanceForWindow({
        stateDir: accState,
        record: accWinState.record,
        activeBuildId: "e36350dacbe79991",
        activeContentSha256: newArt.contentSha256,
        runtimeConfigFingerprint: runtimeFp,
      });
      assert.equal(badSig, false);
    }

    // Ensure lock DB can still be opened cleanly after all operations
    const checkLockDb = new Database(lockDbPath, { readonly: true });
    checkLockDb.close();

    console.log("qualification-window-reconcile.test.ts: all assertions passed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

await runTests();
