import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveNpmCommand } from "./npm-command.mjs";
import { removeTempDirectory } from "./temp-cleanup.mjs";

const tmp = mkdtempSync(join(tmpdir(), "kontrol-npm-cmd-"));
try {
  // 1. Valid absolute npm_execpath (including spaces in path).
  const spacedDir = join(tmp, "Program Files", "nodejs", "npm");
  mkdirSync(spacedDir, { recursive: true });
  const fakeNpmCli = join(spacedDir, "npm-cli.js");
  writeFileSync(fakeNpmCli, "// stub\n");

  const resolved = resolveNpmCommand(["run", "build"], {
    env: { npm_execpath: fakeNpmCli },
    platform: "win32",
    node: "/fake/node",
  });
  assert.equal(resolved.command, "/fake/node");
  assert.deepEqual(resolved.args, [fakeNpmCli, "run", "build"]);
  assert.equal(resolved.source, "npm_execpath");

  // 2. Rejects relative or nonexistent npm_execpath.
  assert.throws(
    () => resolveNpmCommand(["pack"], { env: { npm_execpath: "relative/npm-cli.js" }, platform: "linux" }),
    /npm_execpath must reference an existing absolute path/,
  );
  assert.throws(
    () => resolveNpmCommand(["pack"], { env: { npm_execpath: join(tmp, "does-not-exist.js") }, platform: "win32" }),
    /npm_execpath must reference an existing absolute path/,
  );

  // 3. Standalone Windows discovery next to node executable.
  const fakeNodeDir = join(tmp, "node with spaces");
  const siblingNpmCli = join(fakeNodeDir, "node_modules", "npm", "bin", "npm-cli.js");
  mkdirSync(join(fakeNodeDir, "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(siblingNpmCli, "// sibling stub\n");
  const winSibling = resolveNpmCommand(["install"], {
    env: {},
    platform: "win32",
    node: join(fakeNodeDir, "node.exe"),
  });
  assert.equal(winSibling.command, join(fakeNodeDir, "node.exe"));
  assert.deepEqual(winSibling.args, [siblingNpmCli, "install"]);
  assert.equal(winSibling.source, "node_sibling_npm_cli");

  // 4. Windows without npm_execpath and without sibling npm CLI fails closed.
  assert.throws(
    () => resolveNpmCommand(["install"], { env: {}, platform: "win32", node: join(tmp, "isolated", "node.exe") }),
    /Windows packaging requires invocation through npm/,
  );

  // 5. POSIX without npm_execpath falls back to PATH npm.
  const posixFallback = resolveNpmCommand(["pack"], { env: {}, platform: "linux" });
  assert.equal(posixFallback.command, "npm");
  assert.deepEqual(posixFallback.args, ["pack"]);
  assert.equal(posixFallback.source, "path_npm");

  console.log("npm-command.test.mjs: all assertions passed");
} finally {
  removeTempDirectory(tmp, { label: "npm-command-test", tolerateWindowsTransient: true });
}
