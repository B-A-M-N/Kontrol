/**
 * PolicyEngine — tool + filesystem approval policy for Kontrol.
 *
 * Modes:
 *   allow  — tool/path always allowed
 *   deny   — tool/path always blocked
 *   ask    — requires human approval (once / work_session / workspace)
 *
 * Per-session approvals: when a human approves, the approval is cached so
 * repeat calls in the same scope don't require re-approval.
 *
 * SECURITY MODEL
 * --------------
 * `evaluate()` returns the CANONICAL approval key for the matched rule:
 *   - matched path rule  -> `path:<rule.pattern>`   (NOT the concrete path)
 *   - matched tool rule  -> `tool:<canonicalTool>`
 *   - default `ask`      -> `default:<canonicalTool>`
 * Recording/checking approvals MUST use this key, never a reconstructed key
 * from the raw invocation. Otherwise "approve for session" stores
 * `path:src/server.ts` while the next call checks `path:src/**` and re-prompts.
 *
 * Approvals are scoped and keyed by (principalId, scope, scopeId, approvalKey):
 *   - `once`         : not cached (each call needs approval)
 *   - `work_session`: cached for the exact work session until it is terminal
 *   - `workspace`    : cached for the workspace until explicitly revoked
 */

import { randomUUID } from "node:crypto";
import { brandWorkSessionId, brandWorkspaceId, type WorkSessionId, type WorkspaceId } from "./branded.js";
import type { ApprovalOption, ApprovalRequest, ApprovalRequestManager } from "./approval-requests.js";
import { DEFAULT_DIRECT_APPROVAL_REATTACH_GRACE_MS } from "./policy-approval-defaults.js";
import { shellTelemetrySync } from "./redaction.js";

export type PolicyMode = "allow" | "deny" | "ask";
export type PolicySource = "path" | "tool" | "default";
export type ApprovalScope = "once" | "work_session" | "workspace";

/**
 * A path after workspace resolution. Keep both spellings so policy rules can
 * be written portably (`src/server.ts`) or for an explicitly protected host
 * location (`/srv/kontrol/workspaces/project/src/server.ts`). Callers that
 * perform filesystem actions must populate this from the canonical resolved
 * path, never directly from user input.
 */
export interface PolicyPath {
  relativePath: string;
  absolutePath: string;
}

export type PolicyInputPath = string | PolicyPath;

export interface PolicyRule {
  type: "tool" | "path";
  pattern: string;
  mode: PolicyMode;
  /** Original env var name (only used in tests / diagnostics). */
  raw?: string;
}

export interface ToolApprovalRequest {
  id: string;
  principalId: string;
  // P1.11: the opened-workspace instance identity (durable rows name it
  // workspace_session_id); brands make cross-assigning it to a work session
  // a compile error at the authorization boundary.
  workspaceId: WorkspaceId;
  workSessionId?: WorkSessionId;
  ownerContextId?: string;
  runId?: string;
  agentId?: string;
  approvalKey?: string;
  operationHash?: string;
  commandDigest?: string;
  commandLength?: number;
  mcpSessionId?: string;
  mcpRequestId?: string;
  waiterKey?: string;
  /**
   * Identity of the CURRENTLY ATTACHED live waiter. When this matches an
   * active MCP request, the durable approval row is "live". When it becomes
   * undefined (caller disconnected), a fresh invocation with the same durable
   * operation fingerprint may reattach; transient MCP session/request IDs are
   * retained only as live-waiter metadata.
   */
  liveWaiterId?: string;
  origin?: "direct_mcp" | "work_session";
  conversationId?: string;
  orphanedAt?: string;
  reattachDeadline?: string;
  /** K-REV-028A: requester credential fence captured at creation. */
  requesterCredentialGeneration?: number;
  options?: ApprovalOption[];
  tool: string;
  path?: string;
  command?: string;
  requestedAt: string;
  expiresAt?: string;
}

/** State of a live waiter attached to a durable approval row. */
export type LiveWaiterState = "live" | "dead";

/**
 * Content a retrying caller must re-present to resume an operation by its
 * opaque approval id. Every field is compared against the durable approval
 * row, so a valid id presented with different content never adopts the
 * original operation's identity — the token binds to the operation, not to
 * whoever happens to know it. `tool` and `path` arrive already normalized
 * (canonical policy tool name, policy path label) because the canonical
 * maps live on the enforcement side of the import boundary.
 */
export interface OperationResumeContent {
  principalId: string;
  workspaceId: WorkspaceId;
  workSessionId?: WorkSessionId;
  ownerContextId?: string;
  tool: string;
  approvalKey: string;
  path?: string;
  commandDigest: string;
  operationHash: string;
  /** K-REV-028A: server-verified credential-rotation fence presented by the retrying caller. */
  continuityCredentialGeneration?: number;
}

/**
 * K-REV-028B: continuity authority presented when IMPLICITLY consuming a
 * previously approved operation. The enforcer derives this from the live
 * invocation; the consumer revalidates it against the durable row so the
 * waiter key (an internal fingerprint) never acts as a bearer credential.
 * `credentialGeneration` fences recovery when a credential was rotated or
 * revoked: it must equal the generation recorded on the approved row.
 */
