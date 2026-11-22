import { element } from "./ui-dom.js";

export interface OperationalQualificationItemView {
  kind: string;
  required: boolean;
  state: "qualified" | "missing" | "stale" | "unavailable";
  availableToExecute: boolean;
  expectedSubjectFingerprint?: string;
  receiptId?: string;
  reason?: string;
}

export interface OperationalQualificationView {
  buildId: string;
  toolSurfaceVersion: string;
  deploymentProfile?: string;
  qualified: boolean;
  items: OperationalQualificationItemView[];
}

function labelForItem(item: OperationalQualificationItemView): string {
  if (!item.required && item.state === "unavailable") return "NOT REQUIRED";
  return item.state.toUpperCase();
}

export function renderOperationalQualificationPanel(
  status: OperationalQualificationView,
): HTMLElement {
  const panel = element("section", {
    className: "tool-card operational-qualification-panel",
    ariaLabel: "Operational qualification status",
  });

  const header = element("header", { className: "operational-qualification-header" });
  header.append(
    element("h3", {
      className: "operational-qualification-title",
      text: `Operational Qualification: ${status.qualified ? "QUALIFIED" : "INCOMPLETE"}`,
    }),
    element("span", {
      className: "operational-qualification-meta",
      text: `build ${status.buildId}${status.deploymentProfile ? ` · ${status.deploymentProfile}` : ""}`,
    }),
  );
  panel.append(header);

  const list = element("ul", { className: "operational-qualification-list" });
  for (const item of status.items) {
    const row = element("li", {
      className: `operational-qualification-item state-${item.state}`,
    });
    row.append(
      element("span", { className: "operational-qualification-kind", text: item.kind }),
      element("span", { className: "operational-qualification-state", text: labelForItem(item) }),
    );
    if (item.required && item.state !== "qualified" && !item.availableToExecute) {
      row.append(element("span", {
        className: "operational-qualification-hint",
        text: "target unavailable",
      }));
    } else if (item.receiptId) {
      row.append(element("span", {
        className: "operational-qualification-hint",
        text: item.receiptId.slice(0, 8),
      }));
    }
    list.append(row);
  }
  panel.append(list);

  return panel;
}
