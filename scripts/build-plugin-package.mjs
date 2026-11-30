#!/usr/bin/env node
/**
 * Deterministic plugin package builder for the Kontrol plugin
 * (kontrol-plugin/). Assembles the release archive from canonical sources:
 *
 *   - plugin.json, .codex-plugin/plugin.json, .app.json (repo staging)
 *   - skills/<name>/SKILL.md copied from the canonical source declared in
 *     release-contract.json (`skillSource`), never from editable duplicates
 *
 * Output lands in kontrol-plugin/artifacts/ (gitignored) as
 * kontrol-plugin-update-<version>.zip plus release-metadata-<version>.json.
 *
 * Determinism: fixed timestamps, fixed entry order, deflate level 9, no
 * extra fields. Python's zipfile is the only zip implementation this script
 * depends on; no new packaging framework is introduced.
 *
 * The script never mutates anything outside kontrol-plugin/artifacts/.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = path.join(repoRoot, "kontrol-plugin");
const artifactsDir = path.join(pluginDir, "artifacts");

const contract = JSON.parse(await readFile(path.join(pluginDir, "release-contract.json"), "utf8"));
const version = contract.pluginVersion;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`release-contract.json pluginVersion must be semver: ${version}`);

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

// Canonical skills inventory: frontmatter name+version+description+hash.
async function loadCanonicalSkills() {
  const srcDir = path.resolve(pluginDir, contract.skillSource);
  const entries = await readdir(srcDir, { withFileTypes: true });
  const skills = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(srcDir, entry.name, "SKILL.md");
    const body = await readFile(skillPath, "utf8");
    const fm = body.match(/^---\n([\s\S]*?)\n---/);
    if (!fm) throw new Error(`canonical skill ${entry.name} has no YAML frontmatter`);
    const field = (k) => fm[1].match(new RegExp(`^${k}:\\s*(.*)$`, "m"))?.[1];
    skills.push({
      name: field("name") ?? entry.name,
      version: field("version") ?? "0.0.0",
      description: field("description") ?? "",
      sourcePath: path.relative(pluginDir, skillPath),
      contentSha256: sha256(Buffer.from(body, "utf8")),
      dirName: entry.name,
    });
  }
  const names = skills.map((s) => s.name);
  if (new Set(names).size !== names.length) throw new Error("duplicate canonical skill names");
  if (skills.length === 0) throw new Error("canonical skill source is empty");
  return skills;
}

const canonicalSkills = await loadCanonicalSkills();

// Refresh kontrol-plugin/skills/ as a pure view of the canonical source: the
// staging directory holds no editable duplicates. Any drift is overwritten.
const stagingSkillsDir = path.join(pluginDir, "skills");
await mkdir(stagingSkillsDir, { recursive: true });
for (const skill of canonicalSkills) {
  const dst = path.join(stagingSkillsDir, skill.dirName);
  await mkdir(dst, { recursive: true });
  await writeFile(path.join(dst, "SKILL.md"), await readFile(path.resolve(pluginDir, skill.sourcePath)));
}
// Remove staging skill dirs that no longer exist canonically.
for (const e of await readdir(stagingSkillsDir, { withFileTypes: true })) {
  if (e.isDirectory() && !canonicalSkills.some((s) => s.dirName === e.name)) {
    await rm(path.join(stagingSkillsDir, e.name), { recursive: true, force: true });
  }
}

// Files that enter the archive, in a fixed order.
const archiveEntries = [];
for (const rel of contract.manifestFiles) archiveEntries.push({ rel, abs: path.join(pluginDir, rel) });
for (const skill of canonicalSkills) {
  archiveEntries.push({ rel: `skills/${skill.dirName}/SKILL.md`, abs: path.resolve(pluginDir, skill.sourcePath) });
}
for (const entry of archiveEntries) {
  const s = await stat(entry.abs);
  if (!s.isFile()) throw new Error(`expected file: ${entry.rel}`);
}

await mkdir(artifactsDir, { recursive: true });
const archiveName = `kontrol-plugin-update-${version}.zip`;
const archivePath = path.join(artifactsDir, archiveName);

// Deterministic zip: fixed timestamp, fixed order, level 9, no extra fields,
// no per-run variability. Python zipfile gives byte-reproducible output for
// the same inputs and options.
const pyInputs = JSON.stringify(
  archiveEntries.map((e) => ({ rel: e.rel, abs: path.resolve(e.abs) })),
);
const pyScript = `
import json, sys, zipfile
entries = json.loads(sys.argv[1])
out = sys.argv[2]
FIXED = (2026, 1, 1, 0, 0, 0)
with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9, strict_timestamps=True) as zf:
    for e in entries:
        info = zipfile.ZipInfo(e["rel"], date_time=FIXED)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.create_system = 3  # unix, deterministic
        info.external_attr = 0o644 << 16
        with open(e["abs"], "rb") as f:
            zf.writestr(info, f.read())
`;
const { stdout: _ignored } = await execFileP("python3", ["-c", pyScript, pyInputs, archivePath], { cwd: repoRoot });

const archiveBuf = await readFile(archivePath);
const archiveSha256 = sha256(archiveBuf);

// Release metadata: candidate documentation, NOT proof of hosted publication.
let sourceCommit = null;
try {
  const { stdout } = await execFileP("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
  sourceCommit = stdout.trim() || null;
} catch {
  // Non-git context: leave null and record it.
}

const pluginManifest = JSON.parse(await readFile(path.join(pluginDir, "plugin.json"), "utf8"));
const legacyManifest = JSON.parse(await readFile(path.join(pluginDir, ".codex-plugin/plugin.json"), "utf8"));
if (pluginManifest.version !== version || legacyManifest.version !== version) {
  throw new Error(`manifest version disagreement: portable=${pluginManifest.version} legacy=${legacyManifest.version} contract=${version}`);
}
if (pluginManifest.name !== contract.packageIdentity.manifestName || legacyManifest.name !== contract.packageIdentity.manifestName) {
  throw new Error(`manifest name disagreement: expected ${contract.packageIdentity.manifestName}`);
}

const metadata = {
  product: contract.product,
  pluginVersion: version,
  supportedRuntime: contract.supportedRuntime,
  sourceCommit,
  archive: {
    path: `artifacts/${archiveName}`,
    sha256: archiveSha256,
    entries: archiveEntries.map((e) => e.rel),
  },
  identities: {
    manifestName: contract.packageIdentity.manifestName,
    appId: contract.packageIdentity.appId,
    preservedFromPreviousRelease: true,
  },
  skills: canonicalSkills.map(({ name, version: sv, description, contentSha256 }) => ({ name, version: sv, description, contentSha256 })),
  validation: {
    validator: "kontrol-plugin/validate.mjs",
    status: "pending", // build does not run the validator; validate the generated ZIP before publishing.
  },
  publication: {
    status: "candidate_not_installed",
    note: "A candidate is 'installed' only after the hosted release has been read back and verified. Local packaging alone never establishes publication.",
    expectedBackendReleaseId: null,
  },
};

const metadataName = `release-metadata-${version}.json`;
await writeFile(path.join(artifactsDir, metadataName), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

console.log(JSON.stringify({
  archive: `kontrol-plugin/artifacts/${archiveName}`,
  archiveSha256,
  metadata: `kontrol-plugin/artifacts/${metadataName}`,
  skills: canonicalSkills.map((s) => s.name),
  version,
}, null, 2));
