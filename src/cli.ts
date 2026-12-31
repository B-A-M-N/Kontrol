#!/usr/bin/env node
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { stdin as input, stderr as errorOutput, stdout as output } from "node:process";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claimStateDirectory } from "./state-directory.js";
import * as prompts from "@clack/prompts";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { satisfies } from "semver";
import { loadConfig } from "./config.js";
import { resolveMcpResourceUrl } from "./server/auth.js";
import { databasePath, inspectDatabase, openDatabase } from "./db/client.js";
import { inspectDeploymentReconciliation, inspectUnifiedDeploymentReconciliation } from "./deployment-reconciliation.js";
import { servicePaths } from "./service.js";
import { FilesystemSnapshotStore } from "./filesystem-snapshot-store.js";
import { loadPolicyConfig, policyCanAsk } from "./policy.js";
import { collectDurableSnapshotRoots } from "./runtime/snapshot-roots.js";
import { createReviewRouteStore } from "./review-handoff/route-store.js";
import { runServiceCommand } from "./service.js";
import { isPermanentConfigFailure, SCHEMA_INCOMPATIBLE_EXIT_CODE } from "./lifecycle-coordinator.js";
import { isRuntimeIdentityLive, readBuildIdentity, readRuntimeIdentity } from "./runtime-identity.js";
import {
  ensureKontrolDefaultSkills,
  generateOwnerToken,
  loadKontrolFiles,
  repairKontrolPermissions,
  updateKontrolFilesAtomically,
  writeKontrolAuth,
  writeKontrolConfig,
  type KontrolAuthConfig,
  type KontrolServiceComponent,
  type KontrolUserConfig,
} from "./user-config.js";
import { expandHomePath } from "./roots.js";
import {
  buildIngressPlan,
  buildIngressReport,
  defaultLocalProbe,
  expectedLocalTargetPort,
  validationContextFromConfig,
  type IngressPlanEntry,
} from "./ingress/profile-status.js";
import { readTailscaleFacts, sanitizeProxyTarget } from "./ingress/tailscale-status.js";
import { validateIngressProfiles } from "./ingress/validate.js";
import { applyIngressProfile, disableIngressProfile, listIngressOperationReceipts, reconcileIngressProfile } from "./ingress/controller.js";
import { latestIngressHealthByProfile } from "./ingress/health-store.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { completePtyReviewMutationId, getOrCreatePtyReviewMutationId, readPtyMessagePost, readPtyMessageReply, readPtyReviewFeedback, readPtyReviewMutationId, readPtyReviewMutationIntent, readPtyReviewSubmission } from "./pty-review-cli.js";

import { runReviewerCli } from "./cli/reviewer-cli.js";

type Command = "serve" | "up" | "init" | "doctor" | "config" | "service" | "snapshots" | "review-loop" | "review" | "reviewer" | "approvals" | "message" | "worker" | "agent" | "ingress" | "webui" | "qualify" | "tunnel" | "auth" | "help" | "version";
const require = createRequire(import.meta.url);
const SUPPORTED_NODE_RANGE = ">=22.22.2 <23 || >=24.15 <25 || >=26 <27";

async function main(argv: string[]): Promise<void> {
  assertSupportedNode();

  const [rawCommand, ...args] = argv;
  const command = normalizeCommand(rawCommand);

  switch (command) {
    case "serve":
      await ensureConfigured();
      await serve();
      return;
    case "up":
      runUp(args);
      return;
    case "init":
      await runInit({ force: args.includes("--force") });
      return;
    case "doctor":
      await runDoctor({ strict: args.includes("--strict") });
      return;
    case "config":
      runConfigCommand(args);
      return;
    case "reviewer":
      process.exitCode = await runReviewerCli(args);
      return;
    case "approvals":
      process.exitCode = await runReviewerCli(["approvals", ...args]);
      return;
    case "service":
      if (args[0] === "status" && args.includes("--unified")) {
        // Unified deployment reconciliation (detection, never recovery):
        // committed manifest vs systemd vs live runtime vs artifact vs DB
        // ledger. Missing evidence is UNKNOWN, never inferred. Only meaningful
        // on systemd hosts (service.json present); tmux-only stacks keep the
        // legacy doctor reconciliation instead.
        const paths = servicePaths(process.env);
        if (!existsSync(paths.statePath)) {
          if (args.includes("--json")) console.log(JSON.stringify({ status: "UNKNOWN", detail: `no committed service manifest at ${paths.statePath}` }));
          else console.log(`deployment reconciliation: UNKNOWN (no committed service manifest at ${paths.statePath})`);
          process.exitCode = 1;
          return;
        }
        const result = inspectUnifiedDeploymentReconciliation({
          stateDir: paths.stateDir,
          statePath: paths.statePath,
          unitPath: paths.unitPath,
          serviceName: paths.serviceName,
        });
        if (args.includes("--json")) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          for (const [name, item] of Object.entries(result.evidence)) {
            console.log(`deployment ${name}: ${item.status} (${item.detail})`);
          }
          console.log(`deployment reconciliation: ${result.status}`);
        }
        if (result.status === "FAILED" || result.status === "DRIFT") process.exitCode = 1;
        return;
      }
      await runServiceCommand(args);
      return;
    case "snapshots":
      await runSnapshotsCommand(args);
      return;
    case "review-loop":
      await runReviewLoopCommand(args);
      return;
    case "review":
      await runPtyReviewCommand(args);
      return;
    case "message":
      await runPtyMessageCommand(args);
      return;
    case "worker": {
      const { callWorkerControl, parseWorkerControlArgs } = await import("./worker-control-cli.js");
      const parsed = parseWorkerControlArgs(args);
      if (!parsed.ok) throw new Error(parsed.error);
      const credentialPath = process.env.KONTROL_WORKER_CONTROL_FILE;
      if (!credentialPath) throw new Error("KONTROL_WORKER_CONTROL_FILE is required for worker-control operations");
      const result = await callWorkerControl({ request: parsed.request, credentialPath, url: process.env.KONTROL_MCP_URL });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case "agent":
      await runAgentCommand(args);
      return;
    case "ingress":
      await runIngressCommand(args);
      return;
    case "webui": {
      const { runWebUiCommand } = await import("./cli/webui-setup.js");
      await runWebUiCommand(args);
      return;
    }
    case "qualify": {
      const { runQualificationCommand } = await import("./cli/qualification.js");
      await runQualificationCommand(args);
      return;
    }
    case "tunnel": {
      const { runTunnelCommand } = await import("./cli/tunnel.js");
      await runTunnelCommand(args);
      return;
    }
    case "auth":
      await runAuthCommand(args);
      return;
    case "help":
      printHelp();
      return;
    case "version":
      printVersion();
      return;
  }
}

function normalizeCommand(command: string | undefined): Command {
  if (!command || command === "serve" || command === "start") return "serve";
  if (command === "up" || command === "init" || command === "doctor" || command === "config" || command === "service" || command === "snapshots") return command;
  if (command === "review-loop") return "review-loop";
  if (command === "review") return "review";
  if (command === "reviewer") return "reviewer";
  if (command === "approvals") return "approvals";
  if (command === "message") return "message";
  if (command === "worker") return "worker";
  if (command === "agent") return "agent";
  if (command === "ingress") return "ingress";
  if (command === "webui") return "webui";
  if (command === "qualify") return "qualify";
  if (command === "tunnel") return "tunnel";
  if (command === "auth") return "auth";
  if (command === "help" || command === "--help" || command === "-h") return "help";
  if (command === "version" || command === "--version" || command === "-v") return "version";
  throw new Error(`Unknown command: ${command}`);
}

async function runAuthCommand(args: string[]): Promise<void> {
  const sub = args[0];
  if (sub === "repair-permissions") {
    const result = repairKontrolPermissions();
    if (args.includes("--json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Repaired Kontrol permissions: configDir=${result.configDirRepaired ? "mode 0700" : "unchanged"}, authFile=${result.authFileRepaired ? "mode 0600" : "missing/unchanged"}`);
    }
    return;
  }
  console.error(`Unknown auth subcommand "${sub}". Usage: kontrol auth repair-permissions [--json]`);
  process.exitCode = 2;
}

type PtyWorkerCredential = { mcpUrl: string; token: string; workSessionId: string };

/** Read the private, generation-bound credential created for an explicitly
 * launched agent PTY. Shared by the review and message worker commands. */
function readPtyWorkerCredential(): { credential: PtyWorkerCredential; credentialDir: string } {
  const credentialPath = process.env.KONTROL_AGENT_PTY_CREDENTIAL_FILE;
  if (!credentialPath) throw new Error("This command is available only inside a Kontrol-managed agent PTY.");
  const canonicalPath = realpathSync(credentialPath);
  const fileStat = lstatSync(credentialPath);
  const directoryStat = lstatSync(dirname(canonicalPath));
  if (!fileStat.isFile() || fileStat.isSymbolicLink() || (process.platform !== "win32" && (fileStat.mode & 0o077) !== 0)
    || !directoryStat.isDirectory() || directoryStat.isSymbolicLink()
    || !basename(dirname(canonicalPath)).startsWith("agent-pty-review-")
    || basename(canonicalPath) !== "credential.json") {
    throw new Error("PTY review credential file is not a private Kontrol credential.");
  }
  const credential = JSON.parse(readFileSync(canonicalPath, "utf8")) as {
    mcpUrl?: unknown;
    token?: unknown;
    workSessionId?: unknown;
  };
  if (typeof credential.mcpUrl !== "string" || typeof credential.token !== "string"
    || typeof credential.workSessionId !== "string") {
    throw new Error("PTY review credential file is malformed.");
  }
  return {
    credential: { mcpUrl: credential.mcpUrl, token: credential.token, workSessionId: credential.workSessionId },
    credentialDir: dirname(canonicalPath),
  };
}

/** Renew the PTY credential and connect an MCP client over loopback HTTP. */
async function connectPtyWorkerMcp(credential: PtyWorkerCredential, clientName: string): Promise<Client> {
  const endpoint = new URL(credential.mcpUrl);
  if (endpoint.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
    || endpoint.pathname !== "/mcp" || endpoint.search || endpoint.hash) {
    throw new Error("PTY review endpoint must be loopback HTTP.");
  }
  const renewal = await fetch(new URL("/pty-review/renew", endpoint), {
    method: "POST",
    headers: { "x-kontrol-worker-token": credential.token },
    signal: AbortSignal.timeout(5_000),
  });
  const renewed = await renewal.json().catch(() => undefined) as { token?: unknown } | undefined;
  if (!renewal.ok || typeof renewed?.token !== "string") {
    throw new Error(`PTY review credential renewal failed (${renewal.status}).`);
  }
  const nextClient = new Client({ name: clientName, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { "x-kontrol-worker-token": renewed.token as string } },
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 100,
      maxReconnectionDelay: 1_000,
      reconnectionDelayGrowFactor: 1.5,
    },
  });
  try {
    await nextClient.connect(transport);
    return nextClient;
  } catch (error) {
    await nextClient.close().catch(() => undefined);
    throw error;
  }
}

