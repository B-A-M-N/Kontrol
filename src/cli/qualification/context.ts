/**
 * Shared CLI context, flag parsing, MCP connection, live server identity
 * lookup, and handoff claiming for Kontrol qualification workflows.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../../config.js";
import { inspectDatabase } from "../../db/client.js";
import { resolveActiveGeneration } from "../../deployment/active-generation.js";
import type { QualificationBudgetPhase, QualificationRunBudget } from "./deadline-policy.js";

export function flagValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  return val && !val.startsWith("--") ? val : undefined;
}

export function loadQualificationConfig(env: NodeJS.ProcessEnv = process.env): ReturnType<typeof loadConfig> {
  const config = loadConfig(env);
  const active = resolveActiveGeneration({ stateDir: env.KONTROL_STATE_DIR?.trim() || undefined, env })
    ?? resolveActiveGeneration({ stateDir: config.stateDir, env });
  const effectiveStateDir = env.KONTROL_STATE_DIR?.trim() || active?.stateDir || config.stateDir;
  return { ...config, stateDir: effectiveStateDir };
}

/** Bound connection establishment itself; a stalled handshake cannot outlive the run. */
export async function budgetedConnect(
  client: Client,
  transport: StreamableHTTPClientTransport,
  budget: QualificationRunBudget,
  phase: QualificationBudgetPhase,
): Promise<void> {
  budget.assertNotExpired(phase);
  const timeoutMs = budget.callTimeoutMs(10_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.connect(transport),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`MCP connection establishment timed out after ${timeoutMs}ms (${phase})`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function connectReviewerMcp(budget: QualificationRunBudget): Promise<{
  client: Client;
  config: ReturnType<typeof loadConfig>;
  mcpUrl: string;
}> {
  const config = loadQualificationConfig();
  const reviewerSecret = process.env.KONTROL_ACP_REVIEWER_SECRET || config.acpReviewerSecret;
  if (!reviewerSecret) throw new Error("KONTROL_ACP_REVIEWER_SECRET is required for live qualification.");
  const mcpUrl = process.env.KONTROL_UAT_URL ?? `http://127.0.0.1:${config.port}/mcp`;
  const client = new Client({ name: "kontrol-qualify-cli", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        "x-kontrol-reviewer-token": reviewerSecret,
        ...(process.env.KONTROL_TUNNEL_TOKEN ? { authorization: `Bearer ${process.env.KONTROL_TUNNEL_TOKEN}` } : {}),
      },
    },
  });
  await budgetedConnect(client, transport, budget, "admission");
  return { client, config, mcpUrl };
}

/**
 * Open a separate Streamable HTTP MCP client authenticated strictly via
 * participant transport headers (`X-Kontrol-Participant-Id` and
 * `X-Kontrol-Participant-Token`), never passing raw tokens in tool arguments.
 */
export async function connectParticipantMcp(
  mcpUrl: string,
  participantId: string,
  participantToken: string,
  budget: QualificationRunBudget,
  clientName = "kontrol-qualify-participant",
): Promise<Client> {
  const client = new Client({ name: clientName, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        // F-020: Participant connections MUST send ONLY participant transport
        // credentials — never combine with Bearer/reviewer/tunnel headers.
        "x-kontrol-participant-id": participantId,
        "x-kontrol-participant-token": participantToken,
      },
    },
  });
  await budgetedConnect(client, transport, budget, "admission");
  return client;
}

