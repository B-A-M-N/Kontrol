import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/server-legacy/auth";
import { databasePath, openDatabase } from "./db/client.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { DCR_UNUSED_GRACE_SECONDS, MAX_OAUTH_CLIENTS, SqliteOAuthClientsStore, SqliteOAuthStore } from "./oauth-store.js";

const root = await mkdtemp(join(tmpdir(), "kontrol-oauth-test-"));
const oauthConfig = {
  ownerToken: "test-owner-token-that-is-long-enough",
  accessTokenTtlSeconds: 3600,
  refreshTokenTtlSeconds: 2592000,
  scopes: ["kontrol"],
  allowedRedirectHosts: ["chatgpt.com"],
  expiryScanIntervalMs: 30_000,
};
const mcpUrl = new URL("https://agent.example.com/mcp");
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";

try {
  await testDatabaseConfiguration(join(root, "database-configuration"));
  testPersistenceAndTokenHashing(join(root, "persistence"));
  testExpiredTokenCleanup(join(root, "expiration"));
  testTransactionalTokenRotation(join(root, "rotation"));
  await testProviderRestartRotationAndRevocation(join(root, "provider"));
} finally {
  await rm(root, { recursive: true, force: true });
}

async function testDatabaseConfiguration(stateDir: string): Promise<void> {
  const database = openDatabase(stateDir);
  try {
    assert.equal(database.sqlite.pragma("journal_mode", { simple: true }), "wal");
    assert.equal(database.sqlite.pragma("synchronous", { simple: true }), 1);
    assert.equal(database.sqlite.pragma("busy_timeout", { simple: true }), 5000);
    assert.equal(database.sqlite.pragma("foreign_keys", { simple: true }), 1);

    const migrations = database.sqlite
      .prepare("select version, name from kontrol_schema_migrations order by version")
      .all();
    assert.deepEqual(migrations, [
      { version: 1, name: "workspace-state" },
      { version: 2, name: "oauth-state" },
      { version: 3, name: "work-sessions" },
      { version: 4, name: "agent-registry" },
      { version: 5, name: "review-feedback-structured" },
      { version: 6, name: "event-log" },
      { version: 7, name: "continuations" },
      { version: 8, name: "agent-registry-role" },
      { version: 9, name: "continuation-claim" },
      { version: 10, name: "work-session-consumed-feedback" },
      { version: 11, name: "acp-runs-workflow" },
      { version: 12, name: "policy-approvals" },
      { version: 13, name: "dispatch-outbox" },
      { version: 14, name: "approval-requests" },
      { version: 15, name: "work-session-completion-policy" },
      { version: 16, name: "work-session-snapshot-binding" },
      { version: 17, name: "supervisor-mission-ledger" },
      { version: 18, name: "mission-scope-guard" },
      { version: 19, name: "workspace-leases" },
      { version: 20, name: "dispatch-outbox-logical-key" },
      { version: 21, name: "dispatch-outbox-failure-count" },
      { version: 22, name: "agent-messages" },
      { version: 23, name: "supervisor-runs" },
      { version: 24, name: "supervisor-run-pause" },
      { version: 25, name: "mission-completion-reports" },
      { version: 26, name: "supervisor-convergence-fingerprint" },
      { version: 27, name: "mission-criterion-dependencies" },
      { version: 28, name: "supervisor-run-deadline" },
      { version: 29, name: "feedback-completion-report-binding" },
      { version: 30, name: "verification-lease-identity" },
      { version: 31, name: "supervisor-lease-fencing" },
      { version: 32, name: "workspace-project-identity" },
      { version: 33, name: "approval-principal-and-expiry-index" },
      { version: 34, name: "feedback-session-created-index" },
      { version: 35, name: "mission-evidence-actor-principal" },
      { version: 36, name: "event-workspace-correlation" },
      { version: 37, name: "agent-registry-uniqueness" },
      { version: 38, name: "webhook-queue-claims" },
      { version: 39, name: "acp-run-agent-binding" },
      { version: 40, name: "supervisor-progress-policy" },
      { version: 41, name: "mission-verification-scheduling" },
      { version: 42, name: "semantic-finding-deduplication" },
      { version: 43, name: "mission-review-coverage-uncertainty" },
      { version: 44, name: "agent-per-agent-credential" },
      { version: 45, name: "submission-file-metadata" },
      { version: 46, name: "policy-approval-waiter-identity" },
      { version: 47, name: "policy-approval-live-waiter" },
      { version: 48, name: "policy-approval-operation-lifecycle" },
      { version: 49, name: "policy-approval-once-consumption" },
      { version: 50, name: "policy-approval-direct-reconnect-deadline" },
      { version: 51, name: "work-session-stable-chronology" },
      { version: 52, name: "client-mutation-receipts" },
      { version: 53, name: "backend-neutral-snapshot-identities" },
      { version: 54, name: "work-session-terminal-at" },
      { version: 55, name: "submission-checkpoint-coverage" },
      { version: 56, name: "work-session-owner-context" },
      { version: 57, name: "approval-owner-context" },
      { version: 58, name: "approval-direct-operation-hash" },
      { version: 59, name: "durable-telemetry-ingress" },
      { version: 60, name: "managed-worktree-retirement" },
      { version: 61, name: "telemetry-ingress-retention-index" },
      { version: 62, name: "mission-outcome-authority" },
      { version: 63, name: "canonical-snapshot-report-identity" },
      { version: 64, name: "mission-evidence-attempt-ordering" },
      { version: 65, name: "mission-evidence-mission-wide-attempt-ordering" },
      { version: 66, name: "mission-outcome-observations" },
      { version: 67, name: "scheduled-job-lifecycle" },
      { version: 68, name: "agent-reply-delivery" },
      { version: 69, name: "review-handoff-routing" },
      { version: 70, name: "dispatch-outbox-claim-fencing" },
      { version: 71, name: "supervisor-oscillation-fingerprints" },
      { version: 72, name: "review-route-session-uniqueness" },
      { version: 73, name: "scheduled-dispatch-fencing" },
      { version: 74, name: "scheduled-dispatch-outcome-separation" },
      { version: 75, name: "acp-dispatch-idempotency-lookup" },
      { version: 76, name: "scheduled-job-owner-cursors" },
      { version: 77, name: "scheduled-job-cancellation-state" },
      { version: 78, name: "scheduled-job-acp-attempt-identity" },
      { version: 79, name: "scheduled-job-immutable-reports" },
      { version: 80, name: "scheduled-job-execution-accounting" },
      { version: 81, name: "acp-run-scheduled-execution-mode" },
      { version: 82, name: "scheduled-job-result-ownership" },
      { version: 83, name: "scheduled-state-times-and-verification-single-flight" },
      { version: 84, name: "mcp-qualification-evidence" },
      { version: 85, name: "external-catalog-observations-and-associations" },
      { version: 86, name: "work-session-principal-identity" },
      { version: 87, name: "scheduled-job-publication-receipts" },
      { version: 88, name: "scheduled-job-reconcile-backoff" },
      { version: 89, name: "historical-schema-drift-repair" },
      { version: 90, name: "scheduled-dispatch-attempt-diagnostics" },
      { version: 91, name: "persistent-review-threads" },
      { version: 92, name: "review-handoff-claim-leases" },
      { version: 93, name: "browser-review-transport" },
      { version: 94, name: "review-browser-auth-state" },
      { version: 95, name: "authenticated-outcome-observation-receipts" },
      { version: 96, name: "review-browser-attempt-recovery-receipts" },
      { version: 97, name: "review-browser-generation-observations" },
      { version: 98, name: "scheduler-error-fingerprint-index" },
      { version: 99, name: "filesystem-snapshot-root-indexes" },
      { version: 100, name: "sqlite-peer-job-storage" },
      { version: 101, name: "durable-agent-pty-bindings" },
      { version: 102, name: "acp-run-exact-input-task" },
      { version: 103, name: "review-browser-binding-revision-fence" },
      { version: 104, name: "scheduled-job-peer-pull-target" },
      { version: 105, name: "durable-agent-reply-dispatch-ack" },
      { version: 106, name: "startup-recovery-selective-indexes" },
      { version: 107, name: "review-browser-durable-auth-ownership" },
      { version: 108, name: "review-browser-launch-diagnostics" },
      { version: 109, name: "workspace-goals" },
      { version: 110, name: "fail-closed-review-coverage-state" },
      { version: 111, name: "durable-review-mutation-provenance" },
      { version: 112, name: "redacted-approval-command-previews" },
      { version: 113, name: "continuation-action-permission-provenance" },
      { version: 114, name: "review-route-skill-provenance" },
      { version: 115, name: "review-browser-partial-observations" },
      { version: 116, name: "review-browser-terminal-outcome" },
      { version: 117, name: "review-mutation-reassessments" },
      { version: 118, name: "installation-binding" },
      { version: 119, name: "initial-dispatch-reservations" },
      { version: 120, name: "reviewer-context-capabilities-and-ownership-migrations" },
      { version: 121, name: "work-session-task-contract-and-report-delivery" },
      { version: 122, name: "work-session-audit-coverage" },
      { version: 123, name: "acp-report-delivery-ranges-and-ack" },
      { version: 124, name: "durable-approval-presentation-lifecycle" },
      { version: 125, name: "cloud-supervisor-decision-mode-and-decisions" },
      { version: 126, name: "webui-guarded-supervisor-and-fresh-browser-turns" },
      { version: 127, name: "supervisor-decision-input-delivery-receipts" },
      { version: 128, name: "webui-project-bindings-and-immutable-inputs" },
      { version: 129, name: "webui-project-binding-revision-and-tombstones" },
      { version: 130, name: "webui-project-turn-policy-and-route-purpose" },
      { version: 131, name: "runtime-qualification-receipts" },
      { version: 132, name: "agent-runtime-metadata" },
      { version: 133, name: "execution-identity-and-submission-producer" },
      { version: 134, name: "execution-identity-source" },
      { version: 135, name: "qualification-receipt-assurance-class" },
      { version: 136, name: "corrective-qualification-receipt-assurance" },
      { version: 137, name: "review-browser-provider-auth" },
      { version: 138, name: "review-route-webui-provider" },
      { version: 139, name: "review-browser-delivery-settlement-capability" },
      { version: 140, name: "explicit-review-delivery-settlement-mode" },
      { version: 141, name: "manual-auth-provider" },
      { version: 142, name: "mutation-receipt-ownership-and-settlement-provenance" },
      { version: 143, name: "settlement-provenance-authority-and-connector" },
      { version: 144, name: "review-browser-delivery-phases" },
      { version: 145, name: "federated-participants-and-delegation" },
      { version: 146, name: "federation-execution-and-qualification-durability" },
      { version: 147, name: "participant-execution-authority-and-qualification-phases" },
      { version: 148, name: "external-reviewer-invocations-and-mcp-events" },
      { version: 149, name: "external-reviewer-invocation-hardening" },
      { version: 150, name: "external-reviewer-inspection-manifest-and-dispatch-generations" },
      { version: 151, name: "external-reviewer-egress-policy-sha-and-mandatory-manifest" },
      { version: 152, name: "external-execution-observations-table" },
      { version: 153, name: "external-observation-claim-and-dispatch-authority" },
      { version: 154, name: "approval-presentation-recovery-and-surface-evidence" },
      { version: 155, name: "approval-surface-evidence-scoping" },
      { version: 156, name: "review-route-takeover-audit" },
      { version: 157, name: "reviewer-invocation-replacement-obligations" },
      { version: 158, name: "approval-presentation-revision" },
      { version: 159, name: "mcp-events-subscription-health-and-delivery-authority" },
      { version: 160, name: "r21-recipient-authority-and-subscription-uniqueness" },
      { version: 161, name: "r23-observation-delivery-correlation" },
      { version: 162, name: "o24-continuation-consumption-and-reconciliation" },
      { version: 163, name: "approval-requester-credential-fence" },
      { version: 164, name: "work-session-execution-bindings" },
      { version: 165, name: "enforced-mcp-review-origins-and-return-inbox" },
      { version: 166, name: "enforced-mcp-review-recovery-intents-and-reconciliation" },
      { version: 167, name: "admission-reconciliation-quarantine-and-event-fencing" },
    ]);
  } finally {
    database.close();
  }

  if (process.platform !== "win32") {
    assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await stat(databasePath(stateDir))).mode & 0o777, 0o600);
  }
}

