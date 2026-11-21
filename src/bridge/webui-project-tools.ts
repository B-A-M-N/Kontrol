/**
 * Back-slice WebUI Project binding administration tools (P0 / P1).
 *
 * Uses the single server-composed `config.webuiProjectService` (backed by the
 * real `ReviewerBrowserController` adapter). Automated WebUI reviewers are
 * denied ALL of these endpoints (including read-only `get_webui_project_binding`).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import type { BridgeConfig } from "./context.js";
import { registerMutationAppTool } from "./app-tool.js";
import { forbidden, isReviewer, livePrincipalId } from "./shared.js";
import { createWebUiProjectBindingStore } from "../webui-projects/store.js";

function denyAutomatedReviewer(config: BridgeConfig, toolName: string) {
  if (config.connectionContext?.webuiAutomation) {
    return {
      content: [{ type: "text" as const, text: `Automated WebUI reviewers are not permitted to invoke project administration tool "${toolName}".` }],
      isError: true as const,
    };
  }
  return undefined;
}

export function registerWebUiProjectTools(server: McpServer, config: BridgeConfig): void {
  const getStore = () => (config.db ? createWebUiProjectBindingStore(config.db) : undefined);

  registerAppTool(
    server,
    "get_webui_project_binding",
    {
      title: "Get WebUI Project binding",
      description: "Inspect the durable local workspace_projects <-> WebUI Project binding for a workspace session.",
      inputSchema: {
        workspaceSessionId: z.string().min(1),
        browserProfileId: z.string().min(1).optional(),
      },
      outputSchema: {
        bound: z.boolean(),
        binding: z.unknown().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceSessionId, browserProfileId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "get_webui_project_binding");
      const automatedDenied = denyAutomatedReviewer(config, "get_webui_project_binding");
      if (automatedDenied) return automatedDenied;
      const store = getStore();
      if (!store) return { content: [{ type: "text" as const, text: "WebUI project store unavailable." }], isError: true };
      const binding = store.getForWorkspaceSession(workspaceSessionId, browserProfileId);
      return {
        content: [{ type: "text" as const, text: binding ? `Bound to WebUI Project ${binding.webuiProjectTitle ?? binding.webuiProjectKey ?? binding.id} (${binding.status}).` : "No WebUI Project binding found for this workspace." }],
        structuredContent: { bound: Boolean(binding), ...(binding ? { binding } : {}) },
      };
    },
  );

  registerMutationAppTool(
    server,
    "ensure_webui_project_binding",
    {
      title: "Ensure WebUI Project binding",
      description: "Resolve or provision a verified WebUI Project binding for a local workspace project.",
      inputSchema: {
        workspaceProjectId: z.string().min(1),
        browserProfileId: z.string().min(1).optional(),
        allowCreate: z.boolean().optional(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { ok: z.boolean(), binding: z.unknown().optional(), code: z.string().optional() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workspaceProjectId, browserProfileId, allowCreate }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "ensure_webui_project_binding");
      const service = config.webuiProjectService;
      if (!service) return { content: [{ type: "text" as const, text: "WebUI project service unavailable." }], structuredContent: { ok: false, code: "webui_project_service_unavailable" }, isError: true };
      const res = await service.ensureBinding({
        workspaceProjectId,
        browserProfileId,
        actingPrincipalId: livePrincipalId(config),
        allowCreate,
      });
      if (!res.ok) {
        return { content: [{ type: "text" as const, text: `${res.code}: ${res.message}` }], structuredContent: { ok: false, code: res.code, binding: res.binding }, isError: true };
      }
      return {
        content: [{ type: "text" as const, text: `WebUI Project binding ${res.binding.id} is active.` }],
        structuredContent: { ok: true, binding: res.binding },
      };
    },
  );

  registerMutationAppTool(
    server,
    "attach_webui_project",
    {
      title: "Attach existing WebUI Project",
      description: "Inspect a selected ChatGPT Project tab, install and read-back verify Kontrol managed instructions, and persist a verified binding to a local workspace project.",
      inputSchema: {
        workspaceProjectId: z.string().min(1),
        browserProfileId: z.string().min(1).optional(),
        targetId: z.string().min(1).optional(),
        allowSharedProject: z.boolean().optional(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { ok: z.boolean(), binding: z.unknown().optional(), code: z.string().optional() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workspaceProjectId, browserProfileId, targetId, allowSharedProject }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "attach_webui_project");
      const service = config.webuiProjectService;
      if (!service) return { content: [{ type: "text" as const, text: "WebUI project service unavailable." }], structuredContent: { ok: false, code: "webui_project_service_unavailable" }, isError: true };
      const res = await service.attachExistingProject({
        workspaceProjectId,
        browserProfileId,
        actingPrincipalId: livePrincipalId(config),
        targetId,
        allowSharedProject,
      });
      if (!res.ok) {
        return { content: [{ type: "text" as const, text: `${res.code}: ${res.message}` }], structuredContent: { ok: false, code: res.code, binding: res.binding }, isError: true };
      }
      return {
        content: [{ type: "text" as const, text: `Attached WebUI Project ${res.binding.webuiProjectKey} to ${workspaceProjectId}.` }],
        structuredContent: { ok: true, binding: res.binding },
      };
    },
  );

  registerMutationAppTool(
    server,
    "sync_webui_project_context",
    {
      title: "Sync WebUI Project managed context",
      description: "Read current WebUI Project instructions, replace the single Kontrol managed context block while preserving user instructions, read back and verify the SHA-256.",
      inputSchema: {
        bindingId: z.string().min(1),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { ok: z.boolean(), binding: z.unknown().optional(), code: z.string().optional() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ bindingId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "sync_webui_project_context");
      const service = config.webuiProjectService;
      if (!service) return { content: [{ type: "text" as const, text: "WebUI project service unavailable." }], structuredContent: { ok: false, code: "webui_project_service_unavailable" }, isError: true };
      const res = await service.syncProjectContext({ bindingId, actingPrincipalId: livePrincipalId(config) });
      if (!res.ok) {
        return { content: [{ type: "text" as const, text: `${res.code}: ${res.message}` }], structuredContent: { ok: false, code: res.code, binding: res.binding }, isError: true };
      }
      return {
        content: [{ type: "text" as const, text: `Synchronized managed context for WebUI Project binding ${res.binding.id}.` }],
        structuredContent: { ok: true, binding: res.binding },
      };
    },
  );

  registerMutationAppTool(
    server,
    "reconcile_webui_project_binding",
    {
      title: "Reconcile uncertain WebUI Project binding",
      description: "Inspect an exact candidate WebUI Project after uncertain provisioning, prove identity and managed context, and commit the binding without creating duplicates.",
      inputSchema: {
        bindingId: z.string().min(1),
        targetId: z.string().min(1).optional(),
        allowSharedProject: z.boolean().optional(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { ok: z.boolean(), binding: z.unknown().optional(), code: z.string().optional() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ bindingId, targetId, allowSharedProject }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "reconcile_webui_project_binding");
      const service = config.webuiProjectService;
      if (!service) return { content: [{ type: "text" as const, text: "WebUI project service unavailable." }], structuredContent: { ok: false, code: "webui_project_service_unavailable" }, isError: true };
      const res = await service.reconcileUncertainBinding({
        bindingId,
        targetId,
        allowSharedProject,
        actingPrincipalId: livePrincipalId(config),
      });
      if (!res.ok) {
        return { content: [{ type: "text" as const, text: `${res.code}: ${res.message}` }], structuredContent: { ok: false, code: res.code, binding: res.binding }, isError: true };
      }
      return {
        content: [{ type: "text" as const, text: `Reconciled WebUI Project binding ${res.binding.id} to active.` }],
        structuredContent: { ok: true, binding: res.binding },
      };
    },
  );

  registerMutationAppTool(
    server,
    "refresh_webui_project_binding",
    {
      title: "Refresh WebUI Project binding",
      description: "Re-verify an existing WebUI Project binding against the live browser profile.",
      inputSchema: {
        bindingId: z.string().min(1),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { ok: z.boolean(), binding: z.unknown().optional(), code: z.string().optional() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ bindingId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "refresh_webui_project_binding");
      const service = config.webuiProjectService;
      if (!service) return { content: [{ type: "text" as const, text: "WebUI project service unavailable." }], structuredContent: { ok: false, code: "webui_project_service_unavailable" }, isError: true };
      const res = await service.refreshBinding(bindingId, { actingPrincipalId: livePrincipalId(config) });
      if (!res.ok) {
        return { content: [{ type: "text" as const, text: `${res.code}: ${res.message}` }], structuredContent: { ok: false, code: res.code }, isError: true };
      }
      return {
        content: [{ type: "text" as const, text: `Refreshed WebUI Project binding ${res.binding.id}.` }],
        structuredContent: { ok: true, binding: res.binding },
      };
    },
  );

  registerMutationAppTool(
    server,
    "detach_webui_project",
    {
      title: "Detach WebUI Project binding",
      description: "Tombstone the local Kontrol binding without deleting the remote WebUI Project. Refuses if active routes, browser turns, or pending decisions still reference it.",
      inputSchema: {
        bindingId: z.string().min(1),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { detached: z.boolean(), bindingId: z.string(), reason: z.string().optional() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ bindingId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "detach_webui_project");
      const service = config.webuiProjectService;
      if (!service) return { content: [{ type: "text" as const, text: "WebUI project service unavailable." }], structuredContent: { detached: false, bindingId, reason: "webui_project_service_unavailable" }, isError: true };
      const res = service.detachBinding(bindingId, { actingPrincipalId: livePrincipalId(config) });
      if (!res.detached) {
        return {
          content: [{ type: "text" as const, text: res.reason ?? `Could not detach binding ${bindingId}.` }],
          structuredContent: { detached: false, bindingId, reason: res.reason },
          isError: true,
        };
      }
      return {
        content: [{ type: "text" as const, text: `Detached WebUI Project binding ${bindingId} (remote project was not deleted).` }],
        structuredContent: { detached: true, bindingId },
      };
    },
  );
}
