import type { DatabaseHandle } from "../db/client.js";
import type { MissionLedger } from "../mission-ledger.js";
import { auditFindingSchema, directAuditFindingDescription, directAuditFindingSha256, type AuditVerificationReceipt } from "./audit-report.js";

export type CheckpointedAuditReceipt = AuditVerificationReceipt & { snapshotKind: "git" | "filesystem" };

/** Resolve only exact, current server-run verifier evidence. Caller must
 * authorize each originating session for a *new* report. Commit/approval may
 * revalidate already-bound receipt IDs internally without returning origins.
 */
export function resolveAuditVerification(
  deps: { db?: DatabaseHandle; missionLedger?: MissionLedger },
  workspaceId: string, findings: unknown[], canReadOrigin: (sessionId: string) => boolean,
): CheckpointedAuditReceipt[] {
  if (!deps.db || !deps.missionLedger) return [];
  const fixed = findings.flatMap((value) => {
    const parsed = auditFindingSchema.safeParse(value);
    return parsed.success && parsed.data.disposition === "FIXED"
      && /^ev_[0-9a-f-]{36}$/i.test(parsed.data.verificationReceiptId ?? "") ? [parsed.data] : [];
  });
  if (fixed.length > 100) return [];
  const origin = deps.db.sqlite.prepare(`
    select m.work_session_id as sessionId from mission_evidence e
      join mission_contracts m on m.id = e.mission_id
     where e.id = ? and m.workspace_session_id = ?
  `);
  // Check later observations without relying on a bounded result projection.
  const newer = deps.db.sqlite.prepare(`
    select 1 from mission_evidence
    where mission_id = ? and finding_id = ? and command = ? and snapshot_kind = ? and snapshot_ref = ?
      and submission_id = ? and review_epoch = ? and attempt > ?
      and json_extract(details_json, '$.source') = 'server_test_runner' limit 1
  `);
  const output: CheckpointedAuditReceipt[] = [];
  for (const finding of fixed) {
    const id = finding.verificationReceiptId!;
    const row = origin.get(id, workspaceId) as { sessionId: string } | undefined;
    if (!row || !canReadOrigin(row.sessionId)) continue;
    const evidence = deps.missionLedger.getResultReceipt(row.sessionId)?.evidence ?? [];
    const receipt = evidence.find((entry) => entry.id === id);
    if (!receipt?.findingId || receipt.findingId !== finding.id || !receipt.command || !receipt.snapshotRef || !receipt.snapshotKind
      || !receipt.submissionId || receipt.reviewEpoch === undefined || receipt.attempt === undefined || receipt.status !== "passed") continue;
    const sourceFinding = deps.missionLedger.getPacket(row.sessionId).findings.find((entry) => entry.id === receipt.findingId);
    // The originating mission's description/action/checks are immutable under
    // normal finding updates. Refuse retrospective semantic mapping based on
    // caller-controlled ID or on mutable evidence annotations alone.
    if (!sourceFinding || sourceFinding.description !== directAuditFindingDescription(finding)
      || sourceFinding.requiredAction !== finding.requiredCorrection
      || JSON.stringify([...new Set(sourceFinding.requiredVerification as string[])].sort()) !== JSON.stringify([...new Set(finding.regressionTests)].sort())
      || !finding.regressionTests.includes(receipt.command)) continue;
    const passingCurrent = (entry: typeof receipt): boolean => {
      if (entry.findingId !== finding.id || !entry.command || entry.status !== "passed"
        || entry.attempt === undefined || entry.snapshotKind !== receipt.snapshotKind || entry.snapshotRef !== receipt.snapshotRef
        || entry.submissionId !== receipt.submissionId || entry.reviewEpoch !== receipt.reviewEpoch) return false;
      const details = entry.details as { source?: unknown; provenance?: unknown; exitCode?: unknown; outputSha256?: unknown };
      return details?.source === "server_test_runner" && details.provenance === "executed" && details.exitCode === 0
        && typeof details.outputSha256 === "string" && /^[a-f0-9]{64}$/.test(details.outputSha256)
        && !newer.get(entry.missionId, finding.id, entry.command, entry.snapshotKind, entry.snapshotRef, entry.submissionId, entry.reviewEpoch, entry.attempt);
    };
    // One receipt identifies the proof, but a claim requiring multiple
    // declared checks is FIXED only when every check has current passing evidence.
    if (!passingCurrent(receipt)
      || !finding.regressionTests.every((command) => evidence.some((entry) => entry.command === command && passingCurrent(entry)))) continue;
    output.push({ id, findingId: receipt.findingId, findingSha256: directAuditFindingSha256(finding),
      check: receipt.command, status: "passed", snapshotKind: receipt.snapshotKind, snapshotRef: receipt.snapshotRef,
      source: "server_test_runner", verifierPrincipal: "service:kontrol-mission-verifier" });
  }
  return output;
}
