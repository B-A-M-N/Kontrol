/**
 * Invocation-scoped external reviewer MCP tools (K-WAKE-001, K-WAKE-006).
 *
 * Allows an authenticated scheduled or event-driven external reviewer to:
 *   - claim an authorized pending review (`claim_next_review`, `claim_review_invocation`)
 *   - inspect the canonical immutable review packet (`get_review_packet`)
 *   - read files directly from the exact submitted snapshot (`read_review_snapshot`)
 *   - renew or release a claim (`renew_review_claim`, `release_review_claim`)
 *   - report a blocker (`report_review_blocker`)
 *   - commit a review verdict through canonical `reviewWorkflow.provideFeedback` (`submit_review_verdict`)
 *
 * Security invariants:
 *   - Workers are strictly forbidden from all reviewer pickup tools.
 *   - Possession of enrollmentId, workspaceId, or submissionId alone never grants access.
 *   - Snapshot reads enforce `requested snapshotRef == handoff.snapshotRef == submission.snapshotRef`
 *     and filter through `webui-cloud-projection.ts` (protected paths are omitted).
 *   - `submit_review_verdict` never writes feedback tables directly; it delegates to
 *     `config.reviewWorkflow.provideFeedback` and preserves human approval gates.
 */
import { execFileSync } from "node:child_process";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import type { BridgeConfig } from "./context.js";
import { requireNonAutomatedReviewer } from "./context.js";
import { forbidden, isReviewer, livePrincipalId } from "./shared.js";
import {
  isCloudProtectedPath,
  redactCloudText,
  sanitizeCloudReviewPayload,
} from "../review-browser/webui-cloud-projection.js";
import { ExternalReviewerEnrollmentStore } from "../reviewer-invocation/enrollment-store.js";
import { ReviewerInvocationStore } from "../reviewer-invocation/invocation-store.js";
import {
  ALL_REVIEWER_CAPABILITIES,
  type ReviewerCapability,
} from "../reviewer-invocation/types.js";

const CAPABILITY_ENUM = z.enum(
  [...ALL_REVIEWER_CAPABILITIES] as [ReviewerCapability, ...ReviewerCapability[]],
);

const TRANSPORT_ENUM = z.enum([
  "mcp_app",
  "native_cdp",
  "mcp_events",
  "https_webhook",
  "email_relay",
  "scheduled_pull",
  "manual",
]);

function err(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true as const };
}

function resolveConnectorIdentity(config: BridgeConfig): string | undefined {
  return config.connectionContext?.connectorIdentity?.trim() || undefined;
}

