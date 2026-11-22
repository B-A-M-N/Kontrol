/**
 * Versioned WebUI Project context policy, managed instruction block merger,
 * and local-project incarnation fingerprint (P0 / P1).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const WEBUI_PROJECT_CONTEXT_POLICY_VERSION = 1;

export function webuiProjectFingerprint(provider: string, projectKey: string): string {
  return createHash("sha256").update(`webui-project-v1:${provider}:${projectKey}`).digest("hex");
}

/**
 * Resolves the Git common directory for a checkout or managed worktree.
 * Supports both `.git/` directories and `.git` pointer files (`gitdir: ...`)
 * with nested `commondir` files so worktrees fingerprint the actual common repo.
 */
export function resolveGitCommonDir(canonicalRoot: string): string | undefined {
  const gitPath = join(canonicalRoot, ".git");
  if (!existsSync(gitPath)) return undefined;
  try {
    const gitStat = statSync(gitPath);
    let gitDir = gitPath;
    if (gitStat.isFile()) {
      const content = readFileSync(gitPath, "utf8");
      const match = content.match(/^\s*gitdir:\s*(.+?)\s*$/m);
      if (!match?.[1]) return gitPath;
      gitDir = resolve(canonicalRoot, match[1]);
    }
    const commonDirFile = join(gitDir, "commondir");
    if (existsSync(commonDirFile)) {
      const raw = readFileSync(commonDirFile, "utf8").trim();
      if (raw) {
        return resolve(gitDir, raw);
      }
    }
    return gitDir;
  } catch {
    return gitPath;
  }
}

/**
 * Computes a local-only filesystem incarnation fingerprint for a workspace
 * project root and its resolved Git common directory when present so deleting
 * and recreating an unrelated repository at the same pathname never silently
 * reuses an old WebUI Project binding. Never sent raw to ChatGPT.
 */
