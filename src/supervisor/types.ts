/**
 * Shared supervisor contracts. The vocabulary is the one the supervisor runtime
 * already persists; never introduce a second decision vocabulary.
 */
import type { SupervisorDecision } from "../supervisor-evaluator.js";
import type {
  CloudFindingInput,
  CloudRoutingDirective,
  CloudUncertaintyEntry,
  CloudWorkOrderInput,
} from "../supervisor-model/types.js";

export type { SupervisorDecision };

export interface SupervisorSemanticPlan {
  readonly decisionId: string;
  readonly summary: string;
  readonly findings: CloudFindingInput[];
  readonly workOrder?: CloudWorkOrderInput;
  readonly routing?: CloudRoutingDirective;
  readonly requestedVerification?: string[];
  readonly uncertainty?: CloudUncertaintyEntry[];
  readonly [key: string]: unknown;
}

export interface SupervisorEvaluation {
  decision: SupervisorDecision;
  reasons: string[];
  failureSetSha256?: string;
  failureCount?: number;
  semanticPlan?: SupervisorSemanticPlan;
  /** True when a WebUI decision job was queued and the supervisor should release its lease in evaluation_pending. */
  pendingSettlement?: boolean;
  pendingDecisionId?: string;
}
