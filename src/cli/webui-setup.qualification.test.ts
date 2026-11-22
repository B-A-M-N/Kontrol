import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWebUiEnable } from "./webui-setup.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-webui-qualification-"));
const originalFetch = globalThis.fetch;
try {
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    webuiBrowserProfileId: "profile-test",
    serviceComponents: [{ name: "webui-tunnel", kind: "tunnel", authority: "webui" }],
  }));
  const authPath = join(dir, "auth.json");
  writeFileSync(authPath, JSON.stringify({ webuiReviewerSecret: "r".repeat(48) }));
  chmodSync(authPath, 0o600);
  const env = { ...process.env, KONTROL_CONFIG_DIR: dir, KONTROL_HOST: "127.0.0.1", KONTROL_PORT: "7676" };

  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, ready: true, signals: {}, failures: [] }), {
    status: 200, headers: { "content-type": "application/json" },
  });

  const identity = () => ({ buildId: "build-test", subjectFingerprint: "subject-test" });
  let rejected = "";
  try {
    await runWebUiEnable(env, { qualificationIdentity: identity, qualificationCurrent: () => false });
  } catch (error) {
    rejected = error instanceof Error ? error.message : String(error);
  }
  assert.match(rejected, /readiness, not a live reviewer round trip/);
  assert.match(rejected, /kontrol webui qualify/);

  const qualified = await runWebUiEnable(env, {
    qualificationIdentity: identity,
    qualificationCurrent: ({ buildId, subjectFingerprint }) => buildId === "build-test" && subjectFingerprint === "subject-test",
  });
  assert.equal(qualified.qualified, true, "a current matching receipt qualifies the enable operation");

  const offline = await runWebUiEnable(env, { forceOffline: true });
  assert.equal(offline.qualified, false, "force-offline remains explicitly unqualified");
  assert.match(offline.warning ?? "", /unqualified offline mode/);
} finally {
  globalThis.fetch = originalFetch;
  rmSync(dir, { recursive: true, force: true });
}
console.log("webui-setup.qualification.test.ts: all assertions passed");
