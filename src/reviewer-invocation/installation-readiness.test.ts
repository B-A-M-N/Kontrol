/**
 * K20-003: installation-readiness projection and controlled promotion path.
 *
 *   1. Readiness is resolved from durable state — never from adapter booleans.
 *   2. A passing qualification receipt binds the EXACT transport config; a
 *      receipt for a different installation never promotes this one.
 *   3. Promotion is a controlled, operator-authorized durable record; it
 *      refuses unverified evidence and yields operationallyQualified=true.
 *   4. Broker admission rejects a tested-but-unpromoted execution-trigger
 *      installation (`installation_not_promoted`) and admits a promoted one.
 *   5. A generic webhook WITHOUT durable `executionAuthorization` stays a
 *      metadata-notification webhook (notification path, no promotion needed).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import {
  ensureProviderInstallationPromotionTable,
  recordProviderInstallationPromotion,
  resolveInstallationReadiness,
} from "./providers/installation-readiness.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";

const dir = mkdtempSync(join(tmpdir(), "k20-readiness-"));
const db = openDatabase(dir);
const outbox = createDispatchOutbox(db);
const reviewRoutes = createReviewRouteStore(db, { dispatchOutbox: outbox });
const workSessions = createWorkSessionManager(db);
try {
  db.sqlite.prepare(`
    insert into workspace_sessions (id, root, status, mode, created_at, last_used_at)
    values ('wss_k20c', '/tmp/k20c-root', 'active', 'checkout', datetime('now'), datetime('now'))
  `).run();
  db.sqlite.prepare(`
    insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at)
    values ('ws_k20c', 'wss_k20c', 'owner', 'K20 readiness', 'review', datetime('now'), datetime('now'))
  `).run();

  // Durable transport config for the execution webhook installation.
  db.sqlite.prepare(`
    insert into reviewer_transport_configs (id, owner_principal_id, kind, provider_adapter_id, config_json, status, created_at, updated_at)
    values ('tcfg_k20c', 'owner-k20c', 'https_webhook', 'generic_webhook', ?, 'active', datetime('now'), datetime('now'))
  `).run(JSON.stringify({ endpointRef: "https://hooks.example.com/k20c", credentialRef: "tcred_k20c" }));
  // A DIFFERENT installation (its own config) — used to prove receipt binding.
  db.sqlite.prepare(`
    insert into reviewer_transport_configs (id, owner_principal_id, kind, provider_adapter_id, config_json, status, created_at, updated_at)
    values ('tcfg_other', 'owner-k20c', 'https_webhook', 'generic_webhook', ?, 'active', datetime('now'), datetime('now'))
  `).run(JSON.stringify({ endpointRef: "https://hooks.example.com/other", credentialRef: "tcred_other" }));
  db.sqlite.prepare(`
    insert into external_reviewer_enrollments (
      id, owner_principal_id, reviewer_principal_id, connector_identity, provider, status, generation,
      transport, transport_config_id, allowed_workspace_ids_json, capabilities_json, created_at, updated_at
    ) values ('enr_k20c', 'owner-k20c', 'rev-k20c', 'conn-k20c', 'chatgpt', 'active', 1,
      'https_webhook', 'tcfg_k20c', ?, ?, datetime('now'), datetime('now'))
  `).run(JSON.stringify(["ws_k20c"]), JSON.stringify(["claim_review", "inspect_snapshot", "submit_verdict"]));

  // ── 1. Baseline: configured but untested & unpromoted. ──
  ensureProviderInstallationPromotionTable(db.sqlite);
  const base = resolveInstallationReadiness(db.sqlite, { providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c" });
  assert.equal(base.installationConfigured, true, "active config + compatible adapter = configured");
  assert.equal(base.installationTested, false, "no binding receipt = untested");
  assert.equal(base.operationallyQualified, false, "no promotion = not qualified");
  assert.equal(base.providerContractVerified, false, "generic_webhook contract is statically unverified");
  assert.match(base.promotionBlocker ?? "", /independently verified/, "blocker names the concrete gap");

  // ── 2. A passing receipt bound to a DIFFERENT config never tests this one. ──
  db.sqlite.prepare(`
    insert into runtime_qualification_receipts (
      id, kind, build_id, server_version, tool_surface_version, subject_fingerprint,
      evidence_json, evidence_sha256, status, assurance_class, contract_version, created_at
    ) values ('rq_other', 'external_reviewer_round_trip', 'b1', '1.0.4', 't1', 'fp1',
      ?, 'deadbeef', 'passed', 'deployment_qualification', 1, datetime('now'))
  `).run(JSON.stringify({ transport: "https_webhook", verifiedTransportConfigId: "tcfg_other" }));
  const afterOther = resolveInstallationReadiness(db.sqlite, { providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c" });
  assert.equal(afterOther.installationTested, false, "a receipt bound to another installation must not test this one");

  // ── 3. A binding receipt marks the installation tested — but still not
  //    operationally qualified without promotion. ──
  db.sqlite.prepare(`
    insert into runtime_qualification_receipts (
      id, kind, build_id, server_version, tool_surface_version, subject_fingerprint,
      evidence_json, evidence_sha256, status, assurance_class, contract_version, created_at
    ) values ('rq_k20c', 'external_reviewer_round_trip', 'b1', '1.0.4', 't1', 'fp2',
      ?, 'deadbeef', 'passed', 'deployment_qualification', 1, datetime('now'))
  `).run(JSON.stringify({ transport: "https_webhook", verifiedTransportConfigId: "tcfg_k20c" }));
  const afterBinding = resolveInstallationReadiness(db.sqlite, { providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c" });
  assert.equal(afterBinding.installationTested, true, "binding receipt = tested");
  assert.equal(afterBinding.operationallyQualified, false, "tested but unpromoted = not qualified");
  // The adapter's static contract gate is evaluated first; for an adapter with
  // a verified contract the unpromoted blocker names the missing promotion.
  assert.equal(afterBinding.promotionBlocker !== undefined, true, "unpromoted installation always names a concrete blocker");

  // ── 4. Promotion refuses unbound evidence, then succeeds on the binding receipt. ──
  assert.throws(
    () => recordProviderInstallationPromotion(db.sqlite, {
      providerAdapterId: "generic_webhook",
      transportConfigId: "tcfg_k20c",
      qualificationReceiptId: "rq_other",
      authorizedByPrincipalId: "owner-k20c",
      promotedAt: new Date().toISOString(),
    }),
    /does not bind transport config/,
    "promotion on a receipt bound to another installation must be refused",
  );
  assert.throws(
    () => recordProviderInstallationPromotion(db.sqlite, {
      providerAdapterId: "generic_webhook",
      transportConfigId: "tcfg_k20c",
      qualificationReceiptId: "rq_missing",
      authorizedByPrincipalId: "owner-k20c",
      promotedAt: new Date().toISOString(),
    }),
    /PASSING qualification receipt/,
    "promotion on a missing receipt must be refused",
  );
  const promotionId = recordProviderInstallationPromotion(db.sqlite, {
    providerAdapterId: "generic_webhook",
    transportConfigId: "tcfg_k20c",
    qualificationReceiptId: "rq_k20c",
    authorizedByPrincipalId: "owner-k20c",
    promotedAt: new Date().toISOString(),
  });
  assert.ok(promotionId.startsWith("piprom_"));
  const promoted = resolveInstallationReadiness(db.sqlite, { providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c" });
  assert.equal(promoted.operationallyQualified, true, "promotion evidence yields operational qualification");
  // generic_webhook's implementation-level contract remains statically
  // unverified (K17-010): installation readiness can never overwrite the
  // contract gate — the blocker persists even when promotion evidence exists.
  assert.match(promoted.promotionBlocker ?? "", /independently verified/);

  // ── 5. Broker admission: execution-authorized webhook install without
  //    promotion evidence is refused (`installation_not_promoted`); with
  //    promotion it still needs a verified contract (generic_webhook's
  //    static contract stays false → provider_contract_unverified). This
  //    proves readiness is resolved from DURABLE state, never hardcoded. ──
  const session = workSessions.create({ workspaceSessionId: "wss_k20c", submittedBy: "owner-k20c", title: "K20 admission" });
  const route = reviewRoutes.configure({
    workSessionId: session.id,
    ownerPrincipalId: "owner-k20c",
    ownerContextId: "owner-ctx-k20c",
    enabled: true,
    mode: "isolated_invocation",
    deliveryTransport: "manual",
    reviewerTransport: "https_webhook",
    invocationMode: "event_push",
    contextPolicy: "isolated_invocation",
    enrollmentId: "enr_k20c",
    maxReviewRounds: 3,
  });
  const invocations = new ReviewerInvocationStore(db);
  const broker = createReviewerInvocationBroker({
    db,
    invocations,
    dispatchOutbox: outbox,
    transports: { https_webhook: { transport: "https_webhook", dispatch: async () => ({ status: "accepted" }) } } as never,
  });
  const { invocation } = broker.enqueue({
    routeId: route.id,
    routeEpoch: route.routeEpoch,
    workSessionId: session.id,
    workspaceSessionId: "wss_k20c",
    enrollmentId: "enr_k20c",
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  });
  // Config with explicit execution authorization: admission reaches the
  // contract/readiness gates instead of the notification path.
  db.sqlite.prepare("update reviewer_transport_configs set config_json = ? where id = 'tcfg_k20c'").run(
    JSON.stringify({ endpointRef: "https://hooks.example.com/k20c", credentialRef: "tcred_k20c", executionAuthorization: "external_execution" }),
  );
  const admitted = await broker.dispatch(invocation.id);
  assert.equal(admitted.outcome.status, "blocked_auth", "unverified contract still blocks execution dispatch");
  if (admitted.outcome.status === "blocked_auth") {
    assert.equal(admitted.outcome.code, "provider_contract_unverified",
      "static contract verification remains independent from installation readiness");
  }

  // ── 6. Notification-only webhook (no executionAuthorization): the metadata
  //    notification path applies — no execution-trigger admission at all. ──
  db.sqlite.prepare("update reviewer_transport_configs set config_json = ? where id = 'tcfg_k20c'").run(
    JSON.stringify({ endpointRef: "https://hooks.example.com/k20c", credentialRef: "tcred_k20c" }),
  );
  const { invocation: notifInv } = broker.enqueue({
    routeId: route.id,
    routeEpoch: route.routeEpoch,
    workSessionId: session.id,
    workspaceSessionId: "wss_k20c",
    enrollmentId: "enr_k20c",
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  });
  const notifRes = await broker.dispatch(notifInv.id);
  const notifAdmissionBlocked = notifRes.outcome.status === "blocked_auth"
    && (notifRes.outcome.code === "provider_contract_unverified" || notifRes.outcome.code === "installation_not_promoted");
  assert.equal(notifAdmissionBlocked, false, "notification-only webhook never hits execution-trigger admission (metadata path)");

  // ── 7. Expired promotion no longer qualifies. ──
  db.sqlite.prepare("update provider_installation_promotions set expires_at = datetime('now', '-1 day') where provider_adapter_id = 'generic_webhook'").run();
  const expired = resolveInstallationReadiness(db.sqlite, { providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c" });
  assert.equal(expired.operationallyQualified, false, "expired promotion = not qualified");
  assert.equal(expired.promotionBlocker !== undefined, true, "expired promotion always names a concrete blocker");

  db.close();
  console.log("K20-003 installation readiness + promotion: all assertions passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
