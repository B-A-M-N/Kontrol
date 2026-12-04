import { createHash, randomUUID } from "node:crypto";
import type { WorkSessionId, WorkspaceId } from "./branded.js";
import type { PolicyEngine, PolicyDecision, ApprovalScope, PolicyInputPath } from "./policy.js";
import { CANONICAL_TOOL_ALIASES } from "./policy.js";
import type { EventStore } from "./event-log.js";
import { shellTelemetrySync } from "./redaction.js";

/**
 * "peer" is a separately-authenticated integration identity. It carries NO
 * reviewer or worker authority: every authorization decision keys off
 * === "reviewer" / === "worker", so a peer always lands in the unprivileged
 * client-like denial paths. Never add "peer" to reviewer allowlists.
 */
export type PrincipalRole = "reviewer" | "worker" | "client" | "peer";

export interface PolicyInvocation {
  principalId: string;
  principalRole: PrincipalRole;
  workspaceId: WorkspaceId;
  workSessionId?: WorkSessionId;
  ownerContextId?: string;
  runId?: string;
  tool: string;
  path?: PolicyInputPath;
  /** All affected paths for a multi-file action such as apply_patch. */
  paths?: PolicyInputPath[];
  command?: string;
  /** Complete canonical tool arguments, used only to bind retry identity. */
  operationContent?: unknown;
  /** Abort when the originating MCP/ACP request genuinely disappears. */
  signal?: AbortSignal;
  /** Suspend the request's execution lease while a human approval is pending. */
  onPolicyWaitStart?: (context: PolicyWaitContext) => void | Promise<void>;
  /** Resume the request's execution lease after the approval decision. */
  onPolicyWaitEnd?: (context: PolicyWaitContext & { outcome: PolicyWaitOutcome }) => void | Promise<void>;
  /** Direct MCP calls return an approval card immediately; ACP remains blocking. */
  blockingApproval?: boolean;
  /** Trusted upstream correlation, when supplied by the MCP host. */
  conversationId?: string;
  /** Explicit opaque operation-resume identity. A caller retrying an
   *  approval_required result echoes the approvalId it was shown plus the
   *  operation content; matching content adopts the original durable
   *  operation identity even when the conversation/session correlation
   *  changed across a reconnect. */
  approvalResumeId?: string;
  /** Stable trusted client/conversation identity. Generic clientInfo fallback
   *  is deliberately excluded so unrelated transports cannot coalesce. */
  approvalCorrelationId?: string;
  /** K-REV-028A: server-verified credential-rotation fence. Present on the
   *  invocation and in every consumption/resume authority check so a rotated
   *  or revoked credential can never recover a prior approval. */
  continuityCredentialGeneration?: number;
  /**
   * Identity of the originating live invocation. These IDs are retained for
   * cancellation/telemetry; durable approval deduplication uses the canonical
   * operation fingerprint in waiterKey so reconnects can reattach.
   */
  mcpSessionId?: string;
  mcpRequestId?: string;
}

export type PolicyWaitOutcome = "approved" | "denied" | "timed_out" | "cancelled" | "caller_gone";

export interface PolicyWaitContext {
  approvalId: string;
  approvalKey: string;
  waiterKey: string;
  /** Identifier of the LIVE waiter; equal to mcpRequestId (or a synthetic
   *  nonce when there is no MCP request id). Cancelled or detached waiters
   *  must not resume even when the durable approval row later resolves. */
  liveWaiterId: string;
  principalId: string;
  workspaceId: string;
  workSessionId?: string;
  tool: string;
  path?: string;
  command?: string;
  mcpSessionId?: string;
  mcpRequestId?: string;
  coalesced: boolean;
  conversationId?: string;
}

/**
 * Canonical ACP tool names map onto the same policy keys as the MCP tools.
 * If ACP `kontrol-write` is gated as `write`, then the MCP `write` tool is
 * gated by the exact same rule. Delegates to the single canonical map in
 * policy.ts so MCP/ACP/process-session surfaces can never diverge.
 */
export const ACP_TOOL_POLICY_NAMES: Record<string, string> = CANONICAL_TOOL_ALIASES;

export function canonicalToolName(tool: string): string {
  return CANONICAL_TOOL_ALIASES[tool] ?? tool;
}

