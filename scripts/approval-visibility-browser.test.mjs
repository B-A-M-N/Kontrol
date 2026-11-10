// Real-browser qualification for the workspace approval repair.
//
// The jsdom suites (src/ui/approval-visibility.dom.test.ts) prove behavior on
// the composed app; this gate loads the SAME built single-file artifact in a
// real Chromium engine and drives the approval end to end with real focus,
// real keyboard, and real mouse events, capturing screenshots as evidence.
//
// Failure classes exercised (Phase A numbers):
//   2 - an approval arrives while a generic tool card is displayed
//   B.2/B.3/B.4 - shared shell notification, keyboard access, pending count
//   D - server-authorized options only, exactly one decision per reviewer action
//   C.6 - a stale/expired approval is never actionable
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

// The candidate artifact under test. Explicit override wins; otherwise the
// runtime test chain's own freshly built Workspace App
// (KONTROL_WORKSPACE_APP_HTML_PATH, which `vite build` writes per
// KONTROL_BUILD_OUTPUT_DIR) is preferred over the checkout's dist/ so the
// gate qualifies the artifact the chain just built from the pinned source,
// never a stale local projection.
const htmlPath = process.env.KONTROL_UI_TEST_CANDIDATE_DIR
  ? join(resolve(process.env.KONTROL_UI_TEST_CANDIDATE_DIR), "ui", "workspace-app.html")
  : process.env.KONTROL_WORKSPACE_APP_HTML_PATH
    ? resolve(process.env.KONTROL_WORKSPACE_APP_HTML_PATH)
    : resolve("dist", "ui", "workspace-app.html");
if (!existsSync(htmlPath)) {
  throw new Error(`Approval browser gate requires a built artifact at ${htmlPath}`);
}

const screenshotDir = process.env.KONTROL_UI_SCREENSHOT_DIR
  ? resolve(process.env.KONTROL_UI_SCREENSHOT_DIR)
  : undefined;
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

const WAIT_TIMEOUT_MS = 60_000;

async function shoot(page, name) {
  await page.screenshot({ path: screenshotDir ? join(screenshotDir, `${name}.png`) : undefined, fullPage: true });
}

/** Wait for a DOM predicate, dumping the live surface when it never settles. */
async function waitFor(page, predicate, label) {
  try {
    await page.waitForFunction(predicate, undefined, { timeout: WAIT_TIMEOUT_MS });
  } catch (error) {
    const state = await page.evaluate(() => ({
      cards: document.querySelectorAll(".approval-card").length,
      gate: document.querySelector(".approval-gate")?.textContent?.slice(0, 120) ?? null,
      body: document.querySelector("#app")?.textContent?.slice(0, 160) ?? "",
    })).catch(() => ({ cards: "unknown", gate: null, body: "unavailable" }));
    throw new Error(`${label} did not settle within ${WAIT_TIMEOUT_MS}ms; state=${JSON.stringify(state)}; cause=${String(error)}`);
  }
}

const now = new Date();
const nowIso = now.toISOString();
const futureIso = new Date(now.getTime() + 10 * 60_000).toISOString();
const pastIso = new Date(now.getTime() - 60_000).toISOString();
const workspaceId = "workspace-approval-browser";
const browserDiagnostics = [];

const browser = await chromium.launch({
  headless: true,
  ...(process.env.KONTROL_BROWSER_PATH ? { executablePath: process.env.KONTROL_BROWSER_PATH } : {}),
  ...(process.env.KONTROL_BROWSER_NO_SANDBOX === "1" ? { args: ["--no-sandbox"] } : {}),
});

