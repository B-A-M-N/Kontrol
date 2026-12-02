import { createHash } from "node:crypto";
import { createAgentRegistryManager, type AgentRegistryManager } from "../acp-registry.js";
import type { DatabaseHandle } from "../db/client.js";
import {
  QUALIFICATION_KINDS,
  RuntimeQualificationReceiptStore,
  type QualificationKind,
  type QualificationReceipt,
} from "./runtime-receipts.js";
import {
  resolveExternalReviewerQualificationSubject,
  type ReviewedTaskExecutionMode,
} from "./runtime-qualification.js";
import { normalizeQualificationContext } from "./qualification-context.js";
import {
  AmbiguousQualificationTargetError,
  UnconfiguredQualificationTargetError,
  resolveExternalQualificationTarget,
  resolveQualificationSubject,
  resolveWebUiSubjectMaterialForContext,
} from "./subject-resolver.js";
import {
  diagnoseReceiptMismatch,
  type QualificationFieldMismatch,
} from "./receipt-matcher.js";

/**
 * K17/transport-independent correction: the default required set contains
 * ONLY capability-independent qualifications. WebUI round trip, WebUI
 * human control, and native surface round trip are OPTIONAL legacy-compatible
 * transports — required only when the deployment contract explicitly declares
 * those capabilities. This is the architectural point of K-WAKE: durable
 * external reviewer invocation removes the mandatory WebUI/browser dependency,
 * so a browser-free deployment must be able to become operationally qualified
 * without WebUI round-trip evidence.
 *
 * Mandatory in every profile: reviewed_task_real_agent, worker_cancellation
 * (controlled workers), worker_handoff when handoff is supported. Optional
 * (capability-dependent): webui_round_trip, workspace_app_human_control,
 * native_surface_round_trip, persistent_review_loop,
 * multi_participant_federation, agent_message_round_trip,
 * external_reviewer_round_trip (required for external-orchestration
 * deployments via the capability contract — never "qualified because
 * optional").
 */
export const DEFAULT_REQUIRED_QUALIFICATION_KINDS: readonly QualificationKind[] = [
  "reviewed_task_real_agent",
  "worker_cancellation",
] as const;

/** Capability tokens that make a transport-qualification kind REQUIRED. */
const CAPABILITY_TO_KIND: ReadonlyArray<readonly [readonly string[], QualificationKind]> = [
  [["persistent-review", "persistent_review_loop"], "persistent_review_loop"],
  [["participant-federation", "multi_participant_federation"], "multi_participant_federation"],
  [["agent-message-round-trip", "agent_message_round_trip"], "agent_message_round_trip"],
  [["worker-handoff", "worker_handoff"], "worker_handoff"],
  // K18-019: the human authorization LIFECYCLE is a core capability — the
  // Workspace App is one presentation path, the owner CLI fallback and
  // native approval interfaces are others. Declaring the specific surface
  // requires that surface's own qualification; `human-control` alone
  // requires the generic authorization lifecycle evidence.
  [["human-control", "workspace_app_human_control", "workspace-app"], "workspace_app_human_control"],
  [["webui-supervised-execution", "webui_round_trip"], "webui_round_trip"],
  [["native-surface", "native_surface_round_trip"], "native_surface_round_trip"],
  // K18-018: event-driven and interchangeability capabilities.
  [["external-reviewer", "external_reviewer_round_trip"], "external_reviewer_round_trip"],
  [["mcp-events", "event-driven-review", "event_driven_review"], "external_reviewer_round_trip"],
  [["provider-interchangeability", "cross-provider-continuation", "cross_provider_continuation"], "external_reviewer_round_trip"],
];

/** Qualification kinds that always stay required (capability-independent). */
const ALWAYS_REQUIRED_KINDS: readonly QualificationKind[] = ["reviewed_task_real_agent", "worker_cancellation"];

/**
 * K17: an enabled browser transport that FAILS qualification must never be
 * silently dropped from the required set (disabling a required feature must
 * not turn a failed qualification green). Changing the deployment contract is
 * an explicit operator operation — the capability tokens above come only from
 * operator-controlled configuration (KONTROL_REQUIRED_CAPABILITIES /
 * config.json / deployment profile), never from runtime health.
 */
export { CAPABILITY_TO_KIND, ALWAYS_REQUIRED_KINDS };

export interface ConfiguredAgentContract {
  id?: string;
  name?: string;
  capabilities?: readonly string[];
}

export type OperationalQualificationItemState =
  | "qualified"
  | "missing"
  | "stale"
  | "unavailable";

export interface ExternalReviewWorkerReadiness {
  taskDispatchSupported: boolean;
  codeModificationSupported: boolean;
  submissionSupported: boolean;
  continuationSupported: "verified" | "advertised" | "unsupported" | "unknown";
  adapterGenerationCurrent: boolean;
}

export interface ExternalQualificationReadiness {
  installationReady: boolean;
  compatibleWorkerAvailable: boolean;
  continuationSupported: boolean;
  externalHostVerified: boolean;
  workerReadiness?: ExternalReviewWorkerReadiness;
}

