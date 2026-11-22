/**
 * Dedicated terminal-control sanitizer for the Native TUI Surface Protocol.
 *
 * Modeled on upstream `acp-native-surface/src/acp_surface/presentation.py`
 * (`safe_text` / `_sanitize_value`): strips 7-bit and 8-bit CSI, OSC,
 * DCS/SOS/PM/APC, single-char ESC, C0 control characters (preserving `\t`
 * and `\n`), DEL, and 8-bit C1 control characters before untrusted model or
 * tool output reaches any terminal renderer.
 *
 * Valid ASCII/UTF-8 text and valid base64 payloads pass through unchanged.
 */

// 7-bit and 8-bit CSI, OSC (BEL/ST/C1-ST/unterminated), DCS/SOS/PM/APC, and 2-byte ESC
const TERMINAL_ESC_RE = new RegExp(
  [
    String.raw`(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]`,
    String.raw`(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)`,
    String.raw`(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c|$)`,
    String.raw`\x1b[@-_]`,
  ].join("|"),
  "g",
);

// C0 controls (except \t=0x09 and \n=0x0a), DEL (0x7f), and 8-bit C1 controls (0x80-0x9f)
const TERMINAL_CTRL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

const MAX_SANITIZE_DEPTH = 32;

/**
 * Strip terminal escape sequences and unsafe control bytes from a string.
 */
export function sanitizeSurfaceText(value: unknown): string {
  const raw = typeof value === "string" ? value : String(value ?? "");
  return raw.replace(TERMINAL_ESC_RE, "").replace(TERMINAL_CTRL_RE, "");
}

/**
 * Recursively sanitize all display-bound string keys and values inside an
 * arbitrary JSON-compatible value before emitting a `NativeSurfaceAction`.
 */
export function sanitizeSurfaceValue<T>(value: T, depth = 0): T {
  if (depth > MAX_SANITIZE_DEPTH) {
    return "[max-depth-truncated]" as unknown as T;
  }
  if (typeof value === "string") {
    return sanitizeSurfaceText(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSurfaceValue(item, depth + 1)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[sanitizeSurfaceText(k)] = sanitizeSurfaceValue(v, depth + 1);
    }
    return out as T;
  }
  return value;
}