export async function callMcpTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  options?: {
    timeoutMs?: number;
    budget?: QualificationRunBudget;
    phase?: QualificationBudgetPhase;
    /** Return the raw tool result (including isError) instead of throwing. */
    raw?: boolean;
  },
): Promise<Record<string, unknown>> {
  let effectiveTimeoutMs = options?.timeoutMs;
  if (options?.budget) {
    options.budget.assertNotExpired(options.phase ?? "execution");
    effectiveTimeoutMs = options.budget.callTimeoutMs(options.timeoutMs ?? 60_000);
  }
  const callPromise = client.callTool({ name, arguments: args });
  let res: Awaited<typeof callPromise>;
  if (effectiveTimeoutMs !== undefined && Number.isFinite(effectiveTimeoutMs) && effectiveTimeoutMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      res = await Promise.race([
        callPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`${name}: MCP call timed out after ${effectiveTimeoutMs}ms`));
          }, effectiveTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } else {
    res = await callPromise;
  }
  if (!options?.raw && (res as { isError?: boolean }).isError) {
    const msg = ((res as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join(" ");
    throw new Error(`${name}: ${msg || "tool error"}`);
  }
  return ((res as { structuredContent?: Record<string, unknown> }).structuredContent ?? res) as Record<string, unknown>;
}

export interface LiveServerIdentity {
  buildId: string;
  serverVersion: string;
  toolSurfaceVersion: string;
  workspaceAppBuildId?: string;
  candidateContentSha256?: string;
  activeQualificationDeploymentId?: string;
  authenticatedPrincipalId?: string;
  schemaVersion?: number;
  schemaContractOk?: boolean;
  approvalSubjectFingerprint: string;
  webuiSubjectFingerprint: string;
  webuiSubject: Record<string, unknown>;
}

/**
 * Query the running server's authoritative build/surface/app identity and
 * assert KONTROL_EXPECTED_BUILD_ID matches when set.
 */
export async function fetchLiveServerIdentity(
  client: Client,
  budget: QualificationRunBudget,
  workspaceId?: string,
  provider?: string,
  options?: {
    conversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
    settlementMode?: "reviewer_only" | "delivery_scoped_client";
    returnPathPrincipalId?: string;
    connectorIdentity?: string;
  },
): Promise<LiveServerIdentity> {
  const callBudgeted = createBudgetedMcpCaller(budget);
  const id = await callBudgeted(client, "get_runtime_qualification_identity", {
    ...(workspaceId ? { workspaceId } : {}),
    ...(provider ? { provider } : {}),
    ...(options?.conversationMode ? { conversationMode: options.conversationMode } : {}),
    ...(options?.settlementMode ? { settlementMode: options.settlementMode } : {}),
    ...(options?.returnPathPrincipalId ? { returnPathPrincipalId: options.returnPathPrincipalId } : {}),
    ...(options?.connectorIdentity ? { connectorIdentity: options.connectorIdentity } : {}),
  }, { phase: "admission" });
  const buildId = String(id.buildId ?? "");
  const serverVersion = String(id.serverVersion ?? "");
  const toolSurfaceVersion = String(id.toolSurfaceVersion ?? "");
  if (!buildId || buildId === "unknown") {
    throw new Error("Running server did not report an immutable buildId; refusing to record qualification receipt.");
  }
  const expectedBuildId = process.env.KONTROL_EXPECTED_BUILD_ID;
  if (expectedBuildId && expectedBuildId !== buildId) {
    throw new Error(`Running server buildId (${buildId}) does not match KONTROL_EXPECTED_BUILD_ID (${expectedBuildId}).`);
  }
  return {
    buildId,
    serverVersion,
    toolSurfaceVersion,
    workspaceAppBuildId: typeof id.workspaceAppBuildId === "string" ? id.workspaceAppBuildId : undefined,
    candidateContentSha256: typeof id.candidateContentSha256 === "string" ? id.candidateContentSha256 : undefined,
    activeQualificationDeploymentId: typeof id.activeQualificationDeploymentId === "string" ? id.activeQualificationDeploymentId : undefined,
    authenticatedPrincipalId: typeof id.authenticatedPrincipalId === "string" ? id.authenticatedPrincipalId : undefined,
    schemaVersion: typeof id.schemaVersion === "number" ? id.schemaVersion : undefined,
    schemaContractOk: typeof id.schemaContractOk === "boolean" ? id.schemaContractOk : undefined,
    approvalSubjectFingerprint: String(id.approvalSubjectFingerprint ?? ""),
    webuiSubjectFingerprint: String(id.webuiSubjectFingerprint ?? ""),
    webuiSubject: (id.webuiSubject && typeof id.webuiSubject === "object" ? id.webuiSubject : {}) as Record<string, unknown>,
  };
}

/**
 * K-150-007: the only budgeted MCP call surface for qualification workflows.
 * A caller-supplied budget can never override the run's budget.
 */
export function createBudgetedMcpCaller(budget: QualificationRunBudget) {
  return (
    client: Client,
    name: string,
    args: Record<string, unknown>,
    options?: { timeoutMs?: number; phase?: QualificationBudgetPhase },
  ): Promise<Record<string, unknown>> => callMcpTool(client, name, args, {
    budget,
    phase: options?.phase ?? "execution",
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

export async function claimPendingReviewHandoffIfPresent(
  client: Client,
  stateDir: string,
  workSessionId: string,
  submissionId: string,
  reviewEpoch: number,
  budget: QualificationRunBudget,
  reviewThreadId?: string,
): Promise<void> {
  const db = inspectDatabase(stateDir);
  const callBudgeted = createBudgetedMcpCaller(budget);
  let handoff: { id: string; revision: number; status: string } | undefined;
  try {
    handoff = db.sqlite.prepare(
      "select id, revision, status from review_handoffs where work_session_id = ? and submission_id = ? and review_epoch = ? order by created_at desc limit 1",
    ).get(workSessionId, submissionId, reviewEpoch) as { id: string; revision: number; status: string } | undefined;
  } finally {
    db.close();
  }
  if (handoff && ["ready", "queued", "awaiting_attachment"].includes(handoff.status)) {
    await callBudgeted(client, "claim_review_handoff", {
      handoffId: handoff.id,
      expectedRevision: handoff.revision,
      ...(reviewThreadId ? { reviewThreadId } : {}),
    });
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
