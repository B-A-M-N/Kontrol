/**
 * ACP endpoint URL policy, loopback credential gating, timeout configuration,
 * and dispatch-error certainty classification.
 */
export const DEFAULT_ACP_TIMEOUT_FALLBACK_MS = 5 * 60_000;
let defaultAcpTimeoutMs = DEFAULT_ACP_TIMEOUT_FALLBACK_MS;

export function setDefaultAcpTimeout(ms: number | undefined): void {
  defaultAcpTimeoutMs = ms !== undefined && Number.isSafeInteger(ms) && ms > 0 ? ms : DEFAULT_ACP_TIMEOUT_FALLBACK_MS;
}

export function getAcpTimeout(): number {
  return defaultAcpTimeoutMs;
}

export function isLoopbackAgentUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function authHeadersForAgent(url: string, sharedSecret?: string): Record<string, string> {
  if (!sharedSecret || !isLoopbackAgentUrl(url)) return {};
  return { Authorization: `Bearer ${sharedSecret}` };
}

export class AcpDispatchError extends Error {
  constructor(
    message: string,
    readonly certainty: "rejected" | "uncertain",
    readonly httpStatus?: number,
    readonly errorCode?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AcpDispatchError";
  }
}

function networkErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const record = current as { code?: unknown; cause?: unknown };
    if (typeof record.code === "string") return record.code;
    current = record.cause;
  }
  return undefined;
}

export function dispatchFailureCertainty(error: unknown): "rejected" | "uncertain" {
  const code = networkErrorCode(error);
  if (code && ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"].includes(code)) {
    return "rejected";
  }
  return "uncertain";
}
