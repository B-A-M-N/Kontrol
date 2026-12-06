// K-REV-038: canonical operational-evidence validation authority shared by
// beta-gate.mjs, beta-gate-final.mjs, release-evidence-contract.mjs, and
// release-bundle.mjs.
//
// Side-effect-free: validates an operational qualification report against the
// candidate build ID, tool-surface version, Workspace App identity, declared
// deployment profile/capabilities, freshness window, and content digest.
import { createHash } from "node:crypto";

export const OPERATIONAL_RECEIPT_KIND = "kontrol-operational-qualification";
export const OPERATIONAL_RECEIPT_SCHEMA_VERSION = 2;
export const DEFAULT_OPERATIONAL_RECEIPT_MAX_AGE_MS = 24 * 60 * 60_000;

export const ALWAYS_REQUIRED_OPERATIONAL_KINDS = Object.freeze([
  "reviewed_task_real_agent",
  "worker_cancellation",
]);

export const CAPABILITY_TO_OPERATIONAL_KIND = Object.freeze([
  [["persistent-review", "persistent_review_loop"], "persistent_review_loop"],
  [["participant-federation", "multi_participant_federation"], "multi_participant_federation"],
  [["agent-message-round-trip", "agent_message_round_trip"], "agent_message_round_trip"],
  [["worker-handoff", "worker_handoff"], "worker_handoff"],
  [["human-control", "workspace_app_human_control", "workspace-app"], "workspace_app_human_control"],
  [["webui-supervised-execution", "webui_round_trip"], "webui_round_trip"],
  [["native-surface", "native_surface_round_trip"], "native_surface_round_trip"],
  [["external-reviewer", "external_reviewer_round_trip"], "external_reviewer_round_trip"],
  [["mcp-events", "event-driven-review", "event_driven_review"], "external_reviewer_round_trip"],
  [["provider-interchangeability", "cross-provider-continuation", "cross_provider_continuation"], "external_reviewer_round_trip"],
]);

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function computeOperationalReportDigest(report) {
  if (!report || typeof report !== "object" || Array.isArray(report)) return "";
  const copy = { ...report };
  delete copy.contentSha256;
  return createHash("sha256").update(canonicalJson(copy)).digest("hex");
}

/**
 * Derive required operational qualification kinds strictly from the declared
 * deployment profile and capability contract — never from caller-selected
 * subsets or runtime health.
 */
