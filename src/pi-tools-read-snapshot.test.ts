import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSnapshotTool } from "./pi-tools.js";

const root = await mkdtemp(join(tmpdir(), "kontrol-read-snapshot-"));
try {
  const path = join(root, "report.txt");
  const original = Buffer.from("first\nsecond\nthird\n", "utf8");
  await writeFile(path, original);

  const response = await readFileSnapshotTool({ path, offset: 2, limit: 1 }, { cwd: root, root });
  assert.equal(response.isError, undefined);
  assert.equal(response.contentSha256, createHash("sha256").update(original).digest("hex"));
  assert.match(response.content.map((part) => part.type === "text" ? part.text : "").join("\n"), /second/);

  // Replacing the path after read completion cannot change the version paired
  // with the already-rendered bytes.
  await writeFile(path, "replacement\n");
  assert.notEqual(await readFile(path), original);
  assert.equal(response.contentSha256, createHash("sha256").update(original).digest("hex"));
  const longLine = "😀".repeat(10_000) + "TOKEN_FOR_TEST";
  const longSnapshot = Buffer.from(longLine + "\nlast\n");
  await writeFile(path, longSnapshot);
  const project = (text: string) => text.replace("TOKEN_FOR_TEST", "[redacted]");
  const first = await readFileSnapshotTool({ path }, { cwd: root, root }, project);
  assert.equal(first.sourceRange?.nextOffset, 1);
  assert.equal(first.sourceRange?.nextColumn, 18_000);
  assert.equal(first.sourceRange?.returnedLines, 0);
  const second = await readFileSnapshotTool(
    { path, offset: first.sourceRange!.nextOffset, column: first.sourceRange!.nextColumn },
    { cwd: root, root }, project,
  );
  assert.equal(second.sourceRange?.truncated, false);
  assert.equal(second.contentSha256, first.contentSha256);
  const rendered = [...first.content, ...second.content]
    .map((part) => part.type === "text" ? part.text : "").join("");
  assert.equal(rendered, project(longSnapshot.toString("utf8")));
  console.log("pi-tools-read-snapshot.test.ts: all assertions passed");
} finally {
  await rm(root, { recursive: true, force: true });
}
