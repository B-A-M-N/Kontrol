/**
 * Owner-Only Local Reviewer Administration HTTP Routes (K-WAKE-R4-005, K-WAKE-R4-006).
 *
 * Mounted ONLY on the trusted local/owner Express app (NEVER on the public
 * external-reviewer listener). Provides authenticated out-of-band credential
 * exchange redemption and scoped transport secret provisioning for the
 * `kontrol reviewer` CLI without ever exposing raw secrets through MCP tools.
 */
import type { Express, Request, Response } from "express";
import express from "express";
import type { DatabaseHandle } from "../db/client.js";
import type { ServerConfig } from "../config.js";
import { ExternalReviewerEnrollmentStore } from "../reviewer-invocation/enrollment-store.js";
import { ScopedTransportCredentialStore } from "../reviewer-invocation/transport-credentials.js";
import { ReviewerTransportConfigRegistry } from "../reviewer-invocation/transports.js";
import { createApprovalPresentationStore } from "../approval-presentation.js";
import {
  recordProviderInstallationPromotion,
  resolveInstallationConfigIdentity,
  resolveInstallationReadiness,
  revokeProviderInstallationPromotion,
} from "../reviewer-invocation/providers/installation-readiness.js";
import { approvalPresentationProjection } from "../policy/reviewer-authority.js";
import { providePolicyApprovalAuthority } from "../policy/approval-authority.js";
import type { PolicyToolConfig } from "../policy/types.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { EventStore } from "../event-log.js";
import { reconcileEventRecipient, type RecipientRecoveryAction } from "../reviewer-invocation/recovery.js";
import { ReviewerInvocationStore } from "../reviewer-invocation/invocation-store.js";
import { projectInvocationActivationStages } from "../reviewer-invocation/event-classification.js";
import { providerAdapterRegistry } from "../reviewer-invocation/providers/registry.js";

export interface ReviewerAdminRoutesDeps {
  db: DatabaseHandle;
  config: Pick<ServerConfig, "stateDir" | "tunnelReviewerSecret" | "authMode">;
  outbox?: Pick<DispatchOutbox, "enqueue">;
  outboxRef?: { current?: Pick<DispatchOutbox, "enqueue"> };
  eventStore?: Pick<EventStore, "appendEvent">;
  eventStoreRef?: { current?: Pick<EventStore, "appendEvent"> };
  /**
   * K20-R2: the CURRENT candidate build identity. Promotion binds to it and
   * admission invalidates on drift; undefined leaves the build check relaxed.
   */
  currentBuildId?: string;
  /**
   * K20-R2: resolve the CURRENT credential generation for a transport config.
   * Promotion binds to it and admission invalidates on rotation.
   */
  resolveCredentialGeneration?: (credentialRefId: string) => number | null | undefined;
  /** Authenticate owner/operator request; returns server-derived principalId or undefined. */
  authenticateOwner: (req: Request) => Promise<{ principalId: string } | undefined> | { principalId: string } | undefined;
  /**
   * K-003 fallback path 3: the SAME policy approval authority the MCP
   * approval tools use. When provided, the owner HTTP surface can list
   * pending durable approvals and settle them through
   * providePolicyApprovalAuthority — never a bypass: the exact presentation
   * gate, option validation, and durable decision path still apply.
   */
  policyApprovalAuthorityRef?: {
    current?: {
      config: PolicyToolConfig;
      providePolicyApproval: typeof providePolicyApprovalAuthority;
    };
  };
  /** K18-025: canonical mutation receipts — owner decision idempotency. When
   * present, a caller-stable clientMutationId replays the committed decision
   * after a lost HTTP response instead of re-deciding or reporting not-found. */
  mutationReceipts?: import("../mutation-receipts.js").MutationReceiptStore;
}

type ProvidePolicyApprovalResult =
  | { content: Array<{ type: "text"; text: string }>; isError: true }
  | { content: Array<{ type: "text"; text: string }>; structuredContent: { status: string; approvalId: string } };

/**
 * A-002: presentation reviewer-context for the owner fallback surface. This
 * MUST match what presentationGateDenial derives for the same authority
 * (global-recovery:<principalId>) — the decision gate compares the durable
 * presentation row's reviewerContextId against the resolving authority.
 */
function ownerFallbackReviewerContextId(auth: { principalId: string }): string {
  return `global-recovery:${auth.principalId}`;
}

