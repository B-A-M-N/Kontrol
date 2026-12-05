import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Import the adapter module under a specific agent selection. ACP_AGENT_BIN is
// read from process.env at module-eval time, so set it before importing. The
// query suffix busts the ESM module cache so each env variation re-evaluates.
function loadAdapter(env) {
  process.env.ACP_AGENT_BIN = env.ACP_AGENT_BIN;
  const q = encodeURIComponent(`x=${env.ACP_AGENT_BIN}`);
  return import(`../scripts/acp-crush-adapter.mjs?${q}`);
}

let pass = 0;
const t = async (name, fn) => {
  try {
    await fn();
    console.log("  PASS:", name);
    pass++;
  } catch (e) {
    throw new Error(`FAIL: ${name} -> ${e.message}`);
  }
};

const tempDirs = [];
const crushSource = readFileSync("scripts/acp-crush-adapter.mjs", "utf8");
assert.match(crushSource, /prepareOwnedChild\(agentLaunch\.command/);
assert.ok(crushSource.indexOf('launchState: "start_requested"') < crushSource.indexOf("await launchGate.start()"),
  "CRUSH start intent is durable before opening the worker launch gate");
assert.ok(crushSource.indexOf("await launchGate.start()") < crushSource.indexOf('run.remoteRunId, "running"'),
  "CRUSH acceptance is persisted only after the agent child has spawned");
assert.match(crushSource, /validateReadOnlyDispatchRequest\(body, run\.workspaceRoot, ADAPTER_SECRET, agentIdentity\?\.agentId\)/,
  "CRUSH verifies the server-signed read-only grant before preparing a child");
assert.match(crushSource, /executionReceipt: run\.readOnlyExecutionReceipt/,
  "CRUSH persists the correlated read-only receipt with its durable dispatch record");
assert.match(crushSource, /else if \(workSessionId && \(!run\.workspaceLeaseNonce/,
  "read-only CRUSH dispatch does not require a mutation lease");

async function makeRealDir() {
  const dir = await mkdtemp(join(tmpdir(), "kontrol-adapter-test-"));
  tempDirs.push(dir);
  await writeFile(join(dir, "marker.txt"), "x");
  return realpath(dir);
}

try {
  // ── Unsupported agent selections fail closed ──
  {
    await t("hermes is rejected by the CRUSH HTTP adapter", async () => {
      await assert.rejects(
        () => loadAdapter({ ACP_AGENT_BIN: "hermes" }),
        /Hermes must be integrated through its native `hermes acp` stdio server/,
      );
    });
  }

  // ── CRUSH agent wiring (default) ──
  {
    const mod = await loadAdapter({ ACP_AGENT_BIN: "crush" });
    const args = mod.buildAgentArgs("do the thing");
    await t("crush receives a fixed positional instruction without task leakage", () => {
      // 54ddc1c9 added `-y`: skip CRUSH interactive permission prompts for
      // non-interactive ACP worker runs (workspace boundaries, review
      // checkpoints, and approvals still enforced by Kontrol). The prompt
      // stays fixed; the task itself must never leak into argv.
      assert.deepEqual(args, ["run", "-y", "--debug", "--quiet", mod.CRUSH_STDIN_INSTRUCTION]);
      assert.match(mod.CRUSH_STDIN_INSTRUCTION, /standard input/);
      assert.equal(args.some((arg) => arg.includes("do the thing")), false);
    });
    await t("crush registered agent name is cli-coding-agent", () => {
      assert.equal(mod.REGISTERED_AGENT_NAME, "cli-coding-agent");
    });
    await t("adapter keeps a bounded output tail", () => {
      const tail = mod.appendBoundedOutput("abc", "def", 4);
      assert.equal(tail, "cdef");
      assert.equal(mod.appendBoundedOutput("", "x".repeat(mod.OUTPUT_TAIL_CHARS + 1)).length, mod.OUTPUT_TAIL_CHARS);
      assert.ok(
        Buffer.byteLength(mod.appendBoundedOutput("", "💥".repeat(mod.OUTPUT_TAIL_CHARS), mod.OUTPUT_TAIL_CHARS), "utf8") <= mod.OUTPUT_TAIL_CHARS,
        "output tail limit is measured in UTF-8 bytes",
      );
    });
    await t("synthetic smoke has started and completed lifecycle stages", () => {
      assert.deepEqual(mod.SMOKE_LIFECYCLE_EVENTS, ["started", "completed"]);
    });
    await t("adapter events carry stable sequence identities", () => {
      const run = { remoteRunId: "crush-test", eventSequence: 0 };
      const first = mod.createAdapterEvent(run, "output_delta", { text: "a" });
      const second = mod.createAdapterEvent(run, "output_delta", { text: "b" });
      assert.equal(first.event_id, "crush-test:1");
      assert.equal(second.event_id, "crush-test:2");
      assert.equal(first.event_sequence < second.event_sequence, true);
    });
    await t("read-only CRUSH drops Kontrol tokens and bridge credentials", () => {
      const env = mod.workerEnvironment({ readOnlyAudit: true }, {
        KONTROL_CHILD_ENV_ALLOWLIST: "TEST_TOOLCHAIN_LABEL",
        KONTROL_READ_ONLY_AGENT_ENV_ALLOWLIST: "OPENAI_API_KEY",
        OPENAI_API_KEY: "provider-key",
        TEST_TOOLCHAIN_LABEL: "approved-toolchain",
        KONTROL_WORKER_TOKEN: "worker-secret",
        KONTROL_BRIDGE_URL: "http://control-plane.invalid",
        KONTROL_BRIDGE_ENV: "production",
        KONTROL_READ_ONLY_EXECUTION: "1",
      });
      assert.deepEqual(env, {
        TEST_TOOLCHAIN_LABEL: "approved-toolchain",
        OPENAI_API_KEY: "provider-key",
      });
    });
  }

  // ── Fail-closed workspace root validation (P0 #6) ──
  {
    const mod = await loadAdapter({ ACP_AGENT_BIN: "crush" });
    const realDir = await makeRealDir();
    await t("valid absolute existing dir is accepted", async () => {
      const r = await mod.validateWorkspaceRoot(realDir);
      assert.equal(r, realDir);
    });
    await t("missing root throws InvalidWorkspaceRootError (no fallback)", async () => {
      await assert.rejects(
        () => mod.validateWorkspaceRoot(undefined),
        (e) => e.name === "InvalidWorkspaceRootError" && e.code === "invalid_workspace_root",
      );
    });
    await t("nonexistent absolute path throws (no fallback)", async () => {
      await assert.rejects(
        () => mod.validateWorkspaceRoot("/nonexistent/path/that/should/not/exist"),
        (e) => e.name === "InvalidWorkspaceRootError",
      );
    });
    await t("existing relative path throws (absolute required)", async () => {
      await assert.rejects(
        () => mod.validateWorkspaceRoot("scripts"),
        (e) => e.name === "InvalidWorkspaceRootError",
      );
    });
    await t("relative path throws (absolute required)", async () => {
      await assert.rejects(
        () => mod.validateWorkspaceRoot("relative/path"),
        (e) => e.name === "InvalidWorkspaceRootError",
      );
    });
    await t("existing file path throws (directory required)", async () => {
      await assert.rejects(
        () => mod.validateWorkspaceRoot(join(process.cwd(), "package.json")),
        (e) => e.name === "InvalidWorkspaceRootError",
      );
    });
  }

  console.log(`acp-adapter.test.mjs: ${pass} passed`);
} finally {
  for (const d of tempDirs) await rm(d, { recursive: true, force: true }).catch(() => {});
}
