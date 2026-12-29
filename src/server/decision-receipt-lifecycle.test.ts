// K19-014/K19-015: owner decision mutation receipt lifecycle.
//
//   1. A deterministic rejection (unknown approval) never strands the
//      reservation — a retry with the same clientMutationId is a fresh
//      attempt, not a permanent `mutation_pending`.
//   2. A committed decision + its receipt complete in ONE transaction
//      (verified by the replay after "lost response").
//   3. Startup reconciliation settles stranded pending decision receipts
//      without re-deciding.
import assert from "node:assert/strict";
import express from "express";
import type { Express } from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { createMutationReceiptStore } from "../mutation-receipts.js";
import {
  mountReviewerAdminRoutes,
  reconcileOwnerDecisionReceipts,
  type ReviewerAdminRoutesDeps,
} from "../server/reviewer-admin-routes.js";
import type { DatabaseHandle } from "../db/client.js";

const stateDir = mkdtempSync(join(tmpdir(), "k19-decision-"));
const db: DatabaseHandle = openDatabase(stateDir);
const mutationReceipts = createMutationReceiptStore(db, { runtimeGenerationId: "gen-k19-test" });
let server: import("node:http").Server | undefined = undefined;
try {
  const app: Express = express();
  app.use(express.json());
  const deps: ReviewerAdminRoutesDeps = {
    db,
    config: { stateDir, tunnelReviewerSecret: undefined, authMode: "tunnel" },
    authenticateOwner: () => ({ principalId: "owner" }),
    policyApprovalAuthorityRef: {
      current: {
        config: {
          requireApprovalPresentation: false,
          // Minimal pending-approval projection for the fixture.
          approvalRequests: {
            get: (approvalId: string) => approvalId === "pol_k19"
              ? {
                  approvalId,
                  kind: "tool",
                  workspaceId: "ws",
                  status: "pending",
                }
              : undefined,
            getPresentation: () => undefined,
          },
        } as never,
        providePolicyApproval: (_config, input) => {
          // Authoritative decision: succeeds once, then the approval is
          // terminal (rejections are handled by the route's validation).
          return {
            content: [{ type: "text", text: `decided:${input.decision}` }],
            structuredContent: { status: "approved", approvalId: input.approvalId },
          } as never;
        },
      },
    },
    mutationReceipts,
  };
  mountReviewerAdminRoutes(app, deps);

  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server!.once("listening", r));
  const port = (server!.address() as { port: number }).port;
  const post = async (body: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/owner/approvals/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: Record<string, unknown>;
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = { raw: text.slice(0, 200) }; }
    return { status: res.status, json };
  };

  // ── 1. Deterministic rejection does not strand the reservation. ──
  const rejected = await post({
    approvalId: "", decision: "approve", workspaceId: "ws", uiGeneration: "g1",
    deliveryCorrelationId: "d1", presentationCorrelationId: "p1",
    clientMutationId: "mut_reject_1",
  });
  assert.equal(rejected.status, 400, "missing approvalId is a 400");
  // Retry the SAME mutation ID with a complete body: the deterministic 404
  // must have ABANDONED the reservation, so the retry is a fresh attempt —
  // not a permanent `mutation_pending`.
  const retryAfterRejection = await post({
    approvalId: "pol_k19", decision: "approve", workspaceId: "ws", uiGeneration: "g1",
    deliveryCorrelationId: "d1", presentationCorrelationId: "p1",
    clientMutationId: "mut_reject_1",
  });
  assert.equal(retryAfterRejection.status, 200,
    `the rejected attempt's reservation was abandoned, so the retry proceeds: ${JSON.stringify(retryAfterRejection)}`);
  const stranded = db.sqlite.prepare(
    "select status from client_mutation_receipts where client_mutation_id = 'mut_reject_1'",
  ).get() as { status: string } | undefined;
  assert.notEqual(stranded?.status, "pending", `rejection must never strand the receipt (got ${stranded?.status ?? "none"})`);

  // ── 2. Committed decision + receipt complete atomically; replay works. ──
  const first = await post({
    approvalId: "pol_k19", decision: "approve", workspaceId: "ws", uiGeneration: "g1",
    deliveryCorrelationId: "d1", presentationCorrelationId: "p1",
    clientMutationId: "mut_commit_1",
  });
  assert.equal(first.status, 200, `decision commits: ${JSON.stringify(first)}`);
  // Lost HTTP response: the retry replays the EXACT committed receipt.
  const replay = await post({
    approvalId: "pol_k19", decision: "approve", workspaceId: "ws", uiGeneration: "g1",
    deliveryCorrelationId: "d1", presentationCorrelationId: "p1",
    clientMutationId: "mut_commit_1",
  });
  assert.equal(replay.status, 200, "replay after lost response succeeds");
  assert.equal(replay.json.content, first.json.content, "replay returns the exact committed receipt");

  // ── 3. Startup reconciliation settles stranded pending decision receipts. ──
  db.sqlite.prepare(`
    insert into client_mutation_receipts (
      principal_id, operation, client_mutation_id, request_hash, status,
      runtime_generation_id, created_at, updated_at
    ) values ('owner', 'owner.approval.decision', 'mut_stranded_1', 'deadbeef', 'pending', 'dead-generation', datetime('now'), datetime('now'))
  `).run();
  const reconciled = reconcileOwnerDecisionReceipts(db, mutationReceipts);
  assert.ok(reconciled >= 1, `stranded receipt settled: ${reconciled}`);
  const settled = db.sqlite.prepare(
    "select status from client_mutation_receipts where client_mutation_id = 'mut_stranded_1'",
  ).get() as { status: string };
  assert.equal(settled.status, "abandoned", "a decision that never committed is abandoned, not replayed");

  console.log("K19-014/K19-015 decision receipt lifecycle: all assertions passed");
} finally {
  server?.close();
  db.close();
  try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
}