function testPersistenceAndTokenHashing(stateDir: string): void {
  const accessToken = "access-token-example";
  const refreshToken = "refresh-token-example";
  const firstStore = new SqliteOAuthStore(stateDir);
  const firstClients = new SqliteOAuthClientsStore(firstStore, oauthConfig.allowedRedirectHosts);
  const client = firstClients.registerClient({
    redirect_uris: [redirectUri],
    client_name: "ChatGPT",
  });

  firstStore.saveTokenPair({
    accessTokenHash: hashToken(accessToken),
    accessToken: {
      clientId: client.client_id,
      scopes: ["kontrol"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: mcpUrl.href,
    },
    refreshTokenHash: hashToken(refreshToken),
    refreshToken: {
      clientId: client.client_id,
      scopes: ["kontrol"],
      expiresAt: Math.floor(Date.now() / 1000) + 2592000,
      resource: mcpUrl.href,
    },
  });
  firstStore.close();

  const database = openDatabase(stateDir);
  try {
    const accessHashes = database.sqlite
      .prepare("select token_hash from oauth_access_tokens")
      .pluck()
      .all() as string[];
    const refreshHashes = database.sqlite
      .prepare("select token_hash from oauth_refresh_tokens")
      .pluck()
      .all() as string[];
    assert.deepEqual(accessHashes, [hashToken(accessToken)]);
    assert.deepEqual(refreshHashes, [hashToken(refreshToken)]);
    assert.equal(accessHashes.includes(accessToken), false);
    assert.equal(refreshHashes.includes(refreshToken), false);
  } finally {
    database.close();
  }

  const restoredStore = new SqliteOAuthStore(stateDir);
  try {
    const restoredClient = restoredStore.getClient(client.client_id);
    assert.equal(restoredClient?.client_id, client.client_id);
    assert.equal(restoredStore.getAccessToken(hashToken(accessToken))?.resource, mcpUrl.href);
    assert.equal(restoredStore.getRefreshToken(hashToken(refreshToken))?.clientId, client.client_id);
  } finally {
    restoredStore.close();
  }
}

function testExpiredTokenCleanup(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);
  const client = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
    redirect_uris: [redirectUri],
  });
  const expiredAt = Math.floor(Date.now() / 1000) - 1;
  store.saveTokenPair({
    accessTokenHash: "expired-access-hash",
    accessToken: { clientId: client.client_id, scopes: ["kontrol"], expiresAt: expiredAt },
    refreshTokenHash: "expired-refresh-hash",
    refreshToken: { clientId: client.client_id, scopes: ["kontrol"], expiresAt: expiredAt },
  });
  store.close();

  const reopened = new SqliteOAuthStore(stateDir);
  try {
    assert.equal(reopened.getAccessToken("expired-access-hash"), undefined);
    assert.equal(reopened.getRefreshToken("expired-refresh-hash"), undefined);
  } finally {
    reopened.close();
  }
}

