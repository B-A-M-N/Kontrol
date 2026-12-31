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
  // Require strict ISO-8601 UTC/offset date-time format so Date.parse quirks never slip through.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value.trim())) {
    return null;
  }
  const ms = Date.parse(value.trim());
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

export function validateAdmissionLease(
  reservation: { leaseToken?: string | null; leaseExpiresAt?: string | null },
  expectedToken: string,
  nowMs: number = Date.now(),
): { ok: true; leaseExpiresAtMs: number } | { ok: false; code: "lease_mismatch" | "lease_invalid" | "lease_expired"; message: string } {
  if (!expectedToken || reservation.leaseToken !== expectedToken) {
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
  if (plan.reviewTarget === "webui" && plan.deliveryTransport !== "native_cdp") {
    return {
      ok: false,
      code: "admission_review_target_mismatch",
      message: `reviewTarget "webui" requires deliveryTransport "native_cdp", got "${plan.deliveryTransport}".`,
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
