/**
 * Mission, finding, criterion, and work-order Zod schemas extracted from
 * `src/bridge/context.ts` so tool registrations can import schemas without
 * depending on the full `BridgeConfig` composition module.
 */
import { z } from "zod/v4";

export const runtimeProbeSchema = z.object({
  url: z.string().url(),
  method: z.enum(["GET", "HEAD"]).optional(),
  expectedStatus: z.number().int().min(100).max(599).optional(),
  bodyIncludes: z.string().optional(),
});

export const missionCriterionSchema = z.object({
  id: z.string().optional(),
  description: z.string(),
  priority: z.enum(["required", "preferred"]).optional(),
  verificationType: z.enum(["test", "code_inspection", "runtime_behavior", "security_review", "manual_review"]).optional(),
  verificationCommand: z.string().optional(),
  runtimeProbe: runtimeProbeSchema.optional().describe("Loopback HTTP probe executed by Kontrol for runtime_behavior criteria."),
  affectedAreas: z.array(z.string()).optional(),
  dependsOnCriterionIds: z.array(z.string()).optional().describe("Stable criterion IDs that must be satisfied before this requirement is considered complete."),
  verificationGroup: z.string().optional().describe("Independent verification group for bounded parallel scheduling."),
  verificationScope: z.enum(["focused", "affected", "full"]).optional(),
  finalOnly: z.boolean().optional().describe("Run only during final verification."),
  mutatesWorkspace: z.boolean().optional().describe("Do not run concurrently with other verification commands."),
  commandVersion: z.string().optional().describe("Version/identity of the deterministic verifier command."),
}).superRefine((criterion, context) => {
  const verificationType = criterion.verificationType ?? (criterion.verificationCommand ? "test" : "manual_review");
  if (verificationType === "test" && !criterion.verificationCommand?.trim()) {
    context.addIssue({ code: "custom", path: ["verificationCommand"], message: "test criteria require a verificationCommand" });
  }
  if (verificationType === "runtime_behavior" && !criterion.runtimeProbe) {
    context.addIssue({ code: "custom", path: ["runtimeProbe"], message: "runtime_behavior criteria require a runtimeProbe" });
  }
  if (verificationType !== "test" && criterion.verificationCommand) {
    context.addIssue({ code: "custom", path: ["verificationCommand"], message: "verificationCommand is only supported for test criteria" });
  }
  if (verificationType !== "runtime_behavior" && criterion.runtimeProbe) {
    context.addIssue({ code: "custom", path: ["runtimeProbe"], message: "runtimeProbe is only supported for runtime_behavior criteria" });
  }
});