/** Submit and await review through the existing worker MCP tools. The only
 * credential available to this command is a private, generation-bound file
 * created for an explicitly launched agent PTY. */
async function runPtyReviewCommand(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "help") {
    output.write("Usage: kontrol review submit [--message <text>] [--client-mutation-id <stable-id>] [--no-wait]\n");
    return;
  }
  if (sub !== "submit") throw new Error(`Unknown review subcommand: ${sub} (expected submit)`);
  const mutationId = readPtyReviewMutationId(args);
  if (!mutationId.ok) {
    errorOutput.write(`${mutationId.error}\n`);
    process.exitCode = 1;
    return;
  }
  const { credential, credentialDir } = readPtyWorkerCredential();
  const canonicalPath = join(credentialDir, "credential.json");
  const mutationIntentPath = join(dirname(canonicalPath), "submission-intent");
  const pendingMutationId = readPtyReviewMutationIntent(mutationIntentPath);
  if (mutationId.clientMutationId && pendingMutationId && mutationId.clientMutationId !== pendingMutationId) {
    throw new Error("A prior PTY review submission has an unresolved response; retry it with its pending mutation ID before starting another submission.");
  }
  const clientMutationId = mutationId.clientMutationId
    ?? pendingMutationId
    ?? getOrCreatePtyReviewMutationId(mutationIntentPath);
  const ownsAutomaticIntent = !mutationId.clientMutationId || pendingMutationId === clientMutationId;
  let client: Client | undefined;
  const reconnect = async () => {
    await client?.close().catch(() => undefined);
    client = await connectPtyWorkerMcp(credential, "kontrol-pty-review");
  };
  try {
    await reconnect();
    const submitted = await client!.callTool({
      name: "submit_for_review",
      arguments: {
        sessionId: credential.workSessionId,
        ...(flagValue(args, "--message") ? { message: flagValue(args, "--message") } : {}),
        clientMutationId,
      },
    });
    const submission = readPtyReviewSubmission(submitted);
    if (!submission.ok) {
      errorOutput.write(`${submission.error}\n`);
      process.exitCode = 1;
      return;
    }
    if (ownsAutomaticIntent) completePtyReviewMutationId(mutationIntentPath, clientMutationId);
    output.write(`${JSON.stringify({ ...submission.receipt, clientMutationId })}\n`);
    if (args.includes("--no-wait")) return;
    for (;;) {
      const feedback = await client!.callTool({
        name: "await_review_feedback",
        arguments: { sessionId: credential.workSessionId, timeoutMs: 900_000 },
      });
      const received = readPtyReviewFeedback(feedback);
      if (!received.ok) {
        errorOutput.write(`${received.error}\n`);
        process.exitCode = 1;
        return;
      }
      output.write(`${JSON.stringify(received.receipt)}\n`);
      if (received.status !== "timeout") return;
      await reconnect();
    }
  } finally {
    await client?.close().catch(() => undefined);
  }
}

/** Send an agent message and await the reviewer reply through the existing
 * worker MCP tools. Same credential, intent, and renewal discipline as the
 * review command; messages are never approvals. */
async function runPtyMessageCommand(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "help") {
    output.write("Usage: kontrol message send [--kind <kind>] [--title <text>] [--body <text>] [--expects-reply] [--client-mutation-id <stable-id>]\n");
    output.write("       kontrol message await --message-id <id> [--timeout-ms <ms>] [--client-mutation-id <stable-id>]\n");
    return;
  }
  const { credential, credentialDir } = readPtyWorkerCredential();
  if (sub === "send") {
    const kind = flagValue(args, "--kind") ?? "note";
    const mutationId = readPtyReviewMutationId(args);
    if (!mutationId.ok) {
      errorOutput.write(`${mutationId.error}\n`);
      process.exitCode = 1;
      return;
    }
    const mutationIntentPath = join(credentialDir, "message-intent");
    const pendingMutationId = readPtyReviewMutationIntent(mutationIntentPath);
    if (mutationId.clientMutationId && pendingMutationId && mutationId.clientMutationId !== pendingMutationId) {
      throw new Error("A prior PTY message send has an unresolved response; retry it with its pending mutation ID before starting another send.");
    }
    const clientMutationId = mutationId.clientMutationId
      ?? pendingMutationId
      ?? getOrCreatePtyReviewMutationId(mutationIntentPath);
    const ownsAutomaticIntent = !mutationId.clientMutationId || pendingMutationId === clientMutationId;
    let client: Client | undefined;
    try {
      client = await connectPtyWorkerMcp(credential, "kontrol-pty-message");
      const posted = await client.callTool({
        name: "post_agent_message",
        arguments: {
          sessionId: credential.workSessionId,
          kind,
          ...(flagValue(args, "--title") ? { title: flagValue(args, "--title") } : {}),
          ...(flagValue(args, "--body") ? { body: flagValue(args, "--body") } : {}),
          ...(args.includes("--expects-reply") ? { expectsReply: true } : {}),
          clientMutationId,
        },
      });
      const message = readPtyMessagePost(posted);
      if (!message.ok) {
        errorOutput.write(`${message.error}\n`);
        process.exitCode = 1;
        return;
      }
      if (ownsAutomaticIntent) completePtyReviewMutationId(mutationIntentPath, clientMutationId);
      output.write(`${JSON.stringify({ ...message.receipt, clientMutationId })}\n`);
    } finally {
      await client?.close().catch(() => undefined);
    }
    return;
  }
  if (sub === "await") {
    const messageId = flagValue(args, "--message-id");
    if (!messageId) throw new Error("kontrol message await requires --message-id <id>");
    const timeoutMs = Math.min(Math.max(Number(flagValue(args, "--timeout-ms") ?? 300_000), 1_000), 900_000);
    let client: Client | undefined;
    const reconnect = async () => {
      await client?.close().catch(() => undefined);
      client = await connectPtyWorkerMcp(credential, "kontrol-pty-message");
    };
    try {
      await reconnect();
      for (;;) {
        const reply = await client!.callTool({
          name: "await_agent_reply",
          arguments: { sessionId: credential.workSessionId, messageId, timeoutMs },
        });
        const received = readPtyMessageReply(reply);
        if (!received.ok) {
          errorOutput.write(`${received.error}\n`);
          process.exitCode = 1;
          return;
        }
        output.write(`${JSON.stringify(received.receipt)}\n`);
        if (received.status !== "timeout") return;
        await reconnect();
      }
    } finally {
      await client?.close().catch(() => undefined);
    }
    return;
  }
  throw new Error(`Unknown message subcommand: ${sub} (expected send|await)`);
}

function runSnapshotsCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "stats";
  if (sub === "stats") return snapshotsStats();
  if (sub === "gc") return snapshotsGc({ dryRun: args.includes("--dry-run") });
  throw new Error(`Unknown snapshots subcommand: ${sub} (expected "stats" or "gc")`);
}

/**
 * L04 CLI: durable review-loop controls. These operate directly on the
 * authoritative route store (not through an MCP session), so an operator can
 * pause, resume, disable, or inspect the loop even while the WebUI/host is
 * disconnected. Status changes are CAS-guarded on the route revision.
 */
