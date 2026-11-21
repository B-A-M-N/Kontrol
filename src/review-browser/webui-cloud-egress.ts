/**
 * Tool-level cloud egress guard for WebUI automation (thin adapter over the
 * single projection boundary in webui-cloud-projection.ts).
 *
 * Applies ONLY when `connectionContext?.webuiAutomation === true`; local owner
 * and worker inspection are never restricted.
 */
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import type { ServerConfig } from "../config.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import { isPathInsideRoot } from "../roots.js";
import {
  isCloudProtectedPath,
  projectDiffForCloud,
  projectGitStatusForCloud,
  redactCloudText,
  unquoteGitPath,
} from "./webui-cloud-projection.js";

export function isWebUiSensitiveRelativeOrBasePath(pathLike: string, extraProtectedPaths?: readonly string[]): boolean {
  return isCloudProtectedPath(pathLike, extraProtectedPaths);
}

export function webUiSensitivePathDenied(
  connectionContext: ConnectionContext | undefined,
  config: ServerConfig,
  absolutePath: string | undefined,
): { content: Array<{ type: "text"; text: string }>; isError: true } | undefined {
  if (!connectionContext?.webuiAutomation || !absolutePath) return undefined;
  const resolved = resolve(absolutePath);
  const deny = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const });
  if (isCloudProtectedPath(resolved, config.webuiExtraProtectedPaths)) {
    // Never echo the protected file name back to the cloud model.
    return deny("Forbidden (cloud egress guard): automated WebUI inspection cannot read protected credential/secret paths.");
  }
  if (isPathInsideRoot(resolved, config.stateDir)) {
    return deny("Forbidden (cloud egress guard): automated WebUI inspection cannot access Kontrol state directory.");
  }
  if (isPathInsideRoot(resolved, resolve(homedir(), ".kontrol"))) {
    return deny("Forbidden (cloud egress guard): automated WebUI inspection cannot access ~/.kontrol credential state.");
  }
  void basename;
  return undefined;
}

/** Structurally omit protected-file hunks (quoted/C-escaped headers included). */
export function sanitizeWebUiGitDiffOutput(
  connectionContext: ConnectionContext | undefined,
  rawOutput: string,
  extraProtectedPaths?: readonly string[],
): string {
  if (!connectionContext?.webuiAutomation) return rawOutput;
  return projectDiffForCloud(rawOutput, extraProtectedPaths).patch;
}

export function sanitizeWebUiTextOutput(
  connectionContext: ConnectionContext | undefined,
  rawOutput: string,
  options?: { filterSensitivePathLines?: boolean; gitStatus?: boolean; extraProtectedPaths?: readonly string[] },
): string {
  if (!connectionContext?.webuiAutomation) return rawOutput;
  if (options?.gitStatus) return projectGitStatusForCloud(rawOutput, options?.extraProtectedPaths).text;
  let text = rawOutput;
  if (options?.filterSensitivePathLines) {
    text = text
      .split("\n")
      .filter((line) => {
        const trimmed = line.trim();
        if (!trimmed) return true;
        const colonIdx = trimmed.indexOf(":");
        const candidate = unquoteGitPath(colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed.replace(/\/$/, ""));
        return !isCloudProtectedPath(candidate, options?.extraProtectedPaths);
      })
      .join("\n");
  }
  return redactCloudText(text);
}
