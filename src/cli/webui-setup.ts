/**
 * Thin backward-compatible facade for `kontrol webui ...` commands.
 *
 * Implementation lives in cohesive modules under `src/cli/webui/`:
 * - `setup.ts` — staged setup, enable, tunnel runner, shared helpers
 * - `status.ts` — live WebUI readiness & qualification status
 * - `qualify.ts` — durable resumable WebUI protocol qualification (K-003)
 * - `catalog-check.ts` — connector catalog compatibility check
 * - `index.ts` — CLI command dispatch
 */
export { runWebUiCatalogCheck } from "./webui/catalog-check.js";
export { runWebUiCommand } from "./webui/index.js";
export { runWebUiQualify } from "./webui/qualify.js";
export {
  buildWebUiTunnelChildEnv,
  runWebUiEnable,
  runWebUiSetup,
  runWebUiTunnelRunner,
  type WebUiSetupResult,
} from "./webui/setup.js";
export { runWebUiStatus } from "./webui/status.js";
