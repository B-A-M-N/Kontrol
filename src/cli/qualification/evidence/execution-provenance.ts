/**
 * Independent durable execution & feedback provenance verifier for
 * `kontrol qualify reviewed-task` (Section 8).
 */
import { openDatabase } from "../../../db/client.js";

export interface ReviewedTaskExecutionProvenance {
  logicalRunId: string;
  attemptIdentities: Array<Record<string, unknown>>;
  submission1Files: string[];
  submission2Files: string[];
  observedVerdicts: string[];
}

export function verifyReviewedTaskExecutionProvenance(input: {
  stateDir: string;
  workSessionId: string;
  agentId: string;
  firstSubmissionId: string;
  secondSubmissionId: string;
}): ReviewedTaskExecutionProvenance {
  const dbVerify = openDatabase(input.stateDir);
  try {
    const runRows = dbVerify.sqlite.prepare(
      "select run_id, attempt_number, agent_id from acp_runs where work_session_id = ? order by created_at asc",
    ).all(input.workSessionId) as Array<{ run_id: string; attempt_number: number; agent_id?: string | null }>;
    if (runRows.length !== 1 || !runRows[0]?.run_id) {
      throw new Error(`Expected exactly 1 logical acp_runs row for ${input.workSessionId}, found ${runRows.length}`);
    }
    const logicalRunId = runRows[0].run_id;
    const attempts = dbVerify.sqlite.prepare(
      "select attempt_number, agent_id, dispatch_idempotency_key, execution_identity_sha256, execution_identity_source, status from acp_run_dispatch_attempts where run_id = ? order by attempt_number asc",
    ).all(logicalRunId) as Array<{
      attempt_number: number;
      agent_id?: string | null;
      dispatch_idempotency_key: string;
      execution_identity_sha256?: string | null;
      execution_identity_source?: string | null;
      status: string;
    }>;
    if (
      attempts.length !== 2
      || attempts[0]?.attempt_number !== 1
      || attempts[1]?.attempt_number !== 2
      || attempts[0]?.agent_id !== input.agentId
      || attempts[1]?.agent_id !== input.agentId
    ) {
      throw new Error(`Expected 2 dispatch attempts (1 and 2) on ${input.agentId}, got ${JSON.stringify(attempts)}`);
    }
    const attemptIdentities = attempts.map((a) => ({
      attemptNumber: a.attempt_number,
      agentId: a.agent_id,
      dispatchIdempotencyKey: a.dispatch_idempotency_key,
      executionIdentitySha256: a.execution_identity_sha256,
      executionIdentitySource: a.execution_identity_source,
      status: a.status,
    }));

    const subs = dbVerify.sqlite.prepare(
      "select id, submission_number, producer_run_id, producer_attempt_number, producer_agent_id, files_json from work_session_submissions where work_session_id = ? order by submission_number asc",
    ).all(input.workSessionId) as Array<{
      id: string;
      submission_number: number;
      producer_run_id?: string | null;
      producer_attempt_number?: number | null;
      producer_agent_id?: string | null;
      files_json?: string | null;
    }>;
    const s1 = subs.find((s) => s.submission_number === 1);
    const s2 = subs.find((s) => s.submission_number === 2);
    if (
      !s1 || !s2
      || s1.producer_run_id !== logicalRunId
      || s2.producer_run_id !== logicalRunId
      || s1.producer_attempt_number !== 1
      || s2.producer_attempt_number !== 2
      || s1.producer_agent_id !== input.agentId
      || s2.producer_agent_id !== input.agentId
    ) {
      throw new Error(`Submission producer provenance mismatch: ${JSON.stringify(subs)}`);
    }
    const extractPaths = (filesJson?: string | null): string[] => {
      if (!filesJson) return [];
      const parsed = JSON.parse(filesJson) as Array<{ path?: string } | string>;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((item) => (typeof item === "string" ? item : typeof item?.path === "string" ? item.path : ""))
        .filter(Boolean);
    };
    const submission1Files = extractPaths(s1.files_json);
    const submission2Files = extractPaths(s2.files_json);
    if (submission1Files.length !== 0) {
      throw new Error(`Expected submission #1 to touch 0 files, got ${JSON.stringify(submission1Files)}`);
    }
    if (submission2Files.length !== 1 || submission2Files[0] !== "math.js") {
      throw new Error(`Expected submission #2 to modify only ["math.js"], got ${JSON.stringify(submission2Files)}`);
    }

    const feedbackRows = dbVerify.sqlite.prepare(
      "select submission_id as submissionId, verdict from work_session_feedback where work_session_id = ? order by created_at asc",
    ).all(input.workSessionId) as Array<{ submissionId: string; verdict: string }>;
    const fb1 = feedbackRows.find((r) => r.submissionId === input.firstSubmissionId);
    const fb2 = feedbackRows.find((r) => r.submissionId === input.secondSubmissionId);
    if (!fb1 || fb1.verdict !== "changes_requested" || !fb2 || fb2.verdict !== "approve") {
      throw new Error(
        `Expected durable feedback verdicts [changes_requested for ${input.firstSubmissionId}, approve for ${input.secondSubmissionId}], observed ${JSON.stringify(feedbackRows)}`,
      );
    }

    return {
      logicalRunId,
      attemptIdentities,
      submission1Files,
      submission2Files,
      observedVerdicts: [fb1.verdict, fb2.verdict],
    };
  } finally {
    dbVerify.close();
  }
}
