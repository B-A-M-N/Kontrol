/**
 * WebUiReviewBootstrap — preflight/resolution authority for native browser
 * (`native_cdp`) review routes and `begin_supervised_work(webui_guarded)`.
 *
 * Preflight policy:
 *  1. Resolves existing workspace -> WebUI Project binding via the canonical
 *     `resolveReviewContextForWorkspace()` resolver (fails closed on ambiguity
 *     or invalid/stale bindings; never picks "latest").
 *  2. If 1 active verified private isolated binding exists -> selects it with
 *     canonical default `persistent_project_thread` (or explicit caller mode).
 *  3. If 0 bindings exist:
 *     - When `allowAutoCreateProject` is enabled -> invokes `ensureBinding({ allowCreate: true })`
 *       (only for providers supporting Project policy).
 *     - When `conversationMode` is `"isolated_review"` or omitted -> supports
 *       unbound native isolated review (ChatGPT or Gemini) provided the provider
 *       supports native review delivery and a unique owned provider-authenticated
 *       browser profile resolves.
 *     - When `conversationMode` is `"persistent_project_thread"` -> fails closed
 *       with `webui_project_unbound`.
 *
 * Route + thread materialization is delegated exclusively to the single
 * `ReviewRouteMaterializer` (`src/review-routing/materializer.ts`).
 */
import type { DatabaseHandle } from "../db/client.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThreadStore } from "../review-thread/thread-store.js";
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import type { WebUiProviderRegistry } from "../review-browser/provider-driver.js";
import { materializeReviewRoute } from "../review-routing/materializer.js";
import {
  resolveDefaultConversationMode,
  resolveDefaultMaxRounds,
} from "../review-routing/defaults.js";
import { resolveReviewContextForWorkspace } from "./resolver.js";
import type { WebUiProjectService } from "./service.js";
import type {
  WebUiConversationMode,
  WebUiProjectProvider,
  WebUiReviewBootstrap,
  WebUiReviewBootstrapPlan,
} from "./types.js";
import {
  resolveReviewReturnPathIdentity,
} from "../webui/return-path-identity.js";
import { validateRouteProjectBinding } from "./validation.js";

export interface CreateWebUiReviewBootstrapDeps {
  database: DatabaseHandle;
  webuiProjectService: WebUiProjectService;
  reviewRoutes: ReviewRouteStore;
  reviewThreads: ReviewThreadStore;
  reviewBrowserController?: import("../review-routing/activation-coordinator.js").ActivationBrowserControllerPort;
  providers?: Pick<WebUiProviderRegistry, "getCapabilities">;
  resolveDefaultReturnPath?: (provider: string) => { authenticatedPrincipalId?: string; connectorIdentity?: string };
  resolveDefaultSettlementMode?: (provider: string) => "reviewer_only" | "delivery_scoped_client" | undefined;
  checkReturnPathReadiness?: (input: {
    provider: WebUiProjectProvider;
    settlementMode: "reviewer_only" | "delivery_scoped_client";
    purpose: "review_loop" | "supervisor_transport";
    authenticatedPrincipalId?: string;
    connectorIdentity?: string;
  }) => { ok: true } | { ok: false; code: string; message: string };
  allowAutoCreateProject?: boolean;
}

