/**
 * Thin backward-compatible facade for Kontrol's policy & approval MCP tools.
 *
 * Implementation lives in cohesive modules under `src/policy/`:
 * - `types.ts` — config, schemas, card builders, mutation receipt wrapper
 * - `reviewer-authority.ts` — reviewer scope, presentation gate, grant ownership
 * - `presentation-authority.ts` — report/acknowledge approval presentation authority
 * - `approval-authority.ts` — provide/cancel policy approval authority
 * - `effective-policy.ts` — open_approval_center, describe_effective_policy, list/status tools
 * - `grant-management.ts` — list_policy_grants, revoke_policy_grant(s)
 * - `register.ts` — registerPolicyTools coordinator
 */
export {
  cancelPolicyApprovalAuthority,
  providePolicyApprovalAuthority,
} from "./policy/approval-authority.js";
export {
  acknowledgeApprovalPresentationAuthority,
  reportApprovalPresentationAuthority,
  resolveApprovalPresentationForNativeSurface,
} from "./policy/presentation-authority.js";
export { registerPolicyTools } from "./policy/register.js";
export {
  approvalCardSchema,
  approvalStatusSchema,
  genericApprovalScope,
  type ApprovalLifecycleState,
  type PolicyToolConfig,
} from "./policy/types.js";
