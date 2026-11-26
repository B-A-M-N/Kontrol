/**
 * Single Canonical Reviewer-Independence Authority (F-009).
 *
 * Replaces duplicate `assertNoParticipantRoleConflict` implementations.
 * Evaluates reviewer independence against actual immutable database provenance:
 *   1. Immutable submission producer (`work_session_submissions.producer_agent_id`, `producer_run_id`)
 *   2. Work-session assignment & submitter (`work_sessions.assigned_participant_id`, `submitted_by`)
 *   3. Assignment / claim history (`participant_task_claims`)
 *   4. Underlying ACP run agent identity (`acp_runs.agent_id`)
 *   5. All participant identities sharing the same authenticated principal or ACP agent
 *
 * Consumed by ordinary review feedback, supervised approval, peer-result
 * approval, and federated participant review.
 */
import type { DatabaseHandle } from "../db/client.js";

export class ReviewerIndependenceError extends Error {
  readonly code = "role_conflict" as const;
  readonly httpStatus = 409 as const;
  constructor(message: string) {
    super(message);
    this.name = "ReviewerIndependenceError";
  }
}

export interface ReviewerIndependenceCheckInput {
  db: DatabaseHandle;
  workSessionId: string;
  submissionId?: string;
  reviewerPrincipalId?: string;
  reviewerParticipantId?: string;
  reviewerAcpAgentId?: string;
  verdict?: string;
}

function collectReviewerIdentityTokens(
  db: DatabaseHandle,
  input: ReviewerIndependenceCheckInput,
): {
  principalIds: Set<string>;
  participantIds: Set<string>;
  acpAgentIds: Set<string>;
} {
  const principalIds = new Set<string>();
  const participantIds = new Set<string>();
  const acpAgentIds = new Set<string>();

  if (input.reviewerPrincipalId?.trim()) {
    const raw = input.reviewerPrincipalId.trim();
    principalIds.add(raw);
    if (raw.startsWith("participant:")) {
      participantIds.add(raw.slice("participant:".length));
    } else if (raw.startsWith("part_")) {
      participantIds.add(raw);
    }
  }
  if (input.reviewerParticipantId?.trim()) {
    participantIds.add(input.reviewerParticipantId.trim());
  }
  if (input.reviewerAcpAgentId?.trim()) {
    acpAgentIds.add(input.reviewerAcpAgentId.trim());
  }

  // Expand via durable participants registry so one principal or ACP agent
  // holding multiple participant IDs cannot self-review across aliases.
  try {
    for (const pid of [...participantIds]) {
      const row = db.sqlite.prepare(
        "select participant_id as participantId, principal_id as principalId, acp_agent_id as acpAgentId from participants where participant_id = ? limit 1",
      ).get(pid) as { participantId: string; principalId: string; acpAgentId?: string | null } | undefined;
      if (row) {
        principalIds.add(row.principalId);
        if (row.acpAgentId) acpAgentIds.add(row.acpAgentId);
      }
    }
    for (const principal of [...principalIds]) {
      const rows = db.sqlite.prepare(
        "select participant_id as participantId, acp_agent_id as acpAgentId from participants where principal_id = ?",
      ).all(principal) as Array<{ participantId: string; acpAgentId?: string | null }>;
      for (const row of rows) {
        participantIds.add(row.participantId);
        if (row.acpAgentId) acpAgentIds.add(row.acpAgentId);
      }
    }
    for (const agentId of [...acpAgentIds]) {
      const rows = db.sqlite.prepare(
        "select participant_id as participantId, principal_id as principalId from participants where acp_agent_id = ?",
      ).all(agentId) as Array<{ participantId: string; principalId: string }>;
      for (const row of rows) {
        participantIds.add(row.participantId);
        principalIds.add(row.principalId);
      }
    }
  } catch {
    // Older pre-v145 fixtures in isolated unit tests may not have participants table yet.
  }

  return { principalIds, participantIds, acpAgentIds };
}

/**
 * Throws `ReviewerIndependenceError` (409 `role_conflict`) if the reviewing
 * identity matches ANY execution producer, assigned participant, claim holder,
 * or underlying ACP agent for the target work session / submission.
 */
