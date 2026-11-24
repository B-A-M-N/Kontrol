/**
 * Read-only MCP Tool Catalog Compatibility Diagnostic (Audit Sections 5 & 6).
 *
 * Evaluates the exact role-specific `tools/list` catalog served through the
 * live MCP ingress using the single canonical protocol contract registry
 * (`src/mcp/protocol-contract-registry.ts`).
 *
 * Truthfulness invariants:
 * - Never fabricates `observedAuthenticatedRole` from CLI `--role` flags;
 *   `requestedRole` and server-observed identity fields are strictly separate.
 * - Explicitly distinguishes `local_loopback` vs `configured_external_connector`
 *   ingress.
 * - Explicitly distinguishes local structural compatibility from demonstrated
 *   acceptance by an external host (ChatGPT / Gemini).
 */
import { fingerprintToolCatalog } from "./tool-catalog-handshake.js";
import {
  evaluateProtocolContractCoverage,
  UNSUPPORTED_HOST_SCHEMA_KEYWORDS,
  type WebUiProtocolId,
} from "./protocol-contract-registry.js";

export type CatalogCheckIngressKind =
  | "local_loopback"
  | "configured_external_connector";

export interface CatalogCompatibilityReport {
  requestedRole: string;
  observedAuthenticatedRole?: string;
  observedAuthSource?: string;
  observedPrincipalId?: string;
  observedConnectorIdentity?: string;
  observedProvider?: string;
  ingress: CatalogCheckIngressKind;
  targetUrl?: string;
  toolNamePrefix?: string;
  buildId: string;
  toolSurfaceVersion: string;
  /** Compatibility alias equal to observedAuthenticatedRole when positively observed, else "unobserved". */
  authenticatedRole: string;
  catalogSha256: string;
  toolCount: number;
  requiredProtocolTools: string[];
  supportedProtocols: WebUiProtocolId[];
  missingRequiredFields: string[];
  schemaValidationErrors: string[];
  localCompatibilityPassed: boolean;
  externalHostAcceptance: "unproven_by_local_scan";
}

function scanSchemaNode(
  toolName: string,
  node: unknown,
  path: string,
  errors: string[],
  depth = 0,
): void {
  if (depth > 25) {
    errors.push(`${toolName}${path}: schema nesting depth exceeded 25`);
    return;
  }
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  const obj = node as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (UNSUPPORTED_HOST_SCHEMA_KEYWORDS.has(key)) {
      errors.push(`${toolName}${path}: contains host-incompatible JSON Schema keyword "${key}"`);
    }
  }
  const properties = obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)
    ? (obj.properties as Record<string, unknown>)
    : undefined;
  if (Array.isArray(obj.required)) {
    for (const reqKey of obj.required) {
      if (typeof reqKey !== "string") {
        errors.push(`${toolName}${path}: non-string entry in required[]`);
      } else if (properties && !(reqKey in properties)) {
        errors.push(`${toolName}${path}: required property "${reqKey}" is absent from properties`);
      }
    }
  }
  if (properties) {
    for (const [propName, propSchema] of Object.entries(properties)) {
      scanSchemaNode(toolName, propSchema, `${path}.${propName}`, errors, depth + 1);
    }
  }
  if (obj.items) {
    scanSchemaNode(toolName, obj.items, `${path}[]`, errors, depth + 1);
  }
  for (const combinator of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = obj[combinator];
    if (Array.isArray(branches)) {
      branches.forEach((branch, idx) => scanSchemaNode(toolName, branch, `${path}.${combinator}[${idx}]`, errors, depth + 1));
    }
  }
}

