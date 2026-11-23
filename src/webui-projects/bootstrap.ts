/**
 * Production WebUI supervision bootstrap for `begin_supervised_work(webui_guarded)`
 * and ordinary `native_cdp` review loops (P0.1, P0.28).
 *
 * Preflights (prefer-existing-binding):
 *   1. Resolves existing workspace -> WebUI Project binding via the canonical
 *      `resolveReviewContextForWorkspace()` resolver (fails closed on ambiguity
 *      or invalid/stale bindings; never picks "latest").
 *   2. Uses an existing active verified private isolated binding automatically.
 *   3. Only invokes `WebUiProjectService.ensureBinding({ allowCreate: true })`
 *      when zero bindings exist AND auto-provisioning is explicitly enabled.
 *
 * Attach (before worker dispatch):
 *   1. Configures the `native_cdp` review route carrying `webuiProvider`,
 *      `webuiProjectBindingId` + `webuiProjectBindingRevision`, and the
 *      explicit `conversationMode` (`persistent_project_thread` default for
 *      bound projects, or `isolated_review` / `pinned_conversation`).
 *   2. Issues a real `ReviewerContextStore` transport binding for `"webui-reviewer"` on that route.
 */
import type { DatabaseHandle } from "../db/client.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThreadStore } from "../review-thread/thread-store.js";
import { resolveReviewContextForWorkspace } from "./resolver.js";
import type { WebUiProjectService } from "./service.js";
import type { WebUiProjectProvider, WebUiReviewBootstrap, WebUiReviewBootstrapPlan } from "./types.js";
import { validateRouteProjectBinding } from "./validation.js";

export interface CreateWebUiReviewBootstrapDeps {
  database: DatabaseHandle;
  webuiProjectService: WebUiProjectService;
  reviewRoutes: ReviewRouteStore;
  reviewThreads: ReviewThreadStore;
  reviewBrowserController?: Pick<import("../review-browser/browser-controller.js").ReviewerBrowserController, "bindConversation">;
  allowAutoCreateProject?: boolean;
}

export function createWebUiReviewBootstrap(
  deps: CreateWebUiReviewBootstrapDeps,
): WebUiReviewBootstrap {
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
        if (!allowCreate) {
          return {
            ok: false,
            code: "webui_project_unbound",
            message: `No existing verified WebUI Project binding exists for workspace project ${workspaceProjectId}${input.provider ? ` (provider=${input.provider})` : ""}. Attach an existing WebUI Project or enable auto-provisioning explicitly.`,
          };
        }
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
      }

      if (!bindingId || bindingRevision === undefined || !browserProfileId || contextPolicyVersion === undefined || !contextPolicySha256) {
        return {
          ok: false,
          code: "webui_project_binding_unavailable",
          message: `Resolved WebUI Project binding for workspace project ${workspaceProjectId} is incomplete.`,
        };
      }

      const effectiveConversationMode = input.conversationMode
        ?? (resolved.context.hasExistingVerifiedBinding
          ? resolved.context.recommendedConversationMode
          : "persistent_project_thread");

      // Item #5: Explicit pinned_conversation mode requires a verified pinnedTargetId
      // BEFORE worker dispatch so the worker cannot finish before a pinned chat is bound.
      if (effectiveConversationMode === "pinned_conversation") {
        if (!input.pinnedTargetId?.trim()) {
          return {
            ok: false,
            code: "pinned_conversation_target_required",
            message: "webuiConversationMode='pinned_conversation' requires pinnedTargetId bound to an existing conversation inside the WebUI Project before worker dispatch.",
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

      const plan: WebUiReviewBootstrapPlan = {
        workspaceProjectId,
        provider,
        browserProfileId,
        webuiProjectBindingId: bindingId,
        webuiProjectBindingRevision: bindingRevision,
        projectContextRevision: contextPolicyVersion,
        projectContextSha256: contextPolicySha256,
        conversationMode: effectiveConversationMode,
        ...(input.pinnedTargetId?.trim() ? { pinnedTargetId: input.pinnedTargetId.trim() } : {}),
        operatorPrincipalId: input.operatorPrincipalId,
        ownerContextId: input.ownerContextId,
      };
      return { ok: true, plan };
    },

    async attachToWorkSession(workSessionId, plan, options) {
      const purpose = options?.purpose ?? "supervisor_transport";
      const maxReviewRounds = options?.maxReviewRounds ?? (purpose === "review_loop" ? 5 : 10);
      const route = deps.reviewRoutes.configure({
        workSessionId,
        ownerPrincipalId: plan.operatorPrincipalId || "owner",
        ownerContextId: plan.ownerContextId || plan.operatorPrincipalId || "owner",
        enabled: true,
        mode: plan.conversationMode,
        purpose,
        maxReviewRounds,
        settlementMode: options?.settlementMode ?? "reviewer_only",
        deliveryTransport: "native_cdp",
        browserProfileId: plan.browserProfileId,
        webuiProvider: plan.provider,
        webuiProjectBindingId: plan.webuiProjectBindingId,
        webuiProjectBindingRevision: plan.webuiProjectBindingRevision,
        ...(options?.skillId ? { skillId: options.skillId } : {}),
        ...(options?.skillVersion ? { skillVersion: options.skillVersion } : {}),
        ...(options?.skillConfigSha256 ? { skillConfigSha256: options.skillConfigSha256 } : {}),
      });

      const thread = deps.reviewThreads.ensureAutomatedTransportBinding({
        routeId: route.id,
        reviewerPrincipalId: "webui-reviewer",
        browserProfileId: plan.browserProfileId,
      });

      if (plan.conversationMode === "pinned_conversation") {
        if (!plan.pinnedTargetId || !deps.reviewBrowserController) {
          throw new Error("pinned_conversation_target_required: cannot attach pinned loop without pinnedTargetId and browser controller.");
        }
        await deps.reviewBrowserController.bindConversation({
          profileId: plan.browserProfileId,
          reviewThreadId: thread.id,
          targetId: plan.pinnedTargetId,
          principalId: plan.operatorPrincipalId || "owner",
        });
      }
      return {
        routeId: route.id,
        routeEpoch: route.routeEpoch,
        threadId: thread.id,
        provider: plan.provider,
        webuiProjectBindingId: plan.webuiProjectBindingId,
        webuiProjectBindingRevision: plan.webuiProjectBindingRevision,
      };
    },
  };
}
