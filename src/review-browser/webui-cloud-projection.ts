/**
 * Single cloud projection boundary for WebUI automation (P0 #1, #13).
 *
 * Everything that becomes model-visible to the cloud WebUI reviewer flows through
 * this module:
 *   - structural omission of protected files from patches / file lists / status
 *   - recursive textual redaction of everything that remains (PEM blocks included
 *     as defense in depth, never as the primary file boundary)
 *   - an explicit completeness signal (`inspectionComplete=false` +
 *     `inspectionLimitations=["protected_paths_omitted"]`) so automated approval
 *     can be refused when protected content was withheld.
 *
 * The original submission `diffSha256` stays the immutable submission identity;
 * `cloudProjectionSha256` separately identifies what the cloud model could see.
 */
import { createHash } from "node:crypto";
import { redactString, redactStringWithMeta } from "../redaction.js";

/* ------------------------------------------------------------------ */
/* Canonical protected-path classifier                                 */
/* ------------------------------------------------------------------ */

const TEMPLATE_ENV = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);

const PROTECTED_BASENAMES: RegExp[] = [
  /^\.env(\..+)?$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\..*)?$/i,
  /\.(pem|key|p12|pfx|p8|jks|keystore|kdbx|gpg|asc)$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^\.pgpass$/i,
  /^\.htpasswd$/i,
  /^\.git-credentials$/i,
  /^kubeconfig(\..*)?$/i,
  /^application_default_credentials\.json$/i,
  /^credentials(\.[a-z]+)?$/i,
  /^auth\.json$/i,
  /^secrets?(\.[a-z]+)?$/i,
  /\.tfstate(\.backup)?$/i,
  /\.tfvars$/i,
  /^service[-_]?account.*\.json$/i,
];

const PROTECTED_DIR_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".kontrol", ".kube", ".azure", ".terraform.d"]);
const PROTECTED_PATH_PREFIXES: RegExp[] = [
  /(^|\/)\.docker\/config\.json$/i,
  /(^|\/)\.git\/config$/i,
  /(^|\/)\.config\/gcloud(\/|$)/i,
  /(^|\/)\.config\/gh(\/|$)/i,
  /(^|\/)\.config\/glab-cli(\/|$)/i,
];

function compileExtraPatterns(extraProtectedPaths?: readonly string[]): RegExp[] {
  if (!extraProtectedPaths || extraProtectedPaths.length === 0) return [];
  return extraProtectedPaths.map((s) => s.trim()).filter(Boolean).map((glob) => {
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
    return new RegExp(`(^|/)${escaped}$`, "i");
  });
}

/**
 * True when the repository-relative (or absolute) path must never reach the cloud.
 *
 * Precedence (strictly enforced so nested templates inside secret dirs cannot bypass):
 *   1. Normalize path
 *   2. Explicit operator extra protected patterns
 *   3. Protected directory/prefix rules (.ssh, .gnupg, .aws, .kontrol, .kube, .azure,
 *      .config/gcloud, .config/gh, .config/glab-cli, .terraform.d, .git/config, .docker/config.json)
 *   4. Template env exemption (.env.example, .env.sample, .env.template, .env.dist)
 *      ONLY if no stronger protection above matched
 *   5. Credential filenames/extensions and .env* files
 */
export function isCloudProtectedPath(pathLike: string, extraProtectedPaths?: readonly string[]): boolean {
  const normalized = pathLike.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (!normalized) return false;
  if (compileExtraPatterns(extraProtectedPaths).some((rx) => rx.test(normalized))) return true;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((seg) => PROTECTED_DIR_SEGMENTS.has(seg.toLowerCase()))) return true;
  if (PROTECTED_PATH_PREFIXES.some((rx) => rx.test(normalized))) return true;
  const base = segments[segments.length - 1] ?? "";
  if (TEMPLATE_ENV.has(base.toLowerCase())) return false;
  if (PROTECTED_BASENAMES.some((rx) => rx.test(base))) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* Textual redaction (defense in depth)                                */
