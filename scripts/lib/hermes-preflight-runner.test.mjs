/**
 * K-REV-062 regression tests for bounded async Hermes provider-preflight
 * bidirectional session_binding / session_binding_ack handshake, binding
 * validation, timeout termination, and strict inference verification.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHermesPreflightRunner, validatePreflightSessionBinding } from "./hermes-preflight-runner.mjs";

const dir = mkdtempSync(join(tmpdir(), "kontrol-preflight-runner-test-"));
const spec = {
  workSessionId: "preflight-build123",
  agentId: "provider-preflight",
  workspaceRoot: dir,
  providerGeneration: "build123",
};
const challenge = "KONTROL_PREFLIGHT_AABBCCDD";

try {
  // 1. Unit checks on validatePreflightSessionBinding
  assert.equal(validatePreflightSessionBinding({
    requestId: "req-1",
    providerSessionId: "sess-1",
    ...spec,
  }, spec).ok, true);
  assert.equal(validatePreflightSessionBinding({
    requestId: "req-1",
    providerSessionId: "sess-1",
    ...spec,
    workSessionId: "wrong-session",
  }, spec).ok, false);
  assert.equal(validatePreflightSessionBinding({
    requestId: "req-1",
    providerSessionId: "",
    ...spec,
  }, spec).ok, false);

  // 2. Valid bidirectional handshake + matching challenge -> passed
  const okRunner = join(dir, "ok-runner.py");
  writeFileSync(okRunner, `
import json, sys
print(json.dumps({
  "type": "session_binding",
  "requestId": "req-ok-1",
  "workSessionId": ${JSON.stringify(spec.workSessionId)},
  "agentId": ${JSON.stringify(spec.agentId)},
  "providerSessionId": "local-sess-1",
  "workspaceRoot": ${JSON.stringify(spec.workspaceRoot)},
  "providerGeneration": ${JSON.stringify(spec.providerGeneration)},
}), flush=True)
ack = json.loads(sys.stdin.readline())
assert ack.get("type") == "session_binding_ack"
assert ack.get("requestId") == "req-ok-1"
assert ack.get("accepted") is True
print(json.dumps({
  "type": "complete",
  "responseText": "Here is ${challenge}",
  "stopReason": "end_turn",
}), flush=True)
`, "utf8");
  const okRes = await runHermesPreflightRunner({
    pythonBin: "python3",
    runnerPath: okRunner,
    env: process.env,
    spec,
    challenge,
    timeoutMs: 25_000,
  });
  assert.equal(okRes.passed, true, `okRes failed: ${JSON.stringify(okRes)}`);
  assert.equal(okRes.bindingAccepted, true);
  assert.equal(okRes.blockerCode, undefined);

  // 3. Mismatched binding identity -> runner receives accepted:false and fails closed
  const mismatchRunner = join(dir, "mismatch-runner.py");
  writeFileSync(mismatchRunner, `
import json, sys
print(json.dumps({
  "type": "session_binding",
  "requestId": "req-bad-1",
  "workSessionId": "other-session",
  "agentId": ${JSON.stringify(spec.agentId)},
  "providerSessionId": "local-sess-2",
  "workspaceRoot": ${JSON.stringify(spec.workspaceRoot)},
  "providerGeneration": ${JSON.stringify(spec.providerGeneration)},
}), flush=True)
ack = json.loads(sys.stdin.readline())
assert ack.get("accepted") is False
print(json.dumps({"type": "complete", "responseText": "${challenge}", "stopReason": "end_turn"}), flush=True)
`, "utf8");
  const mismatchRes = await runHermesPreflightRunner({
    pythonBin: "python3",
    runnerPath: mismatchRunner,
    env: process.env,
    spec,
    challenge,
    timeoutMs: 10_000,
  });
  assert.equal(mismatchRes.passed, false);
  assert.equal(mismatchRes.bindingRejected, true);
  assert.equal(mismatchRes.blockerCode, "session_binding_rejected");

  // 4. Incomplete protocol (complete without session_binding) -> fails closed
  const noBindRunner = join(dir, "no-bind-runner.py");
  writeFileSync(noBindRunner, `
import json
print(json.dumps({"type": "complete", "responseText": "${challenge}", "stopReason": "end_turn"}), flush=True)
`, "utf8");
  const noBindRes = await runHermesPreflightRunner({
    pythonBin: "python3",
    runnerPath: noBindRunner,
    env: process.env,
    spec,
    challenge,
    timeoutMs: 10_000,
  });
  assert.equal(noBindRes.passed, false);
  assert.equal(noBindRes.blockerCode, "protocol_incomplete");

  // 5. Wrong challenge text -> inference_unverified
  const wrongChallengeRunner = join(dir, "wrong-challenge.py");
  writeFileSync(wrongChallengeRunner, `
import json, sys
print(json.dumps({
  "type": "session_binding",
  "requestId": "req-wc-1",
  "workSessionId": ${JSON.stringify(spec.workSessionId)},
  "agentId": ${JSON.stringify(spec.agentId)},
  "providerSessionId": "local-sess-3",
  "workspaceRoot": ${JSON.stringify(spec.workspaceRoot)},
  "providerGeneration": ${JSON.stringify(spec.providerGeneration)},
}), flush=True)
sys.stdin.readline()
print(json.dumps({"type": "complete", "responseText": "WRONG_TOKEN", "stopReason": "end_turn"}), flush=True)
`, "utf8");
  const wcRes = await runHermesPreflightRunner({
    pythonBin: "python3",
    runnerPath: wrongChallengeRunner,
    env: process.env,
    spec,
    challenge,
    timeoutMs: 10_000,
  });
  assert.equal(wcRes.passed, false);
  assert.equal(wcRes.blockerCode, "inference_unverified");

  // 6. Timeout termination
  const hangRunner = join(dir, "hang-runner.py");
  writeFileSync(hangRunner, "import time\ntime.sleep(30)\n", "utf8");
  const hangRes = await runHermesPreflightRunner({
    pythonBin: "python3",
    runnerPath: hangRunner,
    env: process.env,
    spec,
    challenge,
    timeoutMs: 300,
  });
  assert.equal(hangRes.passed, false);
  assert.equal(hangRes.timedOut, true);
  assert.equal(hangRes.blockerCode, "inference_timeout");

  console.log("hermes-preflight-runner.test.mjs: all assertions passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
