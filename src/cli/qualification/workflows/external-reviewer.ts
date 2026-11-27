/**
 * Live `kontrol qualify external-reviewer` workflow (K-WAKE-R12-004, K-WAKE-R13-001..004).
 *
 * Drives the canonical two-round `external_reviewer_round_trip` qualification
 * lifecycle through existing Kontrol authorities without browser automation:
 *   1. Read-only preflight: active operator-confirmed deployment qualification window,
 *      packaged release identity, and active external reviewer enrollment.
 *   2. Bind the connected MCP server's live runtime identity strictly to the
 *      inspected candidate (`buildId`, `candidateContentSha256`, `toolSurfaceVersion`,
 *      `schemaContractOk`, `activeQualificationDeploymentId`) BEFORE any mutation.
 *   3. Fresh run: dispatch a bounded qualification task via canonical
 *      `submit_to_coding_agent` with `dispatchIntent: "required_delegate"`,
 *      `completionPolicy: "webui_approval_required"`, `workflowMode: "kontrol_enforced"`,
 *      `review: { transport, enrollmentId, conversationMode: "isolated_invocation", settlementMode: "reviewer_only" }`,
 *      and stable `clientMutationId`. Verify persisted route and enrollment.
 *   4. Resume (`--resume <workSessionId>`): never re-dispatches a worker; inspects
 *      durable work-session, route, and invocation state.
 *   5. Resolve existing independently recorded external execution observations
 *      (never manufacturing observations from invocation pickup timestamps). If
 *      observations are not yet recorded, persist resumable state and return
 *      `status: "awaiting_external_observations"`.
 *   6. When both rounds are settled and independently observed, admit the exact
 *      receipt via `importQualificationReceipt(..., { strict: true })`.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { inspectDatabase, type DatabaseHandle } from "../../../db/client.js";
import { resolveActiveGeneration } from "../../../deployment/active-generation.js";
import { readQualificationWindowState } from "../../../deployment/qualification-window.js";
import { mcpServerVersionFromBuildMeta } from "../../../mcp/tool-logging.js";
import { readBuildIdentity } from "../../../runtime-identity.js";
import { ExternalReviewerEnrollmentStore } from "../../../reviewer-invocation/enrollment-store.js";
import { ReviewerInvocationStore } from "../../../reviewer-invocation/invocation-store.js";
import { resolveExternalReviewerQualificationSubject } from "../../../qualification/runtime-qualification.js";
import type { SqliteQueryLike } from "../../../qualification/external-execution-observations.js";
import { QualificationProgressReporter } from "../../qualification-progress.js";
import {
  connectReviewerMcp,
  createBudgetedMcpCaller,
  fetchLiveServerIdentity,
  flagValue,
  sleep,
  type LiveServerIdentity,
} from "../context.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";
import { prepareQualificationWorkspace } from "../fixture-workspace.js";
import { importQualificationReceipt } from "../receipt-import.js";

const QUALIFICATION_TASK =
  "Create or update qualification-marker.txt with version=1, submit for external review, wait for changes_requested feedback, update to version=2, and resubmit for final approval.";

export interface ExternalReviewerQualificationPreflight {
  ok: boolean;
  blockers: string[];
  stateDir: string;
  deploymentId?: string;
  candidateBuildId?: string;
  candidateContentSha256?: string;
  expectedToolSurfaceVersion?: string;
  enrollmentId?: string;
  enrollmentGeneration?: number;
  transport?: string;
}

export interface ExternalQualificationExecution {
  qualificationId: string;
  deploymentId: string;
  candidateBuildId: string;
  candidateContentSha256: string;
  enrollmentId: string;
  enrollmentGeneration: number;
  transport: string;
  agentName: string;
  clientMutationId: string;
  workspacePath?: string;
  workspaceId?: string;
  workSessionId?: string;
  routeId?: string;
  firstInvocationId?: string;
  secondInvocationId?: string;
  observationReceiptIds?: string[];
  status: "dispatched" | "awaiting_settlement" | "awaiting_external_observations" | "qualified";
  createdAt: string;
  updatedAt: string;
}

function executionJournalDir(stateDir: string): string {
  return join(stateDir, "qualification-executions");
}

function executionJournalPath(stateDir: string, workSessionId: string): string {
  return join(executionJournalDir(stateDir), `external-reviewer-${workSessionId}.json`);
}

export function readExternalQualificationExecution(
  stateDir: string,
  workSessionId: string,
): ExternalQualificationExecution | undefined {
  const filePath = executionJournalPath(stateDir, workSessionId);
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as ExternalQualificationExecution;
  } catch {
    return undefined;
  }
}

export function writeExternalQualificationExecution(
  stateDir: string,
  record: ExternalQualificationExecution,
): string {
  const dir = executionJournalDir(stateDir);
  mkdirSync(dir, { recursive: true });
  const filePath = executionJournalPath(stateDir, record.workSessionId ?? record.qualificationId);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
  return filePath;
}

/**
 * Pure read-only preflight validator for `kontrol qualify external-reviewer`
 * (K-WAKE-R13-004: uses `inspectDatabase`, never writable `openDatabase`).
 */