function testTransactionalTokenRotation(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);
  try {
    const client = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
      redirect_uris: [redirectUri],
    });
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    store.saveRefreshToken("old-refresh-hash", {
      clientId: client.client_id,
      scopes: ["kontrol"],
      expiresAt,
    });

    assert.equal(
      store.saveTokenPair(
        {
          accessTokenHash: "new-access-hash",
          accessToken: { clientId: client.client_id, scopes: ["kontrol"], expiresAt },
          refreshTokenHash: "new-refresh-hash",
          refreshToken: { clientId: client.client_id, scopes: ["kontrol"], expiresAt },
        },
        "old-refresh-hash",
      ),
      true,
    );
    assert.equal(store.getRefreshToken("old-refresh-hash"), undefined);
    assert.ok(store.getAccessToken("new-access-hash"));
    assert.ok(store.getRefreshToken("new-refresh-hash"));

    assert.equal(
      store.saveTokenPair(
        {
          accessTokenHash: "losing-access-hash",
          accessToken: { clientId: client.client_id, scopes: ["kontrol"], expiresAt },
          refreshTokenHash: "losing-refresh-hash",
          refreshToken: { clientId: client.client_id, scopes: ["kontrol"], expiresAt },
        },
        "old-refresh-hash",
      ),
      false,
    );
    assert.equal(store.getAccessToken("losing-access-hash"), undefined);
    assert.equal(store.getRefreshToken("losing-refresh-hash"), undefined);
  } finally {
    store.close();
  }
}