export interface OperationalQualificationItem {
  kind: QualificationKind;
  required: boolean;
  state: OperationalQualificationItemState;
  availableToExecute: boolean;
  expectedSubjectFingerprint: string;
  subjectMaterial?: Record<string, string>;
  mismatchedFields?: QualificationFieldMismatch[];
  receiptId?: string;
  reason?: string;
  externalReadiness?: ExternalQualificationReadiness;
}

export interface ReviewedTaskModeQualificationStatus {
  state: OperationalQualificationItemState;
  expectedSubjectFingerprint: string;
  receiptId?: string;
  reason?: string;
}

export interface OperationalQualificationStatus {
  buildId: string;
  toolSurfaceVersion: string;
  deploymentProfile?: string;
  qualified: boolean;
  items: OperationalQualificationItem[];
  reviewedTaskModes?: {
    directReviewer: ReviewedTaskModeQualificationStatus;
    webuiSupervised: ReviewedTaskModeQualificationStatus;
  };
}

export interface EvaluateOperationalQualificationInput {
  db: DatabaseHandle;
  buildIdentity: string | { buildId: string; workspaceAppBuildId?: string };
  /** Authoritative tool-surface identity; never inferred from the local package. */
  toolSurfaceVersion: string;
  deploymentProfile?: string;
  defaultConversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
  configuredAgents?: readonly ConfiguredAgentContract[];
  requiredCapabilities?: readonly string[];
  requiredKinds?: readonly QualificationKind[];
  requireAgentMessageReceipt?: boolean;
  requirePersistentReviewLoop?: boolean;
  configuredProfileId?: string;
  webuiProvider?: string;
  webuiSettlementMode?: "reviewer_only" | "delivery_scoped_client";
  webuiReturnPathPrincipalId?: string;
  webuiConnectorIdentity?: string;
  reviewedTaskMode?: ReviewedTaskExecutionMode;
  workspaceSessionId?: string;
  targetAgentName?: string;
  handoffFrom?: string;
  handoffTo?: string;
  subjectOverrides?: Partial<Record<QualificationKind, string>>;
  at?: string;
}

function persistedAgentsDeclaringCapability(db: DatabaseHandle, capability: string): boolean {
  try {
    const rows = db.sqlite.prepare(
      "select capabilities_json from agent_registry where role = 'agent'",
    ).all() as Array<{ capabilities_json?: string | null }>;
    for (const row of rows) {
      if (!row.capabilities_json) continue;
      try {
        const caps = JSON.parse(row.capabilities_json) as unknown;
        if (Array.isArray(caps) && caps.includes(capability)) return true;
      } catch {
        // ignore malformed row
      }
    }
  } catch {
    // agent_registry table may not exist in minimal fixtures
  }
  return false;
}

/**
 * Derive required qualification kinds strictly from the deployment/capability
 * contract — NEVER from live worker liveness. An offline worker makes a
 * required qualification `availableToExecute: false`, never "not required".
 */
export function resolveRequiredQualificationKinds(options: {
  db: DatabaseHandle;
  deploymentProfile?: string;
  defaultConversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
  configuredAgents?: readonly ConfiguredAgentContract[];
  requiredCapabilities?: readonly string[];
  requiredKinds?: readonly QualificationKind[];
  requireAgentMessageReceipt?: boolean;
  requirePersistentReviewLoop?: boolean;
}): Set<QualificationKind> {
  if (options.requiredKinds && options.requiredKinds.length > 0) {
    for (const kind of options.requiredKinds) {
      if (!QUALIFICATION_KINDS.includes(kind)) {
        throw new Error(`unknown qualification kind: ${kind}`);
      }
    }
    return new Set(options.requiredKinds);
  }

  const required = new Set<QualificationKind>(DEFAULT_REQUIRED_QUALIFICATION_KINDS);
  // Section 12 / K17: map explicit deployment capability declarations to
  // required qualification gates through ONE matrix. Missing/unavailable
  // capabilities NEVER silently downgrade to optional, and an OPTIONAL
  // transport (WebUI, native surface) is required only when the operator
  // explicitly declares it in the deployment contract.
  const capSet = new Set((options.requiredCapabilities ?? []).map((c) => c.trim().toLowerCase()));
  for (const [tokens, kind] of CAPABILITY_TO_KIND) {
    if (tokens.some((token) => capSet.has(token))) required.add(kind);
  }
  // K17/Q-001: a deployment that declares durable external orchestration
  // (explicit env/config flag or an actual external-invocation target) MUST
  // qualify the external reviewer round trip — never "qualified because
  // optional".
  if ((options as { requireExternalReviewerRoundTrip?: boolean }).requireExternalReviewerRoundTrip === true) {
    required.add("external_reviewer_round_trip");
  }
  // Q-001: declaring the external-reviewer capability in the deployment
  // capability contract makes the external_reviewer_round_trip qualification
  // REQUIRED — the route is never "qualified because optional". Enable it via
  // KONTROL_REQUIRED_CAPABILITIES=external-reviewer (or config.json).
  if (options.defaultConversationMode === "persistent_project_thread"
    || options.defaultConversationMode === "persistent_session_thread"
    || options.requirePersistentReviewLoop === true) {
    required.add("persistent_review_loop");
  }
  const configuredDeclaresReplyResume = (options.configuredAgents ?? []).some(
    (agent) => Array.isArray(agent.capabilities) && agent.capabilities.includes("native-reply-resume"),
  );
  const contractDeclaresReplyResume = (options.requiredCapabilities ?? []).includes("native-reply-resume");
  const persistedDeclaresReplyResume = persistedAgentsDeclaringCapability(options.db, "native-reply-resume");
  const webuiSupervised = options.deploymentProfile === "webui_supervised";
  const unattendedExternal = options.deploymentProfile === "unattended_orchestration"
    || options.deploymentProfile === "external_reviewer"
    || options.deploymentProfile === "isolated_qualification";
  // K17 & K-O28-008: a WebUI-supervised or unattended-orchestration deployment
  // profile EXPLICITLY declares its orchestration contract, so its persistent
  // review-loop or external-reviewer round-trip qualification is REQUIRED —
  // never "qualified because optional". `workspace_only` stays valid for direct
  // workspace access only.
  if (webuiSupervised) {
    required.add("webui_round_trip");
    required.add("workspace_app_human_control");
    required.add("native_surface_round_trip");
    required.add("persistent_review_loop");
  }
  if (unattendedExternal) {
    required.add("external_reviewer_round_trip");
  }
  if (
    webuiSupervised
    || options.requireAgentMessageReceipt === true
    || configuredDeclaresReplyResume
    || contractDeclaresReplyResume
    || persistedDeclaresReplyResume
  ) {
    required.add("agent_message_round_trip");
  }
  return required;
}

