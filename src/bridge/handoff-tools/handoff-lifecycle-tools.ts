/**
 * Review-handoff claim, renewal, feedback, release, packet retrieval,
 * and external catalog observation tools.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import type { BridgeConfig } from "../context.js";
import { registerMutationAppTool } from "../app-tool.js";
import { forbidden, isReviewer, livePrincipalId, reviewClaimContextId, requireWorkSessionRead } from "../shared.js";
import { authorizeParticipantReviewTool } from "../review-participant-guard.js";
import { authorizeParticipantOperation } from "../../participants/authorization-service.js";
import { createReviewPacket } from "../../review-thread/review-packet.js";
import { resolveWorkerExecutionIdentity } from "../../review-thread/worker-execution-identity.js";
import {
  ExternalCatalogObservationSubmissionSchema,
  validateExternalCatalogObservation,
} from "../../qualification/external-catalog-capture.js";
import { createHandoffClaimAuth } from "./shared.js";

export function registerHandoffLifecycleTools(server: McpServer, config: BridgeConfig): void {
  const routes = config.reviewRoutes;
  const { handoffContextId, hasCurrentHandoffClaim } = createHandoffClaimAuth(config);

  registerAppTool(
    server,
    "claim_review_handoff",
    {
      title: "Claim review handoff",
      description: "Explicitly bind the current authorized reviewer context to one submission-scoped handoff.",
      inputSchema: {
        handoffId: z.string(),
        expectedRevision: z.number().int().min(1),
        reviewThreadId: z.string().optional(),
        destinationConversationId: z.string().optional(),
      },
      outputSchema: {
        handoffId: z.string(),
        status: z.string(),
        revision: z.number(),
        roundNumber: z.number(),
        claimExpiresAt: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ handoffId, expectedRevision, reviewThreadId, destinationConversationId }: { handoffId: string; expectedRevision: number; reviewThreadId?: string; destinationConversationId?: string }) => {
      if (config.connectionContext?.participantAuthError) {
        return {
          content: [{ type: "text" as const, text: `Forbidden: participant transport authentication failed (${config.connectionContext.participantAuthError}).` }],
          isError: true,
        };
      }
      const isParticipantCaller = Boolean(config.connectionContext?.authenticatedParticipant && config.db);
      if (isParticipantCaller) {
        const preAuth = authorizeParticipantOperation({
          db: config.db!,
          workspaces: config.workspaces,
          connectionContext: config.connectionContext,
          operation: "invoke_tool",
          toolName: "claim_review_handoff",
        });
        if (!preAuth.allowed) {
          return { content: [{ type: "text" as const, text: preAuth.reason }], isError: true };
        }
      } else if (!isReviewer(config.principalRole)) {
        return forbidden(config.principalRole, "claim_review_handoff");
      }
      if (!routes) return { content: [{ type: "text" as const, text: "Review routing is unavailable." }], isError: true };
      const handoff = routes.getHandoffById(handoffId);
      if (!handoff) return { content: [{ type: "text" as const, text: `Unknown handoff: ${handoffId}` }], isError: true };
      if (isParticipantCaller) {
        const participantClaimAuth = authorizeParticipantReviewTool(config, handoff.workSessionId, "claim_review_handoff");
        if (!participantClaimAuth.ok) {
          return { content: [{ type: "text" as const, text: participantClaimAuth.message }], isError: true };
        }
      }
      try {
        const route = routes.getRouteBySession(handoff.workSessionId);
        if (!route) return { content: [{ type: "text" as const, text: "Review route not found for this handoff." }], isError: true };
        const submissions = config.workSessions.getSubmissions(handoff.workSessionId);
        const pendingSubmission = submissions.find((item) => item.id === handoff.submissionId);
        const latestSubmission = submissions.reduce<typeof pendingSubmission>((latest, item) =>
          !latest || item.submissionNumber > latest.submissionNumber ? item : latest, undefined);
        if (!pendingSubmission) throw new Error("The handoff submission is not visible in this work-session context.");
        if (pendingSubmission.status !== "pending" || latestSubmission?.id !== handoff.submissionId) {
          throw new Error("Only the current pending submission can be claimed.");
        }
        if (pendingSubmission.reviewEpoch !== handoff.reviewEpoch || pendingSubmission.diffSha256 !== handoff.diffSha256
          || pendingSubmission.snapshotKind !== handoff.snapshotKind || pendingSubmission.snapshotRef !== handoff.snapshotRef) {
          throw new Error("The handoff does not match the current submission's immutable snapshot.");
        }
        const reviewerContextId = reviewClaimContextId(config, route.mode);
        if (!reviewerContextId) throw new Error("An authenticated reviewer context bound to this MCP session is required.");
        const destinationConversationMetadata = destinationConversationId
          ?? (route.mode !== "pinned_conversation"
            ? config.reviewThreads?.getById(reviewThreadId ?? "")?.hostConversationId
            : route.pinnedConversationId);
        const claimed = routes.claimHandoff({
          handoffId,
          expectedRevision,
          principalId: config.principalId ?? `role:${config.principalRole ?? "reviewer"}`,
          ownerContextId: reviewerContextId,
          reviewThreadId,
          destinationConversationId: destinationConversationMetadata,
        });
        config.eventStore.appendEvent({
          type: "review.handoff.claimed",
          sessionId: claimed.workSessionId,
          payload: { handoffId: claimed.id, revision: claimed.revision, claimedByPrincipalId: claimed.claimedByPrincipalId, claimedByOwnerContextId: claimed.claimedByOwnerContextId },
        });
        return {
          content: [{ type: "text" as const, text: `Handoff ${claimed.id} claimed for round ${claimed.roundNumber}.` }],
          structuredContent: { handoffId: claimed.id, status: claimed.status, revision: claimed.revision, roundNumber: claimed.roundNumber, claimExpiresAt: claimed.claimExpiresAt },
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  registerMutationAppTool(
    server,
    "renew_review_handoff_claim",
    {
      title: "Renew review handoff claim",
      description: "Extend the current reviewer claim before a lengthy inspection or feedback pass. Only the same authenticated reviewer can renew an unexpired claim, up to the bounded cumulative review duration.",
      inputSchema: { handoffId: z.string(), expectedRevision: z.number().int().min(1), claimLeaseMs: z.number().int().min(60_000).max(30 * 60_000).optional() },
      outputSchema: { handoffId: z.string(), status: z.string(), revision: z.number(), claimExpiresAt: z.string() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ handoffId, expectedRevision, claimLeaseMs }: { handoffId: string; expectedRevision: number; claimLeaseMs?: number }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "renew_review_handoff_claim");
      const handoff = routes?.getHandoffById(handoffId);
      if (!handoff || !hasCurrentHandoffClaim(handoff)) return forbidden(config.principalRole, "renew_review_handoff_claim");
      const route = routes?.getRouteBySession(handoff.workSessionId);
      const contextId = route ? reviewClaimContextId(config, route.mode) : undefined;
      if (!contextId || !routes) return forbidden(config.principalRole, "renew_review_handoff_claim");
      try {
        const renewed = routes.renewHandoffClaim({
          handoffId,
          expectedRevision,
          principalId: config.principalId ?? `role:${config.principalRole ?? "reviewer"}`,
          ownerContextId: contextId,
          claimLeaseMs,
        });
        config.eventStore.appendEvent({
          type: "review.handoff.claim_renewed",
          sessionId: renewed.workSessionId,
          payload: { handoffId: renewed.id, revision: renewed.revision, claimExpiresAt: renewed.claimExpiresAt },
        });
        return {
          content: [{ type: "text" as const, text: `Review claim renewed until ${renewed.claimExpiresAt}.` }],
          structuredContent: { handoffId: renewed.id, status: renewed.status, revision: renewed.revision, claimExpiresAt: renewed.claimExpiresAt! },
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  registerMutationAppTool(
    server,
    "submit_handoff_feedback",
    {
      title: "Submit handoff feedback",
      description: "Return authorized reviewer feedback through the exact claimed handoff to the original work session.",
      inputSchema: {
        handoffId: z.string(),
        expectedRevision: z.number().int().min(1),
        verdict: z.enum(["approve", "changes_requested", "reject"]),
        comments: z.string().optional(),
        requiredActions: z.array(z.string()).optional(),
        allowedNextActions: z.array(z.string()).optional(),
      },
      outputSchema: {
        status: z.string(),
        verdict: z.string(),
        submissionId: z.string().optional(),
        handoffId: z.string().optional(),
        handoffRevision: z.number().optional(),
        handoffStatus: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ handoffId, expectedRevision, verdict, comments, requiredActions, allowedNextActions }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "submit_handoff_feedback");
      if (!routes) return { content: [{ type: "text" as const, text: "Review routing is unavailable." }], isError: true };
      try {
        const handoff = routes.getHandoffById(handoffId);
        if (!handoff) return { content: [{ type: "text" as const, text: `Unknown handoff: ${handoffId}` }], isError: true };
        if (!hasCurrentHandoffClaim(handoff)) {
          return forbidden(config.principalRole, "submit_handoff_feedback");
        }
        const reviewerContextId = handoffContextId(handoff.workSessionId);
        if (!reviewerContextId) return forbidden(config.principalRole, "submit_handoff_feedback");
        const reviewerPrincipal = livePrincipalId(config);
        if (config.connectionContext && !reviewerPrincipal) {
          return forbidden(config.principalRole, "submit_handoff_feedback");
        }
        if (handoff.revision !== expectedRevision) {
          return { content: [{ type: "text" as const, text: "Stale handoff revision." }], isError: true };
        }
        const result = await config.reviewWorkflow.provideFeedback({
          sessionId: handoff.workSessionId,
          submissionId: handoff.submissionId,
          reviewerOwnerContextId: reviewerContextId,
          reviewerPrincipalId: reviewerPrincipal ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`,
          invocationOrigin: "authenticated_reviewer",
          diffSha256: handoff.diffSha256,
          reviewEpoch: handoff.reviewEpoch,
          verdict,
          comments,
          requiredActions,
          allowedNextActions,
          reviewerId: reviewerPrincipal ?? config.principalId,
        });
        return {
          content: [{ type: "text" as const, text: `Handoff ${handoff.id} feedback recorded: ${verdict}.` }],
          structuredContent: {
            status: result.status,
            verdict,
            submissionId: result.submissionId,
            handoffId: result.handoffId,
            handoffRevision: result.handoffRevision,
            handoffStatus: result.handoffStatus,
          },
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  registerAppTool(
    server,
    "get_review_handoff_status",
    {
      title: "Get review handoff status",
      description: "Read-only delivery/review status for a claimed handoff.",
      inputSchema: { handoffId: z.string() },
      outputSchema: { handoffId: z.string(), status: z.string(), revision: z.number(), claimExpiresAt: z.string().optional() },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ handoffId }: { handoffId: string }) => {
      const handoff = routes?.getHandoffById(handoffId);
      if (!handoff) return { content: [{ type: "text" as const, text: `Unknown handoff: ${handoffId}` }], isError: true };
      if (!hasCurrentHandoffClaim(handoff)) {
        return forbidden(config.principalRole, "get_review_handoff_status");
      }
      return {
        content: [{ type: "text" as const, text: `Handoff ${handoffId}: ${handoff.status}` }],
        structuredContent: { handoffId: handoff.id, status: handoff.status, revision: handoff.revision, claimExpiresAt: handoff.claimExpiresAt },
      };
    },
  );

  registerMutationAppTool(
    server,
    "release_review_handoff",
    {
      title: "Release review handoff",
      description: "Release an unused or abandoned handoff claim so another authorized reviewer can claim it.",
      inputSchema: { handoffId: z.string(), expectedRevision: z.number().int().min(1) },
      outputSchema: { handoffId: z.string(), status: z.string() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ handoffId, expectedRevision }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "release_review_handoff");
      try {
        const handoff = routes?.getHandoffById(handoffId);
        if (!handoff) return { content: [{ type: "text" as const, text: `Unknown handoff: ${handoffId}` }], isError: true };
        if (!hasCurrentHandoffClaim(handoff)) {
          return forbidden(config.principalRole, "release_review_handoff");
        }
        const route = routes!.getRouteBySession(handoff.workSessionId);
        if (!route || handoff.routeEpoch !== route.routeEpoch) throw new Error("Cannot release a handoff from a stale route epoch.");
        const released = routes!.markHandoffStatus({
          handoffId: handoff.id,
          expectedRevision,
          nextStatus: route.mode === "pinned_conversation" ? "ready" : "awaiting_attachment",
          completed: false,
        });
        config.eventStore.appendEvent({
          type: "review.handoff.released",
          sessionId: handoff.workSessionId,
          payload: { handoffId: handoff.id, releasedBy: config.principalId },
        });
        return {
          content: [{ type: "text" as const, text: `Handoff ${handoffId} released.` }],
          structuredContent: { handoffId: handoff.id, status: released.status },
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  registerAppTool(
    server,
    "get_review_handoff",
    {
      title: "Get review handoff",
      description: "Retrieve the bounded review handoff packet for an explicitly claimed reviewer context.",
      inputSchema: { handoffId: z.string() },
      outputSchema: {
        handoffId: z.string(),
        status: z.string(),
        revision: z.number(),
        workSessionId: z.string(),
        submissionId: z.string(),
        reviewEpoch: z.number(),
        snapshotKind: z.string(),
        snapshotRef: z.string(),
        diffSha256: z.string(),
        roundNumber: z.number(),
        reviewPacket: z.record(z.string(), z.unknown()),
        externalCatalogAttachments: z.array(z.object({
          attachmentId: z.string(),
          observationRecordId: z.string(),
          investigationDirection: z.string(),
          attachedAt: z.string(),
          expiresAt: z.string(),
          contentSha256: z.string(),
        })),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ handoffId }: { handoffId: string }) => {
      if (!routes) return { content: [{ type: "text" as const, text: "Review routing is unavailable." }], isError: true };
      const handoff = routes.getHandoffById(handoffId);
      if (!handoff) return { content: [{ type: "text" as const, text: `Unknown handoff: ${handoffId}` }], isError: true };
      if (!hasCurrentHandoffClaim(handoff)) {
        return forbidden(config.principalRole, "get_review_handoff");
      }
      const session = config.workSessions.get(handoff.workSessionId);
      const submission = config.workSessions.getSubmissions(handoff.workSessionId).find((item) => item.id === handoff.submissionId);
      if (!session || !submission || submission.reviewEpoch !== handoff.reviewEpoch
        || submission.diffSha256 !== handoff.diffSha256
        || submission.snapshotKind !== handoff.snapshotKind || submission.snapshotRef !== handoff.snapshotRef) {
        return { content: [{ type: "text" as const, text: "The immutable review packet no longer matches the claimed submission snapshot." }], isError: true };
      }
      const priorFeedback = config.db
        ? config.db.sqlite.prepare(`
            select submission_id as submissionId, verdict, comments,
                   required_actions_json as requiredActionsJson, created_at as createdAt
              from work_session_feedback
             where work_session_id = ? and submission_id != ?
             order by created_at desc limit 10
          `).all(handoff.workSessionId, handoff.submissionId).map((row: any) => ({
            submissionId: row.submissionId,
            verdict: row.verdict,
            comments: row.comments ?? undefined,
            requiredActions: (() => { try { return JSON.parse(row.requiredActionsJson ?? "[]") as string[]; } catch { return []; } })(),
            createdAt: row.createdAt,
          })).reverse()
        : [];
      let missionPacket: unknown;
      try { missionPacket = config.missionLedger?.getPacket(handoff.workSessionId); } catch { /* no mission packet is valid for ordinary sessions */ }
      const run = config.agentRegistry.getRunByWorkSessionId(handoff.workSessionId);
      const reviewPacket = routes.getReviewPacketByHandoff(handoff.id) ?? createReviewPacket({
        session,
        submission,
        roundNumber: handoff.roundNumber,
        objective: run?.inputPreview,
        mission: missionPacket,
        priorFeedback,
        workerExecution: resolveWorkerExecutionIdentity(config.agentRegistry, run),
      });
      const externalCatalogAttachments = config.qualificationEvidence
        ?.listHandoffObservationAttachments(handoffId)
        .map(({ attachmentId, observationRecordId, investigationDirection, attachedAt, expiresAt, contentSha256 }) => ({
          attachmentId,
          observationRecordId,
          investigationDirection,
          attachedAt,
          expiresAt,
          contentSha256,
        })) ?? [];
      return {
        content: [{ type: "text" as const, text: `Handoff ${handoffId}: ${handoff.status}` }],
        structuredContent: {
          handoffId: handoff.id,
          status: handoff.status,
          revision: handoff.revision,
          workSessionId: handoff.workSessionId,
          submissionId: handoff.submissionId,
          reviewEpoch: handoff.reviewEpoch,
          snapshotKind: handoff.snapshotKind,
          snapshotRef: handoff.snapshotRef,
          diffSha256: handoff.diffSha256,
          roundNumber: handoff.roundNumber,
          reviewPacket,
          externalCatalogAttachments,
        },
      };
    },
  );

  registerMutationAppTool(
    server,
    "submit_external_catalog_observation",
    {
      title: "Submit external catalog observation",
      description: "Persist a reviewer-submitted external-host observation and attach it to the currently claimed review handoff. A model or operator supplied registry remains operator_reported; Kontrol never promotes it to verified host registration.",
      inputSchema: {
        handoffId: z.string().min(1).max(256),
        investigationDirection: z.string().trim().min(1).max(4_000),
        soakId: z.string().min(1).max(256).optional(),
        observation: ExternalCatalogObservationSubmissionSchema,
      },
      outputSchema: {
        recordId: z.string(),
        contentSha256: z.string(),
        observationSource: z.literal("operator_reported"),
        status: z.enum(["host_capture_unsupported", "operator_reported_match", "operator_reported_mismatch"]),
        validationReasons: z.array(z.string()),
        attachmentId: z.string(),
        qualificationAssociationRecordId: z.string().optional(),
        qualificationAssociationContentSha256: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ handoffId, investigationDirection, soakId, observation }: {
      handoffId: string;
      investigationDirection: string;
      soakId?: string;
      observation: unknown;
    }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "submit_external_catalog_observation");
      if (!routes || !config.qualificationEvidence) {
        return { content: [{ type: "text" as const, text: "External catalog evidence storage is unavailable." }], isError: true };
      }
      const handoff = routes.getHandoffById(handoffId);
      if (!handoff) return { content: [{ type: "text" as const, text: `Unknown handoff: ${handoffId}` }], isError: true };
      const denied = requireWorkSessionRead(config, handoff.workSessionId);
      if (denied) return denied;
      if (!hasCurrentHandoffClaim(handoff)) {
        return forbidden(config.principalRole, "submit_external_catalog_observation");
      }
      const reviewerContextId = handoffContextId(handoff.workSessionId);
      if (!reviewerContextId) return forbidden(config.principalRole, "submit_external_catalog_observation");
      try {
        const validated = validateExternalCatalogObservation(observation);
        if (config.toolSurfaceVersion && validated.serverVersion !== config.toolSurfaceVersion) {
          return {
            content: [{ type: "text" as const, text: "The observation server version does not match this Kontrol process." }],
            structuredContent: { code: "build_identity_mismatch" },
            isError: true,
          };
        }
        const record = config.qualificationEvidence.recordExternalCatalogObservation(validated, {
          serverBuildId: config.serverConfig?.expectedBuildId,
          workSessionId: handoff.workSessionId,
          handoffId: handoff.id,
        });
        const attachment = config.qualificationEvidence.attachObservationToHandoff({
          observationRecordId: record.recordId,
          workSessionId: handoff.workSessionId,
          handoffId: handoff.id,
          reviewerPrincipalId: config.principalId ?? `role:${config.principalRole}`,
          reviewerOwnerContextId: reviewerContextId,
          investigationDirection,
        });
        let qualificationAssociation: ReturnType<NonNullable<BridgeConfig["qualificationEvidence"]>["recordQualificationAssociation"]> | undefined;
        const serverBuildId = config.serverConfig?.expectedBuildId;
        const matchingEvidence = serverBuildId
          ? config.qualificationEvidence.listRecent({
              serverBuildId,
              captureId: record.captureId,
              sessionIdSha256: record.sessionIdSha256,
              limit: 500,
            })
          : [];
        const acknowledgement = matchingEvidence.find((item) => item.recordType === "catalog_acknowledgement" && item.status === "accepted");
        const streaming = record.streamingOperationId
          ? matchingEvidence.find((item) => item.recordType === "external_sse" && item.operationId === record.streamingOperationId)
          : undefined;
        if (serverBuildId && acknowledgement && (!record.streamingOperationId || streaming)) {
          qualificationAssociation = config.qualificationEvidence.recordQualificationAssociation({
            serverBuildId,
            captureId: record.captureId,
            sessionIdSha256: record.sessionIdSha256,
            soakId: soakId ?? record.soakId,
            observationRecordId: record.recordId,
            acknowledgementRecordId: acknowledgement.recordId,
            ...(streaming?.recordType === "external_sse" ? { externalSseRecordId: streaming.recordId } : {}),
          });
        }
        config.eventStore.appendEvent({
          type: "review.handoff.external_catalog_observation_attached",
          sessionId: handoff.workSessionId,
          payload: {
            handoffId: handoff.id,
            observationRecordId: record.recordId,
            observationContentSha256: record.contentSha256,
            attachmentId: attachment.attachmentId,
            attachmentContentSha256: attachment.contentSha256,
            observationSource: record.observationSource,
            status: record.status,
            investigationDirection,
          },
        });
        return {
          content: [{ type: "text" as const, text: record.status === "host_capture_unsupported"
            ? `Observation ${record.recordId} stored. Host registry capture is unsupported; this record remains operator_reported.`
            : `Observation ${record.recordId} stored as operator_reported; it is not machine-verified host registration.` }],
          structuredContent: {
            recordId: record.recordId,
            contentSha256: record.contentSha256,
            observationSource: record.observationSource,
            status: record.status,
            validationReasons: record.validationReasons,
            attachmentId: attachment.attachmentId,
            ...(qualificationAssociation ? {
              qualificationAssociationRecordId: qualificationAssociation.recordId,
              qualificationAssociationContentSha256: qualificationAssociation.contentSha256,
            } : {}),
          },
        };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: error instanceof Error ? error.message : "Invalid external catalog observation." }],
          structuredContent: { code: error instanceof Error && "code" in error ? error.code : "invalid_observation" },
          isError: true,
        };
      }
    },
  );

  registerAppTool(
    server,
    "get_external_catalog_observation",
    {
      title: "Get external catalog observation",
      description: "Read one content-addressed external-host observation through the claimed reviewer handoff that owns it.",
      inputSchema: { recordId: z.string().min(1).max(128) },
      outputSchema: { observation: z.record(z.string(), z.unknown()) },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ recordId }: { recordId: string }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "get_external_catalog_observation");
      const record = config.qualificationEvidence?.getExternalCatalogObservation(recordId);
      if (!record) return { content: [{ type: "text" as const, text: "External catalog observation not found or expired." }], isError: true };
      const handoff = record.handoffId ? routes?.getHandoffById(record.handoffId) : undefined;
      if (!handoff || handoff.workSessionId !== record.workSessionId
        || !hasCurrentHandoffClaim(handoff)) {
        return forbidden(config.principalRole, "get_external_catalog_observation");
      }
      const denied = requireWorkSessionRead(config, handoff.workSessionId);
      if (denied) return denied;
      return {
        content: [{ type: "text" as const, text: `Observation ${record.recordId}: ${record.status} (${record.observationSource}).` }],
        structuredContent: { observation: record },
      };
    },
  );
}