async function runReviewLoopCommand(args: string[]): Promise<void> {
  const sub = args[0];
  const workSessionId = flagValue(args, "--session") ?? flagValue(args, "--work-session");
  if (!sub || sub === "help") {
    output.write("Usage: kontrol review-loop <status|on|off|pause|resume> --session <workSessionId> [--max-rounds N] [--mode pinned_conversation|isolated_review|persistent_session_thread|persistent_project_thread] [--transport native_cdp|manual] [--provider chatgpt|gemini]\n");
    return;
  }
  if (!workSessionId) throw new Error("review-loop requires --session <workSessionId>");
  if (sub === "on" && flagValue(args, "--transport") === "mcp_app") {
    throw new Error(
      "mcp_app_host_required: `kontrol review-loop on --transport mcp_app` cannot create an interactive host conversation from the CLI. Configure mcp_app review routing from the active MCP host (or use `--transport manual` / `--transport native_cdp`).",
    );
  }
  const config = loadConfig();
  if (!existsSync(databasePath(config.stateDir))) throw new Error("Kontrol state database not found; run `kontrol init` first.");
  // Status is read-only; mutations use the deployment-context open. A CLI
  // invocation without deployment authority cannot upgrade the database.
  // Mutations must also bind the verified state owner BEFORE the writable
  // open, and pass the server-issued installation ID to the route store —
  // otherwise CLI-created routes silently carry a legacy NULL installation
  // ID and escape the cross-installation claim comparison.
  const installationId = sub === "status"
    ? undefined
    : claimStateDirectory(config.stateDir, config.stateAccess).stateId;
  const db = sub === "status"
    ? inspectDatabase(config.stateDir)
    : openDatabase(config.stateDir);
  const routes = createReviewRouteStore(db, installationId ? { installationId } : undefined);
  const { createReviewThreadStore } = await import("./review-thread/thread-store.js");
  const { materializeReviewRoute } = await import("./review-routing/materializer.js");
  const { DEFAULT_REVIEW_LOOP_MAX_ROUNDS } = await import("./review-routing/defaults.js");
  const reviewThreads = createReviewThreadStore(db, installationId ? { installationId } : undefined);
  try {
    if (sub === "status") {
      const route = routes.getRouteBySession(workSessionId);
      if (!route) {
        output.write(`No review route configured for ${workSessionId}.\n`);
        return;
      }
      output.write(`${JSON.stringify({
        routeId: route.id,
        status: route.status,
        mode: route.mode,
        deliveryTransport: route.deliveryTransport,
        ...(route.webuiProvider ? { webuiProvider: route.webuiProvider } : {}),
        ...(route.browserProfileId ? { browserProfileId: route.browserProfileId } : {}),
        ...(route.webuiProjectBindingId ? { webuiProjectBindingId: route.webuiProjectBindingId } : {}),
        ...(route.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: route.webuiProjectBindingRevision } : {}),
        completedReviewRounds: route.completedReviewRounds,
        maxReviewRounds: route.maxReviewRounds,
        routeEpoch: route.routeEpoch,
        revision: route.revision,
      }, null, 2)}\n`);
      return;
    }
    if (sub === "on" || sub === "off") {
      const rawRounds = flagValue(args, "--max-rounds");
      const rounds = rawRounds !== undefined ? Number(rawRounds) : DEFAULT_REVIEW_LOOP_MAX_ROUNDS;
      const rawMode = flagValue(args, "--mode") as "pinned_conversation" | "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | undefined;
      const rawTransport = flagValue(args, "--transport") as "mcp_app" | "native_cdp" | "manual" | undefined;
      const rawProvider = flagValue(args, "--provider");
      if (sub === "on" && rawTransport === "mcp_app") {
        throw new Error(
          "mcp_app_host_required: `kontrol review-loop on --transport mcp_app` cannot create an interactive host conversation from the CLI. Configure mcp_app review routing from the active MCP host (or use `--transport manual` / `--transport native_cdp`).",
        );
      }
      const wsRow = db.sqlite.prepare("select workspace_session_id from work_sessions where id = ?").get(workSessionId) as { workspace_session_id?: string } | undefined;
      let effectiveCliTransport = rawTransport;
      if (sub === "on" && !effectiveCliTransport) {
        // Without a live MCP host conversation, CLI may configure valid native_cdp
        // (when the workspace has a verified WebUI Project binding) or manual delivery;
        // never fabricate an interactive mcp_app route bound to cli:<workSessionId>.
        const { resolveReviewContextForWorkspace } = await import("./webui/review-context-resolver.js");
        const resolved = wsRow?.workspace_session_id
          ? resolveReviewContextForWorkspace({
            database: db,
            workspaceSessionId: wsRow.workspace_session_id,
            requestedProvider: rawProvider,
            requestedTransport: "native_cdp",
            requireVerifiedIsolation: true,
            requirePrivateSharing: true,
          })
          : undefined;
        if (resolved && !resolved.ok && resolved.code !== "workspace_session_not_found" && resolved.code !== "workspace_project_missing") {
          throw new Error(`${resolved.code}: ${resolved.message}`);
        }
        effectiveCliTransport = resolved?.ok && resolved.context.hasExistingVerifiedBinding ? "native_cdp" : "manual";
      }
      const { route } = await materializeReviewRoute(
        {
          database: db,
          reviewRoutes: routes,
          reviewThreads,
        },
        {
          workSessionId,
          workspaceSessionId: wsRow?.workspace_session_id,
          enabled: sub === "on",
          ownerPrincipalId: "local-cli-operator",
          ownerContextId: `local-cli:${workSessionId}`,
          mode: rawMode,
          deliveryTransport: effectiveCliTransport,
          webuiProvider: rawProvider,
          maxReviewRounds: Number.isFinite(rounds) ? rounds : DEFAULT_REVIEW_LOOP_MAX_ROUNDS,
          requireProfileOwnership: false,
          requireInteractiveReviewerContext: true,
          allowAutoSelectTransport: false,
          attachThread: sub === "on",
        },
      );
      output.write(`Review loop ${route.status}; round ${route.completedReviewRounds}/${route.maxReviewRounds} (${route.mode}).\n`);
      return;
    }
    if (sub === "pause" || sub === "resume") {
      const route = routes.setStatus({ workSessionId, status: sub === "pause" ? "paused" : "active" });
      output.write(`Review loop ${route.status}.\n`);
      return;
    }
    throw new Error(`Unknown review-loop subcommand: ${sub} (expected status|on|off|pause|resume)`);
  } finally {
    routes.close();
    db.close();
  }
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

/**
 * Generic ACP agent registration (durable config, not code).
 *
 * Kontrol already dispatches to any loopback HTTP ACP peer that passes the
 * readiness probe; this command removes the last hand-edit step by persisting
 * a registration into the durable user config (KONTROL_ACP_AGENTS fallback).
 * It is transport-agnostic: a stdio agent is wrapped by the generic
 * scripts/acp-stdio-duplex-adapter.mjs, whose HTTP /runs URL is what gets
 * registered. A live probe refuses to persist an unreachable endpoint.
 */
async function runAgentCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "list";
  const files = loadKontrolFiles();
  const known = files.config.acpKnownAgents ?? [];
  if (sub === "list") {
    if (known.length === 0) {
      output.write("No ACP agents registered. Add one: kontrol agent add <name> <url>\n");
      return;
    }
    for (const entry of known) output.write(`${entry.name}\t${entry.url}${entry.description ? `\t${entry.description}` : ""}\n`);
    return;
  }
  if (sub === "add") {
    const name = args[1];
    const url = args[2];
    if (!name || !url) throw new Error("Usage: kontrol agent add <name> <url> [description]");
    if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?/i.test(url)) {
      throw new Error("ACP agent URLs must be loopback (127.0.0.1, localhost, ::1); remote peers are not supported.");
    }
    // Registration is a durable config write; the server probes the endpoint at
    // dispatch time (and the managed launcher probes health before use). Pass
    // --require-healthy to additionally fail closed on an unreachable endpoint
    // right now (e.g. in a deploy script that starts the adapter first).
    if (args.includes("--require-healthy")) {
      let healthy = false;
      try {
        const res = await fetch(url.replace(/\/+$/, "") + "/health", { signal: AbortSignal.timeout(3000) });
        healthy = res.ok || res.status === 404 || res.status === 405;
      } catch {
        healthy = false;
      }
      if (!healthy) throw new Error(`Agent at ${url} is not reachable; start the adapter before registering it.`);
    }
    const description = args.slice(3).filter((a) => !a.startsWith("--"))[0];
    const next = known.filter((entry) => entry.name !== name);
    next.push({ name, url, description });
    writeKontrolConfig({ ...files.config, acpKnownAgents: next });
    output.write(`Registered ACP agent ${name} -> ${url}. Restart the server to pick it up.\n`);
    return;
  }
  if (sub === "remove") {
    const name = args[1];
    if (!name) throw new Error("Usage: kontrol agent remove <name>");
    const next = known.filter((entry) => entry.name !== name);
    if (next.length === known.length) throw new Error(`No ACP agent named ${name}.`);
    writeKontrolConfig({ ...files.config, acpKnownAgents: next });
    output.write(`Removed ACP agent ${name}.\n`);
    return;
  }
  throw new Error(`Unknown agent subcommand: ${sub} (expected list|add|remove)`);
}

const INGRESS_USAGE = [
  "Usage: kontrol ingress <inspect|plan|apply|disable|reconcile|doctor> [profile-id] [--confirm] [--json]",
  "",
  "  inspect  Read-only observation: Tailscale facts, a bounded loopback probe of expected",
  "           local target ports, and an expected-vs-observed report per profile.",
  "  plan     Dry-run planner: prints the tailscale serve/funnel commands this deployment",
  "           would need. Nothing is executed.",
  "  apply    Apply one enabled profile after recording a durable operation intent (--confirm required).",
  "  disable  Remove only a route with a matching Kontrol ownership receipt (--confirm required).",
  "  reconcile Observe and resolve an interrupted apply/disable operation; never retries commands.",
  "  doctor   Show route mapping state and recent durable operation receipts.",
  "",
  "Apply and disable never reset Serve/Funnel globally and refuse routes owned outside Kontrol.",
  "",
].join("\n");

/**
 * Tailscale ingress observation, dry-run planning, and profile-scoped route
 * lifecycle. Mutation requires an explicit --confirm and durable receipts.
 */
