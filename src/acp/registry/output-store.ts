/**
 * Bounded ACP final-result serialization, UTF-8 byte-range tracking,
 * and report delivery state helpers.
 */
import { createHash } from "node:crypto";
import type { ReportDeliveryState } from "./types.js";

export const FINAL_RESULT_MAX_BYTES = 2 * 1024 * 1024;

export function truncateUtf8Tail(value: string, maxBytes = FINAL_RESULT_MAX_BYTES): string {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.byteLength <= maxBytes) return value;
  let start = Math.max(0, encoded.byteLength - maxBytes);
  while (start < encoded.byteLength && (encoded[start]! & 0xc0) === 0x80) start += 1;
  return encoded.subarray(start).toString("utf8");
}

function acpOutputText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .flatMap((message) => {
      if (!message || typeof message !== "object") return [];
      const parts = (message as { parts?: unknown }).parts;
      if (!Array.isArray(parts)) return [];
      return parts.flatMap((part) => {
        if (!part || typeof part !== "object") return [];
        const content = (part as { content?: unknown }).content;
        return typeof content === "string" ? [content] : [];
      });
    })
    .join("\n");
}

function withFinalOutput(
  source: Record<string, unknown>,
  outputText: string,
  meta?: { truncated: boolean; originalBytes: number; originalSha256: string },
): Record<string, unknown> {
  return {
    ...source,
    output: [{
      role: "agent",
      parts: [{ content_type: "text/plain", content: outputText }],
    }],
    ...(meta ? { kontrolOutputMeta: meta } : {}),
  };
}

function serializedUtf8(
  source: Record<string, unknown>,
  outputText: string,
  meta?: { truncated: boolean; originalBytes: number; originalSha256: string },
): string {
  return JSON.stringify(withFinalOutput(source, outputText, meta));
}

function fitSerializedOutput(source: Record<string, unknown>, outputText: string): string {
  const full = serializedUtf8(source, outputText);
  if (Buffer.byteLength(full, "utf8") <= FINAL_RESULT_MAX_BYTES) return full;

  const originalBytes = Buffer.byteLength(outputText, "utf8");
  const originalSha256 = createHash("sha256").update(outputText, "utf8").digest("hex");
  const meta = { truncated: true, originalBytes, originalSha256 };

  let low = 0;
  let high = originalBytes;
  let best = serializedUtf8(source, "", meta);
  while (low <= high) {
    const candidateBytes = Math.floor((low + high) / 2);
    const candidate = serializedUtf8(source, truncateUtf8Tail(outputText, candidateBytes), meta);
    if (Buffer.byteLength(candidate, "utf8") <= FINAL_RESULT_MAX_BYTES) {
      best = candidate;
      low = candidateBytes + 1;
    } else {
      high = candidateBytes - 1;
    }
  }
  return best;
}

export function serializeFinalAcpResult(result: unknown, finalOutput?: string): string {
  const source = result && typeof result === "object" && !Array.isArray(result)
    ? { ...(result as Record<string, unknown>) }
    : {};
  const outputText = finalOutput ?? acpOutputText(source.output);
  const encoded = fitSerializedOutput(source, outputText);
  if (Buffer.byteLength(encoded, "utf8") <= FINAL_RESULT_MAX_BYTES) return encoded;

  const compact: Record<string, unknown> = {};
  for (const key of ["run_id", "remote_run_id", "status", "accepted", "mode", "error"]) {
    const value = source[key];
    if (typeof value === "string") compact[key] = truncateUtf8Tail(value, 4_096);
    else if (typeof value === "boolean" || typeof value === "number" || value === null) compact[key] = value;
  }
  const compactEncoded = fitSerializedOutput(compact, outputText);
  if (Buffer.byteLength(compactEncoded, "utf8") <= FINAL_RESULT_MAX_BYTES) return compactEncoded;
  const originalBytes = Buffer.byteLength(outputText, "utf8");
  const originalSha256 = createHash("sha256").update(outputText, "utf8").digest("hex");
  return serializedUtf8({}, "", { truncated: true, originalBytes, originalSha256 });
}

export interface FinalAcpOutputInfo {
  text: string;
  totalBytes: number;
  contentSha256: string;
  storageTruncated: boolean;
  originalBytes?: number;
  originalSha256?: string;
}