export const supervisedMissionOptionsSchema = z.object({
  desiredOutcome: z.string().optional(),
  constraints: z.array(z.unknown()).optional(),
  nonGoals: z.array(z.string()).optional(),
  acceptanceCriteria: z.array(missionCriterionSchema).optional(),
  supervisorInstructions: z.string().optional(),
  maxCorrectionRounds: z.number().int().min(1).max(50).optional(),
  maxWallTimeMinutes: z.number().int().min(1).max(10_080).optional(),
  finalVerification: z.array(z.string()).optional(),
  reviewCoverage: z.array(z.string()).optional(),
  completionClaim: z.enum(["implementation", "real_world_outcome"]).optional().describe("Declare whether completion means delivering/verifying an implementation or confirming a real-world result. real_world_outcome requires outcome_verified evidence and outcomeExpectedBehavior."),
  outcomeExpectedBehavior: z.string().trim().min(1).max(8_000).optional().describe("Required when outcomeEvidence is outcome_verified; the exact user-visible behavior an authenticated external reviewer must observe."),
  outcomeEvidence: z.enum(["implementation_verified", "integration_verified", "outcome_verified"]).optional().describe("Minimum independent evidence strength required for mission completion. Defaults to implementation_verified for lightweight missions; outcome_verified requires an explicit outcome oracle beyond internal checks."),
  autonomyMode: z.enum(["manual", "verify_only", "correction_auto", "full"]).optional(),
  approvalMode: z.enum(["human_required", "policy_auto", "fully_automatic"]).optional(),
  decisionMode: z.enum(["deterministic", "webui_guarded", "cloud_guarded"]).optional().transform((value) =>
    value === "cloud_guarded" ? "webui_guarded" as const : value,
  ),
  webuiProvider: z.string().min(1).optional().describe("WebUI provider for webui_guarded supervision (e.g. chatgpt or gemini)."),
  webuiConversationMode: z.enum(["isolated_review", "persistent_project_thread", "pinned_conversation"]).optional().describe("Conversation mode for WebUI review routing. Omit to let the canonical workspace/Project resolver select persistent_project_thread for verified bound Projects or isolated_review when unbound."),
  webuiSettlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional().describe("Settlement mode for the WebUI supervisor transport return path. Omit to inherit configured return-path settlement mode."),
  pinnedTargetId: z.string().min(1).optional().describe("Required when webuiConversationMode is pinned_conversation: exact browser targetId of the verified Project conversation to bind before worker dispatch."),
  workflowMode: z.enum(["direct", "kontrol_enforced"]).optional(),
}).superRefine((data, ctx) => {
  // P1-02: A mission that requires integration evidence but declares no final
  // verification command cannot reach its own success predicate. Reject this
  // impossible contract at the tool boundary with actionable feedback.
  if (data.outcomeEvidence === "integration_verified" && (!data.finalVerification || data.finalVerification.length === 0)) {
    ctx.addIssue({
      code: "custom",
      path: ["finalVerification"],
      message: "outcomeEvidence integration_verified requires at least one finalVerification command.",
    });
  }
  if (data.outcomeEvidence === "outcome_verified" && !data.outcomeExpectedBehavior?.trim()) {
    ctx.addIssue({
      code: "custom",
      path: ["outcomeExpectedBehavior"],
      message: "outcomeEvidence outcome_verified requires the exact user-visible behavior an authenticated external reviewer must confirm.",
    });
  }
  if (data.completionClaim === "real_world_outcome"
    && data.outcomeEvidence !== undefined
    && data.outcomeEvidence !== "outcome_verified") {
    ctx.addIssue({ code: "custom", path: ["outcomeEvidence"], message: "completionClaim real_world_outcome requires outcomeEvidence outcome_verified or stronger." });
  }
  if (data.completionClaim === "real_world_outcome" && !data.outcomeExpectedBehavior?.trim()) {
    ctx.addIssue({ code: "custom", path: ["outcomeExpectedBehavior"], message: "completionClaim real_world_outcome requires the exact user-visible behavior an authenticated external reviewer must confirm." });
  }
});

export const findingSchema = z.object({
  id: z.string().optional(),
  introducedInSubmissionId: z.string().optional(),
  scope: z.enum(["in_scope", "regression", "out_of_scope"]).optional().describe("in_scope/regression findings extend the correction loop; out_of_scope findings are advisory and never block approval."),
  disposition: z.enum(["blocking", "required_followup", "advisory", "future_improvement"]).optional().describe("Controls whether a finding blocks or merely informs the mission loop."),
  severity: z.enum(["blocker", "high", "medium", "low"]).optional(),
  category: z.enum(["correctness", "architecture", "security", "testing", "scope", "maintainability", "user_intent"]).optional(),
  description: z.string(),
  evidence: z.array(z.unknown()).optional(),
  requiredAction: z.string(),
  requiredVerification: z.array(z.string().trim().min(1)).optional(),
  status: z.enum(["open", "claimed_resolved", "waived"]).optional(),
});

export const criterionUpdateSchema = z.object({
  id: z.string(),
  status: z.enum(["unverified", "partially_verified", "verified", "failed"]),
});

export const findingUpdateSchema = z.object({
  id: z.string(),
  status: z.enum(["open", "claimed_resolved", "waived"]),
  waiverReason: z.string().optional(),
  disposition: z.enum(["blocking", "required_followup", "advisory", "future_improvement"]).optional(),
});

export const workOrderSchema = z.object({
  objectiveForThisTurn: z.string(),
  requiredFindingIds: z.array(z.string()).optional(),
  acceptanceCriterionIds: z.array(z.string()).optional(),
  requiredActions: z.array(z.string()).optional(),
  prohibitedActions: z.array(z.string()).optional(),
  requiredVerification: z.array(z.unknown()).optional(),
  expectedDeliverables: z.array(z.string()).optional(),
  contextReferences: z.array(z.string()).optional(),
  preferredAgent: z.string().optional(),
  reviewCoverage: z.array(z.string()).optional().describe("Review lenses explicitly covered by this reviewer pass (accumulated onto the completion report)."),
  uncertainty: z.array(z.unknown()).optional().describe("Explicit uncertainty entries (verified/likely/uncertain/not inspected) so a deep review can end honestly."),
});
