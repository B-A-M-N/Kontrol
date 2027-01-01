/**
 * Canonical admission route contract schemas, immutable authorization vs.
 * server-generated materialization separation, expiration validation, and
 * strict live-route invariant checking (P1-1, P1-2, K166-06, K166-07, K166-08).
 */
import { createHash } from "node:crypto";
import { z } from "zod/v4";
import type { DatabaseHandle } from "../db/client.js";
import type { ReviewRoute } from "../review-handoff/route-store.js";
import type { ReviewThread } from "../review-thread/thread-store.js";
import type { WorkSessionStatus } from "../work-sessions/types.js";
import { createWorkspaceReviewPresetStore } from "./workspace-preset-store.js";

/** Pre-authorized policy & configuration (immutable after reservation creation). */
export const AdmissionAuthorizationSchema = z.object({
  schemaVersion: z.literal(1),
  reviewTarget: z.enum(["webui", "native_reviewer"]),
  presetId: z.string().min(1).nullable(),
  presetRevision: z.number().int().min(1).nullable(),
  deliveryTransport: z.enum(["native_cdp", "mcp_app", "manual"]),
  webuiProvider: z.string().min(1).nullable(),
  webuiProjectBindingId: z.string().min(1).nullable(),
  webuiProjectBindingRevision: z.number().int().min(1).nullable(),
  browserProfileId: z.string().min(1).nullable(),
  conversationMode: z.string().min(1).nullable(),
  settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).nullable(),
  maxReviewRounds: z.number().int().min(1).nullable(),
  /** Principal who owns the reservation & clientMutationId (must equal row.ownerPrincipalId). */
  reservationOwnerPrincipalId: z.string().min(1),
  /** Principal who owns the authorized review route (equals reservationOwnerPrincipalId unless preset-delegated). */
  ownerPrincipalId: z.string().min(1),
  ownerContextId: z.string().min(1).nullable(),
  expectedReturnPathPrincipalId: z.string().min(1).nullable(),
  expectedConnectorIdentity: z.string().min(1).nullable(),
  requiredActivationMode: z.string().min(1).nullable(),
}).strict();

/** Server-generated identity bindings added ONLY via explicit materialization receipts. */
export const AdmissionMaterializationSchema = z.object({
  routeId: z.string().min(1),
  routeEpoch: z.number().int().min(1),
  reviewThreadId: z.string().min(1).nullable(),
}).strict();

/** Canonical persisted route contract body (authorization + nullable materialization bindings). */
export const PlannedAdmissionRouteBodySchema = AdmissionAuthorizationSchema.extend({
  expectedRouteId: z.string().min(1).nullable(),
  expectedRouteEpoch: z.number().int().min(1).nullable(),
  reviewThreadId: z.string().min(1).nullable(),
}).strict();

