/**
 * Built-in `kontrol-*` local tool execution used by the ACP server.
 */
import {
  editFileTool,
  findFilesTool,
  grepFilesTool,
  listDirectoryTool,
  readFileTool,
  runShellTool,
  writeFileTool,
} from "../../pi-tools.js";

function tryParseJson(text: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export async function executeKontrolTool(
  agentName: string,
  input: string,
  cwd: string,
  root: string,
): Promise<string> {
  const parsed = tryParseJson(input);
  if (!parsed) return input;

  switch (agentName) {
    case "kontrol-read": {
      const result = await readFileTool(
        { path: String(parsed.path ?? "."), offset: 1, limit: 500 },
        { cwd, root },
      );
      return result.content.map((c) => ("text" in c ? c.text : "")).join("");
    }
    case "kontrol-write": {
      const result = await writeFileTool(
        { path: String(parsed.path), content: String(parsed.content ?? "") },
        { cwd, root },
      );
      return result.content.map((c) => ("text" in c ? c.text : "")).join("");
    }
    case "kontrol-edit": {
      const result = await editFileTool(
        { path: String(parsed.path), edits: (parsed.edits ?? []) as { oldText: string; newText: string }[] },
        { cwd, root },
      );
      const text = result.content.map((c) => ("text" in c ? c.text : "")).join("");
      const details = result.details as { additions?: number; removals?: number } | undefined;
      return `${text}${details ? ` (+${details.additions ?? 0} -${details.removals ?? 0})` : ""}`;
    }
    case "kontrol-grep": {
      const result = await grepFilesTool(
        { pattern: String(parsed.pattern), path: typeof parsed.path === "string" ? parsed.path : undefined },
        { cwd, root },
      );
      return result.content.map((c) => ("text" in c ? c.text : "")).join("");
    }
    case "kontrol-glob": {
      const result = await findFilesTool(
        { pattern: String(parsed.pattern), path: typeof parsed.path === "string" ? parsed.path : undefined },
        { cwd, root },
      );
      return result.content.map((c) => ("text" in c ? c.text : "")).join("");
    }
    case "kontrol-ls": {
      const result = await listDirectoryTool(
        { path: typeof parsed.path === "string" ? parsed.path : "." },
        { cwd, root },
      );
      return result.content.map((c) => ("text" in c ? c.text : "")).join("");
    }
    case "kontrol-shell": {
      const result = await runShellTool(
        { command: String(parsed.command ?? input), timeout: Number(parsed.timeout ?? 30) },
        { cwd, root: cwd },
      );
      return result.content.map((c) => ("text" in c ? c.text : "")).join("");
    }
    default:
      throw new Error(`Unknown Kontrol agent: ${agentName}`);
  }
}