function policyPathLabel(path: PolicyInputPath | undefined): string | undefined {
  if (path === undefined) return undefined;
  return typeof path === "string" ? path : path.relativePath;
}

export interface PolicyApprovalEventPayload {
  approvalId: string;
  workspaceId: string;
  workSessionId?: string;
  runId?: string;
  principalId: string;
  tool: string;
  path?: string;
  command?: string;
  approvalKey: string;
  approvalKeyType: PolicyDecision["source"];
  matchedPattern?: string;
  origin?: "direct_mcp" | "work_session";
  conversationId?: string;
  ownerContextId?: string;
  requestedAt?: string;
  expiresAt?: string;
  /**
   * Authoritative server-created approval options. Rehydrating clients (e.g.
   * via list_pending_approvals) must always reconcile with these, never
   * invent their own. Approve Once / Session / Workspace are determined
   * by the presence of workSessionId; Deny is always offered.
   */
  options: Array<{
    id: string;
    label: string;
    effect: "approve" | "deny";
    scope?: ApprovalScope;
  }>;
}

export interface PolicyEnforcer {
  /**
   * Evaluate the policy for an invocation. Returns:
   *   - { allowed: true }                       if allow / already-approved
   *   - { allowed: false, decision }            if deny
   *   - { allowed: false, decision, blocked }   if ask & waiting on a human
   *
   * When `ask`, emits `policy.approval_requested`. Direct MCP calls return a
   * retryable approval card; controlled work-session calls can block on
   * `policy.approval.provided` for up to `timeoutMs`. The approval decision's
   * scope is recorded via `recordApproval` using the canonical approval key.
   *
   * Two-phase admission (P0.1): the caller is expected to release execution
   * capacity inside `onPolicyWaitStart` and reacquire it inside `onPolicyWaitEnd`
   * when the outcome is `approved`. The policy enforcer never holds execution
   * capacity for the blocked request — it only holds the in-memory waiter.
   *
   * Direct MCP calls return a durable operation card immediately and do not
   * hold the HTTP request open. ACP/work-session calls may retain blocking
   * semantics. Cancelling a blocking waiter releases only the live waiter;
   * the durable operation remains available during its bounded grace period.
   */
  enforce(inv: PolicyInvocation): Promise<{
    allowed: boolean;
    decision: PolicyDecision;
    outcome?: PolicyWaitOutcome;
    approvalRequired?: boolean;
    approvalId?: string;
  }>;
}

/**
 * Build the stable identity of the durable approval row for an invocation.
 * Reconnects may change MCP request IDs, so the durable operation fingerprint
 * never uses a request ID. A trusted upstream identity (OAuth client,
 * instance, or conversation) may bridge a reconnect; without one, the MCP
 * session remains the narrowest safe retry boundary for isolated transports.
 */
function canonicalOperationValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalOperationValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !["approvalResumeId", "instructionContentHash", "clientMutationId"].includes(key))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => [key, canonicalOperationValue(entry)]));
  }
  return value;
}

function canonicalOperationValueSet(inv: PolicyInvocation, approvalKey: string, path: PolicyInputPath | undefined) {
  return {
    principalId: inv.principalId,
    workspaceId: inv.workspaceId,
    workSessionId: inv.workSessionId ?? "",
    correlation: inv.approvalCorrelationId ?? "",
    tool: canonicalToolName(inv.tool),
    approvalKey,
    path: policyPathLabel(path) ?? "",
    paths: inv.paths?.map(policyPathLabel) ?? [],
    command: inv.command ?? "",
    content: canonicalOperationValue(inv.operationContent ?? null),
  };
}

/**
 * K-REV-028B: AUTHORITY operation identity — binds the server-verified
 * continuity subject (ownerContextId) on top of the canonical operation.
 * Stored on durable rows and revalidated at every consumption/resume so a
 * different caller can never implicitly consume another caller's approval,
 * even with an identical operation.
 */
function canonicalOperationHash(inv: PolicyInvocation, approvalKey: string, path: PolicyInputPath | undefined): string {
  const operation = JSON.stringify({
    ...canonicalOperationValueSet(inv, approvalKey, path),
    // The continuity subject is authorization, not correlation. A caller
    // carrying a different verified owner context (or none, i.e. plain
    // transport identity) computes a different authority identity.
    ownerContextId: inv.ownerContextId ?? "",
  });
  return createHash("sha256").update(operation).digest("hex");
}