/**
 * K19-009: capability-SPECIFIC evidence requirements. Declaring
 * `mcp-events`, `event-driven-review`, `provider-interchangeability`, or
 * `cross-provider-continuation` maps to external_reviewer_round_trip, but a
 * generic external-reviewer receipt must NOT satisfy all three. Each declared
 * capability carries its own evidence predicate evaluated against the
 * qualifying receipt's verified evidence.
 */
export interface ExternalReviewerCapabilityRequirement {
  /** Transport the qualifying receipt must have used. */
  transport?: "scheduled_pull" | "mcp_events" | "https_webhook" | "email_relay";
  /** Receipt evidence must prove an event-triggered (not scheduled) pickup. */
  requireEventTriggeredPickup?: boolean;
  /** Receipt evidence must prove cross-provider replacement (both rounds on
   * distinct provider installations under an authorized replacement). */
  requireProviderReplacement?: boolean;
}

const CAPABILITY_EVIDENCE_REQUIREMENTS: Readonly<Record<string, ExternalReviewerCapabilityRequirement>> = {
  "mcp-events": { transport: "mcp_events", requireEventTriggeredPickup: true },
  "event-driven-review": { transport: "mcp_events", requireEventTriggeredPickup: true },
  "event_driven_review": { transport: "mcp_events", requireEventTriggeredPickup: true },
  "provider-interchangeability": { requireProviderReplacement: true },
  "cross-provider-continuation": { requireProviderReplacement: true },
  "cross_provider_continuation": { requireProviderReplacement: true },
};

/**
 * Evaluate a qualifying external_reviewer_round_trip receipt's evidence
 * against the capability-specific requirements. Returns a reason string when
 * the evidence does NOT satisfy the declared capability, undefined otherwise.
 */
export function evaluateExternalReviewerCapabilityEvidence(
  declaredCapabilities: readonly string[] | undefined,
  receiptEvidenceJson: string,
): string | undefined {
  if (!declaredCapabilities || declaredCapabilities.length === 0) return undefined;
  const requirements: ExternalReviewerCapabilityRequirement[] = [];
  for (const raw of declaredCapabilities) {
    const req = CAPABILITY_EVIDENCE_REQUIREMENTS[raw.trim().toLowerCase()];
    if (req) requirements.push(req);
  }
  if (requirements.length === 0) return undefined;
  let evidence: Record<string, unknown>;
  try {
    evidence = JSON.parse(receiptEvidenceJson) as Record<string, unknown>;
  } catch {
    return "receipt evidence is not parseable JSON; capability-specific predicates cannot be evaluated";
  }
  for (const req of requirements) {
    if (req.transport && evidence.transport !== req.transport) {
      return `declared capability requires transport "${req.transport}" but the qualifying receipt used "${String(evidence.transport ?? "unknown")}"`;
    }
    if (req.requireEventTriggeredPickup) {
      // K20-004: invocation mode describes the INTENDED mechanism; it is never
      // execution evidence. Event-triggered pickup requires the authoritative
      // verifier to establish the causal chain (accepted event delivery ->
      // external observation -> authenticated claim) — projected as
      // `eventTriggeredPickup: true` by
      // verifyExternalReviewerRoundTripEvidenceInDb.
      const eventTriggered = evidence.eventTriggeredPickup === true;
      if (!eventTriggered) {
        return "declared event-driven capability requires causal event-triggered pickup evidence (eventTriggeredPickup=true established by the authoritative verifier from accepted delivery -> observation -> claim); invocation mode alone does not qualify";
      }
    }
    if (req.requireProviderReplacement) {
      const replacement = evidence.crossProviderReplacement as Record<string, unknown> | undefined;
      if (!replacement || typeof replacement !== "object") {
        return "declared provider-interchangeability capability requires crossProviderReplacement evidence (two distinct installations + authorized replacement transaction); a single-provider receipt does not qualify";
      }
      for (const field of ["round1Provider", "round2Provider", "replacementTransactionId"]) {
        if (typeof replacement[field] !== "string" || !(replacement[field] as string).trim()) {
          return `declared provider-interchangeability capability requires crossProviderReplacement.${field}`;
        }
      }
      if (replacement.round1Provider === replacement.round2Provider) {
        return "cross-provider qualification requires two DISTINCT provider installations";
      }
    }
  }
  return undefined;
}