/* ------------------------------------------------------------------ */

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE|ENCRYPTED)[A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/g;

export function redactCloudText(text: string): string {
  return redactString(text.replace(PEM_BLOCK, "[REDACTED PEM BLOCK]"));
}

export interface CloudRedactionMeta {
  redactionCount: number;
  redactionClasses: string[];
}

/** Like redactCloudText but also returns redaction metadata. */
export function redactCloudTextWithMeta(text: string): { text: string } & CloudRedactionMeta {
  const pemStripped = text.replace(PEM_BLOCK, "[REDACTED PEM BLOCK]");
  const pemRedacted = pemStripped !== text;
  const { text: result, redactionCount: baseCount, redactionClasses: baseClasses } = redactStringWithMeta(pemStripped);
  const redactionCount = baseCount + (pemRedacted ? 1 : 0);
  const redactionClasses = pemRedacted ? [...new Set(["pem_block", ...baseClasses])] : baseClasses;
  return { text: result, redactionCount, redactionClasses };
}

/** Recursively redact every string inside a JSON-like value. */
export function sanitizeCloudReviewPayload<T>(value: T): T {
  if (typeof value === "string") return redactCloudText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeCloudReviewPayload(item)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizeCloudReviewPayload(item);
    }
    return out as T;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Git path parsing (C-quoted aware)                                   */
/* ------------------------------------------------------------------ */

/** Decode a Git C-quoted path ("a/b\tc\303\251") or return the token unchanged. */
export function unquoteGitPath(token: string): string {
  const trimmed = token.trim();
  if (!(trimmed.length >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\""))) return trimmed;
  const body = trimmed.slice(1, -1);
  const bytes: number[] = [];
  const push = (s: string) => { for (const b of Buffer.from(s, "utf8")) bytes.push(b); };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch !== "\\") { push(ch); continue; }
    const next = body[i + 1];
    if (next === undefined) { push("\\"); break; }
    if (/[0-7]/.test(next)) {
      const oct = body.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)![0];
      bytes.push(parseInt(oct, 8) & 0xff);
      i += oct.length;
      continue;
    }
    i += 1;
    const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\u0007", b: "\b", f: "\f", v: "\v", "\\": "\\", "\"": "\"" };
    push(map[next] ?? next);
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripPrefix(path: string): string {
  return path.replace(/^[ab]\//, "");
}

/** Extract every path a `diff --git` header can refer to; undefined when unparsable. */
export function parseDiffGitHeaderPaths(header: string): string[] | undefined {
  const rest = header.replace(/^diff --git /, "");
  const tokens: string[] = [];
  let i = 0;
  while (i < rest.length) {
    if (rest[i] === " ") { i += 1; continue; }
    if (rest[i] === "\"") {
      let j = i + 1;
      while (j < rest.length && !(rest[j] === "\"" && rest[j - 1] !== "\\")) j += 1;
      if (j >= rest.length) return undefined;
      tokens.push(rest.slice(i, j + 1));
      i = j + 1;
    } else {
      // Unquoted: if exactly two unquoted tokens are expected, handle spaces in names
      // by symmetric split (a/P b/P).
      break;
    }
  }
  if (tokens.length === 2) return tokens.map((t) => stripPrefix(unquoteGitPath(t)));
  if (tokens.length === 0) {
    const symmetric = (rest.length - 5) / 2;
    if (Number.isInteger(symmetric) && symmetric > 0) {
      const p = rest.slice(2, 2 + symmetric);
      if (rest === `a/${p} b/${p}`) return [p];
    }
    const m = rest.match(/^a\/(.+) b\/(.+)$/);
    if (m) return [m[1]!, m[2]!];
    return undefined;
  }
  if (tokens.length === 1) {
    // mixed quoted/unquoted: conservatively treat remaining text as another path
    const remainder = rest.slice(rest.indexOf(tokens[0]!) + tokens[0]!.length).trim();
    const out = [stripPrefix(unquoteGitPath(tokens[0]!))];
    if (remainder) out.push(stripPrefix(unquoteGitPath(remainder)));
    return out;
  }
  return undefined;
}

/** Split a unified diff into per-file blocks (each starting at `diff --git`). */
export function splitUnifiedDiff(diff: string): Array<{ header: string; text: string; paths: string[] | undefined }> {
  const lines = diff.split("\n");
  const blocks: Array<{ header: string; lines: string[] }> = [];
  let current: { header: string; lines: string[] } | undefined;
  const preamble: string[] = [];
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      current = { header: line, lines: [line] };
      blocks.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  const result: Array<{ header: string; text: string; paths: string[] | undefined }> = [];
  if (preamble.join("").trim()) result.push({ header: "", text: preamble.join("\n"), paths: [] });
  for (const block of blocks) {
    const paths = parseDiffGitHeaderPaths(block.header);
    const all = paths ? [...paths] : undefined;
    if (all) {
      for (const line of block.lines) {
        const m = line.match(/^(?:rename|copy) (?:from|to) (.+)$/) ?? line.match(/^(?:---|\+\+\+) (.+)$/);
        if (m && m[1] !== "/dev/null") all.push(stripPrefix(unquoteGitPath(m[1]!)));
      }
    }
    result.push({ header: block.header, text: block.lines.join("\n"), paths: all });
  }
  return result;
}

export interface DiffProjection {
  patch: string;
  omittedProtectedCount: number;
  /** Number of textual redaction substitutions applied within the kept diff content. */
  redactionCount: number;
}

/** Drop protected-file blocks from a unified diff; unparsable headers fail closed. */
export function projectDiffForCloud(diff: string, extraProtectedPaths?: readonly string[]): DiffProjection {
  const kept: string[] = [];
  let omitted = 0;
  for (const block of splitUnifiedDiff(diff)) {
    if (block.header === "") { kept.push(block.text); continue; }
    if (!block.paths || block.paths.some((p) => isCloudProtectedPath(p, extraProtectedPaths))) {
      omitted += 1;
      continue;
    }
    kept.push(block.text);
  }
  const { text: patch, redactionCount } = redactCloudTextWithMeta(kept.join("\n"));
  const patchWithNote = omitted > 0 ? `${patch}${patch.endsWith("\n") || patch === "" ? "" : "\n"}[${omitted} protected file change(s) omitted by Kontrol cloud projection]\n` : patch;
  return { patch: patchWithNote, omittedProtectedCount: omitted, redactionCount };
}

/** Format-aware `git status --short/--porcelain` filtering (two-column + rename/copy). */
export function projectGitStatusForCloud(output: string, extraProtectedPaths?: readonly string[]): { text: string; omittedProtectedCount: number } {
  let omitted = 0;
  const kept: string[] = [];
  for (const line of output.split("\n")) {
    // Always keep blank lines (trailing newline artifacts).
    if (line === "") { kept.push(line); continue; }
    // Branch header lines from `git status --short -b` start with `## `.
    if (line.startsWith("## ")) { kept.push(line); continue; }
    const m = line.match(/^([ MADRCTU?!]{2}) (.+)$/);
    if (!m) {
      // Unrecognized non-empty line: skip it rather than passing it through
      // — unknown format could carry path information we cannot classify.
      continue;
    }
    const body = m[2]!;
    const arrow = body.indexOf(" -> ");
    const candidates = arrow >= 0 ? [body.slice(0, arrow), body.slice(arrow + 4)] : [body];
    if (candidates.some((c) => isCloudProtectedPath(unquoteGitPath(c), extraProtectedPaths))) { omitted += 1; continue; }
    kept.push(line);
  }
  return { text: redactCloudText(kept.join("\n")), omittedProtectedCount: omitted };
}

/* ------------------------------------------------------------------ */
/* Submission projection                                               */
/* ------------------------------------------------------------------ */

export interface EffectiveCloudEgressPolicy {
  version: string;
  extraProtectedPaths: readonly string[];
  policySha256: string;
}

export const DEFAULT_CLOUD_EGRESS_POLICY_VERSION = "cloud-egress:v2";

export function buildEffectiveCloudEgressPolicy(
  extraProtectedPaths?: readonly string[],
  version = DEFAULT_CLOUD_EGRESS_POLICY_VERSION,
): EffectiveCloudEgressPolicy {
  const normalized = [...new Set((extraProtectedPaths ?? []).map((p) => p.trim()).filter(Boolean))].sort();
  const policySha256 = createHash("sha256")
    .update(JSON.stringify({ version, extraProtectedPaths: normalized }))
    .digest("hex");
  return { version, extraProtectedPaths: normalized, policySha256 };
}

export interface CloudPacketProjectionResult {
  canonicalPacketSha256: string;
  externalPacketSha256: string;
  packet: Record<string, unknown>;
  redactionCount: number;
  omittedProtectedPaths: string[];
  inspectionLimitations: string[];
  requiredEvidenceComplete: boolean;
  egressPolicy: EffectiveCloudEgressPolicy;
}

function sanitizePacketValueWithMeta(
  value: unknown,
  extraProtectedPaths: readonly string[],
  omittedProtectedPaths: Set<string>,
  counts: { redactionCount: number },
): unknown {
  if (typeof value === "string") {
    const res = redactCloudTextWithMeta(value);
    counts.redactionCount += res.redactionCount;
    return res.text;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const candidatePaths = [rec.path, rec.previousPath].filter((p): p is string => typeof p === "string");
        if (candidatePaths.length > 0 && candidatePaths.some((p) => isCloudProtectedPath(p, extraProtectedPaths))) {
          for (const p of candidatePaths) {
            if (isCloudProtectedPath(p, extraProtectedPaths)) omittedProtectedPaths.add(p);
          }
          continue;
        }
      }
      out.push(sanitizePacketValueWithMeta(item, extraProtectedPaths, omittedProtectedPaths, counts));
    }
    return out;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k === "uncoveredPaths" && Array.isArray(v)) {
        const keptPaths: string[] = [];
        for (const p of v) {
          if (typeof p === "string" && isCloudProtectedPath(p, extraProtectedPaths)) {
            omittedProtectedPaths.add(p);
            continue;
          }
          keptPaths.push(String(sanitizePacketValueWithMeta(p, extraProtectedPaths, omittedProtectedPaths, counts)));
        }
        out[k] = keptPaths;
        continue;
      }
      out[k] = sanitizePacketValueWithMeta(v, extraProtectedPaths, omittedProtectedPaths, counts);
    }
    return out;
  }
  return value;
}

