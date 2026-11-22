import assert from "node:assert/strict";
import { createWorkerControlToken, verifyWorkerControlClaims } from "./worker-control-credential.js";

const secret = "control-secret-test";
const now = Date.now();
const pty = createWorkerControlToken({
  secret, now,
  binding: {
    kind: "pty", bindingId: "pty-1", workSessionId: "ws-1", workspaceSessionId: "workspace-1",
    workspaceLeaseNonce: "lease-1", processSessionId: "process-1", processGeneration: 3,
  },
});
const ptyClaims = verifyWorkerControlClaims({ token: pty, secret, now });
assert.equal(ptyClaims.workerControl.kind, "pty");
assert.equal(ptyClaims.workerControl.processGeneration, 3);
assert.equal(ptyClaims.workspaceLeaseNonce, "lease-1");

const acp = createWorkerControlToken({
  secret, now,
  binding: {
    kind: "acp", bindingId: "acp-1", workSessionId: "ws-2", workspaceSessionId: "workspace-2",
    workspaceLeaseNonce: "lease-2", runId: "run-2", attemptNumber: 2, agentId: "agent-hermes",
    providerGeneration: "provider-gen",
  },
});
const acpClaims = verifyWorkerControlClaims({ token: acp, secret, now });
assert.equal(acpClaims.workerControl.kind, "acp");
assert.equal(acpClaims.workerControl.runId, "run-2");
assert.equal(acpClaims.workerControl.attemptNumber, 2);
assert.equal(acpClaims.workerControl.providerGeneration, "provider-gen");

assert.throws(() => verifyWorkerControlClaims({ token: pty, secret: "other-secret", now }));
assert.throws(() => verifyWorkerControlClaims({ token: pty, secret, now: now + 60 * 60 * 1000 }));
console.log("worker-control-credential.test.ts: all assertions passed");
