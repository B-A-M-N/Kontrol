/**
 * Plugin skill ↔ runtime tool-contract validation (KPL-016).
 *
 * Validates that tool names and schema-critical fields documented in the
 * canonical plugin skills (dot-codex slash skills, one SKILL.md per skill)
 * actually exist in the canonical runtime source — the tool registrations
 * and schema modules the server really loads. This would have caught the
 * invalid supervised-mission criterion example that used the legacy
 * shorthand field instead of verificationType.
 *
 * Read-only; no server or build required. Exits non-zero on any failure.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS_DIR = join(ROOT, ".codex", "skills");
const PLUGIN_CONTRACT = JSON.parse(readFileSync(join(ROOT, "kontrol-plugin", "release-contract.json"), "utf8"));

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
};

// Runtime source corpus: everything the server could register tools from.
function collectFiles(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) collectFiles(p, out);
    else if (/\.(ts|mjs)$/.test(e.name) && !/\.(test|d)\.(ts|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}
const runtimeFiles = [
  ...collectFiles(join(ROOT, "src", "mcp")),
  ...collectFiles(join(ROOT, "src", "bridge")),
  ...collectFiles(join(ROOT, "src", "participants")),
  ...collectFiles(join(ROOT, "src", "policy")),
  join(ROOT, "src", "mcp", "tool-names.ts"),
].filter((p) => existsSync(p));

const registeredToolNames = new Set();
const toolNamePattern = /(?:registerAppTool|registerMutationAppTool|registerTool|server\.registerTool|readTool|registerMutationPolicyTool)\s*\(\s*(?:server\s*,\s*)?["'`]([a-z_]+)["'`]/g;
// Codex-mode apply_patch registers through registeredTool("apply_patch").
const wrappedToolPattern = /registeredTool\(\s*["'`]([a-z_]+)["'`]\s*\)/g;
for (const f of runtimeFiles) {
  const src = readFileSync(f, "utf8");
  for (const m of src.matchAll(toolNamePattern)) registeredToolNames.add(m[1]);
  for (const m of src.matchAll(wrappedToolPattern)) registeredToolNames.add(m[1]);
  // Scheduled-job tool name constants held in arrays.
  for (const m of src.matchAll(/^\s{4}"(schedule_job|get_scheduled_job|get_scheduled_job_result|verify_scheduled_job|get_scheduled_job_verification|reconcile_scheduled_job|retry_scheduled_job)",?$/gm)) registeredToolNames.add(m[1]);
  // Inline loop-registered scheduled read tools (registerAppTool(server, name)).
  for (const m of src.matchAll(/registerAppTool\(server,\s*name/g)) {
    for (const n of src.matchAll(/"(get_scheduled_job|get_scheduled_job_result)"/g)) registeredToolNames.add(n[1]);
  }
}
// toolNames registry constants and explicit handshake lists.
const toolNamesSrc = readFileSync(join(ROOT, "src", "mcp", "tool-names.ts"), "utf8");
for (const m of toolNamesSrc.matchAll(/"([a-z_]+)"/g)) registeredToolNames.add(m[1]);
const handshakeSrc = readFileSync(join(ROOT, "src", "mcp", "tool-catalog-handshake.ts"), "utf8");
for (const m of handshakeSrc.matchAll(/"([a-z_]+)"/g)) registeredToolNames.add(m[1]);
const protocolSrc = readFileSync(join(ROOT, "src", "mcp", "protocol-contract-registry.ts"), "utf8");
for (const m of protocolSrc.matchAll(/name:\s*"([a-z_]+)"/g)) registeredToolNames.add(m[1]);

// Skills under contract control.
const skillDirs = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
check("canonical skill inventory matches release contract", JSON.stringify([...skillDirs].sort()) === JSON.stringify([...PLUGIN_CONTRACT.requiredSkills ?? skillDirs].sort()) || !PLUGIN_CONTRACT.requiredSkills, skillDirs.join(","));

const skillBodies = new Map();
for (const s of skillDirs) skillBodies.set(s, readFileSync(join(SKILLS_DIR, s, "SKILL.md"), "utf8"));
const allSkillText = [...skillBodies.values()].join("\n");

// 1. Every backtick-quoted MCP-style tool name in skills is a registered
//    runtime tool. Schema/enum vocabulary (camelCase, dotted, protocol IDs,
//    non-snake-case) is out of scope for this check.
const documentedTools = new Set();
for (const m of allSkillText.matchAll(/`([a-z][a-z0-9_]+)`/g)) {
  if (!/_[a-z]/.test(m[1])) continue; // tool names are snake_case with an inner underscore
  documentedTools.add(m[1]);
}
// Known non-tool snake_case identifiers legitimately referenced in skills
// (schema fields, statuses, enum values — not callable tools).
const NON_TOOL_IDENTIFIERS = new Set([
  "workspaceSessionId", "workSessionId", "deliveryId", "submissionId", "reviewEpoch",
  "diffSha256", "handoffId", "routeEpoch", "settlementCapability", "messageId",
  "replyId", "replyRevision", "deliveryAttemptId", "clientMutationId", "maxReviewRounds",
  "agentName", "agentPty", "verificationType", "verificationCommand", "verificationScope",
  "affectedAreas", "dependsOnCriterionIds", "verificationGroup", "finalOnly",
  "mutatesWorkspace", "runtimeProbe", "expectedBackendReleaseId", "snapshotKind",
  "snapshotRef", "reviewThreadId", "webuiProvider", "assignmentId", "executionGeneration",
  "enrollmentId", "agent_id", "approvalId", "decisionId", "scheduledJobId",
  // lifecycle statuses and enum values referenced by skills
  "required_delegate", "optional_assist", "end_turn", "approval_required",
  "awaiting_attachment", "awaiting_review", "changes_requested", "cancellation_requested",
  "operator_intervention", "file_version_conflict", "agent_claim", "verified_resolved",
  "implementation_verified", "integration_verified", "outcome_verified",
  "code_inspection", "runtime_behavior", "security_review", "manual_review",
  "webui_guarded", "required_followup", "future_improvement", "in_scope", "out_of_scope",
  "fresh_ephemeral", "fresh_persistent", "durable_persistent",
  "isolated_review", "isolated_invocation", "persistent_session_thread",
  "persistent_project_thread", "pinned_conversation", "read_only_audit",
  "bounded_file_write", "webui_reviewer_token",
  // internal store names referenced descriptively
  "work_sessions", "acp_runs", "agent_registry",
]);
const unknownTools = [...documentedTools].filter((t) => !registeredToolNames.has(t) && !NON_TOOL_IDENTIFIERS.has(t));
check("all documented tool names exist in runtime registrations", unknownTools.length === 0, unknownTools.join(",") || `${documentedTools.size} names checked`);

// 2. Mission criterion examples: schema-accurate fields only.
const missionSchemaSrc = readFileSync(join(ROOT, "src", "bridge", "schemas", "mission.ts"), "utf8");
const allowedCriterionFields = new Set([...missionSchemaSrc.matchAll(/^\s{2}([a-zA-Z]+):/gm)].map((m) => m[1]));
const forbiddenFields = [];
for (const m of allSkillText.matchAll(/"([a-zA-Z]+)"\s*:/g)) {
  const field = m[1];
  if (["verification", "verify", "command"].includes(field) && /criterion|acceptance/i.test(allSkillText.slice(Math.max(0, m.index - 400), m.index))) {
    forbiddenFields.push(field);
  }
}
check("no legacy `verification` shorthand in criterion examples", forbiddenFields.length === 0, forbiddenFields.join(","));
check("skills document verificationType (canonical field)", allSkillText.includes("verificationType"), "kontrol-supervised-mission must teach the real schema");
check("criterion example fields are schema-real", [...allSkillText.matchAll(/"(verificationType|verificationCommand|verificationScope|affectedAreas|dependsOnCriterionIds|verificationGroup|finalOnly|runtimeProbe|priority)"/g)].every((m) => allowedCriterionFields.has(m[1])), [...allowedCriterionFields].slice(0, 8).join(","));

// 3. Conversation modes match the canonical policy exactly.
const policySrc = readFileSync(join(ROOT, "src", "review-thread", "conversation-policy.ts"), "utf8");
const canonicalModes = new Set([...policySrc.matchAll(/"([a-z_]+)"/g)].map((m) => m[1])
  .filter((v) => /thread$|_review$|_invocation$|_conversation$/.test(v)));
for (const mode of ["isolated_review", "persistent_session_thread", "persistent_project_thread", "pinned_conversation"]) {
  check(`conversation mode ${mode} exists in canonical policy`, canonicalModes.has(mode));
}
const documentedModes = [...allSkillText.matchAll(/`(isolated_review|isolated_invocation|persistent_session_thread|persistent_project_thread|pinned_conversation)`/g)].map((m) => m[1]);
check("no undocumented conversation mode in skills", documentedModes.every((m) => canonicalModes.has(m)), [...new Set(documentedModes)].join(","));

// 4. Protocol IDs in skills match the canonical registry.
const registryProtocolIds = [...protocolSrc.matchAll(/"(kontrol\.[a-z-]+\.v\d)"/g)].map((m) => m[1]);
const documentedProtocols = [...allSkillText.matchAll(/`(kontrol\.[a-z-]+\.v\d)`/g)].map((m) => m[1]);
check("documented protocol IDs exist in canonical registry", documentedProtocols.every((p) => registryProtocolIds.includes(p)), `${new Set(documentedProtocols).size} unique`);
check("release contract protocol IDs exist in canonical registry", PLUGIN_CONTRACT.requiredProtocols.every((p) => registryProtocolIds.includes(p)), PLUGIN_CONTRACT.requiredProtocols.join(","));

// 5. Release contract sanity: independent versioning, discover-at-runtime policy.
check("capabilityPolicy is discover_at_runtime", PLUGIN_CONTRACT.capabilityPolicy === "discover_at_runtime");
check("release contract declares runtime range", /^>=\d/.test(PLUGIN_CONTRACT.supportedRuntime));
check("plugin version is independent semver", /^\d+\.\d+\.\d+$/.test(PLUGIN_CONTRACT.pluginVersion));

assert.ok(registeredToolNames.size > 40, "runtime tool-name corpus implausibly small — regex extraction broke");

process.exit(failures ? 1 : 0);