async function runIngressCommand(args: string[]): Promise<void> {
  const sub = args[0];
  const json = args.slice(1).includes("--json");
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    output.write(INGRESS_USAGE);
    return;
  }
  if (["apply", "disable", "reconcile"].includes(sub)) {
    const profileId = args[1];
    if (!profileId || profileId.startsWith("--")) throw new Error(`Usage: kontrol ingress ${sub} <profile-id>${sub === "reconcile" ? "" : " --confirm"}`);
    const confirm = args.includes("--confirm");
    if (sub !== "reconcile" && !confirm) throw new Error(`kontrol ingress ${sub} requires --confirm to authorize a Tailscale route change`);
    if (args.slice(2).some((arg) => arg !== "--confirm" && arg !== "--json")) throw new Error(`Unexpected argument for ingress ${sub}`);
    const config = loadConfig();
    const operation = sub === "apply"
      ? await applyIngressProfile(config, config.stateDir, profileId)
      : sub === "disable"
        ? await disableIngressProfile(config, config.stateDir, profileId)
        : await reconcileIngressProfile(config, config.stateDir, profileId);
    if (json) console.log(JSON.stringify({ operation: operation ?? null }, null, 2));
    else {
      // The failure class is the operator-facing reason: a route change that
      // failed because the tailnet has Serve disabled must not read like an
      // opaque non-zero exit.
      console.log(operation
        ? `ingress ${operation.action} ${operation.profileId}: ${operation.state}${operation.failureClass ? ` (${operation.failureClass})` : ""} (${operation.operationId})`
        : `ingress ${profileId}: no operation receipt`);
    }
    if (operation && ["failed", "reconciliation_required"].includes(operation.state)) process.exitCode = 1;
    return;
  }
  if (sub !== "inspect" && sub !== "plan" && sub !== "doctor") {
    throw new Error(`Unknown ingress subcommand: ${sub} (expected inspect|plan|apply|disable|reconcile|doctor)`);
  }
  const config = loadConfig();
  const profiles = config.ingress?.profiles ?? [];
  if (sub === "doctor") {
    if (config.ingress) validateIngressProfiles(config.ingress.profiles, validationContextFromConfig(config));
    const facts = await readTailscaleFacts();
    const probes = await probeExpectedLocalPorts(config);
    const report = buildIngressReport(config, facts, probes);
    const receipts = listIngressOperationReceipts(config.stateDir);
    const health = latestIngressHealthByProfile(config.stateDir);
    const result = { report, health, receipts: receipts.slice(-32) };
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log("kontrol ingress doctor — observations are profile-scoped; mapping does not imply external readiness");
      for (const warning of facts.warnings) console.log(`warning: ${warning}`);
      for (const status of report.profiles) {
        const latest = [...receipts].reverse().find((receipt) => receipt.profileId === status.id);
        const healthStatus = health.find((item) => item.profileId === status.id);
        console.log(`  [${status.id}] ${status.privacy} ${status.classification}${healthStatus ? `; last qualification=${healthStatus.state}/${healthStatus.evidenceTier} at ${healthStatus.observedAt}` : ""}${latest ? `; last operation=${latest.action}/${latest.state}` : ""}`);
      }
      if (receipts.length === 0) console.log("  no durable ingress operation receipts");
      if (health.length === 0) console.log("  no durable ingress health observations");
    }
    if (facts.warnings.length > 0 || report.profiles.some((profile) => profile.enabled && ["UNKNOWN", "MISMATCH", "LOCAL_DOWN", "NETWORK_DOWN"].includes(profile.classification))) process.exitCode = 1;
    return;
  }
  if (sub === "plan") {
    let entries: IngressPlanEntry[];
    try {
      // The planner validates first and rethrows with the stable
      // ingress_profiles_invalid prefix; surface it verbatim on stderr.
      entries = buildIngressPlan(config);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
      return;
    }
    if (json) {
      console.log(JSON.stringify({ entries }, null, 2));
    } else {
      console.log("kontrol ingress plan — plan only, nothing was executed");
      if (config.ingress === undefined) console.log("note: KONTROL_INGRESS_PROFILES is not configured");
      for (const entry of entries) {
        console.log(`  [${entry.id}] ${entry.kind} (${entry.privacy})`);
        if (entry.command !== undefined) console.log(`    command: ${entry.command}`);
        if (entry.refused !== undefined) console.log(`    refused: ${entry.refused}`);
        if (entry.note !== undefined) console.log(`    note: ${entry.note}`);
      }
    }
    const enabledTailscaleIds = new Set(
      profiles.filter((p) => p.enabled && (p.kind === "tailscale_serve" || p.kind === "tailscale_funnel")).map((p) => p.id),
    );
    const anyRefused = entries.some((entry) => entry.refused !== undefined);
    const missingCommand = entries.some((entry) => enabledTailscaleIds.has(entry.id) && entry.command === undefined);
    if (anyRefused || missingCommand) process.exitCode = 1;
    return;
  }

  // inspect: validate with EXACTLY the startup context (src/config.ts) before
  // observing anything, so an invalid profile list fails closed the same way.
  if (config.ingress) {
    try {
      validateIngressProfiles(config.ingress.profiles, validationContextFromConfig(config));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
      return;
    }
  }
  const facts = await readTailscaleFacts();
  const probeResults = await probeExpectedLocalPorts(config);
  const report = buildIngressReport(config, facts, probeResults);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("kontrol ingress inspect — read-only, no Tailscale mutations");
    if (config.ingress === undefined) console.log("note: KONTROL_INGRESS_PROFILES is not configured");
    console.log(`tailscale: version=${report.cliVersion ?? "unavailable"} backendState=${report.backendState ?? "unavailable"} dns=${report.dnsName ?? "unavailable"}`);
    for (const warning of facts.warnings) console.log(`warning: ${warning}`);
    for (const status of report.profiles) {
      console.log(`  [${status.id}] ${status.kind} audience=${status.audience} privacy=${status.privacy} enabled=${status.enabled}`);
      console.log(`    ${status.externalOrigin} -> ${status.expectedLocalTarget ?? "(no local target)"}`);
      const observedText = status.observed ? sanitizeProxyTarget(status.observed.proxyTarget) : "(none)";
      const funnelMark = status.observed?.allowFunnel === true ? " [FUNNEL-EXPOSED: public internet]" : status.observed?.allowFunnel === false ? " [funnel: off]" : "";
      console.log(`    observed: ${observedText}${funnelMark}`);
      console.log(`    classification: ${status.classification}`);
      for (const note of status.notes) console.log(`    note: ${note}`);
    }
  }
  const enabledTailscale = new Set(
    profiles.filter((p) => p.enabled && (p.kind === "tailscale_serve" || p.kind === "tailscale_funnel")).map((p) => p.id),
  );
  const allMatched = report.profiles
    .filter((status) => enabledTailscale.has(status.id))
    .every((status) => status.classification === "MAPPING_MATCHED");
  // Any facts-layer warning means part of the observation could not run; the
  // report still prints (with notes) but automation must see a nonzero exit.
  if (!allMatched || facts.warnings.length > 0) process.exitCode = 1;
}

/** Sequentially probe the expected local ports of enabled tailscale profiles
 * (deduped). secure_tunnel_listener targets are never probed. */
async function probeExpectedLocalPorts(config: Parameters<typeof expectedLocalTargetPort>[1]): Promise<Map<number, boolean>> {
  const ports = new Set<number>();
  for (const profile of config.ingress?.profiles ?? []) {
    if (!profile.enabled) continue;
    if (profile.kind !== "tailscale_serve" && profile.kind !== "tailscale_funnel") continue;
    const port = expectedLocalTargetPort(profile, config);
    if (port !== null) ports.add(port);
  }
  const results = new Map<number, boolean>();
  for (const port of ports) {
    results.set(port, await defaultLocalProbe(port));
  }
  return results;
}

function fsSnapshotStoreFromConfig(): FilesystemSnapshotStore {
  const config = loadConfig();
  // P0 GC safety: the store's durable-root provider is the SAME production
  // collector maintenance and the server use. `kontrol snapshots gc` can
  // never run against an implicit empty root set, and stats/doctor report
  // reachability from the same roots. A fresh install without a database
  // legitimately has zero DB roots.
  const db = existsSync(databasePath(config.stateDir)) ? openDatabase(config.stateDir) : undefined;
  return new FilesystemSnapshotStore({
    storeRoot: join(config.stateDir, "workspace-snapshots"),
    limits: config.fsSnapshot,
    durableRoots: () => collectDurableSnapshotRoots(db),
  });
}

