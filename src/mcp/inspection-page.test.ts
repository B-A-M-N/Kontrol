import assert from "node:assert/strict";
import { test } from "node:test";

import { pageInspectionText } from "./inspection-page.js";

test("line and byte limits round-trip the exact text, including blank lines and CRLF", () => {
  const text = "one\r\n\r\ntwo\n😀three\nlast";
  let actual = "", offset = 1, column = 0, total = 0;
  for (let i = 0; i < 20; i++) {
    const page = pageInspectionText(text, offset, column, 2, 8);
    assert.ok(Buffer.byteLength(page.text) <= 8);
    actual += page.text;
    total += page.returnedLines;
    if (page.nextOffset === undefined) break;
    const next = page.nextColumn ?? 0;
    assert.ok(page.nextOffset > offset || (page.nextOffset === offset && next > column));
    offset = page.nextOffset; column = next;
  }
  assert.equal(actual, text);
  assert.equal(total, 5);
});

test("long UTF-8 lines resume without skipping bytes or splitting surrogate pairs", () => {
  const a = pageInspectionText("😀😀\n\n", 1, 0, 1, 5);
  assert.deepEqual(a, { text: "😀", offset: 1, returnedLines: 0, truncated: true, nextOffset: 1, nextColumn: 2 });
  const b = pageInspectionText("😀😀\n\n", a.nextOffset!, a.nextColumn!, 1, 5);
  assert.equal(b.text, "😀\n"); assert.equal(b.nextOffset, 2); assert.equal(b.nextColumn, undefined);
  const c = pageInspectionText("😀😀\n\n", 2, 0, 1, 5);
  assert.equal(c.text, "\n"); assert.equal(c.returnedLines, 1); assert.equal(c.truncated, false);
  assert.throws(() => pageInspectionText("😀", 1, 1, 1, 5), /Invalid read column/);
});

test("empty, EOF and marker-looking source text are not synthetic continuation notices", () => {
  assert.deepEqual(pageInspectionText("", 1, 0, 600, 36_000), { text: "", offset: 1, returnedLines: 0, truncated: false });
  assert.equal(pageInspectionText("line\n", 2, 0, 600, 36_000).nextOffset, undefined);
  const text = "\n\n[Showing lines 1-2 of 3]";
  assert.equal(pageInspectionText(text, 1, 0, 600, 36_000).text, text);
});