export function evaluateCatalogCompatibility(input: {
  buildId: string;
  toolSurfaceVersion: string;
  requestedRole?: string;
  /** Legacy caller field; used as requestedRole when requestedRole is omitted, NEVER promoted to observedAuthenticatedRole. */
  authenticatedRole?: string;
  observedAuthenticatedRole?: string;
  observedAuthSource?: string;
  observedPrincipalId?: string;
  observedConnectorIdentity?: string;
  observedProvider?: string;
  ingress?: CatalogCheckIngressKind;
  targetUrl?: string;
  /** Optional explicit gateway tool-name prefix (e.g. "kontrol_" for aggregating MCP gateways). */
  toolNamePrefix?: string;
  tools: Array<{
    name: string;
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    [key: string]: unknown;
  }>;
}): CatalogCompatibilityReport {
  const requestedRole = (input.requestedRole ?? input.authenticatedRole ?? "reviewer").trim().toLowerCase();
  const observedAuthenticatedRole = input.observedAuthenticatedRole?.trim() || undefined;
  const schemaValidationErrors: string[] = [];
  const seenNames = new Set<string>();

  // Resolve optional gateway tool-name prefix (e.g. AgentGateway's `kontrol_`).
  // On local_loopback we never auto-strip prefixes; on configured_external_connector
  // we accept either an explicit prefix or a unique detected `<prefix>get_review_submission`.
  let detectedPrefix = input.toolNamePrefix?.trim() || undefined;
  if (!detectedPrefix && input.ingress === "configured_external_connector") {
    const hasUnprefixed = input.tools.some((t) => t?.name === "get_review_submission");
    if (!hasUnprefixed) {
      const candidates = input.tools
        .filter((t) => typeof t?.name === "string" && t.name.endsWith("get_review_submission") && t.name !== "get_review_submission")
        .map((t) => t.name.slice(0, t.name.length - "get_review_submission".length));
      if (candidates.length === 1 && candidates[0]) {
        detectedPrefix = candidates[0];
      }
    }
  }

  const toolsToEvaluate = detectedPrefix
    ? input.tools
      .filter((t) => typeof t?.name === "string" && t.name.startsWith(detectedPrefix!))
      .map((t) => ({ ...t, name: t.name.slice(detectedPrefix!.length) }))
    : input.tools;

  for (const tool of toolsToEvaluate) {
    if (!tool || typeof tool.name !== "string" || !tool.name.trim()) {
      schemaValidationErrors.push("catalog contains a tool without a valid string name");
      continue;
    }
    if (seenNames.has(tool.name)) {
      schemaValidationErrors.push(`duplicate tool name in catalog: "${tool.name}"`);
    }
    seenNames.add(tool.name);
    try {
      JSON.stringify(tool);
    } catch {
      schemaValidationErrors.push(`${tool.name}: tool descriptor is not JSON-serializable`);
    }
    if (!tool.inputSchema || typeof tool.inputSchema !== "object") {
      schemaValidationErrors.push(`${tool.name}: missing inputSchema object`);
    } else {
      if (tool.inputSchema.type !== "object") {
        schemaValidationErrors.push(`${tool.name}: root inputSchema.type is "${String(tool.inputSchema.type)}", expected "object"`);
      }
      scanSchemaNode(tool.name, tool.inputSchema, "", schemaValidationErrors);
    }
  }

  const effectiveRoleForAdminCheck = observedAuthenticatedRole ?? requestedRole;
  const coverage = evaluateProtocolContractCoverage(toolsToEvaluate, {
    includeReviewerAdminTools: effectiveRoleForAdminCheck === "reviewer" || effectiveRoleForAdminCheck === "owner",
  });

  const fp = fingerprintToolCatalog({ tools: input.tools });
  if (!fp) {
    schemaValidationErrors.push("failed to compute canonical catalog SHA-256 fingerprint");
  }

  const localCompatibilityPassed =
    Boolean(fp)
    && coverage.requiredProtocolToolsPresent
    && coverage.missingRequiredFields.length === 0
    && schemaValidationErrors.length === 0;

  return {
    requestedRole,
    ...(observedAuthenticatedRole ? { observedAuthenticatedRole } : {}),
    ...(input.observedAuthSource?.trim() ? { observedAuthSource: input.observedAuthSource.trim() } : {}),
    ...(input.observedPrincipalId?.trim() ? { observedPrincipalId: input.observedPrincipalId.trim() } : {}),
    ...(input.observedConnectorIdentity?.trim() ? { observedConnectorIdentity: input.observedConnectorIdentity.trim() } : {}),
    ...(input.observedProvider?.trim() ? { observedProvider: input.observedProvider.trim() } : {}),
    ingress: input.ingress ?? "local_loopback",
    ...(input.targetUrl ? { targetUrl: input.targetUrl } : {}),
    ...(detectedPrefix ? { toolNamePrefix: detectedPrefix } : {}),
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    authenticatedRole: observedAuthenticatedRole ?? "unobserved",
    catalogSha256: fp?.sha256 ?? "",
    toolCount: input.tools.length,
    requiredProtocolTools: coverage.requiredProtocolTools,
    supportedProtocols: coverage.supportedProtocols,
    missingRequiredFields: coverage.missingRequiredFields,
    schemaValidationErrors,
    localCompatibilityPassed,
    externalHostAcceptance: "unproven_by_local_scan",
  };
}
