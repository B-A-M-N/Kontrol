/** Policy grant revocation controller (row-level, idempotent). */
import { AmbiguousMutationError, callServerToolChecked } from "../../server-tool-call.js";
import type { PolicyGrantView, WorkSessionViewState } from "../../session-view-types.js";
import { getFeedbackHost } from "../feedback-host.js";

/** Row-level revoke: exactly one grant id. Never touches siblings. */
export async function revokePolicyGrant(view: WorkSessionViewState, grant: PolicyGrantView): Promise<void> {
  const host = getFeedbackHost();
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  grant.uiState = "revoking";
  grant.error = undefined;
  host.render();
  try {
    await callServerToolChecked({
      name: "revoke_policy_grant",
      arguments: {
        grantId: grant.id,
        clientMutationId: host.newClientMutationId(),
      },
    });
    view.policyGrants.delete(grant.id);
  } catch (error) {
    grant.uiState = "error";
    grant.error = error instanceof AmbiguousMutationError
      ? "Revocation outcome is unknown after a connection interruption. Refresh permissions before trying again."
      : `Revocation failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  host.render();
}
