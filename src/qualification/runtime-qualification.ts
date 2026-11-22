import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { QualificationKind } from "./runtime-receipts.js";

/** Qualification subjects are the material inputs of a claim. Two runs with
 * different subject material never share a receipt, even on the same build. */
export type QualificationSubject = Record<string, string | number | boolean | null | undefined>;

export function subjectFingerprint(kind: QualificationKind, subject: QualificationSubject): string {
  const normalised = Object.fromEntries(
    Object.entries(subject)
      .filter(([, value]) => value !== undefined && value !== null && value !== "")
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  return createHash("sha256")
    .update(JSON.stringify({ kind, subject: normalised }))
    .digest("hex");
}

export const WEBUI_SUBJECT_KEYS = [
  "buildId", "toolSurfaceVersion", "provider", "browserProfileId", "browserAuthRevision",
  "webuiProjectBindingId", "webuiProjectBindingRevision", "managedContextSha256",
] as const;

export const HERMES_SUBJECT_KEYS = [
  "buildId", "agentRegistrationId", "agentGeneration", "runtimeGeneration",
  "providerConfigSha256", "provider", "model",
] as const;

export interface QualificationIdentity {
  buildId: string;
  serverVersion: string;
  toolSurfaceVersion: string;
  workspaceAppBuildId?: string;
}

export interface WebUiSubjectMaterial {
  buildId: string;
  toolSurfaceVersion: string;
  provider?: string;
  browserProfileId?: string;
  browserAuthRevision?: string;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: string;
  managedContextSha256?: string;
}

export function deriveWebUiSubjectFingerprint(material: WebUiSubjectMaterial): string {
  return subjectFingerprint("webui_round_trip", {
    buildId: material.buildId,
    toolSurfaceVersion: material.toolSurfaceVersion,
    provider: material.provider?.trim().toLowerCase() || "chatgpt",
    browserProfileId: material.browserProfileId,
    browserAuthRevision: material.browserAuthRevision,
    webuiProjectBindingId: material.webuiProjectBindingId,
    webuiProjectBindingRevision: material.webuiProjectBindingRevision,
    managedContextSha256: material.managedContextSha256,
  });
}

/** Human-control approval qualification binds to the server build, Workspace
 * App artifact build, MCP tool surface, and browser profile/auth revision so
 * an App rebuild or browser re-auth invalidates old receipts. */
export function deriveApprovalSubjectFingerprint(input: {
  buildId: string;
  toolSurfaceVersion: string;
  workspaceAppBuildId?: string;
  browserAuthRevision?: string;
}): string {
  return subjectFingerprint("workspace_app_human_control", {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    workspaceAppBuildId: input.workspaceAppBuildId,
    browserAuthRevision: input.browserAuthRevision,
  });
}

/** Native-surface qualification binds to the server build, MCP tool surface,
 * and advertised protocol/schema versions so protocol or projector changes
 * invalidate prior receipts. */
export function deriveNativeSurfaceSubjectFingerprint(input: {
  buildId: string;
  toolSurfaceVersion: string;
  protocolVersion?: number;
  surfaceActionSchemaVersion?: number;
  hostActionSchemaVersion?: number;
}): string {
  return subjectFingerprint("native_surface_round_trip", {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    protocolVersion: input.protocolVersion ?? 1,
    surfaceActionSchemaVersion: input.surfaceActionSchemaVersion ?? 2,
    hostActionSchemaVersion: input.hostActionSchemaVersion ?? 3,
  });
}

export function deriveAgentSubjectFingerprint(
  kind: "reviewed_task_real_agent" | "worker_cancellation" | "worker_handoff" | "agent_message_round_trip",
  input: {
    buildId: string;
    agentId?: string;
    agentGeneration?: string;
    runtimeGeneration?: string;
    provider?: string;
    model?: string;
    providerConfigSha256?: string;
  },
): string {
  return subjectFingerprint(kind, {
    buildId: input.buildId,
    agentRegistrationId: input.agentId,
    agentGeneration: input.agentGeneration,
    runtimeGeneration: input.runtimeGeneration,
    provider: input.provider,
    model: input.model,
    providerConfigSha256: input.providerConfigSha256,
  });
}

/** Handoff qualification binds BOTH source and destination current environment
 * identities (agentId + generation/provider/model/config) plus the handoff
 * contract version — never ephemeral per-run hashes from the receipt itself. */
export function deriveHandoffSubjectFingerprint(input: {
  buildId: string;
  sourceAgentId?: string;
  sourceAgentGeneration?: string;
  sourceRuntimeGeneration?: string;
  sourceProvider?: string;
  sourceModel?: string;
  sourceProviderConfigSha256?: string;
  destinationAgentId?: string;
  destinationAgentGeneration?: string;
  destinationRuntimeGeneration?: string;
  destinationProvider?: string;
  destinationModel?: string;
  destinationProviderConfigSha256?: string;
  handoffContractVersion?: string;
}): string {
  return subjectFingerprint("worker_handoff", {
    buildId: input.buildId,
    sourceAgentId: input.sourceAgentId,
    sourceAgentGeneration: input.sourceAgentGeneration,
    sourceRuntimeGeneration: input.sourceRuntimeGeneration,
    sourceProvider: input.sourceProvider,
    sourceModel: input.sourceModel,
    sourceProviderConfigSha256: input.sourceProviderConfigSha256,
    destinationAgentId: input.destinationAgentId,
    destinationAgentGeneration: input.destinationAgentGeneration,
    destinationRuntimeGeneration: input.destinationRuntimeGeneration,
    destinationProvider: input.destinationProvider,
    destinationModel: input.destinationModel,
    destinationProviderConfigSha256: input.destinationProviderConfigSha256,
    handoffContractVersion: input.handoffContractVersion ?? "v1",
  });
}

/** Derive the current WebUI subject material from live SQLite tables. When
 * `workspaceSessionId` is supplied, resolves that exact workspace's Project
 * binding rather than the globally most recently updated binding. */
export function readCurrentWebUiSubjectMaterial(
  sqlite: Database.Database,
  input: {
    buildId: string;
    toolSurfaceVersion: string;
    provider?: string;
    configuredProfileId?: string;
    workspaceSessionId?: string;
  },
): WebUiSubjectMaterial {
  const provider = input.provider?.trim().toLowerCase() || "chatgpt";
  let browserProfileId = input.configuredProfileId;
  let browserAuthRevision: string | undefined;
  try {
    const profile = browserProfileId
      ? sqlite.prepare("select id, auth_revision from review_browser_profiles where id = ? limit 1").get(browserProfileId) as { id: string; auth_revision?: number } | undefined
      : sqlite.prepare("select id, auth_revision from review_browser_profiles order by updated_at desc limit 1").get() as { id: string; auth_revision?: number } | undefined;
    if (profile) {
      browserProfileId = profile.id;
      browserAuthRevision = String(profile.auth_revision ?? 1);
      try {
        const providerAuth = sqlite.prepare(
          "select auth_revision from review_browser_provider_auth where profile_id = ? and provider = ? limit 1",
        ).get(browserProfileId, provider) as { auth_revision?: number } | undefined;
        if (providerAuth && typeof providerAuth.auth_revision === "number") {
          browserAuthRevision = String(providerAuth.auth_revision);
        } else if (provider !== "chatgpt") {
          // Non-chatgpt provider has no authenticated revision yet on this profile;
          // never inherit ChatGPT's legacy auth_revision for another provider.
          browserAuthRevision = undefined;
        }
      } catch {
        // review_browser_provider_auth may not exist in older/minimal test fixtures.
      }
    }
  } catch {
    // Table may not exist in minimal test fixtures.
  }

  let webuiProjectBindingId: string | undefined;
  let webuiProjectBindingRevision: string | undefined;
  let managedContextSha256: string | undefined;
  try {
    let workspaceProjectId: string | undefined;
    if (input.workspaceSessionId) {
      const wsRow = sqlite.prepare("select project_id from workspace_sessions where id = ? limit 1")
        .get(input.workspaceSessionId) as { project_id?: string | null } | undefined;
      workspaceProjectId = wsRow?.project_id ?? undefined;
    }

    const binding = workspaceProjectId && browserProfileId
      ? sqlite.prepare(`
          select id, revision, context_policy_sha256
            from webui_project_bindings
           where workspace_project_id = ? and browser_profile_id = ? and provider = ? and status not in ('detached', 'superseded')
           order by updated_at desc limit 1
        `).get(workspaceProjectId, browserProfileId, provider) as { id: string; revision?: number; context_policy_sha256?: string } | undefined
      : browserProfileId
        ? sqlite.prepare(`
            select id, revision, context_policy_sha256
              from webui_project_bindings
             where browser_profile_id = ? and provider = ? and status not in ('detached', 'superseded')
             order by updated_at desc limit 1
          `).get(browserProfileId, provider) as { id: string; revision?: number; context_policy_sha256?: string } | undefined
        : sqlite.prepare(`
            select id, revision, context_policy_sha256
              from webui_project_bindings
             where provider = ? and status not in ('detached', 'superseded')
             order by updated_at desc limit 1
          `).get(provider) as { id: string; revision?: number; context_policy_sha256?: string } | undefined;
    if (binding) {
      webuiProjectBindingId = binding.id;
      webuiProjectBindingRevision = String(binding.revision ?? 1);
      managedContextSha256 = binding.context_policy_sha256 ?? undefined;
    }
  } catch {
    // Table may not exist in minimal test fixtures.
  }

  return {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    provider,
    browserProfileId,
    browserAuthRevision,
    webuiProjectBindingId,
    webuiProjectBindingRevision,
    managedContextSha256,
  };
}

/** Readiness facts must never be described as qualification facts. */
export function qualificationState(ready: boolean, qualified: boolean): "ready_unqualified" | "qualified" | "unready" {
  if (qualified) return "qualified";
  return ready ? "ready_unqualified" : "unready";
}