export function createWebUiReviewBootstrap(
  deps: CreateWebUiReviewBootstrapDeps,
): WebUiReviewBootstrap {
  const providers = deps.providers ?? createDefaultWebUiProviderRegistry();

  return {
    async preflight(input) {
      const resolved = resolveReviewContextForWorkspace({
        database: deps.database,
        workspaceSessionId: input.workspaceSessionId,
        requestedProvider: input.provider,
        requestedTransport: "native_cdp",
        actingPrincipalId: input.operatorPrincipalId || undefined,
        requireVerifiedIsolation: true,
        requirePrivateSharing: true,
      });
      if (!resolved.ok) {
        return { ok: false, code: resolved.code, message: resolved.message };
      }

      const workspaceProjectId = resolved.context.workspaceProjectId;
      let bindingId = resolved.context.webuiProjectBindingId;
      let bindingRevision = resolved.context.webuiProjectBindingRevision;
      let browserProfileId = resolved.context.browserProfileId;
      let provider: WebUiProjectProvider = resolved.context.provider ?? input.provider ?? "chatgpt";
      let contextPolicyVersion = resolved.context.contextPolicyVersion;
      let contextPolicySha256 = resolved.context.contextPolicySha256;

      if (!resolved.context.hasExistingVerifiedBinding) {
        const allowCreate = input.allowAutoCreateProject ?? (deps.allowAutoCreateProject === true);
        if (allowCreate) {
          const ensured = await deps.webuiProjectService.ensureBinding({
            workspaceProjectId,
            provider: input.provider,
            actingPrincipalId: input.operatorPrincipalId || undefined,
            allowCreate: true,
            requireProjectOnlyIsolation: true,
          });
          if (!ensured.ok) {
            return { ok: false, code: ensured.code, message: ensured.message };
          }
          const validated = validateRouteProjectBinding({
            database: deps.database,
            bindingId: ensured.binding.id,
            expectedBindingRevision: ensured.binding.revision,
            expectedBrowserProfileId: ensured.binding.browserProfileId,
            expectedWorkspaceProjectId: workspaceProjectId,
            requireVerifiedIsolation: true,
            requirePrivateSharing: true,
          });
          if (!validated.ok) {
            return { ok: false, code: validated.code, message: validated.message };
          }
          bindingId = validated.binding.id;
          bindingRevision = validated.binding.revision;
          browserProfileId = validated.binding.browserProfileId;
          provider = validated.binding.provider;
          contextPolicyVersion = validated.binding.contextPolicyVersion;
          contextPolicySha256 = validated.binding.contextPolicySha256;
        } else {
          // Unbound native_cdp policy:
          // - `persistent_project_thread` requires a verified Project binding.
          // - `isolated_review` (or omitted mode) is valid for any provider
          //   supporting native review delivery once an owned provider-authenticated
          //   browser profile resolves.
          if (input.conversationMode === "persistent_project_thread") {
            return {
              ok: false,
              code: "webui_project_unbound",
              message: `No existing verified WebUI Project binding exists for workspace project ${workspaceProjectId}${input.provider ? ` (provider=${input.provider})` : ""}. Attach an existing WebUI Project or use isolated_review.`,
            };
          }
          const capabilities = providers.getCapabilities(provider);
          if (!capabilities?.supportsNativeReviewDelivery) {
            return {
              ok: false,
              code: "provider_native_review_unsupported",
              message: `WebUI provider "${provider}" does not support native_cdp review delivery.`,
            };
          }
          if (input.conversationMode === "pinned_conversation" && !capabilities.supportsPinnedConversationBinding) {
            return {
              ok: false,
              code: "provider_pinned_binding_unsupported",
              message: `WebUI provider "${provider}" does not support pinned_conversation binding.`,
            };
          }
          if (input.conversationMode === "persistent_session_thread" && !capabilities.supportsPersistentSessionThread) {
            return {
              ok: false,
              code: "provider_persistent_session_unsupported",
              message: `WebUI provider "${provider}" does not support persistent_session_thread binding.`,
            };
          }
          const profileRes = deps.webuiProjectService.resolveBrowserProfile(undefined, {
            actingPrincipalId: input.operatorPrincipalId || undefined,
            requireAuthenticated: true,
            provider,
          });
          if (!profileRes.ok) {
            return { ok: false, code: profileRes.code, message: profileRes.message };
          }
          browserProfileId = profileRes.profileId;
          provider = profileRes.provider;
        }
      }

      if (!browserProfileId) {
        return {
          ok: false,
          code: "webui_profile_missing",
          message: `No eligible browser profile resolved for workspace project ${workspaceProjectId} (provider=${provider}).`,
        };
      }

      const hasProjectBinding = Boolean(bindingId);
      if (hasProjectBinding && (bindingRevision === undefined || contextPolicyVersion === undefined || !contextPolicySha256)) {
        return {
          ok: false,
          code: "webui_project_binding_unavailable",
          message: `Resolved WebUI Project binding for workspace project ${workspaceProjectId} is incomplete.`,
        };
      }

      const effectiveProviderCaps = providers.getCapabilities(provider);
      const effectiveConversationMode: WebUiConversationMode =
        input.conversationMode
        ?? resolveDefaultConversationMode({
          transport: "native_cdp",
          hasProjectBinding,
          supportsPersistentSessionThread: Boolean(effectiveProviderCaps?.supportsPersistentSessionThread),
        });

      if (effectiveConversationMode === "persistent_project_thread" && !hasProjectBinding) {
        return {
          ok: false,
          code: "webui_project_unbound",
          message: `webuiConversationMode='persistent_project_thread' requires a verified WebUI Project binding for workspace project ${workspaceProjectId}.`,
        };
      }

      // Explicit pinned_conversation mode requires a verified pinnedTargetId
      // BEFORE worker dispatch so the worker cannot finish before a pinned chat is bound.
      if (effectiveConversationMode === "pinned_conversation") {
        const capabilities = providers.getCapabilities(provider);
        if (!capabilities?.supportsPinnedConversationBinding) {
          return {
            ok: false,
            code: "provider_pinned_binding_unsupported",
            message: `WebUI provider "${provider}" does not support pinned_conversation binding.`,
          };
        }
        if (!input.pinnedTargetId?.trim()) {
          return {
            ok: false,
            code: "pinned_conversation_target_required",
            message: "webuiConversationMode='pinned_conversation' requires pinnedTargetId bound to an existing conversation before worker dispatch.",
          };
        }
        if (!deps.reviewBrowserController) {
          return {
            ok: false,
            code: "pinned_conversation_controller_unavailable",
            message: "ReviewerBrowserController is required to bind pinnedTargetId before worker dispatch.",
          };
        }
      }

      const purpose = input.purpose ?? "review_loop";
      const defaultReturnPath = deps.resolveDefaultReturnPath?.(provider);
      const effectiveSettlementMode: "reviewer_only" | "delivery_scoped_client" =
        input.settlementMode
        ?? deps.resolveDefaultSettlementMode?.(provider)
        ?? (defaultReturnPath?.authenticatedPrincipalId?.trim() && defaultReturnPath?.connectorIdentity?.trim()
          ? "delivery_scoped_client"
          : (purpose === "review_loop" ? "delivery_scoped_client" : "reviewer_only"));
      const resolvedPrincipalId =
        input.expectedReturnPathPrincipalId?.trim()
        || defaultReturnPath?.authenticatedPrincipalId?.trim()
        || undefined;
      const resolvedConnectorIdentity =
        input.expectedConnectorIdentity?.trim()
        || defaultReturnPath?.connectorIdentity?.trim()
        || undefined;
      const resolvedReturnPath = resolveReviewReturnPathIdentity({
        provider,
        settlementMode: effectiveSettlementMode,
        purpose,
        ...(effectiveSettlementMode === "delivery_scoped_client" ? {
          authenticatedPrincipalId: resolvedPrincipalId,
          connectorIdentity: resolvedConnectorIdentity,
        } : {}),
      });
      if (
        effectiveSettlementMode === "delivery_scoped_client"
        && ((resolvedPrincipalId && !resolvedConnectorIdentity) || (!resolvedPrincipalId && resolvedConnectorIdentity))
      ) {
        return {
          ok: false,
          code: "return_path_incomplete",
          message: `delivery_scoped_client review transport for provider "${provider}" requires both authenticatedPrincipalId and connectorIdentity.`,
        };
      }
      if (deps.checkReturnPathReadiness) {
        const readiness = deps.checkReturnPathReadiness({
          provider,
          settlementMode: effectiveSettlementMode,
          purpose,
          ...(resolvedReturnPath.authenticatedPrincipalId ? { authenticatedPrincipalId: resolvedReturnPath.authenticatedPrincipalId } : {}),
          ...(resolvedReturnPath.connectorIdentity ? { connectorIdentity: resolvedReturnPath.connectorIdentity } : {}),
        });
        if (!readiness.ok) {
          return readiness;
        }
      }

      const plan: WebUiReviewBootstrapPlan = {
        workspaceProjectId,
        provider,
        browserProfileId,
        ...(bindingId ? { webuiProjectBindingId: bindingId } : {}),
        ...(bindingRevision !== undefined ? { webuiProjectBindingRevision: bindingRevision } : {}),
        ...(contextPolicyVersion !== undefined ? { projectContextRevision: contextPolicyVersion } : {}),
        ...(contextPolicySha256 ? { projectContextSha256: contextPolicySha256 } : {}),
        conversationMode: effectiveConversationMode,
        settlementMode: effectiveSettlementMode,
        ...(resolvedReturnPath.authenticatedPrincipalId && resolvedReturnPath.connectorIdentity ? {
          returnPath: {
            authenticatedPrincipalId: resolvedReturnPath.authenticatedPrincipalId,
            connectorIdentity: resolvedReturnPath.connectorIdentity,
            requiredProtocolSet: resolvedReturnPath.requiredProtocolSet,
          },
        } : {}),
        ...(input.pinnedTargetId?.trim() ? { pinnedTargetId: input.pinnedTargetId.trim() } : {}),
        operatorPrincipalId: input.operatorPrincipalId,
        ownerContextId: input.ownerContextId,
      };
      return { ok: true, plan };
    },

    /**
     * Compatibility facade delegating route + thread creation to the sole
     * `ReviewRouteMaterializer` (`src/review-routing/materializer.ts`).
     */
    async attachToWorkSession(workSessionId, plan, options) {
      const purpose = options?.purpose ?? "supervisor_transport";
      const maxReviewRounds = options?.maxReviewRounds ?? resolveDefaultMaxRounds(purpose);
      const effectiveSettlementMode = options?.settlementMode ?? plan.settlementMode ?? "reviewer_only";
      const { route, thread } = await materializeReviewRoute(
        {
          database: deps.database,
          reviewRoutes: deps.reviewRoutes,
          reviewThreads: deps.reviewThreads,
          reviewBrowserController: deps.reviewBrowserController,
          providers,
          resolveDefaultReturnPath: deps.resolveDefaultReturnPath,
        },
        {
          workSessionId,
          enabled: true,
          ownerPrincipalId: plan.operatorPrincipalId || "owner",
          ownerContextId: plan.ownerContextId || plan.operatorPrincipalId || "owner",
          mode: plan.conversationMode,
          purpose,
          deliveryTransport: "native_cdp",
          settlementMode: effectiveSettlementMode,
          ...(effectiveSettlementMode === "delivery_scoped_client" && plan.returnPath?.authenticatedPrincipalId
            ? { expectedReturnPathPrincipalId: plan.returnPath.authenticatedPrincipalId }
            : {}),
          ...(effectiveSettlementMode === "delivery_scoped_client" && plan.returnPath?.connectorIdentity
            ? { expectedConnectorIdentity: plan.returnPath.connectorIdentity }
            : {}),
          browserProfileId: plan.browserProfileId,
          webuiProvider: plan.provider,
          webuiProjectBindingId: plan.webuiProjectBindingId,
          webuiProjectBindingRevision: plan.webuiProjectBindingRevision,
          pinnedTargetId: plan.pinnedTargetId,
          maxReviewRounds,
          ...(options?.skillId ? { skillId: options.skillId } : {}),
          ...(options?.skillVersion ? { skillVersion: options.skillVersion } : {}),
          ...(options?.skillConfigSha256 ? { skillConfigSha256: options.skillConfigSha256 } : {}),
          requireProfileOwnership: false,
          attachThread: true,
        },
      );
      if (!thread) {
        throw new Error(`ReviewRouteMaterializer did not attach an automated review thread for route ${route.id}.`);
      }
      return {
        routeId: route.id,
        routeEpoch: route.routeEpoch,
        threadId: thread.id,
        provider: plan.provider,
        ...(plan.webuiProjectBindingId ? { webuiProjectBindingId: plan.webuiProjectBindingId } : {}),
        ...(plan.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: plan.webuiProjectBindingRevision } : {}),
      };
    },
  };
}
