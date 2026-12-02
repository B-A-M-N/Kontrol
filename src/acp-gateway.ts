/**
 * Thin backward-compatible facade for Kontrol's ACP gateway.
 *
 * Implementation lives in cohesive modules under `src/acp/gateway/`:
 * - `endpoint-policy.ts` — loopback credential policy, timeouts, error certainty
 * - `peer-client.ts` — HTTP peer dispatch, receipt correlation, idempotency lookup
 * - `discovery.ts` — health probing & healthy dispatchable agent selection
 * - `cancellation.ts` — remote run cancellation & gateway config types
 * - `dispatch.ts` — full-lifecycle `callRemoteAgent`
 * - `tool-execution.ts` — built-in `kontrol-*` local tool execution
 */
export {
  cancelRemoteRun,
  cancelRemoteRunById,
  type AcceptedDispatchIdentity,
  type AgentCallResult,
  type AgentCancelResult,
  type GatewayConfig,
} from "./acp/gateway/cancellation.js";
export {
  probeAgent,
  selectHealthyAgent,
  type AgentProbeResult,
  type HealthyAgentSelection,
} from "./acp/gateway/discovery.js";
export { callRemoteAgent } from "./acp/gateway/dispatch.js";
export {
  AcpDispatchError,
  authHeadersForAgent,
  DEFAULT_ACP_TIMEOUT_FALLBACK_MS,
  getAcpTimeout,
  isLoopbackAgentUrl,
  setDefaultAcpTimeout,
} from "./acp/gateway/endpoint-policy.js";
export {
  dispatchToPeer,
  lookupPeerDispatch,
  type PeerDispatchLookupResult,
  type PeerDispatchResult,
  type ReadOnlyExecutionReceipt,
} from "./acp/gateway/peer-client.js";
export { executeKontrolTool } from "./acp/gateway/tool-execution.js";