export function registerInvocationReviewerTools(server: McpServer, config: BridgeConfig): void {
  registerAppTool(
    server,
    "enroll_external_reviewer",
    {
      title: "Enroll external reviewer installation",
      description: "Owner/human-reviewer-only: create a durable ExternalReviewerEnrollment binding an external reviewer principal + connector to explicit workspaces, optional routes, and capabilities.",
      inputSchema: {
        reviewerPrincipalId: z.string().min(1),
        connectorIdentity: z.string().min(1),
        provider: z.string().min(1),
        allowedWorkspaceIds: z.array(z.string().min(1)).min(1),
        allowedRouteIds: z.array(z.string().min(1)).optional(),
        transport: TRANSPORT_ENUM.optional(),
        capabilities: z.array(CAPABILITY_ENUM).optional(),
        expiresAt: z.string().optional(),
      },
      outputSchema: {
        enrollment: z.record(z.string(), z.unknown()),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async (args) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "enroll_external_reviewer");
      const autoReject = requireNonAutomatedReviewer(config, "enroll_external_reviewer");
      if (autoReject) return autoReject;
      const ownerPrincipalId = livePrincipalId(config);
      if (!config.db || !ownerPrincipalId) return err("Authenticated owner principal and database are required.");
      const store = new ExternalReviewerEnrollmentStore(config.db);
      const enrollment = store.create({
        ownerPrincipalId,
        reviewerPrincipalId: args.reviewerPrincipalId,
        connectorIdentity: args.connectorIdentity,
        provider: args.provider,
        allowedWorkspaceIds: args.allowedWorkspaceIds,
        allowedRouteIds: args.allowedRouteIds,
        transport: args.transport,
        capabilities: args.capabilities,
        expiresAt: args.expiresAt,
      });
      return {
        content: [{ type: "text" as const, text: `Enrolled external reviewer ${enrollment.id} (${enrollment.provider}/${enrollment.transport}).` }],
        structuredContent: { enrollment: enrollment as unknown as Record<string, unknown> },
      };
    },
  );

  registerAppTool(
    server,
    "revoke_external_reviewer",
    {
      title: "Revoke external reviewer enrollment",
      description: "Owner/human-reviewer-only: revoke an ExternalReviewerEnrollment so subsequent pickup, inspection, and settlement calls are immediately denied.",
      inputSchema: {
        enrollmentId: z.string().min(1),
      },
      outputSchema: {
        revoked: z.boolean(),
        enrollmentId: z.string(),
        generation: z.number().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ enrollmentId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "revoke_external_reviewer");
      const autoReject = requireNonAutomatedReviewer(config, "revoke_external_reviewer");
      if (autoReject) return autoReject;
      if (!config.db) return err("Database unavailable.");
      const store = new ExternalReviewerEnrollmentStore(config.db);
      const updated = store.revoke(enrollmentId);
      if (!updated) return err(`Unknown enrollment: ${enrollmentId}`);
      return {
        content: [{ type: "text" as const, text: `Revoked external reviewer enrollment ${enrollmentId} (generation=${updated.generation}).` }],
        structuredContent: { revoked: true, enrollmentId, generation: updated.generation },
      };
    },
  );

  const handleClaim = async (args: { enrollmentId: string; invocationId?: string; leaseMs?: number }) => {
    if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, args.invocationId ? "claim_review_invocation" : "claim_next_review");
    const principalId = livePrincipalId(config);
    if (!config.db || !principalId) return err("Authenticated reviewer principal and database are required.");
    const enrollments = new ExternalReviewerEnrollmentStore(config.db);
    const authz = enrollments.authorize({
      enrollmentId: args.enrollmentId,
      authenticatedPrincipalId: principalId,
      connectorIdentity: resolveConnectorIdentity(config),
      requiredCapability: "claim_review",
    });
    if (!authz.ok) return err(`[${authz.reason}] ${authz.message}`);

    const invocations = new ReviewerInvocationStore(config.db);
    const claimed = invocations.claimAtomic({
      enrollment: authz.enrollment,
      principalId,
      invocationId: args.invocationId,
      leaseMs: args.leaseMs,
    });
    if (!claimed.claimed) {
      if (claimed.reason === "no_pending_review") {
        return {
          content: [{ type: "text" as const, text: "No pending review available for this enrollment." }],
          structuredContent: { status: "no_pending_review" },
        };
      }
      return err(`Unable to claim review invocation (${claimed.reason}).`);
    }

    const inv = claimed.invocation;
    const handoffBeforeClaim = inv.handoffId && config.reviewRoutes
      ? config.reviewRoutes.getHandoffById(inv.handoffId)
      : undefined;
    let handoff = handoffBeforeClaim;
    if (handoffBeforeClaim && config.reviewRoutes) {
      const ownerCtx = `enrollment:${authz.enrollment.id}`;
      const alreadyOwned = handoffBeforeClaim.status === "claimed"
        && handoffBeforeClaim.claimedByOwnerContextId === ownerCtx
        && (!handoffBeforeClaim.claimExpiresAt || Date.parse(handoffBeforeClaim.claimExpiresAt) > Date.now());
      if (!alreadyOwned && ["queued", "awaiting_attachment", "ready", "claimed"].includes(handoffBeforeClaim.status)) {
        try {
          handoff = config.reviewRoutes.claimHandoff({
            handoffId: handoffBeforeClaim.id,
            expectedRevision: handoffBeforeClaim.revision,
            principalId,
            ownerContextId: ownerCtx,
            claimLeaseMs: args.leaseMs,
          });
        } catch (error) {
          invocations.releaseClaim(inv.id, claimed.fencingToken);
          return err(`Unable to claim underlying review handoff: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const rawPacket = inv.handoffId && config.reviewRoutes
      ? config.reviewRoutes.getReviewPacketByHandoff(inv.handoffId)
      : undefined;
    const packet = rawPacket ? sanitizeCloudReviewPayload(rawPacket) : undefined;

    return {
      content: [{ type: "text" as const, text: `Claimed review invocation ${inv.id} for work session ${inv.workSessionId}.` }],
      structuredContent: {
        status: "claimed",
        invocationId: inv.id,
        fencingToken: claimed.fencingToken,
        leaseExpiresAt: inv.claimLeaseExpiresAt,
        routeId: inv.routeId,
        routeEpoch: inv.routeEpoch,
        workSessionId: inv.workSessionId,
        workspaceSessionId: inv.workspaceSessionId,
        ...(inv.handoffId ? { handoffId: inv.handoffId } : {}),
        ...(inv.submissionId ? { submissionId: inv.submissionId } : {}),
        ...(inv.reviewEpoch !== undefined ? { reviewEpoch: inv.reviewEpoch } : {}),
        ...(inv.packetSha256 ? { packetSha256: inv.packetSha256 } : {}),
        ...(handoff ? { snapshotKind: handoff.snapshotKind, snapshotRef: handoff.snapshotRef } : {}),
        ...(packet ? { packet } : {}),
      },
    };
  };

  registerAppTool(
    server,
    "claim_next_review",
    {
      title: "Claim next eligible scheduled review",
      description: "Authenticate against an ExternalReviewerEnrollment, discover the oldest explicitly authorized pending review, atomically claim it, and return the canonical immutable review packet (or no_pending_review).",
      inputSchema: {
        enrollmentId: z.string().min(1),
        clientMutationId: z.string().min(1).max(200).optional(),
        leaseMs: z.number().int().min(10_000).max(3_600_000).optional(),
      },
      outputSchema: {
        status: z.enum(["claimed", "no_pending_review"]),
        invocationId: z.string().optional(),
        fencingToken: z.string().optional(),
        leaseExpiresAt: z.string().optional(),
        routeId: z.string().optional(),
        routeEpoch: z.number().optional(),
        workSessionId: z.string().optional(),
        workspaceSessionId: z.string().optional(),
        handoffId: z.string().optional(),
        submissionId: z.string().optional(),
        reviewEpoch: z.number().optional(),
        packetSha256: z.string().optional(),
        snapshotKind: z.string().optional(),
        snapshotRef: z.string().optional(),
        packet: z.record(z.string(), z.unknown()).optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ enrollmentId, leaseMs }) => handleClaim({ enrollmentId, leaseMs }),
  );

  registerAppTool(
    server,
    "claim_review_invocation",
    {
      title: "Claim exact event-delivered review invocation",
      description: "Atomically claim a specific external reviewer invocation by ID after verifying enrollment ownership and workspace/route authorization.",
      inputSchema: {
        enrollmentId: z.string().min(1),
        invocationId: z.string().min(1),
        leaseMs: z.number().int().min(10_000).max(3_600_000).optional(),
      },
      outputSchema: {
        status: z.enum(["claimed", "no_pending_review"]),
        invocationId: z.string().optional(),
        fencingToken: z.string().optional(),
        leaseExpiresAt: z.string().optional(),
        routeId: z.string().optional(),
        routeEpoch: z.number().optional(),
        workSessionId: z.string().optional(),
        workspaceSessionId: z.string().optional(),
        handoffId: z.string().optional(),
        submissionId: z.string().optional(),
        reviewEpoch: z.number().optional(),
        packetSha256: z.string().optional(),
        snapshotKind: z.string().optional(),
        snapshotRef: z.string().optional(),
        packet: z.record(z.string(), z.unknown()).optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ enrollmentId, invocationId, leaseMs }) => handleClaim({ enrollmentId, invocationId, leaseMs }),
  );

  registerAppTool(
    server,
    "get_review_packet",
    {
      title: "Get canonical review packet for claimed invocation",
      description: "Return the cloud-safe canonical review packet for an actively claimed invocation and mark it inspecting.",
      inputSchema: {
        enrollmentId: z.string().min(1),
        invocationId: z.string().min(1),
        fencingToken: z.string().min(1),
      },
      outputSchema: {
        invocationId: z.string(),
        state: z.string(),
        packetSha256: z.string().optional(),
        packet: z.record(z.string(), z.unknown()),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ enrollmentId, invocationId, fencingToken }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "get_review_packet");
      const principalId = livePrincipalId(config);
      if (!config.db || !principalId) return err("Authenticated reviewer principal and database are required.");
      const enrollments = new ExternalReviewerEnrollmentStore(config.db);
      const authz = enrollments.authorize({
        enrollmentId,
        authenticatedPrincipalId: principalId,
        connectorIdentity: resolveConnectorIdentity(config),
        requiredCapability: "inspect_snapshot",
      });
      if (!authz.ok) return err(`[${authz.reason}] ${authz.message}`);
      const invocations = new ReviewerInvocationStore(config.db);
      const updated = invocations.markInspecting(invocationId, fencingToken);
      if (!updated) return err("Claim is invalid, expired, or superseded.");
      if (!authz.enrollment.allowedWorkspaceIds.includes(updated.workspaceSessionId)) {
        return err("[workspace_forbidden] Invocation workspace is outside enrollment scope.");
      }
      const rawPacket = updated.handoffId && config.reviewRoutes
        ? config.reviewRoutes.getReviewPacketByHandoff(updated.handoffId)
        : undefined;
      const packet = rawPacket ? sanitizeCloudReviewPayload(rawPacket) : {};
      return {
        content: [{ type: "text" as const, text: `Review packet for invocation ${invocationId} (state=${updated.state}).` }],
        structuredContent: {
          invocationId: updated.id,
          state: updated.state,
          ...(updated.packetSha256 ? { packetSha256: updated.packetSha256 } : {}),
          packet,
        },
      };
    },
  );

  registerAppTool(
    server,
    "read_review_snapshot",
    {
      title: "Read file from exact submitted review snapshot",
      description: "Checkpoint-backed snapshot file read verifying requested snapshotRef == handoff.snapshotRef == submission.snapshotRef and omitting cloud-protected paths.",
      inputSchema: {
        enrollmentId: z.string().min(1),
        invocationId: z.string().min(1),
        fencingToken: z.string().min(1),
        snapshotRef: z.string().min(1),
        relativePath: z.string().min(1),
      },
      outputSchema: {
        snapshotRef: z.string(),
        relativePath: z.string(),
        omitted: z.boolean(),
        inspectionComplete: z.boolean(),
        content: z.string().optional(),
        reason: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ enrollmentId, invocationId, fencingToken, snapshotRef, relativePath }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "read_review_snapshot");
      const principalId = livePrincipalId(config);
      if (!config.db || !principalId) return err("Authenticated reviewer principal and database are required.");
      if (relativePath.includes("..") || relativePath.startsWith("/") || relativePath.includes("\\")) {
        return err("relativePath must be a normalized workspace-relative path.");
      }
      const enrollments = new ExternalReviewerEnrollmentStore(config.db);
      const authz = enrollments.authorize({
        enrollmentId,
        authenticatedPrincipalId: principalId,
        connectorIdentity: resolveConnectorIdentity(config),
        requiredCapability: "inspect_snapshot",
      });
      if (!authz.ok) return err(`[${authz.reason}] ${authz.message}`);
      const invocations = new ReviewerInvocationStore(config.db);
      const inv = invocations.markInspecting(invocationId, fencingToken);
      if (!inv) return err("Claim is invalid, expired, or superseded.");
      if (!authz.enrollment.allowedWorkspaceIds.includes(inv.workspaceSessionId)) {
        return err("[workspace_forbidden] Invocation workspace is outside enrollment scope.");
      }
      const handoff = inv.handoffId ? config.reviewRoutes?.getHandoffById(inv.handoffId) : undefined;
      const session = config.workSessions.get(inv.workSessionId);
      const submission = session?.latestSubmission;
      if (!handoff || !submission) {
        return err("Submission or handoff not found for invocation.");
      }
      const submissionRef = submission.snapshotRef ?? submission.snapshotCommit ?? "";
      if (snapshotRef !== handoff.snapshotRef || snapshotRef !== submissionRef) {
        return err(`Snapshot mismatch: requested "${snapshotRef}" does not match handoff "${handoff.snapshotRef}" and submission "${submissionRef}".`);
      }

      const extraProtected = config.serverConfig?.webuiExtraProtectedPaths;
      if (isCloudProtectedPath(relativePath, extraProtected)) {
        return {
          content: [{ type: "text" as const, text: "Requested path is cloud-protected and omitted from automated reviewer inspection." }],
          structuredContent: {
            snapshotRef,
            relativePath: "[omitted]",
            omitted: true,
            inspectionComplete: false,
            reason: "protected_paths_omitted",
          },
        };
      }

      const ws = config.workspaces.getWorkspace(inv.workspaceSessionId);
      let rawText: string;
      try {
        if (handoff.snapshotKind === "git") {
          rawText = execFileSync("git", ["show", `${snapshotRef}:${relativePath}`], {
            cwd: ws.root,
            encoding: "utf8",
            maxBuffer: 2 * 1024 * 1024,
          });
        } else {
          const fsStore = (config.reviewCheckpoints as { fsStore?: { readManifest: (s: { kind: "filesystem"; ref: string }) => Promise<{ entries: Array<{ path: string; type: string; sha256: string }> }>; readBlob: (hash: string) => Promise<Buffer> } }).fsStore;
          if (!fsStore) {
            return err("Filesystem snapshot store is unavailable on this server.");
          }
          const manifest = await fsStore.readManifest({ kind: "filesystem", ref: snapshotRef });
          const entry = manifest.entries.find((e) => e.path === relativePath && e.type === "file");
          if (!entry) {
            return err(`Path "${relativePath}" was not found in filesystem snapshot ${snapshotRef}.`);
          }
          rawText = (await fsStore.readBlob(entry.sha256)).toString("utf8");
        }
      } catch (error) {
        return err(`Failed to read ${relativePath} from snapshot ${snapshotRef}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const redacted = redactCloudText(rawText);
      return {
        content: [{ type: "text" as const, text: redacted }],
        structuredContent: {
          snapshotRef,
          relativePath,
          omitted: false,
          inspectionComplete: true,
          content: redacted,
        },
      };
    },
  );

  registerAppTool(
    server,
    "renew_review_claim",
    {
      title: "Renew active review invocation claim lease",
      description: "Extend the lease on an actively claimed external reviewer invocation.",
      inputSchema: {
        enrollmentId: z.string().min(1),
        invocationId: z.string().min(1),
        fencingToken: z.string().min(1),
        leaseMs: z.number().int().min(10_000).max(3_600_000).optional(),
      },
      outputSchema: {
        renewed: z.boolean(),
        leaseExpiresAt: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ enrollmentId, invocationId, fencingToken, leaseMs }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "renew_review_claim");
      const principalId = livePrincipalId(config);
      if (!config.db || !principalId) return err("Authenticated reviewer principal and database are required.");
      const enrollments = new ExternalReviewerEnrollmentStore(config.db);
      const authz = enrollments.authorize({
        enrollmentId,
        authenticatedPrincipalId: principalId,
        connectorIdentity: resolveConnectorIdentity(config),
        requiredCapability: "claim_review",
      });
      if (!authz.ok) return err(`[${authz.reason}] ${authz.message}`);
      const invocations = new ReviewerInvocationStore(config.db);
      const renewed = invocations.renewClaim(invocationId, fencingToken, leaseMs);
      if (!renewed) return err("Claim cannot be renewed: invalid fencing token, expired lease, or terminal invocation.");
      if (renewed.handoffId && config.reviewRoutes) {
        const handoff = config.reviewRoutes.getHandoffById(renewed.handoffId);
        if (handoff && handoff.status === "claimed") {
          try {
            config.reviewRoutes.renewHandoffClaim({
              handoffId: handoff.id,
              expectedRevision: handoff.revision,
              principalId,
              ownerContextId: `enrollment:${authz.enrollment.id}`,
              claimLeaseMs: leaseMs,
            });
          } catch { /* invocation lease already renewed */ }
        }
      }
      return {
        content: [{ type: "text" as const, text: `Renewed claim lease for ${invocationId} until ${renewed.claimLeaseExpiresAt}.` }],
        structuredContent: { renewed: true, leaseExpiresAt: renewed.claimLeaseExpiresAt },
      };
    },
  );

  registerAppTool(
    server,
    "release_review_claim",
    {
      title: "Release unused or abandoned review invocation claim",
      description: "Release an active external reviewer invocation claim back to pending.",
      inputSchema: {
        enrollmentId: z.string().min(1),
        invocationId: z.string().min(1),
        fencingToken: z.string().min(1),
      },
      outputSchema: {
        released: z.boolean(),
        state: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ enrollmentId, invocationId, fencingToken }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "release_review_claim");
      const principalId = livePrincipalId(config);
      if (!config.db || !principalId) return err("Authenticated reviewer principal and database are required.");
      const enrollments = new ExternalReviewerEnrollmentStore(config.db);
      const authz = enrollments.authorize({
        enrollmentId,
        authenticatedPrincipalId: principalId,
        connectorIdentity: resolveConnectorIdentity(config),
        requiredCapability: "claim_review",
      });
      if (!authz.ok) return err(`[${authz.reason}] ${authz.message}`);
      const invocations = new ReviewerInvocationStore(config.db);
      const released = invocations.releaseClaim(invocationId, fencingToken);
      if (!released) return err("Claim cannot be released: invalid fencing token or invocation is not claimed.");
      return {
        content: [{ type: "text" as const, text: `Released claim on invocation ${invocationId}.` }],
        structuredContent: { released: true, state: released.state },
      };
    },
  );

  registerAppTool(
    server,
    "report_review_blocker",
    {
      title: "Report external review blocker",
      description: "Record why an external reviewer cannot complete inspection (auth, confirmation, quota, or uncertain) without settling the review.",
      inputSchema: {
        enrollmentId: z.string().min(1),
        invocationId: z.string().min(1),
        blockerState: z.enum(["blocked_auth", "blocked_confirmation", "blocked_quota", "uncertain"]),
        blockerCode: z.string().min(1).max(128),
        reason: z.string().min(1).max(2_000),
      },
      outputSchema: {
        invocationId: z.string(),
        state: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ enrollmentId, invocationId, blockerState, blockerCode, reason }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "report_review_blocker");
      const principalId = livePrincipalId(config);
      if (!config.db || !principalId) return err("Authenticated reviewer principal and database are required.");
      const enrollments = new ExternalReviewerEnrollmentStore(config.db);
      const authz = enrollments.authorize({
        enrollmentId,
        authenticatedPrincipalId: principalId,
        connectorIdentity: resolveConnectorIdentity(config),
      });
      if (!authz.ok) return err(`[${authz.reason}] ${authz.message}`);
      const invocations = new ReviewerInvocationStore(config.db);
      const updated = invocations.markBlocked(invocationId, blockerState, blockerCode, reason);
      if (!updated) return err("Unable to record blocker: invocation not found or already terminal.");
      return {
        content: [{ type: "text" as const, text: `Recorded ${blockerState} (${blockerCode}) on invocation ${invocationId}.` }],
        structuredContent: { invocationId: updated.id, state: updated.state },
      };
    },
  );

  registerAppTool(
    server,
    "submit_review_verdict",
    {
      title: "Submit external review verdict via canonical feedback authority",
      description: "Commit review feedback for an actively claimed invocation by delegating to Kontrol's canonical reviewWorkflow.provideFeedback. Validates enrollment, fencing token, lease, packetSha256, routeEpoch, submission identity, and protected-path inspection completeness.",
      inputSchema: {
        enrollmentId: z.string().min(1),
        invocationId: z.string().min(1),
        fencingToken: z.string().min(1),
        packetSha256: z.string().min(1),
        verdict: z.enum(["approve", "changes_requested", "reject"]),
        comments: z.string().min(1),
        requiredActions: z.array(z.string()).optional(),
        inspectionComplete: z.boolean().optional(),
      },
      outputSchema: {
        settled: z.boolean(),
        invocationId: z.string(),
        workSessionId: z.string(),
        verdict: z.string(),
        feedbackId: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ enrollmentId, invocationId, fencingToken, packetSha256, verdict, comments, requiredActions, inspectionComplete }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "submit_review_verdict");
      const principalId = livePrincipalId(config);
      if (!config.db || !principalId) return err("Authenticated reviewer principal and database are required.");
      const enrollments = new ExternalReviewerEnrollmentStore(config.db);
      const authz = enrollments.authorize({
        enrollmentId,
        authenticatedPrincipalId: principalId,
        connectorIdentity: resolveConnectorIdentity(config),
        requiredCapability: "submit_verdict",
      });
      if (!authz.ok) return err(`[${authz.reason}] ${authz.message}`);

      const invocations = new ReviewerInvocationStore(config.db);
      const inv = invocations.get(invocationId);
      if (!inv) return err(`Unknown invocation: ${invocationId}`);
      if (inv.claimFencingToken !== fencingToken) {
        return err("Settlement rejected: claim fencing token mismatch.");
      }
      if (inv.state !== "picked_up" && inv.state !== "inspecting") {
        return err(`Settlement rejected: invocation state is ${inv.state}.`);
      }
      if (inv.claimLeaseExpiresAt && Date.parse(inv.claimLeaseExpiresAt) <= Date.now()) {
        return err("Settlement rejected: review claim lease has expired.");
      }
      if (inv.packetSha256 && inv.packetSha256 !== packetSha256) {
        return err("Settlement rejected: packetSha256 does not match the immutable review packet.");
      }
      if (inv.protocol === "kontrol.human-approval-notice.v1") {
        return err("Settlement rejected: human approval notices can never be settled via submit_review_verdict.");
      }

      // Check route epoch & round budget
      const route = config.reviewRoutes?.getRouteBySession(inv.workSessionId);
      if (route && route.routeEpoch !== inv.routeEpoch) {
        invocations.fenceForRouteEpoch(route.id, route.routeEpoch);
        return err(`Settlement rejected: route epoch changed (${inv.routeEpoch} != ${route.routeEpoch}).`);
      }
      if (verdict === "changes_requested" && route && route.completedReviewRounds >= route.maxReviewRounds) {
        return err(`Round budget exhausted (${route.completedReviewRounds}/${route.maxReviewRounds}); escalate to human operator rather than continuing or auto-approving.`);
      }
      if (verdict === "approve" && inspectionComplete === false) {
        return err("Automated approval rejected: inspectionComplete is false (protected paths omitted); human review required.");
      }

      const session = config.workSessions.get(inv.workSessionId);
      const latest = session?.latestSubmission;
      if (!session || !latest) return err("Work session or latest submission not found.");
      if (inv.submissionId && latest.id !== inv.submissionId) {
        invocations.supersedeForHandoff(inv.handoffId ?? "");
        return err(`Settlement rejected: submission ${inv.submissionId} was superseded by ${latest.id}.`);
      }
      // Enforce protected-path omission from canonical submission coverage
      if (verdict === "approve" && latest.coverage?.uncoveredPaths && latest.coverage.uncoveredPaths.length > 0) {
        const extraProtected = config.serverConfig?.webuiExtraProtectedPaths;
        if (latest.coverage.uncoveredPaths.some((p) => isCloudProtectedPath(p, extraProtected))) {
          return err("Automated approval rejected: submission includes cloud-protected paths; human review required.");
        }
      }

      try {
        const result = await config.reviewWorkflow.provideFeedback({
          sessionId: inv.workSessionId,
          verdict,
          comments,
          requiredActions,
          submissionId: latest.id,
          diffSha256: latest.diffSha256,
          reviewEpoch: latest.reviewEpoch,
          invocationOrigin: "authenticated_reviewer",
          reviewerPrincipalId: principalId,
          reviewerOwnerContextId: `enrollment:${authz.enrollment.id}`,
        });
        invocations.markSettled(inv.id, fencingToken);
        return {
          content: [{ type: "text" as const, text: `Committed ${verdict} for ${inv.workSessionId} via invocation ${inv.id}.` }],
          structuredContent: {
            settled: true,
            invocationId: inv.id,
            workSessionId: inv.workSessionId,
            verdict: result.verdict,
          },
        };
      } catch (error) {
        return err(`Canonical feedback authority rejected verdict: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  );
}
