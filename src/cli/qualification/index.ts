/**
 * CLI command dispatcher for `kontrol qualify ...`.
 */
import { runQualifyCancel, runQualifyInspect, runQualifyResolveDraft, runQualifyResume } from "./lifecycle.js";
import { importQualificationReceipt, listQualificationReceipts } from "./receipt-import.js";
import { runQualifyStatus } from "./status.js";
import { connectReviewerMcp, createBudgetedMcpCaller, flagValue } from "./context.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "./deadline-policy.js";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveActiveGeneration } from "../../deployment/active-generation.js";
import { projectReleaseState } from "../../release-states.js";
import { readReleaseEvidence } from "../../release-evidence.js";
import { runCandidateVerification } from "../../candidate-verification.js";
import { runQualifyAgentMessage } from "./workflows/agent-message.js";
import { runQualifyCancellation } from "./workflows/cancellation.js";
import { runQualifyExternalReviewer } from "./workflows/external-reviewer.js";
import { runQualifyFederation } from "./workflows/federation.js";
import { runQualifyHandoff } from "./workflows/handoff.js";
import { runQualifyHumanControls } from "./workflows/human-controls.js";
import { runQualifyNativeSurface } from "./workflows/native-surface.js";
import { runQualifyPersistentReviewLoop } from "./workflows/persistent-review.js";
import { runQualifyReviewedTask } from "./workflows/reviewed-task.js";
import { runQualifyWindowCommand } from "./window.js";

function usage(): never {
  console.error([
    "Usage:",
    "  kontrol qualify status [--profile <name>] [--provider <chatgpt|gemini|claude>] [--settlement-mode <delivery_scoped_client|reviewer_only>] [--principal-id <id>] [--connector-id <id>] [--reviewed-mode <direct_reviewer|webui_supervised>] [--agent <name>] [--from <agent>] [--to <agent>] [--json]",
    "  kontrol qualify release-status [--artifact <path>] [--json]",
    "  kontrol qualify provider-preflight [--artifact <path>] [--state-dir <path>] [--json]",
    "  kontrol qualify verify-candidate [--artifact <path>] [--state-dir <path>] [--json]",
    "  kontrol qualify window status [--state-dir <path>] [--json]",
    "  kontrol qualify window reconcile --deployment-id <id> --confirmation-id <id> --expires-at <iso> [--build-id <id>] [--content-sha256 <sha>] [--profile <name>] [--required-kinds <csv>] [--reason <text>] [--state-dir <path>] [--json]",
    "  kontrol qualify accept --confirmation-id <id> [--deployment-id <id>] [--profile <name>] [--provider <chatgpt|gemini|claude>] [--json]",
    "  kontrol qualify inspect <workSessionId|routeId> [--json]",
    "  kontrol qualify resolve-draft <workSessionId|routeId> [--attempt <id>] [--draft-sha256 <sha>] [--action <confirmed_draft_removed|confirmed_current_draft_retained>] --evidence <note> [--resume] [--json]",
    "  kontrol qualify resume <workSessionId|routeId> [--timeout-ms <ms>] [--json]",
    "  kontrol qualify cancel <workSessionId>",
    "  kontrol qualify reviewed-task [--workspace <path>] [--agent <name>] [--provider <name>] [--model <name>] [--webui-supervised] [--webui-provider <chatgpt|gemini|claude>] [--mode <isolated_review|persistent_session_thread|persistent_project_thread|pinned_conversation>] [--settlement-mode <delivery_scoped_client|reviewer_only>] [--principal-id <id>] [--connector-id <id>] [--keep-on-failure] [--json]",
    "  kontrol qualify human-controls [--workspace <path>] [--timeout-ms <ms>]",
    "  kontrol qualify cancellation [--workspace <path>] [--agent <name>]",
    "  kontrol qualify handoff [--workspace <path>] [--from <agent>] [--to <agent>]",
    "  kontrol qualify agent-message [--workspace <path>] [--agent <name>]",
    "  kontrol qualify native-surface [--workspace <path>] [--agent <name>]",
    "  kontrol qualify persistent-review-loop [--workspace <path>] [--agent <name>] [--provider <chatgpt|gemini|claude>] [--mode <persistent_project_thread|persistent_session_thread>] [--timeout-ms <ms>] [--keep-on-failure] [--json]",
    "  kontrol qualify external-reviewer --enrollment-id <id> [--agent <name>] [--workspace <path>] [--resume <qualificationId|workSessionId>] [--reconcile-missing-journal] [--obs1 <id>] [--obs2 <id>] [--no-wait] [--timeout-ms <ms>] [--json]",
    "                                           ^ BROWSER-FREE (Q-004/K17): the two-round external reviewer",
    "                                             round trip runs entirely through durable external transports",
    "                                             (scheduled_pull, mcp_events, https_webhook, email_relay) with",
    "                                             browserAutomationUsed=false enforced by the receipt verifier.",
    "                                             No browser process, auth, or WebUI binding is required or consulted.",
    "  kontrol qualify federation [--workspace <path>] [--keep-on-failure] [--json]",
    "  kontrol qualify import <receipt.json> [--allow-legacy]",
    "  kontrol qualify list [kind]",
  ].join("\n"));
  process.exit(2);
}

