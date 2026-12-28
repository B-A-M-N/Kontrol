/**
 * Scoped, Owner-Authorized, Destination-Bound Transport Credential Store
 * (K-WAKE-R4-006).
 *
 * Replaces unrestricted `process.env[ref]` lookups in the reviewer invocation
 * dispatcher so a reviewer transport configuration can ONLY resolve a secret
 * explicitly provisioned for that exact owner, transportConfigId, provider
 * adapter, destination origin, and `reviewer_trigger` purpose.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export interface TransportCredentialReference {
  id: string;
  ownerPrincipalId: string;
  transportConfigId: string;
  providerAdapterId: string;
  permittedOrigin: string;
  permittedPurpose: "reviewer_trigger";
  generation: number;
  createdAt: string;
  updatedAt: string;
}

interface StoredTransportCredentialEntry extends TransportCredentialReference {
  secretValue: string;
}

export class TransportCredentialStoreError extends Error {
  readonly code: "insecure_permissions" | "corrupted_store";
  constructor(code: "insecure_permissions" | "corrupted_store", message: string) {
    super(message);
    this.name = "TransportCredentialStoreError";
    this.code = code;
  }
}

export class ScopedTransportCredentialStore {
  private readonly filePath: string;

  constructor(stateDir: string) {
    this.filePath = join(stateDir, "reviewer-transport-credentials.json");
  }

  private assertSafeStoreFile(): void {
    const dir = dirname(this.filePath);
    if (existsSync(dir)) {
      const dirSt = lstatSync(dir);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
        throw new TransportCredentialStoreError(
          "insecure_permissions",
          `Transport credential store directory ${dir} is a symlink or not a directory.`,
        );
      }
    }
    if (!existsSync(this.filePath)) return;
    const st = lstatSync(this.filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new TransportCredentialStoreError(
        "insecure_permissions",
        `Transport credential store ${this.filePath} must be a regular file (symlinks rejected).`,
      );
    }
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new TransportCredentialStoreError(
        "insecure_permissions",
        `Transport credential store ${this.filePath} is owned by uid ${st.uid}, expected ${process.getuid()}.`,
      );
    }
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw new TransportCredentialStoreError(
        "insecure_permissions",
        `Transport credential store ${this.filePath} has insecure permissions (${(st.mode & 0o777).toString(8)}); expected 0600.`,
      );
    }
  }

  private readAll(): Record<string, StoredTransportCredentialEntry> {
    this.assertSafeStoreFile();
    if (!existsSync(this.filePath)) return {};
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("root is not an object");
      }
      const validated: Record<string, StoredTransportCredentialEntry> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) {
          throw new Error(`entry "${k}" is not an object`);
        }
        const e = v as Record<string, unknown>;
        if (
          typeof e.id !== "string"
          || typeof e.ownerPrincipalId !== "string"
          || typeof e.transportConfigId !== "string"
          || typeof e.providerAdapterId !== "string"
          || typeof e.permittedOrigin !== "string"
          || e.permittedPurpose !== "reviewer_trigger"
          || typeof e.generation !== "number"
          || typeof e.secretValue !== "string"
        ) {
          throw new Error(`entry "${k}" failed runtime schema validation`);
        }
        validated[k] = e as unknown as StoredTransportCredentialEntry;
      }
      return validated;
    } catch (error) {
      throw new TransportCredentialStoreError(
        "corrupted_store",
        `Transport credential store ${this.filePath} is corrupted: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Single-process durable atomic replacement (K-WAKE-R7-014):
   * - Enforces single-process ownership under Kontrol's `runtime.lock`.
   * - Writes to a 0600 temp file with `fsync`, atomically renames, fsyncs parent
   *   directory, and cleans abandoned `.tmp-*` files safely.
   */
  private writeAll(entries: Record<string, StoredTransportCredentialEntry>): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.assertSafeStoreFile();
    const tmpPath = `${this.filePath}.tmp-${randomBytes(8).toString("hex")}`;
    const payload = Buffer.from(JSON.stringify(entries, null, 2), "utf8");
    let fd: number | undefined;
    try {
      fd = openSync(tmpPath, "wx", 0o600);
      writeSync(fd, payload, 0, payload.length, 0);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, this.filePath);
      chmodSync(this.filePath, 0o600);
      try {
        const dirFd = openSync(dir, "r");
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      } catch {
        // fsync on directory unsupported on some virtual filesystems
      }
      // Clean abandoned temporary files from prior crashed writes.
      const prefix = `${basename(this.filePath)}.tmp-`;
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(prefix)) continue;
        try { unlinkSync(join(dir, name)); } catch { /* ignore */ }
      }
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      throw error;
    }
  }

  /**
   * Provision or rotate a destination-bound transport credential secret.
   * Returns only the redacted metadata reference (never the secret value).
   * K-WAKE-R5-012: Prevents silent rebinding of an existing credential ID to a
   * different transportConfigId, providerAdapterId, or permittedOrigin.
   */
  put(input: {
    id?: string;
    ownerPrincipalId: string;
    transportConfigId: string;
    providerAdapterId: string;
    permittedOrigin: string;
    secretValue: string;
    now?: Date;
  }): TransportCredentialReference {
    const parsedOrigin = new URL(input.permittedOrigin).origin;
    const nowIso = (input.now ?? new Date()).toISOString();
    const all = this.readAll();
    const id = input.id?.trim() || `tcred_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const existing = all[id];
    if (existing) {
      if (existing.ownerPrincipalId !== input.ownerPrincipalId) {
        throw new Error(`transport_credential_owner_mismatch: Credential "${id}" belongs to another principal.`);
      }
      if (
        existing.transportConfigId !== input.transportConfigId
        || existing.providerAdapterId !== input.providerAdapterId
        || existing.permittedOrigin !== parsedOrigin
      ) {
        throw new Error(
          `transport_credential_rebind_forbidden: Credential "${id}" is already bound to (${existing.transportConfigId}, ${existing.providerAdapterId}, ${existing.permittedOrigin}) and cannot be silently rebound.`,
        );
      }
    }
    const entry: StoredTransportCredentialEntry = {
      id,
      ownerPrincipalId: input.ownerPrincipalId,
      transportConfigId: input.transportConfigId,
      providerAdapterId: input.providerAdapterId,
      permittedOrigin: parsedOrigin,
      permittedPurpose: "reviewer_trigger",
      generation: (existing?.generation ?? 0) + 1,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      secretValue: input.secretValue,
    };
    all[id] = entry;
    this.writeAll(all);
    const { secretValue: _secret, ...ref } = entry;
    return ref;
  }

  getReference(id: string): TransportCredentialReference | undefined {
    const entry = this.readAll()[id];
    if (!entry) return undefined;
    const { secretValue: _secret, ...ref } = entry;
    return ref;
  }

  /**
   * Fail-closed destination-bound secret resolution for outbound reviewer triggers.
   * Verifies owner, transportConfigId, providerAdapterId, exact destination origin,
   * and `reviewer_trigger` purpose. Never falls back to `process.env`.
   */
  resolveForDispatch(input: {
    credentialRef: string;
    ownerPrincipalId: string;
    transportConfigId: string;
    providerAdapterId: string;
    targetUrl: string;
  }):
    | { ok: true; secretValue: string; reference: TransportCredentialReference }
    | { ok: false; code: string; message: string } {
    const entry = this.readAll()[input.credentialRef];
    if (!entry) {
      return {
        ok: false,
        code: "transport_credential_not_found",
        message: `Scoped transport credential "${input.credentialRef}" is not registered.`,
      };
    }
    if (entry.ownerPrincipalId !== input.ownerPrincipalId) {
      return {
        ok: false,
        code: "transport_credential_owner_mismatch",
        message: `Transport credential "${input.credentialRef}" is not owned by "${input.ownerPrincipalId}".`,
      };
    }
    if (entry.transportConfigId !== input.transportConfigId) {
      return {
        ok: false,
        code: "transport_credential_config_mismatch",
        message: `Transport credential "${input.credentialRef}" is not bound to transport config "${input.transportConfigId}".`,
      };
    }
    if (entry.providerAdapterId !== input.providerAdapterId) {
      return {
        ok: false,
        code: "transport_credential_provider_mismatch",
        message: `Transport credential "${input.credentialRef}" is not bound to provider "${input.providerAdapterId}".`,
      };
    }
    if (entry.permittedPurpose !== "reviewer_trigger") {
      return {
        ok: false,
        code: "transport_credential_purpose_forbidden",
        message: `Transport credential "${input.credentialRef}" is not authorized for reviewer_trigger.`,
      };
    }
    let targetOrigin: string;
    try {
      targetOrigin = new URL(input.targetUrl).origin;
    } catch {
      return { ok: false, code: "invalid_target_url", message: "Invalid target URL for transport credential binding." };
    }
    if (entry.permittedOrigin !== targetOrigin) {
      return {
        ok: false,
        code: "transport_credential_origin_mismatch",
        message: `Transport credential "${input.credentialRef}" is bound to origin "${entry.permittedOrigin}", not "${targetOrigin}".`,
      };
    }
    const { secretValue, ...reference } = entry;
    return { ok: true, secretValue, reference };
  }

  delete(id: string, ownerPrincipalId: string): boolean {
    const all = this.readAll();
    const existing = all[id];
    if (!existing) return false;
    if (existing.ownerPrincipalId !== ownerPrincipalId) {
      throw new Error(`transport_credential_owner_mismatch: Credential "${id}" belongs to another principal.`);
    }
    delete all[id];
    this.writeAll(all);
    return true;
  }
}
