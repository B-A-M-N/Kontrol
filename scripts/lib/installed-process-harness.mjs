import { spawn } from "node:child_process";
import { formatRedactedOutputTail } from "./qualification-process.mjs";

const MAX_DIAGNOSTIC_CHARS = 12_000;

/**
 * Platform-aware lifecycle harness for spawned installed Kontrol servers.
 *
 * - Always launches via `process.execPath` (no bare `"node"` PATH reliance).
 * - Registers `error`, `exit`, and `close` handlers immediately after spawn.
 * - Bounds HTTP readiness polling (both outer deadline and per-request timeout).
 * - Requires graceful `exitCode === 0` on POSIX `SIGTERM`, and distinguishes
 *   harness-requested termination from unexpected crashes on Windows.
 */
export function startInstalledServer({
  cliPath,
  args = ["serve"],
  cwd,
  env,
  label = "installed-server",
  platform = process.platform,
  node = process.execPath,
} = {}) {
  const child = spawn(node, [cliPath, ...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let spawnError = null;
  let stopRequested = false;
  let exitState = null;

  const appendTail = (current, chunk) => (current + chunk.toString("utf8")).slice(-MAX_DIAGNOSTIC_CHARS);
  const onStdout = (chunk) => { stdout = appendTail(stdout, chunk); };
  const onStderr = (chunk) => { stderr = appendTail(stderr, chunk); };
  const onError = (err) => { spawnError = err; };
  const onExit = (code, signal) => {
    if (!exitState) exitState = { code, signal };
  };

  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);
  child.once("error", onError);
  child.once("exit", onExit);

  function diagnostics() {
    const combined = [
      spawnError ? `spawnError=${spawnError.message}` : "",
      stdout ? `stdout:\n${stdout}` : "",
      stderr ? `stderr:\n${stderr}` : "",
    ].filter(Boolean).join("\n");
    return formatRedactedOutputTail(combined, { maxChars: MAX_DIAGNOSTIC_CHARS });
  }

  function disposeListeners() {
    child.stdout?.off("data", onStdout);
    child.stderr?.off("data", onStderr);
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.off("error", onError);
    child.off("exit", onExit);
    child.unref?.();
  }

  function isExited() {
    return Boolean(exitState) || child.exitCode !== null || child.signalCode !== null;
  }

  async function waitForExit(timeoutMs = 15_000) {
    if (isExited()) {
      return {
        exitCode: exitState?.code ?? child.exitCode,
        signalCode: exitState?.signal ?? child.signalCode,
        timedOut: false,
      };
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (timedOut) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off("exit", handleExit);
        child.off("error", handleError);
        resolve({
          exitCode: exitState?.code ?? child.exitCode,
          signalCode: exitState?.signal ?? child.signalCode,
          timedOut,
        });
      };
      const handleExit = () => finish(false);
      const handleError = () => finish(false);
      const timer = setTimeout(() => finish(true), timeoutMs);
      timer.unref?.();
      child.once("exit", handleExit);
      child.once("error", handleError);
    });
  }

  async function waitForReady(url, { timeoutMs = 30_000, pollIntervalMs = 50, requestTimeoutMs = 2_000 } = {}) {
    const startedAt = Date.now();
    let lastError = "";
    while (Date.now() - startedAt < timeoutMs) {
      if (spawnError) {
        throw new Error(`[${label}] spawn failed before readiness: ${spawnError.message}\n${diagnostics()}`);
      }
      if (isExited()) {
        throw new Error(
          `[${label}] exited unexpectedly before readiness ` +
          `(exit=${child.exitCode}, signal=${child.signalCode}):\n${diagnostics()}`,
        );
      }
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) break;
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(Math.max(1, Math.min(remainingMs, requestTimeoutMs))),
        });
        await response.body?.cancel?.().catch(() => undefined);
        if (response.ok) {
          const startupMs = Date.now() - startedAt;
          return { startupMs, status: response.status };
        }
        lastError = `HTTP ${response.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    throw new Error(
      `[${label}] did not become ready at ${url} within ${timeoutMs}ms (lastError=${lastError}):\n${diagnostics()}`,
    );
  }

  async function stop({ timeoutMs = 15_000, killEscalationMs = 5_000 } = {}) {
    try {
      if (spawnError) {
        throw new Error(`[${label}] process errored before shutdown: ${spawnError.message}\n${diagnostics()}`);
      }
      if (isExited()) {
        throw new Error(
          `[${label}] exited unexpectedly before shutdown was requested ` +
          `(exit=${child.exitCode}, signal=${child.signalCode}):\n${diagnostics()}`,
        );
      }
      stopRequested = true;
      let killed = false;
      try {
        killed = child.kill("SIGTERM");
      } catch (error) {
        throw new Error(
          `[${label}] failed to deliver SIGTERM: ${error instanceof Error ? error.message : String(error)}\n${diagnostics()}`,
        );
      }
      if (!killed && !isExited()) {
        throw new Error(`[${label}] SIGTERM delivery returned false while process was still alive:\n${diagnostics()}`);
      }
      const result = await waitForExit(timeoutMs);
      if (result.timedOut) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Best-effort escalation after timeout.
        }
        await waitForExit(killEscalationMs);
        throw new Error(
          `[${label}] did not exit within ${timeoutMs}ms after SIGTERM (escalated to SIGKILL):\n${diagnostics()}`,
        );
      }
      if (platform === "win32") {
        // On Windows, Node's child.kill("SIGTERM") terminates via TerminateProcess,
        // yielding signalCode="SIGTERM" with exitCode=null, or exitCode=0 if the
        // server exited cleanly. Reject any other exit code (unexpected crash).
        const ok = stopRequested && (result.exitCode === 0 || (result.exitCode === null && result.signalCode === "SIGTERM"));
        if (!ok) {
          throw new Error(
            `[${label}] unexpected Windows termination outcome ` +
            `(exit=${result.exitCode}, signal=${result.signalCode}):\n${diagnostics()}`,
          );
        }
      } else if (result.exitCode !== 0) {
        throw new Error(
          `[${label}] did not exit cleanly on SIGTERM ` +
          `(exit=${result.exitCode}, signal=${result.signalCode}):\n${diagnostics()}`,
        );
      }
      return result;
    } finally {
      disposeListeners();
    }
  }

  return {
    child,
    waitForReady,
    waitForExit,
    stop,
    diagnostics,
  };
}

export async function postMcpBounded(url, body, { sessionId, timeoutMs = 30_000 } = {}) {
  const startedAt = Date.now();
  const method = body?.method ?? "unknown";
  const id = body?.id ?? "none";
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  };
  let response;
  let text;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    throw new Error(
      `MCP request failed (method=${method}, id=${id}, elapsed=${elapsedMs}ms, timeout=${timeoutMs}ms): ` +
      `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!text) return { response, body: undefined };
  const dataLine = text.split(/\r?\n/).filter((line) => line.startsWith("data:")).at(-1);
  return { response, body: JSON.parse(dataLine ? dataLine.slice(5).trim() : text) };
}