export async function runQualificationCommand(args: string[]): Promise<void> {
  const [sub, value] = args;
  if (sub === "status") {
    const status = await runQualifyStatus(args.slice(1), process.env);
    if (args.includes("--json")) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    console.log(`active build:              ${status.buildId}${status.activeGenerationSource ? ` (${status.activeGenerationSource})` : ""}`);
    console.log(`server readiness:          ${status.serverReadiness}`);
    console.log(`operational qualification: ${status.qualified ? "QUALIFIED" : "INCOMPLETE"}`);
    console.log("");
    for (const item of status.items) {
      const label = !item.required && item.state === "unavailable"
        ? "NOT REQUIRED"
        : item.state.toUpperCase();
      const avail = item.required && item.state !== "qualified" && !item.availableToExecute
        ? " (runtime target unavailable)"
        : "";
      console.log(`${item.kind.padEnd(28)} ${label}${avail}`);
    }
    if (status.reviewedTaskModes) {
      console.log("");
      console.log(`  reviewed_task (direct_reviewer)  ${status.reviewedTaskModes.directReviewer.state.toUpperCase()}`);
      console.log(`  reviewed_task (webui_supervised) ${status.reviewedTaskModes.webuiSupervised.state.toUpperCase()}`);
    }
    return;
  }
  if (sub === "window") {
    await runQualifyWindowCommand(args.slice(1), process.env);
    return;
  }
  if (sub === "accept") {
    const confirmationId = flagValue(args, "--confirmation-id");
    if (!confirmationId) throw new Error("accept requires --confirmation-id <id>");
    const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
    const { client } = await connectReviewerMcp(budget);
    try {
      const callBudgeted = createBudgetedMcpCaller(budget);
      const res = await callBudgeted(client, "accept_production_release", {
        confirmationId,
        ...(flagValue(args, "--deployment-id") ? { deploymentId: flagValue(args, "--deployment-id") } : {}),
        ...(flagValue(args, "--profile") ? { deploymentProfile: flagValue(args, "--profile") } : {}),
        ...(flagValue(args, "--provider") ? { provider: flagValue(args, "--provider") } : {}),
      }, { phase: "admission" });
      if (args.includes("--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`production acceptance: ${res.accepted === true ? "ACCEPTED" : "REJECTED"}`);
        if (Array.isArray(res.blockers)) {
          for (const blocker of res.blockers) console.log(`  - ${String(blocker)}`);
        }
      }
      if (res.accepted !== true) process.exitCode = 1;
      return;
    } finally {
      await client.close();
    }
  }
  if (sub === "verify-candidate") {
    const verifyEnv: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env));
    const active = resolveActiveGeneration({ env: verifyEnv });
    const artifact = flagValue(args, "--artifact") ?? active?.artifactPath;
    const stateDir = flagValue(args, "--state-dir") ?? (verifyEnv.KONTROL_STATE_DIR?.trim() || active?.stateDir);
    if (!artifact || !stateDir) throw new Error("verify-candidate requires --artifact and --state-dir or a resolvable active generation");
    const moduleRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
    const repoRoot = existsSync(join(moduleRoot, ".git")) ? moduleRoot : process.cwd();
    const result = await runCandidateVerification({ artifactPath: artifact, stateDir, repoRoot, env: verifyEnv });
    if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`verification: ${result.status.toUpperCase()}`);
      for (const blocker of result.blockers) console.log(`  - ${blocker}`);
    }
    if (result.status !== "passed") process.exitCode = 1;
    return;
  }
  if (sub === "provider-preflight") {
    const preflightEnv: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env));
    const active = resolveActiveGeneration({ env: preflightEnv });
    const artifact = flagValue(args, "--artifact") ?? active?.artifactPath;
    const stateDir = flagValue(args, "--state-dir") ?? (preflightEnv.KONTROL_STATE_DIR?.trim() || active?.stateDir);
    if (!artifact || !stateDir) throw new Error("provider-preflight requires --artifact and --state-dir or a resolvable active generation");
    const moduleRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
    const repoRoot = existsSync(join(moduleRoot, ".git")) ? moduleRoot : process.cwd();
    const candidateScript = join(artifact, "scripts", "hermes-provider-preflight.mjs");
    const script = existsSync(candidateScript) ? candidateScript : join(repoRoot, "scripts", "hermes-provider-preflight.mjs");
    const result = spawnSync(process.execPath, [script, "--artifact", artifact, "--state-dir", stateDir], {
      encoding: "utf8",
      env: preflightEnv,
      timeout: 180_000,
    });
    if (result.error) throw result.error;
    process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.status !== 0) process.exitCode = result.status;
    return;
  }
  if (sub === "release-status") {
    // Read-only projection: copy the CLI env without the guarded inheritance idiom.
    const cliEnv: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env));
    const active = resolveActiveGeneration({ env: cliEnv });
    const artifactPath = flagValue(args, "--artifact") ?? active?.artifactPath;
    if (!artifactPath) throw new Error("release-status requires --artifact or a resolvable active generation");
    const stateDir = cliEnv.KONTROL_STATE_DIR?.trim() || active?.stateDir || "";
    const evidence = await readReleaseEvidence({ artifactPath, stateDir, env: cliEnv });
    const report = projectReleaseState({
      artifactPath,
      stateDir,
      env: cliEnv,
      evidence,
      runtimePrerequisites: evidence.runtimePrerequisites,
    });
    const output = { ...report, evidenceDiagnostics: evidence.diagnostics };
    if (args.includes("--json")) {
      console.log(JSON.stringify(output, null, 2));
      return;
    }
    console.log(`candidate:              ${report.candidateBuildId}`);
    console.log(`release state:          ${report.state}`);
    console.log(`built:                  ${report.gates.built.ok ? "PASS" : "FAIL"}`);
    console.log(`verified:               ${report.gates.verified.ok ? "PASS" : "FAIL"}`);
    console.log(`deployment eligible:    ${report.gates.deploymentEligible.ok ? "PASS" : "BLOCKED"}`);
    console.log(`operational qualified:  ${report.gates.operationalQualified ? "PASS" : "NO"}`);
    if (report.gates.deploymentEligible.blockers.length > 0) {
      console.log("");
      for (const blocker of report.gates.deploymentEligible.blockers) console.log(`  - ${blocker}`);
    }
    return;
  }
  if (sub === "inspect" && value) {
    const inspected = runQualifyInspect(value, process.env);
    if (args.includes("--json")) {
      console.log(JSON.stringify(inspected, null, 2));
    } else {
      console.log(`qualification attempt: ${inspected.queryId}`);
      console.log(`found:                 ${inspected.found}`);
      console.log(`derived phase:         ${inspected.derivedPhase}`);
      if (inspected.workSession) {
        console.log(`workSession:           ${inspected.workSession.id} (status=${inspected.workSession.status}, agent=${inspected.workSession.agentName ?? "none"})`);
      }
      if (inspected.route) {
        console.log(`route:                 ${inspected.route.id} (transport=${inspected.route.deliveryTransport}, mode=${inspected.route.mode}, settlementMode=${inspected.route.settlementMode}, principal=${inspected.route.expectedReturnPathPrincipalId ?? "none"}, connector=${inspected.route.expectedConnectorIdentity ?? "none"})`);
      }
      console.log(`submissions:           ${inspected.submissions.length}`);
      console.log(`browser turns:         ${inspected.browserTurns.map((t) => `${t.id}:${t.state}${t.errorCode ? `(${t.errorCode})` : ""}`).join(", ") || "none"}`);
      console.log(`settlement commits:    ${inspected.settlementCommits.length}`);
      console.log(`pending approvals:     ${inspected.pendingApprovals.length}`);
      console.log(`recommended action:    ${inspected.recommendedAction}`);
    }
    if (!inspected.found) process.exitCode = 1;
    return;
  }
  if (sub === "resolve-draft" && value) {
    const resolved = await runQualifyResolveDraft(value, args.slice(2), process.env);
    console.log(JSON.stringify(resolved, null, 2));
    if (resolved.resumed && (resolved.resumed.derivedPhase === "failed" || resolved.resumed.derivedPhase === "blocked")) {
      process.exitCode = 1;
    }
    return;
  }
  if (sub === "resume" && value) {
    const resumed = await runQualifyResume(value, args.slice(2), process.env);
    console.log(JSON.stringify(resumed, null, 2));
    if (resumed.derivedPhase === "failed" || resumed.derivedPhase === "blocked") {
      process.exitCode = 1;
    }
    return;
  }
  if (sub === "cancel" && value) {
    console.log(JSON.stringify(await runQualifyCancel(value), null, 2));
    return;
  }
  if (sub === "import" && value) {
    console.log(JSON.stringify(importQualificationReceipt(value, { strict: !args.includes("--allow-legacy") }), null, 2));
    return;
  }
  if (sub === "list") {
    console.log(JSON.stringify(listQualificationReceipts(value), null, 2));
    return;
  }
  if (sub === "reviewed-task") {
    console.log(JSON.stringify(await runQualifyReviewedTask(args.slice(1)), null, 2));
    return;
  }
  if (sub === "human-controls") {
    console.log(JSON.stringify(await runQualifyHumanControls(args.slice(1)), null, 2));
    return;
  }
  if (sub === "cancellation") {
    console.log(JSON.stringify(await runQualifyCancellation(args.slice(1)), null, 2));
    return;
  }
  if (sub === "handoff") {
    console.log(JSON.stringify(await runQualifyHandoff(args.slice(1)), null, 2));
    return;
  }
  if (sub === "agent-message") {
    console.log(JSON.stringify(await runQualifyAgentMessage(args.slice(1)), null, 2));
    return;
  }
  if (sub === "native-surface") {
    console.log(JSON.stringify(await runQualifyNativeSurface(args.slice(1)), null, 2));
    return;
  }
  if (sub === "persistent-review-loop") {
    console.log(JSON.stringify(await runQualifyPersistentReviewLoop(args.slice(1)), null, 2));
    return;
  }
  if (sub === "external-reviewer") {
    console.log(JSON.stringify(await runQualifyExternalReviewer(args.slice(1)), null, 2));
    return;
  }
  if (sub === "federation") {
    console.log(JSON.stringify(await runQualifyFederation(args.slice(1)), null, 2));
    return;
  }
  usage();
}
