#!/usr/bin/env node
/**
 * Self-contained runner for `npm run test:review-loop-integration`.
 *
 * Materializes a fresh single-file Workspace App bundle into a temporary
 * directory (without mutating `dist/`), exports `KONTROL_WORKSPACE_APP_HTML_PATH`,
 * runs `src/review-browser-handoff-integration.test.ts`, and cleans up the
 * temporary directory on exit.
 */
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { testHarnessEnvironment } from "./lib/tool-environment.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

function main() {
  const existingPath = process.env.KONTROL_WORKSPACE_APP_HTML_PATH?.trim();
  let tempRoot;
  let htmlPath = existingPath;

  try {
    if (!htmlPath) {
      tempRoot = mkdtempSync(join(tmpdir(), "kontrol-review-loop-ui-"));
      const viteBin = join(repoRoot, "node_modules", ".bin", "vite");
      const build = spawnSync(viteBin, ["build"], {
        cwd: repoRoot,
        env: testHarnessEnvironment(process.env, { overrides: { KONTROL_BUILD_OUTPUT_DIR: tempRoot } }),
        stdio: "inherit",
      });
      if (build.status !== 0) {
        process.exit(build.status ?? 1);
      }
      htmlPath = join(tempRoot, "ui", "workspace-app.html");
      if (!existsSync(htmlPath)) {
        console.error(`ERROR: expected built Workspace App at ${htmlPath}`);
        process.exit(1);
      }
    }

    const testRun = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/review-browser-handoff-integration.test.ts"],
      {
        cwd: repoRoot,
        env: testHarnessEnvironment(process.env, { overrides: { KONTROL_WORKSPACE_APP_HTML_PATH: htmlPath } }),
        stdio: "inherit",
      },
    );
    process.exitCode = testRun.status ?? 1;
  } finally {
    if (tempRoot) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

main();
