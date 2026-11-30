/**
 * Kontrol Reviewer Installation CLI (`kontrol reviewer ...`)
 * (K-WAKE-R4-005, K-WAKE-R4-020).
 *
 * Uses Kontrol's local authenticated server API and MCP control plane rather
 * than direct database administration. Never accepts raw credentials in argv
 * and never prints raw bearer tokens to stdout by default.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../config.js";
import { resolveMcpResourceUrl } from "../server/auth.js";

export interface ReviewerCliDeps {
  baseUrl?: string;
  stateDir?: string;
  ownerToken?: string;
  stdinText?: string;
  fetchImpl?: typeof fetch;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

function readFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  return args[idx + 1];
}

function readAllFlags(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1]) values.push(args[i + 1]!);
  }
  return values;
}

function readStdinSync(): string {
  return readFileSync(0, "utf8").trim();
}

function buildAuthHeaders(deps: ReviewerCliDeps): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  // K-WAKE-R5-006: Unified canonical owner authentication for both HTTP admin & MCP.
  if (deps.ownerToken) {
    headers.authorization = `Bearer ${deps.ownerToken}`;
  }
  return headers;
}

/** K-WAKE-R5-012: Crash-safe atomic 0600 file write rejecting symlinks. */
function writeProtectedTokenAtomically(targetPath: string, token: string): void {
  if (existsSync(targetPath)) {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write credential to symlink target: ${targetPath}`);
    }
  }
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp-${randomBytes(8).toString("hex")}`;
  writeFileSync(tmpPath, `${token}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, targetPath);
  chmodSync(targetPath, 0o600);
}

async function callLocalMcpTool(
  deps: ReviewerCliDeps,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const baseUrl = deps.baseUrl ?? "http://127.0.0.1:7676";
  const headers = buildAuthHeaders(deps);
  const transport = new StreamableHTTPClientTransport(resolveMcpResourceUrl(baseUrl), {
    requestInit: { headers },
  });
  const client = new Client({ name: "kontrol-reviewer-cli", version: "1.0.0" });
  await client.connect(transport);
  try {
    const res = await client.callTool({ name: toolName, arguments: args });
    if (res.isError) {
      throw new Error(JSON.stringify(res.content));
    }
    return (res.structuredContent as Record<string, unknown>) ?? { ok: true, content: res.content };
  } finally {
    await client.close();
  }
}

export async function runReviewerCli(args: string[], customDeps?: ReviewerCliDeps): Promise<number> {
  const out = customDeps?.stdout ?? ((s: string) => console.log(s));
  const err = customDeps?.stderr ?? ((s: string) => console.error(s));
  const jsonOutput = args.includes("--json");

  let baseUrl = customDeps?.baseUrl;
  let stateDir = customDeps?.stateDir;
  let ownerToken = customDeps?.ownerToken;
  if (!baseUrl || !stateDir || !ownerToken) {
    try {
      const cfg = loadConfig(process.env);
      baseUrl = baseUrl ?? `http://${cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host}:${cfg.port}`;
      stateDir = stateDir ?? cfg.stateDir;
      ownerToken = ownerToken ?? cfg.oauth.ownerToken;
    } catch {
      baseUrl = baseUrl ?? "http://127.0.0.1:7676";
      stateDir = stateDir ?? join(process.env.HOME ?? "/tmp", ".kontrol");
      ownerToken = ownerToken ?? process.env.KONTROL_OAUTH_OWNER_TOKEN?.trim();
    }
  }
  const deps: ReviewerCliDeps = {
    ...customDeps,
    baseUrl,
    stateDir,
    ownerToken,
  };
  const fetchFn = deps.fetchImpl ?? fetch;

  const [group, action, ...rest] = args;

  try {
    // ── `kontrol reviewer credential redeem --exchange-stdin [--out-file <path>] [--enrollment-id <id>]` ──
    if (group === "credential" && action === "redeem") {
      if (!args.includes("--exchange-stdin") && customDeps?.stdinText === undefined) {
        err("Error: credential redeem requires --exchange-stdin (exchange handles must not be passed in argv).");
        return 2;
      }
      const exchangeHandle = (customDeps?.stdinText ?? readStdinSync()).trim();
      if (!exchangeHandle) {
        err("Error: empty exchange handle on stdin.");
        return 2;
      }
      const expectedEnrollmentId = readFlag(rest, "--enrollment-id");
      const res = await fetchFn(new URL("/api/reviewer/credentials/redeem", baseUrl), {
        method: "POST",
        headers: buildAuthHeaders(deps),
        body: JSON.stringify({
          exchangeHandle,
          ...(expectedEnrollmentId ? { expectedEnrollmentId } : {}),
        }),
      });
      const body = await res.json() as Record<string, unknown>;
      if (!res.ok || body.ok !== true || typeof body.credentialToken !== "string") {
        err(jsonOutput ? JSON.stringify(body) : `Error (${res.status}): ${String(body.message ?? body.code ?? "redemption failed")}`);
        return 1;
      }
      const enrollmentId = String(body.enrollmentId);
      const outFile = readFlag(rest, "--out-file") ?? join(stateDir, "reviewer-credentials", `${enrollmentId}.token`);
      writeProtectedTokenAtomically(outFile, body.credentialToken);

      // Never print raw credentialToken! Emit redacted receipt only.
      const receipt = {
        ok: true,
        enrollmentId,
        generation: body.generation,
        credentialGeneration: body.credentialGeneration,
        provider: body.provider,
        transport: body.transport,
        storedPath: outFile,
        permissions: "0600",
        redacted: true,
      };
      out(jsonOutput ? JSON.stringify(receipt) : `Credential redeemed for ${enrollmentId} (gen ${String(body.generation)}, credGen ${String(body.credentialGeneration)}) -> ${outFile} (mode 0600)`);
      return 0;
    }

    if (group === "credential" && action === "rotate") {
      const enrollmentId = rest[0] && !rest[0].startsWith("--") ? rest[0] : readFlag(rest, "--enrollment-id");
      if (!enrollmentId) {
        err("Usage: kontrol reviewer credential rotate <enrollmentId> [--json]");
        return 2;
      }
      const result = await callLocalMcpTool(deps, "rotate_external_reviewer_credential", { enrollmentId });
      out(JSON.stringify(result, null, jsonOutput ? 0 : 2));
      return 0;
    }

    // ── `kontrol reviewer enrollment <create|list|pause|revoke>` ──
    if (group === "enrollment") {
      if (action === "list") {
        const result = await callLocalMcpTool(deps, "list_external_reviewers", {});
        out(JSON.stringify(result, null, jsonOutput ? 0 : 2));
        return 0;
      }
      if (action === "create") {
        const result = await callLocalMcpTool(deps, "enroll_external_reviewer", {
          reviewerPrincipalId: readFlag(rest, "--principal") ?? "",
          connectorIdentity: readFlag(rest, "--connector") ?? "",
          provider: readFlag(rest, "--provider") ?? "chatgpt",
          transport: readFlag(rest, "--transport") ?? "scheduled_pull",
          allowedWorkspaceIds: readAllFlags(rest, "--workspace"),
          issueCredential: args.includes("--issue-credential"),
        });
        out(JSON.stringify(result, null, jsonOutput ? 0 : 2));
        return 0;
      }
      if (action === "pause" || action === "revoke") {
        const enrollmentId = rest[0] && !rest[0].startsWith("--") ? rest[0] : readFlag(rest, "--enrollment-id");
        if (!enrollmentId) {
          err(`Usage: kontrol reviewer enrollment ${action} <enrollmentId>`);
          return 2;
        }
        const toolName = action === "pause" ? "pause_external_reviewer" : "revoke_external_reviewer";
        const result = await callLocalMcpTool(deps, toolName, { enrollmentId });
        out(JSON.stringify(result, null, jsonOutput ? 0 : 2));
        return 0;
      }
    }

    // ── `kontrol reviewer transport <register|inspect|update|disable|set-secret>` ──
    if (group === "transport") {
      if (action === "set-secret") {
        const transportConfigId = readFlag(rest, "--config-id");
        if (!transportConfigId || (!args.includes("--secret-stdin") && customDeps?.stdinText === undefined)) {
          err("Usage: kontrol reviewer transport set-secret --config-id <id> --secret-stdin [--credential-id <id>]");
          return 2;
        }
        const secretValue = (customDeps?.stdinText ?? readStdinSync()).trim();
        const credentialId = readFlag(rest, "--credential-id");
        const res = await fetchFn(new URL("/api/reviewer/credentials/transport-secret", baseUrl), {
          method: "POST",
          headers: buildAuthHeaders(deps),
          body: JSON.stringify({ transportConfigId, secretValue, ...(credentialId ? { credentialId } : {}) }),
        });
        const body = await res.json() as Record<string, unknown>;
        if (!res.ok || body.ok !== true) {
          err(jsonOutput ? JSON.stringify(body) : `Error (${res.status}): ${String(body.message ?? body.code)}`);
          return 1;
        }
        out(JSON.stringify(body, null, jsonOutput ? 0 : 2));
        return 0;
      }
      if (action === "inspect" || action === "list") {
        const configId = readFlag(rest, "--config-id");
        const result = await callLocalMcpTool(deps, "manage_reviewer_transport_config", {
          action: configId ? "inspect" : "list",
          ...(configId ? { configId } : {}),
        });
        out(JSON.stringify(result, null, jsonOutput ? 0 : 2));
        return 0;
      }
      if (action === "disable") {
        const configId = rest[0] && !rest[0].startsWith("--") ? rest[0] : readFlag(rest, "--config-id");
        if (!configId) {
          err("Usage: kontrol reviewer transport disable <configId>");
          return 2;
        }
        const result = await callLocalMcpTool(deps, "manage_reviewer_transport_config", { action: "disable", configId });
        out(JSON.stringify(result, null, jsonOutput ? 0 : 2));
        return 0;
      }
    }

    // ── `kontrol reviewer invocation <list|reconcile>` ──
    if (group === "invocation") {
      if (action === "list") {
        const workSessionId = readFlag(rest, "--work-session");
        const result = await callLocalMcpTool(deps, "list_reviewer_invocations", {
          ...(workSessionId ? { workSessionId } : {}),
        });
        out(JSON.stringify(result, null, jsonOutput ? 0 : 2));
        return 0;
      }
      if (action === "reconcile") {
        const invocationId = readFlag(rest, "--invocation-id") ?? rest[0];
        const reconAction = readFlag(rest, "--action") ?? "requeue";
        const note = readFlag(rest, "--note");
        if (!invocationId) {
          err("Usage: kontrol reviewer invocation reconcile --invocation-id <id> --action <requeue|confirm_absent_and_retry|cancel|mark_blocked> [--note <text>]");
          return 2;
        }
        const result = await callLocalMcpTool(deps, "reconcile_reviewer_invocation", {
          invocationId,
          action: reconAction,
          ...(note ? { inspectionNote: note } : {}),
        });
        out(JSON.stringify(result, null, jsonOutput ? 0 : 2));
        return 0;
      }
    }

    // ── `kontrol approvals <list|show|decide>` ──
    // A-002: independent authenticated owner approval surface. Lists pending
    // durable approvals, shows the exact operation, and interactively presents
    // + acknowledges + decides through the canonical approval authority. The
    // human's keypress IS the acknowledgement: automation credentials never
    // substitute for the interactive decision prompt.
    if (group === "approvals") {
      if (action === "list") {
        const res = await fetchFn(new URL("/api/owner/approvals", baseUrl), { headers: buildAuthHeaders(deps) });
        const body = await res.json() as { ok?: boolean; approvals?: Array<Record<string, unknown>>; count?: number };
        if (!res.ok || body.ok !== true) {
          err(jsonOutput ? JSON.stringify(body) : `Error (${res.status}): unable to list approvals.`);
          return 1;
        }
        if (jsonOutput) { out(JSON.stringify(body, null, 2)); return 0; }
        if (!body.approvals?.length) { out("No pending approvals."); return 0; }
        for (const approval of body.approvals) {
          out([
            `${String(approval.approvalId)}  ${String(approval.tool ?? approval.kind ?? "")}  ${String(approval.title ?? "")}`,
            `  workspace=${String(approval.workspaceId ?? "-")} expires=${String(approval.expiresAt ?? "-")}`,
          ].join("\n"));
        }
        return 0;
      }
      if (action === "show") {
        const approvalId = rest[0] && !rest[0].startsWith("--") ? rest[0] : readFlag(rest, "--approval-id");
        if (!approvalId) { err("Usage: kontrol approvals show <approvalId>"); return 2; }
        const res = await fetchFn(new URL("/api/owner/approvals", baseUrl), { headers: buildAuthHeaders(deps) });
        const body = await res.json() as { ok?: boolean; approvals?: Array<Record<string, unknown>> };
        const approval = body.approvals?.find((entry) => entry.approvalId === approvalId);
        if (!res.ok || body.ok !== true || !approval) {
          err(jsonOutput ? JSON.stringify(body) : `Error: approval ${approvalId} is not pending.`);
          return 1;
        }
        out(jsonOutput ? JSON.stringify(approval, null, 2) : [
          `Approval ${String(approval.approvalId)}`,
          `  title: ${String(approval.title ?? "-")}`,
          `  description: ${String(approval.description ?? "-")}`,
          `  tool: ${String(approval.tool ?? "-")}  path: ${String(approval.path ?? "-")}`,
          `  command: ${String(approval.command ?? "-")}`,
          `  workspace: ${String(approval.workspaceId ?? "-")}  expires: ${String(approval.expiresAt ?? "-")}`,
          `  options: ${JSON.stringify(approval.options ?? [])}`,
        ].join("\n"));
        return 0;
      }
      if (action === "decide") {
        const approvalId = rest[0] && !rest[0].startsWith("--") ? rest[0] : readFlag(rest, "--approval-id");
        if (!approvalId) { err("Usage: kontrol approvals decide <approvalId> [--reason <text>]"); return 2; }
        // Interactive-only: the decision is a human action at a terminal.
        if (customDeps?.stdinText === undefined && process.stdin.isTTY !== true) {
          err("Error: kontrol approvals decide requires an interactive terminal (the human acknowledgement IS the decision evidence).");
          return 2;
        }
        const reason = readFlag(rest, "--reason");
        const post = async (path: string, payload: Record<string, unknown>) => {
          const res = await fetchFn(new URL(path, baseUrl), {
            method: "POST",
            headers: buildAuthHeaders(deps),
            body: JSON.stringify(payload),
          });
          return { status: res.status, body: await res.json() as Record<string, unknown> };
        };
        // 1. Present: mint the durable presentation row. When another surface
        // already owns the presentation (e.g. an inaccessible MCP App), the
        // explicit owner takeover fences it atomically.
        let present = await post("/api/owner/approvals/present", { approvalId });
        if (present.status !== 200 || present.body.ok !== true) {
          const takeover = await post("/api/owner/approvals/takeover", {
            approvalId,
            reason: "owner CLI decide",
          });
          if (takeover.status !== 200 || takeover.body.ok !== true) {
            err(`Error (${present.status}): ${String(present.body.message ?? present.body.code ?? "present failed")}`);
            return 1;
          }
          present = takeover;
        }
        const deliveryCorrelationId = String((present.body.presentation as Record<string, unknown>).deliveryCorrelationId);
        const approval = present.body.approval as Record<string, unknown>;
        const options = Array.isArray(approval.options) ? approval.options as Array<Record<string, unknown>> : [];
        // K17-006: collision-resistant UI generation for THIS surface
        // instance (not Date.now() alone), plus a stable clientMutationId so
        // a lost HTTP response can be retried idempotently.
        const cliSurfaceInstanceId = `owner-cli:${randomUUID()}`;
        const clientMutationId = `owner-cli-decide:${approvalId}:${cliSurfaceInstanceId}`;
        // 2. Render the exact operation and collect the HUMAN acknowledgement.
        // K17-006: label preview limitations exactly like the Workspace App —
        // commands are truncated/redacted server-side and may be incomplete.
        const previewIncomplete = approval.command !== undefined
          && String(approval.command).includes("…");
        out([
          `Approval ${String(approval.approvalId)}  (${String(approval.tool ?? approval.kind ?? "")})`,
          `  ${String(approval.title ?? "")}`,
          `  ${String(approval.description ?? "")}`,
          ...(approval.command ? [`  command: ${String(approval.command)}`] : []),
          ...(previewIncomplete ? ["  NOTE: the command preview above is TRUNCATED/REDACTED and may not show the full operation."] : []),
          ...(approval.path ? [`  path: ${String(approval.path)}`] : []),
          `  workspace: ${String(approval.workspaceId ?? "-")}  expires: ${String(approval.expiresAt ?? "-")}`,
          ...(options.some((option) => String(option.scope ?? "") === "workspace") ? [
            "  WARNING: an option below grants a WORKSPACE-scoped reusable authorization.",
          ] : []),
          "",
          ...options.map((option, index) => `  [${index + 1}] ${String(option.label ?? option.id)} (${String(option.effect ?? "")}${option.scope ? `, scope: ${String(option.scope)}` : ""})`),
          "",
        ].join("\n"));
        const reported = await post("/api/owner/approvals/presentation", { approvalId, deliveryCorrelationId, uiGeneration: cliSurfaceInstanceId, workspaceId: approval.workspaceId });
        if (reported.status !== 200 || reported.body.ok !== true) {
          err(`Error (${reported.status}): ${String(reported.body.message ?? reported.body.reason ?? "presentation report failed")}`);
          return 1;
        }
        const presentationCorrelationId = String(reported.body.presentationCorrelationId);
        const answer = (customDeps?.stdinText ?? readStdinSync()).trim();
        const choice = Number.parseInt(answer, 10);
        const selected = Number.isInteger(choice) && choice >= 1 && choice <= options.length
          ? String(options[choice - 1]!.id)
          : answer;
        if (!selected || !options.some((option) => String(option.id) === selected)) {
          err(`Error: "${answer}" is not one of the authorized options for this approval. Nothing was decided.`);
          return 2;
        }
        // 3. Acknowledge: the human saw and selected on THIS surface.
        const acknowledged = await post("/api/owner/approvals/acknowledge", {
          approvalId, deliveryCorrelationId, presentationCorrelationId, uiGeneration: cliSurfaceInstanceId, workspaceId: approval.workspaceId,
        });
        if (acknowledged.status !== 200 || acknowledged.body.ok !== true) {
          err(`Error (${acknowledged.status}): ${String(acknowledged.body.message ?? acknowledged.body.reason ?? "acknowledgement failed")}`);
          return 1;
        }
        // 4. Decide through the canonical authority, binding the EXACT
        // acknowledged presentation identity (K17-001) and an idempotent
        // clientMutationId (K17-006).
        const decided = await post("/api/owner/approvals/decision", {
          approvalId,
          decision: selected,
          ...(reason ? { reason } : {}),
          workspaceId: approval.workspaceId,
          uiGeneration: cliSurfaceInstanceId,
          deliveryCorrelationId,
          presentationCorrelationId,
          clientMutationId,
        });
        if (decided.status !== 200 || decided.body.ok !== true) {
          err(`Error (${decided.status}): ${String(decided.body.content ?? decided.body.message ?? "decision rejected")}`);
          return 1;
        }
        out(jsonOutput ? JSON.stringify(decided.body) : `Decision recorded: ${selected} for approval ${approvalId}.`);
        return 0;
      }
    }

    out([
      "Usage: kontrol reviewer <group> <action> [options]",
      "  credential redeem --exchange-stdin [--out-file <path>] [--enrollment-id <id>] [--json]",
      "  credential rotate <enrollmentId> [--json]",
      "  enrollment create|list|pause|revoke ...",
      "  transport inspect|list|disable|set-secret ...",
      "  invocation list|reconcile ...",
      "  approvals list|show|decide ...",
    ].join("\n"));
    return 0;
  } catch (error) {
    err(`kontrol reviewer error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