function formatBytes(value: number): string {
  if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

async function snapshotsStats(): Promise<void> {
  const store = fsSnapshotStoreFromConfig();
  const { stats, reachable } = await store.storeStatsWithReachability();
  const orphanBlobs = Math.max(0, stats.blobs - reachable.blobs);
  const orphanBytes = Math.max(0, stats.blobBytes - reachable.bytes);
  const incomplete = stats.incompleteTransactions;
  const storeRoot = store.storePath;
  console.log(`Store: ${storeRoot}`);
  console.log("");
  console.log(`Manifests:            ${stats.manifests}`);
  console.log(`Blobs:            ${stats.blobs}`);
  console.log(`Store bytes:      ${formatBytes(stats.blobBytes)}`);
  console.log("");
  console.log(`Reachable blobs:  ${reachable.blobs}`);
  console.log(`Reachable bytes:  ${formatBytes(reachable.bytes)}`);
  console.log("");
  console.log(`Orphan blobs:     ${orphanBlobs}`);
  console.log(`Reclaimable:      ${formatBytes(orphanBytes)}`);
  console.log("");
  console.log(`Incomplete transactions: ${incomplete}`);
  console.log(`Last GC: ${stats.lastGcCompletedAt ? new Date(stats.lastGcCompletedAt).toISOString() : "never"}`);
  if (stats.corruptionCount > 0) console.log(`Corrupt objects:    ${stats.corruptionCount}`);
}

async function snapshotsGc(options: { dryRun: boolean }): Promise<void> {
  const store = fsSnapshotStoreFromConfig();
  console.log(`Collecting snapshot garbage (${options.dryRun ? "dry run — no deletions" : "live"}) from ${store.storePath}...`);
  // Run the production collector to completion, bounded in slices, exactly as
  // automatic maintenance does — never a bespoke CLI-only algorithm.
  let hasMore = true;
  let totalReclaimed = 0;
  let totalBytes = 0;
  while (hasMore) {
    const { result, hasMore: more } = await store.gcSlice({
      budgetMs: 2000,
      pageSize: 500,
      dryRun: options.dryRun,
    });
    totalReclaimed += result.blobsReclaimed;
    totalBytes += result.bytesReclaimed;
    hasMore = more;
  }
  if (options.dryRun) {
    console.log(`Dry run would reclaim ${totalReclaimed} blobs (${formatBytes(totalBytes)}).`);
  } else {
    console.log(`GC reclaimed ${totalReclaimed} blobs (${formatBytes(totalBytes)}).`);
  }
}

function runUp(args: string[]): void {
  if (args.length > 0) {
    throw new Error("`kontrol up` does not accept arguments.");
  }

  const launcher = resolve(process.cwd(), "start-all.sh");
  if (!existsSync(launcher)) {
    throw new Error(
      "`kontrol up` must be run from a Kontrol checkout containing start-all.sh. "
      + "For a regular installation, configure and run `kontrol serve`.",
    );
  }

  const result = spawnSync("bash", [launcher], { cwd: process.cwd(), stdio: "inherit" });
  if (result.error) throw result.error;
  if (typeof result.status === "number" && result.status !== 0) process.exitCode = result.status;
  if (result.signal) process.exitCode = 1;
}

async function ensureConfigured(): Promise<void> {
  const files = loadKontrolFiles();
  if (files.configExists && files.authExists) return;
  // Tunnel mode is fully configured from the environment. Unlike OAuth mode,
  // it has no owner credential to persist, so requiring ~/.kontrol files here
  // incorrectly opens the interactive setup wizard before the server can bind.
  if (process.env.KONTROL_AUTH_MODE === "tunnel" && process.env.KONTROL_ALLOWED_ROOTS?.trim()) return;
  // P0 #3: environment-only startup requires BOTH a credential and an
  // EXPLICIT allowed-roots configuration. An owner token alone must not
  // silently expose whatever directory the process happened to start in —
  // parseAllowedRoots() would otherwise fall back to process.cwd().
  if (process.env.KONTROL_OAUTH_OWNER_TOKEN && process.env.KONTROL_ALLOWED_ROOTS?.trim()) return;
  if (process.env.KONTROL_OAUTH_OWNER_TOKEN && !process.env.KONTROL_ALLOWED_ROOTS?.trim()) {
    throw new Error(
      [
        "KONTROL_OAUTH_OWNER_TOKEN is set but KONTROL_ALLOWED_ROOTS is not.",
        "",
        "Kontrol fails closed here rather than exposing the current working",
        "directory as the filesystem boundary. Set KONTROL_ALLOWED_ROOTS to an",
        "explicit comma-separated list of directories, or run `kontrol init`.",
      ].join("\n"),
    );
  }

  if (!input.isTTY || !output.isTTY) {
    throw new Error(
      [
        "Kontrol is not configured and this terminal is non-interactive.",
        "",
        "Run:",
        "  kontrol init",
        "",
        "Or provide KONTROL_OAUTH_OWNER_TOKEN and KONTROL_ALLOWED_ROOTS.",
      ].join("\n"),
    );
  }

  await runInit({ force: false });
}

async function runInit({ force }: { force: boolean }): Promise<void> {
  const files = loadKontrolFiles();
  if (!force && files.configExists && files.authExists) {
    prompts.log.info(`Kontrol is already configured at ${files.dir}`);
    prompts.log.info("Run `kontrol init --force` to update it.");
    return;
  }

  try {
    prompts.intro("Kontrol setup");
    const seededSkillPaths = ensureKontrolDefaultSkills();

    // ── Auth/transport mode: an explicit setup choice, not an env-only
    // afterthought. OAuth = public/reverse-proxy deployments with Kontrol's
    // own OAuth owner gate; tunnel = loopback-only OpenAI Secure MCP Tunnel
    // (no local bearer gate; reviewer authority via a secret).
    const authMode = (await selectPrompt({
      message: "How will MCP clients reach this Kontrol server?",
      options: [
        {
          value: "oauth" as const,
          label: "Public URL (OAuth)",
          hint: "Reachable over the internet via a reverse proxy or public tunnel; ChatGPT/Claude authenticate with the OAuth owner password.",
        },
        {
          value: "tunnel" as const,
          label: "OpenAI Secure MCP Tunnel",
          hint: "Loopback-only; the OpenAI tunnel owns access control. ChatGPT connects with No Authentication.",
        },
      ],
      initialValue: files.config.authMode ?? "oauth",
    })) as KontrolUserConfig["authMode"];

    const defaultRoots = files.config.allowedRoots?.join(", ") || process.cwd();
    const rootsAnswer = await textPrompt({
      message: `Where are your projects located? Press Enter to use ${defaultRoots}`,
      placeholder: defaultRoots,
      defaultValue: defaultRoots,
      validate: (value) => value?.trim() ? undefined : "Enter at least one project root.",
    });
    const allowedRoots = rootsAnswer
      .split(",")
      .map((root) => resolve(expandHomePath(root.trim())))
      .filter(Boolean);

    const defaultPort = String(files.config.port ?? 7676);
    const portAnswer = await textPrompt({
      message: `Which local port should Kontrol use? Press Enter to use ${defaultPort}`,
      placeholder: defaultPort,
      defaultValue: defaultPort,
      validate: validatePort,
    });
    const port = Number(portAnswer);

    let publicBaseUrl: string | null = null;
    let tunnelReviewerSecret: string | undefined;
    if (authMode === "oauth") {
      prompts.note(
        [
          "Kontrol needs a public base URL so ChatGPT or Claude can reach this MCP server.",
          "Create a tunnel or reverse proxy with Cloudflare Tunnel, ngrok, Pinggy, Tailscale Funnel, or your own HTTPS proxy.",
          "Paste the public origin here, without /mcp.",
          "",
          "Example: https://your-tunnel-host.example.com",
        ].join("\n"),
        "Public URL required",
      );
      publicBaseUrl = normalizePublicBaseUrl(await textPrompt({
        message: files.config.publicBaseUrl
          ? `What is the public base URL? Press Enter to keep ${files.config.publicBaseUrl}`
          : "What is the public base URL?",
        placeholder: files.config.publicBaseUrl ?? "https://your-tunnel-host.example.com",
        defaultValue: files.config.publicBaseUrl ?? "",
        validate: validateRequiredPublicBaseUrl,
      }));
    } else {
      prompts.note(
        [
          "Tunnel mode binds a LOOPBACK address only; the OpenAI Secure MCP Tunnel",
          "owns access control (register the server with No Authentication).",
          "",
          "Review/approval tools need a reviewer assertion the tunnel injects into",
          "MCP requests. Provide a long random secret (32+ chars); it is stored in",
          "auth.json (0600) and sent to the tunnel as",
          "X-Kontrol-Tunnel-Reviewer. Example generation:",
          "  openssl rand -base64 32",
        ].join("\n"),
        "Tunnel mode requires a reviewer secret",
      );
      tunnelReviewerSecret = await textPrompt({
        message: "Reviewer assertion secret for tunnel approvals",
        placeholder: "paste the output of: openssl rand -base64 32",
        defaultValue: files.auth.tunnelReviewerSecret ?? "",
        validate: (value) => {
          const trimmed = value?.trim() ?? "";
          if (!trimmed) return "Enter the reviewer secret (generate one with: openssl rand -base64 32).";
          if (trimmed.length < 32) return "The reviewer secret must be at least 32 characters.";
          return undefined;
        },
      }) || files.auth.tunnelReviewerSecret;
      if (!tunnelReviewerSecret || tunnelReviewerSecret.length < 32) {
        throw new Error("Tunnel mode requires a reviewer secret of at least 32 characters.");
      }
    }

    const updatedFiles = updateKontrolFilesAtomically({
      // kontrol-env-exception: env passed to updateKontrolFilesAtomically for config path resolution only, not a child spawn
      env: process.env,
      mutateConfig: (existing) => {
        const next: KontrolUserConfig = {
          ...existing,
          host: existing.host ?? "127.0.0.1",
          port,
          allowedRoots,
          authMode,
          publicBaseUrl,
        };
        if (authMode === "tunnel") {
          const components = next.serviceComponents ?? [];
          if (!components.some((c) => c.name === "main-tunnel")) {
            const mainTunnelComponent: KontrolServiceComponent = {
              name: "main-tunnel",
              kind: "tunnel",
              authority: "human",
              command: ["node", "@ARTIFACT/cli.js", "tunnel", "run", "--authority", "human"],
              required: true,
            };
            next.serviceComponents = [...components, mainTunnelComponent];
          }
        }
        return next;
      },
      mutateAuth: (existing) => ({
        ...existing,
        ownerToken: existing.ownerToken ?? generateOwnerToken(),
        ...(tunnelReviewerSecret ? { tunnelReviewerSecret } : {}),
      }),
      validate: (proposed) => {
        const tempTestDir = mkdtempSync(join(proposed.dir, ".validate-init-"));
        try {
          writeFileSync(join(tempTestDir, "config.json"), JSON.stringify(proposed.config, null, 2) + "\n", { mode: 0o600 });
          writeFileSync(join(tempTestDir, "auth.json"), JSON.stringify(proposed.auth, null, 2) + "\n", { mode: 0o600 });
          // kontrol-env-exception: in-process loadConfig() parameter, not a child
          // process spawn — no environment is inherited by any subprocess here.
          loadConfig({
            ...process.env,
            KONTROL_CONFIG_DIR: tempTestDir,
            KONTROL_AUTH_MODE: undefined,
            KONTROL_TUNNEL_REVIEWER_SECRET: undefined,
            KONTROL_ACP_REVIEWER_SECRET: undefined,
          });
        } catch (error) {
          throw new Error(
            `The generated configuration failed validation: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          rmSync(tempTestDir, { recursive: true, force: true });
        }
      },
    });

    const config = updatedFiles.config;
    const auth = updatedFiles.auth;
    const configPath = updatedFiles.configPath;
    const authPath = updatedFiles.authPath;

    prompts.note(
      [
        "Secure default policy: read-only work is frictionless; bash/write/edit/apply_patch require approval unless explicitly overridden (e.g. KONTROL_POLICY_TOOL_BASH=allow or KONTROL_POLICY_MODE=ask).",
        "Child processes receive only an explicit non-secret environment allowlist.",
        "Outbound ACP webhooks are disabled until KONTROL_WEBHOOKS=1 and KONTROL_WEBHOOK_ALLOWED_HOSTS are configured.",
      ].join("\n"),
      "Security posture",
    );

    const lines = [
      `Mode: ${authMode === "tunnel" ? "OpenAI Secure MCP Tunnel (loopback-only)" : "Public URL (OAuth)"}`,
      `Config: ${configPath}`,
      `Auth: ${authPath}`,
      ...seededSkillPaths.map((path) => `Default skill: ${path}`),
      `Local MCP URL: http://${config.host}:${config.port}/mcp`,
      ...(publicBaseUrl ? [`Public MCP URL: ${publicBaseUrl}/mcp`] : []),
      ...(authMode === "tunnel"
        ? ["Tunnel: register with No Authentication, target the local MCP URL above.",
           "Start the tunnel with 'kontrol tunnel run' (see docs/configuration.md)."]
        : []),
    ];
    prompts.note(lines.join("\n"), "Kontrol configured");
    if (authMode === "oauth") {
      prompts.note(
        [
          `Owner password: ${auth.ownerToken}`,
          "Use this when ChatGPT or Claude asks you to approve Kontrol access.",
          `Stored at: ${authPath}`,
        ].join("\n"),
        "Owner password",
      );
    }
    prompts.outro("Run `kontrol serve` to start the MCP server.");
  } catch (error) {
    if (error instanceof SetupCancelledError) {
      prompts.cancel("Setup cancelled");
      return;
    }
    throw error;
  }
}

async function serve(): Promise<void> {
  const sqliteStatus = checkSqliteNative();
  if (sqliteStatus !== "ok") {
    throw new Error(
      [
        "better-sqlite3 could not load for this Node runtime.",
        sqliteStatus,
        "",
        "Try reinstalling or rebuilding dependencies under the active Node version:",
        "  npm rebuild better-sqlite3",
      ].join("\n"),
    );
  }

  const { runServer } = await import("./server.js");
  await runServer(loadConfig());
}

async function runDoctor(options: { strict?: boolean } = {}): Promise<void> {
  const files = loadKontrolFiles();
  console.log(`Config dir: ${files.dir}`);
  console.log(`Config file: ${files.configExists ? files.configPath : "missing"}`);
  console.log(`Auth file: ${files.authExists ? files.authPath : "missing"}`);
  if (process.platform !== "win32" && files.authExists) {
    try {
      const mode = statSync(files.authPath).mode & 0o777;
      doctorResult(
        "Auth permissions",
        (mode & 0o077) === 0 ? "PASS" : "WARN",
        `mode=${mode.toString(8)}${(mode & 0o077) === 0 ? "" : `; auth.json is readable by group/others — repair it with \`chmod 0600 ${files.authPath}\` or \`kontrol auth repair-permissions\``}`,
      );
    } catch (error) {
      doctorResult("Auth permissions", "UNAVAILABLE", error instanceof Error ? error.message : String(error));
    }
  }
  const persistedRoots = files.config.allowedRoots;
  if (files.configExists && (!Array.isArray(persistedRoots) || persistedRoots.every((root) => !root.trim()))) {
    doctorResult(
      "Legacy allowed roots",
      "FAIL",
      "config.json has no explicit allowedRoots; the old implicit current-directory fallback is disabled. Run `kontrol init` or add allowedRoots explicitly.",
    );
  }
  doctorResult(
    "Node/runtime",
    satisfies(process.versions.node, SUPPORTED_NODE_RANGE) ? "PASS" : "FAIL",
    nodeVersionStatus(),
  );
  doctorResult("Node ABI", "PASS", process.versions.modules);
  doctorResult("Platform", "PASS", `${process.platform} ${process.arch}`);
  doctorResult("Git", checkGitAvailable().startsWith("unavailable") ? "UNAVAILABLE" : "PASS", checkGitAvailable());
  doctorResult("Bash shell", checkBashShell().startsWith("unavailable") ? "UNAVAILABLE" : "PASS", checkBashShell());
  doctorResult("SQLite native dependency", checkSqliteNative() === "ok" ? "PASS" : "FAIL", checkSqliteNative());

  try {
    const config = loadConfig();
    const localHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
    doctorResult("Auth mode", "PASS", `${config.authMode}; listen=${config.host}:${config.port}; tunnelExpected=${config.authMode === "tunnel"}`);
    doctorResult("Allowed roots", "PASS", config.allowedRoots.join(", "));
    // P1 #30: verify each configured root actually exists and is a directory.
    const missingRoots = config.allowedRoots.filter((root) => !existsSync(root));
    doctorResult("Root paths exist", missingRoots.length === 0 ? "PASS" : "FAIL", missingRoots.length === 0 ? "all configured roots present" : `missing: ${missingRoots.join(", ")}`);
    // P1 #30: worktree root must be writable for managed worktrees. The root
    // itself is created on first managed worktree (git-worktrees.ts), so a
    // missing directory on a fresh install is not a failure as long as its
    // parent can host it — probe the parent read-only in that case.
    try {
      if (existsSync(config.worktreeRoot)) {
        const worktreeProbe = resolve(config.worktreeRoot, `.kontrol-write-probe-${process.pid}`);
        writeFileSync(worktreeProbe, "");
        rmSync(worktreeProbe, { force: true });
        doctorResult("Worktree root writable", "PASS", config.worktreeRoot);
      } else {
        const parent = dirname(config.worktreeRoot);
        doctorResult(
          "Worktree root writable",
          existsSync(parent) && statSync(parent).isDirectory() ? "PASS" : "FAIL",
          `${config.worktreeRoot} (not yet created; parent ${existsSync(parent) && statSync(parent).isDirectory() ? "present, created on first managed worktree" : "missing"})`,
        );
      }
    } catch (error) {
      doctorResult("Worktree root writable", "FAIL", `${config.worktreeRoot} (${error instanceof Error ? error.message : String(error)})`);
    }
    // P1 #30: policy posture surfaced without printing rules content.
    const bashPolicyMode = config.policy.toolRules.bash ?? config.policy.defaultMode;
    doctorResult(
      "Mutation policy",
      bashPolicyMode === "allow" ? "WARN" : "PASS",
      bashPolicyMode === "allow"
        ? "shell and mutations are globally allowed; the secure baseline (bash/write/edit/apply_patch=ask) has been overridden — set KONTROL_POLICY_TOOL_BASH=ask or unset explicit policy to restore approval gating"
        : `shell/mutations gated (${bashPolicyMode})`,
    );
    // P1 #14: process-session resource controls visible to operators.
    doctorResult(
      "Process limits",
      "PASS",
      `maxRunning=${config.processMaxRunning ?? "64 (default)"} perOwner=${config.processMaxRunningPerOwner ?? "8 (default)"} idleTimeoutMs=${config.processIdleTimeoutMs ?? "900000 (default)"}`,
    );
    // P0 #2: snapshot store health — orphan ratio, high water, transactions.
    try {
      // Same durable-root collector as GC/maintenance so the doctor's orphan
      // ratio reflects the real reachability, not baseline-only roots.
      const doctorDb = existsSync(databasePath(config.stateDir)) ? inspectDatabase(config.stateDir) : undefined;
      let storeStats: { stats: any; reachable: any };
      try {
        const store = new FilesystemSnapshotStore({
          storeRoot: join(config.stateDir, "workspace-snapshots"),
          limits: config.fsSnapshot,
          durableRoots: () => collectDurableSnapshotRoots(doctorDb),
        });
        storeStats = await store.storeStatsWithReachability();
      } finally {
        doctorDb?.close();
      }
      const { stats, reachable } = storeStats;
      const orphan = Math.max(0, stats.blobs - reachable.blobs);
      const orphanRatio = stats.blobs > 0 ? orphan / stats.blobs : 0;
      const highWater = config.fsSnapshot.highWaterBytes;
      const incomplete = stats.incompleteTransactions;
      const problems: string[] = [];
      if (orphanRatio > 0.3) problems.push(`orphan ratio ${(orphanRatio * 100).toFixed(0)}%`);
      if (highWater && stats.blobBytes > highWater) problems.push("store over high-water mark");
      if (incomplete > 0) problems.push(`${incomplete} incomplete capture transactions`);
      doctorResult(
        "Snapshot store",
        problems.length === 0 ? "PASS" : "WARN",
        problems.length === 0
          ? `${stats.blobs} blobs, ${stats.manifests} manifests, ${formatBytes(stats.blobBytes)}, ${orphan} orphan blobs`
          : `${problems.join("; ")} (${stats.blobs} blobs, ${stats.manifests} manifests). Run \`kontrol snapshots gc\` / \`kontrol snapshots stats\`.`,
      );
    } catch (error) {
      doctorResult("Snapshot store", "UNAVAILABLE", error instanceof Error ? error.message : String(error));
    }
    {
      const reconciliation = inspectDeploymentReconciliation(config.stateDir);
      doctorResult("Recorded deployment generation", reconciliation.recordedGeneration.status, reconciliation.recordedGeneration.detail);
      doctorResult("Observed runtime generation", reconciliation.observedRuntime.status, reconciliation.observedRuntime.detail);
      doctorResult("Recorded active artifact", reconciliation.activeArtifact.status, reconciliation.activeArtifact.detail);
      doctorResult("Artifact/database compatibility", reconciliation.databaseCompatibility.status, reconciliation.databaseCompatibility.detail);
    }
    if (config.policy.pathRules.length > 0) {
      doctorResult(
        "Shell/path policy",
        bashPolicyMode === "allow" ? "WARN" : "PASS",
        bashPolicyMode === "allow"
          ? "configured path rules cover structured file tools only; shell is allowed (set KONTROL_POLICY_TOOL_BASH=ask or deny, or use an external sandbox)"
          : `structured path rules plus separately gated shell (${bashPolicyMode})`,
      );
    }
    // P1 #30: ACP secret-role completeness — presence only, never values.
    if (config.acpEnabled) {
      const secretRoles = [
        ["agent", config.acpAgentSecret],
        ["reviewer", config.acpReviewerSecret],
        ["adapter", config.acpAdapterSecret],
      ] as const;
      const missingSecrets = secretRoles.filter(([, value]) => !value).map(([role]) => role);
      const legacyOnly = !config.acpSharedSecret ? false : secretRoles.every(([, value]) => !value);
      doctorResult(
        "ACP secrets",
        missingSecrets.length === 0 && !legacyOnly ? "PASS" : legacyOnly ? "WARN" : "WARN",
        missingSecrets.length === 0
          ? legacyOnly ? "legacy shared secret only; split into agent/reviewer/adapter roles" : "all role secrets present"
          : `missing: ${missingSecrets.join(", ")}${config.acpSharedSecret ? "; legacy shared secret also set (broad operator authority)" : ""}`,
      );
      // P1 #30: Bubblewrap is required only when sandboxed verification is on.
      if (process.env.KONTROL_VERIFY_SANDBOX === "true") {
        const bwrap = process.env.KONTROL_BWRAP ?? "/usr/bin/bwrap";
        doctorResult("Bubblewrap sandbox", existsSync(bwrap) ? "PASS" : "FAIL", bwrap);
      }
    }
    doctorResult("Allowed hosts", config.allowedHosts.includes("*") ? "WARN" : "PASS", config.allowedHosts.join(", "));
    doctorResult("Tunnel bind", config.authMode === "tunnel" && !isLoopbackHostForDoctor(config.host) ? "FAIL" : "PASS", config.host);

    // In a package install the immutable runtime is next to this compiled
    // module, not under the caller's working directory. Source checkouts keep
    // the cwd fallback for the development projection.
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const distDir = existsSync(join(moduleDir, "build-meta.json"))
      ? moduleDir
      : resolve(process.cwd(), "dist");
    const requiredArtifacts = ["cli.js", "server.js", "acp-duplex.js", "read-only-execution.mjs", "build-meta.json", "ui/workspace-app.html"];
    const missingArtifacts = requiredArtifacts.filter((file) => !existsSync(resolve(distDir, file)));
    doctorResult("Build artifacts", missingArtifacts.length === 0 ? "PASS" : "FAIL", missingArtifacts.length === 0 ? distDir : `missing ${missingArtifacts.join(", ")}`);
    const buildMeta = readBuildIdentity(resolve(distDir, "build-meta.json"));
    if (missingArtifacts.length === 0) {
      doctorResult("Build identity", "PASS", `id=${buildMeta.buildId ?? "missing"} ${buildMeta.version ?? "unknown"} ${String(buildMeta.gitSha ?? "unknown").slice(0, 12)} dirty=${buildMeta.gitDirty ?? "unknown"}`);
    }
    const sourceSha = gitRevision();
    const sourceBuildMismatch = Boolean(sourceSha && buildMeta.gitSha && sourceSha !== buildMeta.gitSha);
    doctorResult("Source/build SHA", sourceBuildMismatch ? "FAIL" : "PASS", `source=${sourceSha ?? "unavailable"} build=${buildMeta.gitSha ?? "unavailable"}`);
    const sourceDirty = gitDirtyFileCount();
    if (sourceDirty !== undefined && Number(buildMeta.gitDirty ?? 0) !== sourceDirty) {
      doctorResult("Source/build dirty state", "WARN", `source=${sourceDirty} build=${buildMeta.gitDirty ?? "unknown"}`);
    } else {
      doctorResult("Source/build dirty state", "PASS", `dirty=${buildMeta.gitDirty ?? sourceDirty ?? "unknown"}`);
    }
    // The state directory is created (mode 0700) on first database open
    // (db/client.ts), so a missing directory on a fresh install is not a
    // failure — only an uncreatable location is.
    if (existsSync(config.stateDir)) {
      doctorResult("State directory", "PASS", config.stateDir);
    } else {
      const stateParent = dirname(config.stateDir);
      const parentOk = existsSync(stateParent) && statSync(stateParent).isDirectory();
      doctorResult(
        "State directory",
        parentOk ? "PASS" : "FAIL",
        `${config.stateDir} (not yet created; parent ${parentOk ? "present, created on first database open" : "missing"})`,
      );
    }
    if (existsSync(config.stateDir)) {
      try {
        const mode = statSync(config.stateDir).mode & 0o777;
        doctorResult("State permissions", mode === 0o700 ? "PASS" : "WARN", `mode=${mode.toString(8)}`);
        const fs = statfsSync(config.stateDir);
        const freeBytes = Number(fs.bavail) * Number(fs.bsize);
        doctorResult("Disk space", freeBytes > 100 * 1024 * 1024 ? "PASS" : "WARN", `${Math.round(freeBytes / 1024 / 1024)} MiB free`);
      } catch (error) {
        doctorResult("State filesystem", "UNAVAILABLE", error instanceof Error ? error.message : String(error));
      }
    }

    const identity = readRuntimeIdentity(config.stateDir);
    if (!identity) {
      doctorResult("Server identity", "WARN", "server.identity.json not present");
    } else {
      doctorResult("Server identity", isRuntimeIdentityLive(identity) ? "PASS" : "WARN", `pid=${identity.pid} instance=${identity.instanceId} start=${identity.processStartTime}`);
      if (identity.buildSha !== (buildMeta.gitSha ?? "unknown")) {
        doctorResult("Running/source identity", "FAIL", `running=${identity.buildSha} current-build=${buildMeta.gitSha ?? "unknown"}`);
      }
    }
    try {
      const generation = JSON.parse(readFileSync(join(config.stateDir, "generation.json"), "utf8")) as {
        status?: string;
        requestedBuildId?: string | null;
        activeBuildId?: string | null;
        rollback?: boolean;
        failedBuildId?: string | null;
        reason?: string | null;
      };
      doctorResult(
        "Deployment generation",
        generation.rollback ? "WARN" : "PASS",
        `status=${generation.status ?? "unknown"} requested=${generation.requestedBuildId ?? "unknown"} active=${generation.activeBuildId ?? "unknown"}${generation.rollback ? ` failed=${generation.failedBuildId ?? "unknown"} reason=${generation.reason ?? "unknown"}` : ""}`,
      );
    } catch {
      doctorResult("Deployment generation", "WARN", "generation.json not present");
    }

    if (existsSync(resolve(process.cwd(), "tsconfig.json"))) {
      const typecheck = spawnSync("npm", ["run", "--silent", "typecheck"], { cwd: process.cwd(), stdio: "ignore", timeout: 120_000 });
      doctorResult("TypeScript", typecheck.status === 0 ? "PASS" : typecheck.error ? "UNAVAILABLE" : "FAIL", typecheck.error?.message ?? "typecheck");
    } else {
      doctorResult("TypeScript", "UNAVAILABLE", "not a source checkout");
    }

    const database = inspectDoctorDatabase(config.stateDir);
    for (const [label, result] of Object.entries(database)) doctorResult(label, result.status, result.detail);

    const probe = async (url: string): Promise<{ status: number; text: string }> => {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(1_500) });
        return { status: response.status, text: `${response.status} ${response.statusText}` };
      } catch (error) {
        return { status: 0, text: `unreachable (${error instanceof Error ? error.message : String(error)})` };
      }
    };
    const localHealth = await probe(`http://${localHost}:${config.port}/healthz`);
    doctorResult("Local /healthz", localHealth.status === 200 ? "PASS" : localHealth.status === 0 ? "UNAVAILABLE" : "FAIL", localHealth.text);
    const discovery = await probe(`http://${localHost}:${config.port}/.well-known/oauth-protected-resource`);
    doctorResult("Local discovery", discovery.status === 200 ? "PASS" : discovery.status === 0 ? "UNAVAILABLE" : "FAIL", discovery.text);
    const mcp = await probeMcpInitialize(`http://${localHost}:${config.port}/mcp`);
    const expectedMcp = config.authMode === "tunnel" ? mcp.status === 200 : mcp.status === 401;
    doctorResult("Local MCP initialize", expectedMcp ? "PASS" : mcp.status === 0 ? "UNAVAILABLE" : "FAIL", mcp.text);
    if (config.authMode === "tunnel") {
      // The health base URL is overridable so qualification fixtures can
      // point the probe at an isolated endpoint instead of whatever happens
      // to listen on the production default (a fixture must never report
      // the health of an unrelated live tunnel as its own result).
      const tunnelHealthBase = (process.env.KONTROL_TUNNEL_HEALTH_URL ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
      const tunnelHealth = await probe(`${tunnelHealthBase}/healthz`);
      doctorResult("Tunnel process", tunnelHealth.status === 200 ? "PASS" : tunnelHealth.status === 0 ? "UNAVAILABLE" : "FAIL", tunnelHealth.text);
      const tunnelReady = await probe(`${tunnelHealthBase}/readyz`);
      doctorResult("Tunnel MCP initialize", tunnelReady.status === 200 ? "PASS" : tunnelReady.status === 0 ? "UNAVAILABLE" : "FAIL", tunnelReady.text);
      doctorResult("Tunnel MCP auth", "PASS", "delegated; no local bearer header");
    } else {
      const publicProbe = await probeMcpInitialize(resolveMcpResourceUrl(config.publicBaseUrl).toString());
      doctorResult("External MCP initialize", publicProbe.status === 200 ? "PASS" : publicProbe.status === 0 ? "UNAVAILABLE" : "WARN", publicProbe.text);
    }
    if (config.supervisorDecisionMode === "webui_guarded") {
      const chromePath = config.reviewBrowserChromePath || "/opt/google/chrome/chrome";
      const chromeExists = existsSync(chromePath);
      doctorResult("WebUI Chrome binary", chromeExists ? "PASS" : "FAIL", chromeExists ? chromePath : `missing Chrome at ${chromePath}`);

      const profileId = config.webuiBrowserProfileId ?? "default-reviewer";
      doctorResult("WebUI reviewer profile", profileId ? "PASS" : "FAIL", `profile=${profileId}`);

      const webuiSecret = files.auth.webuiReviewerSecret?.trim();
      const secretValid = Boolean(webuiSecret && webuiSecret.length >= 32 && webuiSecret !== files.auth.tunnelReviewerSecret);
      doctorResult(
        "WebUI reviewer secret",
        secretValid ? "PASS" : "FAIL",
        secretValid
          ? "webuiReviewerSecret present (>=32 chars, distinct)"
          : webuiSecret
            ? "webuiReviewerSecret invalid (<32 chars or reused with tunnel secret)"
            : "webuiReviewerSecret missing in auth.json (run 'kontrol webui setup')",
      );

      const tunnelComponent = (files.config.serviceComponents ?? []).find((c) => c.name === "webui-tunnel");
      const tunnelValid = Boolean(tunnelComponent && tunnelComponent.kind === "tunnel" && tunnelComponent.authority === "webui");
      doctorResult(
        "WebUI tunnel component",
        tunnelValid ? "PASS" : "FAIL",
        tunnelValid
          ? `configured (${tunnelComponent?.name}, required=${tunnelComponent?.required})`
          : "missing 'webui-tunnel' serviceComponent (run 'kontrol webui setup')",
      );

      const webuiProbe = async (url: string): Promise<{ status: number; text: string }> => {
        try {
          const headers: Record<string, string> = {};
          if (webuiSecret) headers["x-kontrol-webui-reviewer-token"] = webuiSecret;
          const response = await fetch(url, { headers, signal: AbortSignal.timeout(1_500) });
          return { status: response.status, text: `${response.status} ${response.statusText}` };
        } catch (error) {
          return { status: 0, text: `unreachable (${error instanceof Error ? error.message : String(error)})` };
        }
      };
      const webuiReady = await webuiProbe(`http://${localHost}:${config.port}/internal/webui-readyz`);
      doctorResult(
        "WebUI /internal/webui-readyz",
        webuiReady.status === 200 ? "PASS" : webuiReady.status === 0 ? "UNAVAILABLE" : "FAIL",
        webuiReady.text,
      );
    }
  } catch (error) {
    doctorResult("Config", "FAIL", error instanceof Error ? error.message : String(error));
  }

  // P0: deployment automation keys off the exit code, so any FAIL must fail
  // the command. WARN is informational by default; --strict treats it as a
  // failure too (UNAVAILABLE always stays 0).
  const failed = doctorResults.some((result) => result.status === "FAIL")
    || (options.strict === true && doctorResults.some((result) => result.status === "WARN"));
  const counts = {
    pass: doctorResults.filter((r) => r.status === "PASS").length,
    warn: doctorResults.filter((r) => r.status === "WARN").length,
    fail: doctorResults.filter((r) => r.status === "FAIL").length,
    unavailable: doctorResults.filter((r) => r.status === "UNAVAILABLE").length,
  };
  console.log(`Doctor summary: ${counts.pass} pass, ${counts.warn} warn, ${counts.fail} fail, ${counts.unavailable} unavailable${failed ? "" : options.strict && counts.warn > 0 ? " (strict)" : ""}`);
  if (failed) process.exitCode = 1;
}

type DoctorStatus = "PASS" | "WARN" | "FAIL" | "UNAVAILABLE";

interface DoctorResult {
  label: string;
  status: DoctorStatus;
  detail: string;
}

/** Central record of every doctor probe. P0: doctor must be usable by
 * deployment automation, so the exit code reflects the worst result — any
 * FAIL exits 1. With --strict, WARN also fails (UNAVAILABLE stays 0: it
 * reports a probe that could not run, not a broken deployment). */
const doctorResults: DoctorResult[] = [];

function doctorResult(label: string, status: DoctorStatus, detail: string): void {
  const normalized: DoctorStatus = (["PASS", "WARN", "FAIL", "UNAVAILABLE"] as const).includes(status as DoctorStatus)
    ? (status as DoctorStatus)
    : "FAIL";
  if (normalized !== status) {
    detail = detail ? `${status}: ${detail}` : String(status);
  }
  const result: DoctorResult = { label, status: normalized, detail };
  doctorResults.push(result);
  console.log(`[${result.status}] ${label}${detail ? `: ${detail}` : ""}`);
}

function isLoopbackHostForDoctor(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

// Review #10: these are optional probes — outside a git checkout they must
// fail QUIETLY. stdio is captured (never inherited) so Git's "fatal: not a
// git repository" stderr never leaks into release-test output.
function gitRevision(): string | undefined {
  try {
    return (require("node:child_process") as typeof import("node:child_process")).execFileSync("git", ["rev-parse", "HEAD"], { cwd: process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return undefined;
  }
}

function gitDirtyFileCount(): number | undefined {
  try {
    const value = (require("node:child_process") as typeof import("node:child_process")).execFileSync("git", ["status", "--porcelain"], { cwd: process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    return value ? value.split("\n").length : 0;
  } catch {
    return undefined;
  }
}

async function probeMcpInitialize(url: string): Promise<{ status: number; text: string }> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "doctor", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "kontrol-doctor", version: "1" } } }),
      signal: AbortSignal.timeout(1_500),
    });
    return { status: response.status, text: `${response.status} ${response.statusText}` };
  } catch (error) {
    return { status: 0, text: `unreachable (${error instanceof Error ? error.message : String(error)})` };
  }
}

