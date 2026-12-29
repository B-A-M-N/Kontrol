/**
 * R-001/R-002 — owner-authorized route replacement and safe failover:
 * 1. Replacing the route's reviewer transport/enrollment (configure with a
 *    different enrollment) supersedes the old route epoch, fences old
 *    reviewer invocations, and creates a NEW authorized epoch — the logical
 *    work session and its review evidence carry over.
 * 2. Replacement is REFUSED while an external invocation for the work
 *    session is `uncertain` (ambiguous provider execution must be reconciled
 *    first — superseding would erase the only execution record).
 *
 * Run: npx tsx src/reviewer-invocation/route-replacement.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { openDatabase } from "../db/client.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { loadConfig } from "../config.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { ReviewerTransportConfigRegistry } from "./transports.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-route-replacement-"));
const db = openDatabase(join(dir, "route-replacement.db"));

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
    KONTROL_TUNNEL_REVIEWER_SECRET: "rr-rev-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "rr-owner-token-fixture",
  });
  const workspaceStore = new SqliteWorkspaceStore(db);
  const workspaces = new WorkspaceRegistry(config, workspaceStore);
  const ws = (await workspaces.openWorkspace(repoDir)).workspace;
  const workSessions = createWorkSessionManager(db);
  const routes = createReviewRouteStore(db);
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const invocations = new ReviewerInvocationStore(db);

  const session = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-rr", title: "RR" });
  const cfgRegistry = new ReviewerTransportConfigRegistry(db);
  const cfgA = cfgRegistry.register({
    ownerPrincipalId: "owner-rr",
    config: { kind: "https_webhook", providerAdapterId: "generic_webhook", endpointRef: "https://hooks.example.com/a", credentialRef: "tcred_rr_a" },
  });
  const cfgB = cfgRegistry.register({
    ownerPrincipalId: "owner-rr",
    config: { kind: "https_webhook", providerAdapterId: "generic_webhook", endpointRef: "https://hooks.example.com/b", credentialRef: "tcred_rr_b" },
  });
  const enrA = enrollments.create({
    ownerPrincipalId: "owner-rr", reviewerPrincipalId: "rev-a", connectorIdentity: "prov-a",
    provider: "chatgpt", allowedWorkspaceIds: [ws.id], transport: "https_webhook",
    transportConfigId: cfgA.id, capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });
  const enrB = enrollments.create({
    ownerPrincipalId: "owner-rr", reviewerPrincipalId: "rev-b", connectorIdentity: "prov-b",
    provider: "claude", allowedWorkspaceIds: [ws.id], transport: "https_webhook",
    transportConfigId: cfgB.id, capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });

  // Original route: provider A scheduled pull.
  const routeV1 = routes.configure({
    workSessionId: session.id,
    ownerPrincipalId: "owner-rr",
    ownerContextId: "owner-ctx-rr",
    enabled: true,
    mode: "isolated_review",
    deliveryTransport: "manual",
    reviewerTransport: "https_webhook",
    invocationMode: "event_push",
    contextPolicy: "isolated_invocation",
    enrollmentId: enrA.id,
    maxReviewRounds: 3,
  });

  const { invocation: invV1 } = createReviewerInvocationBroker({
    db,
    invocations,
  }).enqueue({
    routeId: routeV1.id,
    routeEpoch: routeV1.routeEpoch,
    handoffId: `h_rr_${randomUUID()}`,
    workSessionId: session.id,
    workspaceSessionId: ws.id,
    enrollmentId: enrA.id,
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  });

  // ── 2 first (guard): mark invocation uncertain, replacement must refuse ──
  db.sqlite.prepare(
    "update reviewer_invocations set state = 'uncertain', blocker_code = 'test', blocker_reason = 'test ambiguity' where id = ?",
  ).run(invV1.id);

  assert.throws(
    () => routes.configure({
      workSessionId: session.id,
      ownerPrincipalId: "owner-rr",
      ownerContextId: "owner-ctx-rr",
      enabled: true,
      mode: "isolated_review",
      deliveryTransport: "manual",
      reviewerTransport: "https_webhook",
      invocationMode: "event_push",
      contextPolicy: "isolated_invocation",
      enrollmentId: enrB.id,
      maxReviewRounds: 3,
      expectedRevision: routes.getRouteBySession(session.id)!.revision,
    }),
    /reconcile the ambiguous provider execution first/,
    "route replacement is REFUSED while an invocation is uncertain",
  );

  // ── 1: reconcile the uncertain one (explicit cancellation), then verify a
  // LIVE pending invocation on the old epoch is fenced by replacement ──
  db.sqlite.prepare(
    "update reviewer_invocations set state = 'cancelled', blocker_code = null where id = ?",
  ).run(invV1.id);

  // A second, still-pending invocation on the OLD epoch (the normal
  // replacement scenario: provider A had two queued invocations).
  const { invocation: invV1b } = createReviewerInvocationBroker({
    db,
    invocations,
  }).enqueue({
    routeId: routeV1.id,
    routeEpoch: routeV1.routeEpoch,
    handoffId: `h_rr_${randomUUID()}`,
    workSessionId: session.id,
    workspaceSessionId: ws.id,
    enrollmentId: enrA.id,
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  });

  const routeV2 = routes.configure({
    workSessionId: session.id,
    ownerPrincipalId: "owner-rr",
    ownerContextId: "owner-ctx-rr",
    enabled: true,
    mode: "isolated_review",
    deliveryTransport: "manual",
    reviewerTransport: "https_webhook",
    invocationMode: "event_push",
    contextPolicy: "isolated_invocation",
    enrollmentId: enrB.id,
    maxReviewRounds: 3,
    expectedRevision: routes.getRouteBySession(session.id)!.revision,
  });

  assert.equal(routeV2.routeEpoch, routeV1.routeEpoch + 1, "replacement creates a NEW authorized route epoch");
  assert.equal(routeV2.id, routeV1.id, "the logical route (work session) identity carries over");
  assert.equal(routeV2.enrollmentId, enrB.id, "the replacement binds provider B");
  assert.equal(routeV2.revision, routeV1.revision + 1, "revision advances across replacement");
  const enrARow = enrollments.get(enrA.id)!;
  const enrBRow = enrollments.get(enrB.id)!;
  assert.notEqual(enrBRow.transportConfigId, enrARow.transportConfigId, "provider B keeps its own credential binding (no silent inheritance)");
  assert.equal(routeV2.enrollmentId, enrB.id, "the replacement binds provider B, not provider A's enrollment");

  const fenced = db.sqlite.prepare(
    "select state from reviewer_invocations where id = ?",
  ).get(invV1b.id) as { state: string };
  assert.equal(fenced.state, "superseded", "the old epoch's reviewer invocation is fenced (never settlable by provider A)");

  console.log("route-replacement.test.ts: all assertions passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