/**
 * K19-013: surface-SPECIFIC human-control evidence. Declaring
 * `workspace-app` (the specific surface) requires the qualifying
 * workspace_app_human_control receipt's evidence to prove that surface's
 * presentation lifecycle. Declaring only `human-control` accepts any
 * presentation surface (owner CLI fallback, native provider approval
 * interface, Workspace App) — the generic authorization lifecycle.
 */
export function evaluateHumanControlSurfaceEvidence(
  declaredCapabilities: readonly string[] | undefined,
  receiptEvidenceJson: string,
): string | undefined {
  if (!declaredCapabilities?.length) return undefined;
  const declaresWorkspaceAppSurface = declaredCapabilities.some(
    (c) => c.trim().toLowerCase() === "workspace-app"
      || c.trim().toLowerCase() === "workspace_app_human_control",
  );
  if (!declaresWorkspaceAppSurface) return undefined;
  let evidence: Record<string, unknown>;
  try {
    evidence = JSON.parse(receiptEvidenceJson) as Record<string, unknown>;
  } catch {
    return "workspace_app_human_control receipt evidence is not parseable; surface predicate cannot be evaluated";
  }
  const declared = typeof evidence.presentationSurface === "string"
    ? evidence.presentationSurface.trim().toLowerCase()
    : "workspace_app";
  if (declared !== "workspace_app") {
    return `deployment declares the Workspace App surface but the qualifying receipt presented through "${declared}"; that surface requires its own qualification`;
  }
  for (const phase of ["approveOnce", "deny"]) {
    const entry = evidence[phase] as Record<string, unknown> | undefined;
    if (!entry) continue;
    if (entry.sawPresented !== true || entry.sawAcknowledged !== true) {
      return `deployment declares the Workspace App surface; the qualifying receipt's ${phase} phase lacks Workspace App presentation lifecycle evidence (sawPresented/sawAcknowledged)`;
    }
  }
  return undefined;
}

/**
 * Evaluate the operational qualification posture of a Kontrol deployment
 * against its exact build, tool surface, and subject fingerprints.
 *
 * Separation of concerns:
 *   - `required`: derived from deployment/capability contract (independent of liveness)
 *   - `availableToExecute`: derived from live runtime state (workers/browser profile)
 *   - `state`: derived from current, non-expired operational receipts in SQLite
 */
