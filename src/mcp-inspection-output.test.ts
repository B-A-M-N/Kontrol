import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "./config.js";
import { createMcpServer } from "./mcp/workspace-server.js";
import { boundInspectionContent, contentText, MAX_INSPECTION_RESULT_BYTES, textBlock } from "./mcp/tool-result.js";
import { processToolResponse } from "./mcp/process-tool-response.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { WorkspaceRegistry } from "./workspaces.js";

const hugeText = "😀important-row\n".repeat(20_000);
const bounded = boundInspectionContent([textBlock(hugeText)], { offset: 10 });
assert.equal(bounded.truncated, true);
assert.ok(bounded.bytes <= MAX_INSPECTION_RESULT_BYTES, "inspection text stays within the byte budget");
assert.ok(contentText(bounded.content).includes("Continue with offset="), "byte truncation gives a continuation instruction");

const originalOutput = "x".repeat(100_000);
const result = processToolResponse("bash", "workspace-wire-test", {
  sessionId: "process-wire-test",
  command: "printf output",
  output: originalOutput,
  outputTruncated: false,
  running: false,
  exitCode: 0,
  wallTimeMs: 1,
  outputCursor: originalOutput.length,
  oldestAvailableCursor: 0,
  startedAtEpochMs: 1,
}, {});
assert.equal("payload" in result._meta.card, false, "ordinary result cards do not duplicate content into _meta");
assert.equal(contentText(result.content), result.structuredContent.result, "plain MCP and structured result content remain equivalent");
const wireBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
const amplification = wireBytes / Buffer.byteLength(originalOutput, "utf8");
assert.ok(amplification <= 2.2, `a large tool result stays below the 2.2x wire amplification budget (observed ${amplification.toFixed(2)}x)`);

