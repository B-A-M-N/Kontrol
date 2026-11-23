/**
 * Conversation-scoped review handoff tools.
 *
 * Decomposed into bounded sub-modules under `src/bridge/handoff-tools/`;
 * this module remains the stable public barrel for existing callers.
 */
export { registerHandoffTools } from "./handoff-tools/index.js";
