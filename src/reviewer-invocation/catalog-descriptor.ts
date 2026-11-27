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

export const EXTERNAL_REVIEWER_CATALOG_VERSION = "external-reviewer-catalog:v5";

const CLAIM_OUTPUT_SCHEMA = {
  status: z.enum(["claimed", "no_pending_review", "already_settled", "pickup_scan_incomplete"]),
  recoveredFromIdempotency: z.boolean().optional(),
  continuationAvailable: z.boolean().optional(),
  continuationToken: z.string().optional(),
  settlementVerdict: z.string().optional(),
  settlementFeedbackId: z.string().optional(),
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
  externalPacketSha256: z.string().optional(),
  packetRepresentation: z.string().optional(),
  snapshotKind: z.string().optional(),
  snapshotRef: z.string().optional(),
  packet: z.record(z.string(), z.unknown()).optional(),
};

export const REVIEWER_TOOL_ZOD_SCHEMAS = {
  claim_next_review: {
    capability: "claim_review",
    supportedProtocols: ["kontrol.review-browser-prompt.v1"] as const,
    annotations: { readOnlyHint: false } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      clientMutationId: z.string().min(1).max(200).optional(),
      leaseMs: z.number().int().min(10_000).max(3_600_000).optional(),
      continuationToken: z.string().min(1).max(512).optional(),
    },
    output: CLAIM_OUTPUT_SCHEMA,
  },
  claim_review_invocation: {
    capability: "claim_review",
    supportedProtocols: ["all"] as const,
    annotations: { readOnlyHint: false } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      invocationId: z.string().min(1),
      clientMutationId: z.string().min(1).max(200).optional(),
      leaseMs: z.number().int().min(10_000).max(3_600_000).optional(),
    },
    output: CLAIM_OUTPUT_SCHEMA,
  },
  get_review_packet: {
    capability: "inspect_snapshot",
    supportedProtocols: ["all"] as const,
    annotations: { readOnlyHint: true } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      invocationId: z.string().min(1),
      fencingToken: z.string().min(1),
    },
    output: {
      invocationId: z.string(),
      state: z.string(),
      packetRepresentation: z.string(),
      packetSha256: z.string(),
      externalPacketSha256: z.string(),
      inspectionReceiptId: z.string(),
      packet: z.record(z.string(), z.unknown()),
    },
  },
  read_review_snapshot: {
    capability: "inspect_snapshot",
    supportedProtocols: ["kontrol.review-browser-prompt.v1"] as const,
    annotations: { readOnlyHint: true } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      invocationId: z.string().min(1),
      fencingToken: z.string().min(1),
      snapshotRef: z.string().min(1),
      relativePath: z.string().min(1),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(200_000).optional(),
    },
    output: {
      snapshotRef: z.string(),
      relativePath: z.string(),
      omitted: z.boolean(),
      binary: z.boolean().optional(),
      truncated: z.boolean().optional(),
      totalBytes: z.number().optional(),
      canonicalContentSha256: z.string().optional(),
      canonicalTotalBytes: z.number().optional(),
      externalContentSha256: z.string().optional(),
      externalTotalBytes: z.number().optional(),
      offsetBytes: z.number().optional(),
      returnedBytes: z.number().optional(),
      nextOffsetBytes: z.number().optional(),
      inspectionComplete: z.boolean(),
      inspectionReceiptId: z.string(),
      content: z.string().optional(),
      reason: z.string().optional(),
    },
  },
  renew_review_claim: {
    capability: "claim_review",
    supportedProtocols: ["all"] as const,
    annotations: { readOnlyHint: false } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      invocationId: z.string().min(1),
      fencingToken: z.string().min(1),
      leaseMs: z.number().int().min(10_000).max(3_600_000).optional(),
    },
    output: {
      renewed: z.boolean(),
      leaseExpiresAt: z.string().optional(),
    },
  },
  release_review_claim: {
    capability: "claim_review",
    supportedProtocols: ["all"] as const,
    annotations: { readOnlyHint: false } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      invocationId: z.string().min(1),
      fencingToken: z.string().min(1),
    },
    output: {
      released: z.boolean(),
      state: z.string(),
    },
  },
  report_review_blocker: {
    capability: "claim_review",
    supportedProtocols: ["all"] as const,
    annotations: { readOnlyHint: false } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      invocationId: z.string().min(1),
      fencingToken: z.string().min(1),
      blockerState: z.enum(["blocked_auth", "blocked_confirmation", "blocked_quota", "uncertain"]),
      blockerCode: z.string().min(1).max(128),
      reason: z.string().min(1).max(2_000),
    },
    output: {
      invocationId: z.string(),
      state: z.string(),
    },
  },
  submit_review_verdict: {
    capability: "submit_verdict",
    supportedProtocols: ["kontrol.review-browser-prompt.v1"] as const,
    annotations: { readOnlyHint: false } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      invocationId: z.string().min(1),
      fencingToken: z.string().min(1),
      packetSha256: z.string().min(1),
      verdict: z.enum(["approve", "changes_requested", "reject"]),
      comments: z.string().min(1),
      requiredActions: z.array(z.string()).optional(),
    },
    output: {
      settled: z.boolean(),
      idempotentReplay: z.boolean().optional(),
      invocationId: z.string(),
      workSessionId: z.string(),
      verdict: z.string(),
      feedbackId: z.string().optional(),
    },
  },
  resolve_consultation: {
    capability: "resolve_consultation",
    supportedProtocols: ["kontrol.webui-agent-message.v1"] as const,
    annotations: { readOnlyHint: false } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      invocationId: z.string().min(1),
      fencingToken: z.string().min(1),
      replyBody: z.string().min(1),
    },
    output: {
      settled: z.boolean(),
      idempotentReplay: z.boolean().optional(),
      invocationId: z.string(),
      replyId: z.string(),
    },
  },
  submit_invocation_supervisor_decision: {
    capability: "submit_supervisor_decision",
    supportedProtocols: ["kontrol.webui-supervisor-decision.v1"] as const,
    annotations: { readOnlyHint: false } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      invocationId: z.string().min(1),
      fencingToken: z.string().min(1),
      decision: z.enum([
        "approve",
        "request_correction",
        "escalate_human",
        "approval_pending",
        "correction_pending",
        "awaiting_human",
      ]),
      rationale: z.string().min(1),
      requiredActions: z.array(z.string()).optional(),
    },
    output: {
      settled: z.boolean(),
      idempotentReplay: z.boolean().optional(),
      invocationId: z.string(),
      decision: z.string(),
    },
  },
  acknowledge_approval_notice: {
    capability: "acknowledge_approval_notice",
    supportedProtocols: ["kontrol.human-approval-notice.v1"] as const,
    annotations: { readOnlyHint: false } as const,
    input: {
      enrollmentId: z.string().min(1).optional(),
      invocationId: z.string().min(1),
      fencingToken: z.string().min(1),
      note: z.string().max(1000).optional(),
    },
    output: {
      acknowledged: z.boolean(),
      idempotentReplay: z.boolean().optional(),
      invocationId: z.string(),
    },
  },
  get_review_submission: {
    capability: "inspect_snapshot",
    supportedProtocols: ["kontrol.review-browser-prompt.v1"] as const,
    annotations: { readOnlyHint: false } as const,
    input: {
      sessionId: z.string().describe("Work session ID."),
      submissionId: z.string().optional().describe("Specific submission ID; defaults to the latest."),
      invocationId: z.string().optional().describe("Exact external reviewer invocation ID; mandatory for external invocation reviewers."),
      fencingToken: z.string().optional().describe("Exact active claim fencing token; mandatory for external invocation reviewers."),
      deliveryId: z.string().optional().describe("Exact WebUI browser deliveryId; mandatory for automated WebUI reviewers."),
      settlementCapability: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("Opaque capability included only in the exact browser-delivered review packet. Valid only for that delivery."),
      reviewEpoch: z.number().int().optional().describe("Exact review epoch from the browser-delivered review packet."),
      diffSha256: z.string().optional().describe("Exact submitted diff SHA-256 from the browser-delivered review packet."),
      handoffId: z.string().optional().describe("Exact review handoff ID from the browser-delivered review packet."),
      routeEpoch: z.number().int().optional().describe("Exact active route epoch from the browser-delivered review packet."),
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
      coverage: z.object({
        status: z.enum(["complete", "incomplete", "unknown"]),
        backend: z.enum(["git", "filesystem", "unknown"]),
        uncoveredPaths: z.array(z.string()),
        reasons: z.array(z.string()),
        assessedAt: z.string(),
        errorCode: z.string().optional(),
      }).optional(),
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
    inputSchema: canonicalizeJson(z.toJSONSchema(z.object(def.input), { io: "input" })) as Record<string, unknown>,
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
