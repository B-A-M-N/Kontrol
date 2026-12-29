/**
 * Canonical structured ImplementationReport schema, parser, and validator.
 *
 * Ensures that full implementation reports (both direct and delegated) carry
 * substantive, task-appropriate content — rejecting terse stubs such as "Done.",
 * binding delegated reports to the actual delivered artifact, refusing to
 * coerce ambiguous/inconclusive markdown verification entries to "passed", and
 * validating claimed verification outcomes strictly against server-recorded
 * execution receipts (never generic run IDs, submission IDs, or file reads).
 */
import { z } from "zod";
import { extractObservationSourceRevision } from "./audit-observation.js";

export interface ImplementationReportChange {
  file: string;
  description: string;
  rationale: string;
}

export type ImplementationVerificationOutcome = "passed" | "failed" | "not_run" | "inconclusive";

export interface ImplementationReportVerification {
  check: string;
  outcome: ImplementationVerificationOutcome;
  evidenceReferences: string[];
}

export interface ImplementationReport {
  conclusion: string;
  scope: string[];
  changes: ImplementationReportChange[];
  verification: ImplementationReportVerification[];
  remainingIssues: string[];
  limitations: string[];
  recommendedNextSteps: string[];
  /** Explicit explanation when `changes` is legitimately empty. */
  noChangesExplanation?: string;
}

/** Server-recorded execution receipt (process exit status, command, snapshot, attempt). */
export interface ImplementationExecutionReceipt {
  id?: string;
  check?: string;
  command?: string;
  outcome: "passed" | "failed";
  exitCode?: number;
  sourceRevision?: string;
  runId?: string;
  attemptNumber?: number;
  outputSummary?: string;
}

export const implementationReportChangeSchema = z.object({
  file: z.string().trim().min(1),
  description: z.string().trim().min(8),
  rationale: z.string().trim().min(8),
});

export const implementationReportVerificationSchema = z.object({
  check: z.string().trim().min(3),
  outcome: z.enum(["passed", "failed", "not_run", "inconclusive"]),
  evidenceReferences: z.array(z.string().trim().min(1)),
});

export const implementationReportSchema = z.object({
  conclusion: z.string().trim().min(1),
  scope: z.array(z.string().trim().min(1)),
  changes: z.array(implementationReportChangeSchema),
  verification: z.array(implementationReportVerificationSchema),
  remainingIssues: z.array(z.string().trim().min(1)),
  limitations: z.array(z.string().trim().min(1)),
  recommendedNextSteps: z.array(z.string().trim().min(1)),
  noChangesExplanation: z.string().trim().min(1).optional(),
});

const TRIVIAL_CONCLUSION_PATTERN = /^(?:done|ok|okay|fixed|complete|completed|finished|lgtm|yes|all\s+good|looks\s+good|n\/a|none|ship\s+it)[\s.!]*$/i;
const NO_CHANGES_EXPLANATION_PATTERN = /\b(?:no\s+(?:code\s+|file\s+)?changes|no\s+edits|no\s+modifications|unchanged|already\s+(?:fixed|satisfied|present)|read-?only|analysis\s+only|documentation\s+only)\b/i;
export const EXECUTION_RECEIPT_TOOLS = Object.freeze(["bash", "shell", "run_command", "kontrol-bash"] as const);
const SHELL_TOOL_NAMES = new Set<string>(EXECUTION_RECEIPT_TOOLS);

