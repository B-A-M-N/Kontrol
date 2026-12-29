/** Line-oriented pagination over the same decoded snapshot on every page. */
export function pageInspectionText(
  text: string,
  offset: number,
  column: number,
  limit: number,
  maxBytes: number,
) {
  const lines = text.split("\n");
  const trailingNewline = text.endsWith("\n");
  if (text === "" || trailingNewline) lines.pop();
  let row = offset - 1;
  let cursor = column;
  let returnedLines = 0;
  let bytes = 0;
  const chunks: string[] = [];
  if (cursor && (row >= lines.length || cursor > lines[row]!.length ||
      (cursor < lines[row]!.length && /[\uDC00-\uDFFF]/.test(lines[row]![cursor]!)))) {
    throw new RangeError("Invalid read column for this file snapshot.");
  }
  while (row < lines.length && returnedLines < limit) {
    const line = lines[row]!;
    const remaining = line.slice(cursor) + (row + 1 < lines.length || trailingNewline ? "\n" : "");
    const size = Buffer.byteLength(remaining);
    if (bytes + size <= maxBytes) {
      chunks.push(remaining);
      bytes += size;
      returnedLines++;
      row++;
      cursor = 0;
      continue;
    }
    if (chunks.length) break;
    // An oversized line advances within the same line, at a Unicode boundary.
    for (const point of remaining) {
      const pointBytes = Buffer.byteLength(point);
      if (bytes + pointBytes > maxBytes) break;
      chunks.push(point);
      bytes += pointBytes;
      cursor += point.length;
    }
    break;
  }
  const truncated = row < lines.length;
  return {
    text: chunks.join(""),
    offset,
    returnedLines,
    truncated,
    ...(truncated ? { nextOffset: row + 1, ...(cursor ? { nextColumn: cursor } : {}) } : {}),
  };
}
