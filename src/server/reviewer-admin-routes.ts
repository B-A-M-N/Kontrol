/**
 * Owner-Only Local Reviewer Administration HTTP Routes (K-WAKE-R4-005, K-WAKE-R4-006).
 *
 * Mounted ONLY on the trusted local/owner Express app (NEVER on the public
 * external-reviewer listener). Provides authenticated out-of-band credential
 * exchange redemption and scoped transport secret provisioning for the
 * `kontrol reviewer` CLI without ever exposing raw secrets through MCP tools.
 */
import type { Express, Request, Response } from "express";
import type { DatabaseHandle } from "../db/client.js";
import type { ServerConfig } from "../config.js";
import { ExternalReviewerEnrollmentStore } from "../reviewer-invocation/enrollment-store.js";
import { ScopedTransportCredentialStore } from "../reviewer-invocation/transport-credentials.js";
import { ReviewerTransportConfigRegistry } from "../reviewer-invocation/transports.js";

export interface ReviewerAdminRoutesDeps {
  db: DatabaseHandle;
  config: Pick<ServerConfig, "stateDir" | "tunnelReviewerSecret" | "authMode">;
  /** Authenticate owner/operator request; returns server-derived principalId or undefined. */
  authenticateOwner: (req: Request) => Promise<{ principalId: string } | undefined> | { principalId: string } | undefined;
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
    const redeemed = enrollments.redeemCredentialExchange(exchangeHandle, {
      expectedOwnerPrincipalId: auth.principalId,
      expectedEnrollmentId,
    });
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
}