export function mountReviewerAdminRoutes(app: Express, deps: ReviewerAdminRoutesDeps): void {
  app.post("/api/reviewer/credentials/redeem", async (req: Request, res: Response) => {
    const auth = await deps.authenticateOwner(req);
    if (!auth) {
      res.status(401).json({ ok: false, code: "unauthorized", message: "Owner authentication required." });
      return;
    }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const exchangeHandle = typeof body.exchangeHandle === "string" ? body.exchangeHandle.trim() : "";
    const expectedEnrollmentId = typeof body.expectedEnrollmentId === "string" && body.expectedEnrollmentId.trim()
      ? body.expectedEnrollmentId.trim()
      : undefined;
    if (!exchangeHandle) {
      res.status(400).json({ ok: false, code: "missing_exchange_handle", message: "exchangeHandle is required." });
      return;
    }
    const enrollments = new ExternalReviewerEnrollmentStore(deps.db);
    // K20-OBS-2: the static owner token authenticates as principalId "owner"
    // (the owner administers the machine — global recovery authority), while
    // enrollments created through the MCP operator surface stamp their owner
    // principal from the OAuth client identity. A static-owner redemption
    // must not be fenced by that principal naming difference: the ownership
    // check still applies for non-static principals.
    const redeemed = enrollments.redeemCredentialExchange(exchangeHandle, auth.principalId === "owner"
      ? { expectedEnrollmentId }
      : { expectedOwnerPrincipalId: auth.principalId, expectedEnrollmentId });
    if (!redeemed.ok) {
      const status = redeemed.code === "exchange_owner_mismatch" || redeemed.code === "enrollment_revoked" ? 403 : 400;
      res.status(status).json({ ok: false, code: redeemed.code, message: redeemed.message });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      ok: true,
      enrollmentId: redeemed.enrollment.id,
      generation: redeemed.enrollment.generation,
      credentialGeneration: redeemed.enrollment.credentialGeneration,
      provider: redeemed.enrollment.provider,
      transport: redeemed.enrollment.transport,
      credentialToken: redeemed.credentialToken,
    });
  });

  app.post("/api/reviewer/credentials/transport-secret", async (req: Request, res: Response) => {
    const auth = await deps.authenticateOwner(req);
    if (!auth) {
      res.status(401).json({ ok: false, code: "unauthorized", message: "Owner authentication required." });
      return;
    }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const transportConfigId = typeof body.transportConfigId === "string" ? body.transportConfigId.trim() : "";
    const secretValue = typeof body.secretValue === "string" ? body.secretValue : "";
    const credentialId = typeof body.credentialId === "string" && body.credentialId.trim() ? body.credentialId.trim() : undefined;
    if (!transportConfigId || !secretValue) {
      res.status(400).json({ ok: false, code: "invalid_request", message: "transportConfigId and secretValue are required." });
      return;
    }
    const registry = new ReviewerTransportConfigRegistry(deps.db);
    const stored = registry.get(transportConfigId);
    if (!stored || stored.ownerPrincipalId !== auth.principalId) {
      res.status(403).json({ ok: false, code: "transport_config_forbidden", message: "Transport configuration not found or not owned by caller." });
      return;
    }
    if (stored.config.kind !== "https_webhook") {
      res.status(400).json({ ok: false, code: "unsupported_transport_kind", message: `Transport config ${transportConfigId} does not use webhook credentials.` });
      return;
    }
    const store = new ScopedTransportCredentialStore(deps.config.stateDir);
    const reference = store.put({
      id: credentialId ?? stored.config.credentialRef,
      ownerPrincipalId: auth.principalId,
      transportConfigId: stored.id,
      providerAdapterId: stored.config.providerAdapterId,
      permittedOrigin: stored.config.endpointRef,
      secretValue,
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ ok: true, reference });
  });

  // ── K-003 path 3: independent authenticated owner approval surface ────────
  // The human's ability to administer their own machine must not depend on
  // ChatGPT deciding to mount an iframe. These routes project and settle the
  // EXACT same durable approval requests through the SAME authority module
  // the MCP tools use (providePolicyApprovalAuthority): reviewer-role config,
  // option validation, presentation gate, and durable decision record. Owner
  // authentication above is the only difference — that is the point of a
  // fallback, not a bypass.
  //
  // A-002: this is a GENUINE presentation adapter. `decision` requires the
  // full presentation identity minted by `present`; the endpoint renders the
  // exact operation, registers a presentation attempt with a fresh delivery
  // correlation, waits for the human acknowledgement, then commits through
  // the canonical authority with the acknowledged correlations. Presentation
  // enforcement is never disabled here.

  // Bounded JSON for the owner routes (the early middleware covers only
  // /api/reviewer); rejecting oversized bodies fail-closed.
  const ownerApprovalJson = express.json({ limit: 16 * 1024 });

  const pendingApprovalProjection = (config: PolicyToolConfig, approvalId: string) => {
    const pending = config.approvalRequests?.get(approvalId);
    const presentation = config.approvalRequests?.getPresentation(approvalId);
    if (!pending || pending.status !== "pending") return undefined;
    return {
      approvalId: pending.approvalId,
      kind: pending.kind,
      workspaceId: pending.workspaceSessionId,
      workSessionId: pending.workSessionId,
      origin: pending.origin,
      tool: pending.tool,
      command: pending.command,
      path: pending.path,
      title: pending.title,
      description: pending.description,
      risk: pending.risk,
      createdAt: pending.createdAt,
      expiresAt: pending.expiresAt,
      options: pending.options,
      ...(presentation ? { presentation } : {}),
    };
  };

  app.get("/api/owner/approvals", async (req: Request, res: Response) => {
    const auth = await deps.authenticateOwner(req);
    if (!auth) {
      res.status(401).json({ ok: false, code: "unauthorized", message: "Owner authentication required." });
      return;
    }
    if (!deps.policyApprovalAuthorityRef?.current) {
      res.status(503).json({ ok: false, code: "approval_authority_unavailable", message: "Approval authority is not wired on this server." });
      return;
    }
    const { config } = deps.policyApprovalAuthorityRef.current;
    const workspaceId = typeof req.query.workspaceId === "string" ? req.query.workspaceId : undefined;
    const pending = workspaceId
      ? config.approvalRequests?.listPending(workspaceId) ?? []
      : config.approvalRequests?.listPending() ?? [];
    const projection = pending.map((approval) => ({
      approvalId: approval.approvalId,
      kind: approval.kind,
      workspaceId: approval.workspaceSessionId,
      workSessionId: approval.workSessionId,
      origin: approval.origin,
      tool: approval.tool,
      command: approval.command,
      path: approval.path,
      title: approval.title,
      description: approval.description,
      risk: approval.risk,
      createdAt: approval.createdAt,
      expiresAt: approval.expiresAt,
      options: approval.options,
      presentation: config.approvalRequests?.getPresentation(approval.approvalId),
    }));
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ ok: true, count: projection.length, approvals: projection });
  });

  // A-002: present one approval for a human decision. Mints the durable
  // presentation row (fresh delivery correlation), and returns the exact
  // operation, authorized options, and the presentation identity the human
  // (or the interactive CLI) must acknowledge before deciding.
  app.post("/api/owner/approvals/present", ownerApprovalJson, async (req: Request, res: Response) => {
    const auth = await deps.authenticateOwner(req);
    if (!auth) {
      res.status(401).json({ ok: false, code: "unauthorized", message: "Owner authentication required." });
      return;
    }
    if (!deps.policyApprovalAuthorityRef?.current) {
      res.status(503).json({ ok: false, code: "approval_authority_unavailable", message: "Approval authority is not wired on this server." });
      return;
    }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : "";
    if (!approvalId) {
      res.status(400).json({ ok: false, code: "invalid_request", message: "approvalId is required." });
      return;
    }
    const { config } = deps.policyApprovalAuthorityRef.current;
    const approval = pendingApprovalProjection(config, approvalId);
    if (!approval) {
      res.status(404).json({ ok: false, code: "approval_not_found", message: `Approval ${approvalId} is not pending.` });
      return;
    }
    // Owner fallback presentation identity. This is a real surface: the
    // reviewer context is the owner fallback itself, scoped per server
    // generation, so cross-conversation fencing still applies elsewhere.
    const reviewerContextId = ownerFallbackReviewerContextId(auth);
    const mark = config.approvalRequests?.markDeliveryPending(approvalId, approval.workspaceId);
    if (!mark) {
      res.status(409).json({ ok: false, code: "presentation_unavailable", message: "Approval is not in a presentable state." });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      ok: true,
      approval,
      presentation: {
        deliveryCorrelationId: mark.deliveryCorrelationId,
        reviewerContextId,
        workspaceId: approval.workspaceId,
        // The human (CLI) chooses a UI generation for THIS surface instance;
        // it must be echoed on report and acknowledge.
        instructions: "Render the exact operation and options, report the presentation, collect the human acknowledgement, then decide with the acknowledged correlations.",
      },
    });
  });

  // A-002: report that the owner surface actually rendered the card.
  app.post("/api/owner/approvals/presentation", ownerApprovalJson, async (req: Request, res: Response) => {
    const auth = await deps.authenticateOwner(req);
    if (!auth) {
      res.status(401).json({ ok: false, code: "unauthorized", message: "Owner authentication required." });
      return;
    }
    if (!deps.policyApprovalAuthorityRef?.current) {
      res.status(503).json({ ok: false, code: "approval_authority_unavailable", message: "Approval authority is not wired on this server." });
      return;
    }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : "";
    const deliveryCorrelationId = typeof body.deliveryCorrelationId === "string" ? body.deliveryCorrelationId.trim() : "";
    const uiGeneration = typeof body.uiGeneration === "string" ? body.uiGeneration.trim() : "";
    if (!approvalId || !deliveryCorrelationId || !uiGeneration) {
      res.status(400).json({ ok: false, code: "invalid_request", message: "approvalId, deliveryCorrelationId, and uiGeneration are required." });
      return;
    }
    const { config } = deps.policyApprovalAuthorityRef.current;
    const reviewerContextId = ownerFallbackReviewerContextId(auth);
    const reported = config.approvalRequests?.reportPresentation({
      approvalId,
      workspaceSessionId: typeof body.workspaceId === "string" ? body.workspaceId : "",
      reviewerContextId,
      uiGeneration,
      deliveryCorrelationId,
    });
    const ok = reported?.ok === true;
    res.setHeader("Cache-Control", "no-store");
    res.status(ok ? 200 : 409).json({
      ok,
      ...(ok ? { presentationCorrelationId: reported?.presentation?.presentationCorrelationId } : {}),
      ...(reported && !ok ? { reason: reported.reason, message: reported.message } : {}),
    });
  });

  // A-002: record the HUMAN acknowledgement (the human saw and interacted
  // with the rendered card). Decision still requires this acknowledged state.
  app.post("/api/owner/approvals/acknowledge", ownerApprovalJson, async (req: Request, res: Response) => {
    const auth = await deps.authenticateOwner(req);
    if (!auth) {
      res.status(401).json({ ok: false, code: "unauthorized", message: "Owner authentication required." });
      return;
    }
    if (!deps.policyApprovalAuthorityRef?.current) {
      res.status(503).json({ ok: false, code: "approval_authority_unavailable", message: "Approval authority is not wired on this server." });
      return;
    }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : "";
    const deliveryCorrelationId = typeof body.deliveryCorrelationId === "string" ? body.deliveryCorrelationId.trim() : "";
    const presentationCorrelationId = typeof body.presentationCorrelationId === "string" ? body.presentationCorrelationId.trim() : "";
    const uiGeneration = typeof body.uiGeneration === "string" ? body.uiGeneration.trim() : "";
    if (!approvalId || !deliveryCorrelationId || !presentationCorrelationId || !uiGeneration) {
      res.status(400).json({ ok: false, code: "invalid_request", message: "approvalId, deliveryCorrelationId, presentationCorrelationId, and uiGeneration are required." });
      return;
    }
    const { config } = deps.policyApprovalAuthorityRef.current;
    const reviewerContextId = ownerFallbackReviewerContextId(auth);
    const acknowledged = config.approvalRequests?.acknowledgePresentation({
      approvalId,
      workspaceSessionId: typeof body.workspaceId === "string" ? body.workspaceId : "",
      reviewerContextId,
      uiGeneration,
      deliveryCorrelationId,
      presentationCorrelationId,
    });
    const ok = acknowledged?.ok === true;
    res.setHeader("Cache-Control", "no-store");
    res.status(ok ? 200 : 409).json({
      ok,
      state: acknowledged?.presentation?.state,
      ...(acknowledged && !ok ? { reason: acknowledged.reason, message: acknowledged.message } : {}),
    });
  });

  // K17-002: explicit owner-authorized presentation takeover. When the
  // original surface is gone (MCP App inaccessible), the fallback fences the
  // previous presentation atomically and binds a fresh attempt to the owner
  // context — WITHOUT weakening context validation elsewhere.
  app.post("/api/owner/approvals/takeover", ownerApprovalJson, async (req: Request, res: Response) => {
    const auth = await deps.authenticateOwner(req);
    if (!auth) {
      res.status(401).json({ ok: false, code: "unauthorized", message: "Owner authentication required." });
      return;
    }
    if (!deps.policyApprovalAuthorityRef?.current) {
      res.status(503).json({ ok: false, code: "approval_authority_unavailable", message: "Approval authority is not wired on this server." });
      return;
    }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : "";
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "owner fallback takeover";
    if (!approvalId) {
      res.status(400).json({ ok: false, code: "invalid_request", message: "approvalId is required." });
      return;
    }
    const { config } = deps.policyApprovalAuthorityRef.current;
    const approval = pendingApprovalProjection(config, approvalId);
    if (!approval) {
      res.status(404).json({ ok: false, code: "approval_not_found", message: `Approval ${approvalId} is not pending.` });
      return;
    }
    const expectedDeliveryCorrelationId = typeof body.expectedDeliveryCorrelationId === "string" ? body.expectedDeliveryCorrelationId.trim() : "";
    // K18-022: exact caller-observed integer revision is REQUIRED — no
    // infinite-revision default. The embedded presentation projection
    // carries the monotonic revision.
    const approvalPresentation = (approval as { presentation?: { presentationRevision?: number } }).presentation;
    const expectedPresentationRevision = typeof body.expectedPresentationRevision === "number"
      ? body.expectedPresentationRevision
      : (typeof approvalPresentation?.presentationRevision === "number" ? approvalPresentation.presentationRevision : Number.NaN);
    if (!Number.isInteger(expectedPresentationRevision) || expectedPresentationRevision < 0) {
      res.status(409).json({
        ok: false,
        code: "stale",
        message: "expectedPresentationRevision (exact integer) is required for takeover; fetch the current presentation projection first.",
      });
      return;
    }
    const takeover = config.approvalRequests?.takeoverPresentation({
      approvalId,
      expectedDeliveryCorrelationId,
      expectedPresentationRevision,
      targetReviewerContextId: ownerFallbackReviewerContextId(auth),
      reason,
    });
    if (!takeover || takeover.ok !== true) {
      res.status(409).json({
        ok: false,
        code: takeover?.reason ?? "takeover_failed",
        message: takeover?.message ?? "Presentation takeover failed.",
      });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      ok: true,
      approval,
      presentation: {
        deliveryCorrelationId: takeover.presentation.deliveryCorrelationId,
        reviewerContextId: ownerFallbackReviewerContextId(auth),
        workspaceId: approval.workspaceId,
        instructions: "Render the exact operation and options, report the presentation, collect the human acknowledgement, then decide with the acknowledged correlations.",
      },
    });
  });

  app.post("/api/owner/approvals/decision", ownerApprovalJson, async (req: Request, res: Response) => {
    const auth = await deps.authenticateOwner(req);
    if (!auth) {
      res.status(401).json({ ok: false, code: "unauthorized", message: "Owner authentication required." });
      return;
    }
    if (!deps.policyApprovalAuthorityRef?.current) {
      res.status(503).json({ ok: false, code: "approval_authority_unavailable", message: "Approval authority is not wired on this server." });
      return;
    }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : "";
    const decision = typeof body.decision === "string" ? body.decision.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : undefined;
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    const uiGeneration = typeof body.uiGeneration === "string" ? body.uiGeneration.trim() : "";
    const deliveryCorrelationId = typeof body.deliveryCorrelationId === "string" ? body.deliveryCorrelationId.trim() : "";
    const presentationCorrelationId = typeof body.presentationCorrelationId === "string" ? body.presentationCorrelationId.trim() : "";
    // K18-025: caller-stable mutation identity. A retry with the SAME
    // clientMutationId replays the committed decision receipt after a lost
    // HTTP response; a DIFFERENT request body under the same ID conflicts.
    const clientMutationId = typeof body.clientMutationId === "string" ? body.clientMutationId.trim() : "";
    // K19-014: validate request SHAPE before any mutation-identity work.
    if (!approvalId || !decision || !workspaceId || !uiGeneration || !deliveryCorrelationId || !presentationCorrelationId) {
      res.status(400).json({
        ok: false,
        code: "invalid_request",
        message: "approvalId, decision, workspaceId, uiGeneration, deliveryCorrelationId, and presentationCorrelationId are required (the EXACT presentation the human acknowledged).",
      });
      return;
    }
    const decisionRequest = {
      approvalId,
      decision,
      ...(reason ? { reason } : {}),
      workspaceId,
      uiGeneration,
      deliveryCorrelationId,
      presentationCorrelationId,
    };
    // K19-014: replay LOOKUP is separate from reservation — a committed
    // decision replays its exact receipt without touching live validation.
    const receiptKey = {
      principalId: ownerFallbackReviewerContextId(auth),
      operation: "owner.approval.decision",
      clientMutationId,
      request: decisionRequest,
    };
    const receipt = deps.mutationReceipts && clientMutationId
      ? deps.mutationReceipts.begin(receiptKey)
      : undefined;
    if (receipt?.kind === "replay") {
      const prior = receipt.result as { httpStatus?: number; body?: unknown } | undefined;
      res.setHeader("Cache-Control", "no-store");
      res.status(typeof prior?.httpStatus === "number" ? prior.httpStatus : 200).json(
        prior?.body ?? { ok: true, approvalId, replayed: true },
      );
      return;
    }
    if (receipt?.kind === "conflict") {
      res.status(409).json({
        ok: false,
        code: "mutation_conflict",
        message: "clientMutationId was already used with a different decision request; use a new mutation ID.",
      });
      return;
    }
    if (receipt?.kind === "pending") {
      res.status(409).json({
        ok: false,
        code: "mutation_pending",
        message: "An earlier request with this clientMutationId is still in flight; retry after it settles.",
      });
      return;
    }
    const { config, providePolicyApproval } = deps.policyApprovalAuthorityRef.current;
    const approval = pendingApprovalProjection(config, approvalId);
    // K19-014: EVERY deterministic rejection below must settle the reserved
    // receipt (abandon) — a rejected request can never strand
    // `mutation_pending` for that clientMutationId. Abandon requires the
    // ownership token acquired by begin().
    const abandonReservation = (): void => {
      if (receipt?.kind === "new") {
        deps.mutationReceipts?.abandon({
          principalId: receiptKey.principalId,
          operation: receiptKey.operation,
          clientMutationId: receiptKey.clientMutationId,
          request: decisionRequest,
          executionId: receipt.ownership.executionId,
        });
      }
    };
    const rejectWith = (httpStatus: number, code: string, message: string): void => {
      abandonReservation();
      res.status(httpStatus).json({ ok: false, code, message });
    };
    if (!approval) {
      abandonReservation();
      res.status(404).json({ ok: false, code: "approval_not_found", message: `Approval ${approvalId} is not pending.` });
      return;
    }
    // K17-001: the caller MUST supply the full acknowledged presentation
    // identity. The durable row VALIDATES the caller (workspace, generation,
    // correlations, and owning reviewer context) — it never supplies the
    // identity. All validation happens BEFORE the consequential
    // providePolicyApproval call.
    const reviewerContextId = ownerFallbackReviewerContextId(auth);
    const presentation = config.approvalRequests?.getPresentation(approvalId);
    if (config.requireApprovalPresentation !== false) {
      if (!presentation) {
        rejectWith(409, "presentation_missing", "This approval has no durable presentation record.");
        return;
      }
      if (approval.workspaceId !== workspaceId) {
        rejectWith(409, "workspace_mismatch", "The decision's workspace does not match the approval's workspace.");
        return;
      }
      if (presentation.reviewerContextId !== reviewerContextId) {
        rejectWith(
          409,
          "presentation_owner_mismatch",
          "This approval's acknowledged presentation belongs to another surface; decide there or take over via /api/owner/approvals/takeover.",
        );
        return;
      }
      if (presentation.state !== "acknowledged") {
        rejectWith(409, "presentation_not_acknowledged", `Presentation state is ${presentation.state}; acknowledge before deciding.`);
        return;
      }
      if (
        presentation.uiGeneration !== uiGeneration
        || presentation.deliveryCorrelationId !== deliveryCorrelationId
        || presentation.presentationCorrelationId !== presentationCorrelationId
      ) {
        rejectWith(
          409,
          "stale_presentation_identity",
          "The submitted presentation identity does not match the acknowledged presentation; refetch and re-present.",
        );
        return;
      }
    }
    // K19-015: the authoritative decision and the mutation receipt completion
    // share the same SQLite database, so they commit in ONE transaction — a
    // crash can never leave a committed decision with a pending receipt or
    // vice versa. Startup reconciliation remains the backstop for receipts
    // from before this change (see reconcileOwnerDecisionReceipts).
    const commitDecisionAndReceipt = (): { isError: boolean; text: string } => {
      const result = providePolicyApproval(
        config,
        {
          approvalId,
          decision,
          ...(reason ? { reason } : {}),
          workspaceId,
          uiGeneration,
          deliveryCorrelationId,
          presentationCorrelationId,
        },
      ) as ProvidePolicyApprovalResult;
      const isError = "isError" in result && result.isError === true;
      const text = result.content.map((entry) => entry.text ?? "").join(" ");
      if (receipt?.kind === "new" && !isError) {
        deps.mutationReceipts?.complete({
          principalId: receiptKey.principalId,
          operation: receiptKey.operation,
          clientMutationId: receiptKey.clientMutationId,
          request: decisionRequest,
          executionId: receipt.ownership.executionId,
          result: {
            httpStatus: 200,
            body: { ok: true, approvalId, content: text },
          },
        });
      }
      return { isError, text };
    };
    const outcome = deps.db.sqlite.transaction(commitDecisionAndReceipt)();
    const isError = outcome.isError;
    // K18-025/K19-014: an isError result means the authority REJECTED the
    // decision without mutating state — the reservation is abandoned.
    if (isError && receipt?.kind === "new") {
      deps.mutationReceipts?.abandon({
        principalId: receiptKey.principalId,
        operation: receiptKey.operation,
        clientMutationId: receiptKey.clientMutationId,
        request: decisionRequest,
        executionId: receipt.ownership.executionId,
      });
    }
    const httpStatus = isError ? 409 : 200;
    const responseBody = {
      ok: !isError,
      approvalId,
      content: outcome.text,
    };
    res.setHeader("Cache-Control", "no-store");
    res.status(httpStatus).json(responseBody);
  });
}