try {
  const page = await browser.newPage({ viewport: { width: 430, height: 900 }, deviceScaleFactor: 1 });
  page.on("pageerror", (error) => browserDiagnostics.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") browserDiagnostics.push(`console.error: ${message.text()}`);
  });

  // The fixture host keeps normal boot enabled and only replaces the MCP App
  // transport, exactly like the repo's browser WUI gate does. The pending
  // listing is stateful so the flow can be driven step by step.
  await page.addInitScript(({ workspaceId: fixtureWorkspaceId, nowValue, futureValue, pastValue }) => {
    window.__KONTROL_UI_TEST_MODE__ = false;
    const pending = () => {
      const count = window.__KONTROL_TEST_PENDING_COUNT__ ?? 0;
      const base = (id, suffix, expiresAt) => ({
        approvalId: id,
        workspaceId: fixtureWorkspaceId,
        tool: "bash",
        title: `Approve ${suffix}`,
        description: `printf ${suffix}`,
        command: `printf ${suffix}`,
        origin: "direct_mcp",
        state: "pending_human_approval",
        requestedAt: nowValue,
        createdAt: nowValue,
        expiresAt,
        options: [
          { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
          { id: "deny", label: "Deny", effect: "deny" },
        ],
      });
      const list = [];
      if (count >= 1) list.push(base("pol_browser_one", "browser-one", futureValue));
      if (count >= 2) list.push(base("pol_browser_two", "browser-two", futureValue));
      if (count >= 3) list.push(base("pol_browser_expired", "stale", pastValue));
      return list.filter((approval) => !window.__KONTROL_TEST_RESOLVED__.has(approval.approvalId));
    };
    window.__KONTROL_TEST_DECISIONS__ = [];
    // A real server removes a resolved approval from its pending listing; the
    // fixture does the same so the reconcile path is exercised for real.
    const resolvedIds = new Set();
    window.__KONTROL_TEST_RESOLVED__ = resolvedIds;
    window.__KONTROL_UI_TEST_APP_FACTORY__ = () => ({
      listeners: new Map(),
      onteardown: undefined,
      addEventListener(event, listener) {
        const listeners = this.listeners.get(event) ?? new Set();
        listeners.add(listener);
        this.listeners.set(event, listeners);
      },
      removeEventListener(event, listener) {
        this.listeners.get(event)?.delete(listener);
      },
      emit(event, params) {
        for (const listener of [...(this.listeners.get(event) ?? [])]) listener(params);
      },
      async connect() {
        window.__KONTROL_TEST_APP__ = this;
        this.emit("toolresult", {
          _meta: { tool: "open_workspace" },
          structuredContent: { workspaceId: fixtureWorkspaceId },
          content: [],
        });
      },
      getHostContext() {
        return { theme: "dark", styles: { variables: { "--color-text-primary": "rgb(11, 22, 33)" } } };
      },
      async callServerTool(request) {
        switch (request.name) {
          case "get_workspace_session_surface":
            return { isError: false, content: [], structuredContent: { lastSeq: 5, sessions: [] } };
          case "get_work_session_snapshot":
            return { isError: false, content: [], structuredContent: { sessionId: "session-browser-approval", workspaceSessionId: fixtureWorkspaceId, agentMessages: [] } };
          case "list_pending_approvals": {
            const approvals = pending();
            return {
              isError: false,
              content: [],
              structuredContent: {
                approvals,
                count: approvals.length,
                workspaceId: approvals.length ? fixtureWorkspaceId : undefined,
                workspaceIds: approvals.length ? [fixtureWorkspaceId] : [],
              },
            };
          }
          case "provide_policy_approval":
            window.__KONTROL_TEST_DECISIONS__.push(request.arguments);
            window.__KONTROL_TEST_RESOLVED__.add(request.arguments?.approvalId);
            return {
              isError: false,
              content: [],
              structuredContent: {
                approvalId: request.arguments?.approvalId,
                decision: request.arguments?.decision,
                scope: "once",
                status: "resolved",
              },
            };
          case "await_workspace_events":
            await new Promise((r) => setTimeout(r, 60));
            return { isError: false, content: [], structuredContent: { events: [], nextSeq: 5 } };
          default:
            return { isError: false, content: [], structuredContent: {} };
        }
      },
    });
  }, { workspaceId, nowValue: nowIso, futureValue: futureIso, pastValue: pastIso });

  await page.goto(pathToFileURL(htmlPath).href, { waitUntil: "load" });
  await page.locator(".workspace-surface, .shell").first().waitFor({ state: "attached", timeout: 20_000 });

  // A generic tool card is on screen when the approvals appear: the original
  // tool result mounted no widget, and another card is already selected.
  await page.evaluate(() => {
    window.__KONTROL_TEST_APP__.emit("toolresult", {
      _meta: { tool: "read" },
      structuredContent: { tool: "read", path: "src/approval.ts", output: "generic card content" },
      content: [],
    });
  });
  await page.waitForSelector(".tool-card", { timeout: 20_000 });
  await page.evaluate(() => {
    window.__KONTROL_TEST_PENDING_COUNT__ = 2;
    window.__KONTROL_TEST_APP__.emit("toolresult", {
      _meta: { tool: "open_workspace" },
      structuredContent: { workspaceId: "workspace-approval-browser" },
      content: [],
    });
  });

  // Failure class 2: the shared notification is visible on the tool-card
  // surface with an accurate pending count, and the card is still mounted.
  await page.waitForSelector(".approval-gate", { timeout: 20_000 });
  const notice = page.locator(".approval-gate");
  assert.match(await notice.textContent() || "", /Needs approval — 2 pending operations/,
    "the shared notification carries a clear pending count");
  assert.match(await notice.textContent() || "", /browser-one/,
    "the notification identifies the waiting operations");
  assert.ok(await page.locator(".tool-card").count() >= 1, "the displayed tool card is preserved");
  await shoot(page, "approval-1-notification-on-tool-card");

  // Phase B.3: the notification action is a native button reachable by keyboard.
  assert.equal(await notice.locator("button").evaluate((node) => node.tagName), "BUTTON",
    "the notification action is a native button (keyboard reachable)");
  await notice.locator("button").focus();
  assert.equal(await notice.locator("button").evaluate((node) => node === document.activeElement), true,
    "the notification action takes keyboard focus");
  // A real Enter keypress opens the matching workspace approval center (Phase B.4).
  await page.keyboard.press("Enter");
  await waitFor(page, () => document.querySelectorAll(".approval-card").length >= 2,
    "the approval center after the real Enter keypress");
  await shoot(page, "approval-2-center-opened-by-keyboard");
  assert.equal(await page.locator(".approval-card").count(), 2,
    "the approval center renders both pending approvals");
  const firstCard = page.locator(".approval-card").first();
  assert.match(await firstCard.textContent() || "", /pol_browser_one/,
    "the card carries the durable approval identity");
  const onceButton = firstCard.locator(".feedback-btn", { hasText: "Approve Once" });
  assert.ok(await onceButton.count() === 1, "the server-authorized Approve Once option is rendered");
  assert.ok(!(await onceButton.isDisabled()), "the server-authorized option is actionable");

  // Phase D: exactly one decision request per reviewer action.
  assert.deepEqual(await page.evaluate(() => window.__KONTROL_TEST_DECISIONS__), [],
    "no decision is submitted before the reviewer acts");
  await onceButton.click();
  await waitFor(page, () => window.__KONTROL_TEST_DECISIONS__.length === 1,
    "the reviewer's single decision");
  assert.equal(await page.evaluate(() => window.__KONTROL_TEST_DECISIONS__.length), 1,
    "exactly one decision request is submitted for the reviewer action");
  assert.deepEqual(
    await page.evaluate(() => ({
      approvalId: window.__KONTROL_TEST_DECISIONS__[0].approvalId,
      decision: window.__KONTROL_TEST_DECISIONS__[0].decision,
    })),
    { approvalId: "pol_browser_one", decision: "approve" },
    "the submitted decision names the durable approval id and the authorized option",
  );
  await shoot(page, "approval-3-decision-submitted");

  // Phase C.6: a stale/expired approval is never actionable.
  await page.evaluate(() => {
    window.__KONTROL_TEST_PENDING_COUNT__ = 3;
    window.__KONTROL_TEST_APP__.emit("toolresult", {
      _meta: { tool: "open_workspace" },
      structuredContent: { workspaceId: "workspace-approval-browser" },
      content: [],
    });
  });
  await waitFor(page, () => document.querySelectorAll(".approval-card").length >= 2,
    "the approval center after the real Enter keypress");
  // The committed approval left the center; the remaining live approval and the
  // stale one are both still listed, and only the live one is actionable.
  assert.ok(!(await page.evaluate(() => document.body.textContent.includes("pol_browser_one"))),
    "the committed approval no longer renders in the center");
  const staleCard = page.locator(".approval-card", { hasText: "pol_browser_expired" });
  assert.match(await staleCard.textContent() || "", /expired/i, "the stale approval is labeled expired");
  assert.equal(await staleCard.locator(".feedback-btn").count(), 0,
    "a stale/expired approval renders no actionable decision");
  const liveCard = page.locator(".approval-card", { hasText: "pol_browser_two" });
  assert.equal(await liveCard.locator(".feedback-btn", { hasText: "Approve Once" }).count(), 1,
    "the live approval keeps its server-authorized options");
  assert.equal(await page.evaluate(() => window.__KONTROL_TEST_DECISIONS__.length), 1,
    "listing the stale approval submits no decision on its own");
  await shoot(page, "approval-4-expired-never-actionable");

  assert.deepEqual(browserDiagnostics, [], `browser stayed clean: ${browserDiagnostics.join(" | ")}`);
  console.log(`approval-visibility browser: notification, keyboard center, one-decision submission, and expired fail-closed passed${screenshotDir ? `; screenshots=${screenshotDir}` : ""}`);
} finally {
  await browser.close();
}
