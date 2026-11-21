/**
 * Fencing regression: an unresolved handoff transfer must not be silently
 * superseded by a second operator request. Idempotent replay and a no-op
 * "unchanged" request stay allowed; a settled transfer permits a fresh one.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createWorkSessionHandoffService } from "./service.js";

function startHealthyAgent(): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url?.startsWith("/runs/by-dispatch-id/")) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { code: "not_found" } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: "not_found" } }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no listen address");
      resolve({ url: `http://127.0.0.1:${address.port}`, server });
    });
  });
}

const { url, server } = await startHealthyAgent();
try {
  const events: Array<{ type: string; payload: Record<string, unknown>; createdAt: string }> = [];
  const store = {
    appendEvent: (event: { type: string; payload: Record<string, unknown> }) => {
      events.push({ ...event, createdAt: new Date().toISOString() });
      return event as never;
    },
    getLatestEventForSession: (_sessionId: string, type: string, match?: { field: string; value: string }) => {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i];
        if (event.type !== type) continue;
        if (match && event.payload[match.field] !== match.value) continue;
        return event as never;
      }
      return undefined;
    },
  };
  const service = createWorkSessionHandoffService({
    workSessions: {
      get: () => ({ id: "session-1", title: "fence regression", status: "in_progress" }) as never,
      getLatestSubmission: () => undefined as never,
      getLatestFeedback: () => undefined as never,
    },
    agentRegistry: {
      listAlive: () => [{ id: "agent-hermes", name: "hermes", role: "agent", url }] as never,
      get: (id: string) => ({ id, name: "hermes" }) as never,
      getRunByWorkSessionId: () => ({ runId: "run-1", agentId: "agent-muse", agentName: "muse" }) as never,
      getLatestDispatchAttemptForRun: () => ({ agentId: "agent-muse" }) as never,
    },
    eventStore: store as never,
  });

  const first = await service.requestHandoff({ sessionId: "session-1", toAgent: "hermes", idempotencyKey: "op-1" });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.ok && first.status, "requested");
  const transferId = first.ok ? first.transferId : undefined;
  assert.ok(transferId);

  // Same logical operation replays the original transfer even while unresolved.
  const replay = await service.requestHandoff({ sessionId: "session-1", toAgent: "hermes", idempotencyKey: "op-1" });
  assert.equal(replay.ok && replay.replayed, true, "idempotent replay stays available while unresolved");

  // A distinct unresolved request is fenced with a machine-readable code.
  const blocked = await service.requestHandoff({ sessionId: "session-1", toAgent: "hermes", idempotencyKey: "op-2" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.ok ? "" : blocked.code, "handoff_in_progress");
  assert.match(blocked.ok ? "" : blocked.message, /already in progress/);
  assert.equal(events.filter((e) => e.type === "session.handoff").length, 1, "no second transfer event was created");

  // A settled transfer permits a fresh request.
  store.appendEvent({
    type: "session.handoff.state",
    payload: { transferId, state: "committed", toAgent: "hermes" },
  });
  const afterCommit = await service.requestHandoff({ sessionId: "session-1", toAgent: "hermes", idempotencyKey: "op-3" });
  assert.equal(afterCommit.ok, true, JSON.stringify(afterCommit));
  assert.equal(events.filter((e) => e.type === "session.handoff").length, 2, "a settled transfer allows a new one");
  assert.notEqual(afterCommit.ok ? afterCommit.transferId : undefined, transferId);
} finally {
  server.close();
}
console.log("service.handoff-fence.test.ts: all assertions passed");