function splitMarkdownSections(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let currentKey: string | undefined;
  let buffer: string[] = [];
  const flush = () => {
    if (currentKey) {
      const content = buffer.join("\n").trim();
      if (content) sections.set(currentKey, content);
    }
    buffer = [];
  };
  for (const line of lines) {
    const match = line.match(/^#{1,4}\s+(.+?)\s*#*\s*$/);
    if (match) {
      flush();
      currentKey = match[1]!.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    } else if (currentKey) {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

function parseBulletLines(sectionText?: string): string[] {
  if (!sectionText) return [];
  return sectionText
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim())
    .filter((line) => line.length > 0 && !/^(?:none|n\/a|-)$/i.test(line));
}

function findSection(sections: Map<string, string>, aliases: readonly string[]): string | undefined {
  for (const alias of aliases) {
    for (const [key, value] of sections.entries()) {
      if (key === alias || key.startsWith(`${alias}_`) || key.includes(alias)) {
        return value;
      }
    }
  }
  return undefined;
}

/**
 * Parses an explicit verification outcome from a markdown line.
 * Never defaults ambiguous/unknown text to `"passed"`; anything without an
 * explicit passed/failed/not_run marker becomes `"inconclusive"`.
 */
export function parseMarkdownVerificationOutcome(line: string): ImplementationVerificationOutcome {
  const lower = line.toLowerCase();
  if (/\b(?:inconclusive|ambiguous|unknown|uncertain|indeterminate|flaky)\b/.test(lower)) {
    return "inconclusive";
  }
  if (/\b(?:not[_\s-]?run|skipped|unexecuted|recommended|pending|not\s+executed)\b/.test(lower)) {
    return "not_run";
  }
  if (/\b(?:failed|fail|failing|errored|error|broken|exit\s*[1-9]\d*)\b/.test(lower)) {
    return "failed";
  }
  if (/\b(?:passed|pass|passing|succeeded|exit\s*0)\b/.test(lower)) {
    return "passed";
  }
  return "inconclusive";
}

/**
 * Parses a section-structured markdown report into a canonical
 * `ImplementationReport`. Terse prose like `"Done."` has no required sections
 * and returns `undefined`.
 */
export function parseMarkdownImplementationReport(text: string): ImplementationReport | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const sections = splitMarkdownSections(trimmed);
  if (sections.size === 0) return undefined;

  const conclusionSection = findSection(sections, ["conclusion", "summary", "executive_summary"]);
  const scopeSection = findSection(sections, ["scope", "scope_inspected", "files_inspected"]);
  const changesSection = findSection(sections, ["changes", "edits", "exact_edits", "modifications"]);
  const verificationSection = findSection(sections, ["verification", "checks", "tests", "testing"]);
  const remainingSection = findSection(sections, ["remaining_issues", "blockers", "open_issues", "unverified_gaps"]);
  const limitationsSection = findSection(sections, ["limitations", "caveats", "gaps"]);
  const nextStepsSection = findSection(sections, ["recommended_next_steps", "next_steps", "follow_up"]);

  if (!conclusionSection || !scopeSection || !changesSection || !verificationSection) {
    return undefined;
  }

  const scope = parseBulletLines(scopeSection);
  const changeBullets = parseBulletLines(changesSection);
  const changes: ImplementationReportChange[] = [];
  let noChangesExplanation: string | undefined;
  if (changeBullets.length === 0 || (changeBullets.length === 1 && NO_CHANGES_EXPLANATION_PATTERN.test(changeBullets[0]!))) {
    noChangesExplanation = changesSection.trim();
  } else {
    for (const item of changeBullets) {
      const pipeParts = item.split("|").map((p) => p.trim()).filter(Boolean);
      if (pipeParts.length >= 3) {
        changes.push({
          file: pipeParts[0]!.replace(/^`|`$/g, ""),
          description: pipeParts[1]!,
          rationale: pipeParts.slice(2).join(" | "),
        });
        continue;
      }
      const colonIdx = item.indexOf(":");
      if (colonIdx > 0) {
        const file = item.slice(0, colonIdx).trim().replace(/^`|`$/g, "");
        const rest = item.slice(colonIdx + 1).trim();
        const dashSplit = rest.split(/\s+(?:—|--|because|rationale:)\s+/i);
        const description = dashSplit[0]?.trim() ?? rest;
        const rationale = dashSplit.slice(1).join(" — ").trim() || description;
        changes.push({ file, description, rationale });
      }
    }
  }

  const verificationBullets = parseBulletLines(verificationSection);
  const verification: ImplementationReportVerification[] = [];
  for (const item of verificationBullets) {
    const outcome = parseMarkdownVerificationOutcome(item);
    const refMatches = Array.from(item.matchAll(/(?:evidence|ref|refs|receipt)[:=]\s*([^\s,;)]+)/gi), (m) => m[1]!).filter(Boolean);
    const backtickMatches = Array.from(item.matchAll(/`([^`]+)`/g), (m) => m[1]!).filter(Boolean);
    const evidenceReferences = Array.from(new Set([...refMatches, ...backtickMatches]));
    verification.push({
      check: item.slice(0, 200),
      outcome,
      evidenceReferences,
    });
  }

  return {
    conclusion: conclusionSection.trim(),
    scope,
    changes,
    verification,
    remainingIssues: parseBulletLines(remainingSection),
    limitations: parseBulletLines(limitationsSection),
    recommendedNextSteps: parseBulletLines(nextStepsSection),
    ...(noChangesExplanation ? { noChangesExplanation } : {}),
  };
}

function parseJsonObject(raw?: string): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function extractDeliveredArtifactReport(input: {
  runOutputJson?: string;
  text?: string;
}): { source: "run_output_json" | "text_json" | "markdown"; raw: unknown } | undefined {
  const parsedRunOutput = parseJsonObject(input.runOutputJson);
  if (parsedRunOutput) {
    const direct = parsedRunOutput.implementationReport;
    if (direct && typeof direct === "object") {
      return { source: "run_output_json", raw: direct };
    }
    const nested = (parsedRunOutput.result as Record<string, unknown> | undefined)?.implementationReport;
    if (nested && typeof nested === "object") {
      return { source: "run_output_json", raw: nested };
    }
  }
  const text = input.text?.trim();
  if (text) {
    if (text.startsWith("{") && text.endsWith("}")) {
      const parsedText = parseJsonObject(text);
      if (parsedText && "conclusion" in parsedText && "verification" in parsedText) {
        return { source: "text_json", raw: parsedText };
      }
    }
    const md = parseMarkdownImplementationReport(text);
    if (md) return { source: "markdown", raw: md };
  }
  return undefined;
}

export function extractImplementationReport(input: {
  summaryJson?: string;
  runOutputJson?: string;
  text?: string;
}): { source: "summary_json" | "run_output_json" | "text_json" | "markdown"; raw: unknown } | undefined {
  const parsedSummary = parseJsonObject(input.summaryJson);
  if (parsedSummary?.implementationReport && typeof parsedSummary.implementationReport === "object") {
    return { source: "summary_json", raw: parsedSummary.implementationReport };
  }
  return extractDeliveredArtifactReport({
    runOutputJson: input.runOutputJson,
    text: input.text,
  });
}

function executionReceiptsFromToolEvents(
  events: ReadonlyArray<{
    id?: string | number;
    tool: string;
    path?: string;
    inputJson?: string;
    outputSummary?: string;
    success?: boolean;
    sourceRevision?: string;
  }>,
): ImplementationExecutionReceipt[] {
  const receipts: ImplementationExecutionReceipt[] = [];
  for (const event of events) {
    if (!SHELL_TOOL_NAMES.has(event.tool)) continue;
    if (typeof event.success !== "boolean") continue;
    const parsedInput = parseJsonObject(event.inputJson);
    const command = typeof parsedInput?.commandPreview === "string"
      ? parsedInput.commandPreview
      : typeof parsedInput?.command === "string"
        ? parsedInput.command
        : undefined;
    const exitCode = typeof parsedInput?.exitCode === "number"
      ? parsedInput.exitCode
      : event.success ? 0 : 1;
    const sourceRevision = extractObservationSourceRevision(event);
    const receiptId = event.id !== undefined ? `tool_event:${event.id}` : undefined;
    receipts.push({
      id: receiptId,
      command,
      outcome: event.success ? "passed" : "failed",
      exitCode,
      sourceRevision,
      outputSummary: event.outputSummary,
    });
  }
  return receipts;
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function receiptMatchesClaim(
  receipt: ImplementationExecutionReceipt,
  entry: ImplementationReportVerification,
  context: { verifiedSourceRef?: string; runId?: string; attemptNumber?: number },
): boolean {
  // 1. Outcome and exit status must match the claimed outcome exactly.
  if (receipt.outcome !== entry.outcome) return false;
  if (receipt.exitCode !== undefined) {
    if (entry.outcome === "passed" && receipt.exitCode !== 0) return false;
    if (entry.outcome === "failed" && receipt.exitCode === 0) return false;
  }

  // 2. Source snapshot binding (fail closed when verifiedSourceRef is active).
  if (context.verifiedSourceRef) {
    if (!receipt.sourceRevision || receipt.sourceRevision !== context.verifiedSourceRef) {
      return false;
    }
  }

  // 3. Producer run / attempt binding when present on the receipt.
  if (context.runId && receipt.runId && receipt.runId !== context.runId) return false;
  if (context.attemptNumber !== undefined && receipt.attemptNumber !== undefined && receipt.attemptNumber !== context.attemptNumber) {
    return false;
  }

  // 4. At least one evidenceReference must identify this execution receipt
  // (by exact receipt ID or by matching its recorded command/check/output).
  const haystack = normalizeToken(
    [receipt.id, receipt.check, receipt.command, receipt.outputSummary].filter(Boolean).join(" "),
  );
  const checkLower = normalizeToken(entry.check);
  return entry.evidenceReferences.some((rawRef) => {
    const ref = rawRef.trim();
    if (!ref) return false;
    if (receipt.id && (ref === receipt.id || (receipt.id.startsWith("tool_event:") && ref === receipt.id.slice("tool_event:".length)))) {
      return true;
    }
    const refLower = normalizeToken(ref);
    if (refLower.length < 3) return false;
    if (receipt.command && normalizeToken(receipt.command).includes(refLower)) return true;
    if (receipt.check && normalizeToken(receipt.check).includes(refLower)) return true;
    if (haystack && haystack.includes(refLower) && (!receipt.command || checkLower.includes(normalizeToken(receipt.command)) || normalizeToken(receipt.command).includes(refLower))) {
      return true;
    }
    return false;
  });
}

export interface ValidateImplementationReportInput {
  summaryJson?: string;
  runOutputJson?: string;
  text?: string;
  /** SHA-256 of the delivered & acknowledged ACP run output, when delegated. */
  deliveredReportSha256?: string;
  changedFilesCount?: number;
  verifiedSourceRef?: string;
  observedToolEvents?: ReadonlyArray<{
    id?: string | number;
    tool: string;
    path?: string;
    inputJson?: string;
    outputSummary?: string;
    success?: boolean;
    sourceRevision?: string;
  }>;
  /** Dedicated execution tool events (including failed commands) for verification checks. */
  executionToolEvents?: ReadonlyArray<{
    id?: string | number;
    tool: string;
    path?: string;
    inputJson?: string;
    outputSummary?: string;
    success?: boolean;
    sourceRevision?: string;
  }>;
  /** Explicit server-recorded execution receipts (e.g. verifier receipts). */
  executionReceipts?: readonly ImplementationExecutionReceipt[];
  runId?: string;
  attemptNumber?: number;
}

export interface ImplementationReportValidationResult {
  ok: boolean;
  report?: ImplementationReport;
  problems: string[];
  blockingReasons: string[];
}

export function validateImplementationReport(
  input: ValidateImplementationReportInput,
): ImplementationReportValidationResult {
  const problems: string[] = [];
  const blockingReasons: string[] = [];

  const parsedSummary = parseJsonObject(input.summaryJson);
  const summaryReportRaw = parsedSummary?.implementationReport && typeof parsedSummary.implementationReport === "object"
    ? parsedSummary.implementationReport
    : undefined;
  const deliveredExtracted = extractDeliveredArtifactReport({
    runOutputJson: input.runOutputJson,
    text: input.text,
  });

  // For delegated runs (deliveredReportSha256 or runOutputJson present), bind
  // any summaryJson.implementationReport strictly to the delivered artifact so
  // a submission cannot acknowledge one report body while validating another.
  const isDelegatedArtifact = Boolean(input.deliveredReportSha256 || input.runOutputJson);
  if (isDelegatedArtifact && summaryReportRaw) {
    if (
      typeof parsedSummary?.reportSha256 === "string"
      && input.deliveredReportSha256
      && parsedSummary.reportSha256 !== input.deliveredReportSha256
    ) {
      problems.push("Submission summary reportSha256 does not match the delivered & acknowledged worker report digest.");
      blockingReasons.push("implementation_report_digest_mismatch");
    }
    if (!deliveredExtracted) {
      problems.push("Delivered worker report does not contain a structured implementation report matching the submission summary.");
      blockingReasons.push("implementation_report_artifact_mismatch");
    } else {
      const deliveredParsed = implementationReportSchema.safeParse(deliveredExtracted.raw);
      const summaryParsed = implementationReportSchema.safeParse(summaryReportRaw);
      if (deliveredParsed.success && summaryParsed.success) {
        if (normalizeToken(deliveredParsed.data.conclusion) !== normalizeToken(summaryParsed.data.conclusion)) {
          problems.push("Submission summary implementationReport conclusion differs from the delivered & acknowledged worker report.");
          blockingReasons.push("implementation_report_artifact_mismatch");
        }
      } else {
        problems.push("Delivered worker report could not be matched against submission summary implementationReport.");
        blockingReasons.push("implementation_report_artifact_mismatch");
      }
    }
  }

  const extracted = isDelegatedArtifact
    ? (deliveredExtracted ?? (summaryReportRaw ? { source: "summary_json" as const, raw: summaryReportRaw } : undefined))
    : extractImplementationReport({
        summaryJson: input.summaryJson,
        runOutputJson: input.runOutputJson,
        text: input.text,
      });

  if (!extracted) {
    return {
      ok: false,
      problems: [
        ...problems,
        "Full implementation report requires canonical structured sections (conclusion, scope, changes, verification, remainingIssues, limitations, recommendedNextSteps).",
      ],
      blockingReasons: Array.from(new Set([...blockingReasons, "implementation_report_unstructured"])),
    };
  }

  const parsed = implementationReportSchema.safeParse(extracted.raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "report"}: ${i.message}`);
    return {
      ok: false,
      problems: [...problems, ...issues],
      blockingReasons: Array.from(new Set([...blockingReasons, "implementation_report_invalid_schema"])),
    };
  }

  const report = parsed.data;

  if (report.conclusion.length < 15 || TRIVIAL_CONCLUSION_PATTERN.test(report.conclusion)) {
    problems.push("Implementation report conclusion must be substantive (>= 15 characters and not a stub such as 'Done.').");
    blockingReasons.push("implementation_report_trivial_conclusion");
  }

  if (report.scope.length === 0 || report.scope.every((s) => s.length < 3)) {
    problems.push("Implementation report must declare the scope inspected or modified.");
    blockingReasons.push("implementation_report_missing_scope");
  }

  const changedFilesCount = input.changedFilesCount ?? 0;
  if (report.changes.length === 0) {
    if (changedFilesCount > 0) {
      problems.push(`Implementation report omitted changes despite ${changedFilesCount} modified file(s).`);
      blockingReasons.push("implementation_report_missing_changes");
    } else {
      const hasExplicitExplanation = Boolean(
        (report.noChangesExplanation && report.noChangesExplanation.length >= 10)
        || NO_CHANGES_EXPLANATION_PATTERN.test(report.conclusion)
        || report.limitations.some((l) => NO_CHANGES_EXPLANATION_PATTERN.test(l)),
      );
      if (!hasExplicitExplanation) {
        problems.push("Implementation report has empty changes without an explicit explanation (noChangesExplanation).");
        blockingReasons.push("implementation_report_empty_changes_unexplained");
      }
    }
  }

  if (report.verification.length === 0) {
    problems.push("Implementation report must include verification entries (marking unexecuted checks as outcome='not_run').");
    blockingReasons.push("implementation_report_missing_verification");
  } else {
    const receipts: ImplementationExecutionReceipt[] = [
      ...(input.executionReceipts ?? []),
      ...executionReceiptsFromToolEvents(input.executionToolEvents ?? []),
      ...executionReceiptsFromToolEvents(input.observedToolEvents ?? []),
    ];

    for (const entry of report.verification) {
      if (entry.outcome === "inconclusive") {
        problems.push(`Verification check "${entry.check}" has an inconclusive/ambiguous outcome; record an explicit passed, failed, or not_run result.`);
        blockingReasons.push("implementation_report_ambiguous_verification_outcome");
        continue;
      }
      if (entry.outcome === "passed" || entry.outcome === "failed") {
        if (entry.evidenceReferences.length === 0) {
          problems.push(`Verification check "${entry.check}" reported outcome="${entry.outcome}" without evidenceReferences.`);
          blockingReasons.push("implementation_report_unverified_claim");
          continue;
        }
        const matched = receipts.some((receipt) => receiptMatchesClaim(receipt, entry, {
          verifiedSourceRef: input.verifiedSourceRef,
          runId: input.runId,
          attemptNumber: input.attemptNumber,
        }));
        if (!matched) {
          problems.push(`Verification check "${entry.check}" (${entry.outcome}) has no matching server-recorded execution receipt.`);
          blockingReasons.push("implementation_report_unverified_claim");
        }
      }
    }
  }

  return {
    ok: problems.length === 0,
    report,
    problems,
    blockingReasons: Array.from(new Set(blockingReasons)),
  };
}
