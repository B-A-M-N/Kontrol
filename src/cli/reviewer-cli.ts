/**
 * Kontrol Reviewer Installation CLI (`kontrol reviewer ...`)
 * (K-WAKE-R4-005, K-WAKE-R4-020).
 *
 * Uses Kontrol's local authenticated server API and MCP control plane rather
 * than direct database administration. Never accepts raw credentials in argv
 * and never prints raw bearer tokens to stdout by default.
 */
import { randomBytes } from "node:crypto";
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

    out([
      "Usage: kontrol reviewer <group> <action> [options]",
      "  credential redeem --exchange-stdin [--out-file <path>] [--enrollment-id <id>] [--json]",
      "  credential rotate <enrollmentId> [--json]",
      "  enrollment create|list|pause|revoke ...",
      "  transport inspect|list|disable|set-secret ...",
      "  invocation list|reconcile ...",
    ].join("\n"));
    return 0;
  } catch (error) {
    err(`kontrol reviewer error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
