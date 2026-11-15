/**
 * Audit-completeness contract for delegated and supervised inspection work.
 *
 * Ensures that truncated outputs, pending continuations, or uninspected
 * components never masquerade as a complete audit.
 */

export interface BlockedAuditComponent {
  component: string;
  reason: string;
  evidenceReference?: string;
}

export interface AuditCoverage {
  requiredComponents: string[];
  inspectedComponents: string[];
  blockedComponents: BlockedAuditComponent[];
}

export interface AuditCompletenessContract {
  source: string;
  revision: string;
  inspectionComplete: boolean;
  verificationComplete: boolean;
  releaseQualified: boolean;
  truncated: boolean;
  continuationPending: boolean;
  evidenceRevisionMismatch: boolean;
  coverage: AuditCoverage;
  missingComponents: string[];
  inspectedComponents: string[];
  uninspectedComponents: string[];
  evidenceReferences: string[];
}

export interface EvaluateAuditCompletenessInput {
  source: string;
  revision: string;
  truncated: boolean;
  continuationPending: boolean;
  requiredComponents?: string[];
  inspectedComponents?: string[];
  uninspectedComponents?: string[];
  blockedComponents?: BlockedAuditComponent[];
  evidenceReferences?: string[];
  evidenceRevision?: string;
  verificationComplete?: boolean;
  releaseQualified?: boolean;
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

function normalizeBlocked(items: BlockedAuditComponent[]): BlockedAuditComponent[] {
  const seen = new Set<string>();
  const out: BlockedAuditComponent[] = [];
  for (const item of items) {
    const component = item?.component?.trim();
    const reason = item?.reason?.trim();
    if (!component || !reason || seen.has(component)) continue;
    seen.add(component);
    const evidenceReference = item.evidenceReference?.trim();
    out.push({
      component,
      reason,
      ...(evidenceReference ? { evidenceReference } : {}),
    });
  }
  return out;
}

export function evaluateAuditCompleteness(
  input: EvaluateAuditCompletenessInput,
): AuditCompletenessContract {
  const requiredComponents = uniqueNonEmpty(input.requiredComponents ?? []);
  const inspectedComponents = uniqueNonEmpty(input.inspectedComponents ?? []);
  const uninspectedComponents = uniqueNonEmpty(input.uninspectedComponents ?? []);
  const blockedComponents = normalizeBlocked(input.blockedComponents ?? []);
  const evidenceReferences = uniqueNonEmpty(input.evidenceReferences ?? []);
  const evidenceRevisionMismatch = Boolean(
    input.evidenceRevision?.trim() && input.evidenceRevision.trim() !== input.revision.trim(),
  );

  const inspectedSet = new Set(inspectedComponents);
  const uninspectedSet = new Set(uninspectedComponents);
  const blockedSet = new Set(blockedComponents.map((b) => b.component));

  const missingComponents = requiredComponents.filter((component) => {
    if (uninspectedSet.has(component)) return true;
    if (inspectedSet.has(component)) return false;
    if (blockedSet.has(component)) return false;
    return true;
  });

  const hasAnyCoverage = requiredComponents.length > 0
    ? (inspectedComponents.length > 0 || blockedComponents.length > 0)
    : inspectedComponents.length > 0;
  const hasRequiredEvidence = inspectedComponents.length === 0 || evidenceReferences.length > 0;

  const inspectionComplete = !input.truncated
    && !input.continuationPending
    && !evidenceRevisionMismatch
    && hasAnyCoverage
    && hasRequiredEvidence
    && missingComponents.length === 0
    && uninspectedComponents.length === 0;

  const verificationComplete = Boolean(input.verificationComplete)
    && inspectionComplete
    && blockedComponents.length === 0;

  const releaseQualified = Boolean(input.releaseQualified)
    && verificationComplete;

  return {
    source: input.source,
    revision: input.revision,
    inspectionComplete,
    verificationComplete,
    releaseQualified,
    truncated: input.truncated,
    continuationPending: input.continuationPending,
    evidenceRevisionMismatch,
    coverage: {
      requiredComponents,
      inspectedComponents,
      blockedComponents,
    },
    missingComponents,
    inspectedComponents,
    uninspectedComponents,
    evidenceReferences,
  };
}