export function extractFinalAcpOutputInfo(outputJson: string | undefined, fallbackPreview?: string): FinalAcpOutputInfo {
  let text = fallbackPreview ?? "";
  let storageTruncated = false;
  let originalBytes: number | undefined;
  let originalSha256: string | undefined;

  if (outputJson) {
    try {
      const parsed = JSON.parse(outputJson) as {
        output?: unknown;
        kontrolOutputMeta?: { truncated?: unknown; originalBytes?: unknown; originalSha256?: unknown };
      };
      const extracted = acpOutputText(parsed.output);
      if (extracted || fallbackPreview === undefined) text = extracted;
      if (parsed.kontrolOutputMeta && typeof parsed.kontrolOutputMeta === "object") {
        storageTruncated = parsed.kontrolOutputMeta.truncated === true;
        if (typeof parsed.kontrolOutputMeta.originalBytes === "number") {
          originalBytes = parsed.kontrolOutputMeta.originalBytes;
        }
        if (typeof parsed.kontrolOutputMeta.originalSha256 === "string") {
          originalSha256 = parsed.kontrolOutputMeta.originalSha256;
        }
      }
    } catch {
      // Fallback to preview if stored JSON is malformed.
    }
  }

  const totalBytes = Buffer.byteLength(text, "utf8");
  const contentSha256 = createHash("sha256").update(text, "utf8").digest("hex");
  return {
    text,
    totalBytes,
    contentSha256,
    storageTruncated,
    ...(originalBytes !== undefined ? { originalBytes } : {}),
    ...(originalSha256 !== undefined ? { originalSha256 } : {}),
  };
}

export type ByteRange = [number, number];

export function parseByteRanges(raw?: string | null): ByteRange[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const valid: ByteRange[] = [];
    for (const item of parsed) {
      if (Array.isArray(item) && item.length === 2 && Number.isFinite(item[0]) && Number.isFinite(item[1])) {
        const start = Math.max(0, Math.floor(Number(item[0])));
        const end = Math.max(start, Math.floor(Number(item[1])));
        if (end > start) valid.push([start, end]);
      }
    }
    return mergeByteRanges(valid);
  } catch {
    return [];
  }
}

export function mergeByteRanges(existing: ByteRange[], start?: number, end?: number): ByteRange[] {
  const all = [...existing];
  if (start !== undefined && end !== undefined && end > start) {
    all.push([Math.max(0, Math.floor(start)), Math.max(0, Math.floor(end))]);
  }
  if (all.length === 0) return [];
  all.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: ByteRange[] = [[all[0]![0], all[0]![1]]];
  for (let i = 1; i < all.length; i++) {
    const [s, e] = all[i]!;
    const last = merged[merged.length - 1]!;
    if (s <= last[1]) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

export function totalCoveredBytes(ranges: ByteRange[]): number {
  return ranges.reduce((sum, [s, e]) => sum + Math.max(0, e - s), 0);
}

export function coversFullByteRange(ranges: ByteRange[], totalBytes: number): boolean {
  if (totalBytes === 0) return true;
  return ranges.length === 1 && ranges[0]![0] === 0 && ranges[0]![1] >= totalBytes;
}

export function initialReportDeliveryFields(
  outputJson: string,
  outputPreview: string,
): { reportDeliveryState: ReportDeliveryState; reportDeliveredBytes: number; reportDeliveredRangesJson: string } {
  const info = extractFinalAcpOutputInfo(outputJson, outputPreview);
  if (info.storageTruncated) {
    return { reportDeliveryState: "storage_truncated", reportDeliveredBytes: 0, reportDeliveredRangesJson: "[]" };
  }
  const previewBytes = Buffer.byteLength(outputPreview, "utf8");
  return previewBytes < info.totalBytes
    ? { reportDeliveryState: "execution_completed", reportDeliveredBytes: 0, reportDeliveredRangesJson: "[]" }
    : {
        reportDeliveryState: "report_delivered",
        reportDeliveredBytes: info.totalBytes,
        reportDeliveredRangesJson: JSON.stringify(info.totalBytes > 0 ? [[0, info.totalBytes]] : []),
      };
}

export function sliceUtf8Page(
  text: string,
  offset: number,
  limit: number,
): { text: string; effectiveOffset: number; totalBytes: number; returnedBytes: number; nextOffset?: number; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  const totalBytes = buf.byteLength;
  let start = Math.max(0, Math.min(offset, totalBytes));
  while (start > 0 && start < totalBytes && (buf[start]! & 0xc0) === 0x80) start += 1;

  const boundedLimit = Math.max(1, limit);
  let end = Math.min(totalBytes, start + boundedLimit);
  if (end < totalBytes) {
    while (end > start && (buf[end]! & 0xc0) === 0x80) end -= 1;
    if (end === start) {
      end = Math.min(totalBytes, start + 1);
      while (end < totalBytes && (buf[end]! & 0xc0) === 0x80) end += 1;
    }
  }

  const pageText = buf.subarray(start, end).toString("utf8");
  const returnedBytes = end - start;
  const hasMore = end < totalBytes;
  return {
    text: pageText,
    effectiveOffset: start,
    totalBytes,
    returnedBytes,
    ...(hasMore ? { nextOffset: end } : {}),
    truncated: hasMore,
  };
}
