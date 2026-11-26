/**
 * Thin backward-compatible facade for Kontrol's durable dispatch service.
 *
 * Implementation lives in cohesive modules under `src/bridge/dispatch/`:
 * - `intent.ts` — CanonicalDispatchIntentV2 fingerprinting & dispatch types
 * - `session-admission.ts` — reservation adoption, session creation/reuse, route attachment
 * - `execution.ts` — peer selection, checkout lease, replay check, ACP execution, rollback
 * - `review-route-planner.ts` / `review-route-attacher.ts` / `review-route-activator.ts`
 */
export { dispatchToRegisteredAgent } from "./dispatch/execution.js";
export {
  canonicalIntentFingerprint,
  type CanonicalDispatchIntentV2,
  type DurableDispatchInput,
  type DurableDispatchResult,
} from "./dispatch/intent.js";