async function testProviderRestartRotationAndRevocation(stateDir: string): Promise<void> {
  const firstProvider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);
  const client = await firstProvider.clientsStore.registerClient?.({
    redirect_uris: [redirectUri],
    client_name: "ChatGPT",
  });
  assert.ok(client);

  const code = "code-test-123";
  firstProvider["codes"].set(code, {
    clientId: client.client_id,
    params: {
      redirectUri,
      codeChallenge: "zLBCRhqDqPMnf8s2wkpEGceCE60lH350VCGMh6kcN2U",
      scopes: ["kontrol"],
      resource: mcpUrl,
    },
    expiresAtMs: Date.now() + 60_000,
  });
  const issued = await firstProvider.exchangeAuthorizationCode(
    client,
    code,
    // K-REV-035B: the seeded code carries an S256 challenge; the exchange
    // must present the matching verifier.
    "challenge-verifier-matching-seed-0123456789abcdef",
    redirectUri,
    mcpUrl,
  );
  assert.ok(issued.refresh_token);
  firstProvider.close();

  const secondProvider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);
  try {
    const verified = await secondProvider.verifyAccessToken(issued.access_token);
    assert.equal(verified.clientId, client.client_id);

    const refreshed = await secondProvider.exchangeRefreshToken(
      client,
      issued.refresh_token,
      ["kontrol"],
      mcpUrl,
    );
    assert.ok(refreshed.refresh_token);
    assert.notEqual(refreshed.access_token, issued.access_token);

    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, issued.refresh_token, ["kontrol"], mcpUrl),
      InvalidGrantError,
    );

    await secondProvider.revokeToken(client, { token: refreshed.access_token });
    await assert.rejects(secondProvider.verifyAccessToken(refreshed.access_token), InvalidTokenError);

    await secondProvider.revokeToken(client, { token: refreshed.refresh_token });
    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, refreshed.refresh_token, ["kontrol"], mcpUrl),
      InvalidGrantError,
    );
  } finally {
    secondProvider.close();
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

// ── P1 (audit): hard DCR store ceiling + bounded pre-registration cleanup ──
{
  const ceilingRoot = await mkdtemp(join(tmpdir(), "kontrol-oauth-ceiling-"));
  const store = new SqliteOAuthStore(ceilingRoot);
  try {
    const base = { redirect_uris: [redirectUri], client_name: "ceiling" };

    // Fill the store to the ceiling with unused registrations.
    for (let i = 0; i < MAX_OAUTH_CLIENTS; i++) {
      store.registerClient({ ...base, client_name: `c${i}` } as never, ["chatgpt.com"]);
    }

    // Beyond the ceiling: rejected, not unbounded SQLite growth.
    assert.throws(
      () => store.registerClient(base as never, ["chatgpt.com"]),
      /registration limit reached/,
      "registration beyond the ceiling must be rejected",
    );

    // Existing clients keep working under pressure.
    assert.ok(store.getClient("kontrol-does-not-exist") === undefined, "lookups still function after a ceiling rejection");

    // Pre-registration cleanup reclaims UNUSED entries past the grace; backdate
    // all unused clients and confirm one more registration succeeds and the
    // count stays bounded.
    const db = openDatabase(ceilingRoot);
    const old = Math.floor(Date.now() / 1000) - DCR_UNUSED_GRACE_SECONDS - 60;
    db.sqlite.prepare("update oauth_clients set issued_at = ?").run(old);
    const reclaimed = store.registerClient({ ...base, client_name: "post-cleanup" } as never, ["chatgpt.com"]);
    assert.ok(reclaimed.client_id, "post-cleanup registration succeeds");
    const count = db.sqlite.prepare("select count(*) as count from oauth_clients").get() as { count: number };
    assert.ok(Number(count.count) <= MAX_OAUTH_CLIENTS, `store stays at/below the ceiling after cleanup (${count.count})`);
    db.close();

    // A client IN TOKEN USE is never reclaimed by the grace sweep.
    const usedRoot = await mkdtemp(join(tmpdir(), "kontrol-oauth-ceiling-used-"));
    const store2 = new SqliteOAuthStore(usedRoot);
    try {
      const inUse = store2.registerClient({ ...base, client_name: "in-use" } as never, ["chatgpt.com"]);
      store2.saveAccessToken("used-access-hash", { clientId: inUse.client_id, scopes: ["kontrol"], expiresAt: Math.floor(Date.now() / 1000) + 3600 });
      const db2 = openDatabase(usedRoot);
      const oldTs = Math.floor(Date.now() / 1000) - DCR_UNUSED_GRACE_SECONDS - 60;
      db2.sqlite.prepare("update oauth_clients set issued_at = ?").run(oldTs);
      // Fill to the hard total ceiling; the in-use client must never be
      // removed by the sweep even at full pressure.
      let filled = 0;
      for (let i = 0; i < MAX_OAUTH_CLIENTS; i++) {
        try {
          store2.registerClient({ ...base, client_name: `filler${i}` } as never, ["chatgpt.com"]);
          filled++;
        } catch {
          break; // ceiling reached
        }
      }
      assert.ok(filled >= MAX_OAUTH_CLIENTS - 1, `fill reached the ceiling (${filled} registered)`);
      const dbCount = db2.sqlite.prepare("select count(*) as count from oauth_clients").get() as { count: number };
      assert.ok(Number(dbCount.count) <= MAX_OAUTH_CLIENTS, `store never exceeds the ceiling (${dbCount.count})`);
      assert.ok(store2.getClient(inUse.client_id), "in-use client survives the pre-registration sweep");
      db2.close();
    } finally {
      store2.close();
    }
    void usedRoot;
  } finally {
    store.close();
  }
  await rm(ceilingRoot, { recursive: true, force: true });
}
console.log("oauth-store.test.ts: DCR ceiling passed");