export function resolveRequiredOperationalKindsFromContract({
  deploymentProfile,
  requiredCapabilities = [],
  requireAgentMessageReceipt = false,
  requirePersistentReviewLoop = false,
} = {}) {
  const required = new Set(ALWAYS_REQUIRED_OPERATIONAL_KINDS);
  const capSet = new Set(
    (Array.isArray(requiredCapabilities) ? requiredCapabilities : [])
      .filter((cap) => typeof cap === "string")
      .map((cap) => cap.trim().toLowerCase())
      .filter(Boolean),
  );
  for (const [tokens, kind] of CAPABILITY_TO_OPERATIONAL_KIND) {
    if (tokens.some((token) => capSet.has(token))) {
      required.add(kind);
    }
  }
  if (requirePersistentReviewLoop) {
    required.add("persistent_review_loop");
  }
  if (requireAgentMessageReceipt) {
    required.add("agent_message_round_trip");
  }
  if (deploymentProfile === "webui_supervised") {
    required.add("webui_round_trip");
    required.add("workspace_app_human_control");
    required.add("persistent_review_loop");
  } else if (
    deploymentProfile === "unattended_orchestration"
    || deploymentProfile === "external_reviewer"
    || deploymentProfile === "isolated_qualification"
  ) {
    required.add("external_reviewer_round_trip");
    required.add("persistent_review_loop");
  }
  return [...required].sort();
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateOperationalReceiptReport(report, options = {}) {
  const reasons = [];
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const maxAgeMs = Number.isFinite(options.maxAgeMs)
    ? options.maxAgeMs
    : DEFAULT_OPERATIONAL_RECEIPT_MAX_AGE_MS;

  if (!report || typeof report !== "object" || Array.isArray(report)) {
    return {
      valid: false,
      reasons: ["operational qualification receipt is missing or unreadable"],
      requiredKinds: [],
      missingKinds: [],
      failedKinds: [],
      contentSha256: undefined,
    };
  }

  if (report.kind !== OPERATIONAL_RECEIPT_KIND) {
    reasons.push(`wrong operational receipt kind: ${String(report.kind ?? "missing")}`);
  }
  if (report.schemaVersion !== OPERATIONAL_RECEIPT_SCHEMA_VERSION) {
    reasons.push(`unsupported operational receipt schemaVersion: ${String(report.schemaVersion ?? "missing")}`);
  }
  if (report.diagnosticSubset === true) {
    reasons.push("operational receipt used a caller-selected diagnostic subset and is ineligible for release qualification");
  }
  if (report.qualified !== true) {
    reasons.push("operational receipt is not qualified");
  }

  // Content digest integrity (prevents post-capture tampering/substitution).
  const expectedDigest = computeOperationalReportDigest(report);
  if (!isNonEmptyString(report.contentSha256)) {
    reasons.push("operational receipt contentSha256 is missing");
  } else if (report.contentSha256 !== expectedDigest) {
    reasons.push("operational receipt contentSha256 does not match report contents");
  }

  // Freshness / expiration checks.
  const createdAtMs = Date.parse(report.createdAt ?? "");
  if (!Number.isFinite(createdAtMs)) {
    reasons.push("operational receipt createdAt timestamp is missing or invalid");
  } else {
    if (createdAtMs > nowMs + 60_000) {
      reasons.push("operational receipt createdAt is in the future");
    }
    if (nowMs - createdAtMs > maxAgeMs) {
      reasons.push("operational receipt is expired (exceeds freshness window)");
    }
  }
  if (report.expiresAt !== undefined) {
    const expiresAtMs = Date.parse(report.expiresAt ?? "");
    if (!Number.isFinite(expiresAtMs)) {
      reasons.push("operational receipt expiresAt timestamp is invalid");
    } else if (expiresAtMs <= nowMs) {
      reasons.push("operational receipt has expired");
    } else if (Number.isFinite(createdAtMs) && expiresAtMs < createdAtMs) {
      reasons.push("operational receipt expiresAt precedes createdAt");
    }
  }

  // Exact candidate identity binding.
  if (!isNonEmptyString(report.buildId)) {
    reasons.push("operational receipt buildId is missing");
  } else if (options.candidateBuildId && report.buildId !== options.candidateBuildId) {
    reasons.push(`operational receipt buildId ${report.buildId} does not match candidate ${options.candidateBuildId}`);
  }

  if (!isNonEmptyString(report.toolSurfaceVersion)) {
    reasons.push("operational receipt toolSurfaceVersion is missing");
  } else if (options.expectedToolSurfaceVersion && report.toolSurfaceVersion !== options.expectedToolSurfaceVersion) {
    reasons.push(
      `operational receipt toolSurfaceVersion ${report.toolSurfaceVersion} does not match expected ${options.expectedToolSurfaceVersion}`,
    );
  }

  if (options.expectedWorkspaceAppBuildId) {
    if (!isNonEmptyString(report.workspaceAppBuildId)) {
      reasons.push("operational receipt workspaceAppBuildId is missing");
    } else if (report.workspaceAppBuildId !== options.expectedWorkspaceAppBuildId) {
      reasons.push(
        `operational receipt workspaceAppBuildId ${report.workspaceAppBuildId} does not match candidate ${options.expectedWorkspaceAppBuildId}`,
      );
    }
  }

  const effectiveProfile = options.expectedDeploymentProfile ?? report.deploymentProfile;
  if (options.expectedDeploymentProfile && report.deploymentProfile !== options.expectedDeploymentProfile) {
    reasons.push(
      `operational receipt deploymentProfile ${String(report.deploymentProfile ?? "missing")} does not match expected ${options.expectedDeploymentProfile}`,
    );
  }

  const effectiveCapabilities = Array.isArray(options.expectedRequiredCapabilities)
    ? options.expectedRequiredCapabilities
    : (Array.isArray(report.requiredCapabilities) ? report.requiredCapabilities : []);

  const contractRequiredKinds = resolveRequiredOperationalKindsFromContract({
    deploymentProfile: effectiveProfile,
    requiredCapabilities: effectiveCapabilities,
    requireAgentMessageReceipt: options.requireAgentMessageReceipt === true || report.requireAgentMessageReceipt === true,
    requirePersistentReviewLoop: options.requirePersistentReviewLoop === true || report.requirePersistentReviewLoop === true,
  });

  // Also include any additional kinds declared required inside the report itself
  // so a report cannot silently drop a required capability.
  const requiredKindsSet = new Set(contractRequiredKinds);
  if (Array.isArray(report.requiredKinds)) {
    for (const kind of report.requiredKinds) {
      if (isNonEmptyString(kind)) requiredKindsSet.add(kind);
    }
  }
  const requiredKinds = [...requiredKindsSet].sort();

  const results = Array.isArray(report.results) ? report.results : [];
  const items = Array.isArray(report.items) ? report.items : [];
  if (results.length === 0) {
    reasons.push("operational receipt has no required capability results");
  }
  if (items.length === 0) {
    reasons.push("operational receipt has no qualification items");
  }

  const expectedSubjects = options.expectedSubjectFingerprints && typeof options.expectedSubjectFingerprints === "object"
    ? options.expectedSubjectFingerprints
    : {};

  const missingKinds = [];
  const failedKinds = [];

  for (const kind of requiredKinds) {
    const resultEntry = results.find((entry) => entry && entry.kind === kind);
    const itemEntry = items.find((entry) => entry && entry.kind === kind);
    if (!resultEntry || !itemEntry) {
      missingKinds.push(kind);
      reasons.push(`required operational capability missing from receipt: ${kind}`);
      continue;
    }
    if (resultEntry.status !== "PASS" || itemEntry.state !== "qualified" || itemEntry.required !== true) {
      failedKinds.push(kind);
      reasons.push(
        `required operational capability ${kind} did not pass (result=${String(resultEntry.status)}, state=${String(itemEntry.state)})`,
      );
      continue;
    }
    if (!isNonEmptyString(resultEntry.receiptId) || !isNonEmptyString(itemEntry.receiptId)) {
      failedKinds.push(kind);
      reasons.push(`required operational capability ${kind} is missing a receiptId`);
      continue;
    }
    if (resultEntry.receiptId !== itemEntry.receiptId) {
      failedKinds.push(kind);
      reasons.push(`required operational capability ${kind} has inconsistent receiptId between results and items`);
      continue;
    }
    if (!isNonEmptyString(resultEntry.expectedSubjectFingerprint) || !isNonEmptyString(itemEntry.expectedSubjectFingerprint)) {
      failedKinds.push(kind);
      reasons.push(`required operational capability ${kind} is missing expectedSubjectFingerprint`);
      continue;
    }
    if (resultEntry.expectedSubjectFingerprint !== itemEntry.expectedSubjectFingerprint) {
      failedKinds.push(kind);
      reasons.push(`required operational capability ${kind} has inconsistent subject fingerprint`);
      continue;
    }
    if (isNonEmptyString(expectedSubjects[kind]) && resultEntry.expectedSubjectFingerprint !== expectedSubjects[kind]) {
      failedKinds.push(kind);
      reasons.push(
        `required operational capability ${kind} subject fingerprint mismatch (got ${resultEntry.expectedSubjectFingerprint}, expected ${expectedSubjects[kind]})`,
      );
    }
  }

  // Reject any item marked required=true in items that is not qualified.
  for (const item of items) {
    if (item && item.required === true && item.state !== "qualified") {
      if (!failedKinds.includes(item.kind)) {
        failedKinds.push(item.kind);
        reasons.push(`declared required operational item ${String(item.kind)} is ${String(item.state)}`);
      }
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
    requiredKinds,
    missingKinds,
    failedKinds,
    contentSha256: isNonEmptyString(report.contentSha256) ? report.contentSha256 : undefined,
    buildId: report.buildId,
    workspaceAppBuildId: report.workspaceAppBuildId,
    toolSurfaceVersion: report.toolSurfaceVersion,
    deploymentProfile: report.deploymentProfile,
  };
}