export const PlannedAdmissionRouteSchema = PlannedAdmissionRouteBodySchema.extend({
  planDigest: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

/** Stage-specific runtime schemas (K166-07): activated/finalized require concrete route identity. */
export const ReservedAdmissionPlanSchema = PlannedAdmissionRouteSchema;

export const RouteCreatedAdmissionPlanSchema = PlannedAdmissionRouteSchema.refine(
  (p) => p.expectedRouteId !== null && p.expectedRouteEpoch !== null,
  { message: "route_created plan must bind concrete expectedRouteId and expectedRouteEpoch." },
);

export const ActivatedAdmissionPlanSchema = PlannedAdmissionRouteSchema.refine(
  (p) => {
    if (p.expectedRouteId === null || p.expectedRouteEpoch === null) return false;
    if ((p.deliveryTransport === "native_cdp" || p.deliveryTransport === "mcp_app") && p.reviewThreadId === null) {
      return false;
    }
    return true;
  },
  { message: "activated plan must bind concrete expectedRouteId, expectedRouteEpoch, and reviewThreadId for thread-requiring transports." },
);

export const FinalizedAdmissionPlanSchema = ActivatedAdmissionPlanSchema;

export type AdmissionAuthorization = z.infer<typeof AdmissionAuthorizationSchema>;
export type AdmissionMaterialization = z.infer<typeof AdmissionMaterializationSchema>;
export type PlannedAdmissionRouteBody = z.infer<typeof PlannedAdmissionRouteBodySchema>;
export type PlannedAdmissionRouteContract = z.infer<typeof PlannedAdmissionRouteSchema>;

/** Convenience input accepted by admission builders before strict normalization. */
export interface PlannedAdmissionRouteInput {
  reviewTarget: "webui" | "native_reviewer";
  presetId?: string | null;
  presetRevision?: number | null;
  deliveryTransport: "native_cdp" | "mcp_app" | "manual";
  webuiProvider?: string | null;
  webuiProjectBindingId?: string | null;
  webuiProjectBindingRevision?: number | null;
  browserProfileId?: string | null;
  conversationMode?: string | null;
  settlementMode?: "reviewer_only" | "delivery_scoped_client" | null;
  maxReviewRounds?: number | null;
  reservationOwnerPrincipalId?: string;
  ownerPrincipalId: string;
  ownerContextId?: string | null;
  expectedReturnPathPrincipalId?: string | null;
  expectedConnectorIdentity?: string | null;
  requiredActivationMode?: string | null;
  expectedRouteId?: string | null;
  expectedRouteEpoch?: number | null;
  reviewThreadId?: string | null;
}

/**
 * Strict ISO-8601 expiration timestamp parser (K166-08).
 * Returns finite epoch milliseconds or `null` if malformed/unparseable.
 */
export function parseIsoExpirationMs(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const trimmed = value.trim();
  // Require strict ISO-8601 UTC/offset date-time format and reject impossible
  // calendar dates (e.g. 2026-02-30) that Date.parse would silently normalize.
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  // Verify exact calendar date validity without rollover (e.g. Feb 30 rolls to Mar 2).
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    return null;
  }
  if (match[7] !== "Z") {
    const offH = Number(match[9]);
    const offM = Number(match[10]);
    if (offH > 23 || offM > 59) return null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function evaluateAdmissionExpiration(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now(),
): { ok: true; expiresAtMs: number } | { ok: false; code: "admission_expiration_invalid" | "admission_expired"; message: string } {
  const expiresAtMs = parseIsoExpirationMs(expiresAt);
  if (expiresAtMs === null) {
    return {
      ok: false,
      code: "admission_expiration_invalid",
      message: `Admission reservation has invalid expiration timestamp (${JSON.stringify(expiresAt ?? null)}).`,
    };
  }
  if (expiresAtMs <= nowMs) {
    return {
      ok: false,
      code: "admission_expired",
      message: `Admission reservation expired at ${expiresAt} (now=${new Date(nowMs).toISOString()}).`,
    };
  }
  return { ok: true, expiresAtMs };
}

export interface AdmissionEventEnvelope {
  eventId: string;
  eventType:
    | "admission.reservation.finalized"
    | "admission.reservation.resumed"
    | "admission.reservation.reconciled"
    | "admission.reservation.compensated";
  reservationId: string;
  workSessionId: string;
  reservationRevision: number;
  occurredAt: string;
  payload: Record<string, unknown>;
}

export const AdmissionEventEnvelopeSchema = z.object({
  eventId: z.string().min(1),
  eventType: z.enum([
    "admission.reservation.finalized",
    "admission.reservation.resumed",
    "admission.reservation.reconciled",
    "admission.reservation.compensated",
  ]),
  reservationId: z.string().min(1),
  workSessionId: z.string().min(1),
  reservationRevision: z.number().int().min(0),
  occurredAt: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
}).strict();

export interface AdmissionMutationAuthority {
  reservationId: string;
  expectedRevision: number;
  expectedLeaseToken: string;
}

export type AdmissionOwnershipFailureCode =
  | "lease_required"
  | "lease_mismatch"
  | "lease_invalid"
  | "lease_expired"
  | "revision_required"
  | "revision_mismatch";

export type ReconciliationState = "normal" | "inconsistent" | "quarantined" | "resolved";

export type RecoveryEligibility =
  | "eligible"
  | "live_owner"
  | "retry_deferred"
  | "retry_exhausted"
  | "terminal"
  | "quarantined";

export type AdmissionExecutionEligibility =
  | { allowed: true }
  | {
      allowed: false;
      reason: "cleanup_pending" | "admission_inconsistent" | "recovery_exhausted" | "authority_unverified";
      reservationId?: string;
      detail: string;
    };

export function validateAdmissionLease(
  reservation: { leaseToken?: string | null; leaseExpiresAt?: string | null },
  expectedToken: string | undefined | null,
  nowMs: number = Date.now(),
): { ok: true; leaseExpiresAtMs: number } | { ok: false; code: "lease_required" | "lease_mismatch" | "lease_invalid" | "lease_expired"; message: string } {
  if (typeof expectedToken !== "string" || expectedToken.trim().length === 0) {
    return {
      ok: false,
      code: "lease_required",
      message: "Admission mutation requires a non-empty expectedLeaseToken.",
    };
  }
  if (!reservation.leaseToken || reservation.leaseToken !== expectedToken) {
    return {
      ok: false,
      code: "lease_mismatch",
      message: "Admission reservation lease token does not match current owner.",
    };
  }
  const leaseExpiresAtMs = parseIsoExpirationMs(reservation.leaseExpiresAt);
  if (leaseExpiresAtMs === null) {
    return {
      ok: false,
      code: "lease_invalid",
      message: `Admission reservation has invalid lease expiration timestamp (${JSON.stringify(reservation.leaseExpiresAt ?? null)}).`,
    };
  }
  if (leaseExpiresAtMs <= nowMs) {
    return {
      ok: false,
      code: "lease_expired",
      message: `Admission reservation lease expired at ${reservation.leaseExpiresAt} (now=${new Date(nowMs).toISOString()}).`,
    };
  }
  return { ok: true, leaseExpiresAtMs };
}

/**
 * Mandatory ownership authority validator for EVERY nonterminal admission mutation (K166-23).
 * Refuses missing/empty lease tokens, missing/mismatched revisions, expired leases,
 * and replaced lease tokens unconditionally.
 */
export function validateAdmissionOwnership(
  reservation: { id: string; revision: number; leaseToken?: string | null; leaseExpiresAt?: string | null },
  authority: { expectedRevision?: number | null; expectedLeaseToken?: string | null },
  nowMs: number = Date.now(),
): { ok: true; leaseExpiresAtMs: number } | { ok: false; code: AdmissionOwnershipFailureCode; message: string } {
  if (typeof authority.expectedRevision !== "number" || !Number.isInteger(authority.expectedRevision) || authority.expectedRevision < 0) {
    return {
      ok: false,
      code: "revision_required",
      message: `Admission mutation on ${reservation.id} requires an integer expectedRevision.`,
    };
  }
  if (reservation.revision !== authority.expectedRevision) {
    return {
      ok: false,
      code: "revision_mismatch",
      message: `Admission reservation ${reservation.id} revision mismatch (expected ${authority.expectedRevision}, actual ${reservation.revision}).`,
    };
  }
  return validateAdmissionLease(reservation, authority.expectedLeaseToken, nowMs);
}

/**
 * Centralized recovery eligibility decision shared by candidate selection and
 * atomic claim acquisition (K166-31). Prevents exhausted retries, live owners,
 * deferred retries, terminal rows, and quarantined inconsistencies from being
 * auto-claimed in a loop.
 */
export function evaluateRecoveryEligibility(input: {
  reservation: {
    stage: string;
    reconciliationState?: ReconciliationState;
    recoveryAttempts: number;
    leaseExpiresAt?: string | null;
    nextRetryAt?: string | null;
  };
  nowMs: number;
  maxAttempts?: number;
}): RecoveryEligibility {
  const { reservation, nowMs } = input;
  const maxAttempts = input.maxAttempts ?? 10;
  if (reservation.stage === "finalized" || reservation.stage === "compensated") {
    return "terminal";
  }
  if (reservation.reconciliationState === "inconsistent" || reservation.reconciliationState === "quarantined") {
    return "quarantined";
  }
  if (reservation.recoveryAttempts >= maxAttempts) {
    return "retry_exhausted";
  }
  if (reservation.leaseExpiresAt) {
    const leaseMs = parseIsoExpirationMs(reservation.leaseExpiresAt);
    if (leaseMs === null) return "quarantined";
    if (leaseMs > nowMs) {
      return "live_owner";
    }
  }
  if (reservation.nextRetryAt) {
    const retryMs = parseIsoExpirationMs(reservation.nextRetryAt);
    if (retryMs === null) return "quarantined";
    if (retryMs > nowMs) {
      return "retry_deferred";
    }
  }
  return "eligible";
}

export function computePlannedRouteDigest(body: PlannedAdmissionRouteBody): string {
  const keys = Object.keys(body).sort();
  const canonical = JSON.stringify(body, keys);
  return createHash("sha256").update(canonical).digest("hex");
}

export function computeAdmissionRequestDigest(payload: Record<string, unknown>): string {
  const canonical = JSON.stringify(payload, Object.keys(payload).sort());
  return createHash("sha256").update(canonical).digest("hex");
}

export function normalizePlannedAdmissionRouteContract(
  input: PlannedAdmissionRouteInput,
): PlannedAdmissionRouteContract {
  const body: PlannedAdmissionRouteBody = PlannedAdmissionRouteBodySchema.parse({
    schemaVersion: 1,
    reviewTarget: input.reviewTarget,
    presetId: input.presetId ?? null,
    presetRevision: input.presetRevision ?? null,
    deliveryTransport: input.deliveryTransport,
    webuiProvider: input.webuiProvider ?? null,
    webuiProjectBindingId: input.webuiProjectBindingId ?? null,
    webuiProjectBindingRevision: input.webuiProjectBindingRevision ?? null,
    browserProfileId: input.browserProfileId ?? null,
    conversationMode: input.conversationMode ?? null,
    settlementMode: input.settlementMode ?? null,
    maxReviewRounds: input.maxReviewRounds ?? null,
    reservationOwnerPrincipalId: input.reservationOwnerPrincipalId ?? input.ownerPrincipalId,
    ownerPrincipalId: input.ownerPrincipalId,
    ownerContextId: input.ownerContextId ?? null,
    expectedReturnPathPrincipalId: input.expectedReturnPathPrincipalId ?? null,
    expectedConnectorIdentity: input.expectedConnectorIdentity ?? null,
    requiredActivationMode: input.requiredActivationMode ?? null,
    expectedRouteId: input.expectedRouteId ?? null,
    expectedRouteEpoch: input.expectedRouteEpoch ?? null,
    reviewThreadId: input.reviewThreadId ?? null,
  });
  return {
    ...body,
    planDigest: computePlannedRouteDigest(body),
  };
}

/**
 * Bind ONLY server-generated materialization receipt identity (`routeId`, `routeEpoch`,
 * `reviewThreadId`) onto an immutable pre-authorized plan (K166-06).
 * Authorized policy/configuration fields can NEVER be rewritten by materialization.
 */
export function bindMaterializationToAuthorizedPlan(
  authorizedPlan: PlannedAdmissionRouteContract,
  receipt: AdmissionMaterialization,
): PlannedAdmissionRouteContract {
  const parsedReceipt = AdmissionMaterializationSchema.parse(receipt);
  if (
    (authorizedPlan.deliveryTransport === "native_cdp" || authorizedPlan.deliveryTransport === "mcp_app")
    && parsedReceipt.reviewThreadId === null
  ) {
    throw new Error(
      `admission_thread_missing: Transport "${authorizedPlan.deliveryTransport}" requires a concrete reviewThreadId in its materialization receipt.`,
    );
  }
  const { planDigest: _ignored, ...body } = PlannedAdmissionRouteSchema.parse(authorizedPlan);
  const nextBody: PlannedAdmissionRouteBody = PlannedAdmissionRouteBodySchema.parse({
    ...body,
    expectedRouteId: parsedReceipt.routeId,
    expectedRouteEpoch: parsedReceipt.routeEpoch,
    reviewThreadId: parsedReceipt.reviewThreadId,
  });
  return {
    ...nextBody,
    planDigest: computePlannedRouteDigest(nextBody),
  };
}

/** Verify no pre-authorized field changed between reservation and materialization/finalization (K166-06). */
export function assertAuthorizationUnchanged(
  before: PlannedAdmissionRouteContract,
  after: PlannedAdmissionRouteContract,
): { ok: true } | { ok: false; code: string; message: string } {
  const keys = Object.keys(AdmissionAuthorizationSchema.shape) as Array<keyof AdmissionAuthorization>;
  for (const key of keys) {
    if (before[key] !== after[key]) {
      return {
        ok: false,
        code: "admission_authorization_mutated",
        message: `Pre-authorized field "${key}" mutated from ${JSON.stringify(before[key])} to ${JSON.stringify(after[key])}.`,
      };
    }
  }
  return { ok: true };
}

export function parseAndValidatePlannedRoute(
  rawJson: string,
  expectedOwnerPrincipalId: string,
): { ok: true; plan: PlannedAdmissionRouteContract } | { ok: false; code: string; message: string } {
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawJson);
  } catch (err) {
    return {
      ok: false,
      code: "admission_plan_corrupt_json",
      message: `Persisted admission plan JSON is corrupt: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const validated = PlannedAdmissionRouteSchema.safeParse(parsedRaw);
  if (!validated.success) {
    return {
      ok: false,
      code: "admission_plan_invalid_schema",
      message: `Persisted admission plan failed schema validation: ${validated.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; ")}`,
    };
  }
  const plan = validated.data;
  if (plan.reservationOwnerPrincipalId !== expectedOwnerPrincipalId) {
    return {
      ok: false,
      code: "admission_plan_owner_mismatch",
      message: `Persisted admission plan reservationOwnerPrincipalId "${plan.reservationOwnerPrincipalId}" does not match reservation owner "${expectedOwnerPrincipalId}".`,
    };
  }
  const { planDigest, ...body } = plan;
  const computedDigest = computePlannedRouteDigest(body);
  if (planDigest !== computedDigest) {
    return {
      ok: false,
      code: "admission_plan_digest_mismatch",
      message: "Persisted admission plan digest does not match canonical contract contents.",
    };
  }
  return { ok: true, plan };
}

function compareExactNullableField(
  label: string,
  code: string,
  planned: string | number | null,
  live: string | number | null | undefined,
): { ok: true } | { ok: false; code: string; message: string } {
  const normalizedLive = live ?? null;
  if (planned !== normalizedLive) {
    return {
      ok: false,
      code,
      message: `Route ${label} mismatch (planned=${planned === null ? "null" : JSON.stringify(planned)}, live=${normalizedLive === null ? "null" : JSON.stringify(normalizedLive)}).`,
    };
  }
  return { ok: true };
}

/**
 * Strict validation comparing EVERY pre-authorized policy, destination, binding,
 * route-epoch, review-target, and reviewer-thread field in the normalized plan.
 *
 * When `requireConcreteIdentity` is true (activated/finalized), null `expectedRouteId`,
 * null `expectedRouteEpoch`, or null `reviewThreadId` (for thread-requiring transports)
 * are rejected unconditionally (K166-07).
 */
export function validateLiveRouteAgainstPlannedContract(params: {
  plan: PlannedAdmissionRouteContract | undefined;
  liveRoute: ReviewRoute | undefined;
  liveThread?: ReviewThread;
  expectedWorkSessionId?: string;
  expectedRouteId?: string;
  expectedThreadId?: string;
  requireConcreteIdentity?: boolean;
  db?: DatabaseHandle;
}): { ok: true } | { ok: false; code: string; message: string } {
  const { plan, liveRoute, liveThread, expectedWorkSessionId, expectedRouteId, expectedThreadId, requireConcreteIdentity, db } = params;
  if (!plan) {
    return { ok: false, code: "admission_plan_missing", message: "Admission reservation has no valid planned route contract." };
  }
  const schemaCheck = PlannedAdmissionRouteSchema.safeParse(plan);
  if (!schemaCheck.success) {
    return { ok: false, code: "admission_plan_invalid_schema", message: "Planned route contract failed strict schema validation." };
  }
  const { planDigest, ...body } = schemaCheck.data;
  if (planDigest !== computePlannedRouteDigest(body)) {
    return { ok: false, code: "admission_plan_digest_mismatch", message: "Planned route contract digest mismatch." };
  }

  if (requireConcreteIdentity) {
    const activatedCheck = ActivatedAdmissionPlanSchema.safeParse(plan);
    if (!activatedCheck.success) {
      return {
        ok: false,
        code: "admission_activated_identity_incomplete",
        message: activatedCheck.error.issues.map((i) => i.message).join("; "),
      };
    }
  }

  // Verify reviewTarget compatibility with deliveryTransport (K166-07).
  if (plan.reviewTarget === "webui" && plan.deliveryTransport !== "native_cdp" && plan.deliveryTransport !== "mcp_app") {
    return {
      ok: false,
      code: "admission_review_target_mismatch",
      message: `reviewTarget "webui" requires deliveryTransport "native_cdp" or "mcp_app", got "${plan.deliveryTransport}".`,
    };
  }
  if (plan.reviewTarget === "native_reviewer" && plan.deliveryTransport === "native_cdp") {
    return {
      ok: false,
      code: "admission_review_target_mismatch",
      message: `reviewTarget "native_reviewer" cannot use WebUI transport "native_cdp".`,
    };
  }

  if (!liveRoute) {
    return { ok: false, code: "admission_route_missing", message: "Planned review route no longer exists at finalization." };
  }
  if (expectedWorkSessionId && liveRoute.workSessionId !== expectedWorkSessionId) {
    return {
      ok: false,
      code: "admission_route_session_mismatch",
      message: `Review route ${liveRoute.id} belongs to session ${liveRoute.workSessionId}, expected ${expectedWorkSessionId}.`,
    };
  }
  if (plan.expectedRouteId !== null && expectedRouteId && plan.expectedRouteId !== expectedRouteId) {
    return {
      ok: false,
      code: "admission_route_identity_conflict",
      message: `Persisted expectedRouteId ${plan.expectedRouteId} conflicts with reservation routeId ${expectedRouteId}.`,
    };
  }
  const requiredRouteId = plan.expectedRouteId ?? expectedRouteId;
  if (requiredRouteId && liveRoute.id !== requiredRouteId) {
    return { ok: false, code: "admission_route_replaced", message: `Planned review route ${requiredRouteId} was replaced by ${liveRoute.id}.` };
  }
  if (plan.expectedRouteEpoch !== null && liveRoute.routeEpoch !== plan.expectedRouteEpoch) {
    return {
      ok: false,
      code: "admission_route_epoch_mismatch",
      message: `Route epoch mismatch (planned=${plan.expectedRouteEpoch}, live=${liveRoute.routeEpoch}).`,
    };
  }
  if (liveRoute.status !== "active") {
    return { ok: false, code: "admission_route_inactive", message: `Planned review route ${liveRoute.id} is ${liveRoute.status}, not active.` };
  }
  if (liveRoute.purpose !== "review_loop") {
    return { ok: false, code: "admission_route_purpose_mismatch", message: `Planned review route ${liveRoute.id} has purpose ${liveRoute.purpose}, expected review_loop.` };
  }
  if (liveRoute.deliveryTransport !== plan.deliveryTransport) {
    return {
      ok: false,
      code: "admission_route_transport_mismatch",
      message: `Route deliveryTransport changed from "${plan.deliveryTransport}" to "${liveRoute.deliveryTransport}".`,
    };
  }

  const fieldChecks = [
    compareExactNullableField("ownerPrincipalId", "admission_route_owner_mismatch", plan.ownerPrincipalId, liveRoute.ownerPrincipalId),
    compareExactNullableField("ownerContextId", "admission_route_owner_context_mismatch", plan.ownerContextId, liveRoute.ownerContextId),
    compareExactNullableField("webuiProvider", "admission_route_provider_mismatch", plan.webuiProvider, liveRoute.webuiProvider),
    compareExactNullableField("webuiProjectBindingId", "admission_binding_mismatch", plan.webuiProjectBindingId, liveRoute.webuiProjectBindingId),
    compareExactNullableField("webuiProjectBindingRevision", "admission_binding_revision_mismatch", plan.webuiProjectBindingRevision, liveRoute.webuiProjectBindingRevision),
    compareExactNullableField("browserProfileId", "admission_route_profile_mismatch", plan.browserProfileId, liveRoute.browserProfileId),
    compareExactNullableField("conversationMode", "admission_route_conversation_mode_mismatch", plan.conversationMode, liveRoute.mode),
    compareExactNullableField("settlementMode", "admission_route_settlement_mismatch", plan.settlementMode, liveRoute.settlementMode),
    compareExactNullableField("maxReviewRounds", "admission_route_max_rounds_mismatch", plan.maxReviewRounds, liveRoute.maxReviewRounds),
    compareExactNullableField("expectedReturnPathPrincipalId", "admission_route_return_path_mismatch", plan.expectedReturnPathPrincipalId, liveRoute.expectedReturnPathPrincipalId),
    compareExactNullableField("expectedConnectorIdentity", "admission_route_connector_mismatch", plan.expectedConnectorIdentity, liveRoute.expectedConnectorIdentity),
    compareExactNullableField("requiredActivationMode", "admission_route_activation_mode_mismatch", plan.requiredActivationMode, liveRoute.requiredActivationMode),
  ];
  for (const res of fieldChecks) {
    if (!res.ok) return res;
  }

  const threadRequired = plan.deliveryTransport === "native_cdp" || plan.deliveryTransport === "mcp_app";
  if (plan.reviewThreadId !== null && expectedThreadId && plan.reviewThreadId !== expectedThreadId) {
    return {
      ok: false,
      code: "admission_thread_identity_conflict",
      message: `Persisted reviewThreadId ${plan.reviewThreadId} conflicts with reservation reviewThreadId ${expectedThreadId}.`,
    };
  }
  const requiredThreadId = plan.reviewThreadId ?? expectedThreadId ?? null;
  if ((threadRequired || requiredThreadId !== null) && !liveThread) {
    return {
      ok: false,
      code: "admission_thread_missing",
      message: `Transport "${plan.deliveryTransport}" requires an active bound reviewer thread, but none was found.`,
    };
  }
  if (liveThread) {
    if (requiredThreadId !== null && liveThread.id !== requiredThreadId) {
      return {
        ok: false,
        code: "admission_thread_replaced",
        message: `Review thread mismatch (planned=${requiredThreadId}, live=${liveThread.id}).`,
      };
    }
    if (liveThread.routeId !== liveRoute.id || liveThread.routeEpoch !== liveRoute.routeEpoch) {
      return {
        ok: false,
        code: "admission_thread_route_mismatch",
        message: `Review thread ${liveThread.id} is bound to ${liveThread.routeId}@${liveThread.routeEpoch}, expected ${liveRoute.id}@${liveRoute.routeEpoch}.`,
      };
    }
    if (liveThread.status !== "active" && liveThread.status !== "paused") {
      return {
        ok: false,
        code: "admission_thread_inactive",
        message: `Provisional review thread ${liveThread.id} is ${liveThread.status}.`,
      };
    }
    const expectedThreadReviewer = plan.deliveryTransport === "native_cdp"
      ? "webui-reviewer"
      : plan.ownerPrincipalId;
    if (!liveThread.reviewerPrincipalId || liveThread.reviewerPrincipalId !== expectedThreadReviewer) {
      return {
        ok: false,
        code: "admission_thread_reviewer_mismatch",
        message: `Review thread reviewerPrincipalId must be "${expectedThreadReviewer}", got ${JSON.stringify(liveThread.reviewerPrincipalId ?? null)}.`,
      };
    }
  }

  // Cross-principal route ownership (e.g. client starting a WebUI-reviewed session)
  // is permitted ONLY through an active owner-authorized workspace review preset.
  if (plan.ownerPrincipalId !== plan.reservationOwnerPrincipalId && plan.presetId === null) {
    return {
      ok: false,
      code: "admission_route_owner_delegation_required",
      message: `Route owner "${plan.ownerPrincipalId}" differs from reservation owner "${plan.reservationOwnerPrincipalId}" without an active workspace review preset.`,
    };
  }

  if (plan.presetId !== null) {
    if (!db) {
      return { ok: false, code: "admission_preset_store_unavailable", message: "Database unavailable to revalidate bound workspace preset." };
    }
    const latestPreset = createWorkspaceReviewPresetStore(db).getById(plan.presetId);
    if (!latestPreset || latestPreset.status !== "active") {
      return {
        ok: false,
        code: "admission_preset_inactive",
        message: `Workspace review preset ${plan.presetId} is no longer active.`,
      };
    }
    if (latestPreset.reviewTarget !== plan.reviewTarget) {
      return {
        ok: false,
        code: "admission_preset_target_mismatch",
        message: `Workspace review preset ${plan.presetId} reviewTarget changed from "${plan.reviewTarget}" to "${latestPreset.reviewTarget}".`,
      };
    }
    if (latestPreset.ownerPrincipalId !== plan.ownerPrincipalId) {
      return {
        ok: false,
        code: "admission_preset_owner_mismatch",
        message: `Workspace review preset ${plan.presetId} owner changed from "${plan.ownerPrincipalId}" to "${latestPreset.ownerPrincipalId}".`,
      };
    }
    if (plan.presetRevision === null || latestPreset.revision !== plan.presetRevision) {
      return {
        ok: false,
        code: "admission_preset_revision_mismatch",
        message: `Workspace review preset ${plan.presetId} revision changed from ${String(plan.presetRevision)} to ${latestPreset.revision}.`,
      };
    }
    if ((latestPreset.webuiProjectBindingId ?? null) !== plan.webuiProjectBindingId) {
      return {
        ok: false,
        code: "admission_binding_mismatch",
        message: `Preset WebUI project binding changed from ${String(plan.webuiProjectBindingId)} to ${String(latestPreset.webuiProjectBindingId ?? null)}.`,
      };
    }
    if ((latestPreset.webuiProjectBindingRevision ?? null) !== plan.webuiProjectBindingRevision) {
      return {
        ok: false,
        code: "admission_binding_revision_mismatch",
        message: `Preset WebUI project binding revision changed from ${String(plan.webuiProjectBindingRevision)} to ${String(latestPreset.webuiProjectBindingRevision ?? null)}.`,
      };
    }
  }
  return { ok: true };
}

const ACTIVE_RECONCILABLE_SESSION_STATUSES: ReadonlySet<WorkSessionStatus> = new Set([
  "in_progress",
  "awaiting_review",
  "in_review",
  "review_in_progress",
  "resuming",
  "changes_requested",
  "stale",
  "cancelling",
]);

const HISTORICAL_COMPLETED_SESSION_STATUSES: ReadonlySet<WorkSessionStatus> = new Set([
  "completed",
  "approved",
]);

const TERMINAL_FAILED_OR_ABORTED_SESSION_STATUSES: ReadonlySet<WorkSessionStatus> = new Set([
  "failed",
  "cancelled",
  "failed_protocol",
  "rejected",
]);

export interface SessionAdmissionBindingSnapshot {
  id: string;
  workspaceSessionId: string;
  status: WorkSessionStatus;
  requiredRouteId?: string | null;
  requiredRouteTransport?: string | null;
  requiredRouteProvider?: string | null;
  requiredRouteOwnerPrincipalId?: string | null;
  authorOriginId?: string | null;
  activeOriginId?: string | null;
}

/**
 * Shared session-to-route-to-reservation consistency validator (K166-25, K166-26, K166-27).
 *
 * Enforces the full transaction-boundary invariant:
 *   Finalized enforced admission
 *     => verified reservation identity
 *     && verified non-drafting compatible session lifecycle
 *     && verified exact non-null required route bindings (including provider!)
 *     && verified applicable review authority (route, thread, preset, binding)
 *     && verified workspace and origin association.
 */
export function validateSessionAdmissionBinding(params: {
  session: SessionAdmissionBindingSnapshot | undefined;
  reservation: {
    id: string;
    workspaceSessionId: string;
    workSessionId: string;
    originId?: string;
    routeId?: string;
    reviewThreadId?: string;
  };
  plannedRoute: PlannedAdmissionRouteContract | undefined;
  liveRoute: ReviewRoute | undefined;
  liveThread?: ReviewThread;
  db?: DatabaseHandle;
}): { ok: true; lifecycleKind: "active_running" | "historical_completed" } | { ok: false; code: string; message: string; quarantine?: boolean } {
  const { session, reservation, plannedRoute, liveRoute, liveThread, db } = params;
  if (!session) {
    return {
      ok: false,
      code: "admission_session_missing",
      message: `Orphaned reservation ${reservation.id}: work session ${reservation.workSessionId} no longer exists.`,
      quarantine: true,
    };
  }
  if (session.id !== reservation.workSessionId) {
    return {
      ok: false,
      code: "admission_session_identity_mismatch",
      message: `Reservation ${reservation.id} references session ${reservation.workSessionId}, got ${session.id}.`,
      quarantine: true,
    };
  }
  if (session.workspaceSessionId !== reservation.workspaceSessionId) {
    return {
      ok: false,
      code: "admission_workspace_mismatch",
      message: `Reservation ${reservation.id} workspace ${reservation.workspaceSessionId} does not match session workspace ${session.workspaceSessionId}.`,
      quarantine: true,
    };
  }

  // K166-27: Drafting sessions MUST NEVER be certified as already-running via
  // existing-admission reconciliation — they must go through guarded `finalizeAdmission()`.
  if (session.status === "drafting") {
    return {
      ok: false,
      code: "admission_reconcile_drafting_session_forbidden",
      message: `Work session ${session.id} is still "drafting"; existing-admission reconciliation cannot finalize a drafting session without activating it via finalizeAdmission().`,
      quarantine: false,
    };
  }
  if (TERMINAL_FAILED_OR_ABORTED_SESSION_STATUSES.has(session.status)) {
    return {
      ok: false,
      code: "admission_reconcile_terminal_cleanup_required",
      message: `Work session ${session.id} is terminal ("${session.status}"); canonical cleanup/reconciliation is required instead of certifying finalized admission.`,
      quarantine: true,
    };
  }

  const isActiveRunning = ACTIVE_RECONCILABLE_SESSION_STATUSES.has(session.status);
  const isHistoricalCompleted = HISTORICAL_COMPLETED_SESSION_STATUSES.has(session.status);
  if (!isActiveRunning && !isHistoricalCompleted) {
    return {
      ok: false,
      code: "admission_reconcile_unknown_session_status",
      message: `Work session ${session.id} has unsupported status "${String(session.status)}".`,
      quarantine: true,
    };
  }

  if (!plannedRoute) {
    return {
      ok: false,
      code: "admission_plan_missing",
      message: `Reservation ${reservation.id} has no valid persisted planned route contract.`,
      quarantine: true,
    };
  }

  // Origin binding check when reservation carries an originId.
  if (reservation.originId) {
    const matchesSessionOrigin = session.authorOriginId === reservation.originId
      || session.activeOriginId === reservation.originId;
    if (!matchesSessionOrigin) {
      return {
        ok: false,
        code: "admission_session_origin_mismatch",
        message: `Reservation ${reservation.id} origin "${reservation.originId}" does not match work session ${session.id} origin bindings (author=${String(session.authorOriginId ?? null)}, active=${String(session.activeOriginId ?? null)}).`,
        quarantine: true,
      };
    }
  }

  if (isActiveRunning) {
    const planCheck = validateLiveRouteAgainstPlannedContract({
      plan: plannedRoute,
      liveRoute,
      liveThread,
      expectedWorkSessionId: reservation.workSessionId,
      expectedRouteId: reservation.routeId,
      expectedThreadId: reservation.reviewThreadId,
      requireConcreteIdentity: true,
      db,
    });
    if (!planCheck.ok) {
      return { ok: false, code: planCheck.code, message: planCheck.message, quarantine: true };
    }
  } else {
    // Historical completed/approved sessions may have closed routes/threads, but
    // the route identity, transport, provider, owner, and plan schema MUST still match.
    const activatedCheck = ActivatedAdmissionPlanSchema.safeParse(plannedRoute);
    if (!activatedCheck.success) {
      return {
        ok: false,
        code: "admission_activated_identity_incomplete",
        message: activatedCheck.error.issues.map((i) => i.message).join("; "),
        quarantine: true,
      };
    }
    if (!liveRoute) {
      return {
        ok: false,
        code: "admission_route_missing",
        message: `Historical completed session ${session.id} has no associated review route record.`,
        quarantine: true,
      };
    }
    if (liveRoute.id !== plannedRoute.expectedRouteId) {
      return {
        ok: false,
        code: "admission_route_replaced",
        message: `Planned route ${plannedRoute.expectedRouteId} does not match session route ${liveRoute.id}.`,
        quarantine: true,
      };
    }
    if (plannedRoute.expectedRouteEpoch !== null && liveRoute.routeEpoch !== plannedRoute.expectedRouteEpoch) {
      return {
        ok: false,
        code: "admission_route_epoch_mismatch",
        message: `Planned route epoch ${plannedRoute.expectedRouteEpoch} does not match session route epoch ${liveRoute.routeEpoch}.`,
        quarantine: true,
      };
    }
    if (liveRoute.deliveryTransport !== plannedRoute.deliveryTransport) {
      return {
        ok: false,
        code: "admission_route_transport_mismatch",
        message: `Route deliveryTransport mismatch (planned=${plannedRoute.deliveryTransport}, live=${liveRoute.deliveryTransport}).`,
        quarantine: true,
      };
    }
    if ((liveRoute.webuiProvider ?? null) !== plannedRoute.webuiProvider) {
      return {
        ok: false,
        code: "admission_route_provider_mismatch",
        message: `Route webuiProvider mismatch (planned=${String(plannedRoute.webuiProvider)}, live=${String(liveRoute.webuiProvider ?? null)}).`,
        quarantine: true,
      };
    }
    if (liveRoute.ownerPrincipalId !== plannedRoute.ownerPrincipalId) {
      return {
        ok: false,
        code: "admission_route_owner_mismatch",
        message: `Route ownerPrincipalId mismatch (planned=${plannedRoute.ownerPrincipalId}, live=${liveRoute.ownerPrincipalId}).`,
        quarantine: true,
      };
    }
  }

  // K166-25 & K166-26: Exact non-null comparison of ALL required route columns
  // on `work_sessions` — missing/null columns are NEVER skipped!
  const requiredBindings: ReadonlyArray<{
    field: string;
    code: string;
    actual: string | null;
    expected: string | null;
    allowNull: boolean;
  }> = [
    {
      field: "requiredRouteId",
      code: "admission_session_required_route_id_mismatch",
      actual: session.requiredRouteId ?? null,
      expected: liveRoute!.id,
      allowNull: false,
    },
    {
      field: "requiredRouteTransport",
      code: "admission_session_required_route_transport_mismatch",
      actual: session.requiredRouteTransport ?? null,
      expected: liveRoute!.deliveryTransport,
      allowNull: false,
    },
    {
      field: "requiredRouteProvider",
      code: "admission_session_required_route_provider_mismatch",
      actual: session.requiredRouteProvider ?? null,
      expected: liveRoute!.webuiProvider ?? null,
      allowNull: true,
    },
    {
      field: "requiredRouteOwnerPrincipalId",
      code: "admission_session_required_route_owner_mismatch",
      actual: session.requiredRouteOwnerPrincipalId ?? null,
      expected: liveRoute!.ownerPrincipalId,
      allowNull: false,
    },
  ];

  for (const check of requiredBindings) {
    if (!check.allowNull && check.actual === null) {
      return {
        ok: false,
        code: "admission_session_required_route_missing",
        message: `Work session ${session.id} is missing required column "${check.field}" (expected ${JSON.stringify(check.expected)}).`,
        quarantine: true,
      };
    }
    if (check.actual !== check.expected) {
      return {
        ok: false,
        code: check.code,
        message: `Work session ${session.id} "${check.field}" mismatch (session=${JSON.stringify(check.actual)}, route=${JSON.stringify(check.expected)}).`,
        quarantine: true,
      };
    }
  }

  return {
    ok: true,
    lifecycleKind: isActiveRunning ? "active_running" : "historical_completed",
  };
}
