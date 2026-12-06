import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/client.js";
import { readMcpToolSurface } from "../src/mcp/tool-names.js";
import { QUALIFICATION_KINDS, type QualificationKind } from "../src/qualification/runtime-receipts.js";
import { evaluateOperationalQualification, resolveRequiredQualificationKinds } from "../src/qualification/operational-status.js";
import {
  OPERATIONAL_RECEIPT_KIND,
  OPERATIONAL_RECEIPT_SCHEMA_VERSION,
  DEFAULT_OPERATIONAL_RECEIPT_MAX_AGE_MS,
  computeOperationalReportDigest,
} from "./lib/operational-receipt-contract.mjs";

const buildId = process.env.KONTROL_EXPECTED_BUILD_ID;
const reportPath = process.env.KONTROL_OPERATIONAL_RECEIPT_REPORT;

if (!buildId) {
  console.error("operational-receipt-gate: KONTROL_EXPECTED_BUILD_ID is required");
  process.exit(2);
}

const config = loadConfig();
const toolSurfaceVersion = (process.env.KONTROL_EXPECTED_TOOL_SURFACE_VERSION || "").trim()
  || readMcpToolSurface().version;
const workspaceAppBuildId = process.env.KONTROL_EXPECTED_WORKSPACE_APP_BUILD_ID || undefined;

const explicitRequired = process.env.KONTROL_REQUIRED_QUALIFICATION_KINDS
  ? process.env.KONTROL_REQUIRED_QUALIFICATION_KINDS.split(",").map((k) => k.trim()).filter(Boolean) as QualificationKind[]
  : undefined;

if (explicitRequired) {
  for (const kind of explicitRequired) {
    if (!QUALIFICATION_KINDS.includes(kind)) {
      console.error(`operational-receipt-gate: unknown required kind ${kind}`);
      process.exit(2);
    }
  }
}

const subjectOverrides: Partial<Record<QualificationKind, string>> = {};
for (const kind of QUALIFICATION_KINDS) {
  const override = process.env[`KONTROL_EXPECTED_SUBJECT_${kind.toUpperCase()}`];
  if (override) subjectOverrides[kind] = override;
}

const deploymentProfile = process.env.KONTROL_DEPLOYMENT_PROFILE || undefined;
const requiredCapabilities = process.env.KONTROL_REQUIRED_CAPABILITIES
  ? process.env.KONTROL_REQUIRED_CAPABILITIES.split(",").map((k) => k.trim()).filter(Boolean)
  : undefined;
const requireAgentMessageReceipt = process.env.KONTROL_REQUIRE_AGENT_MESSAGE_RECEIPT === "1";

const db = openDatabase(config.stateDir);
let status;
let contractRequiredKinds: QualificationKind[] = [];
try {
  contractRequiredKinds = [...resolveRequiredQualificationKinds({
    db,
    deploymentProfile,
    requiredCapabilities,
    requireAgentMessageReceipt,
  })].sort();
  status = evaluateOperationalQualification({
    db,
    buildIdentity: { buildId, workspaceAppBuildId },
    toolSurfaceVersion,
    deploymentProfile,
    requiredKinds: explicitRequired,
    requiredCapabilities,
    requireAgentMessageReceipt,
    configuredProfileId: config.webuiBrowserProfileId,
    workspaceSessionId: process.env.KONTROL_QUALIFY_WORKSPACE_SESSION_ID || undefined,
    targetAgentName: process.env.KONTROL_QUALIFY_AGENT || undefined,
    handoffFrom: process.env.KONTROL_QUALIFY_HANDOFF_FROM || undefined,
    handoffTo: process.env.KONTROL_QUALIFY_HANDOFF_TO || undefined,
    subjectOverrides,
  });
} finally {
  db.close();
}

const diagnosticSubset = Boolean(
  explicitRequired
  && contractRequiredKinds.some((kind) => !explicitRequired.includes(kind)),
);

const results = status.items
  .filter((item) => item.required)
  .map((item) => ({
    kind: item.kind,
    status: item.state === "qualified" ? "PASS" as const : item.state === "stale" ? "STALE" as const : "MISSING" as const,
    availableToExecute: item.availableToExecute,
    ...(item.receiptId ? { receiptId: item.receiptId } : {}),
    expectedSubjectFingerprint: item.expectedSubjectFingerprint,
    ...(item.reason ? { reason: item.reason } : {}),
  }));

const now = new Date();
const reportPayload = {
  kind: OPERATIONAL_RECEIPT_KIND,
  schemaVersion: OPERATIONAL_RECEIPT_SCHEMA_VERSION,
  createdAt: now.toISOString(),
  expiresAt: new Date(now.getTime() + DEFAULT_OPERATIONAL_RECEIPT_MAX_AGE_MS).toISOString(),
  buildId: status.buildId,
  ...(workspaceAppBuildId ? { workspaceAppBuildId } : {}),
  toolSurfaceVersion: status.toolSurfaceVersion,
  ...(deploymentProfile ? { deploymentProfile } : {}),
  requiredCapabilities: requiredCapabilities ?? [],
  requiredKinds: status.items.filter((item) => item.required).map((item) => item.kind).sort(),
  requireAgentMessageReceipt,
  diagnosticSubset,
  qualified: status.qualified && !diagnosticSubset,
  results,
  items: status.items,
};
const report = {
  ...reportPayload,
  contentSha256: computeOperationalReportDigest(reportPayload),
};
if (reportPath) {
  mkdirSync(dirname(reportPath), { recursive: true, mode: 0o700 });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
}
for (const result of results) {
  console.log(`[operational-receipts] ${result.status} ${result.kind}${result.reason ? ` (${result.reason})` : ""}`);
}
if (!report.qualified) {
  console.error("[operational-receipts] NOT QUALIFIED: current build/subject-bound operational receipts are required");
  process.exit(1);
}
console.log("[operational-receipts] QUALIFIED");
