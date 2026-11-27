/**
 * P0.6: one sanitizer for every durable/observable tool telemetry surface —
 * console logging, work-session tool-event persistence, the durable event
 * log, diagnostic previews, and ACP output summaries.
 *
 * Shell telemetry additionally stores a hash + bounded redacted preview
 * instead of raw command text: a command like `env`, `cat ~/.aws/credentials`,
 * or `echo "$SOME_SECRET"` must not leave credentials in SQLite or event
 * history forever. This compounds the P0.1 environment isolation — even if a
 * secret reaches a shell command string, it must not persist.
 */

const DEFAULT_PREVIEW_LENGTH = 160;

import { createHash } from "node:crypto";

/** Keys whose values must never be persisted, regardless of value shape. */
const SENSITIVE_KEY_PATTERN =
  /(?:^|[_\-.])(?:token|secret|password|credential|private[_\-.]?key|api[_\-.]?key|authorization|cookie|session)(?:$|[_\-.])|(^|[_\-.])(kontrol|acp|oauth|reviewer|tunnel)(?:$|[_\-.])/i;

/** Value patterns redacted even without a sensitive key (Bearer headers, etc). */
const VALUE_PATTERNS: Array<{ pattern: RegExp; replacement: string; cls: string }> = [
  { pattern: /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, replacement: "Bearer [REDACTED]", cls: "bearer_token" },
  { pattern: /Basic\s+[A-Za-z0-9+/=]+/gi, replacement: "Basic [REDACTED]", cls: "basic_auth" },
  { pattern: /(?:authorization|cookie|set-cookie)\s*:\s*\S+/gi, replacement: "[REDACTED]", cls: "http_header" },
  // AWS access key IDs (20-char alphanumeric, well-known prefix)
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED AWS KEY]", cls: "aws_key" },
  // Google / Firebase API keys
  { pattern: /\bAIza[0-9A-Za-z\-_]{35}\b/g, replacement: "[REDACTED GCP KEY]", cls: "gcp_api_key" },
  // Slack tokens
  { pattern: /\bxox[baprs]-[0-9a-zA-Z\-]{10,}\b/g, replacement: "[REDACTED SLACK TOKEN]", cls: "slack_token" },
  // Hugging Face tokens
  { pattern: /\bhf_[a-zA-Z0-9]{34,}\b/g, replacement: "[REDACTED HF TOKEN]", cls: "huggingface_token" },
];

const REDACTED = "[REDACTED]";

/** Keys of env-like records whose entire presence is reportable but not their value. */
export function isSensitiveKeyName(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

/** Redact occurrences of exact configured secret values. */
export function redactExactSecrets(text: string, secrets: Iterable<string>): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length >= 8 && result.includes(secret)) {
      result = result.split(secret).join(REDACTED);
    }
  }
  return result;
}

/** Deep-redact a JSON-able value before it is stringified for persistence. */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = isSensitiveKeyName(key) ? REDACTED : redactValue(entry);
    }
    return result;
  }
  return value;
}