function inspectDoctorDatabase(stateDir: string): Record<string, { status: "PASS" | "WARN" | "FAIL" | "UNAVAILABLE"; detail: string }> {
  const result: Record<string, { status: "PASS" | "WARN" | "FAIL" | "UNAVAILABLE"; detail: string }> = {};
  const path = join(stateDir, "kontrol.sqlite");
  if (!existsSync(path)) {
    result.Database = { status: "WARN", detail: "kontrol.sqlite not present" };
    return result;
  }
  let db: { pragma: (value: string, options?: { simple?: boolean }) => unknown; prepare: (sql: string) => { all: (...args: unknown[]) => unknown[]; get: (...args: unknown[]) => unknown }; close: () => void } | undefined;
  try {
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    db = new Database(path, { readonly: true, fileMustExist: true }) as typeof db;
    const database = db!;
    const integrity = database.pragma("integrity_check", { simple: true });
    result.Database = { status: integrity === "ok" ? "PASS" : "FAIL", detail: `integrity=${String(integrity)}` };
    const schema = database.prepare("select max(version) as version from kontrol_schema_migrations").get() as { version?: number };
    result["Database schema"] = { status: "PASS", detail: `version=${schema?.version ?? "unknown"}` };
    const count = (sql: string): number => {
      const row = database.prepare(sql).get() as { count?: number; c?: number } | undefined;
      return Number(row?.count ?? row?.c ?? 0);
    };
    const statusCounts = (table: string): string => {
      const rows = db!.prepare(`select status, count(*) as count from ${table} group by status`).all() as Array<{ status: string; count: number }>;
      return rows.map((row) => `${row.status}=${row.count}`).join(", ") || "none";
    };
    result["Event rows"] = { status: "PASS", detail: `total=${count("select count(*) as count from event_log")}; output_delta=${count("select count(*) as count from event_log where type = 'agent.run.output_delta'")}; thought_delta=${count("select count(*) as count from event_log where type = 'agent.run.thought_delta'")}` };
    result["Work-session states"] = { status: "PASS", detail: statusCounts("work_sessions") };
    result["Supervisor states"] = { status: "PASS", detail: statusCounts("supervisor_runs") };
    result["Pending approvals"] = { status: "PASS", detail: statusCounts("approval_requests") };
    const deadLetters = count("select count(*) as count from dispatch_outbox where status = 'dead_lettered'");
    result["Dead-letter supervisor actions"] = { status: deadLetters > 0 ? "WARN" : "PASS", detail: String(deadLetters) };
    const expiredApprovals = count("select count(*) as count from approval_requests where status = 'pending' and expires_at is not null and expires_at < datetime('now')");
    result["Expired approvals"] = { status: expiredApprovals > 0 ? "WARN" : "PASS", detail: String(expiredApprovals) };
    const aliveAgents = count("select count(*) as count from agent_registry where datetime(last_heartbeat, '+' || ttl_seconds || ' seconds') >= datetime('now')");
    result["Registered ACP agents"] = { status: "PASS", detail: String(aliveAgents) };
  } catch (error) {
    result.Database = { status: "UNAVAILABLE", detail: error instanceof Error ? error.message : String(error) };
  } finally {
    try { db?.close(); } catch { /* diagnostic cleanup */ }
  }
  return result;
}

