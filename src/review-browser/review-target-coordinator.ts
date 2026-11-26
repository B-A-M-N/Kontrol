/**
 * ReviewTargetCoordinator — thin composition facade over:
 *   - `targets/conversation-binding.ts`    (pinned conversation attachment & activation verification)
 *   - `targets/thread-restoration.ts`      (exact bound-thread restoration)
 *   - `targets/fresh-target-provisioning.ts` (owned transient fresh target creation & safe disposal)
 */
import { eq } from "drizzle-orm";
import { reviewThreads } from "../db/schema.js";
import type { BoundReviewerTarget } from "./target-binding.js";
import { createConversationBindingAuthority } from "./targets/conversation-binding.js";
import { createFreshTargetProvisioning } from "./targets/fresh-target-provisioning.js";
import { createThreadRestoration } from "./targets/thread-restoration.js";
import type {
  ReviewTargetCoordinator,
  ReviewTargetCoordinatorDeps,
  TargetStateMaps,
} from "./targets/types.js";

export type { ReviewTargetCoordinator, ReviewTargetCoordinatorDeps };

export function createReviewTargetCoordinator(deps: ReviewTargetCoordinatorDeps): ReviewTargetCoordinator {
  const bindings = new Map<string, BoundReviewerTarget>();
  const ownedTransientTargets = new Map<string, Set<string>>();

  const state: TargetStateMaps = {
    bindings,
    ownedTransientTargets,
    markOwnedTransient(profileId: string, targetId: string) {
      let set = ownedTransientTargets.get(profileId);
      if (!set) {
        set = new Set<string>();
        ownedTransientTargets.set(profileId, set);
      }
      set.add(targetId);
    },
  };

  function clearBindingsForProfile(profileId: string): void {
    ownedTransientTargets.delete(profileId);
    for (const [threadId] of bindings) {
      const thread = deps.database.db.select().from(reviewThreads).where(eq(reviewThreads.id, threadId)).get();
      if (thread?.browserProfileId === profileId) bindings.delete(threadId);
    }
  }

  const bindingAuthority = createConversationBindingAuthority(deps, state);
  const restoration = createThreadRestoration(deps, state);
  const freshProvisioning = createFreshTargetProvisioning(deps, state);

  return {
    clearBindingsForProfile,
    clearAllBindings: () => {
      bindings.clear();
      ownedTransientTargets.clear();
    },
    bindConversation: bindingAuthority.bindConversation,
    bindConversationForActivation: bindingAuthority.bindConversationForActivation,
    verifyBoundConversationForActivation: bindingAuthority.verifyBoundConversationForActivation,
    requireBindingRecovery: bindingAuthority.requireBindingRecovery,
    restoreThread: restoration.restoreThread,
    createFreshTurnTarget: freshProvisioning.createFreshTurnTarget,
    closeFreshTurnTarget: freshProvisioning.closeFreshTurnTarget,
  };
}
