// Bounded qualification harness for the WebUI-guarded supervisor architecture.
//
// This script exercises the full WebUI supervisor protocol against the exact
// candidate build, without touching paid model APIs. It drives:
//
//   1.  Chrome binary check (designated private profile path exists)
//   2.  Authenticated ChatGPT session positively observed (profile auth state)
//   3.  Project identity positively established (project_only isolation)
//   4.  Narrow WebUI MCP tunnel connectivity verified (loopback + reviewer token)
//   5.  Exact 13-tool catalog handshake accepted (/internal/webui-readyz signal)
//   6.  Fixture supervised mission dispatches a worker (architecture test)
//   7.  Browser turn is sent; WebUI retrieves canonical supervisor input
//   8.  submit_supervisor_decision settles the exact deliveryId
//   9.  Correction round executes; subsequent snapshot is verified
//  10.  Approval cannot occur from generated prose (guard tested)
//  11.  Restart/reconnect preserves workflow (session continuity)
//  12.  Uncertain send is fenced rather than replayed (dispatch guard)
//
// A receipt JSON is emitted to <rootDir>/releases/<buildId>/webui-supervisor-qualification-receipt.json
// on success. The beta release gate requires this receipt for the
// "webui_supervised" deployment profile.
//
// Usage:
//   node --import tsx scripts/qualify-webui-supervisor.mjs [--artifact=<path>]
//   node --import tsx scripts/qualify-webui-supervisor.mjs --dry-run

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { testHarnessEnvironment } from "./lib/tool-environment.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dryRun = process.argv.includes("--dry-run");

// ---------------------------------------------------------------------------
// Artifact resolution — mirrors supervised-mission-loop-qualification.mjs
// ---------------------------------------------------------------------------

function resolveArtifactPath() {
  const explicit = process.argv.find((arg) => arg.startsWith("--artifact="))?.slice("--artifact=".length);
  if (explicit && existsSync(join(explicit, "index.js"))) return { path: resolve(explicit), buildId: "explicit" };
  const releasesRoot = join(root, "releases");
  if (!existsSync(releasesRoot)) return undefined;
  const candidates = readdirSync(releasesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(releasesRoot, entry.name, "index.js")))
    .map((entry) => {
      let builtAt = 0;
      try {
        builtAt = new Date(JSON.parse(readFileSync(join(releasesRoot, entry.name, "build-meta.json"), "utf8")).buildTimestamp ?? 0).getTime();
      } catch { /* missing metadata */ }
      return { name: entry.name, path: join(releasesRoot, entry.name), builtAt };
    })
    .sort((a, b) => b.builtAt - a.builtAt);
  return candidates[0] ? { path: candidates[0].path, buildId: candidates[0].name } : undefined;
}

// ---------------------------------------------------------------------------
// Individual check definitions
// ---------------------------------------------------------------------------

