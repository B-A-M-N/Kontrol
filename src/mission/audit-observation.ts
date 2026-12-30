/** Inspection evidence is a successful observation, not merely a changed-file list. */
export const AUDIT_INSPECTION_TOOLS = Object.freeze([
  "read",
  "grep",
  "glob",
  "ls",
  "kontrol-read",
  "kontrol-grep",
  "kontrol-glob",
  "kontrol-ls",
  "git_status",
  "git_log",
  "git_show",
  "git_diff",
] as const);

export function extractObservationSourceRevision(event: {
  sourceRevision?: string;
  inputJson?: string;
}): string | undefined {
  if (typeof event.sourceRevision === "string" && event.sourceRevision.trim()) {
    return event.sourceRevision.trim();
  }
  if (!event.inputJson) return undefined;
  try {
    const parsed = JSON.parse(event.inputJson) as { _kontrolSource?: { ref?: unknown } };
    return typeof parsed?._kontrolSource?.ref === "string" && parsed._kontrolSource.ref.trim()
      ? parsed._kontrolSource.ref.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export function auditInspectionPaths(
  events: ReadonlyArray<{ tool: string; path?: string; inputJson?: string; success?: boolean; sourceRevision?: string }>,
  options?: { verifiedSourceRef?: string; requireSourceRevision?: boolean },
): string[] {
  const tools = new Set<string>(AUDIT_INSPECTION_TOOLS);
  const verifiedSourceRef = options?.verifiedSourceRef;
  const requireSourceRevision = options?.requireSourceRevision ?? Boolean(verifiedSourceRef);
  return events.flatMap((event) => {
    if (!tools.has(event.tool) || event.success !== true) return [];
    if (verifiedSourceRef) {
      const observedRef = extractObservationSourceRevision(event);
      // Fail closed when a verified source revision is active: exclude both
      // observations stamped with a different revision and unstamped events.
      if (observedRef ? observedRef !== verifiedSourceRef : requireSourceRevision) return [];
    }
    if (event.path) return [event.path];
    try {
      const parsed = event.inputJson ? JSON.parse(event.inputJson) as { path?: unknown } : undefined;
      return typeof parsed?.path === "string" && parsed.path ? [parsed.path] : [];
    } catch { return []; }
  });
}

/**
 * Shared path-matching predicate used by both audit-completeness and
 * audit-report validation so directory normalization (`src/auth` vs `src/auth/`)
 * can never drift between coverage evaluation and finding validation.
 */
export function matchesObservedEvidencePath(ref: string, baseTarget: string, token: string): boolean {
  if (!token) return false;
  const normalized = token.replace(/:\d+(?:-\d+)?$/, "").replace(/^\.\//, "").trim();
  if (token === ref || normalized === baseTarget) return true;
  const baseDir = baseTarget.replace(/\/+$/, "");
  const normDir = normalized.replace(/\/+$/, "");
  if (baseDir && baseDir === normDir) return true;
  return baseTarget.endsWith("/") && normalized.startsWith(baseTarget);
}

const BARE_INSPECTION_TOOL_NAMES = new Set<string>(AUDIT_INSPECTION_TOOLS);

/**
 * Validates a path-based evidence reference against successful observed
 * inspection paths. Allows root-level filenames (e.g. `README.md`,
 * `package.json`) when backed by an exact successful file observation, while
 * still rejecting bare tool names (e.g. `"read"`, `"grep"`).
 */
export function isObservedPathEvidenceRef(ref: string, observedInspectionPaths: readonly string[]): boolean {
  const baseTarget = ref.replace(/:\d+(?:-\d+)?$/, "").replace(/^\.\//, "").trim();
  if (!baseTarget) return false;
  if (!baseTarget.includes("/")) {
    if (BARE_INSPECTION_TOOL_NAMES.has(baseTarget)) return false;
    return observedInspectionPaths.some((token) => {
      const normalized = token.replace(/:\d+(?:-\d+)?$/, "").replace(/^\.\//, "").trim();
      return normalized === baseTarget;
    });
  }
  return observedInspectionPaths.some((token) => matchesObservedEvidencePath(ref, baseTarget, token));
}