export interface ApprovedOperationAuthority {
  principalId: string;
  workspaceId: WorkspaceId;
  workSessionId?: WorkSessionId;
  ownerContextId?: string;
  operationHash: string;
  credentialGeneration?: number;
}

export interface PolicyDecision {
  mode: PolicyMode;
  approvalKey?: string;
  source: PolicySource;
  matchedPattern?: string;
  reason?: string;
}

export interface ScopeContext {
  workspaceId: WorkspaceId;
  workSessionId?: WorkSessionId;
}

export interface GrantRecord {
  id: string;
  principalId: string;
  scope: ApprovalScope;
  scopeId: string;
  approvalKey: string;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
  reviewerId?: string;
}

export interface EffectiveGrantPage {
  grants: GrantRecord[];
  nextCursor?: string;
}

/** Pluggable durable grant store (backed by SQLite in production). */
export interface GrantStore {
  insert(grant: GrantRecord): void;
  revokeForScope(scope: ApprovalScope, scopeId: string): void;
  /** Revoke exactly one grant by its durable id. Unknown ids are a no-op. */
  revokeGrant(grantId: string): void;
  /** Exact composite lookup; backed by the durable grant identity index. */
  hasEffective(principalId: string, scope: ApprovalScope, scopeId: string, approvalKey: string): boolean;
  /** Exact primary-key lookup for reviewer revocation/cache cleanup. */
  getEffective(grantId: string): GrantRecord | undefined;
  /** All currently-effective (non-revoked, non-expired) grants. */
  listEffective(): GrantRecord[];
  /** Keyset-paginated effective grants scoped to a workspace and its work sessions. */
  listEffectiveForWorkspace(workspaceSessionId: string, afterId: string | undefined, limit: number, ownerContextId?: string, ownerPrincipalId?: string): EffectiveGrantPage;
}

export type ResumeOperationInspection =
  | { kind: "resumable"; waiterKey: string }
  | { kind: "consumed" }
  | { kind: "expired" }
  | { kind: "denied" }
  | { kind: "invalid" };

export interface PolicyEngine {
  evaluate(tool: string, path: PolicyInputPath | undefined, workspaceId: string): PolicyDecision;
  isApproved(principalId: string, key: string, ctx: ScopeContext): boolean;
  recordApproval(
    principalId: string,
    key: string,
    scope: ApprovalScope,
    ctx: ScopeContext,
    reviewerId?: string,
    /** K-008: bounded hours for a workspace-scope grant (1..720). */
    grantTtlHours?: number,
  ): void;
  getPendingApprovals(workspaceId?: string): ToolApprovalRequest[];
  /** Legacy matcher: coalesces by (principal, approvalKey, ctx). Kept for
   *  the rare ACP path that needs to detect an existing card from a
   *  different caller. The MCP enforcer uses findPendingByKey instead. */
  findPending(
    principalId: string,
    approvalKey: string,
    ctx: ScopeContext,
  ): ToolApprovalRequest | undefined;
  /** P0.4 dedup key: reconnecting transports reuse the durable operation
   *  fingerprint stored in waiterKey; transient MCP session/request IDs are
   *  live-waiter metadata, not durable operation identity. */
  findPendingByKey(rowKey: string): ToolApprovalRequest | undefined;
  clearPending(approvalId: string): void;
  resolvePending(
    approvalId: string,
    status: "approved" | "denied" | "expired" | "cancelled",
    reason?: string,
    resolution?: { scope?: ApprovalScope; optionId?: string; credentialGeneration?: number },
  ): void;
  addPending(request: ToolApprovalRequest): void;
  /** Mark the live waiter for a durable approval row as detached. The
   *  durable card remains available for a future live invocation with the
   *  same row key to reattach to. */
  detachLiveWaiter(approvalId: string, liveWaiterId: string): void;
  /** Register a fresh live waiter for an existing durable approval row.
   *  Called when a reconnecting invocation with the same row key reuses
   *  the row created by a previous live invocation that has since gone. */
  reattachLiveWaiter(approvalId: string, liveWaiterId: string): void;
  /** Extend a direct MCP operation's short reconnect grace period. */
  touchPending(approvalId: string): void;
  /** Resolve the current liveness state for a live waiter. Used by the
   *  enforcer to decide whether a resolved approval should wake the
   *  in-flight invocation or be ignored because the caller is gone. */
  getLiveWaiterState(approvalId: string, liveWaiterId: string): LiveWaiterState | undefined;
  /** Count live waiters attached to a durable approval row. Used by
   *  diagnostics to distinguish "durable cards" from "live waiters". */
  countLiveWaiters(approvalId: string): number;
  /** Consume a resolved one-shot operation approval exactly once. */
  consumeApprovedOperation(waiterKey: string, authority: ApprovedOperationAuthority): boolean;
  /** Consume a direct one-shot approval only for the exact principal, owner,
   * workspace, and complete operation. */
  consumeApprovedDirectOperation(input: { principalId: string; workspaceId: WorkspaceId; ownerContextId: string; operationHash: string }): boolean;
  /** Recover the durable waiterKey of an explicit resume operation. The
   *  caller must present content that exactly matches the durable row; a
   *  mismatching token+content pair never adopts the original identity. */
  resumeOperation(approvalId: string, content: OperationResumeContent): string | undefined;
  /** K-O28-006: Inspect an explicit resume token without leaking foreign approval state. */
  inspectResumeOperation?(approvalId: string, content: OperationResumeContent): ResumeOperationInspection;
  /** Revoke all durable and in-memory grants for an exact scope. */
  revokeScope(scope: ApprovalScope, scopeId: string): void;
  /** Revoke exactly one durable grant by id, and its in-memory session
   *  approval twin. This is the row-level revoke the reviewer UI performs;
   *  revokeScope stays the explicit bulk operation. */
  revokeGrant(grantId: string): void;
  /** List effective durable grants for reviewer diagnostics/tools. */
  listGrants(scope?: ApprovalScope, scopeId?: string): GrantRecord[];
  /** Page effective workspace grants plus grants for every work session in that workspace. */
  listGrantsForWorkspace(workspaceSessionId: string, afterId?: string, limit?: number, ownerContextId?: string, ownerPrincipalId?: string): EffectiveGrantPage;
}