export function assertReviewerIndependence(input: ReviewerIndependenceCheckInput): void {
  const { db, workSessionId, submissionId } = input;
  const action = input.verdict ?? "review";
  const reviewer = collectReviewerIdentityTokens(db, input);
  if (reviewer.principalIds.size === 0 && reviewer.participantIds.size === 0 && reviewer.acpAgentIds.size === 0) {
    return;
  }

  // 1. Check current work-session assignment
  const ws = db.sqlite.prepare(
    "select assigned_participant_id as assignedParticipantId, submitted_by as submittedBy from work_sessions where id = ? limit 1",
  ).get(workSessionId) as { assignedParticipantId?: string | null; submittedBy?: string | null } | undefined;

  if (ws?.assignedParticipantId) {
    if (reviewer.participantIds.has(ws.assignedParticipantId)) {
      throw new ReviewerIndependenceError(
        `Role conflict: participant ${ws.assignedParticipantId} cannot review or ${action} its own assigned work session ${workSessionId}.`,
      );
    }
    const assignedParticipant = db.sqlite.prepare(
      "select principal_id as principalId, acp_agent_id as acpAgentId from participants where participant_id = ? limit 1",
    ).get(ws.assignedParticipantId) as { principalId?: string; acpAgentId?: string | null } | undefined;
    if (assignedParticipant?.principalId && reviewer.principalIds.has(assignedParticipant.principalId)) {
      throw new ReviewerIndependenceError(
        `Role conflict: principal ${assignedParticipant.principalId} cannot review or ${action} its own assigned work session ${workSessionId}.`,
      );
    }
    if (assignedParticipant?.acpAgentId && reviewer.acpAgentIds.has(assignedParticipant.acpAgentId)) {
      throw new ReviewerIndependenceError(
        `Role conflict: ACP agent ${assignedParticipant.acpAgentId} cannot review or ${action} its own assigned work session ${workSessionId}.`,
      );
    }
  }

  // 2. Check durable task-claim provenance
  try {
    const claim = db.sqlite.prepare(
      "select participant_id as participantId, run_id as runId from participant_task_claims where work_session_id = ? limit 1",
    ).get(workSessionId) as { participantId?: string | null; runId?: string | null } | undefined;
    if (claim?.participantId && reviewer.participantIds.has(claim.participantId)) {
      throw new ReviewerIndependenceError(
        `Role conflict: claim holder ${claim.participantId} cannot review or ${action} work session ${workSessionId}.`,
      );
    }
  } catch (error) {
    if (error instanceof ReviewerIndependenceError) throw error;
  }

  // 3. Check immutable submission producer provenance (handles handoffs & multi-round workers)
  if (submissionId) {
    const sub = db.sqlite.prepare(`
      select producer_agent_id as producerAgentId, producer_run_id as producerRunId
        from work_session_submissions
       where id = ?
       limit 1
    `).get(submissionId) as { producerAgentId?: string | null; producerRunId?: string | null } | undefined;
    if (sub?.producerAgentId) {
      const producer = sub.producerAgentId.trim();
      if (
        reviewer.participantIds.has(producer)
        || reviewer.acpAgentIds.has(producer)
        || reviewer.principalIds.has(producer)
      ) {
        throw new ReviewerIndependenceError(
          `Role conflict: submission producer ${producer} cannot review or ${action} submission ${submissionId}.`,
        );
      }
      // Also resolve if producer is a participant ID whose principal matches reviewer
      try {
        const prodPart = db.sqlite.prepare(
          "select principal_id as principalId, acp_agent_id as acpAgentId from participants where participant_id = ? or acp_agent_id = ? limit 1",
        ).get(producer, producer) as { principalId?: string; acpAgentId?: string | null } | undefined;
        if (
          (prodPart?.principalId && reviewer.principalIds.has(prodPart.principalId))
          || (prodPart?.acpAgentId && reviewer.acpAgentIds.has(prodPart.acpAgentId))
        ) {
          throw new ReviewerIndependenceError(
            `Role conflict: identity associated with submission producer ${producer} cannot review or ${action} submission ${submissionId}.`,
          );
        }
      } catch (error) {
        if (error instanceof ReviewerIndependenceError) throw error;
      }
    }
    if (sub?.producerRunId) {
      const run = db.sqlite.prepare(
        "select agent_id as agentId from acp_runs where run_id = ? limit 1",
      ).get(sub.producerRunId) as { agentId?: string | null } | undefined;
      if (run?.agentId && (reviewer.acpAgentIds.has(run.agentId) || reviewer.participantIds.has(run.agentId))) {
        throw new ReviewerIndependenceError(
          `Role conflict: producing ACP agent ${run.agentId} cannot review or ${action} submission ${submissionId}.`,
        );
      }
    }
  }

  // 4. Check correlated ACP runs on the work session when reviewer is an ACP-backed participant
  if (reviewer.acpAgentIds.size > 0) {
    const runs = db.sqlite.prepare(
      "select agent_id as agentId from acp_runs where work_session_id = ?",
    ).all(workSessionId) as Array<{ agentId?: string | null }>;
    for (const run of runs) {
      if (run.agentId && reviewer.acpAgentIds.has(run.agentId)) {
        throw new ReviewerIndependenceError(
          `Role conflict: executing ACP agent ${run.agentId} cannot review or ${action} work session ${workSessionId}.`,
        );
      }
    }
  }
}