function runConfigCommand(args: string[]): void {
  const [subcommand, key, ...rest] = args;
  if (subcommand === "effective-policy") {
    if (key !== undefined && key !== "--json") throw new Error("Usage: kontrol config effective-policy --json");
    const policy = loadPolicyConfig(process.env);
    console.log(JSON.stringify({ ...policy, canAsk: policyCanAsk(policy) }));
    return;
  }
  const files = loadKontrolFiles();

  if (!subcommand || subcommand === "get") {
    console.log(JSON.stringify(files.config, null, 2));
    return;
  }

  if (subcommand !== "set") {
    throw new Error(`Unknown config command: ${subcommand}`);
  }
  if (key !== "publicBaseUrl") {
    throw new Error("Only `kontrol config set publicBaseUrl <url|null>` is supported right now.");
  }

  const value = rest.join(" ").trim();
  if (!value) {
    throw new Error("Missing publicBaseUrl value.");
  }

  writeKontrolConfig({
    ...files.config,
    publicBaseUrl: normalizeOptionalPublicBaseUrl(value),
  });
  console.log(`Updated ${files.configPath}`);
}

function printHelp(): void {
  console.log(
    [
      "Kontrol",
      "",
      "Usage:",
      "  kontrol                 Run first-time setup if needed, then start the server",
      "  kontrol serve           Start the server",
      "  kontrol up              Start the full local stack from a Kontrol checkout",
      "  kontrol init            Create or update ~/.kontrol/config.json and auth.json",
      "  kontrol doctor          Show config, runtime, and native dependency status",
      "  kontrol doctor --strict Treat warnings as failures in the exit code",
      "  kontrol config get      Print persisted config",
      "  kontrol config set publicBaseUrl <url|null>",
      "  kontrol config effective-policy --json",
      "  kontrol service install|start|stop|restart|upgrade|recover-deployment|transaction|status|logs|uninstall|wait-core-ready|recover-tunnel|adopt-state",
      "  kontrol snapshots stats|gc",
      "  kontrol review-loop status|on|off|pause|resume --session <workSessionId>",
      "  kontrol review submit [--message <text>] [--client-mutation-id <stable-id>] [--no-wait]   Submit from an agent PTY and await feedback",
      "  kontrol message send [--kind <kind>] [--title <text>] [--body <text>] [--expects-reply]   Post a worker message from an agent PTY",
      "  kontrol message await --message-id <id> [--timeout-ms <ms>]   Await the reviewer reply from an agent PTY",
      "  kontrol worker ask|await-reply|ack   Narrow worker→reviewer question channel (private credential required)",
      "  kontrol agent list|add|remove      Register any loopback HTTP ACP agent",
      "  kontrol ingress inspect|plan|apply|disable|reconcile|doctor   Tailscale route control and qualification",
      "  kontrol qualify import <receipt.json>   Import a live UAT receipt (operator-only)",
      "  kontrol qualify list [kind]              List durable qualification receipts",
      "  kontrol -v, --version   Print the installed version",
      "",
      "For temporary tunnels:",
      "  KONTROL_PUBLIC_BASE_URL=https://example.trycloudflare.com kontrol serve",
    ].join("\n"),
  );
}