export function evaluateOperationalQualification(
  input: EvaluateOperationalQualificationInput,
): OperationalQualificationStatus {
  const buildId = typeof input.buildIdentity === "string"
    ? input.buildIdentity
    : input.buildIdentity.buildId;
  const workspaceAppBuildId = typeof input.buildIdentity === "string"
    ? undefined
    : input.buildIdentity.workspaceAppBuildId;
  const toolSurfaceVersion = input.toolSurfaceVersion.trim();
  if (!toolSurfaceVersion) {
    throw new Error("Operational qualification requires an explicit toolSurfaceVersion; refusing a local package-version fallback.");
  }

  const store = new RuntimeQualificationReceiptStore(input.db.db);
  // Derive required kinds BEFORE consulting the live agent registry so any
  // liveness/TTL pruning on `agent_registry` can never drop a requirement.
  const requiredSet = resolveRequiredQualificationKinds({
    db: input.db,
    deploymentProfile: input.deploymentProfile,
    defaultConversationMode: input.defaultConversationMode,
    configuredAgents: input.configuredAgents,
    requiredCapabilities: input.requiredCapabilities,
    requiredKinds: input.requiredKinds,
    requireAgentMessageReceipt: input.requireAgentMessageReceipt,
    requirePersistentReviewLoop: input.requirePersistentReviewLoop,
    ...(Boolean((input as { requireExternalReviewerRoundTrip?: boolean }).requireExternalReviewerRoundTrip)
      ? { requireExternalReviewerRoundTrip: true }
      : {}),
  } as Parameters<typeof resolveRequiredQualificationKinds>[0]);
  let registry: AgentRegistryManager | undefined;
  try {
    registry = createAgentRegistryManager(input.db);
    const aliveWorkers = registry.listAlive().filter((a) => a.role === "agent");

    const qualContext = normalizeQualificationContext({
      stateDir: (input as { stateDir?: string }).stateDir,
      deploymentProfile: input.deploymentProfile,
      requiredCapabilities: input.requiredCapabilities,
      requiredKinds: input.requiredKinds,
      configuredAgents: input.configuredAgents,
      defaultConversationMode: input.defaultConversationMode,
      requireAgentMessageReceipt: input.requireAgentMessageReceipt,
      requirePersistentReviewLoop: input.requirePersistentReviewLoop,
      requireExternalReviewerRoundTrip: (input as { requireExternalReviewerRoundTrip?: boolean }).requireExternalReviewerRoundTrip,
      configuredProfileId: input.configuredProfileId,
      webuiProvider: input.webuiProvider,
      webuiSettlementMode: input.webuiSettlementMode,
      webuiReturnPathPrincipalId: input.webuiReturnPathPrincipalId,
      webuiConnectorIdentity: input.webuiConnectorIdentity,
      reviewerTarget: (input as { reviewerTarget?: import("./qualification-context.js").QualificationReviewerTarget }).reviewerTarget,
      enrollmentId: (input as { enrollmentId?: string }).enrollmentId,
      reviewedTaskMode: input.reviewedTaskMode,
      workspaceSessionId: input.workspaceSessionId,
      targetAgentName: input.targetAgentName,
      handoffFrom: input.handoffFrom,
      handoffTo: input.handoffTo,
    });

    const defaultWebuiSubject = resolveWebUiSubjectMaterialForContext({
      db: input.db,
      buildId,
      toolSurfaceVersion,
      context: qualContext,
      stateDir: qualContext.stateDir,
    });

    const resolveTargetWorker = (kind: QualificationKind, candidateReceiptAgentId?: string) => {
      if (qualContext.targetAgentName) {
        return aliveWorkers.find((a) => a.name === qualContext.targetAgentName || a.id === qualContext.targetAgentName);
      }
      if (candidateReceiptAgentId) {
        return aliveWorkers.find((a) => a.id === candidateReceiptAgentId);
      }
      if (kind === "agent_message_round_trip") {
        return aliveWorkers.find((a) => Array.isArray(a.capabilities) && a.capabilities.includes("native-reply-resume"));
      }
      return undefined;
    };

    const resolveAliveByNameOrId = (ref: string | undefined) => {
      if (!ref) return undefined;
      return aliveWorkers.find((a) => a.id === ref || a.name === ref);
    };

    const resolveSubjectFor = (kind: QualificationKind, latestReceipt?: QualificationReceipt, executionMode?: "direct_reviewer" | "webui_supervised") =>
      resolveQualificationSubject({
        db: input.db,
        registry: registry!,
        aliveWorkers,
        buildId,
        workspaceAppBuildId,
        toolSurfaceVersion,
        context: qualContext,
        kind,
        latestReceipt,
        subjectOverride: input.subjectOverrides?.[kind],
        ...(executionMode ? { executionMode } : {}),
      });

    const INCOMPATIBLE_CONTINUATION_CAPABILITIES = new Set([
      "read_only_only",
      "read-only-only",
      "read_only_audit",
      "read-only-audit",
      "audit_only",
      "audit-only",
      "inspect_only",
      "inspect-only",
      "no_continuation",
      "no-continuation",
      "no_review_continuation",
      "no-review-continuation",
    ]);
    // K-WAKE-R11-007 & K-WAKE-R12-009: Separate worker capability dimensions
    // explicitly. Provider naming NEVER counts as proof of continuation support;
    // continuation is `"verified"` (current passing reviewed-task receipt),
    // `"advertised"` (explicit continuation capability), `"unsupported"`, or `"unknown"`.
    const POSITIVE_CODE_MOD_CAPABILITIES = new Set([
      "code_edit",
      "code-edit",
      "workspace_edit",
      "workspace-edit",
      "code_execution",
      "code-execution",
      "coding",
      "edit",
      "write",
      "acp_worker",
      "acp-worker",
    ]);
    const EXPLICIT_CONTINUATION_CAPABILITIES = new Set([
      "continuation",
      "review_loop",
      "review-loop",
      "submit_review",
      "submit-review",
      "native-reply-resume",
      "native_reply_resume",
    ]);
    const EXPLICIT_SUBMISSION_CAPABILITIES = new Set([
      "continuation",
      "review_loop",
      "review-loop",
      "submit_review",
      "submit-review",
      "submit_for_review",
      "submit-for-review",
    ]);
    // K-WAKE-R13-006: Use the canonical current receipt authority (`store.current`)
    // bound to exact build, toolSurfaceVersion, unexpired interval, operational
    // assuranceClass, and worker subjectFingerprint — never raw `store.list()`.
    const hasCurrentVerifiedReviewedTask = (worker: { id: string; name: string; capabilities?: string[] }): boolean => {
      for (const executionMode of ["direct_reviewer", "webui_supervised"] as const) {
        try {
          const workerSubject = resolveQualificationSubject({
            db: input.db,
            registry: registry!,
            aliveWorkers,
            buildId,
            workspaceAppBuildId,
            toolSurfaceVersion,
            context: { ...qualContext, targetAgentName: worker.name },
            kind: "reviewed_task_real_agent",
            executionMode,
          });
          const cur = store.current({
            kind: "reviewed_task_real_agent",
            buildId,
            subjectFingerprint: workerSubject.expectedSubjectFingerprint,
            toolSurfaceVersion,
            at: input.at,
          });
          if (cur && (!cur.agentId || cur.agentId === worker.id)) {
            return true;
          }
        } catch {
          // Subject unresolved for this execution mode; continue checking.
        }
      }
      return false;
    };
    const resolveWorkerReviewExecutionReadiness = (worker: { id: string; name: string; capabilities?: string[] }) => {
      const caps = (worker.capabilities ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean);
      const meta = registry?.getAgentAdapterMetadata(worker.id);
      const adapterGenerationCurrent = !(meta?.adapterBuildId && meta.adapterBuildId !== buildId);
      if (caps.some((c) => INCOMPATIBLE_CONTINUATION_CAPABILITIES.has(c))) {
        return {
          compatible: false,
          readiness: {
            taskDispatchSupported: false,
            codeModificationSupported: false,
            submissionSupported: false,
            continuationSupported: "unsupported" as const,
            adapterGenerationCurrent,
          },
        };
      }
      const codeModificationSupported = caps.some((c) => POSITIVE_CODE_MOD_CAPABILITIES.has(c));
      const advertisesContinuation = caps.some((c) => EXPLICIT_CONTINUATION_CAPABILITIES.has(c));
      const advertisesSubmission = caps.some((c) => EXPLICIT_SUBMISSION_CAPABILITIES.has(c));
      const verifiedContinuation = adapterGenerationCurrent && hasCurrentVerifiedReviewedTask(worker);
      const continuationState: "verified" | "advertised" | "unsupported" | "unknown" = verifiedContinuation
        ? "verified"
        : advertisesContinuation
          ? "advertised"
          : "unknown";
      const taskDispatchSupported = codeModificationSupported || advertisesContinuation || verifiedContinuation;
      const submissionSupported = verifiedContinuation || advertisesSubmission;
      const compatible = taskDispatchSupported && adapterGenerationCurrent;
      return {
        compatible,
        readiness: {
          taskDispatchSupported,
          codeModificationSupported,
          submissionSupported,
          continuationSupported: continuationState,
          adapterGenerationCurrent,
        },
      };
    };

    const evaluateExternalReadiness = (): ExternalQualificationReadiness => {
      const target = resolveExternalQualificationTarget({
        db: input.db,
        context: qualContext,
        candidateWorkspaceSessionId: qualContext.workspaceSessionId,
      });
      let installationReady = false;
      if (target.status === "resolved") {
        const resolved = resolveExternalReviewerQualificationSubject(input.db.sqlite, {
          buildId,
          toolSurfaceVersion,
          enrollmentId: target.enrollmentId,
          stateDir: qualContext.stateDir,
          protocol: target.protocol,
          subscriptionId: target.subscriptionId,
        });
        installationReady = resolved.ok;
      }
      const candidateWorkers = input.targetAgentName
        ? aliveWorkers.filter((a) => a.name === input.targetAgentName || a.id === input.targetAgentName)
        : aliveWorkers;
      const evaluated = candidateWorkers.map((w) => resolveWorkerReviewExecutionReadiness(w));
      const bestCompatible = evaluated.find((r) => r.compatible && (r.readiness.continuationSupported === "verified" || r.readiness.continuationSupported === "advertised"))
        ?? evaluated.find((r) => r.compatible)
        ?? evaluated[0];
      const compatibleWorkerAvailable = evaluated.some((r) => r.compatible);
      const continuationSupported = evaluated.some(
        (r) => r.compatible && (r.readiness.continuationSupported === "verified" || r.readiness.continuationSupported === "advertised"),
      );
      return {
        installationReady,
        compatibleWorkerAvailable,
        continuationSupported,
        externalHostVerified: false,
        ...(bestCompatible ? { workerReadiness: bestCompatible.readiness } : {}),
      };
    };

    const isAvailableToExecute = (kind: QualificationKind): boolean => {
      if (kind === "workspace_app_human_control") return true;
      if (kind === "webui_round_trip") return Boolean(defaultWebuiSubject.browserProfileId);
      if (kind === "persistent_review_loop") return Boolean(defaultWebuiSubject.browserProfileId) && aliveWorkers.length > 0;
      if (kind === "external_reviewer_round_trip") {
        // K-WAKE-R8-012, R10-007 & R12-009: Separate installation/transport readiness from
        // compatible worker availability and continuation proof!
        const readiness = evaluateExternalReadiness();
        return readiness.installationReady && readiness.compatibleWorkerAvailable;
      }
      if (
        kind === "native_surface_round_trip"
        || kind === "reviewed_task_real_agent"
        || kind === "worker_cancellation"
      ) {
        if (input.targetAgentName) {
          return aliveWorkers.some((a) => a.name === input.targetAgentName || a.id === input.targetAgentName);
        }
        return aliveWorkers.length > 0;
      }
      if (kind === "worker_handoff") {
        if (input.handoffFrom && input.handoffTo) {
          return Boolean(resolveAliveByNameOrId(input.handoffFrom) && resolveAliveByNameOrId(input.handoffTo));
        }
        return aliveWorkers.length >= 2;
      }
      if (kind === "agent_message_round_trip") {
        return aliveWorkers.some((a) => Array.isArray(a.capabilities) && a.capabilities.includes("native-reply-resume"));
      }
      if (kind === "multi_participant_federation") {
        return aliveWorkers.length > 0;
      }
      return false;
    };

    const crossGenerationDriftFor = (kind: QualificationKind, latestReceipt?: QualificationReceipt): string | undefined => {
      if (kind === "webui_round_trip" || kind === "persistent_review_loop" || kind === "workspace_app_human_control") {
        return undefined;
      }
      const workersToCheck = (() => {
        if (kind === "worker_handoff") {
          let srcRef = input.handoffFrom;
          let dstRef = input.handoffTo;
          if ((!srcRef || !dstRef) && latestReceipt) {
            try {
              const ev = JSON.parse(latestReceipt.evidenceJson) as Record<string, unknown>;
              if (!srcRef && typeof ev.sourceAgentId === "string") srcRef = ev.sourceAgentId;
              if (!dstRef && typeof ev.destinationAgentId === "string") dstRef = ev.destinationAgentId;
            } catch {
              // ignore malformed evidence
            }
          }
          const resolved = [resolveAliveByNameOrId(srcRef), resolveAliveByNameOrId(dstRef)].filter(Boolean);
          return resolved.length > 0 ? resolved : aliveWorkers;
        }
        const target = resolveTargetWorker(kind, latestReceipt?.agentId);
        return target ? [target] : aliveWorkers;
      })();
      for (const worker of workersToCheck) {
        if (!worker) continue;
        const meta = registry!.getAgentAdapterMetadata(worker.id);
        if (meta?.adapterBuildId && meta.adapterBuildId !== buildId) {
          return `cross-generation drift: adapter ${worker.name} build=${meta.adapterBuildId} does not match core build=${buildId}`;
        }
      }
      return undefined;
    };

    const items: OperationalQualificationItem[] = QUALIFICATION_KINDS.map((kind) => {
      const required = requiredSet.has(kind);
      const externalReadiness = kind === "external_reviewer_round_trip" ? evaluateExternalReadiness() : undefined;
      const availableToExecute = kind === "external_reviewer_round_trip"
        ? Boolean(externalReadiness?.installationReady && externalReadiness?.compatibleWorkerAvailable)
        : isAvailableToExecute(kind);
      const requestedWebUiProvider = input.webuiProvider?.trim().toLowerCase();
      const allPrior = (kind === "webui_round_trip" || kind === "persistent_review_loop") && requestedWebUiProvider
        ? store.list(kind, 20)
        : store.list(kind, 1);
      const prior = (kind === "webui_round_trip" || kind === "persistent_review_loop") && requestedWebUiProvider
        ? allPrior.filter((r) => (r.provider ?? "chatgpt").trim().toLowerCase() === requestedWebUiProvider)
        : allPrior;
      const priorAnyProvider = allPrior;
      let resolvedSubject: ReturnType<typeof resolveSubjectFor>;
      try {
        resolvedSubject = resolveSubjectFor(kind, prior[0]);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const isDirectReason = error instanceof AmbiguousQualificationTargetError
          || error instanceof UnconfiguredQualificationTargetError;
        return {
          kind,
          required,
          state: required ? "missing" : "unavailable",
          availableToExecute: false,
          expectedSubjectFingerprint: "",
          reason: isDirectReason ? msg : `qualification target unresolved: ${msg}`,
          ...(externalReadiness ? { externalReadiness } : {}),
        };
      }
      const expectedSubjectFingerprint = resolvedSubject.expectedSubjectFingerprint;
      const subjectMaterial = resolvedSubject.subjectMaterial;
      const driftReason = crossGenerationDriftFor(kind, prior[0]);
      if (driftReason) {
        return {
          kind,
          required,
          state: "stale",
          availableToExecute,
          expectedSubjectFingerprint,
          ...(subjectMaterial ? { subjectMaterial } : {}),
          reason: driftReason,
        };
      }
      const current = store.current({
        kind,
        buildId,
        subjectFingerprint: expectedSubjectFingerprint,
        toolSurfaceVersion,
        at: input.at,
      });

      if (current) {
        // K19-009: a current receipt qualifies the KIND, but capability-
        // SPECIFIC predicates (mcp-events transport, cross-provider
        // replacement, Workspace App presentation surface) must ALSO be
        // satisfied by its verified evidence.
        const capabilityGap = kind === "external_reviewer_round_trip"
          ? evaluateExternalReviewerCapabilityEvidence(
              input.requiredCapabilities,
              current.evidenceJson,
            )
          : kind === "workspace_app_human_control"
            ? evaluateHumanControlSurfaceEvidence(
                input.requiredCapabilities,
                current.evidenceJson,
              )
            : undefined;
        if (capabilityGap && required) {
          return {
            kind,
            required,
            state: "stale",
            availableToExecute,
            expectedSubjectFingerprint,
            ...(subjectMaterial ? { subjectMaterial } : {}),
            receiptId: current.id,
            reason: `receipt ${current.id} does not satisfy declared capability evidence: ${capabilityGap}`,
            ...(externalReadiness ? { externalReadiness: { ...externalReadiness, externalHostVerified: true } } : {}),
          };
        }
        return {
          kind,
          required,
          state: "qualified",
          availableToExecute,
          expectedSubjectFingerprint,
          ...(subjectMaterial ? { subjectMaterial } : {}),
          receiptId: current.id,
          ...(externalReadiness ? { externalReadiness: { ...externalReadiness, externalHostVerified: true } } : {}),
        };
      }

      if (prior.length > 0 || priorAnyProvider.length > 0) {
        const diag = diagnoseReceiptMismatch({
          latestReceipt: prior[0] ?? priorAnyProvider[0],
          expectedBuildId: buildId,
          expectedToolSurfaceVersion: toolSurfaceVersion,
          expectedSubjectFingerprint,
          expectedSubjectMaterial: resolvedSubject.subjectMaterial,
          at: input.at,
        });
        return {
          kind,
          required,
          state: "stale",
          availableToExecute,
          expectedSubjectFingerprint,
          ...(subjectMaterial ? { subjectMaterial } : {}),
          ...(diag.mismatchedFields.length > 0 ? { mismatchedFields: diag.mismatchedFields } : {}),
          reason: diag.summary,
          ...(externalReadiness ? { externalReadiness } : {}),
        };
      }

      if (!required) {
        return {
          kind,
          required: false,
          state: "unavailable",
          availableToExecute,
          expectedSubjectFingerprint,
          ...(subjectMaterial ? { subjectMaterial } : {}),
          reason: "not required by current deployment contract",
          ...(externalReadiness ? { externalReadiness } : {}),
        };
      }

      return {
        kind,
        required: true,
        state: "missing",
        availableToExecute,
        expectedSubjectFingerprint,
        ...(subjectMaterial ? { subjectMaterial } : {}),
        reason: availableToExecute
          ? "no receipt of this kind"
          : "no receipt of this kind (required runtime target currently unavailable)",
        ...(externalReadiness ? { externalReadiness } : {}),
      };
    });

    const qualified = items
      .filter((item) => item.required)
      .every((item) => item.state === "qualified");

    // Always project both reviewed_task_real_agent execution modes independently
    // so direct-reviewer receipts never mask an unqualified WebUI-supervised path.
    const recentReviewedReceipts = store.list("reviewed_task_real_agent", 20);
    // K-150-009: both execution-mode subjects come from the one canonical resolver.
    const directReviewedSubject = resolveSubjectFor("reviewed_task_real_agent", recentReviewedReceipts[0], "direct_reviewer");
    const webuiSupervisedSubject = resolveSubjectFor("reviewed_task_real_agent", recentReviewedReceipts[0], "webui_supervised");
    const directSubjectFp = directReviewedSubject.expectedSubjectFingerprint;
    const webuiSupervisedSubjectFp = webuiSupervisedSubject.expectedSubjectFingerprint;
    const directCurrent = store.current({
      kind: "reviewed_task_real_agent",
      buildId,
      subjectFingerprint: directSubjectFp,
      toolSurfaceVersion,
      at: input.at,
    });
    const webuiSupervisedCurrent = store.current({
      kind: "reviewed_task_real_agent",
      buildId,
      subjectFingerprint: webuiSupervisedSubjectFp,
      toolSurfaceVersion,
      at: input.at,
    });
    const hasPriorDirect = recentReviewedReceipts.some((r) => {
      try { return (JSON.parse(r.evidenceJson) as { webuiSupervised?: boolean }).webuiSupervised !== true; } catch { return true; }
    });
    const hasPriorWebUi = recentReviewedReceipts.some((r) => {
      try { return (JSON.parse(r.evidenceJson) as { webuiSupervised?: boolean }).webuiSupervised === true; } catch { return false; }
    });
    const reviewedTaskModes = {
      directReviewer: directCurrent
        ? { state: "qualified" as const, expectedSubjectFingerprint: directSubjectFp, receiptId: directCurrent.id }
        : {
            state: hasPriorDirect ? "stale" as const : "missing" as const,
            expectedSubjectFingerprint: directSubjectFp,
            reason: hasPriorDirect
              ? `no current passed direct_reviewer receipt for build=${buildId}`
              : "no direct_reviewer receipt",
          },
      webuiSupervised: webuiSupervisedCurrent
        ? { state: "qualified" as const, expectedSubjectFingerprint: webuiSupervisedSubjectFp, receiptId: webuiSupervisedCurrent.id }
        : {
            state: hasPriorWebUi ? "stale" as const : "missing" as const,
            expectedSubjectFingerprint: webuiSupervisedSubjectFp,
            reason: hasPriorWebUi
              ? `no current passed webui_supervised receipt for build=${buildId}`
              : "no webui_supervised receipt (direct_reviewer receipts do not satisfy WebUI-supervised qualification)",
          },
    };

    return {
      buildId,
      toolSurfaceVersion,
      ...(input.deploymentProfile ? { deploymentProfile: input.deploymentProfile } : {}),
      qualified,
      items,
      reviewedTaskModes,
    };
  } finally {
    registry?.close();
  }
}
