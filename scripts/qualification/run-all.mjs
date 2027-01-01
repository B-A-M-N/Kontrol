#!/usr/bin/env node
/**
 * Shared orchestrator for `npm run qualify:candidate -- --candidate <dir> [--expected-build-id <id>]`.
 * Propagates all CLI arguments to every compiled-candidate qualification runner
 * instead of losing them across an `&&` shell chain.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const forwardedArgs = process.argv.slice(2);

const runners = [
  "admission-authority.mjs",
  "multiprocess-barriers.mjs",
  "staging-http-browser.mjs",
  "e2e-workflow.mjs",
];

for (const runner of runners) {
  const scriptPath = join(here, runner);
  const res = spawnSync(process.execPath, [scriptPath, ...forwardedArgs], {
    stdio: "inherit",
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}
