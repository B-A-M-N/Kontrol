/**
 * Thin backward-compatible facade for `kontrol qualify ...` commands.
 *
 * Implementation lives in cohesive modules under `src/cli/qualification/`:
 * - `context.ts` — CLI flags, MCP connection, live server identity
 * - `receipt-import.ts` — receipt listing & strict import with fingerprint recomputation
 * - `fixture-workspace.ts` — hermetic fixture workspace & explicit FixturePermissionContract
 * - `lifecycle.ts` — cleanup, inspect, resume, cancel, K-004 browser-blocker classification
 * - `status.ts` — operational qualification status
 * - `workflows/*` — individual qualification workflows
 * - `index.ts` — CLI command dispatch
 */
export {
  createReviewedTaskFixturePermissionContract,
  matchesFixturePermissionContract,
  prepareQualificationWorkspace,
  type FixturePermissionContract,
} from "./qualification/fixture-workspace.js";
export {
  classifyBrowserTurnBlocker,
  cleanupQualificationWorkSession,
  isRecoverableQualificationBlockerError,
  runQualifyCancel,
  runQualifyInspect,
  runQualifyResume,
  type ActionableBrowserBlocker,
  type ActionableBrowserBlockerCategory,
} from "./qualification/lifecycle.js";
export {
  importQualificationReceipt,
  listQualificationReceipts,
} from "./qualification/receipt-import.js";
export { runQualifyStatus } from "./qualification/status.js";
export { projectReleaseState, type ReleaseState, type ReleaseStateReport } from "../release-states.js";
export { runQualifyAgentMessage } from "./qualification/workflows/agent-message.js";
export { runQualifyCancellation } from "./qualification/workflows/cancellation.js";
export { runQualifyFederation } from "./qualification/workflows/federation.js";
export { runQualifyHandoff } from "./qualification/workflows/handoff.js";
export { runQualifyHumanControls } from "./qualification/workflows/human-controls.js";
export {
  buildNativeSurfaceSanitizationProbe,
  classifyNativeSurfaceBashApprovalResponse,
  runQualifyNativeSurface,
} from "./qualification/workflows/native-surface.js";
export {
  runQualifyPersistentReviewLoop,
  verifyPersistentReviewLoopCausalChain,
  type PersistentQualificationMode,
  type PersistentReviewLoopCausalChain,
} from "./qualification/workflows/persistent-review.js";
export { runQualifyReviewedTask } from "./qualification/workflows/reviewed-task.js";
export { runQualificationCommand } from "./qualification/index.js";