/**
 * K-REV-028B: COALESCENCE identity — deliberately EXCLUDES the continuity
 * subject. Used only to dedup PENDING approval rows across transport
 * replacement (one card per exact operation; P0.4). It never authorizes
 * consumption: consuming an approved row requires the authority hash plus
 * the row-level authority revalidation in consumeApprovedOperation.
 */
function canonicalCoalesceHash(inv: PolicyInvocation, approvalKey: string, path: PolicyInputPath | undefined): string {
  const operation = JSON.stringify(canonicalOperationValueSet(inv, approvalKey, path));
  return createHash("sha256").update(operation).digest("hex");
}

function approvalRowKey(inv: PolicyInvocation, _approvalKey: string, coalesceHash: string): string {
  // K-REV-028B: the waiter key is the COALESCENCE identity (P0.4 dedup across
  // transport replacement), not the authorization identity. Consuming the
  // approved row revalidates the caller's authority against the row's stored
  // ownerContextId + authority operationHash, so a waiter key never acts as a
  // bearer credential. Never key durable approval identity on a disposable
  // MCP session or request ID.
  return inv.mcpSessionId || inv.mcpRequestId
    ? `operation:${coalesceHash}`
    : `legacy:${coalesceHash}:${randomUUID()}`;
}

export function createPolicyEnforcer(
  policy: PolicyEngine,
  eventStore: EventStore,
  opts: { timeoutMs?: number; directApprovalTtlMs?: number } = {},
): PolicyEnforcer {
  // Blocking approvals are intentionally long-lived. The server supplies a
  // deployment backstop, while the originating request signal cancels a
  // waiter when its caller actually disconnects. A direct (non-blocking)
  // approval is decidable for its own human TTL, supplied by the same config
  // the durable approval store uses so both sides agree.
  const timeoutMs = opts.timeoutMs ?? 24 * 60 * 60_000;
  const directApprovalTtlMs = opts.directApprovalTtlMs ?? 10 * 60_000;

  return {
    async enforce(inv: PolicyInvocation): Promise<{ allowed: boolean; decision: PolicyDecision; outcome?: PolicyWaitOutcome }> {
      const canonical = canonicalToolName(inv.tool);
      const paths = inv.paths && inv.paths.length > 0 ? inv.paths : [inv.path];
      const decisions = paths.map((path) => ({
        path,
        decision: policy.evaluate(canonical, path, inv.workspaceId),
      }));

      // Preflight every affected path before asking for any approval. A later
      // denied path must not leave an earlier path's approval request hanging.
      const denied = decisions.find((entry) => entry.decision.mode === "deny");
      if (denied) return { allowed: false, decision: denied.decision };

      let firstDecision = decisions[0]?.decision;
      let lastOutcome: PolicyWaitOutcome | undefined;
      for (const entry of decisions) {
        firstDecision ??= entry.decision;
        if (entry.decision.mode === "allow") continue;

        // mode === "ask": check for an existing scoped approval.
        const already = policy.isApproved(inv.principalId, entry.decision.approvalKey!, {
          workspaceId: inv.workspaceId,
          workSessionId: inv.workSessionId,
        });
        if (already) continue;

        const result = await waitForApproval(entry.decision, entry.path);
        if (!result.allowed) return result;
        lastOutcome = result.outcome;
      }

      return { allowed: true, decision: firstDecision!, outcome: lastOutcome };

      async function waitForApproval(
        decision: PolicyDecision,
        path: PolicyInputPath | undefined,
      ): Promise<{ allowed: boolean; decision: PolicyDecision; outcome?: PolicyWaitOutcome; approvalRequired?: boolean; approvalId?: string }> {
        const approvalKey = decision.approvalKey!;
        // K-REV-028B: two identities. operationHash binds the continuity
        // subject (authority: storage + consumption revalidation);
        // coalesceHash excludes it (pending-row dedup across transports).
        const operationHash = canonicalOperationHash(inv, approvalKey, path);
        const coalesceHash = canonicalCoalesceHash(inv, approvalKey, path);
        const commandDigest = shellTelemetrySync(inv.command ?? "").commandHash;
        // K-O28-006: Distinguish explicit resume attempts from new operation
        // requests. A consumed, expired, denied, or mismatched explicit resume
        // token MUST be rejected directly rather than silently creating a new
        // approval request.
        let resumedKey: string | undefined;
        if (inv.approvalResumeId) {
          const resumeContent = {
            principalId: inv.principalId,
            workspaceId: inv.workspaceId,
            workSessionId: inv.workSessionId,
            ownerContextId: inv.ownerContextId,
            tool: canonical,
            approvalKey,
            path: policyPathLabel(path),
            commandDigest,
            operationHash,
            continuityCredentialGeneration: inv.continuityCredentialGeneration,
          };
          if (policy.inspectResumeOperation) {
            const inspected = policy.inspectResumeOperation(inv.approvalResumeId, resumeContent);
            if (inspected.kind === "consumed") {
              return {
                allowed: false,
                decision: {
                  ...decision,
                  mode: "deny",
                  reason: "approval_already_consumed: approval token has already been consumed; submit a new request without approvalResumeId if a new operation is intended.",
                },
                outcome: "denied",
              };
            }
            if (inspected.kind === "expired") {
              return {
                allowed: false,
                decision: {
                  ...decision,
                  mode: "deny",
                  reason: "approval_expired: approval token has expired; submit a new request without approvalResumeId.",
                },
                outcome: "denied",
              };
            }
            if (inspected.kind === "denied") {
              return {
                allowed: false,
                decision: {
                  ...decision,
                  mode: "deny",
                  reason: "approval_denied: approval token was denied.",
                },
                outcome: "denied",
              };
            }
            if (inspected.kind === "invalid") {
              return {
                allowed: false,
                decision: {
                  ...decision,
                  mode: "deny",
                  reason: "approval_resume_rejected: approvalResumeId is unknown or does not match this operation and authority.",
                },
                outcome: "denied",
              };
            }
            resumedKey = inspected.waiterKey;
          } else {
            resumedKey = policy.resumeOperation(inv.approvalResumeId, resumeContent);
            if (!resumedKey) {
              return {
                allowed: false,
                decision: {
                  ...decision,
                  mode: "deny",
                  reason: "approval_resume_rejected: approvalResumeId is unknown or does not match this operation and authority.",
                },
                outcome: "denied",
              };
            }
          }
        }
        const rowKey = resumedKey ?? approvalRowKey(inv, approvalKey, coalesceHash);

        // P0.4 dedup: the durable operation fingerprint intentionally ignores
        // transient transport/request IDs, so a retry from a new MCP session
        // finds the same pending or approved operation. K-REV-028B: implicit
        // consumption revalidates the FULL continuity authority (principal +
        // owner context + credential lifetime) against the durable row — the
        // row key alone is never bearer authorization.
        const existing = policy.findPendingByKey(rowKey);
        if (
          !existing
          && policy.consumeApprovedOperation(rowKey, {
            principalId: inv.principalId,
            workspaceId: inv.workspaceId,
            workSessionId: inv.workSessionId,
            ownerContextId: inv.ownerContextId,
            operationHash,
            credentialGeneration: inv.continuityCredentialGeneration,
          })
        ) {
          return { allowed: true, decision, outcome: "approved" };
        }
        if (!existing && !inv.approvalResumeId && inv.blockingApproval === false
          && !inv.workSessionId && inv.ownerContextId
          && policy.consumeApprovedDirectOperation({
            principalId: inv.principalId,
            workspaceId: inv.workspaceId,
            ownerContextId: inv.ownerContextId,
            operationHash,
          })) {
          return { allowed: true, decision, outcome: "approved" };
        }
        const approvalId = existing?.id ?? `pol_${randomUUID()}`;
        const isCoalesced = Boolean(existing);
        const liveWaiterId = inv.mcpRequestId ?? `synthetic_${randomUUID()}`;
        const policyPath = policyPathLabel(path);
        const waitContext: PolicyWaitContext = {
          approvalId,
          approvalKey,
          waiterKey: rowKey,
          liveWaiterId,
          principalId: inv.principalId,
          workspaceId: inv.workspaceId,
          workSessionId: inv.workSessionId,
          tool: canonical,
          path: policyPath,
          command: inv.command === undefined ? undefined : shellTelemetrySync(inv.command).commandPreview,
          mcpSessionId: inv.mcpSessionId,
          mcpRequestId: inv.mcpRequestId,
          coalesced: isCoalesced,
          conversationId: inv.conversationId,
        };

        const blocking = inv.blockingApproval !== false;

        // A matching direct retry is evidence that the operation is still
        // owned by a live host. Refresh only its short reattachment grace;
        // the human approval TTL remains unchanged.
        if (existing && !blocking) policy.touchPending(existing.id);

        // P0.1: signal the caller to release execution weight BEFORE we
        // commit any durable state, so an aborted request never leaves an
        // immortal capacity reservation on the live invoker.
        if (inv.signal?.aborted) {
          return { allowed: false, decision, outcome: "cancelled" };
        }
        if (blocking) await inv.onPolicyWaitStart?.(waitContext);

        let requestAfterSeq = 0;
        if (!existing) {
          const requestedAt = new Date().toISOString();
          const expiresAt = Number.isFinite(timeoutMs)
            ? new Date(Date.now() + (inv.blockingApproval === false ? Math.min(timeoutMs, directApprovalTtlMs) : timeoutMs)).toISOString()
            : undefined;
          const options: PolicyApprovalEventPayload["options"] = [
            { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
            ...(inv.workSessionId ? [{ id: "approve_session", label: "Approve Session", effect: "approve" as const, scope: "work_session" as const }] : []),
            ...(!inv.workSessionId && !/^(?:transport|ephemeral-workspace):/.test(inv.principalId)
              ? [{ id: "approve_workspace", label: "Approve Workspace", effect: "approve" as const, scope: "workspace" as const }]
              : []),
            { id: "deny", label: "Deny", effect: "deny" },
          ];
          policy.addPending({
            id: approvalId,
            principalId: inv.principalId,
            workspaceId: inv.workspaceId,
            workSessionId: inv.workSessionId,
            runId: inv.runId,
            approvalKey,
            operationHash,
            commandDigest,
            mcpSessionId: inv.mcpSessionId,
            mcpRequestId: inv.mcpRequestId,
            waiterKey: rowKey,
            liveWaiterId: blocking ? liveWaiterId : undefined,
            origin: inv.workSessionId ? "work_session" : "direct_mcp",
            conversationId: inv.conversationId,
            ownerContextId: inv.ownerContextId,
            requesterCredentialGeneration: inv.continuityCredentialGeneration,
            requestedAt,
            expiresAt,
            options,
            tool: canonical,
            path: policyPath,
            command: inv.command === undefined ? undefined : shellTelemetrySync(inv.command).commandPreview,
          });

          const payload: PolicyApprovalEventPayload = {
            approvalId,
            workspaceId: inv.workspaceId,
            workSessionId: inv.workSessionId,
            runId: inv.runId,
            principalId: inv.principalId,
            tool: canonical,
            path: policyPath,
            command: inv.command === undefined ? undefined : shellTelemetrySync(inv.command).commandPreview,
            approvalKey,
            approvalKeyType: decision.source,
            matchedPattern: decision.matchedPattern,
            origin: inv.workSessionId ? "work_session" : "direct_mcp",
            conversationId: inv.conversationId,
            ownerContextId: inv.ownerContextId,
            requestedAt,
            expiresAt,
            options,
          };
          requestAfterSeq = eventStore.appendEvent({
            type: "policy.approval_requested",
            sessionId: inv.workSessionId ?? inv.workspaceId,
            payload: payload as unknown as Record<string, unknown>,
          }).seq;
        } else if (blocking) {
          // Re-attach path: refresh the liveWaiterId for an existing row so
          // a stale approval can resume under the new live invocation only.
          const session = (inv.workSessionId ?? inv.workspaceId);
          requestAfterSeq = eventStore.getLatestEvent(session)?.seq ?? 0;
          policy.reattachLiveWaiter(approvalId, liveWaiterId);
        }

        if (!blocking) {
          return { allowed: false, decision, approvalRequired: true, approvalId };
        }

        let lifecycleEnded = false;
        const endLifecycle = async (outcome: PolicyWaitOutcome): Promise<void> => {
          if (lifecycleEnded) return;
          lifecycleEnded = true;
          await inv.onPolicyWaitEnd?.({ ...waitContext, outcome });
        };
        try {
          // The request event is the durable ordering anchor. Subscribe-first
          // plus the durable reread prevents a reviewer who responds in the
          // append/wait gap from being mistaken for a timeout.
          const event = await eventStore.waitForMatchingEventAfter(
            inv.workSessionId ?? inv.workspaceId,
            requestAfterSeq,
            (candidate) => (candidate.type === "policy.approval.provided" || candidate.type === "policy.approval.cancelled")
              && candidate.payload.approvalId === approvalId,
            timeoutMs,
            inv.signal,
          );

          // P0.3/P0.4: caller disappeared (or was aborted upstream) before
          // the reviewer decided. Release runtime resources immediately,
          // but the durable approval row stays — a future live retry with
          // the same row key can still attach, and a workspace grant may
          // already have been recorded by the reviewer side.
          if (inv.signal?.aborted) {
            // Mark this waiter detached so the eventual resolution does not
            // wake a dead invocation. The durable row is left intact for a
            // later live invocation to attach to.
            policy.detachLiveWaiter(approvalId, liveWaiterId);
            await endLifecycle("caller_gone");
            return { allowed: false, decision, outcome: "caller_gone" };
          }

          if (!event) {
            const cancelled = inv.signal?.aborted === true;
            if (cancelled) {
              policy.detachLiveWaiter(approvalId, liveWaiterId);
              await endLifecycle("caller_gone");
              return { allowed: false, decision, outcome: "caller_gone" };
            }
            policy.resolvePending(approvalId, "expired", "approval timed out");
            await endLifecycle("timed_out");
            return { allowed: false, decision, outcome: "timed_out" };
          }

          // The reviewer decided. If THIS live waiter was already detached
          // (signal aborted while we were in waitForMatchingEventAfter),
          // do NOT resume the dead invocation. The durable row is resolved,
          // which releases the grant for any future live retry that already
          // attached and matches the row key.
          const decision2 = event.type === "policy.approval.cancelled"
            ? "cancel"
            : String(event.payload.decision ?? "deny");
          const scope = (event.payload.scope as ApprovalScope) ?? "once";
          const myLiveState = policy.getLiveWaiterState(approvalId, liveWaiterId);

          if (decision2 === "cancel" || event.payload.status === "cancelled") {
            policy.resolvePending(approvalId, "cancelled", String(event.payload.reason ?? "cancelled by reviewer"));
            if (myLiveState === "dead") {
              await endLifecycle("caller_gone");
              return { allowed: false, decision, outcome: "caller_gone" };
            }
            await endLifecycle("cancelled");
            return { allowed: false, decision, outcome: "cancelled" };
          }

          if (decision2 !== "approve") {
            policy.resolvePending(approvalId, "denied", String(event.payload.reason ?? "denied by reviewer"), { scope });
            if (myLiveState === "dead") {
              await endLifecycle("caller_gone");
              return { allowed: false, decision, outcome: "caller_gone" };
            }
            await endLifecycle("denied");
            return { allowed: false, decision, outcome: "denied" };
          }

          // Approved. Record the canonical-key grant BEFORE resolving, so a
          // workspace approval can be reused by any later live invocation in
          // the same workspace even if the original caller has gone.
          if (decision.approvalKey) {
            policy.recordApproval(inv.principalId, decision.approvalKey, scope, {
              workspaceId: inv.workspaceId,
              workSessionId: inv.workSessionId,
            });
          }
          policy.resolvePending(approvalId, "approved", String(event.payload.reason ?? "approved by reviewer"), { scope });

          if (myLiveState === "dead") {
            // The grant is recorded; the dead invocation must not resume.
            await endLifecycle("caller_gone");
            return { allowed: false, decision, outcome: "caller_gone" };
          }
          if (scope === "once") {
            policy.consumeApprovedOperation(rowKey, {
              principalId: inv.principalId,
              workspaceId: inv.workspaceId,
              workSessionId: inv.workSessionId,
              ownerContextId: inv.ownerContextId,
              operationHash,
              // K-REV-028A: the reviewer just resolved this row in-process;
              // no credential rotation happened between request and decision,
              // so the caller's own live authority is authoritative here.
              credentialGeneration: undefined,
            });
          }
          await endLifecycle("approved");
          return { allowed: true, decision, outcome: "approved" };
        } finally {
          // P0.3: a successful resolution clears the pending lookup while
          // this finally block releases only this live waiter. A failed wait
          // leaves the durable row intact for a future reattach, and detach is
          // idempotent for both paths.
          policy.detachLiveWaiter(approvalId, liveWaiterId);
        }
      }
    },
  };
}
