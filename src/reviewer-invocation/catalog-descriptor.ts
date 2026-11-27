/**
 * Single Canonical External Reviewer Restricted MCP Tool Catalog Descriptor
 * (K-WAKE-R5-016, K-WAKE-R6-014, K-WAKE-R7-011).
 *
 * Shared source of truth for BOTH `src/mcp/workspace-server.ts` (tool catalog
 * filtering), tool registration schemas, AND `src/qualification/runtime-qualification.ts`
 * (qualification fingerprint derivation). Fingerprints are derived from actual
 * `zod/v4` JSON Schemas — never manually duplicated string arrays.
 */
import { createHash } from "node:crypto";
import { z } from "zod/v4";

export const EXTERNAL_REVIEWER_CATALOG_VERSION = "external-reviewer-catalog:v4";

export const REVIEWER_TOOL_ZOD_SCHEMAS = {
  claim_next_review: {
    capability: "claim_review",
    supportedProtocols: ["kontrol.review-browser-prompt.v1"] as const,
    input: {
      clientMutationId: z.string().optional(),
      leaseMs: z.number().int().min(30_000).max(3_600_000).optional(),
    },
    output: {
      status: z.string(),
      continuationAvailable: z.boolean().optional(),
      invocationId: z.string().optional(),
      fencingToken: z.string().optional(),
      leaseExpiresAt: z.string().optional(),
      snapshotKind: z.string().optional(),
      snapshotRef: z.string().optional(),
      packetSha256: z.string().optional(),
      externalPacketSha256: z.string().optional(),
      cloudEgressPolicyVersion: z.string().optional(),
      packet: z.record(z.string(), z.unknown()).optional(),
    },
  },
  claim_review_invocation: {
    capability: "claim_review",
    supportedProtocols: ["all"] as const,
    input: {
      invocationId: z.string(),
      clientMutationId: z.string().optional(),
      leaseMs: z.number().int().min(30_000).max(3_600_000).optional(),
    },
    output: {
      status: z.string(),
      invocationId: z.string().optional(),
      fencingToken: z.string().optional(),
      leaseExpiresAt: z.string().optional(),
      snapshotKind: z.string().optional(),
      snapshotRef: z.string().optional(),
      packetSha256: z.string().optional(),
      externalPacketSha256: z.string().optional(),
      cloudEgressPolicyVersion: z.string().optional(),
      packet: z.record(z.string(), z.unknown()).optional(),
    },
  },
  renew_review_claim: {
    capability: "claim_review",
    supportedProtocols: ["all"] as const,
    input: {
      invocationId: z.string(),
      fencingToken: z.string(),
      leaseMs: z.number().int().min(30_000).max(3_600_000).optional(),
    },
    output: {
      invocationId: z.string(),
      claimLeaseExpiresAt: z.string().optional(),
    },
  },
  release_review_claim: {
    capability: "claim_review",
    supportedProtocols: ["all"] as const,
    input: {
      invocationId: z.string(),
      fencingToken: z.string(),
      reason: z.string().optional(),
    },
    output: {
      invocationId: z.string(),
      state: z.string(),
    },
  },
  get_review_packet: {
    capability: "inspect_snapshot",
    supportedProtocols: ["all"] as const,
    input: {
      invocationId: z.string(),
      fencingToken: z.string(),
    },
    output: {
      invocationId: z.string(),
      state: z.string(),
      packetRepresentation: z.string(),
      canonicalPacketSha256: z.string(),
      externalPacketSha256: z.string(),
      cloudEgressPolicyVersion: z.string(),
      packet: z.record(z.string(), z.unknown()),
      inspectionReceiptId: z.string(),
    },
  },
  get_review_submission: {
    capability: "inspect_snapshot",
    supportedProtocols: ["kontrol.review-browser-prompt.v1"] as const,
    input: {
      sessionId: z.string(),
      submissionId: z.string().optional(),
      invocationId: z.string().optional(),
      fencingToken: z.string().optional(),
      deliveryId: z.string().optional(),
      settlementCapability: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
      reviewEpoch: z.number().int().optional(),
      diffSha256: z.string().optional(),
      handoffId: z.string().optional(),
      routeEpoch: z.number().int().optional(),
    },
    output: {
      submissionId: z.string(),
      sessionId: z.string(),
      status: z.string(),
      submissionNumber: z.number(),
      reviewEpoch: z.number(),
      snapshotKind: z.enum(["git", "filesystem"]).optional(),
      snapshotRef: z.string().optional(),
      diffSha256: z.string().optional(),
      patch: z.string(),
      files: z.array(z.object({
        path: z.string(),
        previousPath: z.string().optional(),
        type: z.string().optional(),
        operation: z.string().optional(),
        additions: z.number(),
        removals: z.number(),
      })),
      fileCount: z.number(),
      additions: z.number(),
      removals: z.number(),
      message: z.string().optional(),
      inspectionComplete: z.boolean().optional(),
      inspectionLimitations: z.array(z.string()).optional(),
      cloudProjectionSha256: z.string().optional(),
    },
  },
  read_review_snapshot: {
    capability: "inspect_snapshot",
    supportedProtocols: ["kontrol.review-browser-prompt.v1"] as const,
    input: {
      invocationId: z.string(),
      fencingToken: z.string(),
      snapshotRef: z.string(),
      relativePath: z.string(),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(262_144).optional(),
    },
    output: {
      snapshotRef: z.string(),
      relativePath: z.string(),
      omitted: z.boolean(),
      binary: z.boolean().optional(),
      truncated: z.boolean().optional(),
      totalBytes: z.number().optional(),
      inspectionComplete: z.boolean(),
      content: z.string().optional(),
      reason: z.string().optional(),
      inspectionReceiptId: z.string(),
    },
  },
  submit_review_verdict: {
    capability: "submit_verdict",
    supportedProtocols: ["kontrol.review-browser-prompt.v1"] as const,
    input: {
      invocationId: z.string(),
      fencingToken: z.string(),
      packetSha256: z.string(),
      verdict: z.enum(["approve", "changes_requested", "reject"]),
      comments: z.string(),
      requiredActions: z.array(z.string()).optional(),
    },
    output: {
      settled: z.boolean(),
      idempotentReplay: z.boolean(),
      invocationId: z.string(),
      feedbackId: z.string().optional(),
      receipt: z.record(z.string(), z.unknown()),
    },
  },
  report_review_blocker: {
    capability: "claim_review",
    supportedProtocols: ["all"] as const,
    input: {
      invocationId: z.string(),
      fencingToken: z.string(),
      blockerCode: z.string(),
      reason: z.string(),
    },
    output: {
      invocationId: z.string(),
      state: z.string(),
      blockerCode: z.string(),
    },
  },
  resolve_consultation: {
    capability: "resolve_consultation",
    supportedProtocols: ["kontrol.webui-agent-message.v1"] as const,
    input: {
      invocationId: z.string(),
      fencingToken: z.string(),
      replyBody: z.string(),
    },
    output: {
      settled: z.boolean(),
      idempotentReplay: z.boolean(),
      invocationId: z.string(),
      replyId: z.string(),
      receipt: z.record(z.string(), z.unknown()),
    },
  },
  submit_invocation_supervisor_decision: {
    capability: "submit_supervisor_decision",
    supportedProtocols: ["kontrol.webui-supervisor-decision.v1"] as const,
    input: {
      invocationId: z.string(),
      fencingToken: z.string(),
      decision: z.enum(["approve", "request_correction", "escalate_human", "abort"]),
      rationale: z.string(),
      requiredActions: z.array(z.string()).optional(),
    },
    output: {
      settled: z.boolean(),
      idempotentReplay: z.boolean(),
      invocationId: z.string(),
      decision: z.string(),
      effectiveDecision: z.string(),
      decisionId: z.string(),
      receipt: z.record(z.string(), z.unknown()),
    },
  },
  acknowledge_approval_notice: {
    capability: "acknowledge_approval_notice",
    supportedProtocols: ["kontrol.human-approval-notice.v1"] as const,
    input: {
      invocationId: z.string(),
      fencingToken: z.string(),
      note: z.string().optional(),
    },
    output: {
      settled: z.boolean(),
      idempotentReplay: z.boolean(),
      invocationId: z.string(),
      noticeOnly: z.boolean(),
      receipt: z.record(z.string(), z.unknown()),
    },
  },
} as const;

