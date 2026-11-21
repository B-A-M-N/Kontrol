/** Shared host binding for review feedback and approval feature controllers. */
import type { App } from "@modelcontextprotocol/ext-apps";
import type { ToolResultCard } from "../card-types.js";
import type { WorkSessionViewState } from "../session-view-types.js";

export interface FeedbackHost {
  hydrateWorkSessionSnapshot(view: WorkSessionViewState): Promise<void>;
  getApp(): App | null;
  render(): void;
  scheduleRender(): void;
  uiMutationsAllowed(): boolean;
  newClientMutationId(): string;
  activateWorkspace(workspaceId: string): void;
  renderEmpty(message: string, tone: "muted" | "error"): void;
  workspaceApprovalConfirmations: Set<string>;
  /** Approvals whose truncated command preview the reviewer explicitly acknowledged. */
  truncationAcknowledgedApprovals?: Set<string>;
  getActiveWorkspaceId(): string | null;
  getSelectedWorkSessionId(): string | null;
  setSelectedWorkSessionId(v: string | null): void;
  setLastToolCard(v: ToolResultCard | null): void;
  replaceSurfaceChildren(...children: HTMLElement[]): void;
  maybeAppendAgentBar(): void;
  rehydrateWorkspaceApprovals(workspaceId: string): void;
}

let host: FeedbackHost;

export function getFeedbackHost(): FeedbackHost {
  return host;
}

export function setFeedbackHost(next: FeedbackHost): void {
  host = next;
}
