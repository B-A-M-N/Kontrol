import { lstatSync, readFileSync } from "node:fs";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

/** Narrow worker-control CLI. It uses one private opaque credential file
 * issued for the exact worker attempt and can call only the three
 * question-channel tools over the real MCP Streamable HTTP transport.
 * It NEVER receives or uses the global signing secret. */
const ALLOWED_TOOLS = new Set(["post_agent_message", "await_agent_reply", "ack_agent_reply"]);

export type WorkerControlRequest = {
  tool: "post_agent_message" | "await_agent_reply" | "ack_agent_reply";
  args: Record<string, unknown>;
};

export interface DecodedWorkerControlClaims {
  workSessionId: string;
  workspaceSessionId?: string;
  runId?: string;
  workerControl: {
    kind: "acp" | "pty";
    bindingId: string;
    runId?: string;
    attemptNumber?: number;
    agentId?: string;
    providerGeneration?: string;
    processSessionId?: string;
    processGeneration?: number;
  };
}

export function parseWorkerControlArgs(args: string[]): { ok: true; request: WorkerControlRequest } | { ok: false; error: string } {
  const [operation, ...rest] = args;
  const mutationId = value(rest, "--client-mutation-id");
  if (operation === "ask") {
    const body = value(rest, "--body");
    if (!body) return { ok: false, error: "--body requires a value" };
    const resumeOnReply = rest.includes("--resume-on-reply");
    return {
      ok: true,
      request: {
        tool: "post_agent_message",
        args: {
          kind: value(rest, "--kind") ?? "clarification_request",
          title: value(rest, "--title") ?? "Worker question",
          body,
          expectsReply: true,
          ...(resumeOnReply ? { resumeOnReply: true } : {}),
          ...(mutationId ? { clientMutationId: mutationId } : {}),
        },
      },
    };
  }
  if (operation === "await-reply") {
    const messageId = value(rest, "--message-id");
    if (!messageId) return { ok: false, error: "--message-id requires a value" };
    return {
      ok: true,
      request: {
        tool: "await_agent_reply",
        args: {
          messageId,
          timeoutMs: Number(value(rest, "--timeout-ms") ?? 120000),
          ...(mutationId ? { clientMutationId: mutationId } : {}),
        },
      },
    };
  }
  if (operation === "ack") {
    const replyId = value(rest, "--reply-id");
    const replyRevisionRaw = value(rest, "--reply-revision");
    if (!replyId) return { ok: false, error: "--reply-id requires a value" };
    const replyRevision = Number(replyRevisionRaw);
    if (!replyRevisionRaw || !Number.isSafeInteger(replyRevision) || replyRevision < 1) {
      return { ok: false, error: "--reply-revision requires a positive integer" };
    }
    return {
      ok: true,
      request: {
        tool: "ack_agent_reply",
        args: {
          replyId,
          replyRevision,
          ...(mutationId ? { clientMutationId: mutationId } : {}),
        },
      },
    };
  }
  return { ok: false, error: "usage: kontrol worker ask|await-reply|ack ..." };
}

function value(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const result = args[index + 1];
  return result && !result.startsWith("--") ? result : undefined;
}

export function readWorkerControlCredential(path: string): string {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
    throw new Error("worker-control credential must be a private regular file (mode 0600)");
  }
  return readFileSync(path, "utf8").trim();
}

/** Decode non-secret routing claims from the opaque signed token so the CLI
 * can populate required MCP tool fields (`sessionId`, `deliveryAttemptId`).
 * The server remains authoritative and independently verifies the signature
 * and live attempt state on every request. */
export function decodeWorkerControlClaims(token: string): DecodedWorkerControlClaims {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) {
    throw new Error("malformed worker-control credential");
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("corrupt worker-control credential payload");
  }
  const workSessionId = payload.workSessionId;
  const wc = payload.workerControl as DecodedWorkerControlClaims["workerControl"] | undefined;
  if (typeof workSessionId !== "string" || !workSessionId || !wc || typeof wc.bindingId !== "string") {
    throw new Error("worker-control credential lacks required session binding claims");
  }
  return {
    workSessionId,
    workspaceSessionId: typeof payload.workspaceSessionId === "string" ? payload.workspaceSessionId : undefined,
    runId: typeof payload.runId === "string" ? payload.runId : undefined,
    workerControl: wc,
  };
}

export function buildWorkerControlToolArguments(
  request: WorkerControlRequest,
  claims: DecodedWorkerControlClaims,
): Record<string, unknown> {
  const baseArgs = Object.fromEntries(
    Object.entries(request.args).filter(([, entry]) => entry !== undefined),
  );
  const runId = claims.workerControl.runId ?? claims.runId ?? claims.workerControl.bindingId;
  const attemptNumber = claims.workerControl.attemptNumber ?? 1;
  const deliveryAttemptId = `${runId}:${attemptNumber}`;
  if (request.tool === "ack_agent_reply") {
    return {
      ...baseArgs,
      sessionId: claims.workSessionId,
      deliveryAttemptId,
    };
  }
  return {
    ...baseArgs,
    sessionId: claims.workSessionId,
  };
}

export async function callWorkerControl(input: {
  request: WorkerControlRequest;
  credentialPath: string;
  url?: string;
  fetchImpl?: typeof fetch;
}): Promise<Record<string, unknown>> {
  if (!ALLOWED_TOOLS.has(input.request.tool)) throw new Error("worker-control tool is not allowlisted");
  const token = readWorkerControlCredential(input.credentialPath);
  const claims = decodeWorkerControlClaims(token);
  const toolArguments = buildWorkerControlToolArguments(input.request, claims);
  const endpoint = new URL(input.url ?? "http://127.0.0.1:7676/mcp");

  const client = new Client({ name: "kontrol-worker-control", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: input.fetchImpl,
    requestInit: {
      headers: {
        authorization: `Bearer ${token}`,
        "x-kontrol-worker-token": token,
      },
    },
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 100,
      maxReconnectionDelay: 1_000,
      reconnectionDelayGrowFactor: 1.5,
    },
  });
  try {
    await client.connect(transport);
    const result = await client.callTool({
      name: input.request.tool,
      arguments: toolArguments,
    });
    return result as Record<string, unknown>;
  } finally {
    await client.close().catch(() => undefined);
  }
}