export interface RegisteredReviewerToolDescriptor {
  name: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  requiredCapability: string;
  supportedProtocols: readonly string[];
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalizeJson((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

export const REGISTERED_REVIEWER_TOOL_DESCRIPTORS: readonly RegisteredReviewerToolDescriptor[] = Object.freeze(
  Object.entries(REVIEWER_TOOL_ZOD_SCHEMAS).map(([name, def]) => ({
    name,
    inputSchema: canonicalizeJson(z.toJSONSchema(z.object(def.input))) as Record<string, unknown>,
    outputSchema: canonicalizeJson(z.toJSONSchema(z.object(def.output))) as Record<string, unknown>,
    requiredCapability: def.capability,
    supportedProtocols: def.supportedProtocols,
  })),
);

export const INVOCATION_REVIEWER_TOOL_CATALOG_ENTRIES = REGISTERED_REVIEWER_TOOL_DESCRIPTORS;

export const CANONICAL_INVOCATION_REVIEWER_TOOL_NAMES: ReadonlySet<string> = new Set(
  REGISTERED_REVIEWER_TOOL_DESCRIPTORS.map((e) => e.name),
);

export function computeCatalogFingerprintFromDescriptors(
  descriptors: readonly RegisteredReviewerToolDescriptor[],
): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalizeJson({
      version: EXTERNAL_REVIEWER_CATALOG_VERSION,
      entries: descriptors,
    })))
    .digest("hex")
    .slice(0, 32);
}

export function computeCanonicalExternalReviewerCatalogFingerprint(): string {
  return computeCatalogFingerprintFromDescriptors(REGISTERED_REVIEWER_TOOL_DESCRIPTORS);
}
