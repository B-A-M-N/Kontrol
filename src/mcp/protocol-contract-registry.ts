/**
 * Canonical MCP WebUI Protocol Contract Registry (Audit Section 6).
 *
 * Single source of truth for required WebUI protocol tools, required input
 * fields, expected output fields, reviewer admin contracts, and host-incompatible
 * JSON Schema keywords.
 *
 * Consumed by:
 *   - `src/mcp/workspace-server.ts` (live tools/list protocol-support derivation)
 *   - `src/mcp/catalog-compatibility.ts` (local catalog compatibility diagnostic)
 *   - `src/mcp/tool-catalog-handshake.ts` (required protocol tool sets)
 *   - `src/webui/tool-surface-authority.ts` (readiness & dispatch assurance)
 *
 * A protocol is reported as supported ONLY when ALL of its required tools AND
 * ALL of their required input fields (and required output fields when an
 * outputSchema is advertised) are structurally present in the catalog.
 */

export type WebUiProtocolId =
  | "kontrol.review-browser-prompt.v1"
  | "kontrol.webui-agent-message.v1"
  | "kontrol.webui-supervisor-decision.v1"
  | "kontrol.human-approval-notice.v1";

export interface ProtocolToolContract {
  readonly name: string;
  readonly requiredInputFields: readonly string[];
  readonly requiredOutputFields?: readonly string[];
}

export interface WebUiProtocolContract {
  readonly protocol: WebUiProtocolId;
  readonly tools: readonly ProtocolToolContract[];
}

export const WEBUI_PROTOCOL_CONTRACTS: Readonly<Record<WebUiProtocolId, WebUiProtocolContract>> = Object.freeze({
  "kontrol.review-browser-prompt.v1": Object.freeze({
    protocol: "kontrol.review-browser-prompt.v1",
    tools: Object.freeze([
      Object.freeze({
        name: "get_review_submission",
        requiredInputFields: Object.freeze([
          "sessionId",
          "submissionId",
          "deliveryId",
          "settlementCapability",
          "reviewEpoch",
          "diffSha256",
          "handoffId",
          "routeEpoch",
        ]),
        requiredOutputFields: Object.freeze([
          "submissionId",
          "sessionId",
          "status",
          "reviewEpoch",
          "patch",
        ]),
      }),
      Object.freeze({
        name: "provide_review_feedback",
        requiredInputFields: Object.freeze([
          "sessionId",
          "verdict",
          "deliveryId",
          "settlementCapability",
          "routeEpoch",
          "handoffId",
          "submissionId",
          "reviewEpoch",
          "diffSha256",
        ]),
      }),
    ]),
  }),
  "kontrol.webui-agent-message.v1": Object.freeze({
    protocol: "kontrol.webui-agent-message.v1",
    tools: Object.freeze([
      Object.freeze({
        name: "resolve_agent_message",
        requiredInputFields: Object.freeze([
          "sessionId",
          "messageId",
          "deliveryId",
          "settlementCapability",
          "routeEpoch",
          "reply",
        ]),
      }),
    ]),
  }),
  "kontrol.webui-supervisor-decision.v1": Object.freeze({
    protocol: "kontrol.webui-supervisor-decision.v1",
    tools: Object.freeze([
      Object.freeze({
        name: "get_supervisor_decision_input",
        requiredInputFields: Object.freeze([
          "decisionId",
          "deliveryId",
          "settlementCapability",
          "routeEpoch",
        ]),
      }),
      Object.freeze({
        name: "submit_supervisor_decision",
        requiredInputFields: Object.freeze([
          "decisionId",
          "deliveryId",
          "settlementCapability",
          "routeEpoch",
          "inputSha256",
          "supervisorRevision",
          "submissionId",
          "reviewEpoch",
          "decision",
        ]),
      }),
    ]),
  }),
  "kontrol.human-approval-notice.v1": Object.freeze({
    protocol: "kontrol.human-approval-notice.v1",
    tools: Object.freeze([
      Object.freeze({
        name: "acknowledge_human_approval_notice",
        requiredInputFields: Object.freeze([
          "deliveryId",
          "approvalId",
          "settlementCapability",
        ]),
      }),
    ]),
  }),
});

export const REVIEWER_ADMIN_TOOL_CONTRACTS: readonly ProtocolToolContract[] = Object.freeze([
  Object.freeze({
    name: "configure_review_loop",
    requiredInputFields: Object.freeze([
      "workSessionId",
      "enabled",
      "mode",
      "deliveryTransport",
      "settlementMode",
    ]),
  }),
]);

export const CORE_REQUIRED_WEBUI_PROTOCOLS: readonly WebUiProtocolId[] = Object.freeze([
  "kontrol.review-browser-prompt.v1",
  "kontrol.webui-agent-message.v1",
  "kontrol.webui-supervisor-decision.v1",
]);

