import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWebUiEnable, runWebUiStatus } from "./webui-setup.js";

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

  // P1 regression: webui status must separate serverReachable from webuiProbeAuthorized.
  // When no webuiReviewerSecret is configured while /healthz is 200 OK, serverReachable
  // (and serverOnline) MUST be true while webuiProbeAuthorized and webuiTransportReady are false.
  const unconfiguredDir = mkdtempSync(join(tmpdir(), "kontrol-webui-status-unconf-"));
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/healthz")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("forbidden", { status: 403 });
    };
    const status = await runWebUiStatus({
      ...process.env,
      KONTROL_CONFIG_DIR: unconfiguredDir,
      KONTROL_STATE_DIR: join(unconfiguredDir, "state"),
      KONTROL_HOST: "127.0.0.1",
      KONTROL_PORT: "7676",
    });
    assert.equal(status.serverReachable, true, "online server must report serverReachable=true even without WebUI credential");
    assert.equal(status.serverOnline, true, "serverOnline compatibility alias must match serverReachable");
    assert.equal(status.secretConfigured, false);
    assert.equal(status.webuiProbeAuthorized, false);
    assert.equal(status.webuiTransportReady, false);
    assert.equal(status.qualified, false);
  } finally {
    rmSync(unconfiguredDir, { recursive: true, force: true });
  }

  // P1 #9 regression: runWebUiStatus honors --provider, --settlement-mode, --principal-id, --connector-id,
  // exposes all 8 readiness layers, and separates readyToQualify from qualifiedForProduction.
  {
    let probedUrl = "";
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/healthz")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      probedUrl = url;
      return new Response(JSON.stringify({
        ok: true,
        ready: true,
        qualified: false,
        provider: "chatgpt",
        mode: "persistent_project_thread",
        settlementMode: "delivery_scoped_client",
        buildId: "build-cli-1",
        toolSurfaceVersion: "1.0.4+cli",
        toolSurfaceAssurance: "discovered_current",
        readinessLayers: {
          browserTransportReady: true,
          providerAuthReady: true,
          toolSurfaceReady: true,
          projectPolicyReady: true,
          workerDispatchReady: true,
        },
        catalogAssurance: {
          settlementMode: "delivery_scoped_client",
          returnPathAuthenticated: true,
          catalogDiscovered: true,
          catalogCompatible: true,
          protocolRoundTripQualified: false,
          discoverySource: "live_session",
          explicitCatalogAccepted: false,
        },
        signals: {},
        failures: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const scopedStatus = await runWebUiStatus(env, [
      "--provider", "chatgpt",
      "--settlement-mode", "delivery_scoped_client",
      "--mode", "persistent_project_thread",
      "--principal-id", "oauth-client:ocliv",
      "--connector-id", "oauth-client:ocliv",
    ]);
    assert.match(probedUrl, /provider=chatgpt/);
    assert.match(probedUrl, /settlementMode=delivery_scoped_client/);
    assert.match(probedUrl, /mode=persistent_project_thread/);
    assert.match(probedUrl, /principalId=oauth-client%3Aocliv/);
    assert.match(probedUrl, /connectorIdentity=oauth-client%3Aocliv/);
    assert.equal(scopedStatus.provider, "chatgpt");
    assert.equal(scopedStatus.settlementMode, "delivery_scoped_client");
    assert.equal(scopedStatus.readyToQualify, true, "ready transport without receipt must report readyToQualify=true");
    assert.equal(scopedStatus.qualified, false);
    assert.equal(scopedStatus.qualifiedForProduction, false, "unqualified transport MUST report qualifiedForProduction=false");
    assert.deepEqual(scopedStatus.readinessLayers, {
      browserTransportReady: true,
      providerAuthReady: true,
      projectPolicyReady: true,
      returnPathAuthenticated: true,
      catalogDiscovered: true,
      catalogCompatible: true,
      protocolRoundTripQualified: false,
      workerDispatchReady: true,
    });
  }
} finally {
  globalThis.fetch = originalFetch;
  rmSync(dir, { recursive: true, force: true });
}
console.log("webui-setup.qualification.test.ts: all assertions passed");