/**
 * K-WAKE-R7-002 & R7-004: Single canonical cloud packet projector with full
 * redaction, protected-path omission, and completeness metadata.
 */
export function projectCloudPacketWithMeta(
  canonicalPacket: Record<string, unknown>,
  extraProtectedPaths?: readonly string[],
  policyVersion = DEFAULT_CLOUD_EGRESS_POLICY_VERSION,
): CloudPacketProjectionResult {
  const egressPolicy = buildEffectiveCloudEgressPolicy(extraProtectedPaths, policyVersion);
  const canonicalJson = JSON.stringify(canonicalPacket);
  const canonicalPacketSha256 = createHash("sha256").update(canonicalJson).digest("hex");
  const omittedProtectedPaths = new Set<string>();
  const counts = { redactionCount: 0 };
  const projected = sanitizePacketValueWithMeta(
    canonicalPacket,
    egressPolicy.extraProtectedPaths,
    omittedProtectedPaths,
    counts,
  ) as Record<string, unknown>;
  const externalPacketSha256 = createHash("sha256").update(JSON.stringify(projected)).digest("hex");
  const omittedList = [...omittedProtectedPaths].sort();
  const inspectionLimitations: string[] = [];
  if (omittedList.length > 0) inspectionLimitations.push("protected_paths_omitted");
  if (counts.redactionCount > 0) inspectionLimitations.push("secret_values_redacted");
  return {
    canonicalPacketSha256,
    externalPacketSha256,
    packet: projected,
    redactionCount: counts.redactionCount,
    omittedProtectedPaths: omittedList,
    inspectionLimitations,
    requiredEvidenceComplete: omittedList.length === 0 && counts.redactionCount === 0,
    egressPolicy,
  };
}

