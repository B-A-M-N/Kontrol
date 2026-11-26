/**
 * Direct unit/contract tests for ChatGptPageDriver pinned & fresh submission
 * surface verification (regression items #1-#7).
 */
import assert from "node:assert/strict";
import { Script } from "node:vm";
import { ChatGptPageDriver, type TurnBaseline } from "./chatgpt-page-driver.js";
import type { CdpClient } from "./cdp-client.js";
import type { BoundReviewerTarget } from "./target-binding.js";

interface MockPageState {
  url: string;
  key?: string;
  projectKey?: string;
  status: "ready" | "generation_active" | "wrong_conversation";
  composerReady: boolean;
  sendReady: boolean;
  userMessages: string[];
  /** Optional hook called right after Input.insertText to simulate mid-turn navigation drift. */
  onInsertText?: () => void;
  /** Optional hook called right after mouseReleased to simulate ChatGPT navigating to /c/<newId>. */
  onSendClick?: () => void;
}

function makeMockCdp(state: MockPageState) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let insertedText = "";
  const cdp = {
    async send(method: string, params: Record<string, unknown> = {}) {
      calls.push({ method, params });
      if (method === "Input.insertText") {
        insertedText = String(params.text ?? "");
        state.onInsertText?.();
        return {};
      }
      if (method === "Input.dispatchMouseEvent") {
        if (params.type === "mouseReleased") {
          state.userMessages.push(insertedText);
          state.onSendClick?.();
        }
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression ?? "");
        // Regression guard: parse every browser-evaluated expression with V8 so
        // JS syntax errors (such as extra parentheses) can never slip past mocks.
        new Script(expr);
        // inspectFreshHomePage
        if (expr.includes("homeUrl: url")) {
          if (state.status !== "ready") return { result: { value: { status: state.status } } };
          return { result: { value: { status: "ready", homeUrl: state.url } } };
        }
        // inspectPage
        if (expr.includes("projMatch=path.match")) {
          if (state.status === "wrong_conversation") return { result: { value: { status: "wrong_conversation" } } };
          return {
            result: {
              value: {
                status: state.status,
                url: state.url,
                key: state.key,
                ...(state.projectKey ? { projectKey: state.projectKey } : {}),
              },
            },
          };
        }
        // fresh post-send canonical URL + exact user message check (K-002)
        if (expr.includes("matchedPrompt")) {
          return {
            result: {
              value: {
                href: state.url,
                userMessageCount: state.userMessages.length,
                matchedPrompt: state.userMessages.includes(insertedText),
              },
            },
          };
        }
        // exact href read after fresh send
        if (expr === "location.href") {
          return { result: { value: state.url } };
        }
        // prior attempt check
        if (expr.includes("users.filter")) {
          return { result: { value: { found: false, exact: false } } };
        }
        // combined composer + send control inspection (K-148-004/005)
        if (expr.includes("send_control_obstructed")) {
          if (!state.composerReady) return { result: { value: { ok: false, reason: "composer_disabled", text: insertedText } } };
          return { result: { value: state.sendReady ? { ok: true, x: 42, y: 84, hidden: false, documentVisibility: "visible", conversationUrl: state.url, text: insertedText } : { ok: false, reason: "send_control_ambiguous", text: insertedText } } };
        }
        // composer preparation
        if (expr.includes("composer_not_unique")) {
          return { result: { value: state.composerReady ? { ok: true, text: insertedText } : { ok: false, reason: "composer_disabled" } } };
        }
        // text verification
        if (expr.includes("return ('value'in e")) {
          return { result: { value: true } };
        }
        // send button coordinates
        if (expr.includes("send-button")) {
          return { result: { value: state.sendReady ? { ok: true, x: 42, y: 84, hidden: false, documentVisibility: "visible", conversationUrl: state.url, text: insertedText } : { ok: false } } };
        }
        // post-send acceptance observer
        if (expr.includes("new Promise(resolve")) {
          return { result: { value: { accepted: state.userMessages.includes(insertedText), count: state.userMessages.length } } };
        }
        return { result: { value: {} } };
      }
      return {};
    },
  } as unknown as CdpClient;
  return { cdp, calls };
}

