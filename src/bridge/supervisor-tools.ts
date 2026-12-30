/**
 * Supervisor tools split into:
 *   - Front slice (`registerWebUiSupervisorTools`): minimal model-facing surface
 *     inside the ChatGPT ~55-tool window (`get_supervisor_decision_input`,
 *     `submit_supervisor_decision`).
 *   - Back slice (`registerSupervisorAdminTools`): operator/human controls
 *     (`pause_supervisor_run`, `resume_supervisor_run`, `redrive_supervisor_run`).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { createHash } from "node:crypto";
import { z } from "zod/v4";
import type { BridgeConfig } from "./context.js";
import {
  requireNonAutomatedReviewer,
  resolveSupervisorActorKind,
  supervisorPacket,
} from "./context.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { registerMutationAppTool } from "./app-tool.js";
import { retryableMutationValidationResult } from "../mutation-receipts.js";
import { forbidden, isReviewer, requireMissionControlAction, requireWorkSessionMutation, workspaceAppModelAndAppMeta } from "./shared.js";
import { parseCloudSupervisorDecision } from "../supervisor-model/schema.js";
import { CLOUD_SUPERVISOR_SYSTEM_INSTRUCTIONS } from "../supervisor-model/packet.js";
import {
  authorizeWebUiClientSupervisorDelivery,
  authorizeWebUiTurn,
  resolveDeliverySettlementAuthority,
} from "../review-browser/turn-authority.js";
import {
  hashNormalizedSettlementRequest,
  recordDeliverySettlementCommit,
  sha256Hex,
} from "../review-browser/settlement-provenance.js";
import { evaluateSupervisorMutationAuthority } from "../supervisor/action-authority.js";
import { normalizeWorkspaceSnapshotIdentity } from "../review-checkpoints.js";

/**
 * Minimal model-facing WebUI supervisor surface registered in the FRONT slice
 * (within the ChatGPT ~55-tool window).
 */