export interface PolicyConfig {
  defaultMode: PolicyMode;
  toolRules: Record<string, PolicyMode>;
  pathRules: Array<{ pattern: string; mode: PolicyMode }>;
}

/**
 * Secure-by-default mutation boundary (stable-beta threat model).
 *
 * Authentication protects against arbitrary strangers, but the authenticated
 * caller is an LLM consuming potentially adversarial project content, so a
 * zero-policy environment must not silently hand out arbitrary shell or file
 * mutation authority. Read-only inspection stays frictionless; mutating
 * operations require an explicit approval decision unless the operator has
 * explicitly configured policy (any KONTROL_POLICY_MODE / KONTROL_POLICY_TOOL_*
 * setting takes precedence over this baseline).
 */
const SECURE_BASELINE_TOOL_RULES: Record<string, PolicyMode> = {
  bash: "ask",
  write: "ask",
  edit: "ask",
  apply_patch: "ask",
};

const CANONICAL_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "grep",
  "glob",
  "ls",
  "bash",
  "apply_patch",
]);

const KNOWN_POLICY_CONFIGURATION_KEYS = new Set([
  "KONTROL_POLICY_MODE",
  "KONTROL_POLICY_PATH_RULES",
  "KONTROL_POLICY_APPROVAL_TIMEOUT_MS",
  "KONTROL_POLICY_DIRECT_APPROVAL_TTL_MS",
  "KONTROL_POLICY_DIRECT_REATTACH_GRACE_MS",
]);

/**
 * Single canonical tool-normalization map for POLICY purposes. Every surface
 * that evaluates policy (MCP, ACP bridge, process sessions) must funnel its
 * tool name through `canonicalTool` so aliases cannot bypass a bash rule:
 *   - kontrol-shell / exec_command are shell execution -> "bash"
 *   - mutating write_stdin (nonempty input) is handled by callers passing
 *     "bash" explicitly; poll-only write_stdin stays read-only.
 */
export const CANONICAL_TOOL_ALIASES: Record<string, string> = {
  "kontrol-shell": "bash",
  "kontrol-read": "read",
  "kontrol-write": "write",
  "kontrol-edit": "edit",
  "kontrol-grep": "grep",
  "kontrol-glob": "glob",
  exec_command: "bash",
};

export function parseMode(value: string | undefined): PolicyMode | undefined {
  if (!value) return undefined;
  const v = value.toLowerCase();
  if (v === "allow" || v === "deny" || v === "ask") return v;
  return undefined;
}

