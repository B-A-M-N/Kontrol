/**
 * Audit-completeness contract for delegated and supervised inspection work.
 *
 * Ensures that truncated outputs, pending continuations, or uninspected
 * components never masquerade as a complete audit.
 */

export interface AuditCompletenessContract {
  source: string;
  revision: string;
  inspectionComplete: boolean;
  truncated: boolean;
  continuationPending: boolean;
  inspectedComponents: string[];
  uninspectedComponents: string[];
  evidenceReferences: string[];
}

export interface EvaluateAuditCompletenessInput {
  source: string;
  revision: string;
  truncated: boolean;
  continuationPending: boolean;
  inspectedComponents?: string[];
  uninspectedComponents?: string[];
  evidenceReferences?: string[];
}

function uniqueNonEmpty(items: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item) continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function evaluateAuditCompleteness(
  input: EvaluateAuditCompletenessInput,
): AuditCompletenessContract {
  const inspectedComponents = uniqueNonEmpty(input.inspectedComponents ?? []);
  const uninspectedComponents = uniqueNonEmpty(input.uninspectedComponents ?? []);
  const evidenceReferences = uniqueNonEmpty(input.evidenceReferences ?? []);
  const inspectionComplete = !input.truncated
    && !input.continuationPending
    && uninspectedComponents.length === 0;

  return {
    source: input.source,
    revision: input.revision,
    inspectionComplete,
    truncated: input.truncated,
    continuationPending: input.continuationPending,
    inspectedComponents,
    uninspectedComponents,
    evidenceReferences,
  };
}
