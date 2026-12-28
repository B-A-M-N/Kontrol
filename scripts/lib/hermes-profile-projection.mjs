import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

/** The complete set of operator artifacts a Hermes work session may inherit.
 * `.env`, shell config, credential files and provider environment variables
 * are deliberately NOT in this set. This is a capability boundary, not a
 * convenience copy. */
export const HERMES_PROJECTED_PROFILE_FILES = Object.freeze(["config.yaml", "auth.json"]);

/**
 * Strip inline YAML comments outside quotes and unquote a scalar value.
 */
function parseYamlScalar(raw) {
  let text = raw.trim();
  if (!text) return undefined;
  const quote = text[0];
  if (quote === "\"" || quote === "'") {
    const end = text.indexOf(quote, 1);
    if (end === -1) return undefined;
    const inner = text.slice(1, end).trim();
    return inner.length > 0 ? inner : undefined;
  }
  const commentIdx = text.search(/\s+#/);
  if (commentIdx >= 0) text = text.slice(0, commentIdx).trim();
  if (text.startsWith("#")) return undefined;
  return text.length > 0 ? text : undefined;
}

/**
 * Parse `model.provider` and `model.default` from a Hermes `config.yaml`
 * without regex-guessing keys from unrelated YAML blocks.
 */
export function parseHermesModelConfig(yamlText) {
  if (typeof yamlText !== "string") return { provider: undefined, model: undefined };
  const lines = yamlText.replace(/\r\n/g, "\n").split("\n");
  let inModelBlock = false;
  let modelBlockIndent = -1;
  let provider;
  let model;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...") continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (inModelBlock) {
      if (indent <= modelBlockIndent) {
        inModelBlock = false;
      } else {
        // Only inspect direct children of `model:` (ignore deeper nested maps).
        const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
        if (match) {
          const [, key, rest] = match;
          if (key === "provider" && provider === undefined) {
            provider = parseYamlScalar(rest);
          } else if (key === "default" && model === undefined) {
            model = parseYamlScalar(rest);
          }
        }
        continue;
      }
    }

    if (indent === 0) {
      const topMatch = /^model\s*:\s*(.*)$/.exec(trimmed);
      if (topMatch) {
        const inlineRest = topMatch[1].trim();
        if (inlineRest.startsWith("{") && inlineRest.endsWith("}")) {
          // Handle inline flow mapping: model: { provider: nvidia, default: foo }
          const inner = inlineRest.slice(1, -1);
          for (const pair of inner.split(",")) {
            const pairMatch = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(pair);
            if (!pairMatch) continue;
            if (pairMatch[1] === "provider" && provider === undefined) provider = parseYamlScalar(pairMatch[2]);
            if (pairMatch[1] === "default" && model === undefined) model = parseYamlScalar(pairMatch[2]);
          }
        } else {
          inModelBlock = true;
          modelBlockIndent = indent;
        }
      }
    }
  }

  return { provider, model };
}

/**
 * Open a profile file with O_NOFOLLOW, verify fd metadata via fstatSync, and
 * read its exact bytes without a lstat→copyFileSync TOCTOU window.
 */
function readVerifiedProfileFile(sourcePath, name) {
  const hasNoFollow = typeof constants.O_NOFOLLOW === "number" && constants.O_NOFOLLOW !== 0;
  if (!hasNoFollow) {
    try {
      const linkInfo = lstatSync(sourcePath);
      if (linkInfo.isSymbolicLink()) {
        throw new Error(`Hermes provider profile entry is invalid: ${name}`);
      }
    } catch (error) {
      if (error && error.code === "ENOENT") return undefined;
      throw error;
    }
  }
  const flags = constants.O_RDONLY | (hasNoFollow ? constants.O_NOFOLLOW : 0);
  let fd;
  try {
    fd = openSync(sourcePath, flags);
  } catch (error) {
    if (error && (error.code === "ENOENT")) return undefined;
    if (error && (error.code === "ELOOP" || error.code === "EMLINK")) {
      throw new Error(`Hermes provider profile entry is invalid: ${name}`);
    }
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      throw new Error(`Hermes provider profile entry is invalid: ${name}`);
    }
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw new Error(`Hermes provider profile entry is owned by another user: ${name}`);
    }
    if (name === "auth.json" && process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new Error("Hermes provider profile auth.json must be mode 0600 or stricter.");
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Copy only allowed profile artifacts into a prepared private session home.
 * Each source file is opened with O_NOFOLLOW and verified via fstat before
 * reading bytes and atomically renaming into the private home.
 */
export function projectHermesProfile(sourceRoot, home) {
  const projected = [];
  for (const name of HERMES_PROJECTED_PROFILE_FILES) {
    const source = join(sourceRoot, name);
    const bytes = readVerifiedProfileFile(source, name);
    if (bytes === undefined) continue;
    const destination = join(home, name);
    const tmpPath = join(home, `.${name}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
    try {
      writeFileSync(tmpPath, bytes, { mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, destination);
    } catch (error) {
      rmSync(tmpPath, { force: true });
      throw error;
    }
    projected.push(name);
  }
  return projected;
}
