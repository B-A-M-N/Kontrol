/**
 * Reviewer browser profile, manual authentication, conversation binding,
 * and browser-turn recovery tools.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import type { BridgeConfig } from "../context.js";
import { registerMutationAppTool } from "../app-tool.js";
import { retryableMutationValidationResult } from "../../mutation-receipts.js";
import { forbidden, isReviewer, reviewerThreadContextId } from "../shared.js";
import {
  authorizeWebUiClientApprovalNoticeDelivery,
  authorizeWebUiTurn,
  resolveDeliverySettlementAuthority,
} from "../../review-browser/turn-authority.js";
import {
  hashNormalizedSettlementRequest,
  recordDeliverySettlementCommit,
  sha256Hex,
} from "../../review-browser/settlement-provenance.js";
import { ManualAuthenticationRequiredError } from "../../review-browser/browser-controller.js";

export function registerReviewerBrowserTools(server: McpServer, config: BridgeConfig): void {
  registerMutationAppTool(server, "create_reviewer_browser_profile", {
    title: "Create reviewer browser profile",
    description: "Create a private persistent Chromium profile owned by the authenticated reviewer. Profile data stays in Kontrol state.",
    inputSchema: { profileId: z.string(), mode: z.enum(["headed", "headless"]).default("headed") },
    outputSchema: { profileId: z.string(), mode: z.string(), status: z.string(), generation: z.number() }, _meta: {}, annotations: { readOnlyHint: false },
  }, config, async ({ profileId, mode }) => {
    if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "create_reviewer_browser_profile");
    if (!config.reviewBrowserController || !config.principalId) return { content: [{ type: "text" as const, text: "Authenticated reviewer browser control is unavailable." }], isError: true };
    try {
      const profile = config.reviewBrowserController.createProfile({ profileId, ownerPrincipalId: config.principalId, mode });
      return { content: [{ type: "text" as const, text: `Reviewer browser profile ${profile.id} is ${profile.status}.` }], structuredContent: { profileId: profile.id, mode: profile.mode, status: profile.status, generation: profile.generation } };
    } catch (error) { return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true }; }
  });

  registerMutationAppTool(server, "start_reviewer_browser_profile", {
    title: "Start reviewer browser profile",
    description: "Start or switch the dedicated Chromium profile. Headed and headless modes share one persistent profile and cannot overlap.",
    inputSchema: { profileId: z.string(), mode: z.enum(["headed", "headless"]).optional() },
    outputSchema: {
      profileId: z.string(), mode: z.string(), status: z.string(), generation: z.number(),
      browserProduct: z.string().optional(), remoteDebuggingEnabled: z.boolean().optional(), browserLaunchDiagnostic: z.string().optional(),
    }, _meta: {}, annotations: { readOnlyHint: false },
  }, config, async ({ profileId, mode }) => {
    if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "start_reviewer_browser_profile");
    const owner = config.reviewBrowserController?.profiles.get(profileId);
    if (!owner || owner.ownerPrincipalId !== config.principalId) return { content: [{ type: "text" as const, text: "Reviewer browser profile owner authorization failed." }], isError: true };
    try {
      const profile = await config.reviewBrowserController!.startProfile(profileId, mode);
      return { content: [{ type: "text" as const, text: `Reviewer browser profile ${profile.id} is ${profile.status} in ${profile.mode} mode.` }], structuredContent: {
        profileId: profile.id, mode: profile.mode, status: profile.status, generation: profile.generation,
        browserProduct: profile.browserProduct, remoteDebuggingEnabled: profile.remoteDebuggingEnabled,
        browserLaunchDiagnostic: profile.browserLaunchDiagnostic,
      } };
    } catch (error) { return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true }; }
  });

  registerMutationAppTool(server, "stop_reviewer_browser_profile", {
    title: "Stop reviewer browser profile",
    description: "Stop the dedicated Chromium process after active or uncertain review turns are reconciled.",
    inputSchema: { profileId: z.string() },
    outputSchema: { profileId: z.string(), status: z.string(), generation: z.number() }, _meta: {}, annotations: { readOnlyHint: false },
  }, config, async ({ profileId }) => {
    if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "stop_reviewer_browser_profile");
    const owner = config.reviewBrowserController?.profiles.get(profileId);
    if (!owner || owner.ownerPrincipalId !== config.principalId) return { content: [{ type: "text" as const, text: "Reviewer browser profile owner authorization failed." }], isError: true };
    try {
      const profile = await config.reviewBrowserController!.stopProfile(profileId);
      return { content: [{ type: "text" as const, text: `Reviewer browser profile ${profile.id} is ${profile.status}.` }], structuredContent: { profileId, status: profile.status, generation: profile.generation } };
    } catch (error) { return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true }; }
  });

  registerAppTool(server, "inspect_reviewer_browser_health", {
    title: "Inspect reviewer browser health",
    description: "Report separate browser-process, CDP, authentication, exact-binding, and dispatch states for an owned reviewer profile.",
    inputSchema: { profileId: z.string() },
    outputSchema: {
      browserOwnership: z.enum(["controller_owned", "operator_owned_persistent"]).optional(),
      browserProcess: z.enum(["running", "manual_authentication", "ownership_unknown", "not_attached", "stopped"]),
      cdpConnection: z.enum(["connected", "disconnected", "disabled", "not_attached"]),
      consentRequired: z.boolean().optional(),
      attachDiagnostic: z.object({
        code: z.enum(["cdp_consent_required", "cdp_endpoint_missing", "cdp_transport_failed"]),
        message: z.string(),
        observedAt: z.string(),
      }).optional(),
      authState: z.string(), lastVerifiedAt: z.string().optional(), browserProduct: z.string().optional(),
      remoteDebuggingEnabled: z.boolean().optional(), browserLaunchDiagnostic: z.string().optional(),
      bindings: z.object({ bound: z.number(), recoveryRequired: z.number(), other: z.number() }),
      dispatch: z.object({ queued: z.number(), active: z.number(), uncertain: z.number(), blocked: z.number() }),
    }, _meta: {}, annotations: { readOnlyHint: true },
  }, async ({ profileId }) => {
    if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "inspect_reviewer_browser_health");
    const owner = config.reviewBrowserController?.profiles.get(profileId);
    if (!owner || owner.ownerPrincipalId !== config.principalId) return { content: [{ type: "text" as const, text: "Reviewer browser profile owner authorization failed." }], isError: true };
    try {
      const health = await config.reviewBrowserController!.inspectHealth(profileId);
      return { content: [{ type: "text" as const, text: `Browser ${health.browserProcess}; CDP ${health.cdpConnection}; authentication ${health.authState}.` }], structuredContent: health };
    } catch (error) { return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true }; }
  });

  registerMutationAppTool(server, "open_reviewer_browser_login", {
    title: "Open reviewer browser login",
    description: "Deprecated authentication action. Controlled-browser sign-in is disabled; use begin_reviewer_browser_auth to sign in manually in ordinary Chrome.",
    inputSchema: { profileId: z.string() }, outputSchema: {
      profileId: z.string(), code: z.literal("manual_authentication_required"), retryable: z.literal(false),
      requiredAction: z.literal("begin_reviewer_browser_auth"),
    }, _meta: {}, annotations: { readOnlyHint: false },
  }, config, async ({ profileId }) => {
    if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "open_reviewer_browser_login");
    const owner = config.reviewBrowserController?.profiles.get(profileId);
    if (!owner || owner.ownerPrincipalId !== config.principalId) return { content: [{ type: "text" as const, text: "Reviewer browser profile owner authorization failed." }], isError: true };
    try {
      await config.reviewBrowserController!.openLoginPage(profileId);
      return { content: [{ type: "text" as const, text: "Controlled-browser sign-in is disabled. Sign in through begin_reviewer_browser_auth in ordinary Chrome." }],
        structuredContent: { profileId, code: "manual_authentication_required", retryable: false, requiredAction: "begin_reviewer_browser_auth" } };
    } catch (error) {
      if (error instanceof ManualAuthenticationRequiredError) return {
        content: [{ type: "text" as const, text: error.message }],
        structuredContent: { profileId, code: error.code, retryable: error.retryable, requiredAction: error.requiredAction },
      };
      return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  });

  registerMutationAppTool(server, "begin_reviewer_browser_auth", {
    title: "Begin reviewer browser authentication",
    description: "Open the dedicated persistent profile in official Chrome without remote debugging so the reviewer can sign in manually. Never send passwords, one-time codes, recovery codes, or cookies through Kontrol.",
    inputSchema: { profileId: z.string(), provider: z.string().optional() },
    outputSchema: { profileId: z.string(), generation: z.number(), browserPid: z.number().optional(), browserProduct: z.string(), remoteDebuggingEnabled: z.literal(false), browserLaunchDiagnostic: z.string().optional() },
    _meta: {}, annotations: { readOnlyHint: false },
  }, config, async ({ profileId, provider }) => {
    if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "begin_reviewer_browser_auth");
    const owner = config.reviewBrowserController?.profiles.get(profileId);
    if (!owner || owner.ownerPrincipalId !== config.principalId) return { content: [{ type: "text" as const, text: "Reviewer browser profile owner authorization failed." }], isError: true };
    try {
      const result = await config.reviewBrowserController!.beginManualAuthentication(profileId, provider ? { provider } : undefined);
      return { content: [{ type: "text" as const, text: "Official Chrome opened without remote debugging. Sign in manually, close every Chrome window for this profile, then call complete_reviewer_browser_auth." }], structuredContent: result };
    } catch (error) { return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true }; }
  });

  registerMutationAppTool(server, "complete_reviewer_browser_auth", {
    title: "Complete reviewer browser authentication",
    description: "After ordinary Chrome has exited, relaunch the same dedicated profile under loopback CDP and verify provider authentication before offering exact conversation targets.",
    inputSchema: { profileId: z.string(), provider: z.string().optional() },
    outputSchema: { status: z.enum(["authenticated", "auth_required", "auth_blocked"]), reason: z.string().optional(), targets: z.array(z.object({ targetId: z.string(), url: z.string(), title: z.string() })) },
    _meta: {}, annotations: { readOnlyHint: false },
  }, config, async ({ profileId, provider }) => {
    if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "complete_reviewer_browser_auth");
    const owner = config.reviewBrowserController?.profiles.get(profileId);
    if (!owner || owner.ownerPrincipalId !== config.principalId) return { content: [{ type: "text" as const, text: "Reviewer browser profile owner authorization failed." }], isError: true };
    try {
      const result = await config.reviewBrowserController!.completeManualAuthentication(profileId, provider ? { provider } : undefined);
      const providerLabel = provider?.trim() || "provider";
      const text = result.status === "authenticated"
        ? `WebUI ${providerLabel} authentication survived the controlled-browser handoff. Select an exact conversation target to bind.`
        : `Authentication handoff did not verify (${result.reason ?? result.status}). ${result.status === "auth_blocked" ? "This authentication method is blocked; use an authorized alternative instead of retrying the controlled login." : "Keep the reviewer route and queued submission intact, authenticate manually, then retry the handoff."}`;
      return { content: [{ type: "text" as const, text }], structuredContent: result };
    } catch (error) { return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true }; }
  });

  registerMutationAppTool(server, "bind_reviewer_conversation", {
    title: "Bind reviewer conversation",
    description: "Bind an explicitly selected ChatGPT tab to the active reviewer thread and its dedicated profile.",
    inputSchema: { profileId: z.string(), reviewThreadId: z.string(), targetId: z.string() },
    outputSchema: { reviewThreadId: z.string(), profileId: z.string(), conversationKey: z.string(), status: z.string() }, _meta: {}, annotations: { readOnlyHint: false },
  }, config, async ({ profileId, reviewThreadId, targetId }) => {
    if (!isReviewer(config.principalRole) || !config.principalId) return forbidden(config.principalRole, "bind_reviewer_conversation");
    try {
      const binding = await config.reviewBrowserController?.bindConversation({ profileId, reviewThreadId, targetId, principalId: config.principalId });
      if (!binding?.conversationKey) throw new Error("Reviewer conversation binding failed.");
      return { content: [{ type: "text" as const, text: `Reviewer thread bound to ChatGPT conversation ${binding.conversationKey}.` }], structuredContent: { reviewThreadId, profileId, conversationKey: binding.conversationKey, status: binding.status } };
    } catch (error) { return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true }; }
  });

  registerMutationAppTool(
    server,
    "acknowledge_human_approval_notice",
    {
      title: "Acknowledge a human approval notice",
      description: "Non-authoritative WebUI notice delivery acknowledgement. Confirms the automated WebUI delivery handled the notice and releases the review-thread active-turn fence without granting any approval authority or claiming human UI presentation.",
      inputSchema: {
        deliveryId: z.string().min(1),
        approvalId: z.string().min(1),
        settlementCapability: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("Opaque capability included only in the exact browser-delivered human-approval-notice packet. Authorizes notice acknowledgment ONLY (zero policy approval authority)."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        deliveryId: z.string(),
        approvalId: z.string(),
        settled: z.literal(true),
      },
      _meta: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    config,
    async ({ deliveryId, approvalId, settlementCapability }: { deliveryId: string; approvalId: string; settlementCapability?: string }) => {
      const retryableValidationError = (text: string) => retryableMutationValidationResult({
        content: [{ type: "text" as const, text }],
        isError: true as const,
      });
      const ackRouteAuth = deliveryId && config.db
        ? resolveDeliverySettlementAuthority(config.db, deliveryId)
        : undefined;
      const isRouteDeliveryScoped = ackRouteAuth?.found === true
        && ackRouteAuth.settlementMode === "delivery_scoped_client";
      const deliveryScopedClient = isRouteDeliveryScoped
        || (config.principalRole === "client" && Boolean(settlementCapability));
      if (!deliveryScopedClient && !isReviewer(config.principalRole)) return retryableMutationValidationResult(forbidden(config.principalRole, "acknowledge_human_approval_notice"));
      if (!config.db || !config.reviewBrowserJobs) {
        return retryableValidationError("Review browser turn storage is unavailable.");
      }
      let routeEpoch: number;
      if (deliveryScopedClient) {
        const authz = authorizeWebUiClientApprovalNoticeDelivery({
          database: config.db,
          deliveryId,
          settlementCapability,
          authenticatedPrincipalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
          authenticatedConnectorIdentity: config.connectionContext?.connectorIdentity,
          approvalId,
          allowAlreadySettled: true,
        });
        if (!authz.ok) {
          return retryableValidationError(`${authz.code}: ${authz.message}`);
        }
        routeEpoch = authz.envelope.routeEpoch;
      } else {
        const authz = authorizeWebUiTurn({
          database: config.db,
          attemptId: deliveryId,
          authenticatedPrincipalId: config.principalId,
          expectedProtocol: "kontrol.human-approval-notice.v1",
          resourceId: approvalId,
          allowAlreadySettled: true,
        });
        if (!authz.ok) {
          return retryableValidationError(`${authz.code}: ${authz.message}`);
        }
        routeEpoch = authz.routeEpoch;
      }
      const ackResult = {
        content: [{ type: "text" as const, text: `WebUI notice delivery acknowledged for ${approvalId}; review thread active-turn fence released (no approval authority granted).` }],
        structuredContent: { deliveryId, approvalId, settled: true as const },
      };
      const ackPrincipal = config.connectionContext?.authenticatedPrincipalId ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
      const freshTargets = config.db.sqlite.transaction(() => {
        const targets = config.reviewBrowserJobs!.settleForHumanApprovalNotice({
          approvalId,
          routeEpoch,
        });
        const turnRow = config.db!.sqlite.prepare(
          "select rt.work_session_id as workSessionId, rt.route_id as routeId, rr.webui_provider as provider, rr.settlement_mode as settlementMode from review_browser_turns t join review_threads rt on rt.id = t.review_thread_id left join review_routes rr on rr.id = rt.route_id where t.id = ? limit 1",
        ).get(deliveryId) as { workSessionId?: string; routeId?: string; provider?: string; settlementMode?: string } | undefined;
        const observedConnector = config.connectionContext?.connectorIdentity?.trim() || undefined;
        recordDeliverySettlementCommit(config.db!, {
          deliveryId,
          protocol: "kontrol.human-approval-notice.v1",
          authorityKind: deliveryScopedClient ? "delivery_scoped_client" : "authenticated_reviewer",
          principalId: ackPrincipal,
          ...(observedConnector ? { connectorIdentity: observedConnector } : {}),
          provider: turnRow?.provider ?? "chatgpt",
          settlementMode: turnRow?.settlementMode === "delivery_scoped_client" ? "delivery_scoped_client" : (deliveryScopedClient ? "delivery_scoped_client" : "reviewer_only"),
          ...(settlementCapability ? { capabilitySha256: sha256Hex(settlementCapability) } : {}),
          normalizedRequestSha256: hashNormalizedSettlementRequest("acknowledge_human_approval_notice", { deliveryId, approvalId }),
          resourceId: approvalId,
          workSessionId: turnRow?.workSessionId ?? "",
          routeId: turnRow?.routeId,
          routeEpoch,
          outcomeId: approvalId,
          result: ackResult,
        });
        return targets;
      })();
      for (const target of freshTargets) {
        await config.reviewBrowserController?.closeFreshTurnTarget(target.profileId, target.targetId).catch(() => undefined);
      }
      return ackResult;
    },
  );

  registerMutationAppTool(
    server,
    "resolve_uncertain_reviewer_browser_attempt",
    {
      title: "Resolve an uncertain reviewer browser attempt",
      description: "After inspecting the exact bound ChatGPT conversation, explicitly confirm that the immutable prompt is absent and no reviewer feedback was committed. This records a reviewer recovery receipt and requeues the same immutable message. If the prompt may have been accepted, leave the attempt fenced and wait for feedback; generation text is never a verdict.",
      inputSchema: {
        attemptId: z.string(),
        threadId: z.string(),
        confirmPromptAbsent: z.literal(true),
        inspectionEvidence: z.string().trim().min(12).max(2_000),
      },
      outputSchema: { attemptId: z.string(), status: z.literal("queued"), messageId: z.string(), messageRevision: z.number(), resolutionSha256: z.string() },
      _meta: {}, annotations: { readOnlyHint: false },
    },
    config,
    async ({ attemptId, threadId, confirmPromptAbsent, inspectionEvidence }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "resolve_uncertain_reviewer_browser_attempt");
      const thread = config.reviewThreads?.getById(threadId);
      const reviewerPrincipalId = config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
      if (!config.reviewBrowserJobs || !thread || thread.status !== "active"
        || thread.reviewerPrincipalId !== reviewerPrincipalId
        || thread.reviewerContextId !== reviewerThreadContextId(config)) {
        return { content: [{ type: "text" as const, text: "An active browser review thread bound to this authenticated reviewer context is required." }], isError: true };
      }
      try {
        const result = config.reviewBrowserJobs.resolveUncertainAttemptForRetry({
          attemptId, reviewThreadId: thread.id, routeEpoch: thread.routeEpoch, reviewerPrincipalId,
          confirmPromptAbsent, inspectionEvidence,
        });
        const resumedOutbox =
          (config.dispatchOutbox?.resumeSuspended("reviewer.browser_turn.ready", "messageId", result.messageId) ?? 0)
          + (config.dispatchOutbox?.resumeSuspended("reviewer.browser_turn.ready", "threadId", thread.id) ?? 0);
        if (resumedOutbox === 0 && config.dispatchOutbox && !config.dispatchOutbox.hasActive("reviewer.browser_turn.ready", result.messageId)) {
          config.dispatchOutbox.enqueue({
            eventType: "reviewer.browser_turn.ready",
            aggregateId: result.messageId,
            aggregateRevision: result.messageRevision,
            payload: { messageId: result.messageId, threadId: thread.id, profileId: thread.browserProfileId },
          });
        }
        config.eventStore.appendEvent({
          type: "review.browser_turn.operator_reconciled", sessionId: thread.workSessionId,
          payload: { threadId: thread.id, attemptId, resolution: "confirmed_prompt_absent_requeue", resolutionSha256: result.resolutionSha256 },
        });
        return {
          content: [{ type: "text" as const, text: "The exact uncertain attempt was reconciled from your conversation inspection. The same immutable reviewer message is queued for a new delivery attempt." }],
          structuredContent: { attemptId, status: "queued" as const, ...result },
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  registerMutationAppTool(
    server,
    "resolve_prepared_reviewer_browser_draft",
    {
      title: "Resolve a blocked or conflicting reviewer browser draft",
      description: "After inspecting the Chrome tab and resolving a stranded Kontrol draft, foreign draft conflict, or profile draft conflict, commit an authenticated recovery receipt and reconcile the suspended browser dispatch event so the original review turn resumes.",
      inputSchema: {
        attemptId: z.string(),
        threadId: z.string(),
        observedDraftSha256: z.string().trim().min(8).max(128).optional(),
        recoveryAction: z.enum(["confirmed_draft_removed", "confirmed_current_draft_retained"]).default("confirmed_draft_removed"),
        inspectionEvidence: z.string().trim().min(12).max(2_000),
      },
      outputSchema: {
        attemptId: z.string(),
        status: z.literal("queued"),
        messageId: z.string(),
        messageRevision: z.number(),
        resolutionSha256: z.string(),
        resumedOutboxCount: z.number(),
      },
      _meta: {}, annotations: { readOnlyHint: false },
    },
    config,
    async ({ attemptId, threadId, observedDraftSha256, recoveryAction, inspectionEvidence }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "resolve_prepared_reviewer_browser_draft");
      const thread = config.reviewThreads?.getById(threadId);
      const reviewerPrincipalId = config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
      if (!config.reviewBrowserJobs?.resolvePreparedDraftForRetry || !thread || thread.status !== "active"
        || thread.reviewerPrincipalId !== reviewerPrincipalId
        || thread.reviewerContextId !== reviewerThreadContextId(config)) {
        return { content: [{ type: "text" as const, text: "An active browser review thread bound to this authenticated reviewer context is required." }], isError: true };
      }
      const profile = thread.browserProfileId ? config.reviewBrowserController?.profiles.get(thread.browserProfileId) : undefined;
      if (profile && profile.ownerPrincipalId !== reviewerPrincipalId) {
        return { content: [{ type: "text" as const, text: "Reviewer browser profile owner authorization failed." }], isError: true };
      }
      try {
        const result = config.reviewBrowserJobs.resolvePreparedDraftForRetry({
          attemptId,
          reviewThreadId: thread.id,
          routeEpoch: thread.routeEpoch,
          reviewerPrincipalId,
          inspectionEvidence,
          ...(observedDraftSha256 ? { observedDraftSha256 } : {}),
          recoveryAction,
        });
        let resumedOutboxCount = 0;
        if (config.dispatchOutbox) {
          resumedOutboxCount += config.dispatchOutbox.resumeSuspended("reviewer.browser_turn.ready", "messageId", result.messageId, "reviewer.browser_draft_");
          resumedOutboxCount += config.dispatchOutbox.resumeSuspended("reviewer.browser_turn.ready", "threadId", thread.id, "reviewer.browser_draft_");
          resumedOutboxCount += config.dispatchOutbox.resumeSuspended("reviewer.browser_turn.ready", "profileId", result.profileId, "reviewer.browser_profile_draft_conflict:");
          if (resumedOutboxCount === 0 && !config.dispatchOutbox.hasActive("reviewer.browser_turn.ready", result.messageId)) {
            config.dispatchOutbox.enqueue({
              eventType: "reviewer.browser_turn.ready",
              aggregateId: result.messageId,
              aggregateRevision: result.messageRevision,
              payload: { messageId: result.messageId, threadId: thread.id, profileId: result.profileId },
            });
            resumedOutboxCount = 1;
          }
        }
        config.eventStore.appendEvent({
          type: "review.browser_turn.draft_recovered",
          sessionId: thread.workSessionId,
          payload: {
            threadId: thread.id,
            attemptId,
            recoveryAction,
            observedDraftSha256: observedDraftSha256 ?? null,
            resolutionSha256: result.resolutionSha256,
            resumedOutboxCount,
          },
        });
        return {
          content: [{ type: "text" as const, text: `Prepared draft recovery committed (${recoveryAction}); reconciled ${resumedOutboxCount} suspended browser dispatch event(s).` }],
          structuredContent: {
            attemptId,
            status: "queued" as const,
            messageId: result.messageId,
            messageRevision: result.messageRevision,
            resolutionSha256: result.resolutionSha256,
            resumedOutboxCount,
          },
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  registerMutationAppTool(
    server,
    "record_reviewer_browser_outcome",
    {
      title: "Record a terminal reviewer browser outcome",
      description: "After inspecting the exact bound ChatGPT conversation, declare a stranded browser attempt terminally unrecoverable. This records a reviewer-signed terminal receipt with the preserved partial evidence marked unverified, and releases the thread fence so workers stop waiting. Only the bound reviewer can declare it; it never overrides committed feedback and preserved text is never a verdict.",
      inputSchema: {
        attemptId: z.string(),
        threadId: z.string(),
        classification: z.literal("reviewer_unrecoverable"),
        reasonCode: z.string().trim().min(1).max(120),
        confirmNoFeedbackCommitted: z.literal(true),
        inspectionEvidence: z.string().trim().min(12).max(2_000),
      },
      outputSchema: {
        attemptId: z.string(), status: z.literal("failed"), classification: z.string(),
        reasonCode: z.string(), evidenceSha256: z.string(), partialSeq: z.number().nullable(),
        partialComplete: z.literal(false),
      },
      _meta: {}, annotations: { readOnlyHint: false },
    },
    config,
    async ({ attemptId, threadId, classification, reasonCode, confirmNoFeedbackCommitted, inspectionEvidence }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "record_reviewer_browser_outcome");
      const thread = config.reviewThreads?.getById(threadId);
      const reviewerPrincipalId = config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
      if (!config.reviewBrowserJobs || !thread || thread.status !== "active"
        || thread.reviewerPrincipalId !== reviewerPrincipalId
        || thread.reviewerContextId !== reviewerThreadContextId(config)
        || confirmNoFeedbackCommitted !== true) {
        return { content: [{ type: "text" as const, text: "An active browser review thread bound to this authenticated reviewer context is required." }], isError: true };
      }
      try {
        const result = config.reviewBrowserJobs.recordTerminalOutcome({
          attemptId, reviewThreadId: thread.id, routeEpoch: thread.routeEpoch, reviewerPrincipalId,
          classification, reasonCode, inspectionEvidence,
        });
        config.eventStore.appendEvent({
          type: "review.browser_turn.terminal_outcome", sessionId: thread.workSessionId,
          payload: {
            threadId: thread.id, attemptId, classification: result.classification,
            reasonCode: result.reasonCode, evidenceSha256: result.evidenceSha256,
            partialSeq: result.partialSeq, partialComplete: result.partialComplete,
          },
        });
        return {
          content: [{ type: "text" as const, text: "The stranded attempt was declared terminally unrecoverable. Workers waiting on it must await operator decision; preserved partial text is unverified diagnostic context, not a verdict." }],
          structuredContent: {
            attemptId, status: "failed" as const, classification: result.classification,
            reasonCode: result.reasonCode, evidenceSha256: result.evidenceSha256,
            partialSeq: result.partialSeq, partialComplete: result.partialComplete,
          },
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );
}
