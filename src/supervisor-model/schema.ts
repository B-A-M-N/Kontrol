/**
 * Strict structured-output schema for cloud supervisor decisions.
 * Never parse arbitrary prose heuristically; any schema violation fails closed.
 */
import { z } from "zod/v4";
import type { CloudSupervisorDecision } from "./types.js";

export const CLOUD_SUPERVISOR_PROMPT_SCHEMA_VERSION = "v1";

export const cloudFindingSchema = z.object({
  severity: z.enum(["blocker", "high", "medium", "low"]),
  category: z.enum(["correctness", "architecture", "security", "testing", "scope", "maintainability", "user_intent"]),
  disposition: z.enum(["blocking", "required_followup", "advisory", "future_improvement"]),
  description: z.string().trim().min(1).max(4_000),
  evidence: z.array(z.string().max(1_000)).max(20),
  requiredAction: z.string().trim().min(1).max(2_000),
  requiredVerification: z.array(z.string().trim().min(1).max(500)).max(10),
}).strict();

export const cloudWorkOrderSchema = z.object({
  objectiveForThisTurn: z.string().trim().min(1).max(4_000),
  requiredFindingIds: z.array(z.string().max(200)).max(50),
  acceptanceCriterionIds: z.array(z.string().max(200)).max(50),
  requiredActions: z.array(z.string().trim().min(1).max(2_000)).max(30),
  prohibitedActions: z.array(z.string().trim().min(1).max(1_000)).max(30),
  requiredVerification: z.array(z.string().trim().min(1).max(500)).max(20),
  expectedDeliverables: z.array(z.string().trim().min(1).max(1_000)).max(20),
  contextReferences: z.array(z.string().trim().min(1).max(500)).max(30),
}).strict();

export const cloudRoutingSchema = z.object({
  action: z.enum(["continue_current", "handoff"]),
  targetAgentId: z.string().trim().min(1).max(200).optional(),
  reason: z.string().trim().min(1).max(2_000),
}).strict().superRefine((value, ctx) => {
  if (value.action === "handoff" && !value.targetAgentId) {
    ctx.addIssue({
      code: "custom",
      path: ["targetAgentId"],
      message: "handoff routing requires an explicit durable targetAgentId",
    });
  }
});

export const cloudUncertaintySchema = z.object({
  area: z.string().trim().min(1).max(500),
  level: z.enum(["verified", "likely", "uncertain", "not_inspected"]),
  detail: z.string().trim().min(1).max(2_000),
}).strict();

export const cloudSupervisorDecisionSchema = z.object({
  decision: z.enum(["approval_pending", "correction_pending", "awaiting_human"]),
  summary: z.string().trim().min(1).max(4_000),
  reasons: z.array(z.string().trim().min(1).max(2_000)).max(30),
  findings: z.array(cloudFindingSchema).max(50),
  workOrder: cloudWorkOrderSchema.optional(),
  routing: cloudRoutingSchema.optional(),
  requestedVerification: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
  uncertainty: z.array(cloudUncertaintySchema).max(30),
}).strict().superRefine((val, ctx) => {
  // P0-6: Cross-field semantic validation — reject contradictory approval_pending,
  // empty correction_pending, or routing directives on awaiting_human.
  if (val.decision === "approval_pending") {
    const blockingFindings = val.findings.filter(
      (f) => f.disposition === "blocking" || f.disposition === "required_followup"
        || ((f.severity === "blocker" || f.severity === "high") && f.disposition !== "advisory" && f.disposition !== "future_improvement"),
    );
    if (blockingFindings.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["findings"],
        message: "approval_pending cannot carry blocking or required_followup findings",
      });
    }
    if (val.requestedVerification && val.requestedVerification.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["requestedVerification"],
        message: "approval_pending cannot include requestedVerification",
      });
    }
    if (val.routing?.action === "handoff") {
      ctx.addIssue({
        code: "custom",
        path: ["routing"],
        message: "approval_pending cannot request an agent handoff",
      });
    }
    if (val.workOrder) {
      ctx.addIssue({
        code: "custom",
        path: ["workOrder"],
        message: "approval_pending cannot include a correction workOrder",
      });
    }
    const unresolvedUncertainty = val.uncertainty.filter(
      (u) => u.level === "uncertain" || u.level === "not_inspected",
    );
    if (unresolvedUncertainty.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["uncertainty"],
        message: "approval_pending cannot carry uncertain or not_inspected entries",
      });
    }
  } else if (val.decision === "correction_pending") {
    const hasActionable = val.reasons.length > 0
      || val.findings.length > 0
      || (val.requestedVerification?.length ?? 0) > 0
      || Boolean(val.workOrder && (val.workOrder.requiredActions.length > 0 || val.workOrder.objectiveForThisTurn.trim().length > 0));
    if (!hasActionable) {
      ctx.addIssue({
        code: "custom",
        path: ["reasons"],
        message: "correction_pending must contain at least one actionable reason, finding, requestedVerification, or workOrder",
      });
    }
  } else if (val.decision === "awaiting_human") {
    if (val.routing?.action === "handoff") {
      ctx.addIssue({
        code: "custom",
        path: ["routing"],
        message: "awaiting_human cannot carry a handoff routing directive",
      });
    }
  }
});