function printVersion(): void {
  try {
    const buildMeta = JSON.parse(readFileSync(new URL("./build-meta.json", import.meta.url), "utf8")) as { version?: unknown };
    if (typeof buildMeta.version === "string") {
      console.log(buildMeta.version);
      return;
    }
  } catch {
    // Source-mode tsx does not have a local build-meta.json; use the checkout
    // manifest as its development fallback.
  }
  const packageJson = require(resolve(process.cwd(), "package.json")) as { version?: unknown };
  if (typeof packageJson.version !== "string") {
    throw new Error("Unable to read Kontrol package version.");
  }

  console.log(packageJson.version);
}

function normalizeOptionalPublicBaseUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || trimmed === "none") return null;

  return normalizePublicBaseUrl(trimmed);
}

function normalizePublicBaseUrl(value: string): string {
  const trimmed = value.trim();
  const parsed = new URL(trimmed);
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

type TextPromptOptions = Omit<Parameters<typeof prompts.text>[0], "validate"> & {
  defaultValue: string;
  validate?: (value: string | undefined) => string | Error | undefined;
};

async function textPrompt(options: TextPromptOptions): Promise<string> {
  const result = await prompts.text({
    ...options,
    validate: (value) => options.validate?.(value?.trim() ? value : options.defaultValue),
  });
  if (prompts.isCancel(result)) throw new SetupCancelledError();
  const value = String(result).trim();
  return value || options.defaultValue;
}

type SelectPromptOptions<T extends string> = {
  message: string;
  options: Array<{ value: T; label: string; hint?: string }>;
  initialValue?: T;
};

async function selectPrompt(options: SelectPromptOptions<string>): Promise<string> {
  const result = await prompts.select({
    message: options.message,
    options: options.options.map((entry) => ({
      value: entry.value,
      label: entry.label,
      ...(entry.hint !== undefined ? { hint: entry.hint } : {}),
    })),
    initialValue: options.initialValue,
  });
  if (prompts.isCancel(result)) throw new SetupCancelledError();
  return result as string;
}

function validatePort(value: string | undefined): string | undefined {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? undefined
    : "Enter a port between 1 and 65535.";
}

function validateRequiredPublicBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return "Enter the public URL from your tunnel or reverse proxy.";
  if (trimmed.endsWith("/mcp")) return "Enter the base URL only, without /mcp.";
  return validatePublicBaseUrl(trimmed);
}

function validatePublicBaseUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? undefined
      : "Use an http or https URL.";
  } catch {
    return "Enter a valid URL, for example https://your-tunnel-host.example.com.";
  }
}

function assertSupportedNode(): void {
  if (satisfies(process.versions.node, SUPPORTED_NODE_RANGE)) return;

  throw new Error(
    [
      `Kontrol requires Node ${SUPPORTED_NODE_RANGE}.`,
      `Current Node: ${process.version}`,
      "",
      "Install Node 22 LTS or use a version manager such as nvm, fnm, or mise.",
    ].join("\n"),
  );
}

function nodeVersionStatus(): string {
  return satisfies(process.versions.node, SUPPORTED_NODE_RANGE)
    ? `supported ${SUPPORTED_NODE_RANGE}`
    : `unsupported, requires ${SUPPORTED_NODE_RANGE}`;
}

class SetupCancelledError extends Error {}

function checkSqliteNative(): string {
  try {
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const db = new Database(":memory:");
    db.close();
    return "ok";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function checkGitAvailable(): string {
  try {
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
    return execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `unavailable (${message})`;
  }
}

function checkBashShell(): string {
  try {
    const { shell, args } = getShellConfig();
    return `${shell} ${args.join(" ")}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `unavailable (${message})`;
  }
}

main(process.argv.slice(2)).catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  // Permanent configuration failures (e.g. the installed executable cannot
  // read the live database schema) must exit distinct from transient
  // failures so systemd RestartPreventExitStatus stops retrying them
  // instead of burning the start budget.
  process.exitCode = isPermanentConfigFailure({ stderr: message })
    ? SCHEMA_INCOMPATIBLE_EXIT_CODE
    : 1;
});
