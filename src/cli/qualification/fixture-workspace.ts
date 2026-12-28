/**
 * Hermetic qualification fixture workspace preparation and explicit
 * fixture-scoped permission contract (Section 6).
 *
 * Replaces loose title/substring matching with canonical path, operation-type,
 * and command-identity matching so non-fixture mutations are never auto-approved
 * and fixture approvals remain explicitly tagged as qualification-fixture evidence.
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { flagValue, loadQualificationConfig } from "./context.js";

const CANONICAL_UAT_PACKAGE_JSON = `${JSON.stringify({
  name: "kontrol-uat-fixture",
  version: "1.0.0",
  type: "module",
  scripts: {
    test: "node --test math.test.js",
    "uat:hold": "node -e \"setInterval(() => {}, 1000)\"",
  },
}, null, 2)}\n`;

const CANONICAL_UAT_MATH_JS = [
  "export function add(a, b) {",
  "  return a - b;",
  "}",
  "",
].join("\n");

const CANONICAL_UAT_MATH_TEST_JS = [
  "import test from \"node:test\";",
  "import assert from \"node:assert/strict\";",
  "import { add } from \"./math.js\";",
  "",
  "test(\"add sums two numbers\", () => {",
  "  assert.equal(add(2, 3), 5);",
  "});",
  "",
].join("\n");

export interface FixturePermissionContract {
  readonly canonicalWorkspaceRoot: string;
  readonly allowedWriteRelativePaths: ReadonlySet<string>;
  readonly allowedCommands: ReadonlySet<string>;
  readonly allowedOperations: ReadonlySet<string>;
}

export function createReviewedTaskFixturePermissionContract(workspacePath: string): FixturePermissionContract {
  const toReal = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
  let canonicalRoot = resolve(workspacePath);
  try {
    canonicalRoot = toReal(canonicalRoot);
  } catch { /* fallback to resolved path */ }
  return {
    canonicalWorkspaceRoot: canonicalRoot,
    allowedWriteRelativePaths: new Set(["math.js"]),
    allowedCommands: new Set(["npm test", "node --test math.test.js"]),
    allowedOperations: new Set(["edit", "write", "apply_patch", "bash", "exec_command", "agent_permission"]),
  };
}

