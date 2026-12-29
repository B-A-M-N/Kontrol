import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

/**
 * Resolve a safe, shell-free npm invocation across Linux, macOS, and Windows.
 *
 * Prefers `process.execPath` + a validated absolute `npm_execpath` so child
 * processes never depend on Windows `.cmd` shim resolution or `shell: true`.
 * For standalone Windows runs without `npm_execpath`, probes the sibling npm
 * CLI shipped alongside `process.execPath` before failing closed.
 */
export function resolveNpmCommand(
  args,
  {
    env = process.env,
    platform = process.platform,
    node = process.execPath,
  } = {},
) {
  if (!Array.isArray(args)) {
    throw new TypeError("resolveNpmCommand args must be an array");
  }
  const npmCli = env?.npm_execpath;
  if (npmCli !== undefined && npmCli !== "") {
    if (typeof npmCli !== "string" || !isAbsolute(npmCli) || !existsSync(npmCli)) {
      throw new Error(`npm_execpath must reference an existing absolute path (got ${JSON.stringify(npmCli)})`);
    }
    return {
      command: node,
      args: [npmCli, ...args],
      source: "npm_execpath",
    };
  }

  if (platform === "win32") {
    const siblingNpmCli = join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(siblingNpmCli)) {
      return {
        command: node,
        args: [siblingNpmCli, ...args],
        source: "node_sibling_npm_cli",
      };
    }
    throw new Error(
      "Windows packaging requires invocation through npm (npm_execpath) or an explicitly installed npm CLI next to Node",
    );
  }

  return {
    command: "npm",
    args: [...args],
    source: "path_npm",
  };
}