// 4.12 End-to-end MCP pagination reconstruction regression:
// Covers source bytes, advisory instructions, host byte cap, returned metadata,
// CRLF, blank lines, emoji, oversized single line with nextColumn, and exact
// zero-gap/zero-duplicate page joining over real MCP tool calls.
const root = await mkdtemp(join(tmpdir(), "kontrol-mcp-pagination-e2e-"));
const configDir = mkdtempSync(join(tmpdir(), "kontrol-mcp-pagination-cfg-"));
try {
  await mkdir(join(root, "pkg"), { recursive: true });
  await mkdir(join(root, "huge-advisory"), { recursive: true });
  await writeFile(join(root, "pkg", "AGENTS.md"), `# Package rules\n${"Follow strict pagination.\n".repeat(60)}`);
  await writeFile(join(root, "huge-advisory", "AGENTS.md"), `# Huge rules\n${"Oversized advisory line.\n".repeat(500)}`);

  // Build a >50 KB multi-line file (500+ lines) plus CRLF, blank lines, emoji,
  // and an oversized >40 KB single line so both offset and column cursors run.
  const lines: string[] = [];
  for (let i = 1; i <= 500; i++) {
    if (i === 5) {
      lines.push("");
    } else if (i === 10) {
      lines.push(`line-0010-crlf-🚀-payload-${"A".repeat(80)}\r`);
    } else if (i === 250) {
      lines.push(`oversized-${"😀".repeat(10_500)}-tail`);
    } else {
      lines.push(`line-${String(i).padStart(4, "0")}-${"x".repeat(90)}`);
    }
  }
  const sourceText = `${lines.join("\n")}\n`;
  const sourceSha = createHash("sha256").update(Buffer.from(sourceText, "utf8")).digest("hex");
  await writeFile(join(root, "pkg", "sample.txt"), sourceText, "utf8");
  await writeFile(join(root, "huge-advisory", "short.txt"), "alpha\nbeta\ngamma\n", "utf8");

  const config = loadConfig({
    KONTROL_CONFIG_DIR: configDir,
    KONTROL_ALLOWED_ROOTS: root,
    KONTROL_WORKTREE_ROOT: join(root, ".kontrol", "worktrees"),
    KONTROL_AGENT_DIR: join(root, ".pi", "agent"),
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_ACP_ENABLED: "false",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_LOG_REQUESTS: "0",
    KONTROL_TOOL_MODE: "full",
    PORT: "1",
  });
  const workspaces = new WorkspaceRegistry(config);
  const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(root, ".snapshots") });
  const processSessions = new ProcessSessionManager({ childEnvironmentAllowlist: [] });
  const server = createMcpServer(
    config,
    workspaces,
    checkpoints,
    processSessions,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { mcpSessionId: "pagination-e2e", conversationId: "pagination-e2e" },
  );
  const client = new Client({ name: "pagination-e2e-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const opened = await client.callTool({ name: "open_workspace", arguments: { path: root, mode: "checkout" } });
    const workspaceId = (opened.structuredContent as { workspaceId: string }).workspaceId;

    let offset = 1;
    let column: number | undefined;
    let pages = 0;
    const reconstructed: string[] = [];
    let sawNextColumn = false;

    while (true) {
      pages++;
      assert.ok(pages <= 30, "pagination must converge without looping");
      const res = await client.callTool({
        name: "read",
        arguments: {
          workspaceId,
          path: "pkg/sample.txt",
          offset,
          ...(column !== undefined ? { column } : {}),
        },
      });
      assert.notEqual(res.isError, true, `page ${pages} must succeed`);
      const sc = res.structuredContent as {
        contentSha256: string;
        offset: number;
        returnedLines: number;
        truncated: boolean;
        nextOffset?: number;
        nextColumn?: number;
        bytes: number;
      };
      assert.equal(sc.contentSha256, sourceSha, "every page binds to the complete source SHA-256");
      assert.ok(sc.bytes <= MAX_INSPECTION_RESULT_BYTES, `page ${pages} stays within host byte cap`);

      const blocks = (res.content as Array<{ type: string; text?: string }>)
        .filter((b): b is { type: "text"; text: string } => b.type === "text");
      if (pages === 1) {
        assert.ok(blocks.length >= 2, "page 1 carries advisory instructions separately from source content");
        assert.match(blocks[0]!.text, /Package rules/, "advisory block is delivered on page 1");
        assert.doesNotMatch(blocks[blocks.length - 1]!.text, /Kontrol capped this inspection/, "host cap must not silently clip paginated source");
      } else {
        assert.equal(blocks.length, 1, `page ${pages} does not re-emit acknowledged advisory instructions`);
      }

      const sourceBlock = blocks[blocks.length - 1]!.text;
      reconstructed.push(sourceBlock);

      if (!sc.truncated) {
        assert.equal(sc.nextOffset, undefined);
        assert.equal(sc.nextColumn, undefined);
        break;
      }
      assert.ok(typeof sc.nextOffset === "number", `truncated page ${pages} must provide nextOffset`);
      // Progress guarantee: cursor must strictly advance on every page.
      const advanced = sc.nextOffset! > offset || (sc.nextOffset === offset && (sc.nextColumn ?? 0) > (column ?? 0));
      assert.equal(advanced, true, `zero-progress cursor on page ${pages}`);
      if (sc.nextColumn !== undefined) sawNextColumn = true;
      offset = sc.nextOffset!;
      column = sc.nextColumn;
    }

    assert.ok(pages >= 3, `expected multi-page read across 500+ lines and oversized line, got ${pages}`);
    assert.equal(sawNextColumn, true, "oversized single line must exercise nextColumn continuation");
    assert.equal(reconstructed.join(""), sourceText, "joined pages must reproduce original source with zero gaps and zero duplicates");

    // Oversized advisory instructions (>8 KB) must emit budget notice instead of
    // overflowing source content or acknowledging unread instructions.
    const hugeAdvRes = await client.callTool({
      name: "read",
      arguments: { workspaceId, path: "huge-advisory/short.txt" },
    });
    const hugeBlocks = (hugeAdvRes.content as Array<{ type: string; text?: string }>)
      .filter((b): b is { type: "text"; text: string } => b.type === "text");
    assert.match(hugeBlocks[0]!.text, /advisory budget/i);
    assert.equal(hugeBlocks[hugeBlocks.length - 1]!.text, "alpha\nbeta\ngamma\n");
    assert.equal((hugeAdvRes.structuredContent as { returnedLines: number }).returnedLines, 3);
  } finally {
    await client.close();
    await server.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
  await rm(configDir, { recursive: true, force: true });
}

console.log("mcp-inspection-output.test.ts: bounded output, wire amplification, and end-to-end MCP pagination assertions passed");