async function main() {
  const baseline: TurnBaseline = {
    conversationKey: "conv-exact-12345678",
    userMessageCount: 0,
    assistantMessageCount: 0,
    capturedAt: new Date().toISOString(),
  };

  // #1: Exact pinned /c/<id> send succeeds
  {
    const state: MockPageState = {
      url: "https://chatgpt.com/c/conv-exact-12345678",
      key: "conv-exact-12345678",
      status: "ready",
      composerReady: true,
      sendReady: true,
      userMessages: [],
    };
    const { cdp, calls } = makeMockCdp(state);
    const target: BoundReviewerTarget = {
      targetId: "t-1",
      sessionId: "s-1",
      conversationUrl: state.url,
      conversationKey: "conv-exact-12345678",
      browserGeneration: 1,
    };
    const driver = new ChatGptPageDriver(cdp, target);
    const res = await driver.submitPrompt({
      prompt: "Exact pinned prompt",
      attemptId: "att-1",
      expectedConversationKey: "conv-exact-12345678",
      baseline,
    });
    assert.equal(res.status, "accepted", `expected accepted, got ${JSON.stringify(res)}`);
    assert.equal(calls.filter((c) => c.method === "Input.dispatchMouseEvent").length, 3);
  }

  // #2: Wrong pinned /c/<wrong> rejected before insert or send
  {
    const state: MockPageState = {
      url: "https://chatgpt.com/c/conv-other-99999999",
      key: "conv-other-99999999",
      status: "ready",
      composerReady: true,
      sendReady: true,
      userMessages: [],
    };
    const { cdp, calls } = makeMockCdp(state);
    const target: BoundReviewerTarget = {
      targetId: "t-2",
      sessionId: "s-2",
      conversationUrl: "https://chatgpt.com/c/conv-exact-12345678",
      conversationKey: "conv-exact-12345678",
      browserGeneration: 1,
    };
    const driver = new ChatGptPageDriver(cdp, target);
    const res = await driver.submitPrompt({
      prompt: "Wrong pinned prompt",
      attemptId: "att-2",
      expectedConversationKey: "conv-exact-12345678",
      baseline,
    });
    assert.equal(res.status, "rejected");
    if (res.status === "rejected") assert.equal(res.reason, "wrong_conversation");
    assert.equal(calls.filter((c) => c.method === "Input.insertText").length, 0);
    assert.equal(calls.filter((c) => c.method === "Input.dispatchMouseEvent").length, 0);
  }

  // #3: Pinned nav drift before insert rejected (no insertText, no Send click)
  {
    const state: MockPageState = {
      url: "https://chatgpt.com/",
      key: undefined,
      status: "wrong_conversation",
      composerReady: true,
      sendReady: true,
      userMessages: [],
    };
    const { cdp, calls } = makeMockCdp(state);
    const target: BoundReviewerTarget = {
      targetId: "t-3",
      sessionId: "s-3",
      conversationUrl: "https://chatgpt.com/c/conv-exact-12345678",
      conversationKey: "conv-exact-12345678",
      browserGeneration: 1,
    };
    const driver = new ChatGptPageDriver(cdp, target);
    const res = await driver.submitPrompt({
      prompt: "Drift before insert",
      attemptId: "att-3",
      expectedConversationKey: "conv-exact-12345678",
      baseline,
    });
    assert.equal(res.status, "rejected");
    if (res.status === "rejected") assert.equal(res.reason, "wrong_conversation");
    assert.equal(calls.filter((c) => c.method === "Input.insertText").length, 0);
    assert.equal(calls.filter((c) => c.method === "Input.dispatchMouseEvent").length, 0);
  }

  // #4: Pinned nav drift after insert / before Send rejected (no Send coordinates resolved, no Send click)
  {
    const state: MockPageState = {
      url: "https://chatgpt.com/c/conv-exact-12345678",
      key: "conv-exact-12345678",
      status: "ready",
      composerReady: true,
      sendReady: true,
      userMessages: [],
      onInsertText() {
        state.url = "https://chatgpt.com/c/conv-hijacked-9999";
        state.key = "conv-hijacked-9999";
      },
    };
    const { cdp, calls } = makeMockCdp(state);
    const target: BoundReviewerTarget = {
      targetId: "t-4",
      sessionId: "s-4",
      conversationUrl: "https://chatgpt.com/c/conv-exact-12345678",
      conversationKey: "conv-exact-12345678",
      browserGeneration: 1,
    };
    const driver = new ChatGptPageDriver(cdp, target);
    const res = await driver.submitPrompt({
      prompt: "Drift before send",
      attemptId: "att-4",
      expectedConversationKey: "conv-exact-12345678",
      baseline,
    });
    assert.equal(res.status, "rejected");
    if (res.status === "rejected") assert.equal(res.reason, "wrong_conversation");
    assert.equal(calls.filter((c) => c.method === "Input.dispatchMouseEvent").length, 0, "must never click Send after mid-turn drift");
    const sendLookupCalls = calls.filter((c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes("send-button"));
    assert.equal(sendLookupCalls.length, 0, "must not resolve Send coordinates before final surface check passes");
  }

  // #5: Fresh global root `/` send succeeds with unified mouseMoved + buttons=1/0 sequence
  {
    const state: MockPageState = {
      url: "https://chatgpt.com/",
      status: "ready",
      composerReady: true,
      sendReady: true,
      userMessages: [],
      onSendClick() {
        state.url = "https://chatgpt.com/c/conv-fresh-global01";
      },
    };
    const { cdp, calls } = makeMockCdp(state);
    const target: BoundReviewerTarget = {
      targetId: "t-5",
      sessionId: "s-5",
      conversationUrl: "https://chatgpt.com/",
      conversationKey: "",
      browserGeneration: 1,
    };
    const driver = new ChatGptPageDriver(cdp, target);
    const res = await driver.submitFreshPrompt({ prompt: "Fresh global prompt", attemptId: "att-5", conversationTimeoutMs: 1000 });
    assert.equal(res.status, "accepted", `expected accepted, got ${JSON.stringify(res)}`);
    if (res.status === "accepted") assert.equal(res.conversationKey, "conv-fresh-global01");
    const mouseCalls = calls.filter((c) => c.method === "Input.dispatchMouseEvent");
    assert.equal(mouseCalls.length, 3, "Fresh send must use unified mouseMoved -> mousePressed -> mouseReleased sequence");
    assert.equal(mouseCalls[0]!.params.type, "mouseMoved");
    assert.equal(mouseCalls[1]!.params.type, "mousePressed");
    assert.equal(mouseCalls[1]!.params.buttons, 1);
    assert.equal(mouseCalls[2]!.params.type, "mouseReleased");
    assert.equal(mouseCalls[2]!.params.buttons, 0);
  }

  // #6: Fresh Project root `/g/<proj>/project` send succeeds
  {
    const state: MockPageState = {
      url: "https://chatgpt.com/g/g-p-projalpha01/project",
      status: "ready",
      composerReady: true,
      sendReady: true,
      userMessages: [],
      onSendClick() {
        state.url = "https://chatgpt.com/g/g-p-projalpha01/c/conv-fresh-proj01";
      },
    };
    const { cdp, calls } = makeMockCdp(state);
    const target: BoundReviewerTarget = {
      targetId: "t-6",
      sessionId: "s-6",
      conversationUrl: state.url,
      conversationKey: "",
      projectKey: "g-p-projalpha01",
      browserGeneration: 1,
    };
    const driver = new ChatGptPageDriver(cdp, target);
    const res = await driver.submitFreshPrompt({ prompt: "Fresh project prompt", attemptId: "att-6", conversationTimeoutMs: 1000 });
    assert.equal(res.status, "accepted", `expected accepted, got ${JSON.stringify(res)}`);
    if (res.status === "accepted") {
      assert.equal(res.conversationKey, "conv-fresh-proj01");
      assert.equal(res.conversationUrl, "https://chatgpt.com/g/g-p-projalpha01/c/conv-fresh-proj01");
    }
    assert.equal(calls.filter((c) => c.method === "Input.dispatchMouseEvent").length, 3);
  }

  // #7: Fresh nav into `/c/<id>` after insert / before Send rejected (no Send coordinates resolved, no Send click)
  {
    const state: MockPageState = {
      url: "https://chatgpt.com/g/g-p-projalpha01/project",
      status: "ready",
      composerReady: true,
      sendReady: true,
      userMessages: [],
      onInsertText() {
        state.url = "https://chatgpt.com/g/g-p-projalpha01/c/conv-existing-1234";
      },
    };
    const { cdp, calls } = makeMockCdp(state);
    const target: BoundReviewerTarget = {
      targetId: "t-7",
      sessionId: "s-7",
      conversationUrl: "https://chatgpt.com/g/g-p-projalpha01/project",
      conversationKey: "",
      projectKey: "g-p-projalpha01",
      browserGeneration: 1,
    };
    const driver = new ChatGptPageDriver(cdp, target);
    const res = await driver.submitFreshPrompt({ prompt: "Fresh drift into /c", attemptId: "att-7", conversationTimeoutMs: 1000 });
    assert.equal(res.status, "rejected");
    if (res.status === "rejected") assert.equal(res.reason, "wrong_conversation");
    assert.equal(calls.filter((c) => c.method === "Input.dispatchMouseEvent").length, 0);
    const sendLookupCalls = calls.filter((c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes("send-button"));
    assert.equal(sendLookupCalls.length, 0, "must not resolve Send coordinates before final fresh surface check passes");
  }

  console.log("review-browser/chatgpt-page-driver.test.ts: all assertions passed");
}

await main();
