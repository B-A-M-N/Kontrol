/**
 * Workspace App UI panel for Federated MCP/ACP Participants (Section 14).
 *
 * Pure DOM renderer matching Kontrol's existing Workspace App panel conventions
 * (`src/ui/peer-status-panel.ts`). Displays enrolled participants, transport
 * type, enrollment status, liveness, advertised vs verified vs granted vs
 * effective capabilities, active assignments, local ACP agents, and
 * reviewer-only Approve/Revoke controls.
 */
import { element } from "../../ui-dom.js";
import type { ParticipantRecord, ParticipantTaskClaim } from "../../../participants/types.js";

export interface LocalAcpAgentView {
  agentId: string;
  name: string;
  role: string;
  alive: boolean;
  capabilities?: string[];
  enrolledParticipantId?: string;
}

export interface ParticipantsPanelProjection {
  [key: string]: unknown;
  participants?: ParticipantRecord[];
  participant?: ParticipantRecord;
  assignments?: ParticipantTaskClaim[];
  localAcpAgents?: LocalAcpAgentView[];
}

export interface ParticipantsPanelActions {
  canAdminister?: boolean;
  busyParticipantId?: string | null;
  error?: string | null;
  onRefresh(): void;
  onApprove?(participant: ParticipantRecord): void;
  onRevoke?(participant: ParticipantRecord): void;
}

function renderBadgeRow(label: string, values: readonly string[], className: string): HTMLElement {
  const row = element("div", { className: "participant-cap-row" });
  row.append(element("span", { className: "participant-cap-label", text: `${label}: ` }));
  if (values.length === 0) {
    row.append(element("span", { className: "participant-cap-empty", text: "none" }));
  } else {
    for (const value of values) {
      row.append(element("span", { className: `participant-cap-badge ${className}`, text: value }));
    }
  }
  return row;
}

export function renderParticipantsPanel(
  projection: ParticipantsPanelProjection,
  actions: ParticipantsPanelActions,
): HTMLElement {
  const main = element("main", { className: "shell" });
  const panel = element("section", {
    className: "tool-card agent participants-panel",
    ariaLabel: "Federated orchestration participants",
  });
  panel.dataset.testid = "participants-panel";

  const participants = projection.participants
    ?? (projection.participant ? [projection.participant] : []);

  const header = element("header", { className: "participants-heading" });
  const titleGroup = element("div");
  titleGroup.append(
    element("h2", { className: "participants-title", text: "Federated Participants" }),
    element("p", {
      className: "participants-subtitle",
      text: `${participants.length} enrolled participant${participants.length === 1 ? "" : "s"}`,
    }),
  );
  const refreshBtn = element("button", {
    className: "participants-refresh-button",
    type: "button",
    text: "Refresh",
  }) as HTMLButtonElement;
  refreshBtn.addEventListener("click", () => actions.onRefresh());
  header.append(titleGroup, refreshBtn);
  panel.append(header);

  if (actions.error) {
    panel.append(element("p", { className: "participants-error", role: "alert", text: actions.error }));
  }

  if (participants.length === 0) {
    panel.append(element("p", {
      className: "participants-empty",
      text: "No federated participants enrolled yet.",
    }));
  } else {
    const list = element("ol", { className: "participants-list", ariaLabel: "Enrolled participants" });
    for (const p of participants) {
      const card = element("li", { className: "participant-card" });
      card.dataset.participantId = p.participantId;
      card.dataset.enrollmentStatus = p.enrollmentStatus;

      const top = element("div", { className: "participant-header" });
      top.append(
        element("strong", { className: "participant-name", text: p.displayName }),
        element("span", { className: `participant-status participant-status-${p.enrollmentStatus}`, text: p.enrollmentStatus }),
        element("span", { className: "participant-transport", text: p.transportType }),
        element("span", {
          className: `participant-liveness ${p.alive ? "alive" : "stale"}`,
          text: p.alive ? "alive" : "offline",
        }),
      );
      card.append(top);

      const meta = element("div", { className: "participant-meta" });
      meta.append(
        element("span", { className: "participant-id", text: `ID: ${p.participantId}` }),
        element("span", { className: "participant-principal", text: `Principal: ${p.principalId}` }),
      );
      if (p.acpVerifiedAt) {
        meta.append(element("span", { className: "participant-acp-verified", text: `ACP verified: ${p.acpVerifiedAt}` }));
      }
      if (p.allowedWorkspaceIds.length > 0) {
        meta.append(element("span", { className: "participant-workspaces", text: `Workspaces: ${p.allowedWorkspaceIds.join(", ")}` }));
      }
      card.append(meta);

      const caps = element("div", { className: "participant-capabilities" });
      caps.append(
        renderBadgeRow("Advertised", p.advertisedCapabilities, "cap-advertised"),
        renderBadgeRow("Verified", p.verifiedCapabilities, "cap-verified"),
        renderBadgeRow("Granted", p.grantedCapabilities, "cap-granted"),
        renderBadgeRow("Effective", p.effectiveCapabilities, "cap-effective"),
      );
      card.append(caps);

      if (actions.canAdminister) {
        const controls = element("div", { className: "participant-controls" });
        const busy = actions.busyParticipantId === p.participantId;
        if (p.enrollmentStatus === "pending" && actions.onApprove) {
          const approveBtn = element("button", {
            className: "participant-approve-button",
            type: "button",
            text: busy ? "Approving…" : "Approve Enrollment",
          }) as HTMLButtonElement;
          approveBtn.disabled = busy;
          approveBtn.addEventListener("click", () => actions.onApprove!(p));
          controls.append(approveBtn);
        }
        if (p.enrollmentStatus !== "revoked" && actions.onRevoke) {
          const revokeBtn = element("button", {
            className: "participant-revoke-button",
            type: "button",
            text: busy ? "Revoking…" : "Revoke",
          }) as HTMLButtonElement;
          revokeBtn.disabled = busy;
          revokeBtn.addEventListener("click", () => actions.onRevoke!(p));
          controls.append(revokeBtn);
        }
        if (controls.childElementCount > 0) card.append(controls);
      }

      list.append(card);
    }
    panel.append(list);
  }

  if (projection.assignments && projection.assignments.length > 0) {
    const section = element("div", { className: "participant-assignments" });
    section.append(element("h3", { text: "Active Assignments" }));
    const ul = element("ul");
    for (const claim of projection.assignments) {
      ul.append(element("li", {
        text: `${claim.workSessionId} · ${claim.status}${claim.leaseExpiresAt ? ` (lease until ${claim.leaseExpiresAt})` : ""}`,
      }));
    }
    section.append(ul);
    panel.append(section);
  }

  if (projection.localAcpAgents && projection.localAcpAgents.length > 0) {
    const section = element("div", { className: "participant-local-acp" });
    section.append(element("h3", { text: "Local ACP Agents" }));
    const ul = element("ul");
    for (const agent of projection.localAcpAgents) {
      ul.append(element("li", {
        text: `${agent.name} (${agent.agentId}) · ${agent.alive ? "alive" : "offline"}${agent.enrolledParticipantId ? ` · enrolled as ${agent.enrolledParticipantId}` : ""}`,
      }));
    }
    section.append(ul);
    panel.append(section);
  }

  main.append(panel);
  return main;
}
