/** Inspection evidence is a successful observation, not merely a changed-file list. */
export const AUDIT_INSPECTION_TOOLS = Object.freeze([
  "read",
  "grep",
  "glob",
  "ls",
  "kontrol-read",
  "kontrol-grep",
  "kontrol-glob",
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
  options?: { verifiedSourceRef?: string },
): string[] {
  const tools = new Set<string>(AUDIT_INSPECTION_TOOLS);
  const verifiedSourceRef = options?.verifiedSourceRef;
  return events.flatMap((event) => {
    if (!tools.has(event.tool) || event.success !== true) return [];
    if (verifiedSourceRef) {
      const observedRef = extractObservationSourceRevision(event);
      // Exclude observations explicitly recorded against a different source revision.
      if (observedRef && observedRef !== verifiedSourceRef) return [];
    }
    if (event.path) return [event.path];
    try {
      const parsed = event.inputJson ? JSON.parse(event.inputJson) as { path?: unknown } : undefined;
      return typeof parsed?.path === "string" && parsed.path ? [parsed.path] : [];
    } catch { return []; }
  });
}
