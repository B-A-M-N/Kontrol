/** Policy grants section renderer. */
import { element } from "../../ui-dom.js";
import type { PolicyGrantView, WorkSessionViewState } from "../../session-view-types.js";
import { getFeedbackHost } from "../feedback-host.js";
import { revokePolicyGrant } from "./grant-controller.js";

export function renderPolicyGrants(view: WorkSessionViewState): HTMLElement {
  const section = element("section", { className: "policy-grants" });
  section.append(
    element("div", { className: "agent-activity-header", text: "Current permissions" }),
    element("div", {
      className: "policy-grants-description",
      text: "Durable grants remain active until revoked. Revoking one row revokes exactly that grant.",
    }),
  );

  if (!view.policyGrantsLoaded) {
    section.append(element("div", { className: "empty muted", text: "Checking current permissions…" }));
    return section;
  }
  if (view.policyGrantsError) {
    section.append(element("div", { className: "feedback-error", text: `Permissions could not be loaded: ${view.policyGrantsError}` }));
  }
  if (view.policyGrants.size === 0) {
    section.append(element("div", { className: "empty muted", text: "No active grants." }));
    return section;
  }

  const workspaceGrants = [...view.policyGrants.values()].filter((grant) => grant.scope === "workspace");
  const workSessionGrants = [...view.policyGrants.values()].filter((grant) => grant.scope === "work_session");
  for (const [label, grants] of [
    ["Workspace permissions", workspaceGrants],
    ["Work-session permissions", workSessionGrants],
  ] as const) {
    if (grants.length === 0) continue;
    section.append(element("div", { className: "policy-grants-group-header", text: label }));
    const list = element("div", { className: "policy-grant-list" });
    for (const grant of grants) {
      list.append(renderPolicyGrantRow(view, grant));
    }
    section.append(list);
  }
  return section;
}

function renderPolicyGrantRow(view: WorkSessionViewState, grant: PolicyGrantView): HTMLElement {
  const host = getFeedbackHost();
  const row = element("article", { className: "policy-grant-card" });
  const scopeLabel = grant.scope === "workspace" ? "Workspace" : "Work session";
  const expiry = grant.expiresAt ? ` · expires ${new Date(grant.expiresAt).toLocaleString()}` : "";
  row.append(
    element("div", { className: "approval-title", text: `${scopeLabel} permission` }),
    element("div", { className: "approval-meta", text: `${grant.approvalKey} · ${grant.scopeId}${expiry}` }),
    element("div", { className: "approval-detail", text: `Principal ${grant.principalId} · granted ${new Date(grant.createdAt).toLocaleString()}${grant.reviewerId ? ` by ${grant.reviewerId}` : ""}` }),
  );
  if (grant.error) row.append(element("div", { className: "feedback-error", text: grant.error }));
  const revoke = element("button", {
    className: "feedback-btn reject",
    type: "button",
    text: grant.uiState === "revoking" ? "Revoking…" : "Revoke this grant",
    disabled: !host.uiMutationsAllowed() || grant.uiState === "revoking",
  });
  revoke.addEventListener("click", () => { void revokePolicyGrant(view, grant); });
  row.append(revoke);
  return row;
}