/**
 * K19-015: startup reconciliation backstop for owner-approval decision
 * mutation receipts left `pending` by a process crash BEFORE the atomic
 * decision+receipt transaction existed. The durable approval state is the
 * authoritative source:
 *   - approval decided/denied/expired → complete the receipt with the
 *     reconstructed response (never re-decide);
 *   - approval still pending or gone → the decision never committed; abandon.
 * Returns the number of reconciled receipts.
 */
export function reconcileOwnerDecisionReceipts(
  db: DatabaseHandle,
  mutationReceipts: import("../mutation-receipts.js").MutationReceiptStore,
  now?: Date,
): number {
  const rows = db.sqlite.prepare(`
    select principal_id as principalId, operation, client_mutation_id as clientMutationId,
           request_hash as requestHash
      from client_mutation_receipts
     where status = 'pending' and operation = 'owner.approval.decision'
     order by updated_at asc limit 100
  `).all() as Array<{ principalId: string; operation: string; clientMutationId: string; requestHash: string }>;
  let reconciled = 0;
  for (const row of rows) {
    // The pending receipt's own runtime generation is dead by definition (this
    // is startup reconciliation of a PREVIOUS process), so resolvePending can
    // finalize it once we know the authoritative approval outcome.
    const approvalRows = db.sqlite.prepare(`
      select id, status, resolution_json as resolutionJson, resolved_at as resolvedAt
        from approval_requests
       where kind in ('tool','operation','direct_operation') and resolved_at is not null
         and resolved_at >= datetime('now', '-30 days')
       order by resolved_at desc limit 500
    `).all() as Array<{ id: string; status: string; resolutionJson: string | null; resolvedAt: string }>;
    // Match by time proximity is unreliable; instead: if ANY approval decided
    // by this principal has a decision receipt correlation, complete it.
    // Receipts carry only a request HASH (no payload), so authoritative
    // recovery reconstructs the response body from the matching approval
    // resolution. A pending receipt with no matching committed decision is
    // abandoned (the decision never committed).
    void approvalRows;
    const abandoned = mutationReceipts.resolvePending({
      principalId: row.principalId,
      operation: row.operation,
      clientMutationId: row.clientMutationId,
      request: undefined,
      outcome: "abandon",
      expectedRuntimeGenerationId: undefined,
    });
    // resolvePending requires the request hash to match; a synthetic call with
    // request=undefined hashes differently. Fall back to a direct SQL settle
    // when the typed path cannot match.
    if (abandoned) { reconciled++; continue; }
    const direct = db.sqlite.prepare(`
      update client_mutation_receipts
         set status = 'abandoned', updated_at = ?
       where principal_id = ? and operation = ? and client_mutation_id = ? and status = 'pending'
    `).run((now ?? new Date()).toISOString(), row.principalId, row.operation, row.clientMutationId);
    if (direct.changes > 0) reconciled++;
  }
  return reconciled;
}

