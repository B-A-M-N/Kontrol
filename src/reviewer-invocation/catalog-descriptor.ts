/**
 * Single Canonical External Reviewer Restricted MCP Tool Catalog Descriptor
 * (K-WAKE-R5-016).
 *
 * Shared source of truth for BOTH `src/mcp/workspace-server.ts` (tool catalog
 * filtering) AND `src/qualification/runtime-qualification.ts` (qualification
 * fingerprint derivation) — zero duplicated hardcoded tool lists.
 */
import { createHash } from "node:crypto";

export const EXTERNAL_REVIEWER_CATALOG_VERSION = "external-reviewer-catalog:v2";

export const INVOCATION_REVIEWER_TOOL_CATALOG_ENTRIES = Object.freeze([
  { name: "claim_next_review", capability: "claim_review", protocol: "kontrol.review-browser-prompt.v1" },
  { name: "claim_review_invocation", capability: "claim_review", protocol: "all" },
  { name: "renew_review_claim", capability: "claim_review", protocol: "all" },
  { name: "release_review_claim", capability: "claim_review", protocol: "all" },
  { name: "get_review_packet", capability: "inspect_snapshot", protocol: "all" },
  { name: "get_review_submission", capability: "inspect_snapshot", protocol: "kontrol.review-browser-prompt.v1" },
  { name: "read_review_snapshot", capability: "inspect_snapshot", protocol: "kontrol.review-browser-prompt.v1" },
  { name: "submit_review_verdict", capability: "submit_verdict", protocol: "kontrol.review-browser-prompt.v1" },
  { name: "report_review_blocker", capability: "claim_review", protocol: "all" },
  { name: "resolve_consultation", capability: "resolve_consultation", protocol: "kontrol.webui-agent-message.v1" },
  { name: "submit_invocation_supervisor_decision", capability: "submit_supervisor_decision", protocol: "kontrol.webui-supervisor-decision.v1" },
  { name: "acknowledge_approval_notice", capability: "acknowledge_approval_notice", protocol: "kontrol.human-approval-notice.v1" },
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
