/**
 * Claim authority and read-only peeking for browser review turns.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import {
  agentMessages,
  reviewBrowserTurns,
  reviewRoutes,
  reviewThreadMessages,
  reviewThreads,
  webuiProjectBindings,
  workSessions,
  workspaceSessions,
} from "../../db/schema.js";
import { validateRouteProjectBinding } from "../../webui-projects/validation.js";
import type { WorkerExecutionIdentity } from "../worker-execution-identity.js";
import {
  browserDispatchPolicy,
  isDurableDispatchPolicy,
  type BrowserConversationPolicyKind,
  type ReviewRouteMode,
  type TurnConversationPolicy,
} from "../conversation-policy.js";
import { isProtocolPermittedForRoutePurpose, type ReviewDeliveryMessageKind } from "../../review-routing/spec.js";
import { buildImmutableTurnPrompt } from "./packet-factory.js";
import {
  ACTIVE_TURN_SQL,
  sha256,
  type BrowserTurnEventSink,
  type ReviewerJobClaim,
  type SupervisorDecisionDeliveryState,
  type WebUiTurnProtocol,
} from "./types.js";

export function createClaimAuthority(deps: {
  database: DatabaseHandle;
  emit?: BrowserTurnEventSink;
  sessionForThread: (threadId: string) => string | undefined;
  onSupervisorAttemptClaimed?: (decisionId: string, attemptId: string) => void;
}) {
  const { database, emit, sessionForThread, onSupervisorAttemptClaimed } = deps;

  return {
    peekConversationPolicy(messageId: string): BrowserConversationPolicyKind | undefined {
      const message = database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.id, messageId)).get();
      if (!message) return undefined;
      const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, message.threadId)).get();
      if (!thread) return undefined;
      const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
      if (!route) return undefined;
      const resolved = browserDispatchPolicy({ mode: route.mode as ReviewRouteMode }, thread);
      return resolved?.kind ?? (route.mode === "pinned_conversation" ? "pinned" : "fresh_ephemeral");
    },

    peekProvider(messageId: string): string | undefined {
      const message = database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.id, messageId)).get();
      if (!message) return undefined;
      const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, message.threadId)).get();
      if (!thread) return undefined;
      const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
      return route?.webuiProvider?.trim().toLowerCase() || "chatgpt";
    },

    getSupervisorDecisionDeliveryState(decisionId: string): SupervisorDecisionDeliveryState {
      const message = database.db.select().from(reviewThreadMessages)
        .where(and(eq(reviewThreadMessages.handoffId, decisionId), eq(reviewThreadMessages.kind, "supervisor_decision")))
        .get();
      if (!message) return "not_created";
      const attempts = database.db.select().from(reviewBrowserTurns)
        .where(eq(reviewBrowserTurns.reviewMessageId, message.id))
        .all()
        .sort((a, b) => b.attemptNumber - a.attemptNumber);
      const latest = attempts[0];
      if (latest) {
        if (latest.state === "uncertain") return "uncertain";
        if (latest.state === "model_generating") return "generating";
        if (latest.state === "prompt_accepted") return "prompt_accepted";
        if (latest.state === "generation_finished" || latest.state === "awaiting_feedback") return "awaiting_settlement";
        if (latest.state === "leased" || latest.state === "browser_ready" || latest.state === "dispatching") return "leased";
        if (latest.state === "settled" || latest.state === "feedback_committed") return "settled_without_decision";
        if (latest.state === "failed" || latest.state === "blocked_auth" || latest.state === "blocked_browser") {
          return message.status === "queued" ? "queued" : "failed";
        }
      }
      if (message.status === "queued") return "queued";
      if (message.status === "settled") return "settled_without_decision";
      return "failed";
    },

    claim(input: { messageId: string; profileId: string; browserGeneration: number; leaseMs?: number }): ReviewerJobClaim | undefined {
      const leaseMs = Math.max(30_000, Math.min(input.leaseMs ?? 5 * 60_000, 30 * 60_000));
      const now = new Date();
      const nowIso = now.toISOString();
      const claimed = database.sqlite.transaction(() => {
        const message = database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.id, input.messageId)).get();
        if (!message || message.status !== "queued") return undefined;
        const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, message.threadId)).get();
        if (!thread || thread.status !== "active" || thread.routeEpoch !== message.routeEpoch) return undefined;
        const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
        if (!route || route.status !== "active" || route.routeEpoch !== message.routeEpoch
          || route.workSessionId !== thread.workSessionId
          || route.deliveryTransport !== "native_cdp" || route.browserProfileId !== input.profileId
          || thread.browserProfileId !== input.profileId) return undefined;

        const resolvedPolicy = browserDispatchPolicy({ mode: route.mode as ReviewRouteMode }, thread);
        if (!resolvedPolicy) return undefined;
        if (isDurableDispatchPolicy(resolvedPolicy.kind) && thread.browserGeneration !== input.browserGeneration) {
          return undefined;
        }
        const conversationPolicy: TurnConversationPolicy = resolvedPolicy;
        const workSessionRow = database.db.select({ workspaceSessionId: workSessions.workspaceSessionId })
          .from(workSessions).where(eq(workSessions.id, thread.workSessionId)).get();
        if (!workSessionRow?.workspaceSessionId) return undefined;
        const workspaceSessionId = workSessionRow.workspaceSessionId;
        const workspaceSessionRow = database.db.select({ projectId: workspaceSessions.projectId })
          .from(workspaceSessions).where(eq(workspaceSessions.id, workspaceSessionId)).get();
        const workspaceProjectId = workspaceSessionRow?.projectId ?? undefined;

        let projectBinding: typeof webuiProjectBindings.$inferSelect | undefined;
        if (route.webuiProjectBindingId) {
          const validated = validateRouteProjectBinding({
            database,
            bindingId: route.webuiProjectBindingId,
            expectedBindingRevision: route.webuiProjectBindingRevision ?? undefined,
            expectedBrowserProfileId: input.profileId,
            expectedWorkspaceProjectId: workspaceProjectId,
            workSessionId: thread.workSessionId,
            requireVerifiedIsolation: true,
          });
          if (!validated.ok) return undefined;
          projectBinding = database.db.select().from(webuiProjectBindings)
            .where(eq(webuiProjectBindings.id, route.webuiProjectBindingId)).get();
          if (!projectBinding) return undefined;
          if (!workspaceProjectId || projectBinding.workspaceProjectId !== workspaceProjectId) return undefined;
          if (route.webuiProjectBindingRevision !== null && route.webuiProjectBindingRevision !== undefined
            && projectBinding.revision !== route.webuiProjectBindingRevision) return undefined;
          const routeProvider = (route.webuiProvider ?? "chatgpt").trim().toLowerCase();
          const bindingProvider = (projectBinding.provider ?? "chatgpt").trim().toLowerCase();
          if (routeProvider !== bindingProvider) return undefined;
        }

        let consultation: Record<string, unknown> | undefined;
        let supervisorJob: Record<string, unknown> | undefined;
        let humanApprovalNotice: Record<string, unknown> | undefined;
        let handoffRow: {
          status?: string;
          workSessionId?: string;
          routeId?: string;
          submissionId?: string;
          reviewEpoch?: number;
          snapshotKind?: string;
          snapshotRef?: string;
        } | undefined;
        if (message.kind === "agent_message") {
          const source = database.db.select().from(agentMessages).where(eq(agentMessages.id, message.handoffId)).get();
          if (!source || source.workSessionId !== thread.workSessionId || source.status !== "open") return undefined;
          try { consultation = JSON.parse(message.payloadJson) as Record<string, unknown>; } catch { return undefined; }
          if (sha256(message.payloadJson) !== message.payloadSha256 || consultation.version !== 1
            || consultation.messageId !== source.id || consultation.kind !== source.kind) return undefined;
        } else if (message.kind === "supervisor_decision") {
          try { supervisorJob = JSON.parse(message.payloadJson) as Record<string, unknown>; } catch { return undefined; }
          if (sha256(message.payloadJson) !== message.payloadSha256 || supervisorJob.version !== 1
            || typeof supervisorJob.decisionId !== "string") return undefined;
        } else if (message.kind === "human_approval_notice") {
          try { humanApprovalNotice = JSON.parse(message.payloadJson) as Record<string, unknown>; } catch { return undefined; }
          if (sha256(message.payloadJson) !== message.payloadSha256 || humanApprovalNotice.version !== 1
            || typeof humanApprovalNotice.approvalId !== "string") return undefined;
        } else {
          handoffRow = database.sqlite.prepare(
            "select status, work_session_id as workSessionId, route_id as routeId, submission_id as submissionId, review_epoch as reviewEpoch, snapshot_kind as snapshotKind, snapshot_ref as snapshotRef from review_handoffs where id = ? and route_epoch = ?",
          ).get(message.handoffId, route.routeEpoch) as typeof handoffRow;
          if (!handoffRow || !["ready", "awaiting_attachment"].includes(handoffRow.status ?? "")) return undefined;
          if (handoffRow.workSessionId !== thread.workSessionId || handoffRow.routeId !== route.id) return undefined;
        }

        if (database.db.select({ id: reviewBrowserTurns.id }).from(reviewBrowserTurns)
          .where(and(eq(reviewBrowserTurns.reviewThreadId, thread.id), ACTIVE_TURN_SQL)).get()) return undefined;

        const attemptNumber = (database.db.select({ value: sql<number>`coalesce(max(${reviewBrowserTurns.attemptNumber}), 0)` })
          .from(reviewBrowserTurns).where(eq(reviewBrowserTurns.reviewMessageId, message.id)).get()?.value ?? 0) + 1;
        let packet: Record<string, unknown>;
        try { packet = JSON.parse(message.payloadJson) as Record<string, unknown>; } catch { throw new Error("Immutable reviewer packet is corrupt."); }
        if (sha256(message.payloadJson) !== message.payloadSha256 || packet.version !== 1) {
          throw new Error("Immutable reviewer packet hash or version is invalid.");
        }
        const sourceSubmission = packet.submission && typeof packet.submission === "object"
          ? packet.submission as Record<string, unknown>
          : {};
        if (handoffRow) {
          if (typeof sourceSubmission.submissionId === "string" && handoffRow.submissionId && sourceSubmission.submissionId !== handoffRow.submissionId) {
            return undefined;
          }
          if (typeof sourceSubmission.reviewEpoch === "number" && handoffRow.reviewEpoch !== undefined && sourceSubmission.reviewEpoch !== handoffRow.reviewEpoch) {
            return undefined;
          }
          const packetSnapshot = sourceSubmission.snapshot && typeof sourceSubmission.snapshot === "object"
            ? sourceSubmission.snapshot as { kind?: unknown; ref?: unknown }
            : undefined;
          if (packetSnapshot?.ref && handoffRow.snapshotRef && String(packetSnapshot.ref) !== handoffRow.snapshotRef) {
            return undefined;
          }
        }

        const attemptId = `rturn_${randomUUID()}`;
        const leaseToken = `rlease_${randomBytes(32).toString("base64url")}`;
        const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
        const pinnedWorkerExecution = packet.workerExecution && typeof packet.workerExecution === "object"
          ? packet.workerExecution as WorkerExecutionIdentity
          : undefined;
        const protocol: WebUiTurnProtocol = humanApprovalNotice
          ? "kontrol.human-approval-notice.v1"
          : consultation
            ? "kontrol.webui-agent-message.v1"
            : supervisorJob
              ? "kontrol.webui-supervisor-decision.v1"
              : "kontrol.review-browser-prompt.v1";
        const messageKindForPurpose: ReviewDeliveryMessageKind = humanApprovalNotice
          ? "human_approval_notice"
          : consultation
            ? "agent_message"
            : supervisorJob
              ? "supervisor_decision"
              : "review_handoff";
        const routePurpose = route.purpose ?? "review_loop";
        const settlementCapability = route.settlementMode === "delivery_scoped_client"
          && isProtocolPermittedForRoutePurpose(routePurpose, messageKindForPurpose)
          ? randomBytes(32).toString("base64url")
          : undefined;
        const settlementCapabilitySha256 = settlementCapability ? sha256(settlementCapability) : null;

        const prompt = buildImmutableTurnPrompt({
          protocol,
          attemptId,
          routeId: route.id,
          routeMode: route.mode,
          routeEpoch: message.routeEpoch,
          maxReviewRounds: route.maxReviewRounds,
          admittedReviewRounds: route.admittedReviewRounds,
          settlementMode: route.settlementMode,
          expectedConnectorIdentity: route.expectedConnectorIdentity,
          threadId: thread.id,
          workSessionId: thread.workSessionId,
          workspaceSessionId,
          workspaceProjectId,
          handoffId: message.handoffId,
          payloadSha256: message.payloadSha256,
          conversationPolicy,
          settlementCapability,
          projectBinding,
          packet,
          sourceSubmission,
          pinnedWorkerExecution,
          consultation,
          supervisorJob,
          humanApprovalNotice,
        });

        const nextMessage = database.db.update(reviewThreadMessages).set({
          status: "presenting", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: nowIso,
        }).where(and(eq(reviewThreadMessages.id, message.id), eq(reviewThreadMessages.revision, message.revision), eq(reviewThreadMessages.status, "queued"))).run();
        if (nextMessage.changes !== 1) return undefined;

        const isDurablePolicy = conversationPolicy.kind === "pinned" || conversationPolicy.kind === "durable_persistent";
        database.db.insert(reviewBrowserTurns).values({
          id: attemptId,
          reviewMessageId: message.id,
          reviewThreadId: thread.id,
          routeEpoch: message.routeEpoch,
          profileId: input.profileId,
          webuiProjectBindingId: projectBinding?.id ?? null,
          webuiProjectBindingRevision: projectBinding?.revision ?? null,
          projectContextRevision: projectBinding?.contextPolicyVersion ?? null,
          projectContextSha256: projectBinding?.contextPolicySha256 ?? null,
          conversationPolicy: conversationPolicy.kind,
          conversationFingerprint: isDurablePolicy ? conversationPolicy.conversationFingerprint : null,
          bindingRevision: isDurablePolicy ? conversationPolicy.bindingRevision : null,
          browserGeneration: input.browserGeneration,
          leaseOwner: input.profileId,
          attemptNumber,
          leaseTokenSha256: sha256(leaseToken),
          leaseExpiresAt,
          settlementCapabilitySha256,
          promptSha256: sha256(prompt),
          state: "leased",
          deliveryPhase: "none",
          draftPresent: 0,
          targetOwnership: isDurablePolicy ? "human_owned_bound" : "owned_transient",
          createdAt: nowIso,
        }).run();

        return {
          attemptId,
          messageId: message.id,
          reviewThreadId: thread.id,
          handoffId: message.handoffId,
          workSessionId: thread.workSessionId,
          routeId: route.id,
          routeEpoch: message.routeEpoch,
          attemptNumber,
          profileId: input.profileId,
          browserGeneration: input.browserGeneration,
          leaseToken,
          leaseExpiresAt,
          protocol,
          webuiProvider: route.webuiProvider?.trim().toLowerCase() || "chatgpt",
          conversationPolicy,
          ...(projectBinding ? {
            webuiProjectBindingId: projectBinding.id,
            webuiProjectBinding: {
              id: projectBinding.id,
              provider: projectBinding.provider,
              workspaceProjectId: projectBinding.workspaceProjectId,
              revision: projectBinding.revision,
              webuiProjectKey: projectBinding.webuiProjectKey ?? undefined,
              webuiProjectUrl: projectBinding.webuiProjectUrl ?? undefined,
              projectFingerprint: projectBinding.projectFingerprint ?? undefined,
              contextPolicyVersion: projectBinding.contextPolicyVersion,
              contextPolicySha256: projectBinding.contextPolicySha256,
              verifiedAuthRevision: projectBinding.verifiedAuthRevision ?? undefined,
              verifiedAccountIdentitySha256: projectBinding.verifiedAccountIdentitySha256 ?? undefined,
              accountIdentityAssurance: (projectBinding.accountIdentityAssurance === "verified" ? "verified" : "unverified") as "verified" | "unverified",
            },
          } : {}),
          ...(isDurablePolicy ? {
            conversationUrl: conversationPolicy.conversationUrl,
            conversationKey: conversationPolicy.conversationKey,
            conversationFingerprint: conversationPolicy.conversationFingerprint,
            bindingRevision: conversationPolicy.bindingRevision,
          } : {}),
          promptPayloadSha256: sha256(prompt),
          prompt,
          ...(pinnedWorkerExecution ? { pinnedWorkerExecution } : {}),
        };
      })();

      if (claimed) {
        if (claimed.protocol === "kontrol.webui-supervisor-decision.v1") {
          onSupervisorAttemptClaimed?.(claimed.handoffId, claimed.attemptId);
        }
        if (emit) {
          const claimSession = sessionForThread(claimed.reviewThreadId);
          if (claimSession) {
            emit("reviewer.browser_turn.leased", claimSession, {
              attemptId: claimed.attemptId,
              reviewThreadId: claimed.reviewThreadId,
              routeEpoch: claimed.routeEpoch,
              attemptNumber: claimed.attemptNumber,
              profileId: claimed.profileId,
              handoffId: claimed.handoffId,
              protocol: claimed.protocol,
              conversationPolicy: claimed.conversationPolicy.kind,
              ...(claimed.webuiProjectBindingId ? { webuiProjectBindingId: claimed.webuiProjectBindingId } : {}),
              ...(claimed.webuiProjectBinding ? {
                projectContextRevision: claimed.webuiProjectBinding.contextPolicyVersion,
                projectContextSha256: claimed.webuiProjectBinding.contextPolicySha256,
              } : {}),
            });
          }
        }
      }
      return claimed;
    },
  };
}