export function parseCloudSupervisorDecision(
  raw: unknown,
): { ok: true; decision: CloudSupervisorDecision } | { ok: false; message: string } {
  const parsed = cloudSupervisorDecisionSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    return { ok: false, message: `Cloud supervisor decision schema violation: ${issues}` };
  }
  return { ok: true, decision: parsed.data };
}

/**
 * Strict JSON Schema for OpenAI Responses API structured outputs
 * (`text.format: { type: "json_schema", name: "cloud_supervisor_decision", strict: true, schema }`).
 */
export const CLOUD_SUPERVISOR_DECISION_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["decision", "summary", "reasons", "findings", "workOrder", "routing", "requestedVerification", "uncertainty"],
  properties: {
    decision: { type: "string", enum: ["approval_pending", "correction_pending", "awaiting_human"] },
    summary: { type: "string" },
    reasons: { type: "array", items: { type: "string" } },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "category", "disposition", "description", "evidence", "requiredAction", "requiredVerification"],
        properties: {
          severity: { type: "string", enum: ["blocker", "high", "medium", "low"] },
          category: { type: "string", enum: ["correctness", "architecture", "security", "testing", "scope", "maintainability", "user_intent"] },
          disposition: { type: "string", enum: ["blocking", "required_followup", "advisory", "future_improvement"] },
          description: { type: "string" },
          evidence: { type: "array", items: { type: "string" } },
          requiredAction: { type: "string" },
          requiredVerification: { type: "array", items: { type: "string" } },
        },
      },
    },
    workOrder: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["objectiveForThisTurn", "requiredFindingIds", "acceptanceCriterionIds", "requiredActions", "prohibitedActions", "requiredVerification", "expectedDeliverables", "contextReferences"],
          properties: {
            objectiveForThisTurn: { type: "string" },
            requiredFindingIds: { type: "array", items: { type: "string" } },
            acceptanceCriterionIds: { type: "array", items: { type: "string" } },
            requiredActions: { type: "array", items: { type: "string" } },
            prohibitedActions: { type: "array", items: { type: "string" } },
            requiredVerification: { type: "array", items: { type: "string" } },
            expectedDeliverables: { type: "array", items: { type: "string" } },
            contextReferences: { type: "array", items: { type: "string" } },
          },
        },
      ],
    },
    routing: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["action", "targetAgentId", "reason"],
          properties: {
            action: { type: "string", enum: ["continue_current", "handoff"] },
            targetAgentId: { anyOf: [{ type: "null" }, { type: "string" }] },
            reason: { type: "string" },
          },
        },
      ],
    },
    requestedVerification: {
      anyOf: [
        { type: "null" },
        { type: "array", items: { type: "string" } },
      ],
    },
    uncertainty: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["area", "level", "detail"],
        properties: {
          area: { type: "string" },
          level: { type: "string", enum: ["verified", "likely", "uncertain", "not_inspected"] },
          detail: { type: "string" },
        },
      },
    },
  },
} as const;

/** Normalize OpenAI strict-schema nulls into optional fields before Zod validation. */
export function normalizeStructuredNulls(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = { ...(raw as Record<string, unknown>) };
  if (obj.workOrder === null) delete obj.workOrder;
  if (obj.requestedVerification === null) delete obj.requestedVerification;
  if (obj.routing === null) {
    delete obj.routing;
  } else if (obj.routing && typeof obj.routing === "object" && !Array.isArray(obj.routing)) {
    const routing = { ...(obj.routing as Record<string, unknown>) };
    if (routing.targetAgentId === null) delete routing.targetAgentId;
    obj.routing = routing;
  }
  return obj;
}
