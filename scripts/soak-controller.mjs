#!/usr/bin/env node
// K-REV-040: durable soak workload controller.
//
// Manages unattended endurance workloads under a dedicated systemd user unit
// (so workload lifetime is independent of any interactive agent session) and
// reconciles dead workloads to a non-passing terminal receipt state.
//
// Usage:
//   node scripts/soak-controller.mjs status --report <path> [--lease <path>]
//   node scripts/soak-controller.mjs reconcile --report <path> [--lease <path>] [--no-probe]
//   node scripts/soak-controller.mjs start-unit --unit <name> --report <path> -- <beta-soak args...>
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultLeasePathForReport,
  inspectOwnerLiveness,
  readJsonSafe,
  reconcileSoakOwnership,
} from "./lib/soak-ownership.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function option(argv, name) {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

const command = process.argv[2];
const args = process.argv.slice(3);

if (command === "status") {
  const reportArg = option(args, "--report");
  if (!reportArg) {
    console.error("Usage: soak-controller.mjs status --report <path> [--lease <path>]");
    process.exit(2);
  }
  const reportPath = resolve(reportArg);
  const leasePath = option(args, "--lease") ? resolve(option(args, "--lease")) : defaultLeasePathForReport(reportPath);
  const leaseRead = readJsonSafe(leasePath);
  const reportRead = readJsonSafe(reportPath);
  const liveness = leaseRead.valid ? inspectOwnerLiveness(leaseRead.value) : { alive: false, reason: "missing_lease" };
  const summary = {
    reportPath,
    leasePath,
    reportStatus: reportRead.valid ? reportRead.value.status : (reportRead.exists ? "corrupt" : "missing"),
    ownerAlive: liveness.alive,
    livenessReason: liveness.reason,
    runId: leaseRead.value?.runId ?? null,
    pid: leaseRead.value?.pid ?? null,
    lastHeartbeatAt: leaseRead.value?.lastHeartbeatAt ?? null,
    lastCompletedIteration: leaseRead.value?.lastCompletedIteration ?? reportRead.value?.iterations ?? 0,
    needsReconciliation: (reportRead.value?.status === "running" || (reportRead.exists && !reportRead.valid)) && !liveness.alive,
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.needsReconciliation ? 1 : 0);
}

if (command === "reconcile") {
  const reportArg = option(args, "--report");
  if (!reportArg) {
    console.error("Usage: soak-controller.mjs reconcile --report <path> [--lease <path>] [--run-id <id>] [--no-probe]");
    process.exit(2);
  }
  const reportPath = resolve(reportArg);
  const leasePath = option(args, "--lease") ? resolve(option(args, "--lease")) : defaultLeasePathForReport(reportPath);
  const expectedRunId = option(args, "--run-id") || undefined;
  const noProbe = args.includes("--no-probe");
  const result = await reconcileSoakOwnership(
    { reportPath, leasePath, expectedRunId },
    { probeDefault: !noProbe },
  );
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

if (command === "start-unit") {
  const unitName = option(args, "--unit");
  const reportArg = option(args, "--report");
  const sepIdx = args.indexOf("--");
  const soakArgs = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];
  if (!unitName || !reportArg) {
    console.error("Usage: soak-controller.mjs start-unit --unit <kontrol-soak-workload-*> --report <path> -- <beta-soak args>");
    process.exit(2);
  }
  if (!/^kontrol[a-z0-9._-]+$/.test(unitName)) {
    console.error(`Refusing invalid unit name: ${unitName}`);
    process.exit(2);
  }
  const reportPath = resolve(reportArg);
  const leasePath = defaultLeasePathForReport(reportPath);
  // Reconcile any prior dead owner first; refuse to overwrite a live soak.
  const pre = await reconcileSoakOwnership({ reportPath, leasePath }, { probeDefault: false });
  if (pre.alive) {
    console.error(`[soak-controller] REFUSED: live soak run ${pre.runId} already owns ${reportPath}`);
    process.exit(1);
  }
  // K-REV-056: bind ExecStopPost reconciliation strictly to this runId so an
  // older unit's teardown can never reconcile a newer run's ownership lease.
  const runId = option(args, "--run-id") || randomUUID();
  const envFile = option(args, "--env-file") ? resolve(option(args, "--env-file")) : undefined;
  const reconcileCmd = `${process.execPath} ${resolve(root, "scripts", "soak-controller.mjs")} reconcile --report ${reportPath} --run-id ${runId}`;
  const runResult = spawnSync("systemd-run", [
    "--user",
    `--unit=${unitName}`,
    "--collect",
    "--property=Type=simple",
    `--property=WorkingDirectory=${root}`,
    ...(envFile ? [`--property=EnvironmentFile=${envFile}`] : []),
    `--property=Environment=KONTROL_SOAK_SYSTEMD_UNIT=${unitName}.service`,
    `--property=Environment=KONTROL_SOAK_RUN_ID=${runId}`,
    `--property=ExecStopPost=-${reconcileCmd}`,
    process.execPath,
    resolve(root, "scripts", "beta-soak.mjs"),
    "--report",
    reportPath,
    ...soakArgs,
  ], { stdio: "inherit" });
  process.exit(runResult.status ?? 1);
}

console.error(`Unknown command: ${String(command)} (expected status, reconcile, or start-unit)`);
process.exit(2);
