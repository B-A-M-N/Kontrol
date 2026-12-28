/**
 * Canonical structured ImplementationReport schema, parser, and validator.
 *
 * Ensures that full implementation reports (both direct and delegated) carry
 * substantive, task-appropriate content — rejecting terse stubs such as "Done."
 * while permitting legitimately empty sections with explicit explanations and
 * validating verification claims against available evidence.
 */
import { z } from "zod";
import { auditInspectionPaths, isObservedPathEvidenceRef } from "./audit-observation.js";

export interface ImplementationReportChange {
  file: string;
  description: string;
  rationale: string;
}

export interface ImplementationReportVerification {
  check: string;
  outcome: "passed" | "failed" | "not_run";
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

export const implementationReportChangeSchema = z.object({
  file: z.string().trim().min(1),
  description: z.string().trim().min(8),
  rationale: z.string().trim().min(8),
});

export const implementationReportVerificationSchema = z.object({
  check: z.string().trim().min(3),
  outcome: z.enum(["passed", "failed", "not_run"]),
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
const SHELL_TOOL_NAMES = new Set(["bash", "shell", "run_command", "kontrol-bash"]);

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
      // Expected format: "`path/to/file`: description — rationale" or "path/to/file | description | rationale"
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
    const lower = item.toLowerCase();
    const outcome: "passed" | "failed" | "not_run" =
      /\b(?:not[_\s-]?run|skipped|unexecuted|recommended|pending)\b/.test(lower)
        ? "not_run"
        : /\b(?:failed|fail|error|broken)\b/.test(lower)
          ? "failed"
          : "passed";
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

export function extractImplementationReport(input: {
  summaryJson?: string;
  runOutputJson?: string;
  text?: string;
}): { source: "summary_json" | "run_output_json" | "text_json" | "markdown"; raw: unknown } | undefined {
  if (input.summaryJson) {
    try {
      const parsed = JSON.parse(input.summaryJson) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && parsed.implementationReport && typeof parsed.implementationReport === "object") {
        return { source: "summary_json", raw: parsed.implementationReport };
      }
    } catch { /* ignore non-JSON summaryJson */ }
  }
  if (input.runOutputJson) {
    try {
      const parsed = JSON.parse(input.runOutputJson) as Record<string, unknown>;
      const direct = parsed?.implementationReport;
      if (direct && typeof direct === "object") {
        return { source: "run_output_json", raw: direct };
      }
      const nested = (parsed?.result as Record<string, unknown> | undefined)?.implementationReport;
      if (nested && typeof nested === "object") {
        return { source: "run_output_json", raw: nested };
      }
    } catch { /* ignore non-JSON runOutputJson */ }
  }
  const text = input.text?.trim();
  if (text) {
    if (text.startsWith("{") && text.endsWith("}")) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && "conclusion" in parsed && "verification" in parsed) {
          return { source: "text_json", raw: parsed };
        }
      } catch { /* not JSON */ }
    }
    const md = parseMarkdownImplementationReport(text);
    if (md) return { source: "markdown", raw: md };
  }
  return undefined;
}

export interface ValidateImplementationReportInput {
  summaryJson?: string;
  runOutputJson?: string;
  text?: string;
  changedFilesCount?: number;
  verifiedSourceRef?: string;
  observedToolEvents?: ReadonlyArray<{
    tool: string;
    path?: string;
    inputJson?: string;
    outputSummary?: string;
    success?: boolean;
  }>;
  evidenceIds?: readonly string[];
  runId?: string;
  submissionId?: string;
  completionReportId?: string;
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
  const extracted = extractImplementationReport({
    summaryJson: input.summaryJson,
    runOutputJson: input.runOutputJson,
    text: input.text,
  });
  if (!extracted) {
    return {
      ok: false,
      problems: [
        "Full implementation report requires canonical structured sections (conclusion, scope, changes, verification, remainingIssues, limitations, recommendedNextSteps).",
      ],
      blockingReasons: ["implementation_report_unstructured"],
    };
  }

  const parsed = implementationReportSchema.safeParse(extracted.raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "report"}: ${i.message}`);
    return {
      ok: false,
      problems: issues,
      blockingReasons: ["implementation_report_invalid_schema"],
    };
  }

  const report = parsed.data;
  const problems: string[] = [];
  const blockingReasons: string[] = [];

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
    const serverIds = new Set<string>(
      [
        ...(input.evidenceIds ?? []),
        ...(input.runId ? [input.runId] : []),
        ...(input.submissionId ? [input.submissionId] : []),
        ...(input.completionReportId ? [input.completionReportId] : []),
      ].filter(Boolean),
    );
    const observedInspectionPaths = input.observedToolEvents
      ? auditInspectionPaths(
          input.observedToolEvents,
          input.verifiedSourceRef ? { verifiedSourceRef: input.verifiedSourceRef } : undefined,
        )
      : [];
    const shellEvents = (input.observedToolEvents ?? []).filter((e) => SHELL_TOOL_NAMES.has(e.tool));

    const matchesVerificationEvidence = (ref: string, outcome: "passed" | "failed"): boolean => {
      const trimmed = ref.trim();
      if (!trimmed) return false;
      if (serverIds.has(trimmed)) return true;
      if (isObservedPathEvidenceRef(trimmed, observedInspectionPaths)) return true;
      // Match executed shell/test commands recorded in observedToolEvents.
      const eligibleShell = outcome === "passed"
        ? shellEvents.filter((e) => e.success === true)
        : shellEvents;
      return eligibleShell.some((e) => {
        const hay = `${e.inputJson ?? ""} ${e.outputSummary ?? ""}`.toLowerCase();
        return hay.includes(trimmed.toLowerCase());
      });
    };

    for (const entry of report.verification) {
      if (entry.outcome === "passed" || entry.outcome === "failed") {
        if (entry.evidenceReferences.length === 0) {
          problems.push(`Verification check "${entry.check}" reported outcome="${entry.outcome}" without evidenceReferences.`);
          blockingReasons.push("implementation_report_unverified_claim");
          continue;
        }
        // When observedToolEvents or server IDs are available, validate that at
        // least one evidenceReference corresponds to real observed evidence or a
        // server-issued receipt/run/submission ID.
        if (input.observedToolEvents !== undefined) {
          const verified = entry.evidenceReferences.some((ref) => matchesVerificationEvidence(ref, entry.outcome as "passed" | "failed"));
          if (!verified) {
            problems.push(`Verification check "${entry.check}" (${entry.outcome}) references no observed execution/inspection or server evidence ID.`);
            blockingReasons.push("implementation_report_unverified_claim");
          }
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