export function loadPolicyConfig(env: NodeJS.ProcessEnv): PolicyConfig {
  const toolRules: Record<string, PolicyMode> = {};
  const pathRules: Array<{ pattern: string; mode: PolicyMode }> = [];

  // Structured path rules: KONTROL_POLICY_PATH_RULES='[{"pattern":"/etc/ssh/**","mode":"deny"}]'
  const pathRulesJson = env.KONTROL_POLICY_PATH_RULES;
  if (pathRulesJson) {
    try {
      const parsed = JSON.parse(pathRulesJson) as Array<{ pattern?: string; mode?: string }>;
      for (const entry of parsed) {
        const pattern = entry.pattern;
        const mode = parseMode(entry.mode);
        if (!pattern || !mode) {
          throw new Error(
            `KONTROL_POLICY_PATH_RULES: each entry needs a "pattern" and a valid "mode" (allow|deny|ask)`,
          );
        }
        pathRules.push({ pattern, mode });
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(`KONTROL_POLICY_PATH_RULES is not valid JSON: ${error.message}`);
      }
      throw error;
    }
  }

  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("KONTROL_POLICY_TOOL_")) {
      const suffix = key.slice("KONTROL_POLICY_TOOL_".length);
      const candidates = [suffix.toLowerCase(), suffix.toLowerCase().replaceAll("_", "-")];
      const tool = candidates.map(canonicalTool).find((candidate) => CANONICAL_TOOLS.has(candidate));
      if (!tool) {
        throw new Error(
          `Unknown policy tool in ${key}. Supported tools/aliases: ${Array.from(CANONICAL_TOOLS).join(", ")}, exec_command, kontrol-shell, kontrol-read, kontrol-write, kontrol-edit, kontrol-grep, kontrol-glob.`,
        );
      }
      // Configuration values are intentionally case-sensitive. A typo such as
      // "asks" or "ALLOW" must fail closed instead of silently falling back
      // to the global mode or secure baseline.
      if (value !== "allow" && value !== "ask" && value !== "deny") {
        throw new Error(`${key} must be exactly one of allow|ask|deny (got "${value ?? ""}")`);
      }
      toolRules[tool] = value;
      continue;
    }
    if (key.startsWith("KONTROL_POLICY_") && !KNOWN_POLICY_CONFIGURATION_KEYS.has(key)) {
      throw new Error(`Unknown policy configuration key: ${key}`);
    }
  }

  // Secure baseline: mutating tools gate behind `ask` unless the operator has
  // explicitly configured policy for them (explicit per-tool rules win, and an
  // explicit global KONTROL_POLICY_MODE is an operator decision that overrides
  // the baseline entirely).
  const explicitGlobalMode = parseMode(env.KONTROL_POLICY_MODE);
  if (!explicitGlobalMode) {
    for (const [tool, mode] of Object.entries(SECURE_BASELINE_TOOL_RULES)) {
      if (!toolRules[tool]) toolRules[tool] = mode;
    }
  }

  // Default mode must be parsed strictly. Silently ignoring a malformed
  // security configuration is the wrong failure mode — a typo like "asks"
  // must not fall through to a permissive default.
  const defaultMode = parseMode(env.KONTROL_POLICY_MODE ?? "allow");
  if (!defaultMode) {
    throw new Error(
      `KONTROL_POLICY_MODE must be one of allow|deny|ask (got "${env.KONTROL_POLICY_MODE}")`,
    );
  }

  return { defaultMode, toolRules, pathRules };
}

/**
 * Whether any effective policy rule can produce an `ask` outcome and
 * therefore an interactive human approval. Direct approvals exist
 * independently from ACP: an ask-capable deployment without a reviewer
 * credential can generate approval cards that no surface is authorized to
 * resolve — a deadlocked configuration. Callers gate startup on this so the
 * failure surfaces as a concrete configuration error, never as a runtime
 * approval nobody can decide.
 */
export function policyCanAsk(config: PolicyConfig): boolean {
  if (config.defaultMode === "ask") return true;
  if (Object.values(config.toolRules).some((mode) => mode === "ask")) return true;
  return config.pathRules.some((rule) => rule.mode === "ask");
}

/**
 * Minimal glob matcher supporting `*` (any chars except `/`), `**` (any chars
 * including `/`), and `?` (single char). Dev-space subsets Node's built-in
 * minimatch behavior without adding a dependency.
 */
function globMatch(path: string, pattern: string): boolean {
  const regexStr = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "<<<GLOBSTAR>>>")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".")
    .replace(/<<<GLOBSTAR>>>/g, ".*");

  const regex = new RegExp(`^${regexStr}$`);
  return regex.test(path);
}

function canonicalTool(tool: string): string {
  return CANONICAL_TOOL_ALIASES[tool] ?? tool;
}

