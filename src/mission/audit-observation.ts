/** Inspection evidence is a successful observation, not merely a changed-file list. */
export function auditInspectionPaths(events: ReadonlyArray<{ tool: string; path?: string; inputJson?: string; success?: boolean }>): string[] {
  const tools = new Set(["read", "grep", "glob", "ls", "kontrol-read", "kontrol-grep", "kontrol-glob", "git_show", "git_diff"]);
  return events.flatMap((event) => {
    if (!tools.has(event.tool) || event.success !== true) return [];
    if (event.path) return [event.path];
    try {
      const parsed = event.inputJson ? JSON.parse(event.inputJson) as { path?: unknown } : undefined;
      return typeof parsed?.path === "string" && parsed.path ? [parsed.path] : [];
    } catch { return []; }
  });
}
