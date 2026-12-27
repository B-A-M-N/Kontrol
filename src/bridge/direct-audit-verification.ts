import type { BridgeConfig } from "./context.js";
import { requireWorkSessionRead } from "./shared.js";
import { resolveAuditVerification } from "../mission/direct-audit-verification.js";

export function resolveDirectAuditVerification(config: BridgeConfig, workspaceId: string, findings: unknown[]) {
  return resolveAuditVerification(config, workspaceId, findings,
    (sessionId) => !requireWorkSessionRead(config, sessionId));
}