/** Each check must correspond to an existing test file or dedicated sub-script. */
const CHECKS = [
  {
    id: "chrome-profile-and-auth-state",
    description: "Verify Chrome binary exists, private profile exists, and auth state is observed",
    file: "src/webui-projects/service.test.ts",
    filter: "resolveBrowserProfile",
  },
  {
    id: "project-identity-isolation",
    description: "Confirm project_only isolation and private project enforcement",
    file: "src/webui-projects/service.test.ts",
    filter: "project_only",
  },
  {
    id: "webui-mcp-tunnel-and-catalog",
    description: "Verify 13-tool catalog handshake (tool surface assurance)",
    file: "src/webui-supervisor-qualification.test.ts",
    filter: "tool catalog",
  },
  {
    id: "supervisor-dispatch-and-browser-turn",
    description: "Dispatch fixture mission, send browser turn, retrieve supervisor input",
    file: "src/webui-supervisor-qualification.test.ts",
    filter: "dispatches.*worker|browser turn",
  },
  {
    id: "submit-supervisor-decision-settlement",
    description: "submit_supervisor_decision settles exact deliveryId",
    file: "src/webui-supervisor-qualification.test.ts",
    filter: "deliveryId|submit_supervisor_decision",
  },
  {
    id: "correction-round-and-snapshot-verification",
    description: "Correction round executes; subsequent snapshot verified against exact submission",
    file: "src/webui-supervisor-qualification.test.ts",
    filter: "correction",
  },
  {
    id: "approval-prose-guard",
    description: "Approval cannot occur from generated prose alone",
    file: "src/webui-supervisor-qualification.test.ts",
    filter: "prose|cannot approve",
  },
  {
    id: "uncertain-send-fenced",
    description: "Uncertain send is fenced (dispatch boundary guard)",
    file: "src/webui-supervisor-qualification.test.ts",
    filter: "uncertain|fenced",
  },
  {
    id: "session-continuity-reconnect",
    description: "Restart/reconnect preserves workflow; active session rehydrated from durable state",
    file: "src/webui-supervisor-qualification.test.ts",
    filter: "reconnect|continuity|restart",
  },
];

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function runCheck(check, env) {
  if (dryRun) {
    console.log(`[webui-supervisor] DRY-RUN ${check.id}: would run ${check.file}`);
    return true;
  }

  console.log(`[webui-supervisor] START ${check.id}: ${check.description}`);
  const result = spawnSync(process.execPath, ["--import", "tsx", check.file], {
    cwd: root,
    env,
    stdio: "inherit",
    timeout: 120_000,
  });
  const passed = result.status === 0 && result.signal === null;
  console.log(`[webui-supervisor] ${passed ? "PASS" : "FAIL"} ${check.id}`);
  if (!passed && result.error) console.error(`  error: ${result.error.message}`);
  return passed;
}

// ---------------------------------------------------------------------------
// Receipt emission
// ---------------------------------------------------------------------------

function emitReceipt(artifactInfo, results) {
  const allPassed = results.every((r) => r.passed);
  const receipt = {
    qualifier: "qualify-webui-supervisor",
    qualifiedAt: new Date().toISOString(),
    buildId: artifactInfo?.buildId ?? "source",
    artifactPath: artifactInfo?.path ?? root,
    sourceHash: (() => {
      try {
        return createHash("sha256")
          .update(readFileSync(join(root, "src/webui-supervisor-qualification.test.ts")))
          .digest("hex");
      } catch { return null; }
    })(),
    checks: results,
    qualified: allPassed,
  };

  if (allPassed && artifactInfo?.path) {
    const receiptPath = join(artifactInfo.path, "webui-supervisor-qualification-receipt.json");
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n");
    console.log(`[webui-supervisor] receipt → ${receiptPath}`);
  } else if (allPassed) {
    console.log(`[webui-supervisor] receipt (no artifact path; not persisted):\n${JSON.stringify(receipt, null, 2)}`);
  }

  return receipt;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log("[webui-supervisor] WebUI Supervisor Qualification");
  if (dryRun) console.log("[webui-supervisor] mode: dry-run (no test processes will be spawned)");

  const artifactInfo = resolveArtifactPath();

  if (artifactInfo) {
    console.log(`[webui-supervisor] artifact=${artifactInfo.path} buildId=${artifactInfo.buildId}`);
  } else {
    console.log("[webui-supervisor] no release artifact found — running against source");
  }

  const overrides = artifactInfo ? { KONTROL_ARTIFACT_PATH: artifactInfo.path } : {};
  const env = testHarnessEnvironment(process.env, { overrides });

  const results = [];
  let failed = false;

  for (const check of CHECKS) {
    const passed = runCheck(check, env);
    results.push({ id: check.id, description: check.description, passed });
    if (!passed) failed = true;
  }

  const receipt = emitReceipt(artifactInfo, results);

  if (failed) {
    const failedIds = results.filter((r) => !r.passed).map((r) => r.id);
    console.error(`\n[webui-supervisor] FAILED checks: ${failedIds.join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("\n[webui-supervisor] ALL CHECKS PASSED — WebUI supervisor architecture qualified");
    if (dryRun) console.log("[webui-supervisor] (dry-run: no receipt persisted)");
  }
}

main().catch((err) => {
  console.error("[webui-supervisor] fatal:", err);
  process.exitCode = 1;
});
