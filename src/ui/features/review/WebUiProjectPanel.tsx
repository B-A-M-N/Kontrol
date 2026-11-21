/**
 * Operator WebUI Project panel component (Item #9).
 *
 * Human-operator-only panel displaying WebUI Project binding state, profile/auth
 * revision, isolation/sharing status, managed-context hash, tool-surface assurance,
 * and direct remediation buttons invoking the back-slice admin tools.
 */
import React from "react";
import { buildWebUiProjectDiagnosticsView, type WebUiProjectDiagnosticsInput } from "./webui-project-view.js";

export interface WebUiProjectPanelProps {
  diagnostics: WebUiProjectDiagnosticsInput;
  busy?: boolean;
  onAction?: (action: "create_project" | "attach_existing" | "sync_managed_context" | "refresh_reverify" | "reconcile_uncertain" | "detach_rebind") => void;
}

const ACTION_LABELS: Record<NonNullable<WebUiProjectPanelProps["onAction"]> extends (a: infer A) => void ? A & string : string, string> = {
  create_project: "Create WebUI Project",
  attach_existing: "Attach Existing Project",
  sync_managed_context: "Sync Managed Context",
  refresh_reverify: "Refresh / Reverify",
  reconcile_uncertain: "Reconcile Uncertain",
  detach_rebind: "Detach Binding",
};

export function WebUiProjectPanel({ diagnostics, busy, onAction }: WebUiProjectPanelProps) {
  const view = buildWebUiProjectDiagnosticsView(diagnostics);
  return (
    <section data-testid="webui-project-panel" aria-label="WebUI Project Supervision">
      <header>
        <strong>WebUI Project</strong>{" "}
        <span data-testid="webui-project-setup-status">{view.setupStatus}</span>
      </header>
      <p>{view.summary}</p>
      <dl>
        <dt>Local Project</dt><dd>{view.fields.localProject}</dd>
        <dt>WebUI Project</dt><dd>{view.fields.webuiProjectTitle}</dd>
        <dt>Binding</dt><dd>{view.fields.bindingIdRevision} ({view.fields.bindingStatus})</dd>
        <dt>Browser Profile</dt><dd>{view.fields.browserProfile} · {view.fields.browserAuth}</dd>
        <dt>Isolation / Sharing</dt><dd>{view.fields.memoryMode} ({view.fields.contextIsolationAssurance}) · {view.fields.sharingStatus}</dd>
        <dt>Managed Context</dt><dd>{view.fields.contextPolicyVersion}</dd>
        <dt>Tool Surface</dt><dd>{view.fields.toolSurfaceAssurance}</dd>
        <dt>Mode / Delivery</dt><dd>{view.fields.conversationMode} · {view.fields.currentDelivery}</dd>
      </dl>
      {onAction && view.availableActions.length > 0 ? (
        <div>
          {view.availableActions.map((action) => (
            <button
              key={action}
              type="button"
              disabled={busy}
              data-testid={`webui-project-action-${action}`}
              onClick={() => onAction(action)}
            >
              {ACTION_LABELS[action] ?? action}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
