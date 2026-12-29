/** Service-owned, single-host evidence authenticity envelope. */
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";

export const EVIDENCE_SCHEMA_VERSION = 1 as const;

export interface EvidenceEnvelope<T> {
  schemaVersion: typeof EVIDENCE_SCHEMA_VERSION;
  producer: string;
  candidateBuildId: string;
  contentSha256: string;
  executionId: string;
  observedAt: string;
  payload: T;
  signature: string;
}

export interface EvidenceInput<T> {
  producer: string;
  candidateBuildId: string;
  contentSha256: string;
  executionId: string;
  observedAt: string;
  payload: T;
}

function evidenceDir(stateDir: string): string {
  return join(stateDir, "qualification");
}

export function evidenceKeyPath(stateDir: string): string {
  return join(evidenceDir(stateDir), ".evidence-key");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
}

function signingMaterial<T>(input: EvidenceInput<T>): string {
  return canonicalJson({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    producer: input.producer,
    candidateBuildId: input.candidateBuildId,
    contentSha256: input.contentSha256,
    executionId: input.executionId,
    observedAt: input.observedAt,
    payload: input.payload,
  });
}

export function ensureEvidenceKey(stateDir: string): Buffer {
  mkdirSync(evidenceDir(stateDir), { recursive: true, mode: 0o700 });
  const path = evidenceKeyPath(stateDir);
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) throw new Error("Refusing unsafe evidence key permissions.");
    return readFileSync(path);
  }
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, randomBytes(32));
  } finally {
    closeSync(fd);
  }
  chmodSync(path, 0o600);
  return readFileSync(path);
}

export function loadEvidenceKey(stateDir: string): Buffer | undefined {
  const path = evidenceKeyPath(stateDir);
  if (!existsSync(path)) return undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0) || stat.size !== 32) return undefined;
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

export function signEvidence<T>(stateDir: string, input: EvidenceInput<T>): EvidenceEnvelope<T> {
  const key = ensureEvidenceKey(stateDir);
  const signature = createHmac("sha256", key).update(signingMaterial(input)).digest("hex");
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    producer: input.producer,
    candidateBuildId: input.candidateBuildId,
    contentSha256: input.contentSha256,
    executionId: input.executionId,
    observedAt: input.observedAt,
    payload: input.payload,
    signature,
  };
}

export function verifyEvidence<T>(stateDir: string, envelope: EvidenceEnvelope<T> | undefined): T | undefined {
  const key = loadEvidenceKey(stateDir);
  if (!key || !envelope || envelope.schemaVersion !== EVIDENCE_SCHEMA_VERSION
    || typeof envelope.producer !== "string"
    || typeof envelope.candidateBuildId !== "string"
    || typeof envelope.contentSha256 !== "string"
    || typeof envelope.executionId !== "string"
    || typeof envelope.observedAt !== "string"
    || !envelope.payload
    || typeof envelope.signature !== "string"
    || !/^[a-f0-9]{64}$/.test(envelope.signature)) {
    return undefined;
  }
  const expected = createHmac("sha256", key).update(signingMaterial(envelope)).digest();
  const actual = Buffer.from(envelope.signature, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
  return envelope.payload;
}

export function writeEvidenceAtomic(path: string, envelope: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${createHash("sha256").update(String(Date.now())).digest("hex").slice(0, 8)}.tmp`;
  writeFileSync(temp, JSON.stringify(envelope, null, 2), { mode: 0o600 });
  renameSync(temp, path);
  chmodSync(path, 0o600);
}

export function readEvidenceEnvelope<T>(path: string): EvidenceEnvelope<T> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) return undefined;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as EvidenceEnvelope<T>;
    return parsed?.schemaVersion === EVIDENCE_SCHEMA_VERSION ? parsed : undefined;
  } catch {
    return undefined;
  }
}