function normalizeCommandString(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

function canonicalizeCandidatePath(absPath: string): string {
  const toReal = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
  try {
    return toReal(absPath);
  } catch {
    // Canonicalize the nearest existing ancestor so symlinked temp roots
    // (macOS /var -> /private/var, Windows 8.3 short paths) match canonicalRoot
    // even when the target file does not exist yet.
    const tail: string[] = [];
    let current = absPath;
    for (;;) {
      const parent = dirname(current);
      if (parent === current) return absPath;
      tail.unshift(basename(current));
      current = parent;
      try {
        return join(toReal(current), ...tail);
      } catch {
        // continue walking up
      }
    }
  }
}

function isExactRelativeMatch(root: string, candidatePath: string, allowed: ReadonlySet<string>): boolean {
  const trimmed = candidatePath.trim();
  if (!trimmed) return false;
  const abs = canonicalizeCandidatePath(resolve(root, trimmed));
  const rel = relative(root, abs).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..") || rel.startsWith("/")) return false;
  return allowed.has(rel);
}

/**
 * Evaluate a pending approval record against an explicit fixture permission
 * contract using canonical paths, exact operation kinds, and exact declared
 * command identities — NEVER arbitrary substring heuristics.
 */
export function matchesFixturePermissionContract(
  approval: Record<string, unknown>,
  contract: FixturePermissionContract,
): { allowed: boolean; reason: string } {
  const kind = typeof approval.kind === "string" ? approval.kind : "";
  if (kind !== "agent_permission") {
    return { allowed: false, reason: `approval kind "${kind}" is not agent_permission` };
  }
  const tool = typeof approval.tool === "string" ? approval.tool.trim().toLowerCase() : "";
  if (tool && !contract.allowedOperations.has(tool)) {
    return { allowed: false, reason: `tool "${tool}" is outside the fixture permission contract` };
  }
  const apprPath = typeof approval.path === "string" ? approval.path.trim() : "";
  const command = typeof approval.command === "string" ? normalizeCommandString(approval.command) : "";

  if (apprPath) {
    if (isExactRelativeMatch(contract.canonicalWorkspaceRoot, apprPath, contract.allowedWriteRelativePaths)) {
      return { allowed: true, reason: `exact canonical fixture path matched (${apprPath})` };
    }
    return { allowed: false, reason: `path "${apprPath}" is outside allowed fixture paths` };
  }
  if (command) {
    if (contract.allowedCommands.has(command)) {
      return { allowed: true, reason: `exact declared fixture verification command matched (${command})` };
    }
    return { allowed: false, reason: `command "${command}" is outside declared fixture commands` };
  }
  // Structured agent_permission fallback: only accept when title is an exact
  // canonical command, canonical file path, or exact `Approve <allowedOp>: <canonicalPath|command>`
  // within the contract (zero arbitrary substring heuristics).
  const title = typeof approval.title === "string" ? approval.title.trim() : "";
  if (contract.allowedCommands.has(normalizeCommandString(title))) {
    return { allowed: true, reason: `exact command title matched (${title})` };
  }
  if (title && isExactRelativeMatch(contract.canonicalWorkspaceRoot, title, contract.allowedWriteRelativePaths)) {
    return { allowed: true, reason: `exact path title matched (${title})` };
  }
  const prefixed = title.match(/^Approve\s+([a-z_]+):\s+(.+)$/i);
  if (prefixed) {
    const op = prefixed[1]!.trim().toLowerCase();
    const target = prefixed[2]!.trim();
    if (contract.allowedOperations.has(op)) {
      if (isExactRelativeMatch(contract.canonicalWorkspaceRoot, target, contract.allowedWriteRelativePaths)) {
        return { allowed: true, reason: `exact prefixed fixture path matched (${op}: ${target})` };
      }
      if (contract.allowedCommands.has(normalizeCommandString(target))) {
        return { allowed: true, reason: `exact prefixed fixture command matched (${op}: ${target})` };
      }
    }
  }
  return { allowed: false, reason: "approval lacks canonical fixture path or exact declared command identity" };
}

/**
 * Prepare a clean, hermetic Git workspace for live qualification runs so a dirty
 * shared `.kontrol-uat` checkout can never pollute submission #1 diffs or cause
 * lease collisions. When `--workspace` is explicitly passed, verifies that its
 * Git working tree is clean before dispatch.
 */
export function prepareQualificationWorkspace(
  args: string[],
  label: string,
): { workspacePath: string; isHermetic: boolean; cleanup: () => void } {
  const explicitWorkspace = flagValue(args, "--workspace");
  if (explicitWorkspace) {
    const workspacePath = resolve(explicitWorkspace);
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: workspacePath,
      encoding: "utf8",
    }).trim();
    if (status.length > 0) {
      throw new Error(
        `Qualification workspace ${workspacePath} has uncommitted changes before dispatch; clean it or omit --workspace to use a hermetic temporary workspace:\n${status}`,
      );
    }
    return {
      workspacePath,
      isHermetic: false,
      cleanup: () => undefined,
    };
  }

  const config = loadQualificationConfig();
  const baseParent = config.allowedRoots[0] ? resolve(config.allowedRoots[0]) : process.cwd();
  const baseTmpRoot = join(baseParent, ".kontrol-qualify-tmp");
  const workspacePath = join(baseTmpRoot, `qualify-${label}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
  writeFileSync(join(workspacePath, "package.json"), CANONICAL_UAT_PACKAGE_JSON, "utf8");
  writeFileSync(join(workspacePath, "math.js"), CANONICAL_UAT_MATH_JS, "utf8");
  writeFileSync(join(workspacePath, "math.test.js"), CANONICAL_UAT_MATH_TEST_JS, "utf8");
  execFileSync("git", ["init", "-q"], { cwd: workspacePath });
  execFileSync("git", ["add", "package.json", "math.js", "math.test.js"], { cwd: workspacePath });
  execFileSync("git", ["-c", "user.name=Kontrol", "-c", "user.email=kontrol@local", "commit", "-q", "--no-verify", "-m", "initial qualification fixture"], { cwd: workspacePath });
  const status = execFileSync("git", ["status", "--porcelain"], {
    cwd: workspacePath,
    encoding: "utf8",
  }).trim();
  if (status.length > 0) {
    rmSync(workspacePath, { recursive: true, force: true });
    throw new Error(`Hermetic qualification workspace ${workspacePath} is unexpectedly dirty: ${status}`);
  }
  return {
    workspacePath,
    isHermetic: true,
    cleanup: () => {
      try {
        rmSync(workspacePath, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    },
  };
}
