/**
 * T-007 — provider dispatch blocker normalization:
 * 1. Retry-After delta-seconds and HTTP-date forms normalize to a bounded
 *    retryAt within an hour.
 * 2. blocked_quota → quota category, retry permitted; without Retry-After the
 *    operator must act (no blind re-invocation of an exhausted provider).
 * 3. blocked_auth → authentication category, no automatic retry, operator
 *    action required (scoped recovery via credential rotation).
 * 4. uncertain → uncertain_execution, never auto-retried.
 * 5. The webhook transport surfaces the provider's Retry-After instruction.
 *
 * Run: npx tsx src/reviewer-invocation/provider-blockers.test.ts
 */
import assert from "node:assert/strict";
import { blockerFromOutcome, retryAfterToRetryAt } from "./transports.js";

// ── Retry-After parsing ──
{
  const now = Date.now();
  const delta = retryAfterToRetryAt("120", now);
  assert.ok(delta, "delta-seconds parses");
  assert.ok(Math.abs(Date.parse(delta!) - (now + 120_000)) < 1_000);

  const httpDate = retryAfterToRetryAt(new Date(now + 60_000).toUTCString(), now);
  assert.ok(httpDate && Math.abs(Date.parse(httpDate) - (now + 60_000)) < 1_000, "HTTP-date parses");

  // Bounded: a huge delta is clamped to one hour.
  const clamped = retryAfterToRetryAt("999999", now);
  assert.ok(clamped && Date.parse(clamped) - now <= 3_600_000 + 1_000, "delta clamps to 1 hour");

  assert.equal(retryAfterToRetryAt(undefined, now), undefined);
  assert.equal(retryAfterToRetryAt("garbage", now), undefined);
}

// ── Category mapping ──
{
  const quota = blockerFromOutcome({ status: "blocked_quota", code: "provider_quota_exhausted", reason: "429" });
  assert.equal(quota.category, "quota");
  assert.equal(quota.retryPermitted, true);
  assert.equal(quota.operatorActionRequired, true, "no provider instruction means the operator schedules recovery");
  assert.equal(quota.retryAt, undefined);

  const quotaInstructed = blockerFromOutcome(
    { status: "blocked_quota", code: "provider_quota_exhausted", reason: "429" },
    new Headers({ "retry-after": "30" }),
  );
  assert.ok(quotaInstructed.retryAt, "provider Retry-After becomes retryAt");
  assert.equal(quotaInstructed.operatorActionRequired, false, "an instructed retry needs no operator");

  const auth = blockerFromOutcome({ status: "blocked_auth", code: "callback_auth_rejected", reason: "401" });
  assert.equal(auth.category, "authentication");
  assert.equal(auth.retryPermitted, false, "authentication failures are never auto-retried");
  assert.equal(auth.operatorActionRequired, true);

  const uncertain = blockerFromOutcome({ status: "uncertain", code: "webhook_timeout_ambiguous", reason: "timeout" });
  assert.equal(uncertain.category, "uncertain_execution");
  assert.equal(uncertain.retryPermitted, false, "ambiguous outcomes are never auto-retried");
}

console.log("provider-blockers.test.ts: all assertions passed");
