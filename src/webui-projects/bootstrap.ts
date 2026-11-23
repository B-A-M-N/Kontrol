/**
 * Production WebUI supervision bootstrap for `begin_supervised_work(webui_guarded)` (P0.1, P0.28).
 *
 * Preflights:
 *   1. Resolves existing local `workspace_projects.id` for `workspaceSessionId`
 *   2. Ensures an active, authenticated, isolated WebUI Project binding via `WebUiProjectService`
 *   3. Validates the binding through the single canonical `validateRouteProjectBinding`
 *
 * Attach (before worker dispatch):
 *   1. Configures the `native_cdp` review route carrying `webuiProjectBindingId` + `webuiProjectBindingRevision`
 *      and the explicit `conversationMode` (`isolated_review` default, or `pinned_conversation`)
 *   2. Issues a real `ReviewerContextStore` transport binding for `"webui-reviewer"` on that route
 */
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { workspaceProjects, workspaceSessions } from "../db/schema.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThreadStore } from "../review-thread/thread-store.js";
import type { WebUiProjectService } from "./service.js";
import type { WebUiReviewBootstrap, WebUiReviewBootstrapPlan } from "./types.js";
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
      const ws = deps.database.db.select({
        id: workspaceSessions.id,
        projectId: workspaceSessions.projectId,
        root: workspaceSessions.root,
      }).from(workspaceSessions)
        .where(eq(workspaceSessions.id, input.workspaceSessionId))
        .get();
      if (!ws) {
        return {
          ok: false,
          code: "workspace_session_not_found",
          message: `Unknown workspace session: ${input.workspaceSessionId}`,
        };
      }
      let workspaceProjectId = ws.projectId ?? undefined;
      if (!workspaceProjectId && ws.root) {
        workspaceProjectId = deps.database.db.select({ id: workspaceProjects.id })
          .from(workspaceProjects)
          .where(eq(workspaceProjects.canonicalRoot, ws.root))
          .get()?.id;
      }
      if (!workspaceProjectId) {
        return {
          ok: false,
          code: "workspace_project_missing",
          message: `Workspace session ${input.workspaceSessionId} has no durable workspace_projects record.`,
        };
      }

      const ensured = await deps.webuiProjectService.ensureBinding({
        workspaceProjectId,
        actingPrincipalId: input.operatorPrincipalId || undefined,
        allowCreate: deps.allowAutoCreateProject !== false,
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

      // Item #5: Explicit pinned_conversation mode requires a verified pinnedTargetId
      // BEFORE worker dispatch so the worker cannot finish before a pinned chat is bound.
      if (input.conversationMode === "pinned_conversation") {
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
        browserProfileId: validated.binding.browserProfileId,
        webuiProjectBindingId: validated.binding.id,
        webuiProjectBindingRevision: validated.binding.revision,
        projectContextRevision: validated.binding.contextPolicyVersion,
        projectContextSha256: validated.binding.contextPolicySha256,
        conversationMode: input.conversationMode,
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
    },
  };
}