export function createPolicyEngine(
  config: PolicyConfig,
  grantStore?: GrantStore,
  approvalRequests?: ApprovalRequestManager,
  options: { directReattachGraceMs?: number } = {},
): PolicyEngine {
  // JSON tuple keys keep identity fields unambiguous even when values contain
  // separators used by old ad hoc cache keys.
  const sessionApprovals = new Map<string, number | boolean>();
  const pendingApprovals = new Map<string, ToolApprovalRequest>();
  // approvalId -> set of currently attached LIVE waiter ids. A durable row
  // may outlive its live waiter; this map is the source of truth for
  // "is anyone actually waiting right now?" — used by diagnostics and the
  // enforcer to detect a caller_gone outcome.
  const liveWaitersByApproval = new Map<string, Set<string>>();
  const inMemoryOneShotApprovals = new Set<string>();
  const inMemoryDirectOneShotApprovals = new Set<string>();

  function directOperationIdentity(input: { principalId: string; workspaceId: string; ownerContextId: string; operationHash: string }): string {
    return JSON.stringify([input.principalId, input.workspaceId, input.ownerContextId, input.operationHash]);
  }

  function approvalIdentity(principalId: string, scope: ApprovalScope, scopeId: string, approvalKey: string): string {
    return JSON.stringify([principalId, scope, scopeId, approvalKey]);
  }

  function scopeIdFor(scope: ApprovalScope, ctx: ScopeContext): string | undefined {
    if (scope === "workspace") return ctx.workspaceId;
    if (scope === "work_session") return ctx.workSessionId ?? ctx.workspaceId;
    return undefined;
  }

  function evaluate(
    tool: string,
    path: PolicyInputPath | undefined,
    _workspaceId: string,
  ): PolicyDecision {
    const canon = canonicalTool(tool);

    // Path rules first. A path can be matched in either its workspace-relative
    // or canonical absolute form. Resolve the most-specific matching rule
    // rather than trusting configuration order; ties retain declaration order
    // for deterministic operator control.
    if (path) {
      const candidates = pathCandidates(path);
      let best: { index: number; specificity: number; pattern: string; mode: PolicyMode } | undefined;
      for (const [index, rule] of config.pathRules.entries()) {
        if (!candidates.some((candidate) => globMatch(candidate, rule.pattern))) continue;
        const specificity = pathRuleSpecificity(rule.pattern);
        if (!best || specificity > best.specificity) {
          best = { index, specificity, pattern: rule.pattern, mode: rule.mode };
        }
      }
      if (best) {
        return {
          mode: best.mode,
          approvalKey: `path:${best.pattern}`,
          source: "path",
          matchedPattern: best.pattern,
        };
      }
    }

    // Tool rules.
    const toolMode = config.toolRules[canon];
    if (toolMode) {
      return {
        mode: toolMode,
        approvalKey: `tool:${canon}`,
        source: "tool",
        matchedPattern: canon,
      };
    }

    return {
      mode: config.defaultMode,
      approvalKey: `default:${canon}`,
      source: "default",
      matchedPattern: undefined,
    };
  }

  function isApproved(principalId: string, key: string, ctx: ScopeContext): boolean {
    const wsId = ctx.workspaceId;
    const wsKey = approvalIdentity(principalId, "workspace", wsId, key);
    if (grantStore ? grantStore.hasEffective(principalId, "workspace", wsId, key) : sessionApprovalEffective(sessionApprovals.get(wsKey))) return true;
    if (ctx.workSessionId) {
      const wsKey2 = approvalIdentity(principalId, "work_session", ctx.workSessionId, key);
      if (grantStore ? grantStore.hasEffective(principalId, "work_session", ctx.workSessionId, key) : sessionApprovalEffective(sessionApprovals.get(wsKey2))) return true;
    }
    return false;
  }

  /** K-008: in-memory approval entries can carry an expiry epoch (number) or
   * be unbounded (true). An elapsed entry is not effective. */
  function sessionApprovalEffective(entry: number | boolean | undefined): boolean {
    if (entry === undefined) return false;
    if (entry === true) return true;
    return typeof entry === "number" && entry > Date.now();
  }

  function toToolApprovalRequest(request: ApprovalRequest): ToolApprovalRequest {
    return {
      id: request.approvalId,
      principalId: request.principalId ?? "",
      workspaceId: brandWorkspaceId(request.workspaceSessionId),
      workSessionId: request.workSessionId ? brandWorkSessionId(request.workSessionId) : undefined,
      ownerContextId: request.ownerContextId,
      runId: request.runId,
      agentId: request.agentId,
      approvalKey: request.approvalKey,
      operationHash: request.operationHash,
      commandDigest: request.commandDigest,
      mcpSessionId: request.mcpSessionId,
      mcpRequestId: request.mcpRequestId,
      waiterKey: request.waiterKey,
      liveWaiterId: request.liveWaiterId,
      origin: request.origin,
      conversationId: request.conversationId,
      orphanedAt: request.orphanedAt,
      reattachDeadline: request.reattachDeadline,
      options: request.options,
      tool: request.tool ?? "",
      path: request.path,
      command: request.command,
      requestedAt: request.createdAt,
      expiresAt: request.expiresAt,
    };
  }

  function findDurablePending(
    matches: (request: ToolApprovalRequest) => boolean,
    workspaceId?: WorkspaceId,
  ): ToolApprovalRequest | undefined {
    // Durable status is authoritative: listPending expires elapsed approvals
    // before returning rows. Expired approvals are never reusable, even if an
    // in-memory copy survives.
    if (approvalRequests) {
      const durable = approvalRequests.listPending(workspaceId)
        .filter((request) => request.kind === "tool")
        .map(toToolApprovalRequest)
        .find(matches);
      if (durable) return pendingApprovals.get(durable.id) ?? durable;
      // No durable match: any in-memory entry with the same identity is stale
      // (expired/resolved) and must not authorize a retry.
      return undefined;
    }
    return Array.from(pendingApprovals.values()).find(matches);
  }

  function findPending(
    principalId: string,
    key: string,
    ctx: ScopeContext,
  ): ToolApprovalRequest | undefined {
    const matches = (request: ToolApprovalRequest) => request.principalId === principalId
      && request.workspaceId === ctx.workspaceId
      && request.workSessionId === ctx.workSessionId
      && request.approvalKey === key;
    return findDurablePending(matches, ctx.workspaceId);
  }

  /**
   * P0.4 dedup by row key: the durable approval row is keyed by the full
   * canonical operation fingerprint. Two invocations with the same row key
   * are retries of the SAME exact operation; different row keys always
   * create independent rows. Returns the row currently in memory, or
   * looks it up in the durable approval store when one is configured.
   */
  function findPendingByKey(rowKey: string): ToolApprovalRequest | undefined {
    return findDurablePending((request) => request.waiterKey === rowKey);
  }

  function detachLiveWaiter(approvalId: string, liveWaiterId: string): void {
    const set = liveWaitersByApproval.get(approvalId);
    if (!set) return;
    set.delete(liveWaiterId);
    if (set.size === 0) liveWaitersByApproval.delete(approvalId);
    approvalRequests?.detachLiveWaiter(approvalId, liveWaiterId);
  }

  function reattachLiveWaiter(approvalId: string, liveWaiterId: string): void {
    let set = liveWaitersByApproval.get(approvalId);
    if (!set) {
      set = new Set();
      liveWaitersByApproval.set(approvalId, set);
    }
    set.add(liveWaiterId);
    approvalRequests?.reattachLiveWaiter(approvalId, liveWaiterId);
  }

  function touchPending(approvalId: string): void {
    // A matching direct retry is evidence the operation is still owned by a
    // live host, so refresh its bounded reattachment window. This is a
    // liveness touch, not an orphan event: the row keeps pending_human_approval
    // semantics and its human approval TTL is unchanged.
    const pending = pendingApprovals.get(approvalId);
    if (pending && !pending.workSessionId && pending.origin !== "work_session") {
      const now = new Date().toISOString();
      pending.reattachDeadline = new Date(Date.parse(now) + (options.directReattachGraceMs ?? DEFAULT_DIRECT_APPROVAL_REATTACH_GRACE_MS)).toISOString();
    }
    approvalRequests?.touchDirectApproval(approvalId);
  }

  function getLiveWaiterState(approvalId: string, liveWaiterId: string): LiveWaiterState | undefined {
    const set = liveWaitersByApproval.get(approvalId);
    if (!set) return undefined;
    return set.has(liveWaiterId) ? "live" : "dead";
  }

  function countLiveWaiters(approvalId: string): number {
    return liveWaitersByApproval.get(approvalId)?.size ?? 0;
  }

  function recordApproval(
    principalId: string,
    key: string,
    scope: ApprovalScope,
    ctx: ScopeContext,
    reviewerId?: string,
    /** K-008: bounded hours for a workspace-scope grant (1..720). */
    grantTtlHours?: number,
  ): void {
    if (scope === "once") return; // no caching, each call needs approval
    const scopeId = scopeIdFor(scope, ctx);
    // A work-session grant without a work session would be durable under the
    // workspace ID but never readable as a work-session grant. Do not offer or
    // persist a grant with that ambiguous lifetime.
    if (!scopeId || (scope === "work_session" && !ctx.workSessionId)) return;
    // K-008: bounded workspace grants carry an explicit expiry so ordinary
    // editing can proceed without per-edit approval while the authorization
    // window stays bounded and revocable.
    const expiresAt = scope === "workspace" && grantTtlHours !== undefined
      ? new Date(Date.now() + grantTtlHours * 60 * 60_000).toISOString()
      : undefined;
    sessionApprovals.set(
      approvalIdentity(principalId, scope, scopeId, key),
      expiresAt ? Date.parse(expiresAt) : true,
    );

    if (grantStore && !grantStore.hasEffective(principalId, scope, scopeId, key)) {
      const now = new Date().toISOString();
      grantStore.insert({
        id: `grant_${randomUUID()}`,
        principalId,
        scope,
        scopeId,
        approvalKey: key,
        createdAt: now,
        expiresAt,
        reviewerId,
      });
    }
  }

  function getPendingApprovals(workspaceId?: string): ToolApprovalRequest[] {
    if (approvalRequests) {
      return approvalRequests
        .listPending(workspaceId)
        .filter((request) => request.kind === "tool")
        .map((request) => ({
          id: request.approvalId,
          principalId: request.principalId ?? "",
          workspaceId: brandWorkspaceId(request.workspaceSessionId),
          workSessionId: request.workSessionId ? brandWorkSessionId(request.workSessionId) : undefined,
          ownerContextId: request.ownerContextId,
          runId: request.runId,
          agentId: request.agentId,
          approvalKey: request.approvalKey,
          operationHash: request.operationHash,
          commandDigest: request.commandDigest,
          mcpSessionId: request.mcpSessionId,
          mcpRequestId: request.mcpRequestId,
          waiterKey: request.waiterKey,
          liveWaiterId: request.liveWaiterId,
          origin: request.origin,
          conversationId: request.conversationId,
          orphanedAt: request.orphanedAt,
          reattachDeadline: request.reattachDeadline,
          tool: request.tool ?? "",
          path: request.path,
          command: request.command,
          options: request.options,
          requestedAt: request.createdAt,
          expiresAt: request.expiresAt,
        }));
    }
    // C.6: a stale or expired approval is never actionable, on either store
    // path. The durable manager enforces this in SQL; the in-memory path
    // applies the same rule here so an elapsed row cannot be listed, reused,
    // or decided.
    const nowMs = Date.now();
    const all = Array.from(pendingApprovals.values())
      .filter((request) => !request.expiresAt || Date.parse(request.expiresAt) > nowMs);
    return workspaceId ? all.filter((r) => r.workspaceId === workspaceId) : all;
  }

  function clearPending(approvalId: string): void {
    pendingApprovals.delete(approvalId);
    liveWaitersByApproval.delete(approvalId);
  }

  function resolvePending(
    approvalId: string,
    status: "approved" | "denied" | "expired" | "cancelled",
    reason?: string,
    resolution: { scope?: ApprovalScope; optionId?: string; credentialGeneration?: number } = {},
  ): void {
    const pending = pendingApprovals.get(approvalId);
    const durable = approvalRequests?.get(approvalId);
    const waiterKey = pending?.waiterKey ?? durable?.waiterKey;
    if (status === "approved" && resolution.scope === "once" && waiterKey && !approvalRequests) {
      inMemoryOneShotApprovals.add(waiterKey);
    }
    if (status === "approved" && resolution.scope === "once" && !approvalRequests
      && pending?.origin === "direct_mcp" && !pending.workSessionId && pending.ownerContextId && pending.operationHash) {
      inMemoryDirectOneShotApprovals.add(directOperationIdentity({
        principalId: pending.principalId,
        workspaceId: pending.workspaceId,
        ownerContextId: pending.ownerContextId,
        operationHash: pending.operationHash,
      }));
    }
    pendingApprovals.delete(approvalId);
    // Remove the operation from the pending lookup, but retain the attached
    // live-waiter set until each waiter observes the decision and detaches in
    // the enforcer's finally block. Otherwise getLiveWaiterState() would
    // misclassify a healthy blocked worker as caller_gone immediately after a
    // reviewer resolves its approval.
    if (approvalRequests) approvalRequests.resolve(approvalId, {
      status,
      reason,
      optionId: resolution.optionId,
      effect: resolution.optionId
        ? status === "approved" ? "approve" : status === "denied" ? "deny" : undefined
        : undefined,
      scope: resolution.scope,
      credentialGeneration: resolution.credentialGeneration,
    });
  }

  function consumeApprovedOperation(waiterKey: string, authority: ApprovedOperationAuthority): boolean {
    if (approvalRequests?.consumeApprovedOperation(waiterKey, authority)) return true;
    if (!approvalRequests && inMemoryOneShotApprovals.has(waiterKey)) {
      // K-REV-028B: the in-memory twin is scoped to exactly the waiter key
      // minted under this process's own canonical operation hash, which
      // already binds principal + owner context. No cross-identity adoption.
      inMemoryOneShotApprovals.delete(waiterKey);
      return true;
    }
    return false;
  }

  function consumeApprovedDirectOperation(input: { principalId: string; workspaceId: WorkspaceId; ownerContextId: string; operationHash: string }): boolean {
    if (approvalRequests?.consumeApprovedDirectOperation({
      principalId: input.principalId,
      workspaceSessionId: input.workspaceId,
      ownerContextId: input.ownerContextId,
      operationHash: input.operationHash,
    })) return true;
    const identity = directOperationIdentity(input);
    if (!approvalRequests && inMemoryDirectOneShotApprovals.has(identity)) {
      inMemoryDirectOneShotApprovals.delete(identity);
      return true;
    }
    return false;
  }

  /**
   * Explicit operation-resume identity: the retrying caller echoes the
   * approval id from its approval_required card plus the operation content.
   * Every content field must match the durable row exactly; otherwise the
   * resume is rejected and the retry fingerprints as a fresh operation.
   * The row's own waiterKey is the authoritative identity — this function
   * only recovers it, it never grants anything.
   */
  function inspectResumeOperation(approvalId: string, content: OperationResumeContent): ResumeOperationInspection {
    const durable = approvalRequests?.get(approvalId)
      ?? Array.from(pendingApprovals.values()).find((request) => request.id === approvalId);
    if (!durable) return { kind: "invalid" };
    const durableWorkspaceId = "workspaceSessionId" in durable ? durable.workspaceSessionId : durable.workspaceId;
    if (durable.principalId !== content.principalId) return { kind: "invalid" };
    if (durableWorkspaceId !== content.workspaceId) return { kind: "invalid" };
    if ((durable.workSessionId ?? undefined) !== (content.workSessionId ?? undefined)) return { kind: "invalid" };
    if ((durable.ownerContextId ?? undefined) !== (content.ownerContextId ?? undefined)) return { kind: "invalid" };
    if ((durable.tool ?? "") !== content.tool) return { kind: "invalid" };
    if (durable.approvalKey !== content.approvalKey) return { kind: "invalid" };
    if ((durable.path ?? undefined) !== (content.path ?? undefined)) return { kind: "invalid" };
    if (!durable.operationHash || durable.operationHash !== content.operationHash) return { kind: "invalid" };
    if (!durable.commandDigest || durable.commandDigest !== content.commandDigest) return { kind: "invalid" };
    // K-REV-028A: credential-lifetime fencing against the REQUESTER fence
    // recorded when the row was created. A caller whose credential was
    // rotated/revoked since creation presents a different generation and
    // can never resume. Rows created before the fence (undefined) are not
    // rejected by generation alone — the content equality checks above bind.
    if (durable.requesterCredentialGeneration !== undefined
      && content.continuityCredentialGeneration !== durable.requesterCredentialGeneration) {
      return { kind: "invalid" };
    }
    if ("status" in durable) {
      if ("consumedAt" in durable && Boolean(durable.consumedAt)) {
        return { kind: "consumed" };
      }
      if (durable.status === "expired") {
        return { kind: "expired" };
      }
      if (durable.status === "denied" || durable.status === "cancelled") {
        return { kind: "denied" };
      }
    }
    if (!durable.waiterKey) return { kind: "invalid" };
    return { kind: "resumable", waiterKey: durable.waiterKey };
  }

  function resumeOperation(approvalId: string, content: OperationResumeContent): string | undefined {
    const inspected = inspectResumeOperation(approvalId, content);
    return inspected.kind === "resumable" ? inspected.waiterKey : undefined;
  }

  function addPending(request: ToolApprovalRequest): void {
    const commandTelemetry = request.command === undefined ? undefined : shellTelemetrySync(request.command);
    const safeRequest = {
      ...request,
      command: commandTelemetry?.commandPreview,
      commandDigest: request.commandDigest ?? commandTelemetry?.commandHash,
      // P0: the persisted command is a redacted PREVIEW. The approval card
      // must say so: the full length and digest let the UI show truncation
      // prominently instead of presenting an incomplete command as complete.
      commandLength: commandTelemetry?.commandLength,
    };
    pendingApprovals.set(safeRequest.id, safeRequest);
    if (safeRequest.liveWaiterId) {
      let set = liveWaitersByApproval.get(safeRequest.id);
      if (!set) {
        set = new Set();
        liveWaitersByApproval.set(safeRequest.id, set);
      }
      set.add(safeRequest.liveWaiterId);
    }
    if (approvalRequests) {
      approvalRequests.create({
        approvalId: safeRequest.id,
        kind: "tool",
        workspaceSessionId: safeRequest.workspaceId,
        workSessionId: safeRequest.workSessionId,
        ownerContextId: safeRequest.ownerContextId,
        runId: safeRequest.runId,
        agentId: safeRequest.agentId,
        approvalKey: safeRequest.approvalKey,
        operationHash: safeRequest.operationHash,
        commandDigest: safeRequest.commandDigest,
        mcpSessionId: safeRequest.mcpSessionId,
        mcpRequestId: safeRequest.mcpRequestId,
        waiterKey: safeRequest.waiterKey,
        liveWaiterId: safeRequest.liveWaiterId,
        principalId: safeRequest.principalId,
        origin: safeRequest.origin,
        conversationId: safeRequest.conversationId,
        orphanedAt: safeRequest.orphanedAt,
        reattachDeadline: safeRequest.reattachDeadline,
        requesterCredentialGeneration: safeRequest.requesterCredentialGeneration,
        title: `Approve ${safeRequest.tool}`,
        tool: safeRequest.tool,
        path: safeRequest.path,
        command: safeRequest.command,
        // P1.10: server-created options are authoritative. They travel in
        // the durable row so a rehydrated client (via list_pending_approvals)
        // never has to invent scopes. Approve Session only appears when
        // there is an actual work session to attach it to.
        options: request.options ?? [
          { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
          ...(safeRequest.workSessionId ? [{ id: "approve_session", label: "Approve Session", effect: "approve" as const, scope: "work_session" as const }] : []),
          { id: "approve_workspace", label: "Approve Workspace", effect: "approve" as const, scope: "workspace" as const },
          { id: "deny", label: "Deny", effect: "deny" },
        ],
        expiresAt: request.expiresAt,
      });
    }
  }

  function revokeScope(scope: ApprovalScope, scopeId: string): void {
    for (const key of sessionApprovals.keys()) {
      const identity = JSON.parse(key) as [string, ApprovalScope, string, string];
      if (identity[1] === scope && identity[2] === scopeId) {
        sessionApprovals.delete(key);
      }
    }
    grantStore?.revokeForScope(scope, scopeId);
  }

  function revokeGrant(grantId: string): void {
    const grant = grantStore?.getEffective(grantId);
    grantStore?.revokeGrant(grantId);
    if (grant) {
      const key = approvalIdentity(grant.principalId, grant.scope, grant.scopeId, grant.approvalKey);
      sessionApprovals.delete(key);
    }
  }

  function listGrants(scope?: ApprovalScope, scopeId?: string): GrantRecord[] {
    const grants = grantStore?.listEffective() ?? [];
    return grants.filter((grant) => (!scope || grant.scope === scope) && (!scopeId || grant.scopeId === scopeId));
  }

  function listGrantsForWorkspace(workspaceSessionId: string, afterId?: string, limit = 100, ownerContextId?: string, ownerPrincipalId?: string): EffectiveGrantPage {
    if (!grantStore) return { grants: [] };
    const boundedLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(200, limit)) : 100;
    return grantStore.listEffectiveForWorkspace(workspaceSessionId, afterId, boundedLimit, ownerContextId, ownerPrincipalId);
  }

  return {
    evaluate,
    isApproved,
    recordApproval,
    getPendingApprovals,
    findPending,
    findPendingByKey,
    detachLiveWaiter,
    reattachLiveWaiter,
    touchPending,
    getLiveWaiterState,
    countLiveWaiters,
    consumeApprovedOperation,
    consumeApprovedDirectOperation,
    resumeOperation,
    inspectResumeOperation,
    clearPending,
    resolvePending,
    addPending,
    revokeScope,
    revokeGrant,
    listGrants,
    listGrantsForWorkspace,
  };
}

function pathCandidates(path: PolicyInputPath): string[] {
  if (typeof path === "string") return [normalizePolicyPath(path)];
  return [normalizePolicyPath(path.relativePath), normalizePolicyPath(path.absolutePath)];
}

function normalizePolicyPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function pathRuleSpecificity(pattern: string): number {
  // Literal characters carry more specificity than wildcard characters. This
  // makes `src/private/**` win over `src/**`, independent of declaration order.
  return pattern.replace(/[?*]/g, "").length;
}
