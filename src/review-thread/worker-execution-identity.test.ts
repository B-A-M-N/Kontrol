import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalizeExecutionIdentity, resolveWorkerExecutionIdentity } from "./worker-execution-identity.js";
import { createReviewPacket } from "./review-packet.js";

const run: any = {
  runId: "acp_run_1",
  agentName: "hermes-agent",
  agentId: "agent_hermes",
  attemptNumber: 2,
  status: "running",
  webhookDelivered: false,
  createdAt: new Date().toISOString(),
};

const pinnedAttemptIdentity = canonicalizeExecutionIdentity({
  agent_id: "agent_hermes",
  runtime_instance_id: "inst-123",
  adapter: "hermes-native",
  adapter_generation: "gen-abc",
  hermes_version: "1.0.4",
  runtime_generation: "rt-gen-1",
  provider: "nvidia",
  model: "nvidia/nemotron-3-ultra-550b-a55b",
  provider_generation: "prov-gen-1",
  provider_config_sha256: "sha256-config",
  apiKey: "must-never-be-kept",
});
assert.ok(pinnedAttemptIdentity, "canonical execution identity builds from adapter receipt");

const registry: any = {
  getLatestDispatchAttemptForRun: (runId: string) => runId === "acp_run_1" ? {
    dispatchIdempotencyKey: "disp_1",
    runId: "acp_run_1",
    agentId: "agent_hermes",
    attemptNumber: 2,
    remoteRunId: "remote_1",
    status: "accepted",
    executionIdentityJson: pinnedAttemptIdentity.identityJson,
    executionIdentitySha256: pinnedAttemptIdentity.identitySha256,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } : undefined,
  // Even if mutable registry metadata changes later to model B, the pinned
  // attempt identity must NOT change.
  getAgentAdapterMetadata: () => ({
    adapter: "hermes-native",
    provider: "other-provider",
    model: "other/model-b",
  }),
};

const identity = resolveWorkerExecutionIdentity(registry, run);
assert.equal(identity?.agentId, "agent_hermes");
assert.equal(identity?.agentName, "hermes-agent");
assert.equal(identity?.runtimeInstanceId, "inst-123");
assert.equal(identity?.adapter, "hermes-native");
assert.equal(identity?.runtimeGeneration, "rt-gen-1");
assert.equal(identity?.provider, "nvidia");
assert.equal(identity?.model, "nvidia/nemotron-3-ultra-550b-a55b");
assert.equal(identity?.attemptNumber, 2);
assert.equal(identity?.dispatchIdempotencyKey, "disp_1");
assert.equal(identity?.executionIdentitySha256, pinnedAttemptIdentity.identitySha256);
assert.equal(identity?.identitySource, "dispatch_attempt");
assert.equal((identity as any).apiKey, undefined, "no credential material in identity");

const noRegistry = resolveWorkerExecutionIdentity(undefined, run);
assert.equal(noRegistry?.identitySource, "legacy_run");
assert.equal(noRegistry?.executionIdentitySha256, undefined);
assert.equal(noRegistry?.provider, undefined, "never guess a model without trusted pinned attempt metadata");
assert.equal(resolveWorkerExecutionIdentity(registry, undefined), undefined);

const session: any = { id: "wsess_1", title: "fix add" };
const submission: any = {
  id: "sub_1", submissionNumber: 1, reviewEpoch: 1, diffSha256: "sha256-diff",
  snapshotKind: "git", snapshotRef: "abc", files: [], message: "fix",
};
const packet = createReviewPacket({
  session, submission, roundNumber: 1, priorFeedback: [], workerExecution: identity,
});
assert.equal(packet.workerExecution?.model, identity?.model);
assert.match(packet.workerExecution?.note ?? "", /Server-pinned/);
assert.match(packet.workerExecution?.note ?? "", /not settable by the WebUI model/);
const serialised = JSON.stringify(packet);
assert.match(serialised, /nvidia\/nemotron-3-ultra-550b-a55b/);
assert.equal(createHash("sha256").update(serialised).digest("hex").length, 64);

const without = createReviewPacket({ session, submission, roundNumber: 1, priorFeedback: [] });
assert.equal(without.workerExecution, undefined, "model-agnostic packets remain valid with no pinned identity");

console.log("worker-execution-identity.test.ts: all assertions passed");
