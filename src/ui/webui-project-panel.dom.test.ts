/**
 * DOM acceptance test for the Workspace App WebUI Project operator panel
 * (regression item #30):
 * - Renders `WebUiProjectPanel` (`data-testid="webui-project-panel"`)
 * - Refuses `webui_project_ready` when sharing != private, account identity unverified,
 *   or tool surface not qualified
 * - Reports `webui_project_ready` only when all security invariants hold
 * - Enforces two-step detach confirmation (`data-detach-armed`) before invoking detach
 */
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  buildWebUiProjectDiagnosticsView,
  diagnosticsFromWebUiProjectSummary,
  renderWebUiProjectPanelElement,
  type WebUiProjectAction,
} from "./features/review/webui-project-view.js";
import type { WebUiProjectBinding } from "../webui-projects/types.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: dom.window.HTMLElement });

const baseBinding: WebUiProjectBinding = {
  id: "wprojbind_ui01",
  workspaceProjectId: "project_ui01",
  browserProfileId: "prof-ui",
  provider: "chatgpt",
  webuiProjectKey: "g-p-uiproj01",
  webuiProjectUrl: "https://chatgpt.com/g/g-p-uiproj01/project",
  webuiProjectTitle: "UI Repo",
  contextPolicyVersion: 1,
  contextPolicySha256: "a".repeat(64),
  memoryMode: "project_only",
  contextIsolationAssurance: "verified",
  sharingStatus: "private",
  verifiedAuthRevision: 1,
  verifiedAccountIdentitySha256: "b".repeat(64),
  accountIdentityAssurance: "verified",
  status: "active",
  revision: 2,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

// 1. Fails closed when sharing is shared/unknown, account unverified, or tool surface unknown
assert.notEqual(
  buildWebUiProjectDiagnosticsView({
    localProjectId: "project_ui01",
    binding: { ...baseBinding, sharingStatus: "shared" },
    browserProfileId: "prof-ui",
    browserAuthState: "authenticated",
    browserAuthRevision: 1,
    toolSurfaceAssurance: "qualified",
  }).setupStatus,
  "webui_project_ready",
  "shared project must NEVER report webui_project_ready",
);
assert.notEqual(
  buildWebUiProjectDiagnosticsView({
    localProjectId: "project_ui01",
    binding: { ...baseBinding, accountIdentityAssurance: "unverified" },
    browserProfileId: "prof-ui",
    browserAuthState: "authenticated",
    browserAuthRevision: 1,
    toolSurfaceAssurance: "qualified",
  }).setupStatus,
  "webui_project_ready",
  "unverified account identity must NEVER report webui_project_ready",
);
assert.notEqual(
  buildWebUiProjectDiagnosticsView({
    localProjectId: "project_ui01",
    binding: baseBinding,
    browserProfileId: "prof-ui",
    browserAuthState: "authenticated",
    browserAuthRevision: 1,
    toolSurfaceAssurance: "unknown",
  }).setupStatus,
  "webui_project_ready",
  "unqualified tool surface must NEVER report webui_project_ready",
);

// 2. Renders panel in Workspace App DOM when all checks pass & enforces two-step detach confirmation
const normalized = diagnosticsFromWebUiProjectSummary({
  workspaceProjectId: "project_ui01",
  browserProfileId: "prof-ui",
  browserAuthState: "authenticated",
  browserAuthRevision: 1,
  toolSurfaceAssurance: "qualified",
  bindings: [baseBinding],
});
const triggered: WebUiProjectAction[] = [];
const el = renderWebUiProjectPanelElement(normalized, {
  onAction: (action) => triggered.push(action),
});
document.body.replaceChildren(el);

const panel = document.querySelector('[data-testid="webui-project-panel"]');
assert.ok(panel, "panel renders in DOM");
assert.equal(
  document.querySelector('[data-testid="webui-project-setup-status"]')?.textContent,
  "webui_project_ready",
);

const refreshBtn = document.querySelector('[data-testid="webui-project-action-refresh_reverify"]') as HTMLButtonElement | null;
assert.ok(refreshBtn, "refresh button present");
refreshBtn.click();
assert.deepEqual(triggered, ["refresh_reverify"]);

const detachBtn = document.querySelector('[data-testid="webui-project-action-detach_rebind"]') as HTMLButtonElement | null;
assert.ok(detachBtn, "detach button present");
// First click only arms confirmation; does NOT invoke detach_rebind yet
detachBtn.click();
assert.equal(detachBtn.getAttribute("data-detach-armed"), "true");
assert.deepEqual(triggered, ["refresh_reverify"], "first detach click must only arm confirmation");
// Second click confirms and invokes detach_rebind
detachBtn.click();
assert.deepEqual(triggered, ["refresh_reverify", "detach_rebind"]);

console.log("ui/webui-project-panel.dom.test.ts: all assertions passed");
