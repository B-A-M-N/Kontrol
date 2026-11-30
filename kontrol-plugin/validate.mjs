// Validator for the Kontrol plugin package. Read-only; exits non-zero on any
// failure. Validated against release-contract.json instead of hardcoded
// version / fixed skill inventory / archive filename patterns.
//
// Modes:
//   node validate.mjs                          validate the staging layout
//   node validate.mjs --archive <path.zip>     additionally validate the generated ZIP
import { readFileSync, existsSync, readdirSync, lstatSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const ROOT = dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// --- Release contract (single source of expectations) ---
let contract;
try {
  contract = JSON.parse(readFileSync(join(ROOT, "release-contract.json"), "utf8"));
  check("release-contract.json parses", true);
} catch (e) {
  check("release-contract.json parses", false, String(e));
  process.exit(1);
}
const EXPECTED_NAME = contract.packageIdentity.manifestName;
const EXPECTED_APP_ID = contract.packageIdentity.appId;
const CONTRACT_VERSION = contract.pluginVersion;
const skillSourceDir = resolve(ROOT, contract.skillSource);
check("contract identity present", Boolean(EXPECTED_NAME && EXPECTED_APP_ID), `${EXPECTED_NAME} / ${EXPECTED_APP_ID}`);
check("contract version is semver", /^\d+\.\d+\.\d+$/.test(CONTRACT_VERSION), CONTRACT_VERSION);
check("contract runtime range present", /^>=/.test(contract.supportedRuntime ?? ""), contract.supportedRuntime ?? "(missing)");
check("contract protocol list non-empty", Array.isArray(contract.requiredProtocols) && contract.requiredProtocols.length > 0, (contract.requiredProtocols ?? []).join(","));

// --- Canonical skill inventory derived from skillSource, not hardcoded ---
let canonicalSkillNames = [];
try {
  canonicalSkillNames = readdirSync(skillSourceDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(skillSourceDir, e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort();
  check("canonical skill inventory discovered", canonicalSkillNames.length > 0, canonicalSkillNames.join(","));
} catch (e) {
  check("canonical skill inventory discovered", false, String(e));
}

// --- 1. Both manifests parse ---
let portable, legacy;
try { portable = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8")); check("portable plugin.json parses", true); }
catch (e) { check("portable plugin.json parses", false, String(e)); }
try { legacy = JSON.parse(readFileSync(join(ROOT, ".codex-plugin/plugin.json"), "utf8")); check("legacy .codex-plugin/plugin.json parses", true); }
catch (e) { check("legacy .codex-plugin/plugin.json parses", false, String(e)); }

// --- 2. Name/version agreement against the contract ---
if (portable && legacy) {
  check("manifest names match contract (no rename)", portable.name === EXPECTED_NAME && legacy.name === EXPECTED_NAME, `portable=${portable.name} legacy=${legacy.name}`);
  check("manifest versions agree", portable.version === legacy.version, `${portable.version} vs ${legacy.version}`);
  check("manifest versions match release contract", portable.version === CONTRACT_VERSION, `contract=${CONTRACT_VERSION}`);
  check("portable keeps app declaration", portable?.extensions?.["com.openai"]?.apps === "./.app.json", JSON.stringify(portable?.extensions));
  check("legacy keeps skills+apps pointers", legacy.skills === "./skills/" && legacy.apps === "./.app.json", `skills=${legacy.skills} apps=${legacy.apps}`);
  check("no second MCP server config", !portable.mcpServers && !portable.mcp && !legacy.mcpServers && !legacy.mcp, "none declared");
  check("descriptions within limit", (portable.description?.length ?? 9999) <= 4000 && portable.description === legacy.description, `${portable.description?.length}`);
}

// --- 3. Skills: discovery, uniqueness, frontmatter, no symlinks ---
const skillDirs = existsSync(join(ROOT, "skills")) ? readdirSync(join(ROOT, "skills")) : [];
const extraSkillDirs = skillDirs.filter((s) => !canonicalSkillNames.includes(s));
const missingSkillDirs = canonicalSkillNames.filter((s) => !skillDirs.includes(s));
check("skill inventory matches canonical source exactly", missingSkillDirs.length === 0 && extraSkillDirs.length === 0, `missing=[${missingSkillDirs}] extra=[${extraSkillDirs}]`);
const seenNames = new Set();
for (const s of canonicalSkillNames.filter((s) => skillDirs.includes(s))) {
  const dir = join(ROOT, "skills", s);
  const fp = join(dir, "SKILL.md");
  check(`skill dir ${s} is real dir, not symlink`, existsSync(dir) && !lstatSync(dir).isSymbolicLink());
  let body = "";
  try { body = readFileSync(fp, "utf8"); check(`skill file ${s}/SKILL.md readable`, true); }
  catch (e) { check(`skill file ${s}/SKILL.md readable`, false, String(e)); continue; }
  const m = body.match(/^---\n([\s\S]*?)\n---\n/);
  check(`skill ${s} has YAML frontmatter`, !!m);
  if (m) {
    const fm = m[1];
    const name = (fm.match(/^name:\s*(.+)$/m) || [])[1]?.trim();
    const desc = (fm.match(/^description:\s*(.+)$/m) || [])[1]?.trim();
    check(`skill ${s} frontmatter name matches dir`, name === s, `name=${name}`);
    check(`skill ${s} frontmatter description non-empty`, !!desc && desc.length > 10, `${desc?.length} chars`);
    if (name) { check(`skill name ${name} unique`, !seenNames.has(name)); seenNames.add(name); }
  }
}

// --- 3b. Staged skill copies match canonical sources byte-for-byte ---
for (const s of canonicalSkillNames.filter((s) => skillDirs.includes(s))) {
  const staged = sha256File(join(ROOT, "skills", s, "SKILL.md"));
  const canonical = sha256File(join(skillSourceDir, s, "SKILL.md"));
  check(`skill ${s} staging matches canonical source`, staged === canonical);
}

function sha256File(p) {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

// --- 4. Content negatives: stale tool refs, invented capabilities, secrets, weakened authority ---
const allBodies = canonicalSkillNames
  .map((s) => { try { return readFileSync(join(ROOT, "skills", s, "SKILL.md"), "utf8"); } catch { return ""; } })
  .join("\n");
const STALE = ["MUSE_EXPERIMENTAL_SDK_ENABLED", "password", "api_key", "apiKey", "client_secret", "BEGIN PRIVATE KEY"];
for (const pat of STALE) check(`negative: no ${JSON.stringify(pat)} in skills`, !allBodies.includes(pat));
check("negative: no tool auto-creation promise", !/auto-?creat\w*\s+(a\s+)?(new\s+)?(ChatGPT\s+)?conversation/i.test(allBodies.replace(/cannot.*create|never.*create|no tool auto-creates/gi, "")));
check("negative: skills do not weaken PTY scope", !/post_agent_message.*PTY review credential|over.*PTY.*credential.*post/i.test(allBodies));
check("negative: no polling instruction", !/every N seconds|poll .* every \d/i.test(allBodies.replace(/never an N-second polling loop|when someone suggests polling[^.\n]*\(don't\)|\(don't\)/gi, "")));
check("negative: no mission schema `verification` shorthand", !/"verification"\s*:/i.test(allBodies), "criterion examples must use verificationType/verificationCommand");

// --- 5. Layout: no unrelated files, no nested plugin, App binding intact ---
const topLevel = readdirSync(ROOT);
const allowed = new Set(["plugin.json", ".codex-plugin", "skills", "validate.mjs", ".app.json", "release-contract.json", "README.md", "REPORT.md", "artifacts", "build-plugin-package.mjs"]);
const allowedVersioned = /^kontrol-plugin-update-\d+\.\d+\.\d+\.zip$/;
check("top level is plugin layout + declared tooling only", topLevel.every((e) => allowed.has(e) || allowedVersioned.test(e)), topLevel.join(","));
check("no legacy archive in package source", !topLevel.some((e) => /^devdesktop-plugin-update-/.test(e)), "legacy ZIPs belong in artifacts/ or release storage");
check("no nested plugin.json under skills", !canonicalSkillNames.some((s) => existsSync(join(ROOT, "skills", s, "plugin.json"))));
let appJson = null;
try { appJson = JSON.parse(readFileSync(join(ROOT, ".app.json"), "utf-8")); check(".app.json parses as UTF-8 JSON", true); } catch (e) { check(".app.json parses as UTF-8 JSON", false, String(e)); }
check(".app.json binds plugin name to App ID", appJson?.apps?.[EXPECTED_NAME]?.id === EXPECTED_APP_ID, JSON.stringify(appJson));

// --- 6. Archive mode: validate the generated ZIP, not merely staging ---
const archiveArgIdx = process.argv.indexOf("--archive");
if (archiveArgIdx > 0) {
  const archivePath = resolve(process.cwd(), process.argv[archiveArgIdx + 1] ?? "");
  let zipMembers = null;
  try {
    const out = execFileSync("unzip", ["-Z1", archivePath], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    zipMembers = out.split("\n").filter(Boolean);
    check("archive readable via unzip -Z1", true, `${zipMembers.length} entries`);
  } catch (e) {
    check("archive readable via unzip -Z1", false, String(e.message ?? e));
  }
  if (zipMembers) {
    const expectedMembers = [...contract.manifestFiles, ...canonicalSkillNames.map((s) => `skills/${s}/SKILL.md`)].sort();
    check("archive inventory matches contract manifest files + canonical skills", JSON.stringify([...zipMembers].sort()) === JSON.stringify(expectedMembers), zipMembers.join(","));
    check("archive excludes tooling and docs", !zipMembers.some((m) => ["REPORT.md", "README.md", "release-contract.json", "validate.mjs"].some((x) => m === x || m.endsWith(`/${x}`))), "excluded per contract");
    check("archive contains no legacy-named files", !zipMembers.some((m) => /devdesktop-plugin-update/.test(m)));
    // Member bytes vs canonical sources.
    for (const m of zipMembers) {
      let expectedHash = null;
      if (contract.manifestFiles.includes(m)) expectedHash = sha256File(join(ROOT, m));
      else {
        const sm = m.match(/^skills\/([^/]+)\/SKILL\.md$/);
        if (sm) expectedHash = sha256File(join(skillSourceDir, sm[1], "SKILL.md"));
      }
      if (!expectedHash) { check(`archive member ${m} has a known source`, false); continue; }
      let actualHash = null;
      try {
        actualHash = createHash("sha256").update(execFileSync("unzip", ["-p", archivePath, m], { maxBuffer: 8 * 1024 * 1024 })).digest("hex");
      } catch (e) { /* recorded below */ }
      check(`archive member ${m} matches canonical source bytes`, actualHash === expectedHash);
    }
    // Release metadata agreement when present.
    const metaName = join(dirname(archivePath), `release-metadata-${CONTRACT_VERSION}.json`);
    if (existsSync(metaName)) {
      try {
        const meta = JSON.parse(readFileSync(metaName, "utf8"));
        check("release metadata version matches contract", meta.pluginVersion === CONTRACT_VERSION, meta.pluginVersion);
        check("release metadata archive hash matches actual", meta.archive?.sha256 === sha256File(archivePath), meta.archive?.sha256?.slice(0, 12));
        check("release metadata does not claim installed", meta.publication?.status === "candidate_not_installed", meta.publication?.status);
        check("release metadata skill hashes match canonical", (meta.skills ?? []).every((sk) => {
          const canonical = canonicalSkillNames.includes(sk.name);
          return canonical && sk.contentSha256 === sha256File(join(skillSourceDir, sk.name, "SKILL.md"));
        }));
      } catch (e) {
        check("release metadata parses", false, String(e));
      }
    } else {
      check("release metadata present next to archive", false, `expected ${metaName}`);
    }
  }
}

process.exit(failures ? 1 : 0);