export const ALL_WEBUI_PROTOCOLS: readonly WebUiProtocolId[] = Object.freeze([
  "kontrol.review-browser-prompt.v1",
  "kontrol.webui-agent-message.v1",
  "kontrol.webui-supervisor-decision.v1",
  "kontrol.human-approval-notice.v1",
]);

export const UNSUPPORTED_HOST_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "$dynamicRef",
  "$dynamicAnchor",
  "patternProperties",
  "dependentSchemas",
  "unevaluatedProperties",
]);

/** Derived map of protocol -> required tool names for callers needing tool inventories. */
export const CANONICAL_WEBUI_PROTOCOL_TOOL_NAMES: Readonly<Record<WebUiProtocolId, readonly string[]>> = Object.freeze({
  "kontrol.review-browser-prompt.v1": Object.freeze(
    WEBUI_PROTOCOL_CONTRACTS["kontrol.review-browser-prompt.v1"].tools.map((t) => t.name),
  ),
  "kontrol.webui-agent-message.v1": Object.freeze(
    WEBUI_PROTOCOL_CONTRACTS["kontrol.webui-agent-message.v1"].tools.map((t) => t.name),
  ),
  "kontrol.webui-supervisor-decision.v1": Object.freeze(
    WEBUI_PROTOCOL_CONTRACTS["kontrol.webui-supervisor-decision.v1"].tools.map((t) => t.name),
  ),
  "kontrol.human-approval-notice.v1": Object.freeze(
    WEBUI_PROTOCOL_CONTRACTS["kontrol.human-approval-notice.v1"].tools.map((t) => t.name),
  ),
});

export interface ListedToolDescriptorLike {
  name?: unknown;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ProtocolContractCoverageResult {
  requiredProtocolTools: string[];
  supportedProtocols: WebUiProtocolId[];
  missingRequiredFields: string[];
  /** True only when all core WebUI protocols satisfy both tool-name AND field contracts. */
  requiredProtocolToolsPresent: boolean;
}

function schemaProperties(schema?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const props = schema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return undefined;
  return props as Record<string, unknown>;
}

/**
 * Evaluate a `tools/list` descriptor array against the canonical WebUI
 * protocol contracts. Unlike tool-name-only checks, a protocol is marked
 * supported ONLY if every required tool AND every required input/output
 * contract field is present in the advertised schemas.
 */
export function evaluateProtocolContractCoverage(
  tools: readonly ListedToolDescriptorLike[],
  options?: { includeReviewerAdminTools?: boolean },
): ProtocolContractCoverageResult {
  const byName = new Map<string, ListedToolDescriptorLike>();
  for (const tool of tools) {
    if (tool && typeof tool.name === "string" && tool.name.trim()) {
      byName.set(tool.name, tool);
    }
  }

  const requiredProtocolTools: string[] = [];
  const seenRequired = new Set<string>();
  const missingRequiredFields: string[] = [];
  const supportedProtocols: WebUiProtocolId[] = [];

  const checkContract = (contract: ProtocolToolContract): boolean => {
    const tool = byName.get(contract.name);
    if (!tool) {
      missingRequiredFields.push(`${contract.name}:<tool_missing>`);
      return false;
    }
    if (!seenRequired.has(contract.name)) {
      seenRequired.add(contract.name);
      requiredProtocolTools.push(contract.name);
    }
    let ok = true;
    const inputProps = schemaProperties(tool.inputSchema) ?? {};
    for (const field of contract.requiredInputFields) {
      if (!(field in inputProps)) {
        missingRequiredFields.push(`${contract.name}.${field}`);
        ok = false;
      }
    }
    if (contract.requiredOutputFields && contract.requiredOutputFields.length > 0 && tool.outputSchema) {
      const outputProps = schemaProperties(tool.outputSchema) ?? {};
      for (const field of contract.requiredOutputFields) {
        if (!(field in outputProps)) {
          missingRequiredFields.push(`${contract.name}.output.${field}`);
          ok = false;
        }
      }
    }
    return ok;
  };

  for (const protocolId of ALL_WEBUI_PROTOCOLS) {
    const proto = WEBUI_PROTOCOL_CONTRACTS[protocolId];
    let protoComplete = true;
    for (const toolContract of proto.tools) {
      if (!checkContract(toolContract)) {
        protoComplete = false;
      }
    }
    if (protoComplete) {
      supportedProtocols.push(protocolId);
    }
  }

  if (options?.includeReviewerAdminTools) {
    for (const adminContract of REVIEWER_ADMIN_TOOL_CONTRACTS) {
      checkContract(adminContract);
    }
  }

  const supportedSet = new Set<string>(supportedProtocols);
  const requiredProtocolToolsPresent = CORE_REQUIRED_WEBUI_PROTOCOLS.every((p) => supportedSet.has(p));

  return {
    requiredProtocolTools,
    supportedProtocols,
    missingRequiredFields,
    requiredProtocolToolsPresent,
  };
}
