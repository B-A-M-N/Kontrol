/**
 * Read-only MCP Tool Catalog Compatibility Diagnostic (Audit Section 16).
 *
 * Evaluates the exact role-specific `tools/list` catalog served through the
 * live MCP ingress to isolate schema, serialization, uniqueness, or missing
 * settlement-field discrepancies between Kontrol and external MCP connectors
 * (such as AgentGateway / ChatGPT / Gemini).
 */
import { fingerprintToolCatalog } from "./tool-catalog-handshake.js";

export interface CatalogCompatibilityReport {
  buildId: string;
  toolSurfaceVersion: string;
  authenticatedRole: string;
  catalogSha256: string;
  toolCount: number;
  requiredProtocolTools: string[];
  missingRequiredFields: string[];
  schemaValidationErrors: string[];
}

const REQUIRED_PROTOCOL_TOOL_FIELDS: Record<string, readonly string[]> = {
  provide_review_feedback: [
    "sessionId",
    "verdict",
    "deliveryId",
    "settlementCapability",
    "routeEpoch",
    "handoffId",
    "submissionId",
    "reviewEpoch",
    "diffSha256",
  ],
  resolve_agent_message: [
    "sessionId",
    "messageId",
    "deliveryId",
    "settlementCapability",
    "routeEpoch",
    "reply",
  ],
  submit_supervisor_decision: [
    "decisionId",
    "deliveryId",
    "settlementCapability",
    "routeEpoch",
    "inputSha256",
    "supervisorRevision",
    "submissionId",
    "reviewEpoch",
    "decision",
  ],
  get_supervisor_decision_input: [
    "decisionId",
    "deliveryId",
    "settlementCapability",
    "routeEpoch",
  ],
  acknowledge_human_approval_notice: [
    "deliveryId",
    "approvalId",
    "settlementCapability",
  ],
};

const REVIEWER_EXTRA_FIELDS: Record<string, readonly string[]> = {
  configure_review_loop: [
    "workSessionId",
    "enabled",
    "mode",
    "deliveryTransport",
    "settlementMode",
  ],
};

const UNSUPPORTED_HOST_SCHEMA_KEYWORDS = new Set([
  "$dynamicRef",
  "$dynamicAnchor",
  "patternProperties",
  "dependentSchemas",
  "unevaluatedProperties",
]);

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
  authenticatedRole: string;
  tools: Array<{ name: string; inputSchema?: Record<string, unknown>; [key: string]: unknown }>;
}): CatalogCompatibilityReport {
  const schemaValidationErrors: string[] = [];
  const seenNames = new Set<string>();
  const byName = new Map<string, { name: string; inputSchema?: Record<string, unknown> }>();

  for (const tool of input.tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name.trim()) {
      schemaValidationErrors.push("catalog contains a tool without a valid string name");
      continue;
    }
    if (seenNames.has(tool.name)) {
      schemaValidationErrors.push(`duplicate tool name in catalog: "${tool.name}"`);
    }
    seenNames.add(tool.name);
    byName.set(tool.name, tool);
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

  const requiredSpec: Record<string, readonly string[]> = {
    ...REQUIRED_PROTOCOL_TOOL_FIELDS,
    ...(input.authenticatedRole === "reviewer" || input.authenticatedRole === "owner" ? REVIEWER_EXTRA_FIELDS : {}),
  };

  const requiredProtocolTools: string[] = [];
  const missingRequiredFields: string[] = [];

  for (const [toolName, expectedFields] of Object.entries(requiredSpec)) {
    const tool = byName.get(toolName);
    if (!tool) {
      missingRequiredFields.push(`${toolName}:<tool_missing>`);
      continue;
    }
    requiredProtocolTools.push(toolName);
    const props = (tool.inputSchema?.properties ?? {}) as Record<string, unknown>;
    for (const field of expectedFields) {
      if (!(field in props)) {
        missingRequiredFields.push(`${toolName}.${field}`);
      }
    }
  }

  const fp = fingerprintToolCatalog({ tools: input.tools });
  if (!fp) {
    schemaValidationErrors.push("failed to compute canonical catalog SHA-256 fingerprint");
  }

  return {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    authenticatedRole: input.authenticatedRole,
    catalogSha256: fp?.sha256 ?? "",
    toolCount: input.tools.length,
    requiredProtocolTools,
    missingRequiredFields,
    schemaValidationErrors,
  };
}
