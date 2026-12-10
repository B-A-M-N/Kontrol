/**
 * K-REV-062: Bounded asynchronous Hermes provider-preflight runner with
 * bidirectional `session_binding` / `session_binding_ack` handshake, binding
 * identity validation, timeout + process-group termination, and strict
 * inference verification.
 */
import { spawn } from "node:child_process";
import { classifyHermesStopReason } from "./hermes-stop-reason.mjs";

export function validatePreflightSessionBinding(event, expectedSpec) {
  if (!event || typeof event !== "object") {
    return { ok: false, reason: "session_binding event is not an object" };
  }
  const requestId = typeof event.requestId === "string" ? event.requestId.trim() : "";
  const providerSessionId = typeof event.providerSessionId === "string" ? event.providerSessionId.trim() : "";
  if (!requestId) return { ok: false, reason: "session_binding missing requestId" };
  if (!providerSessionId) return { ok: false, reason: "session_binding missing providerSessionId" };
  for (const field of ["workSessionId", "agentId", "workspaceRoot", "providerGeneration"]) {
    if (event[field] !== expectedSpec[field]) {
      return {
        ok: false,
        reason: `session_binding ${field} mismatch (got ${String(event[field])}, expected ${String(expectedSpec[field])})`,
      };
    }
  }
  return { ok: true, requestId, providerSessionId };
}

function terminateChildGroup(proc, signal) {
  if (!proc.pid) return;
  try {
    process.kill(-proc.pid, signal);
  } catch {
    try { proc.kill(signal); } catch { /* already exited */ }
  }
}

export async function runHermesPreflightRunner({
  pythonBin = process.env.HERMES_NATIVE_PYTHON || "python3",
  runnerPath,
  env,
  spec,
  challenge,
  timeoutMs = 120_000,
}) {
  return await new Promise((resolvePromise) => {
    const proc = spawn(pythonBin, [runnerPath], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    let completed;
    let failed = false;
    let timedOut = false;
    let bindingAccepted = false;
    let bindingRejected = false;
    let bindingRejectionReason;
    let spawnError;
    let lineRemainder = "";

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return; // non-JSON diagnostics are ignored
      }
      if (!event || typeof event !== "object") return;

      if (event.type === "session_binding") {
        const check = validatePreflightSessionBinding(event, spec);
        const reqId = typeof event.requestId === "string" ? event.requestId : "";
        if (check.ok) {
          bindingAccepted = true;
          try {
            proc.stdin.write(`${JSON.stringify({
              type: "session_binding_ack",
              requestId: check.requestId,
              accepted: true,
            })}\n`);
          } catch { /* child closed stdin */ }
        } else {
          bindingRejected = true;
          bindingRejectionReason = check.reason;
          failed = true;
          if (reqId) {
            try {
              proc.stdin.write(`${JSON.stringify({
                type: "session_binding_ack",
                requestId: reqId,
                accepted: false,
                error: check.reason,
              })}\n`);
            } catch { /* child closed stdin */ }
          }
        }
        return;
      }

      if (event.type === "error") {
        failed = true;
        return;
      }
      if (event.type === "complete") {
        completed = event;
      }
    };

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      const parts = (lineRemainder + chunk).split("\n");
      lineRemainder = parts.pop() ?? "";
      for (const part of parts) handleLine(part);
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", () => { /* bounded: ignore stderr to avoid credential leakage */ });

    let killEscalation;
    const timer = setTimeout(() => {
      timedOut = true;
      terminateChildGroup(proc, "SIGTERM");
      killEscalation = setTimeout(() => terminateChildGroup(proc, "SIGKILL"), 2_000);
      killEscalation.unref?.();
    }, timeoutMs);
    timer.unref?.();

    const finalize = (exitCode) => {
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      if (lineRemainder.trim()) handleLine(lineRemainder);
      try { proc.stdin.end(); } catch { /* ignore */ }

      const stopReason = classifyHermesStopReason(completed?.stopReason);
      const response = typeof completed?.responseText === "string" ? completed.responseText : "";
      const passed = Boolean(
        !spawnError
        && exitCode === 0
        && !timedOut
        && !failed
        && !bindingRejected
        && bindingAccepted
        && completed
        && stopReason.status === "completed"
        && response.includes(challenge),
      );

      let blockerCode;
      if (!passed) {
        if (timedOut) blockerCode = "inference_timeout";
        else if (bindingRejected) blockerCode = "session_binding_rejected";
        else if (failed || spawnError) blockerCode = "inference_failed";
        else if (!bindingAccepted) blockerCode = "protocol_incomplete";
        else blockerCode = "inference_unverified";
      }

      resolvePromise({
        passed,
        blockerCode,
        exitCode,
        timedOut,
        failed,
        bindingAccepted,
        bindingRejected,
        ...(bindingRejectionReason ? { bindingRejectionReason } : {}),
        stopReason: stopReason.status,
      });
    };

    proc.once("error", (err) => {
      spawnError = err;
      failed = true;
      finalize(1);
    });
    proc.once("exit", (code) => {
      finalize(code ?? 1);
    });
  });
}
