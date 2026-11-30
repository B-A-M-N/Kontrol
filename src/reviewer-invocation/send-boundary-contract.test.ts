/**
 * T-004 — dispatch send-boundary contract fault injection:
 * 1. A faulty push adapter that returns `accepted` WITHOUT calling
 *    revalidateAuthority must be rejected by the broker: the dispatch attempt
 *    completes as FAILED (send_boundary_not_crossed) — never accepted — and
 *    the invocation is NOT projected as dispatched/accepted.
 * 2. A conforming push adapter that calls revalidateAuthority and gets
 *    accepted still works (control case, boundary crossed).
 * 3. A pull transport (scheduled_pull) is exempt: no send boundary required.
 *
 * Run: npx tsx src/reviewer-invocation/send-boundary-contract.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { openDatabase } from "../db/client.js";
import { createEventStore } from "../event-log.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { loadConfig } from "../config.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { createScheduledPullTransport, ReviewerTransportConfigRegistry } from "./transports.js";
import type { ReviewerTransportAdapter, TransportDispatchOutcome, TransportDispatchContext } from "./transports.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-boundary-t004-"));
const db = openDatabase(join(dir, "t004.db"));
const eventStore = createEventStore(db);

try {
  const repoDir = join(dir, "repo");
  const gitId = resolveTestGitIdentity();
  mkdirSync(repoDir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", gitId.email);
  git("config", "user.name", gitId.name);
  writeFileSync(join(repoDir, "app.ts"), "export {};\n");
  git("add", "app.ts");
  git("commit", "-m", "init");

  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: dir,
    KONTROL_STATE_DIR: dir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "t004-rev-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "t004-owner-token",
  });
  const workspaceStore = new SqliteWorkspaceStore(db);
  const workspaces = new WorkspaceRegistry(config, workspaceStore);
  const ws = (await workspaces.openWorkspace(repoDir)).workspace;
  const workSessions = createWorkSessionManager(db);
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const invocations = new ReviewerInvocationStore(db);
  const routes = createReviewRouteStore(db);

  const enr = enrollments.create({
    ownerPrincipalId: "owner-t004",
    reviewerPrincipalId: "rev-t004",
    connectorIdentity: "boundary-adapter",
    provider: "chatgpt",
    allowedWorkspaceIds: [ws.id],
    transport: "https_webhook",
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });
  // Webhook enrollments require an active transport config.
  // K19-003: this fixture tests the TRANSPORT send boundary with a deliberately
  // faulty adapter — the adapter code exists but the generic_webhook
  // execution contract is unverified, so the broker runs in controlled
  // qualification mode (the documented bypass) to reach the boundary checks.
  const t004Cfg = new ReviewerTransportConfigRegistry(db).register({
    ownerPrincipalId: "owner-t004",
    config: {
      kind: "https_webhook",
      providerAdapterId: "generic_webhook",
      endpointRef: "https://hooks.example.com/t004",
      credentialRef: "tcred_t004_wh",
    },
  });
  db.sqlite.prepare("update external_reviewer_enrollments set transport_config_id = ? where id = ?").run(t004Cfg.id, enr.id);
  const session = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-t004", title: "T004 boundary" });

  const configureRoute = () => routes.configure({
    workSessionId: session.id,
    ownerPrincipalId: "owner-t004",
    ownerContextId: "owner-ctx-t004",
    enabled: true,
    mode: "isolated_invocation",
    deliveryTransport: "manual",
    reviewerTransport: "https_webhook",
    invocationMode: "event_push",
    contextPolicy: "isolated_invocation",
    enrollmentId: enr.id,
    maxReviewRounds: 3,
  });

  // ── 1. Faulty adapter: accepted WITHOUT revalidateAuthority ──
  {
    const route = configureRoute();
    const faulty: ReviewerTransportAdapter = {
      transport: "https_webhook",
      async dispatch(_invocation, _context): Promise<TransportDispatchOutcome> {
        // NEVER calls context.revalidateAuthority — a send without canonical
        // authority. Returns accepted to fake a successful trigger.
        return { status: "accepted", receipt: { transport: "https_webhook", attemptedAt: new Date().toISOString(), detail: "fake acceptance" } };
      },
    };
    const broker = createReviewerInvocationBroker({
      db,
      invocations,
      transports: { https_webhook: faulty },
      qualificationMode: true,
    });
    const { invocation } = broker.enqueue({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      handoffId: `h_t004_faulty_${randomUUID()}`,
      workSessionId: session.id,
      workspaceSessionId: ws.id,
      enrollmentId: enr.id,
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    });
    const { outcome } = await broker.dispatch(invocation.id);
    assert.equal(outcome.status, "failed", `faulty adapter must be rejected, got ${outcome.status}`);
    assert.match(outcome.reason, /send boundary/i);
    const live = invocations.get(invocation.id);
    assert.notEqual(live?.state, "accepted", "the invocation must NOT be projected as accepted");
    assert.notEqual(live?.state, "dispatched", "the invocation must NOT be projected as dispatched");
    const attempt = db.sqlite.prepare(
      "select state, error_code as errorCode from reviewer_dispatch_attempts where invocation_id = ? order by rowid desc limit 1",
    ).get(invocation.id) as { state: string; errorCode: string } | undefined;
    assert.equal(attempt?.state, "failed", "the dispatch attempt completes as failed, never accepted");
    assert.equal(attempt?.errorCode, "send_boundary_not_crossed");
  }

  // ── 2. Conforming adapter control: accepted WITH boundary crossed ──
  {
    const route = configureRoute();
    let revalidateCalled = false;
    const conforming: ReviewerTransportAdapter = {
      transport: "https_webhook",
      async dispatch(_invocation, context?: TransportDispatchContext): Promise<TransportDispatchOutcome> {
        const check = context?.revalidateAuthority?.();
        if (check && !check.ok) return { status: "blocked_auth", code: check.code, reason: check.reason };
        revalidateCalled = true;
        return { status: "accepted", receipt: { transport: "https_webhook", attemptedAt: new Date().toISOString(), detail: "genuine acceptance" } };
      },
    };
    const broker = createReviewerInvocationBroker({
      db,
      invocations,
      transports: { https_webhook: conforming },
      qualificationMode: true,
    });
    const { invocation } = broker.enqueue({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      handoffId: `h_t004_conform_${randomUUID()}`,
      workSessionId: session.id,
      workspaceSessionId: ws.id,
      enrollmentId: enr.id,
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    });
    const { outcome } = await broker.dispatch(invocation.id);
    assert.ok(revalidateCalled, "the conforming adapter calls revalidateAuthority");
    assert.equal(outcome.status, "accepted", `conforming dispatch is accepted: ${JSON.stringify(outcome)}`);
    const live = invocations.get(invocation.id);
    assert.equal(live?.state, "accepted", "the conforming invocation is projected as accepted");
    const attempt = db.sqlite.prepare(
      "select state from reviewer_dispatch_attempts where invocation_id = ? order by rowid desc limit 1",
    ).get(invocation.id) as { state: string } | undefined;
    assert.equal(attempt?.state, "accepted");
  }

  // ── 3. Pull transport exemption: no send boundary required ──
  {
    const pullEnr = enrollments.create({
      ownerPrincipalId: "owner-t004",
      reviewerPrincipalId: "rev-pull-t004",
      connectorIdentity: "pull-t004",
      provider: "chatgpt",
      allowedWorkspaceIds: [ws.id],
      transport: "scheduled_pull",
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const pullRoute = routes.configure({
      workSessionId: session.id,
      ownerPrincipalId: "owner-t004",
      ownerContextId: "owner-ctx-t004",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: pullEnr.id,
      maxReviewRounds: 3,
      // K17-016: the session already holds an ACCEPTED invocation from the
      // conforming-adapter scenario above; in-flight replacement now requires
      // an explicit operator-authorized takeover recording its disposition.
      operatorTakeover: {
        disposition: "test scenario: prior accepted invocation superseded by the scheduled-pull control",
        authorizedByPrincipalId: "owner-t004",
      },
    });
    const broker = createReviewerInvocationBroker({
      db,
      invocations,
      transports: { scheduled_pull: createScheduledPullTransport() },
    });
    const { invocation } = broker.enqueue({
      routeId: pullRoute.id,
      routeEpoch: pullRoute.routeEpoch,
      handoffId: `h_t004_pull_${randomUUID()}`,
      workSessionId: session.id,
      workspaceSessionId: ws.id,
      enrollmentId: pullEnr.id,
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    });
    const { outcome } = await broker.dispatch(invocation.id);
    assert.equal(outcome.status, "no_op_pull", "pull availability requires no send boundary");
  }

  console.log("send-boundary-contract.test.ts: all assertions passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