export interface CloudSubmissionProjection {
  patch: string;
  files: Array<Record<string, unknown>>;
  message: string | null;
  omittedProtectedCount: number;
  omittedProtectedPaths: string[];
  redactionCount: number;
  inspectionComplete: boolean;
  inspectionLimitations: string[];
  cloudProjectionSha256: string;
  egressPolicy: EffectiveCloudEgressPolicy;
  coverage?: {
    status: "complete" | "incomplete" | "unknown";
    backend: "git" | "filesystem" | "unknown";
    uncoveredPaths: string[];
    reasons: string[];
    assessedAt: string;
    errorCode?: string;
  };
}

function filePath(file: unknown): string[] {
  if (typeof file === "string") return [file];
  if (file && typeof file === "object") {
    const f = file as Record<string, unknown>;
    return [f.path, f.previousPath].filter((p): p is string => typeof p === "string");
  }
  return [];
}

export function createWebUiSafeSubmissionProjection(input: {
  diff?: string | null;
  files?: unknown[] | null;
  message?: string | null;
  coverage?: {
    status: "complete" | "incomplete" | "unknown";
    backend: "git" | "filesystem" | "unknown";
    uncoveredPaths: string[];
    reasons: string[];
    assessedAt: string;
    errorCode?: string;
  } | null;
  extraProtectedPaths?: readonly string[];
}): CloudSubmissionProjection {
  const egressPolicy = buildEffectiveCloudEgressPolicy(input.extraProtectedPaths);
  const diffProjection = projectDiffForCloud(input.diff ?? "", egressPolicy.extraProtectedPaths);
  let omittedFiles = 0;
  const omittedProtectedPaths = new Set<string>();
  const files: Array<Record<string, unknown>> = [];
  for (const file of input.files ?? []) {
    const paths = filePath(file);
    const matchedProtected = paths.filter((p) => isCloudProtectedPath(p, egressPolicy.extraProtectedPaths));
    if (matchedProtected.length > 0) {
      omittedFiles += 1;
      for (const p of matchedProtected) omittedProtectedPaths.add(p);
      continue;
    }
    files.push(sanitizeCloudReviewPayload(typeof file === "string" ? { path: file } : (file as Record<string, unknown>)));
  }
  let omittedCoverage = 0;
  let projectedCoverage: CloudSubmissionProjection["coverage"];
  if (input.coverage) {
    const keptUncovered: string[] = [];
    for (const p of input.coverage.uncoveredPaths ?? []) {
      if (isCloudProtectedPath(p, egressPolicy.extraProtectedPaths)) {
        omittedCoverage += 1;
        omittedProtectedPaths.add(p);
      } else {
        keptUncovered.push(redactCloudText(p));
      }
    }
    projectedCoverage = {
      ...input.coverage,
      uncoveredPaths: keptUncovered,
      reasons: (input.coverage.reasons ?? []).map((r) => redactCloudText(r)),
    };
  }
  const omittedProtectedCount = Math.max(diffProjection.omittedProtectedCount, omittedFiles, omittedCoverage);
  const messageMeta = input.message ? redactCloudTextWithMeta(input.message) : null;
  const message = messageMeta ? messageMeta.text : null;
  const inspectionLimitations: string[] = [];
  if (omittedProtectedCount > 0) inspectionLimitations.push("protected_paths_omitted");
  // If any textual redaction fired (credential values stripped from non-protected files), flag it.
  const redactionCount = (messageMeta?.redactionCount ?? 0) + diffProjection.redactionCount;
  const anyTextRedaction = redactionCount > 0;
  if (anyTextRedaction) inspectionLimitations.push("secret_values_redacted");
  const cloudProjectionSha256 = createHash("sha256")
    .update(JSON.stringify({
      patch: diffProjection.patch,
      files,
      message,
      inspectionLimitations,
      egressPolicySha256: egressPolicy.policySha256,
    }))
    .digest("hex");
  return {
    patch: diffProjection.patch,
    files,
    message,
    omittedProtectedCount,
    omittedProtectedPaths: [...omittedProtectedPaths].sort(),
    redactionCount,
    inspectionComplete: omittedProtectedCount === 0 && !anyTextRedaction,
    inspectionLimitations,
    cloudProjectionSha256,
    egressPolicy,
    ...(projectedCoverage ? { coverage: projectedCoverage } : {}),
  };
}
