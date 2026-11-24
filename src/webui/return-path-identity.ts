/**
 * Canonical `ReviewReturnPathIdentity` — binds WebUI catalog discovery,
 * durable catalog records, dispatch readiness, and qualification receipts to
 * the exact return path `(provider, settlementMode, connectorIdentity,
 * authenticatedPrincipalId, requiredProtocolSet)`.
 *
 * Uses existing authenticated connection identities and connector metadata;
 * introduces no separate credential system.
 */
import type { WebUiProviderId } from "../webui-projects/types.js";
import type { WebUiCatalogSettlementMode } from "../qualification/webui-catalog-store.js";
import type { ReviewRoutePurpose } from "../review-handoff/route-store.js";

export type RouteReturnPathState =
  | "bound"
  | "unresolved"
  | "legacy_requires_rebinding";

export function classifyRouteReturnPathState(input: {
  settlementMode: WebUiCatalogSettlementMode;
  expectedReturnPathPrincipalId?: string | null;
  expectedConnectorIdentity?: string | null;
  configuredReturnPath?: { authenticatedPrincipalId?: string; connectorIdentity?: string };
}): RouteReturnPathState {
  if (input.settlementMode !== "delivery_scoped_client") return "bound";
  const hasPrincipal = Boolean(input.expectedReturnPathPrincipalId?.trim());
  const hasConnector = Boolean(input.expectedConnectorIdentity?.trim());
  // Section 4: require the complete (principal, connector) identity tuple
  // before classifying a delivery_scoped_client route as fully bound.
  if (hasPrincipal && hasConnector) return "bound";
  if (hasPrincipal || hasConnector) return "legacy_requires_rebinding";
  const hasConfigured = Boolean(
    input.configuredReturnPath?.authenticatedPrincipalId?.trim()
    || input.configuredReturnPath?.connectorIdentity?.trim(),
  );
  return hasConfigured ? "legacy_requires_rebinding" : "unresolved";
}

export interface ReviewReturnPathIdentity {
  provider: WebUiProviderId;
  settlementMode: WebUiCatalogSettlementMode;
  connectorIdentity: string;
  authenticatedPrincipalId: string;
  requiredProtocolSet: string[];
}

export function requiredProtocolSetForPurpose(
  purpose: ReviewRoutePurpose = "review_loop",
): string[] {
  if (purpose === "supervisor_transport") {
    return [
      "kontrol.webui-supervisor-decision.v1",
      "kontrol.webui-agent-message.v1",
      "kontrol.human-approval-notice.v1",
    ];
  }
  return [
    "kontrol.review-browser-prompt.v1",
    "kontrol.webui-agent-message.v1",
    "kontrol.human-approval-notice.v1",
  ];
}

export function deriveConnectorIdentity(input: {
  authSource?: string;
  authenticatedPrincipalId?: string;
  /** Caller MUST set trustedBoundary=true ONLY when connectorHeader was verified on an authenticated ingress boundary. */
  trustedBoundary?: boolean;
  connectorHeader?: string;
  provider?: string;
}): string | undefined {
  if (input.trustedBoundary === true) {
    const explicitConnector = input.connectorHeader?.trim();
    if (explicitConnector && /^[A-Za-z0-9._:@/-]{1,128}$/.test(explicitConnector)) {
      return explicitConnector;
    }
  }
  const provider = input.provider?.trim().toLowerCase();
  if (input.authSource === "webui_reviewer_token" && input.authenticatedPrincipalId === "webui-reviewer") {
    return `webui-reviewer:${provider || "chatgpt"}`;
  }
  const principal = input.authenticatedPrincipalId?.trim();
  if (principal) {
    return provider ? `${principal}@${provider}` : principal;
  }
  return undefined;
}

export function resolveReviewReturnPathIdentity(input: {
  provider: string;
  settlementMode: WebUiCatalogSettlementMode;
  purpose?: ReviewRoutePurpose;
  authenticatedPrincipalId?: string;
  connectorIdentity?: string;
}): ReviewReturnPathIdentity {
  const provider = (input.provider?.trim().toLowerCase() || "chatgpt") as WebUiProviderId;
  const settlementMode: WebUiCatalogSettlementMode =
    input.settlementMode === "delivery_scoped_client" ? "delivery_scoped_client" : "reviewer_only";
  const requiredProtocolSet = requiredProtocolSetForPurpose(input.purpose ?? "review_loop");

  if (settlementMode === "reviewer_only") {
    const authenticatedPrincipalId = input.authenticatedPrincipalId?.trim() || "webui-reviewer";
    const connectorIdentity = input.connectorIdentity?.trim() || `webui-reviewer:${provider}`;
    return {
      provider,
      settlementMode,
      connectorIdentity,
      authenticatedPrincipalId,
      requiredProtocolSet,
    };
  }

  const authenticatedPrincipalId = input.authenticatedPrincipalId?.trim() || "";
  const connectorIdentity = input.connectorIdentity?.trim()
    || (authenticatedPrincipalId ? `${authenticatedPrincipalId}@${provider}` : "");
  return {
    provider,
    settlementMode,
    connectorIdentity,
    authenticatedPrincipalId,
    requiredProtocolSet,
  };
}