export function computeLocalProjectIncarnation(canonicalRoot: string): string {
  const parts: string[] = [];
  try {
    const rootStat = statSync(canonicalRoot);
    parts.push(`root:${rootStat.dev}:${rootStat.ino}`);
  } catch {
    parts.push("root:missing");
  }
  const commonDir = resolveGitCommonDir(canonicalRoot);
  if (commonDir) {
    try {
      const commonStat = statSync(commonDir);
      parts.push(`gitcommon:${commonStat.dev}:${commonStat.ino}`);
    } catch {
      parts.push("gitcommon:unreadable");
    }
  }
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

/** Safe human-readable project display name without exposing absolute paths. */
export function safeProjectDisplayName(canonicalRoot: string, projectId: string): string {
  const base = basename(canonicalRoot).replace(/[^a-zA-Z0-9._ -]/g, "").trim() || "Project";
  const shortId = projectId.replace(/^(?:project_|wproj_)/, "").slice(0, 8) || projectId.slice(0, 8);
  return `${base} · ${shortId}`;
}

export function renderManagedProjectContextText(input: {
  bindingId: string;
  safeDisplayName: string;
  workspaceProjectId: string;
}): {
  version: number;
  block: string;
  sha256: string;
} {
  const body = [
    `KONTROL WEBUI PROJECT CONTEXT v${WEBUI_PROJECT_CONTEXT_POLICY_VERSION}`,
    "",
    `This WebUI Project represents local Kontrol project: ${input.safeDisplayName} (${input.workspaceProjectId}).`,
    "",
    "AUTHORITATIVE STATE",
    "The authoritative source state is the local workspace exposed through Kontrol tools.",
    "Prior chats inside this Project, project files, project memory, commit-message claims, and remembered code are ADVISORY CONTEXT ONLY and never proof of current repository state or workflow authority.",
    "",
    "PROJECT CONTEXT BOUNDARY",
    "Project-only memory limits chat memory to this Project, but chats inside this Project may still reference prior conversations in this Project.",
    "Always verify current state using exact delivery-scoped Kontrol tools for the current deliveryId, workspaceSessionId, workSessionId, submissionId, and snapshot.",
    "",
    "CONVERSATION POLICY & AUTHORITY",
    "Kontrol declares the conversation policy on each delivery (isolated_review, persistent_project_thread, or pinned_conversation).",
    "For a persistent work-session thread, earlier messages in this exact reviewThreadId may be used as conversational context and refinement history.",
    "They never override the current delivery's workSessionId, submissionId, reviewEpoch, snapshot identity, worker identity, required actions, or Kontrol workflow state.",
    "Other Project chats remain advisory context only.",
    "",
    "WORKFLOW AUTHORITY",
    "Kontrol owns workflow state, verification, findings, submissions, corrections, handoffs, approvals, and completion.",
    "Use the exact Kontrol settlement tools associated with the current deliveryId. A prose response never completes a workflow action.",
  ].join("\n");

  const block = [
    `<KONTROL_MANAGED_CONTEXT v=${WEBUI_PROJECT_CONTEXT_POLICY_VERSION} binding=${input.bindingId}>`,
    body,
    "</KONTROL_MANAGED_CONTEXT>",
  ].join("\n");

  const sha256 = createHash("sha256").update(block, "utf8").digest("hex");
  return { version: WEBUI_PROJECT_CONTEXT_POLICY_VERSION, block, sha256 };
}

export type MergeManagedContextResult =
  | { ok: true; instructions: string; action: "appended" | "replaced" }
  | { ok: false; code: "project_context_ambiguous"; message: string };

/**
 * Merges Kontrol's delimited managed block into existing user-owned Project
 * instructions without deleting or modifying any text outside the delimiters.
 * Fails closed with `project_context_ambiguous` if multiple or malformed blocks exist.
 */
export function mergeManagedProjectContext(
  existingInstructions: string,
  managedBlock: string,
): MergeManagedContextResult {
  const openMatches = [...existingInstructions.matchAll(/<KONTROL_MANAGED_CONTEXT\b[^>]*>/g)];
  const closeMatches = [...existingInstructions.matchAll(/<\/KONTROL_MANAGED_CONTEXT>/g)];

  if (openMatches.length === 0 && closeMatches.length === 0) {
    const trimmed = existingInstructions.trimEnd();
    const merged = trimmed ? `${trimmed}\n\n${managedBlock}` : managedBlock;
    return { ok: true, instructions: merged, action: "appended" };
  }

  if (openMatches.length !== 1 || closeMatches.length !== 1) {
    return {
      ok: false,
      code: "project_context_ambiguous",
      message: `Found ${openMatches.length} opening and ${closeMatches.length} closing KONTROL_MANAGED_CONTEXT tags; refusing to overwrite ambiguous project instructions.`,
    };
  }

  const startIdx = openMatches[0].index!;
  const endIdx = closeMatches[0].index! + closeMatches[0][0].length;
  if (endIdx <= startIdx) {
    return {
      ok: false,
      code: "project_context_ambiguous",
      message: "Malformed KONTROL_MANAGED_CONTEXT block order; refusing to overwrite project instructions.",
    };
  }

  const before = existingInstructions.slice(0, startIdx);
  const after = existingInstructions.slice(endIdx);
  return { ok: true, instructions: `${before}${managedBlock}${after}`, action: "replaced" };
}

/** Extracts the exact managed block substring when present and unambiguous. */
export function extractManagedProjectContextBlock(instructions: string): {
  found: boolean;
  ambiguous: boolean;
  block?: string;
  sha256?: string;
} {
  const openMatches = [...instructions.matchAll(/<KONTROL_MANAGED_CONTEXT\b[^>]*>/g)];
  const closeMatches = [...instructions.matchAll(/<\/KONTROL_MANAGED_CONTEXT>/g)];
  if (openMatches.length === 0 && closeMatches.length === 0) {
    return { found: false, ambiguous: false };
  }
  if (openMatches.length !== 1 || closeMatches.length !== 1) {
    return { found: false, ambiguous: true };
  }
  const startIdx = openMatches[0].index!;
  const endIdx = closeMatches[0].index! + closeMatches[0][0].length;
  if (endIdx <= startIdx) {
    return { found: false, ambiguous: true };
  }
  const block = instructions.slice(startIdx, endIdx);
  return {
    found: true,
    ambiguous: false,
    block,
    sha256: createHash("sha256").update(block, "utf8").digest("hex"),
  };
}
