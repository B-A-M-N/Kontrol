/**
 * CLI dispatcher for `kontrol webui ...`.
 */
import { runWebUiCatalogCheck } from "./catalog-check.js";
import { runWebUiQualify } from "./qualify.js";
import { runWebUiEnable, runWebUiSetup, runWebUiTunnelRunner } from "./setup.js";
import { runWebUiStatus } from "./status.js";

export async function runWebUiCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "setup";
  if (sub === "tunnel-run") {
    const exitCode = await runWebUiTunnelRunner(args.slice(1));
    process.exitCode = exitCode;
    return;
  }
  if (sub === "catalog-check") {
    const report = await runWebUiCatalogCheck(args.slice(1), process.env);
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (sub === "qualify") {
    const result = await runWebUiQualify(args.slice(1), process.env);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (sub === "status") {
    const status = await runWebUiStatus(process.env, args.slice(1));
    if (args.includes("--json")) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log("WebUI Supervision Status:");
      console.log(`  Active build:              ${status.activeBuildId ?? "unknown"}${status.activeGenerationSource ? ` (${status.activeGenerationSource})` : ""}`);
      console.log(`  Provider / mode:           ${status.provider}${status.mode ? ` (${status.mode})` : ""} | settlement=${status.settlementMode}`);
      if (status.returnPathPrincipalId || status.connectorIdentity) {
        console.log(`  Return-path identity:      principal=${status.returnPathPrincipalId ?? "any"} connector=${status.connectorIdentity ?? "any"}`);
      }
      console.log(`  Server:                    ${status.serverReachable ? "online" : "offline"}`);
      console.log(`  WebUI reviewer credential: ${status.secretConfigured ? (status.webuiProbeAuthorized ? "configured (authorized)" : "configured (unauthorized)") : (status.webuiProbeAuthorized ? "owner/diagnostics probe authorized" : "not configured")}`);
      console.log(`  Browser profile:           ${status.browserProfileId}`);
      console.log(`  Decision mode:             ${status.decisionMode}`);
      console.log(`  Tunnel component:          configured=${status.tunnelComponentConfigured} required=${status.tunnelComponentRequired}`);
      console.log(`  Ready to qualify:          ${status.readyToQualify ? "yes" : "no"}`);
      console.log(`  Qualified for production:  ${status.qualifiedForProduction ? "yes" : "no"} (receipt=${status.qualified ? "present" : "missing"})`);
      if (status.readinessLayers) {
        const l = status.readinessLayers;
        console.log(`  Readiness layers:          browser=${l.browserTransportReady} auth=${l.providerAuthReady} project=${l.projectPolicyReady} returnPathAuth=${l.returnPathAuthenticated} catalogDiscovered=${l.catalogDiscovered} catalogCompatible=${l.catalogCompatible} qualified=${l.protocolRoundTripQualified} workers=${l.workerDispatchReady}`);
      }
      if (status.readyz) {
        console.log(`  Readiness probe:           ${status.readyz.ready ? "READY" : "NOT READY"}`);
        if (status.readyz.toolSurfaceAssurance) {
          console.log(`  Tool surface assurance:    ${status.readyz.toolSurfaceAssurance}`);
        }
        if (status.readyz.failures && status.readyz.failures.length > 0) {
          console.log(`  Failures:\n${status.readyz.failures.map((f) => `    - ${f}`).join("\n")}`);
        }
      }
    }
    return;
  }
  if (sub === "enable") {
    const forceOffline = args.includes("--force-offline");
    const res = await runWebUiEnable(process.env, { forceOffline });
    if (args.includes("--json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Enabled WebUI-guarded supervision in ${res.configPath} (webui-tunnel marked required=true, qualified=${res.qualified}). Restart Kontrol service to apply.`);
    if (res.warning) {
      console.warn(`WARNING: ${res.warning}`);
    }
    return;
  }
  if (sub !== "setup") {
    console.error(`Unknown webui subcommand "${sub}". Usage: kontrol webui setup [--profile <id>] [--tunnel-profile <name>] [--tunnel-id <id>] [--rotate-secret] [--json] | kontrol webui qualify [--workspace <path>] | kontrol webui enable [--force-offline] [--json] | kontrol webui status [--json] | kontrol webui tunnel-run <tunnel-client-args...>`);
    process.exitCode = 2;
    return;
  }
  const result = runWebUiSetup(args.slice(1));
  if (args.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Staged WebUI supervision configuration (no offline DB mutation performed):`);
  console.log(`  config:            ${result.configPath}`);
  console.log(`  auth (0600):       ${result.authPath} (${result.secretGenerated ? "generated new webuiReviewerSecret" : "kept existing webuiReviewerSecret"})`);
  console.log(`  browser profile:   ${result.browserProfileId}`);
  console.log(`  decision mode:     ${result.supervisorDecisionMode}`);
  console.log(`  tunnel component:  kontrol-${result.tunnelComponentName}.service (authority=webui, profile=${result.tunnelProfile})`);
  if (result.restartRequired) {
    console.log(`  NOTE:              Restart Kontrol service so the running core loads the new webuiReviewerSecret.`);
  }
  console.log(`\nNext steps:`);
  console.log(`  1. Promote/restart the Kontrol candidate with 'kontrol service install' / 'kontrol service restart'.`);
  console.log(`  2. Create/authenticate profile "${result.browserProfileId}" through the running control plane (begin_reviewer_browser_auth / complete_reviewer_browser_auth).`);
  console.log(`  3. Register the dedicated ChatGPT app ("Kontrol Supervisor") against kontrol-webui-tunnel.service.`);
  console.log(`  4. Run 'kontrol webui enable' once qualified to switch default mode to webui_guarded.`);
}
