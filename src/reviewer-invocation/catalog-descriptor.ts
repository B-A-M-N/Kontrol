/**
 * Single Canonical External Reviewer Restricted MCP Tool Catalog Descriptor
 * (K-WAKE-R5-016).
 *
 * Shared source of truth for BOTH `src/mcp/workspace-server.ts` (tool catalog
 * filtering) AND `src/qualification/runtime-qualification.ts` (qualification
 * fingerprint derivation) — zero duplicated hardcoded tool lists.
 */
import { createHash } from "node:crypto";

export const EXTERNAL_REVIEWER_CATALOG_VERSION = "external-reviewer-catalog:v3";

export const INVOCATION_REVIEWER_TOOL_CATALOG_ENTRIES = Object.freeze([
  {
    name: "claim_next_review",
    capability: "claim_review",
    protocol: "kontrol.review-browser-prompt.v1",
    inputSchema: ["clientMutationId?", "leaseMs?"],
    outputSchema: ["status", "invocationId?", "fencingToken?", "packetSha256?", "leaseExpiresAt?"],
  },
  {
    name: "claim_review_invocation",
    capability: "claim_review",
    protocol: "all",
    inputSchema: ["invocationId", "clientMutationId?", "leaseMs?"],
    outputSchema: ["status", "invocationId?", "fencingToken?", "packetSha256?", "leaseExpiresAt?"],
  },
  {
    name: "renew_review_claim",
    capability: "claim_review",
    protocol: "all",
    inputSchema: ["invocationId", "fencingToken", "leaseMs?"],
    outputSchema: ["invocationId", "claimLeaseExpiresAt"],
  },
  {
    name: "release_review_claim",
    capability: "claim_review",
    protocol: "all",
    inputSchema: ["invocationId", "fencingToken", "reason?"],
    outputSchema: ["invocationId", "state"],
  },
  {
    name: "get_review_packet",
    capability: "inspect_snapshot",
    protocol: "all",
    inputSchema: ["invocationId", "fencingToken"],
    outputSchema: ["invocationId", "state", "packetRepresentation", "canonicalPacketSha256", "externalPacketSha256", "cloudEgressPolicyVersion", "packet", "inspectionReceiptId"],
  },
  {
    name: "get_review_submission",
    capability: "inspect_snapshot",
    protocol: "kontrol.review-browser-prompt.v1",
    inputSchema: ["workSessionId", "invocationId", "fencingToken"],
    outputSchema: ["workSessionId", "submissionId", "packet"],
  },
  {
    name: "read_review_snapshot",
    capability: "inspect_snapshot",
    protocol: "kontrol.review-browser-prompt.v1",
    inputSchema: ["invocationId", "fencingToken", "snapshotRef", "relativePath", "offset?", "limit?"],
    outputSchema: ["relativePath", "snapshotRef", "content?", "omitted", "incomplete", "totalBytes?", "inspectionReceiptId"],
  },
  {
    name: "submit_review_verdict",
    capability: "submit_verdict",
    protocol: "kontrol.review-browser-prompt.v1",
    inputSchema: ["invocationId", "fencingToken", "packetSha256", "verdict", "comments", "requiredActions?"],
    outputSchema: ["settled", "idempotentReplay", "invocationId", "feedbackId?", "receipt"],
  },
  {
    name: "report_review_blocker",
    capability: "claim_review",
    protocol: "all",
    inputSchema: ["invocationId", "fencingToken", "blockerCode", "reason"],
    outputSchema: ["invocationId", "state", "blockerCode"],
  },
  {
    name: "resolve_consultation",
    capability: "resolve_consultation",
    protocol: "kontrol.webui-agent-message.v1",
    inputSchema: ["invocationId", "fencingToken", "replyBody"],
    outputSchema: ["settled", "idempotentReplay", "invocationId", "replyId", "receipt"],
  },
  {
    name: "submit_invocation_supervisor_decision",
    capability: "submit_supervisor_decision",
    protocol: "kontrol.webui-supervisor-decision.v1",
    inputSchema: ["invocationId", "fencingToken", "decision", "rationale", "requiredActions?"],
    outputSchema: ["settled", "idempotentReplay", "invocationId", "decision", "effectiveDecision", "decisionId", "receipt"],
  },
  {
    name: "acknowledge_approval_notice",
    capability: "acknowledge_approval_notice",
    protocol: "kontrol.human-approval-notice.v1",
    inputSchema: ["invocationId", "fencingToken", "note?"],
    outputSchema: ["settled", "idempotentReplay", "invocationId", "noticeOnly", "receipt"],
  },
] as const);

export const CANONICAL_INVOCATION_REVIEWER_TOOL_NAMES: ReadonlySet<string> = new Set(
  INVOCATION_REVIEWER_TOOL_CATALOG_ENTRIES.map((e) => e.name),
);

export function computeCanonicalExternalReviewerCatalogFingerprint(): string {
  return createHash("sha256")
    .update(JSON.stringify({
      version: EXTERNAL_REVIEWER_CATALOG_VERSION,
      entries: INVOCATION_REVIEWER_TOOL_CATALOG_ENTRIES,
    }))
    .digest("hex")
    .slice(0, 32);
}