export function registerWebUiSupervisorTools(server: McpServer, config: BridgeConfig): void {
  registerAppTool(
    server,
    "get_supervisor_decision_input",
    {
      title: "Get canonical supervisor decision input",
      description: "Retrieve the exact canonical, bounded evaluation payload for one pending WebUI supervisor decision turn. Requires exact decisionId and deliveryId. Persists an input-delivery receipt required before approval_pending can be settled.",
      inputSchema: {
        decisionId: z.string().min(1),
        deliveryId: z.string().min(1),
        settlementCapability: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("Opaque capability included only in the exact browser-delivered supervisor decision packet. Valid only for that delivery."),
        routeEpoch: z.number().int().positive().optional().describe("Exact routeEpoch of the supervisor delivery."),
      },
      outputSchema: {
        decisionId: z.string(),
        deliveryId: z.string(),
        workSessionId: z.string(),
        inputSha256: z.string(),
        supervisorRevision: z.number(),
        submissionId: z.string(),
        reviewEpoch: z.number(),
        inspectionComplete: z.boolean(),
        inputTruncated: z.boolean(),
        systemInstructions: z.string(),
        canonicalPayload: z.unknown(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ decisionId, deliveryId, settlementCapability, routeEpoch }) => {
      const routeAuth = deliveryId && config.db
        ? resolveDeliverySettlementAuthority(config.db, deliveryId)
        : undefined;
      const isRouteDeliveryScoped = routeAuth?.found === true && routeAuth.settlementMode === "delivery_scoped_client";
      const deliveryScopedClient = isRouteDeliveryScoped
        || (config.principalRole === "client" && Boolean(settlementCapability));
      if (!deliveryScopedClient && !isReviewer(config.principalRole)) return forbidden(config.principalRole, "get_supervisor_decision_input");
      if (!config.modelDecisions || !config.missionLedger || !config.supervisorRuns) {
        return { content: [{ type: "text" as const, text: "Supervisor decision subsystems are unavailable." }], isError: true };
      }
      const existing = config.modelDecisions.getById(decisionId);
      if (!existing) {
        return { content: [{ type: "text" as const, text: `Supervisor decision ${decisionId} was not found.` }], isError: true };
      }
      if (!config.db) {
        return { content: [{ type: "text" as const, text: "Database handle is required for WebUI turn authority." }], isError: true };
      }
      let attemptIdForReceipt: string;
      if (deliveryScopedClient) {
        const auth = authorizeWebUiClientSupervisorDelivery({
          database: config.db,
          deliveryId,
          settlementCapability,
          authenticatedPrincipalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
          authenticatedConnectorIdentity: config.connectionContext?.connectorIdentity,
          workSessionId: existing.workSessionId,
          decisionId: existing.id,
          routeEpoch,
        });
        if (!auth.ok) {
          return { content: [{ type: "text" as const, text: `Forbidden (${auth.code}): ${auth.message}` }], isError: true };
        }
        attemptIdForReceipt = auth.envelope.attemptId;
      } else {
        const turn = authorizeWebUiTurn({
          database: config.db,
          attemptId: deliveryId,
          authenticatedPrincipalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
          expectedProtocol: "kontrol.webui-supervisor-decision.v1",
          workSessionId: existing.workSessionId,
          resourceId: existing.id,
        });
        if (!turn.ok) {
          return { content: [{ type: "text" as const, text: `Forbidden (${turn.code}): ${turn.message}` }], isError: true };
        }
        attemptIdForReceipt = turn.attemptId;
      }

      // P0: Load the EXACT immutable persisted canonical input (never rebuild
      // from mutable agent-registry or mission projections).
      const persistedInput = config.modelDecisions.getPersistedInput(existing.id);
      if (!persistedInput) {
        return {
          content: [{ type: "text" as const, text: `Persisted canonical supervisor input for decision ${decisionId} is unavailable.` }],
          isError: true,
        };
      }
      const verifiedSha256 = createHash("sha256").update(persistedInput.canonicalInputJson).digest("hex");
      const currentRun = config.supervisorRuns.getByWorkSession(existing.workSessionId);
      const currentSubmission = config.workSessions.get(existing.workSessionId)?.latestSubmission;
      const currentSnapshot = currentSubmission ? normalizeWorkspaceSnapshotIdentity(currentSubmission) : undefined;
      if (
        verifiedSha256 !== existing.inputSha256
        || persistedInput.inputSha256 !== existing.inputSha256
        || !currentRun
        || currentRun.revision !== existing.supervisorRevision
        || !currentSubmission
        || currentSubmission.id !== existing.submissionId
        || currentSubmission.reviewEpoch !== existing.reviewEpoch
        || (existing.snapshotKind && currentSnapshot?.kind !== existing.snapshotKind)
        || (existing.snapshotRef && currentSnapshot?.ref !== existing.snapshotRef)
      ) {
        return {
          content: [{ type: "text" as const, text: `Supervisor decision ${decisionId} input is stale or failed integrity verification.` }],
          isError: true,
        };
      }

      // Persist durable input-delivery receipt bound to this exact attempt and SHA.
      config.modelDecisions.recordInputDelivery(existing.id, {
        inputSha256: existing.inputSha256,
        attemptId: attemptIdForReceipt,
      });

      let canonicalPayload: unknown;
      try {
        canonicalPayload = JSON.parse(persistedInput.canonicalInputJson);
      } catch {
        canonicalPayload = persistedInput.canonicalInputJson;
      }

      return {
        content: [{
          type: "text" as const,
          text: `Canonical supervisor input delivered for decision ${existing.id} (inputSha256=${existing.inputSha256}, inspectionComplete=${existing.inspectionComplete}, inputTruncated=${existing.inputTruncated}).`,
        }],
        structuredContent: {
          decisionId: existing.id,
          deliveryId: attemptIdForReceipt,
          workSessionId: existing.workSessionId,
          inputSha256: existing.inputSha256,
          supervisorRevision: existing.supervisorRevision,
          submissionId: existing.submissionId,
          reviewEpoch: existing.reviewEpoch,
          inspectionComplete: existing.inspectionComplete,
          inputTruncated: existing.inputTruncated,
          systemInstructions: CLOUD_SUPERVISOR_SYSTEM_INSTRUCTIONS,
          canonicalPayload,
        },
      };
    },
  );

  registerMutationAppTool(
    server,
    "submit_supervisor_decision",
    {
      title: "Submit structured supervisor decision",
      description: "Settle one pending WebUI-guarded supervisor evaluation decision with a strict structured verdict. Reviewer-only; binds exact decisionId, deliveryId, inputSha256, supervisorRevision, submissionId, and reviewEpoch. Prose never approves or settles a decision; Kontrol reconciles this candidate against deterministic evidence.",
      inputSchema: {
        decisionId: z.string().min(1),
        deliveryId: z.string().min(1),
        settlementCapability: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("Opaque capability included only in the exact browser-delivered supervisor decision packet. Valid only for that delivery."),
        routeEpoch: z.number().int().positive().optional().describe("Exact routeEpoch of the supervisor delivery."),
        inputSha256: z.string().min(1),
        supervisorRevision: z.number().int().positive(),
        submissionId: z.string().min(1),
        reviewEpoch: z.number().int().nonnegative(),
        decision: z.enum(["approval_pending", "correction_pending", "awaiting_human"]),
        summary: z.string().trim().min(1).max(4_000),
        reasons: z.array(z.string().trim().min(1).max(2_000)).max(30).default([]),
        findings: z.array(z.unknown()).max(50).default([]),
        workOrder: z.unknown().optional(),
        routing: z.unknown().optional(),
        requestedVerification: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
        uncertainty: z.array(z.unknown()).max(30).default([]),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        status: z.enum(["committed", "duplicate"]),
        decisionId: z.string(),
        workSessionId: z.string(),
        decision: z.string(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    config,
    async (input) => {
      const retryableValidationError = (text: string) => retryableMutationValidationResult({
        content: [{ type: "text" as const, text }],
        isError: true as const,
      });

      // Phase 1 (Pre-commit): authenticate exact delivery, validate structure,
      // check phase guard, and verify canonical input delivery BEFORE any durable
      // mutation. All pre-commit rejections are marked retryable so a corrected
      // follow-up call on the same deliveryId is never poisoned by the receipt.
      const submitRouteAuth = input.deliveryId && config.db
        ? resolveDeliverySettlementAuthority(config.db, input.deliveryId)
        : undefined;
      const isRouteDeliveryScoped = submitRouteAuth?.found === true
        && submitRouteAuth.settlementMode === "delivery_scoped_client";
      const deliveryScopedClient = isRouteDeliveryScoped
        || (config.principalRole === "client" && Boolean(input.settlementCapability));
      if (!deliveryScopedClient && !isReviewer(config.principalRole)) return retryableMutationValidationResult(forbidden(config.principalRole, "submit_supervisor_decision"));
      if (!config.modelDecisions) {
        return retryableValidationError("Supervisor decision store is unavailable.");
      }
      const existing = config.modelDecisions.getById(input.decisionId);
      if (!existing) {
        return retryableValidationError(`Supervisor decision ${input.decisionId} was not found.`);
      }
      if (!config.db) {
        return retryableValidationError("Database handle is required for WebUI turn authority.");
      }

      // P0-2 (fresh context authority): authorize the exact durable browser turn.
      let authorizedAttemptId: string;
      let authorizedRouteEpoch: number | undefined;
      if (deliveryScopedClient) {
        const auth = authorizeWebUiClientSupervisorDelivery({
          database: config.db,
          deliveryId: input.deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
          authenticatedConnectorIdentity: config.connectionContext?.connectorIdentity,
          workSessionId: existing.workSessionId,
          decisionId: existing.id,
          routeEpoch: input.routeEpoch,
          allowAlreadySettled: existing.dispatchState === "completed",
        });
        if (!auth.ok) {
          return retryableValidationError(`Forbidden (${auth.code}): ${auth.message}`);
        }
        authorizedAttemptId = auth.envelope.attemptId;
        authorizedRouteEpoch = auth.envelope.routeEpoch;
      } else {
        const turn = authorizeWebUiTurn({
          database: config.db,
          attemptId: input.deliveryId,
          authenticatedPrincipalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
          expectedProtocol: "kontrol.webui-supervisor-decision.v1",
          workSessionId: existing.workSessionId,
          resourceId: existing.id,
          allowAlreadySettled: existing.dispatchState === "completed",
        });
        if (!turn.ok) {
          return retryableValidationError(`Forbidden (${turn.code}): ${turn.message}`);
        }
        authorizedAttemptId = turn.attemptId;
        authorizedRouteEpoch = turn.routeEpoch;
      }

      // Exact state binding: reject stale tabs, wrong submissions, or superseded decisions.
      if (existing.dispatchState === "superseded") {
        return retryableValidationError(`Supervisor decision ${input.decisionId} is already superseded.`);
      }
      if (
        existing.inputSha256 !== input.inputSha256
        || existing.supervisorRevision !== input.supervisorRevision
        || existing.submissionId !== input.submissionId
        || existing.reviewEpoch !== input.reviewEpoch
      ) {
        return retryableValidationError(`Supervisor decision ${input.decisionId} binding mismatch (inputSha256, revision, submissionId, or reviewEpoch does not match).`);
      }

      const parsed = parseCloudSupervisorDecision({
        decision: input.decision,
        summary: input.summary,
        reasons: input.reasons ?? [],
        findings: input.findings ?? [],
        ...(input.workOrder !== undefined ? { workOrder: input.workOrder } : {}),
        ...(input.routing !== undefined ? { routing: input.routing } : {}),
        ...(input.requestedVerification !== undefined ? { requestedVerification: input.requestedVerification } : {}),
        uncertainty: input.uncertainty ?? [],
      });
      if (!parsed.ok) {
        return retryableValidationError(parsed.message);
      }

      const responseSha256 = createHash("sha256").update(JSON.stringify(parsed.decision)).digest("hex");

      // Idempotent replay of an already-committed decision succeeds even after
      // the supervisor has already advanced to the next revision.
      if (existing.dispatchState === "completed") {
        if (existing.responseSha256 === responseSha256) {
          return {
            content: [{ type: "text" as const, text: `Supervisor decision ${existing.id} was already committed (idempotent replay).` }],
            structuredContent: { status: "duplicate" as const, decisionId: existing.id, workSessionId: existing.workSessionId, decision: parsed.decision.decision },
          };
        }
        // Post-commit conflicting content is NOT retryable — finalize as conflict.
        return { content: [{ type: "text" as const, text: `Supervisor decision ${existing.id} was already committed with different content.` }], isError: true };
      }

      // P0-2 (supervisor-phase guard): verify semantic_decision is legal right now.
      const currentRun = config.supervisorRuns?.getByWorkSession(existing.workSessionId);
      const currentSession = config.workSessions.get(existing.workSessionId);
      const phaseDecision = evaluateSupervisorMutationAuthority({
        run: currentRun,
        session: currentSession,
        actorKind: deliveryScopedClient ? "webui_automation" : resolveSupervisorActorKind(config),
        mutation: "semantic_decision",
      });
      if (!phaseDecision.allowed) {
        return retryableValidationError(`Forbidden (${phaseDecision.code}): ${phaseDecision.reason}`);
      }

      // P0-4: Automatic approval recommendation requires durable canonical input
      // delivery for this exact delivery attempt and inputSha256.
      if (parsed.decision.decision === "approval_pending") {
        if (
          existing.inputDeliveredSha256 !== existing.inputSha256
          || existing.inputDeliveryAttemptId !== authorizedAttemptId
        ) {
          return retryableValidationError(
            `Approval rejected (fail-closed): exact canonical input was not durably delivered for delivery ${authorizedAttemptId}. Call get_supervisor_decision_input first.`,
          );
        }
      }

      const currentSubmission = currentSession?.latestSubmission;
      if (
        !currentRun
        || currentRun.revision !== existing.supervisorRevision
        || !currentSubmission
        || currentSubmission.id !== existing.submissionId
        || currentSubmission.reviewEpoch !== existing.reviewEpoch
      ) {
        config.modelDecisions.markSuperseded(existing.id, "Rejected stale submit_supervisor_decision after supervisor revision or submission advanced.");
        return { content: [{ type: "text" as const, text: `Supervisor decision ${input.decisionId} is stale: mission state has already advanced.` }], isError: true };
      }

      // Phase 2 (Authoritative commit): atomic compare-and-swap decision commit
      // + immutable delivery settlement provenance inside ONE SQLite transaction.
      // Any post-commit failure is NEVER marked retryable.
      const commitResponse = {
        content: [{ type: "text" as const, text: `Supervisor decision ${existing.id} committed (${parsed.decision.decision}); supervisor notified for deterministic reconciliation.` }],
        structuredContent: { status: "committed" as const, decisionId: existing.id, workSessionId: existing.workSessionId, decision: parsed.decision.decision },
      };
      const replayResponse = {
        content: [{ type: "text" as const, text: `Supervisor decision ${existing.id} was already committed (idempotent replay).` }],
        structuredContent: { status: "duplicate" as const, decisionId: existing.id, workSessionId: existing.workSessionId, decision: parsed.decision.decision },
      };
      const settlementPrincipal = config.connectionContext?.authenticatedPrincipalId ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
      const routeRow = config.reviewRoutes?.getRouteBySession(existing.workSessionId);
      const observedConnector = config.connectionContext?.connectorIdentity?.trim() || undefined;
      const { committed: commitResult, freshTargets } = config.db.sqlite.transaction(() => {
        const committed = config.modelDecisions!.commitDecision({
          id: existing.id,
          expectedStates: ["pending", "dispatched"],
          providerResponseId: authorizedAttemptId,
          responseSha256,
          normalizedDecision: parsed.decision,
        });
        let settledFreshTargets: Array<{ profileId: string; targetId: string }> = [];
        if (committed.status === "committed") {
          recordDeliverySettlementCommit(config.db!, {
            deliveryId: authorizedAttemptId,
            protocol: "kontrol.webui-supervisor-decision.v1",
            authorityKind: deliveryScopedClient ? "delivery_scoped_client" : "authenticated_reviewer",
            principalId: settlementPrincipal,
            ...(observedConnector ? { connectorIdentity: observedConnector } : {}),
            provider: routeRow?.webuiProvider ?? "chatgpt",
            settlementMode: routeRow?.settlementMode ?? (deliveryScopedClient ? "delivery_scoped_client" : "reviewer_only"),
            ...(input.settlementCapability ? { capabilitySha256: sha256Hex(input.settlementCapability) } : {}),
            normalizedRequestSha256: hashNormalizedSettlementRequest("submit_supervisor_decision", input),
            resourceId: existing.id,
            workSessionId: existing.workSessionId,
            routeId: routeRow?.id,
            routeEpoch: authorizedRouteEpoch ?? routeRow?.routeEpoch ?? 1,
            outcomeId: existing.id,
            result: replayResponse,
          });
          // P1 (Section 8): Settle durable browser-turn + thread-message state
          // INSIDE the same authoritative SQLite transaction (using SQLite
          // savepoint composition) so a crash immediately after commit can
          // NEVER leave a committed decision with an unsettled browser turn.
          // External Chrome tab closing remains strictly outside SQLite below.
          settledFreshTargets = config.reviewBrowserJobs?.settleForSupervisorDecision({
            decisionId: existing.id,
            ...(authorizedRouteEpoch !== undefined ? { routeEpoch: authorizedRouteEpoch } : {}),
          }) ?? [];
          // P1 #9: Persist durable reconciliation intent INSIDE the authoritative
          // decision transaction so process crashes before onSupervisorResume
          // still recover downstream progression automatically after restart.
          if (!config.dispatchOutbox?.hasActive("supervisor.evaluation.reconcile", existing.supervisorRunId)) {
            config.dispatchOutbox?.enqueue({
              eventType: "supervisor.evaluation.reconcile",
              aggregateId: existing.supervisorRunId,
              aggregateRevision: existing.supervisorRevision,
              payload: { workSessionId: existing.workSessionId, decisionId: existing.id },
            });
          }
        }
        return { committed, freshTargets: settledFreshTargets };
      })();
      if (commitResult.status === "already_committed") {
        return replayResponse;
      }
      if (commitResult.status === "conflict") {
        return { content: [{ type: "text" as const, text: `Conflict: supervisor decision ${existing.id} was already committed with different content.` }], isError: true };
      }
      if (commitResult.status !== "committed") {
        return retryableValidationError(`Supervisor decision ${existing.id} could not be committed (state: ${commitResult.status}).`);
      }

      // External Chrome tab cleanup runs strictly outside the SQLite transaction.
      for (const target of freshTargets) {
        await config.reviewBrowserController?.closeFreshTurnTarget(target.profileId, target.targetId).catch(() => undefined);
      }

      config.eventStore.appendEvent({
        type: "supervisor.webui_decision.committed",
        sessionId: existing.workSessionId,
        payload: {
          decisionId: existing.id,
          deliveryId: authorizedAttemptId,
          supervisorRunId: existing.supervisorRunId,
          supervisorRevision: existing.supervisorRevision,
          submissionId: existing.submissionId,
          reviewEpoch: existing.reviewEpoch,
          decision: parsed.decision.decision,
        },
      });
      // P0-11: Wake the supervisor directly in addition to the durable event log.
      config.onSupervisorResume?.(existing.workSessionId);

      return commitResponse;
    },
  );
}

/**
 * Operator/human supervisor administration tools registered in the BACK slice.
 * Automated WebUI reviewers are explicitly forbidden from invoking these.
 */
export function registerSupervisorAdminTools(server: McpServer, config: BridgeConfig): void {
  registerMutationAppTool(
    server,
    "pause_supervisor_run",
    {
      title: "Pause autonomous supervision",
      description: "Durably pause new supervisor actions without cancelling the mission or deleting its recovery state.",
      inputSchema: { workSessionId: z.string(), expectedRevision: z.number().int().positive(), clientMutationId: z.string().min(1).max(200).optional() },
      outputSchema: { packet: z.unknown() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    config,
    async ({ workSessionId, expectedRevision }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "pause_supervisor_run");
      const autoDenied = requireNonAutomatedReviewer(config, "pause_supervisor_run");
      if (autoDenied) return autoDenied;
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      const missionActionDenied = requireMissionControlAction(config, "pause_supervisor_run", { requireMissionLedger: false });
      if (missionActionDenied) return missionActionDenied;
      const current = config.supervisorRuns?.getByWorkSession(workSessionId);
      const paused = current && config.supervisorRuns?.pause(current.id, expectedRevision);
      if (!paused) return { content: [{ type: "text" as const, text: "Supervisor run was not found or changed concurrently." }], isError: true };
      config.eventStore.appendEvent({ type: "supervisor.run.paused", sessionId: workSessionId, payload: { supervisorRunId: paused.id, revision: paused.revision } });
      return { content: [{ type: "text" as const, text: "Supervisor paused." }], structuredContent: { packet: await supervisorPacket(config, workSessionId) } };
    },
  );

  registerMutationAppTool(
    server,
    "resume_supervisor_run",
    {
      title: "Resume autonomous supervision",
      description: "Resume a paused supervisor run from its exact prior durable state.",
      inputSchema: { workSessionId: z.string(), expectedRevision: z.number().int().positive(), clientMutationId: z.string().min(1).max(200).optional() },
      outputSchema: { packet: z.unknown() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    config,
    async ({ workSessionId, expectedRevision }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "resume_supervisor_run");
      const autoDenied = requireNonAutomatedReviewer(config, "resume_supervisor_run");
      if (autoDenied) return autoDenied;
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      const missionActionDenied = requireMissionControlAction(config, "resume_supervisor_run", { requireMissionLedger: false });
      if (missionActionDenied) return missionActionDenied;
      const current = config.supervisorRuns?.getByWorkSession(workSessionId);
      const resumed = current && config.supervisorRuns?.resume(current.id, expectedRevision);
      if (!resumed) return { content: [{ type: "text" as const, text: "Supervisor run was not paused or changed concurrently." }], isError: true };
      config.eventStore.appendEvent({ type: "supervisor.run.resumed", sessionId: workSessionId, payload: { supervisorRunId: resumed.id, revision: resumed.revision, status: resumed.status } });
      config.onSupervisorResume?.(workSessionId);
      return { content: [{ type: "text" as const, text: "Supervisor resumed." }], structuredContent: { packet: await supervisorPacket(config, workSessionId) } };
    },
  );

  registerMutationAppTool(
    server,
    "redrive_supervisor_run",
    {
      title: "Redrive stalled supervisor run",
      description: "Requeue a dead-lettered supervisor action after reviewer intervention, preserving its durable audit trail.",
      inputSchema: { workSessionId: z.string(), expectedRevision: z.number().int().positive(), clientMutationId: z.string().min(1).max(200).optional() },
      outputSchema: { redriven: z.number(), packet: z.unknown() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    config,
    async ({ workSessionId, expectedRevision }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "redrive_supervisor_run");
      const autoDenied = requireNonAutomatedReviewer(config, "redrive_supervisor_run");
      if (autoDenied) return autoDenied;
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      const missionActionDenied = requireMissionControlAction(config, "redrive_supervisor_run", { requireMissionLedger: false });
      if (missionActionDenied) return missionActionDenied;
      const outbox = config.dispatchOutbox;
      if (!outbox) return { content: [{ type: "text" as const, text: "Dispatch outbox is unavailable." }], isError: true };
      const run = config.supervisorRuns?.getByWorkSession(workSessionId);
      if (!run || run.status !== "awaiting_human" || run.revision !== expectedRevision) return { content: [{ type: "text" as const, text: "Supervisor run is not an unchanged human-intervention checkpoint." }], isError: true };
      const events = outbox.listByAggregate(run.id);
      let redriven = 0;
      for (const event of events) {
        if (event.status === "dead_lettered" && outbox.redriveDeadLetter(event.eventType, event.aggregateId, event.aggregateRevision)) redriven += 1;
      }
      if (!redriven) return { content: [{ type: "text" as const, text: "No dead-lettered supervisor action exists to redrive." }], isError: true };
      const dead = events.filter((event) => event.status === "dead_lettered");
      const nextStatus = dead.some((event) => event.eventType === "supervisor.correction.requested") ? "correction_pending" : dead.some((event) => event.eventType === "supervisor.approval.requested") ? "approval_pending" : "verification_pending";
      config.supervisorRuns?.transition({ id: run.id, expectedStatus: "awaiting_human", expectedRevision, nextStatus });
      config.eventStore.appendEvent({ type: "supervisor.run.redriven", sessionId: workSessionId, payload: { supervisorRunId: run.id, redriven, nextStatus } });
      return { content: [{ type: "text" as const, text: `Redrove ${redriven} supervisor action(s).` }], structuredContent: { redriven, packet: await supervisorPacket(config, workSessionId) } };
    },
  );
}

/** Combined registrar retained for standalone tests. */
export function registerSupervisorTools(server: McpServer, config: BridgeConfig): void {
  registerWebUiSupervisorTools(server, config);
  registerSupervisorAdminTools(server, config);
}