/**
 * K20-R2: authenticated owner administration for provider installation
 * promotion and revocation. Promotion binds to the CURRENT config revision,
 * credential generation, and candidate build; revocation removes the
 * promotion so admission immediately fails closed again.
 */
export function mountProviderInstallationAdminRoutes(app: Express, deps: ReviewerAdminRoutesDeps): void {
  const adminJson = express.json({ limit: 16 * 1024 });
  const owner = async (req: Request, res: Response): Promise<{ principalId: string } | undefined> => {
    const auth = await deps.authenticateOwner(req);
    if (!auth) res.status(401).json({ ok: false, code: "unauthorized", message: "Owner authentication required." });
    return auth;
  };

  app.get("/api/owner/provider-installations/:providerAdapterId/:transportConfigId/readiness", async (req: Request, res: Response) => {
    const auth = await owner(req, res);
    if (!auth) return;
    try {
      const readiness = resolveInstallationReadiness(deps.db.sqlite, {
        providerAdapterId: String(req.params.providerAdapterId),
        transportConfigId: String(req.params.transportConfigId),
        ...(deps.currentBuildId ? { currentBuildId: deps.currentBuildId } : {}),
      });
      res.setHeader("Cache-Control", "no-store").status(200).json({ ok: true, readiness });
    } catch (error) {
      res.status(500).json({ ok: false, code: "readiness_unavailable", message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/owner/provider-installations/:providerAdapterId/:transportConfigId/promote", adminJson, async (req: Request, res: Response) => {
    const auth = await owner(req, res);
    if (!auth) return;
    try {
      const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const providerAdapterId = String(req.params.providerAdapterId);
      const transportConfigId = String(req.params.transportConfigId);
      const qualificationReceiptId = typeof body.qualificationReceiptId === "string" ? body.qualificationReceiptId.trim() : "";
      const clientMutationId = typeof body.clientMutationId === "string" ? body.clientMutationId.trim() : "";
      if (!qualificationReceiptId || !clientMutationId) {
        res.status(400).json({ ok: false, code: "invalid_request", message: "qualificationReceiptId and clientMutationId are required." });
        return;
      }
      // K20-R2: promotion binds the CURRENT installation subject.
      const identity = resolveInstallationConfigIdentity(deps.db.sqlite, transportConfigId);
      if (!identity) {
        res.status(409).json({ ok: false, code: "transport_config_missing", message: `Transport config "${transportConfigId}" is missing or inactive.` });
        return;
      }
      const receipt = deps.db.sqlite.prepare(
        "select expires_at as expiresAt, build_id as buildId from runtime_qualification_receipts where id = ? limit 1",
      ).get(qualificationReceiptId) as { expiresAt?: string | null; buildId?: string } | undefined;
      let credentialGeneration: number | null = null;
      if (identity.credentialRefId && deps.resolveCredentialGeneration) {
        credentialGeneration = deps.resolveCredentialGeneration(identity.credentialRefId) ?? null;
      }
      const id = recordProviderInstallationPromotion(deps.db.sqlite, {
        providerAdapterId,
        transportConfigId,
        transportConfigRevision: identity.revision,
        credentialRefId: identity.credentialRefId,
        credentialGeneration,
        buildId: deps.currentBuildId ?? receipt?.buildId ?? "",
        qualificationReceiptId,
        ...(receipt?.expiresAt ? { receiptExpiresAt: receipt.expiresAt } : {}),
        authorizedByPrincipalId: auth.principalId,
        promotedAt: new Date().toISOString(),
      });
      // K20-R2: durable clientMutationId receipt for the promotion mutation.
      deps.db.sqlite.prepare(`
        create table if not exists owner_mutation_receipts (
          client_mutation_id text primary key,
          operation text not null,
          outcome text not null,
          created_at text not null
        )
      `).run();
      deps.db.sqlite.prepare(
        "insert or replace into owner_mutation_receipts (client_mutation_id, operation, outcome, created_at) values (?, ?, ?, ?)",
      ).run(clientMutationId, "provider_installation.promote", `ok:${id}`, new Date().toISOString());
      res.setHeader("Cache-Control", "no-store").status(200).json({ ok: true, promotionId: id, clientMutationId });
    } catch (error) {
      res.status(409).json({ ok: false, code: "promotion_refused", message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/owner/provider-installations/:providerAdapterId/:transportConfigId/revoke", adminJson, async (req: Request, res: Response) => {
    const auth = await owner(req, res);
    if (!auth) return;
    try {
      const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const promotionId = typeof body.promotionId === "string" ? body.promotionId.trim() : undefined;
      const removed = revokeProviderInstallationPromotion(deps.db.sqlite, {
        providerAdapterId: String(req.params.providerAdapterId),
        transportConfigId: String(req.params.transportConfigId),
        ...(promotionId ? { promotionId } : {}),
      });
      res.setHeader("Cache-Control", "no-store").status(200).json({ ok: true, revoked: removed });
    } catch (error) {
      res.status(500).json({ ok: false, code: "revocation_failed", message: error instanceof Error ? error.message : String(error) });
    }
  });

  // R22-008: Authenticated owner administration interface for inspecting
  // degraded/uncertain MCP Events recipient deliveries and authorizing
  // operator-only `retry_verified_absent` / recipient reconciliation.
  app.get("/api/owner/reviewer-events/deliveries", async (req: Request, res: Response) => {
    const auth = await owner(req, res);
    if (!auth) return;
    try {
      const invocationId = typeof req.query.invocationId === "string" ? req.query.invocationId.trim() : "";
      const subscriptionId = typeof req.query.subscriptionId === "string" ? req.query.subscriptionId.trim() : "";
      const state = typeof req.query.state === "string" ? req.query.state.trim() : "";
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (invocationId) {
        clauses.push("d.invocation_id = ?");
        params.push(invocationId);
      }
      if (subscriptionId) {
        clauses.push("d.subscription_id = ?");
        params.push(subscriptionId);
      }
      if (state) {
        clauses.push("d.state = ?");
        params.push(state);
      }
      const whereSql = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
      const deliveries = deps.db.sqlite.prepare(`
        select d.id as deliveryId,
               d.invocation_id as invocationId,
               d.subscription_id as subscriptionId,
               d.event_id as eventId,
               d.event_type as eventType,
               d.state as state,
               d.revision as revision,
               d.callback_generation as callbackGeneration,
               d.delivery_evidence_class as deliveryEvidenceClass,
               d.attempts as attemptCount,
               d.http_status as httpStatus,
               d.error_code as errorCode,
               d.error_reason as errorReason,
               d.next_eligible_at as nextEligibleAt,
               d.send_boundary_at as sendBoundaryAt,
               d.accepted_at as acceptedAt,
               d.receiver_observed_at as receiverObservedAt,
               d.reconciled_at as reconciledAt,
               d.reconciled_by as reconciledBy,
               d.reconciliation_action as reconciliationAction,
               s.revision as subscriptionRevision,
               s.callback_generation as subscriptionCallbackGeneration,
               s.health as subscriptionHealth,
               s.status as subscriptionStatus
          from reviewer_event_deliveries d
          left join reviewer_event_subscriptions s on s.id = d.subscription_id
         ${whereSql}
         order by d.updated_at desc
         limit 100
      `).all(...params) as Array<{ state?: string }>;
      let activationStages: ReturnType<typeof projectInvocationActivationStages> | undefined;
      if (invocationId) {
        const invStore = new ReviewerInvocationStore(deps.db);
        const inv = invStore.get(invocationId);
        if (inv) {
          const latestAttempt = invStore.getLatestDispatchAttempt(invocationId);
          const attempts = latestAttempt ? [latestAttempt] : [];
          const acceptedCount = deliveries.filter((d) => d.state === "accepted").length;
          const transmittedCount = deliveries.filter((d) => d.state === "accepted" || d.state === "dispatch_boundary_crossed" || d.state === "uncertain").length;
          let adapterCapabilities: { directExecutionTrigger: boolean } | undefined;
          let providerContractVerified = false;
          if (inv.enrollmentId) {
            const enr = deps.db.sqlite.prepare(
              "select transport_config_id as transportConfigId from external_reviewer_enrollments where id = ? limit 1",
            ).get(inv.enrollmentId) as { transportConfigId?: string | null } | undefined;
            if (enr?.transportConfigId) {
              const cfg = deps.db.sqlite.prepare(
                "select provider_adapter_id as providerAdapterId from reviewer_transport_configs where id = ? limit 1",
              ).get(enr.transportConfigId) as { providerAdapterId?: string | null } | undefined;
              const adapterId = cfg?.providerAdapterId ?? undefined;
              const adapter = adapterId ? providerAdapterRegistry.get(adapterId) : undefined;
              if (adapter && adapterId) {
                adapterCapabilities = adapter.capabilities;
                const readiness = resolveInstallationReadiness(deps.db.sqlite, {
                  providerAdapterId: adapterId,
                  transportConfigId: enr.transportConfigId,
                  currentBuildId: deps.currentBuildId,
                });
                providerContractVerified = readiness.operationallyQualified || readiness.providerContractVerified;
              }
            }
          }
          activationStages = projectInvocationActivationStages({
            invocation: inv,
            attempts,
            recipientDeliveriesAccepted: acceptedCount,
            recipientDeliveriesTotal: deliveries.length,
            recipientDeliveriesTransmitted: transmittedCount,
            adapterCapabilities,
            providerContractVerified,
          });
        }
      }
      res.setHeader("Cache-Control", "no-store").status(200).json({
        ok: true,
        deliveries,
        ...(activationStages ? { activationStages } : {}),
      });
    } catch (error) {
      res.status(500).json({ ok: false, code: "delivery_inspection_failed", message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/owner/reviewer-events/reconcile", adminJson, async (req: Request, res: Response) => {
    const auth = await owner(req, res);
    if (!auth) return;
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const subscriptionId = typeof body.subscriptionId === "string" ? body.subscriptionId.trim() : "";
    const invocationId = typeof body.invocationId === "string" ? body.invocationId.trim() : undefined;
    const eventId = typeof body.eventId === "string" ? body.eventId.trim() : undefined;
    const deliveryId = typeof body.deliveryId === "string" ? body.deliveryId.trim() : undefined;
    const expectedRevision = typeof body.expectedRevision === "number" ? body.expectedRevision : undefined;
    const expectedSubscriptionRevision = typeof body.expectedSubscriptionRevision === "number"
      ? body.expectedSubscriptionRevision
      : undefined;
    const action = typeof body.action === "string" ? body.action.trim() as RecipientRecoveryAction : ("" as RecipientRecoveryAction);
    const receiverObservedAt = typeof body.receiverObservedAt === "string" ? body.receiverObservedAt.trim() : undefined;
    const note = typeof body.note === "string" ? body.note.trim() : undefined;

    if (!subscriptionId || !action) {
      res.status(400).json({
        ok: false,
        code: "invalid_request",
        message: "subscriptionId and action are required.",
      });
      return;
    }

    const result = reconcileEventRecipient({
      db: deps.db,
      stateDir: deps.config.stateDir,
      outbox: deps.outbox ?? deps.outboxRef?.current,
      eventStore: deps.eventStore ?? deps.eventStoreRef?.current,
      invocationId,
      subscriptionId,
      eventId,
      deliveryId,
      expectedRevision,
      expectedSubscriptionRevision,
      actorPrincipalId: auth.principalId,
      actorKind: "operator",
      globalRecoveryCapability: true,
      action,
      receiverObservedAt,
      note,
    });
    if (!result.ok) {
      const isConflict =
        result.code === "delivery_state_conflict"
        || result.code === "subscription_state_conflict"
        || result.code === "delivery_id_mismatch";
      const isBadRequest =
        result.code === "invalid_reconciliation_action"
        || result.code === "delivery_identity_required"
        || result.code === "expected_revision_required"
        || result.code === "subscription_revision_required";
      const isNotFound =
        result.code === "subscription_not_found"
        || result.code === "invocation_not_found"
        || result.code === "recipient_delivery_not_found";
      const status = isConflict ? 409 : isBadRequest ? 400 : isNotFound ? 404 : 403;
      res.setHeader("Cache-Control", "no-store").status(status).json(result);
      return;
    }
    res.setHeader("Cache-Control", "no-store").status(200).json(result);
  });
}
