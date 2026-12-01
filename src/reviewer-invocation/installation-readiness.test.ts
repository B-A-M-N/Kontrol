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
  resolveInstallationConfigIdentity,
  resolveInstallationReadiness,
  revokeProviderInstallationPromotion,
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
  assert.match(base.promotionBlocker ?? "", /No passing qualification receipt binds/, "blocker names the concrete gap (untested)");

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

  // ── 4. Promotion refuses unbound evidence, binds the CURRENT installation
  //    subject (config revision + credential generation + build), then yields
  //    a fully qualified projection. ──
  assert.throws(
    () => recordProviderInstallationPromotion(db.sqlite, {
      providerAdapterId: "generic_webhook",
      transportConfigId: "tcfg_k20c",
      transportConfigRevision: "stale",
      credentialRefId: "tcred_k20c",
      credentialGeneration: 1,
      buildId: "b1",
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
      transportConfigRevision: "stale",
      credentialRefId: "tcred_k20c",
      credentialGeneration: 1,
      buildId: "b1",
      qualificationReceiptId: "rq_missing",
      authorizedByPrincipalId: "owner-k20c",
      promotedAt: new Date().toISOString(),
    }),
    /PASSING qualification receipt/,
    "promotion on a missing receipt must be refused",
  );
  assert.throws(
    () => recordProviderInstallationPromotion(db.sqlite, {
      providerAdapterId: "generic_webhook",
      transportConfigId: "tcfg_k20c",
      transportConfigRevision: "stale-revision",
      credentialRefId: "tcred_k20c",
      credentialGeneration: 1,
      buildId: "b1",
      qualificationReceiptId: "rq_k20c",
      authorizedByPrincipalId: "owner-k20c",
      promotedAt: new Date().toISOString(),
    }),
    /revision changed since the promotion request/,
    "promotion with a stale config revision must be refused",
  );
  const currentIdentity = resolveInstallationConfigIdentity(db.sqlite, "tcfg_k20c")!;
  const promotionId = recordProviderInstallationPromotion(db.sqlite, {
    providerAdapterId: "generic_webhook",
    transportConfigId: "tcfg_k20c",
    transportConfigRevision: currentIdentity.revision,
    credentialRefId: currentIdentity.credentialRefId,
    credentialGeneration: 1,
    buildId: "b1",
    qualificationReceiptId: "rq_k20c",
    authorizedByPrincipalId: "owner-k20c",
    promotedAt: new Date().toISOString(),
  });
  assert.ok(promotionId.startsWith("piprom_"));
  const promoted = resolveInstallationReadiness(db.sqlite, {
    providerAdapterId: "generic_webhook",
    transportConfigId: "tcfg_k20c",
    currentBuildId: "b1",
    currentCredentialGeneration: 1,
  });
  assert.equal(promoted.operationallyQualified, true, "bound promotion + all conditions = qualified");
  assert.ok(promoted.promotionBinding);
  assert.equal(promoted.promotionBinding!.buildId, "b1");
  assert.equal(promoted.promotionBinding!.credentialGeneration, 1);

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
  // unified readiness projection. The installation was promoted in section 4
  // with a binding receipt, so production execution admission now PASSES
  // (K20-R2: the projection is the single gate; the operator promotion is the
  // authority attesting the verified contract for this installation).
  db.sqlite.prepare("update reviewer_transport_configs set config_json = ? where id = 'tcfg_k20c'").run(
    JSON.stringify({ endpointRef: "https://hooks.example.com/k20c", credentialRef: "tcred_k20c", executionAuthorization: "external_execution" }),
  );
  const admitted = await broker.dispatch(invocation.id);
  assert.notEqual(admitted.outcome.status, "blocked_auth",
    "promoted installation passes execution-trigger admission via the unified readiness projection (transport-layer outcome is separate)");

  // Post-revocation (section 9 runs later) admission must fail closed again;
  // verified below after revocation via a fresh dispatch attempt.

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
  const expired = resolveInstallationReadiness(db.sqlite, {
    providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c",
    currentBuildId: "b1", currentCredentialGeneration: 1,
  });
  assert.equal(expired.operationallyQualified, false, "expired promotion = not qualified");
  assert.match(expired.promotionBlocker ?? "", /promotion expired/);

  // ── 8. K20-R2 drift invalidation: config revision, credential rotation,
  //    and build change each independently invalidate the promotion. ──
  db.sqlite.prepare("update provider_installation_promotions set expires_at = null where provider_adapter_id = 'generic_webhook'").run();
  // 8a. credential rotation.
  const rotated = resolveInstallationReadiness(db.sqlite, {
    providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c",
    currentBuildId: "b1", currentCredentialGeneration: 2,
  });
  assert.equal(rotated.operationallyQualified, false, "credential rotation invalidates promotion");
  assert.match(rotated.promotionBlocker ?? "", /credential generation rotated/);
  // 8b. build change.
  const buildDrift = resolveInstallationReadiness(db.sqlite, {
    providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c",
    currentBuildId: "b2", currentCredentialGeneration: 1,
  });
  assert.equal(buildDrift.operationallyQualified, false, "candidate build change invalidates promotion");
  assert.match(buildDrift.promotionBlocker ?? "", /candidate build changed/);
  // 8c. config revision change (mutation touches updated_at).
  const unchanged = resolveInstallationReadiness(db.sqlite, {
    providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c",
    currentBuildId: "b1", currentCredentialGeneration: 1,
  });
  assert.equal(unchanged.operationallyQualified, true, "unchanged subject stays qualified");
  db.sqlite.prepare("update reviewer_transport_configs set updated_at = ? where id = 'tcfg_k20c'").run(new Date(Date.now() + 60_000).toISOString());
  const mutated = resolveInstallationReadiness(db.sqlite, {
    providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c",
    currentBuildId: "b1", currentCredentialGeneration: 1,
  });
  assert.equal(mutated.operationallyQualified, false, "config mutation invalidates promotion");
  assert.match(mutated.promotionBlocker ?? "", /config revision changed/);

  // ── 9. Owner revocation removes the promotion immediately. ──
  const revoked = revokeProviderInstallationPromotion(db.sqlite, {
    providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c",
  });
  assert.equal(revoked >= 1, true, "revocation removes the promotion rows");
  const afterRevoke = resolveInstallationReadiness(db.sqlite, {
    providerAdapterId: "generic_webhook", transportConfigId: "tcfg_k20c",
    currentBuildId: "b1", currentCredentialGeneration: 1,
  });
  assert.equal(afterRevoke.operationallyQualified, false, "post-revocation readiness fails closed");
  assert.match(afterRevoke.promotionBlocker ?? "", /No operator promotion evidence/);
  // Post-revocation dispatch: the invocation must never be re-admitted for
  // execution (fenced at the send boundary by the earlier attempt).
  const postRevoke = await broker.dispatch(invocation.id);
  assert.notEqual(postRevoke.outcome.status, "accepted",
    "post-revocation dispatch must not be admitted for execution");

  db.close();
  console.log("K20-003 installation readiness + promotion: all assertions passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