export function redactString(text: string): string {
  let result = text;
  for (const { pattern, replacement } of VALUE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  // key=value / key: value forms where the key looks sensitive
  // Use a non-identifier lookbehind so long unbroken identifier runs cannot cause O(N^2) backtracking.
  result = result.replace(
    /(?<![A-Za-z0-9_\-])([A-Za-z0-9_\-]*(?:token|secret|password|credential|private[_\-]?key|api[_\-]?key)[a-z0-9_\-]*)\s*[=:]\s*("[^"]*"|'[^']*'|[^\s&"'`]+)/gi,
    (_match, key: string) => `${key}=${REDACTED}`,
  );
  // Control-plane namespaces never belong in telemetry values.
  result = result.replace(
    /\b(KONTROL_[A-Z0-9_]*|ACP_[A-Z0-9_]*|OAUTH_[A-Z0-9_]*)\s*[=:]\s*("[^"]*"|'[^']*'|[^\s&"'`]+)/g,
    (_match, key: string) => `${key}=${REDACTED}`,
  );
  // Credentials commonly appear as command-line arguments or bare provider
  // tokens, including inside heredocs and multiline shell snippets.
  result = result.replace(/(--?(?:api[-_]?key|access[-_]?token|token|secret|password|authorization)\s+)("[^"]*"|'[^']*'|[^\s&"'`]+)/gi, (_match, prefix: string) => `${prefix}${REDACTED}`);
  result = result.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, REDACTED);
  return result;
}

export interface RedactionMeta {
  /** Number of patterns that matched and caused substitutions. */
  redactionCount: number;
  /** Distinct pattern classes that fired. */
  redactionClasses: string[];
}

/** Like redactString but also returns metadata on what was redacted. */
export function redactStringWithMeta(text: string): { text: string } & RedactionMeta {
  let result = text;
  let redactionCount = 0;
  const redactionClassSet = new Set<string>();

  for (const { pattern, replacement, cls } of VALUE_PATTERNS) {
    const replaced = result.replace(pattern, replacement);
    if (replaced !== result) {
      redactionCount += 1;
      redactionClassSet.add(cls);
      result = replaced;
    }
  }

  // key=value forms (non-identifier lookbehind prevents O(N^2) backtracking on long lines)
  const after1 = result.replace(
    /(?<![A-Za-z0-9_\-])([A-Za-z0-9_\-]*(?:token|secret|password|credential|private[_\-]?key|api[_\-]?key)[a-z0-9_\-]*)\s*[=:]\s*("[^"]*"|'[^']*'|[^\s&"'`]+)/gi,
    (_match, key: string) => `${key}=${REDACTED}`,
  );
  if (after1 !== result) { redactionCount += 1; redactionClassSet.add("key_value"); result = after1; }

  // Control-plane namespaces
  const after2 = result.replace(
    /\b(KONTROL_[A-Z0-9_]*|ACP_[A-Z0-9_]*|OAUTH_[A-Z0-9_]*)\s*[=:]\s*("[^"]*"|'[^']*'|[^\s&"'`]+)/g,
    (_match, key: string) => `${key}=${REDACTED}`,
  );
  if (after2 !== result) { redactionCount += 1; redactionClassSet.add("control_plane_env"); result = after2; }

  // CLI arg credentials
  const after3 = result.replace(/(--?(?:api[-_]?key|access[-_]?token|token|secret|password|authorization)\s+)("[^"]*"|'[^']*'|[^\s&"'`]+)/gi, (_match, prefix: string) => `${prefix}${REDACTED}`);
  if (after3 !== result) { redactionCount += 1; redactionClassSet.add("cli_arg"); result = after3; }

  // Well-known provider tokens
  const after4 = result.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, REDACTED);
  if (after4 !== result) { redactionCount += 1; redactionClassSet.add("provider_token"); result = after4; }

  return { text: result, redactionCount, redactionClasses: [...redactionClassSet] };
}

/** Redact, then bound to a preview length. */
export function redactedPreview(text: string, maxLength: number = DEFAULT_PREVIEW_LENGTH): string {
  const redacted = redactString(text);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength - 3)}...` : redacted;
}

/**
 * P0.6 storage model for shell telemetry: identity, shape, and outcome —
 * never the raw command string. `commandHash` (SHA-256) keeps correlation
 * and dedup possible without keeping the text.
 */
export interface ShellTelemetryRecord {
  commandHash: string;
  commandPreview: string;
  commandLength: number;
}

export async function shellTelemetry(
  command: string,
  previewLength: number = DEFAULT_PREVIEW_LENGTH,
): Promise<ShellTelemetryRecord> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(command));
  return {
    commandHash: [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
    commandPreview: redactedPreview(command, previewLength),
    commandLength: command.length,
  };
}

/** Synchronous variant for hot paths that cannot await (hash via one-shot). */
export function shellTelemetrySync(command: string, previewLength: number = DEFAULT_PREVIEW_LENGTH): ShellTelemetryRecord {
  return {
    commandHash: createHash("sha256").update(command).digest("hex"),
    commandPreview: redactedPreview(command, previewLength),
    commandLength: command.length,
  };
}