export function preflightExternalReviewerQualification(input: {
  stateDir: string;
  enrollmentId: string;
  artifactPath?: string;
  now?: Date;
}): ExternalReviewerQualificationPreflight {
  const blockers: string[] = [];
  const now = input.now ?? new Date();
  const winState = readQualificationWindowState(input.stateDir);
  let deploymentId: string | undefined;
  let candidateBuildId: string | undefined;
  let candidateContentSha256: string | undefined;

  if (winState.status === "none") {
    blockers.push("No active deployment qualification window (qualification-window.json) found.");
  } else if (winState.status === "invalid") {
    blockers.push(`Deployment qualification window is invalid: ${winState.reason}`);
  } else {
    const rec = winState.record;
    if (rec.status !== "active") {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" is in status "${rec.status}", expected "active".`);
    }
    if (!rec.authorization?.operatorConfirmed) {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" lacks operator confirmation.`);
    }
    if (Date.parse(rec.expiresAt) <= now.getTime()) {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" expired at ${rec.expiresAt}.`);
    }
    if (!rec.requiredQualificationKinds.includes("external_reviewer_round_trip")) {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" does not include external_reviewer_round_trip.`);
    }
    deploymentId = rec.deploymentId;
    candidateBuildId = rec.candidateBuildId;
    candidateContentSha256 = rec.candidateContentSha256;
  }

  const active = resolveActiveGeneration({ stateDir: input.stateDir });
  const artifactPath = input.artifactPath ?? active?.artifactPath;
  const buildMeta = artifactPath ? readBuildIdentity(join(artifactPath, "build-meta.json")) : undefined;
  const expectedToolSurfaceVersion = buildMeta ? mcpServerVersionFromBuildMeta(buildMeta) : undefined;
  if (!buildMeta?.buildId || !buildMeta?.contentSha256) {
    blockers.push("Active candidate artifact build-meta.json with buildId and contentSha256 is required.");
  } else {
    if (candidateBuildId && buildMeta.buildId !== candidateBuildId) {
      blockers.push(`Active buildId "${buildMeta.buildId}" does not match qualification window candidateBuildId "${candidateBuildId}".`);
    }
    if (candidateContentSha256 && buildMeta.contentSha256 !== candidateContentSha256) {
      blockers.push("Active artifact contentSha256 does not match qualification window candidateContentSha256.");
    }
  }

  let enrollmentGeneration: number | undefined;
  let transport: string | undefined;
  let db: DatabaseHandle | undefined;
  try {
    db = inspectDatabase(input.stateDir);
    const enrollments = new ExternalReviewerEnrollmentStore(db);
    const enr = enrollments.get(input.enrollmentId);
    if (!enr) {
      blockers.push(`External reviewer enrollment "${input.enrollmentId}" was not found.`);
    } else if (enr.status !== "active") {
      blockers.push(`External reviewer enrollment "${input.enrollmentId}" is "${enr.status}", expected "active".`);
    } else {
      enrollmentGeneration = enr.generation;
      transport = enr.transport;
    }
  } catch (err) {
    blockers.push(`Read-only database inspection failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    db?.close();
  }

  return {
    ok: blockers.length === 0,
    blockers,
    stateDir: input.stateDir,
    deploymentId,
    candidateBuildId,
    candidateContentSha256,
    expectedToolSurfaceVersion,
    enrollmentId: input.enrollmentId,
    enrollmentGeneration,
    transport,
  };
}

/**
 * K-WAKE-R13-004: Strictly bind the connected MCP server's live runtime identity
 * to the locally inspected candidate and deployment BEFORE any mutating call.
 */
export function assertExactQualificationTarget(input: {
  liveRuntimeIdentity: Pick<
    LiveServerIdentity,
    | "buildId"
    | "toolSurfaceVersion"
    | "candidateContentSha256"
    | "schemaVersion"
    | "schemaContractOk"
    | "activeQualificationDeploymentId"
  >;
  candidateBuildId: string;
  candidateContentSha256: string;
  expectedToolSurfaceVersion?: string;
  expectedDeploymentId?: string;
}): void {
  const { liveRuntimeIdentity: live } = input;
  if (live.buildId !== input.candidateBuildId) {
    throw new Error(
      `Connected MCP server buildId "${live.buildId}" does not match candidate buildId "${input.candidateBuildId}"; refusing to mutate target server.`,
    );
  }
  if (live.candidateContentSha256 && live.candidateContentSha256 !== input.candidateContentSha256) {
    throw new Error(
      `Connected MCP server candidateContentSha256 "${live.candidateContentSha256}" does not match expected candidate digest "${input.candidateContentSha256}"; refusing to mutate target server.`,
    );
  }
  if (input.expectedToolSurfaceVersion && live.toolSurfaceVersion !== input.expectedToolSurfaceVersion) {
    throw new Error(
      `Connected MCP server toolSurfaceVersion "${live.toolSurfaceVersion}" does not match candidate toolSurfaceVersion "${input.expectedToolSurfaceVersion}"; refusing to mutate target server.`,
    );
  }
  if (live.schemaContractOk === false) {
    throw new Error(
      `Connected MCP server schema contract is invalid (schemaVersion=${String(live.schemaVersion ?? "unknown")}); refusing to mutate target server.`,
    );
  }
  if (
    input.expectedDeploymentId
    && live.activeQualificationDeploymentId
    && live.activeQualificationDeploymentId !== input.expectedDeploymentId
  ) {
    throw new Error(
      `Connected MCP server active qualification deployment "${live.activeQualificationDeploymentId}" does not match expected deployment "${input.expectedDeploymentId}"; refusing to mutate target server.`,
    );
  }
}

export interface ResolvedExecutionObservations {
  complete: boolean;
  observationIds: string[];
  missingInvocationIds: string[];
}

/**
 * K-WAKE-R13-002: Discover or validate independently recorded external execution
 * observations from SQLite. Never creates or synthesizes observations.
 */
export function resolveExistingExecutionObservations(
  sqlite: SqliteQueryLike,
  input: {
    deploymentId: string;
    buildId: string;
    candidateContentSha256: string;
    enrollmentId: string;
    enrollmentGeneration: number;
    invocations: Array<{ id: string; claimGeneration?: number; pickedUpAt?: string }>;
    providedObservationIds?: Array<string | undefined>;
  },
): ResolvedExecutionObservations {
  const resolved: string[] = [];
  const missing: string[] = [];

  for (let idx = 0; idx < input.invocations.length; idx++) {
    const inv = input.invocations[idx]!;
    const explicitId = input.providedObservationIds?.[idx]?.trim();
    if (explicitId) {
      const row = sqlite.prepare(`
        select id,
               invocation_id as invocationId,
               enrollment_id as enrollmentId,
               enrollment_generation as enrollmentGeneration,
               claim_generation as claimGeneration,
               build_id as buildId,
               deployment_id as deploymentId,
               candidate_content_sha256 as candidateContentSha256,
               observed_invocation_claimed_at as observedInvocationClaimedAt,
               observation_kind as observationKind
          from external_execution_observations
         where id = ?
         limit 1
      `).get(explicitId) as {
        id?: string;
        invocationId?: string;
        enrollmentId?: string;
        enrollmentGeneration?: number;
        claimGeneration?: number | null;
        buildId?: string;
        deploymentId?: string | null;
        candidateContentSha256?: string | null;
        observedInvocationClaimedAt?: string;
        observationKind?: string;
      } | undefined;
      if (
        !row?.id
        || row.invocationId !== inv.id
        || row.enrollmentId !== input.enrollmentId
        || row.enrollmentGeneration !== input.enrollmentGeneration
        || (inv.claimGeneration !== undefined && row.claimGeneration !== inv.claimGeneration)
        || row.buildId !== input.buildId
        || row.deploymentId !== input.deploymentId
        || row.candidateContentSha256 !== input.candidateContentSha256
        || (inv.pickedUpAt && row.observedInvocationClaimedAt !== inv.pickedUpAt)
        || (row.observationKind !== "provider_attested" && row.observationKind !== "operator_controlled")
      ) {
        throw new Error(
          `Provided observation "${explicitId}" is not a valid independently recorded observation for invocation "${inv.id}" (deployment=${input.deploymentId}, build=${input.buildId}, enrollment=${input.enrollmentId}@${input.enrollmentGeneration}).`,
        );
      }
      resolved.push(row.id);
      continue;
    }

    const row = sqlite.prepare(`
      select id
        from external_execution_observations
       where invocation_id = ?
         and enrollment_id = ?
         and enrollment_generation = ?
         and build_id = ?
         and deployment_id = ?
         and candidate_content_sha256 = ?
         and observation_kind in ('provider_attested', 'operator_controlled')
         and (? is null or claim_generation = ?)
         and (? is null or observed_invocation_claimed_at = ?)
       order by created_at desc
       limit 1
    `).get(
      inv.id,
      input.enrollmentId,
      input.enrollmentGeneration,
      input.buildId,
      input.deploymentId,
      input.candidateContentSha256,
      inv.claimGeneration ?? null,
      inv.claimGeneration ?? null,
      inv.pickedUpAt ?? null,
      inv.pickedUpAt ?? null,
    ) as { id?: string } | undefined;

    if (row?.id) {
      resolved.push(row.id);
    } else {
      missing.push(inv.id);
    }
  }

  return {
    complete: missing.length === 0 && resolved.length === input.invocations.length,
    observationIds: resolved,
    missingInvocationIds: missing,
  };
}

function validatePersistedExternalRouteAndSession(
  sqlite: SqliteQueryLike,
  input: {
    workSessionId: string;
    expectedEnrollmentId: string;
    expectedTransport: string;
    expectedRouteId?: string;
    requireActiveRoute: boolean;
  },
): { routeId: string } {
  const ws = sqlite.prepare(`
    select id, completion_policy as completionPolicy, workflow_mode as workflowMode
      from work_sessions
     where id = ?
     limit 1
  `).get(input.workSessionId) as {
    id?: string;
    completionPolicy?: string;
    workflowMode?: string;
  } | undefined;
  if (!ws?.id) {
    throw new Error(`Work session "${input.workSessionId}" was not found in durable state.`);
  }
  if (ws.completionPolicy !== "webui_approval_required") {
    throw new Error(
      `Work session "${input.workSessionId}" has completionPolicy "${String(ws.completionPolicy)}", expected "webui_approval_required".`,
    );
  }
  if (ws.workflowMode !== "kontrol_enforced") {
    throw new Error(
      `Work session "${input.workSessionId}" has workflowMode "${String(ws.workflowMode)}", expected "kontrol_enforced".`,
    );
  }

  const route = sqlite.prepare(`
    select id,
           status,
           reviewer_transport as reviewerTransport,
           enrollment_id as enrollmentId,
           settlement_mode as settlementMode
      from review_routes
     where work_session_id = ?
     order by updated_at desc
     limit 1
  `).get(input.workSessionId) as {
    id?: string;
    status?: string;
    reviewerTransport?: string | null;
    enrollmentId?: string | null;
    settlementMode?: string | null;
  } | undefined;
  if (!route?.id) {
    throw new Error(`No persisted external review route found for work session "${input.workSessionId}".`);
  }
  if (input.expectedRouteId && route.id !== input.expectedRouteId) {
    throw new Error(
      `Returned reviewRouteId "${input.expectedRouteId}" does not match persisted route "${route.id}" for work session "${input.workSessionId}".`,
    );
  }
  if (input.requireActiveRoute && route.status !== "active") {
    throw new Error(`Persisted review route "${route.id}" is "${String(route.status)}", expected "active".`);
  }
  if (route.enrollmentId !== input.expectedEnrollmentId) {
    throw new Error(
      `Persisted review route "${route.id}" is bound to enrollment "${String(route.enrollmentId)}", expected "${input.expectedEnrollmentId}".`,
    );
  }
  if (route.reviewerTransport !== input.expectedTransport) {
    throw new Error(
      `Persisted review route "${route.id}" uses transport "${String(route.reviewerTransport)}", expected "${input.expectedTransport}".`,
    );
  }
  if (route.settlementMode !== "reviewer_only") {
    throw new Error(
      `Persisted review route "${route.id}" uses settlementMode "${String(route.settlementMode)}", expected "reviewer_only".`,
    );
  }
  return { routeId: route.id };
}

export interface ExternalReviewerQualificationDeps {
  client?: Client;
  stateDir?: string;
  artifactPath?: string;
  importReceipt?: typeof importQualificationReceipt;
}

export async function executeExternalReviewerQualification(
  args: string[],
  deps?: ExternalReviewerQualificationDeps,
): Promise<Record<string, unknown>> {
  const enrollmentId = flagValue(args, "--enrollment-id")?.trim();
  if (!enrollmentId) {
    throw new Error("kontrol qualify external-reviewer requires --enrollment-id <id>");
  }
  const resumeWorkSessionId = flagValue(args, "--resume")?.trim();
  const agentName = flagValue(args, "--agent")?.trim() ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const providedObs1 = flagValue(args, "--obs1")?.trim();
  const providedObs2 = flagValue(args, "--obs2")?.trim();
  const providedMutationId = flagValue(args, "--mutation-id")?.trim();
  const noWait = args.includes("--no-wait");
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });
  const deadlinePolicy = resolveQualificationDeadlinePolicy(args);
  const budget = createQualificationRunBudget(deadlinePolicy);
  const callBudgeted = createBudgetedMcpCaller(budget);

  const ownsClient = !deps?.client;
  let client: Client;
  let stateDir: string;
  if (deps?.client) {
    client = deps.client;
    stateDir = deps.stateDir ?? process.env.KONTROL_STATE_DIR ?? "";
    if (!stateDir) throw new Error("executeExternalReviewerQualification requires stateDir when injecting client");
  } else {
    const conn = await connectReviewerMcp(budget);
    client = conn.client;
    stateDir = deps?.stateDir ?? conn.config.stateDir;
  }

  try {
    progress.emit("core_readiness", "started", `Validating active deployment window and enrollment ${enrollmentId}`);
    const preflight = preflightExternalReviewerQualification({
      stateDir,
      enrollmentId,
      artifactPath: deps?.artifactPath,
    });
    if (!preflight.ok) {
      throw new Error(`External reviewer qualification preflight failed:\n  - ${preflight.blockers.join("\n  - ")}`);
    }

    const live = await fetchLiveServerIdentity(client, budget);
    assertExactQualificationTarget({
      liveRuntimeIdentity: live,
      candidateBuildId: preflight.candidateBuildId!,
      candidateContentSha256: preflight.candidateContentSha256!,
      expectedToolSurfaceVersion: preflight.expectedToolSurfaceVersion,
      expectedDeploymentId: preflight.deploymentId,
    });

    let workSessionId: string;
    let routeId: string;
    let execution: ExternalQualificationExecution;

    if (resumeWorkSessionId) {
      workSessionId = resumeWorkSessionId;
      const prior = readExternalQualificationExecution(stateDir, workSessionId);
      if (prior) {
        if (prior.enrollmentId !== enrollmentId) {
          throw new Error(
            `Resumed qualification "${workSessionId}" belongs to enrollment "${prior.enrollmentId}", not "${enrollmentId}".`,
          );
        }
        if (prior.candidateBuildId !== preflight.candidateBuildId || prior.deploymentId !== preflight.deploymentId) {
          throw new Error(
            `Resumed qualification "${workSessionId}" belongs to build="${prior.candidateBuildId}" deployment="${prior.deploymentId}", not current candidate build="${preflight.candidateBuildId}" deployment="${preflight.deploymentId}".`,
          );
        }
      }
      const inspectDb = inspectDatabase(stateDir);
      try {
        const verified = validatePersistedExternalRouteAndSession(inspectDb.sqlite, {
          workSessionId,
          expectedEnrollmentId: enrollmentId,
          expectedTransport: preflight.transport!,
          expectedRouteId: prior?.routeId,
          requireActiveRoute: false,
        });
        routeId = verified.routeId;
      } finally {
        inspectDb.close();
      }
      const nowIso = new Date().toISOString();
      execution = {
        qualificationId: prior?.qualificationId ?? `extqual_${workSessionId}`,
        deploymentId: preflight.deploymentId!,
        candidateBuildId: preflight.candidateBuildId!,
        candidateContentSha256: preflight.candidateContentSha256!,
        enrollmentId,
        enrollmentGeneration: preflight.enrollmentGeneration!,
        transport: preflight.transport!,
        agentName: prior?.agentName ?? agentName,
        clientMutationId: prior?.clientMutationId ?? `ext-qual:${workSessionId}`,
        workspacePath: prior?.workspacePath,
        workspaceId: prior?.workspaceId,
        workSessionId,
        routeId,
        firstInvocationId: prior?.firstInvocationId,
        secondInvocationId: prior?.secondInvocationId,
        observationReceiptIds: prior?.observationReceiptIds,
        status: prior?.status ?? "awaiting_settlement",
        createdAt: prior?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      progress.emit("settlement", "started", `Resuming external reviewer qualification on ${workSessionId} (route ${routeId})`);
    } else {
      const ws = prepareQualificationWorkspace(args, "external-reviewer");
      const openRes = await callBudgeted(client, "open_workspace", {
        path: ws.workspacePath,
        mode: "checkout",
      }, { phase: "admission" });
      const workspaceId = String(openRes.workspaceId ?? "");
      if (!workspaceId) throw new Error("open_workspace did not return a workspaceId");

      const qualificationId = `extqual_${randomUUID()}`;
      const qualificationMutationId = providedMutationId || `ext-qual:${preflight.deploymentId}:${enrollmentId}:${qualificationId}`;

      progress.emit("worker_execution", "started", `Dispatching ${agentName} for external_reviewer_round_trip`);
      const dispatchRes = await callBudgeted(client, "submit_to_coding_agent", {
        workspaceId,
        agentName,
        taskKind: "implementation",
        dispatchIntent: "required_delegate",
        completionPolicy: "webui_approval_required",
        workflowMode: "kontrol_enforced",
        qualificationKind: "external_reviewer_round_trip",
        review: {
          transport: preflight.transport,
          enrollmentId,
          conversationMode: "isolated_invocation",
          settlementMode: "reviewer_only",
        },
        clientMutationId: qualificationMutationId,
        task: QUALIFICATION_TASK,
      }, { phase: "execution" });

      const dispatchStatus = String(dispatchRes.status ?? "");
      if (dispatchStatus === "unavailable" || dispatchStatus === "failed" || dispatchStatus === "uncertain") {
        throw new Error(
          `submit_to_coding_agent did not establish an accepted required_delegate execution (status=${dispatchStatus}, reason=${String(dispatchRes.reason ?? dispatchRes.error ?? "unknown")}).`,
        );
      }

      workSessionId = String(dispatchRes.workSessionId ?? "");
      if (!workSessionId) throw new Error("submit_to_coding_agent did not return workSessionId");
      const returnedRouteId = typeof dispatchRes.reviewRouteId === "string" && dispatchRes.reviewRouteId.trim()
        ? dispatchRes.reviewRouteId.trim()
        : undefined;

      const inspectDb = inspectDatabase(stateDir);
      try {
        const verified = validatePersistedExternalRouteAndSession(inspectDb.sqlite, {
          workSessionId,
          expectedEnrollmentId: enrollmentId,
          expectedTransport: preflight.transport!,
          expectedRouteId: returnedRouteId,
          requireActiveRoute: true,
        });
        routeId = verified.routeId;
      } finally {
        inspectDb.close();
      }

      const nowIso = new Date().toISOString();
      execution = {
        qualificationId,
        deploymentId: preflight.deploymentId!,
        candidateBuildId: preflight.candidateBuildId!,
        candidateContentSha256: preflight.candidateContentSha256!,
        enrollmentId,
        enrollmentGeneration: preflight.enrollmentGeneration!,
        transport: preflight.transport!,
        agentName,
        clientMutationId: qualificationMutationId,
        workspacePath: ws.workspacePath,
        workspaceId,
        workSessionId,
        routeId,
        status: "dispatched",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      writeExternalQualificationExecution(stateDir, execution);
      progress.emit("settlement", "started", `Waiting for two independently initiated external reviewer rounds on ${workSessionId}`);
    }

    const deadlineMs = noWait ? Date.now() : Date.now() + deadlinePolicy.reviewMs;
    const readSettledInvocations = () => {
      const db = inspectDatabase(stateDir);
      try {
        const invStore = new ReviewerInvocationStore(db);
        return invStore
          .listByWorkSession(workSessionId)
          .filter((i) => i.state === "settled" && i.submissionId)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      } finally {
        db.close();
      }
    };

    let settled = readSettledInvocations();
    while (settled.length < 2 && Date.now() < deadlineMs) {
      await sleep(2000);
      settled = readSettledInvocations();
    }

    if (settled.length < 2) {
      execution = {
        ...execution,
        ...(settled[0] ? { firstInvocationId: settled[0].id } : {}),
        status: "awaiting_settlement",
        updatedAt: new Date().toISOString(),
      };
      writeExternalQualificationExecution(stateDir, execution);
      return {
        ok: false,
        status: "awaiting_settlement",
        qualificationId: execution.qualificationId,
        workSessionId,
        routeId,
        deploymentId: preflight.deploymentId,
        observedSettledInvocations: settled.map((i) => i.id),
        nextCommand: `kontrol qualify external-reviewer --enrollment-id ${enrollmentId} --resume ${workSessionId}`,
      };
    }

    const inv1 = settled[0]!;
    const inv2 = settled[1]!;

    const db = inspectDatabase(stateDir);
    try {
      const observations = resolveExistingExecutionObservations(db.sqlite, {
        deploymentId: preflight.deploymentId!,
        buildId: live.buildId,
        candidateContentSha256: preflight.candidateContentSha256!,
        enrollmentId,
        enrollmentGeneration: preflight.enrollmentGeneration!,
        invocations: [
          { id: inv1.id, claimGeneration: inv1.claimGeneration, pickedUpAt: inv1.pickedUpAt },
          { id: inv2.id, claimGeneration: inv2.claimGeneration, pickedUpAt: inv2.pickedUpAt },
        ],
        providedObservationIds: [providedObs1, providedObs2],
      });

      if (!observations.complete) {
        execution = {
          ...execution,
          firstInvocationId: inv1.id,
          secondInvocationId: inv2.id,
          observationReceiptIds: observations.observationIds,
          status: "awaiting_external_observations",
          updatedAt: new Date().toISOString(),
        };
        writeExternalQualificationExecution(stateDir, execution);
        return {
          ok: false,
          status: "awaiting_external_observations",
          qualificationId: execution.qualificationId,
          workSessionId,
          routeId,
          deploymentId: preflight.deploymentId,
          invocationIds: [inv1.id, inv2.id],
          missingObservationInvocationIds: observations.missingInvocationIds,
          resolvedObservationReceiptIds: observations.observationIds,
          nextCommand: `kontrol qualify external-reviewer --enrollment-id ${enrollmentId} --resume ${workSessionId} --obs1 <observation-id-1> --obs2 <observation-id-2>`,
        };
      }

      const loadSubProvenance = (subId: string) => {
        const row = db.sqlite.prepare(`
          select s.id as submissionId,
                 s.producer_run_id as runId,
                 s.producer_attempt_number as attemptNumber,
                 s.producer_agent_id as agentId,
                 s.producer_execution_identity_sha256 as executionIdentitySha256,
                 a.execution_identity_source as identitySource
            from work_session_submissions s
            left join acp_run_dispatch_attempts a
              on a.run_id = s.producer_run_id and a.attempt_number = s.producer_attempt_number
           where s.id = ?
           limit 1
        `).get(subId) as Record<string, unknown> | undefined;
        if (!row) throw new Error(`Missing canonical submission provenance for ${subId}`);
        return row;
      };

      const subj = resolveExternalReviewerQualificationSubject(db.sqlite, {
        buildId: live.buildId,
        toolSurfaceVersion: live.toolSurfaceVersion,
        enrollmentId,
        stateDir,
        protocol: inv1.protocol,
      });
      if (!subj.ok) {
        throw new Error(`Unable to resolve canonical external qualification subject: ${subj.code} (${subj.missingFields.join(", ")})`);
      }

      const receiptPayload = {
        kind: "external_reviewer_round_trip",
        buildId: live.buildId,
        serverVersion: live.serverVersion,
        toolSurfaceVersion: live.toolSurfaceVersion,
        subjectFingerprint: subj.fingerprint,
        status: "passed",
        workSessionId,
        routeId: inv1.routeId,
        evidence: {
          enrollmentId,
          enrollmentGeneration: preflight.enrollmentGeneration,
          transport: preflight.transport,
          firstInvocationId: inv1.id,
          firstSubmissionId: inv1.submissionId,
          firstSettlementReceiptId: inv1.id,
          secondInvocationId: inv2.id,
          secondSubmissionId: inv2.submissionId,
          secondSettlementReceiptId: inv2.id,
          workerExecutionIdentities: [
            loadSubProvenance(inv1.submissionId!),
            loadSubProvenance(inv2.submissionId!),
          ],
          browserAutomationUsed: false,
          executionOriginEvidence: {
            observationReceiptIds: observations.observationIds,
          },
        },
      };

      const receiptDir = join(stateDir, "qualification-receipts");
      mkdirSync(receiptDir, { recursive: true });
      const receiptPath = join(receiptDir, `external-reviewer-${workSessionId}.json`);
      writeFileSync(receiptPath, `${JSON.stringify(receiptPayload, null, 2)}\n`, "utf8");
      const importer = deps?.importReceipt ?? importQualificationReceipt;
      const imported = importer(receiptPath, { strict: true });

      execution = {
        ...execution,
        firstInvocationId: inv1.id,
        secondInvocationId: inv2.id,
        observationReceiptIds: observations.observationIds,
        status: "qualified",
        updatedAt: new Date().toISOString(),
      };
      writeExternalQualificationExecution(stateDir, execution);

      progress.emit("terminal_verification", "ok", `Admitted external_reviewer_round_trip receipt ${String(imported.id)}`);
      return {
        ok: true,
        status: "qualified",
        qualificationId: execution.qualificationId,
        workSessionId,
        routeId,
        deploymentId: preflight.deploymentId,
        receiptPath,
        receipt: imported,
      };
    } finally {
      db.close();
    }
  } finally {
    if (ownsClient) {
      await client.close();
    }
  }
}

export async function runQualifyExternalReviewer(args: string[]): Promise<Record<string, unknown>> {
  return executeExternalReviewerQualification(args);
}
