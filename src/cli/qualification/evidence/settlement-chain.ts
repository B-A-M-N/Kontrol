/**
 * Shared settlement commit polling (with K-004 immediate browser blocker
 * classification) and two-round settlement consistency verification (Section 8).
 */
import { openDatabase } from "../../../db/client.js";
import type { QualificationProgressReporter } from "../../qualification-progress.js";
import { sleep } from "../context.js";
import { classifyBrowserTurnBlocker } from "../lifecycle.js";

export async function waitForSettlementCommitCount(input: {
  stateDir: string;
  workspaceId: string;
  workSessionId: string;
  reviewRouteId?: string;
  provider: string;
  settlementMode: "reviewer_only" | "delivery_scoped_client";
  expectedCount: number;
  timeoutMs: number;
  progress: QualificationProgressReporter;
}): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + input.timeoutMs;
  input.progress.emit("browser_delivery", "started", `Waiting for WebUI browser delivery + settlement commit #${input.expectedCount}`, {
    workspaceId: input.workspaceId,
    workSessionId: input.workSessionId,
    ...(input.reviewRouteId ? { routeId: input.reviewRouteId } : {}),
    provider: input.provider,
    settlementMode: input.settlementMode,
  });
  while (Date.now() < deadline) {
    const dbCheck = openDatabase(input.stateDir);
    try {
      const rows = dbCheck.sqlite.prepare(`
        select delivery_id as deliveryId, protocol, authority_kind as authorityKind,
               principal_id as principalId, connector_identity as connectorIdentity,
               provider, settlement_mode as settlementMode, outcome_id as outcomeId,
               committed_at as committedAt
          from delivery_settlement_commits
         where work_session_id = ?
           and protocol = 'kontrol.review-browser-prompt.v1'
         order by committed_at asc
      `).all(input.workSessionId) as Array<Record<string, unknown>>;
      if (rows.length >= input.expectedCount) {
        const latest = rows[input.expectedCount - 1]!;
        input.progress.emit("settlement", "ok", `Committed WebUI settlement #${input.expectedCount}`, {
          workspaceId: input.workspaceId,
          workSessionId: input.workSessionId,
          deliveryId: String(latest.deliveryId ?? ""),
          settlementCommitId: String(latest.outcomeId ?? latest.deliveryId ?? ""),
          principalId: String(latest.principalId ?? ""),
          ...(typeof latest.connectorIdentity === "string" ? { connectorIdentity: latest.connectorIdentity } : {}),
        });
        return rows;
      }
      const latestTurn = input.reviewRouteId
        ? (dbCheck.sqlite.prepare(`
            select t.id, t.state, t.error_code as errorCode,
                   t.delivery_phase as deliveryPhase, t.draft_present as draftPresent
              from review_browser_turns t
              join review_threads rt on rt.id = t.review_thread_id
             where rt.route_id = ?
             order by t.created_at desc
             limit 1
          `).get(input.reviewRouteId) as {
            id?: string;
            state?: string;
            errorCode?: string | null;
            deliveryPhase?: string | null;
            draftPresent?: number | null;
          } | undefined)
        : undefined;
      if (latestTurn) {
        const blocker = classifyBrowserTurnBlocker(latestTurn);
        if (blocker?.shouldAbortWait) {
          input.progress.emit(
            latestTurn.state === "blocked_auth" ? "browser_auth" : "blocked",
            "blocked",
            `[${blocker.category}] ${blocker.recoveryAction}`,
            {
              workspaceId: input.workspaceId,
              workSessionId: input.workSessionId,
              ...(latestTurn.id ? { deliveryId: latestTurn.id } : {}),
            },
          );
          throw new Error(`WebUI qualification blocked [${blocker.category}]: ${blocker.recoveryAction}`);
        }
      }
      const phase = latestTurn?.state && ["prompt_accepted", "model_generating", "generation_finished", "awaiting_feedback"].includes(latestTurn.state)
        ? "settlement"
        : "browser_delivery";
      input.progress.emit(
        phase,
        "waiting",
        latestTurn
          ? `Browser turn state=${latestTurn.state}${latestTurn.errorCode ? ` (${latestTurn.errorCode})` : ""}; awaiting settlement #${input.expectedCount}`
          : `Awaiting browser delivery dispatch for settlement #${input.expectedCount}`,
        {
          workspaceId: input.workspaceId,
          workSessionId: input.workSessionId,
          ...(latestTurn?.id ? { deliveryId: latestTurn.id } : {}),
        },
      );
    } finally {
      dbCheck.close();
    }
    await sleep(2_000);
  }
  throw new Error(`Timed out waiting for WebUI settlement commit #${input.expectedCount} on ${input.workSessionId}`);
}

export interface VerifiedTwoRoundSettlement {
  observedSettlementMode: "reviewer_only" | "delivery_scoped_client";
  observedSettlementPrincipal: string;
  observedConnectorIdentity?: string;
}

export function verifyTwoRoundSettlementCommits(
  firstSettlementCommit: Record<string, unknown> | undefined,
  secondSettlementCommit: Record<string, unknown> | undefined,
): VerifiedTwoRoundSettlement {
  if (!firstSettlementCommit || !secondSettlementCommit) {
    throw new Error("Browser-supervised qualification requires two distinct committed settlement rows.");
  }
  const p1 = String(firstSettlementCommit.principalId ?? "").trim();
  const p2 = String(secondSettlementCommit.principalId ?? "").trim();
  if (!p1 || !p2 || p1 !== p2) {
    throw new Error(`Settlement principals must be non-empty and identical across both rounds (round1="${p1}", round2="${p2}").`);
  }
  const m1 = String(firstSettlementCommit.settlementMode ?? "").trim();
  const m2 = String(secondSettlementCommit.settlementMode ?? "").trim();
  if (!m1 || !m2 || m1 !== m2) {
    throw new Error(`Settlement modes must match across both rounds (round1="${m1}", round2="${m2}").`);
  }
  const c1 = typeof firstSettlementCommit.connectorIdentity === "string" ? firstSettlementCommit.connectorIdentity.trim() : "";
  const c2 = typeof secondSettlementCommit.connectorIdentity === "string" ? secondSettlementCommit.connectorIdentity.trim() : "";
  if (c1 !== c2) {
    throw new Error(`Settlement connectorIdentity drifted across rounds (round1="${c1}", round2="${c2}").`);
  }
  const d1 = String(firstSettlementCommit.deliveryId ?? "").trim();
  const d2 = String(secondSettlementCommit.deliveryId ?? "").trim();
  if (!d1 || !d2 || d1 === d2) {
    throw new Error(`Browser-supervised qualification requires two distinct delivery IDs (round1="${d1}", round2="${d2}").`);
  }
  return {
    observedSettlementMode: m1 === "reviewer_only" ? "reviewer_only" : "delivery_scoped_client",
    observedSettlementPrincipal: p1,
    observedConnectorIdentity: c1 || undefined,
  };
}
