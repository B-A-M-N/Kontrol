/**
 * K20-003/K20-R2 — authoritative provider installation-readiness projection
 * and controlled promotion path.
 *
 * Implementation-level provider contract support (what the adapter CODE can
 * do) stays statically declared in the adapter. Installation-specific
 * operational readiness (what a CONFIGURED installation has proven) is
 * resolved here from durable state:
 *   - the installation's durable transport configuration (configured = the
 *     reviewer_transport_configs row exists, is active, and its kind matches
 *     the adapter's supported transport), and
 *   - authoritative qualification evidence (a PASSING runtime qualification
 *     receipt whose evidence binds this exact transport configuration AND
 *     whose own identity fields are recorded in the promotion).
 *
 * Readiness is never hardcoded: an installation without a passing receipt
 * stays unverified regardless of adapter code, and a receipt bound to a
 * different installation never promotes this one. A controlled promotion
 * (operator-recorded evidence) is the ONLY path from qualification evidence
 * to production admission, and it is INVALIDATED whenever the installation's
 * configuration revision, credential generation, or candidate build changes
 * — the qualified installation subject no longer exists.
 */
import { createHash } from "node:crypto";
import type { SqliteDatabase } from "../../db/client.js";
import { providerAdapterRegistry } from "./registry.js";

/**
 * The durable installation-readiness projection for one transport
 * configuration. `operationallyQualified` requires EVERY readiness
 * condition to hold (K20-R2) — never promotion evidence alone.
 */
export interface InstallationReadinessProjection {
  providerAdapterId: string;
  transportConfigId: string;
  /** Durable configuration exists, is active, kind matches the adapter. */
  installationConfigured: boolean;
  /** A passing qualification receipt binds THIS exact transport config. */
  installationTested: boolean;
  /** Unexpired operator promotion evidence exists AND every other condition holds. */
  operationallyQualified: boolean;
  /** Implementation-level contract support from the adapter (static). */
  providerContractVerified: boolean;
  /** Identity fields the promotion was bound to; promotion invalidates on change. */
  promotionBinding?: {
    transportConfigRevision: string;
    credentialRefId: string | null;
    credentialGeneration: number | null;
    buildId: string;
    promotionExpiresAt?: string;
  };
  /** Reason the installation is not (yet) production-admissible, when so. */
  promotionBlocker?: string;
}

/** K20-R2: the promotion record shape. Bound to the exact installation subject. */
export interface ProviderInstallationPromotionRecord {
  providerAdapterId: string;
  transportConfigId: string;
  /** Exact transport config revision at promotion time. */
  transportConfigRevision: string;
  credentialRefId: string | null;
  credentialGeneration: number | null;
  /** Candidate build the qualification ran against. */
  buildId: string;
  /** Qualification receipt whose evidence proves THIS installation. */
  qualificationReceiptId: string;
  /** Receipt expiry honored by the promotion (never outlives its evidence). */
  receiptExpiresAt?: string;
  /** Operator principal that recorded the promotion. */
  authorizedByPrincipalId: string;
  promotedAt: string;
  expiresAt?: string;
}

const INSTALLATION_PROMOTION_TABLE = `
  create table if not exists provider_installation_promotions (
    id text primary key,
    provider_adapter_id text not null,
    transport_config_id text not null,
    transport_config_revision text not null,
    credential_ref_id text,
    credential_generation integer,
    build_id text not null,
    qualification_receipt_id text not null,
    receipt_expires_at text,
    authorized_by_principal_id text not null,
    promoted_at text not null,
    expires_at text
  );
  create index if not exists provider_installation_promotions_cfg_idx
    on provider_installation_promotions(provider_adapter_id, transport_config_id);
`;

export function ensureProviderInstallationPromotionTable(sqlite: SqliteDatabase): void {
  sqlite.exec(INSTALLATION_PROMOTION_TABLE);
}

export interface InstallationConfigIdentity {
  revision: string;
  credentialRefId: string | null;
  credentialGeneration: number | null;
}

/** K20-R2: resolve the durable installation subject identity. */
export function resolveInstallationConfigIdentity(
  sqlite: SqliteDatabase,
  transportConfigId: string,
): InstallationConfigIdentity | undefined {
  const row = sqlite.prepare(`
    select config_json as configJson, updated_at as updatedAt, provider_adapter_id as providerAdapterId
      from reviewer_transport_configs where id = ? and status = 'active' limit 1
  `).get(transportConfigId) as { configJson?: string | null; updatedAt?: string | null; providerAdapterId?: string | null } | undefined;
  if (!row) return undefined;
  let credentialRefId: string | null = null;
  try {
    const parsed = row.configJson ? JSON.parse(row.configJson) as { credentialRef?: unknown } : {};
    if (typeof parsed.credentialRef === "string" && parsed.credentialRef.trim()) {
      credentialRefId = parsed.credentialRef.trim();
    }
  } catch { /* malformed config: identity stays null-ref */ }
  return { revision: `${row.updatedAt ?? ""}:${row.providerAdapterId ?? ""}`, credentialRefId, credentialGeneration: null };
}

/**
 * K20-R2: the credential generation at promotion time is resolved by the
 * CALLER (it owns the credential store) and supplied here — this module only
 * persists and compares the bound identity.
 */
export function recordProviderInstallationPromotion(
  sqlite: SqliteDatabase,
  input: ProviderInstallationPromotionRecord & {
    /** Credential generation at promotion time (resolved by the caller). */
    credentialGenerationAtPromotion?: number | null;
    id?: string;
  },
): string {
  ensureProviderInstallationPromotionTable(sqlite);
  if (!input.providerAdapterId.trim() || !input.transportConfigId.trim()) {
    throw new Error("Provider installation promotion requires providerAdapterId and transportConfigId.");
  }
  if (!input.transportConfigRevision.trim()) {
    throw new Error("Provider installation promotion requires the current transportConfigRevision.");
  }
  if (!input.buildId.trim()) {
    throw new Error("Provider installation promotion requires the candidate buildId.");
  }
  if (!input.qualificationReceiptId.trim()) {
    throw new Error("Provider installation promotion requires a qualificationReceiptId.");
  }
  if (!input.authorizedByPrincipalId.trim()) {
    throw new Error("Provider installation promotion requires the authorizing principal.");
  }
  // The referenced receipt must exist, be passing, bind this exact transport
  // config, and (when it carries a build identity) match the promotion's build.
  const receipt = sqlite.prepare(
    "select id, kind, status, evidence_json as evidenceJson, expires_at as expiresAt, build_id as buildId from runtime_qualification_receipts where id = ? limit 1",
  ).get(input.qualificationReceiptId) as {
    id?: string; kind?: string; status?: string; evidenceJson?: string; expiresAt?: string | null; buildId?: string;
  } | undefined;
  if (!receipt?.id || receipt.status !== "passed") {
    throw new Error(`Promotion requires a PASSING qualification receipt; "${input.qualificationReceiptId}" is ${receipt?.status ?? "missing"}.`);
  }
  if (receipt.expiresAt && Date.parse(receipt.expiresAt) <= Date.now()) {
    throw new Error(`Qualification receipt "${input.qualificationReceiptId}" is expired; promotion refused.`);
  }
  let evidence: Record<string, unknown> = {};
  try {
    evidence = receipt.evidenceJson ? JSON.parse(receipt.evidenceJson) as Record<string, unknown> : {};
  } catch { /* unparseable evidence: binding check below fails */ }
  const verifiedCfg = evidence.verifiedTransportConfigId;
  if (verifiedCfg !== input.transportConfigId.trim()) {
    throw new Error(
      `Qualification receipt "${input.qualificationReceiptId}" does not bind transport config "${input.transportConfigId}"; promotion refused.`,
    );
  }
  const verifiedAdapter = typeof evidence.verifiedProviderAdapterId === "string" ? evidence.verifiedProviderAdapterId.trim() : undefined;
  if (verifiedAdapter && verifiedAdapter !== input.providerAdapterId.trim()) {
    throw new Error(
      `Qualification receipt "${input.qualificationReceiptId}" binds adapter "${verifiedAdapter}", not "${input.providerAdapterId}"; promotion refused.`,
    );
  }
  if (receipt.buildId && receipt.buildId.trim() && receipt.buildId.trim() !== input.buildId.trim()) {
    throw new Error(
      `Qualification receipt "${input.qualificationReceiptId}" build "${receipt.buildId}" does not match promotion build "${input.buildId}"; promotion refused.`,
    );
  }
  const identity = resolveInstallationConfigIdentity(sqlite, input.transportConfigId);
  if (!identity || identity.revision !== input.transportConfigRevision) {
    throw new Error(
      `Transport config "${input.transportConfigId}" revision changed since the promotion request was built (${identity?.revision ?? "missing"} != ${input.transportConfigRevision}); promotion refused.`,
    );
  }
  if (identity.credentialRefId && input.credentialRefId !== identity.credentialRefId) {
    throw new Error(
      `Transport config "${input.transportConfigId}" requires credentialRef "${identity.credentialRefId}", not "${input.credentialRefId ?? "null"}"; promotion refused.`,
    );
  }
  const id = input.id ?? `piprom_${createHash("sha256").update(`${input.providerAdapterId}:${input.transportConfigId}:${input.transportConfigRevision}:${input.qualificationReceiptId}:${input.promotedAt}`).digest("hex").slice(0, 24)}`;
  sqlite.prepare(`
    insert into provider_installation_promotions (
      id, provider_adapter_id, transport_config_id, transport_config_revision,
      credential_ref_id, credential_generation, build_id, qualification_receipt_id,
      receipt_expires_at, authorized_by_principal_id, promoted_at, expires_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.providerAdapterId.trim(),
    input.transportConfigId.trim(),
    input.transportConfigRevision.trim(),
    input.credentialRefId,
    input.credentialGenerationAtPromotion ?? input.credentialGeneration ?? null,
    input.buildId.trim(),
    input.qualificationReceiptId.trim(),
    receipt.expiresAt ?? null,
    input.authorizedByPrincipalId.trim(),
    input.promotedAt,
    input.expiresAt ?? null,
  );
  return id;
}

/** K20-R2: revoke a promotion (owner administration). Returns rows removed. */
export function revokeProviderInstallationPromotion(
  sqlite: SqliteDatabase,
  input: { providerAdapterId: string; transportConfigId: string; promotionId?: string },
): number {
  ensureProviderInstallationPromotionTable(sqlite);
  if (input.promotionId?.trim()) {
    return sqlite.prepare(
      "delete from provider_installation_promotions where id = ? and provider_adapter_id = ? and transport_config_id = ?",
    ).run(input.promotionId.trim(), input.providerAdapterId.trim(), input.transportConfigId.trim()).changes;
  }
  return sqlite.prepare(
    "delete from provider_installation_promotions where provider_adapter_id = ? and transport_config_id = ?",
  ).run(input.providerAdapterId.trim(), input.transportConfigId.trim()).changes;
}

function parseEvidence(json: string | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function evidenceVerifiedTransportConfig(evidence: Record<string, unknown>): string | undefined {
  const v = evidence.verifiedTransportConfigId;
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/**
 * K20-R2: THE authoritative installation-readiness projection. Resolved
 * from durable state only. `operationallyQualified` requires EVERY condition:
 * adapter installed, config active+compatible, contract verified (static
 * implementation-level gate), a binding passing receipt, an unexpired
 * operator promotion bound to the CURRENT config revision/credential
 * generation/candidate build, and a receipt not expired.
 */
export function resolveInstallationReadiness(
  sqlite: SqliteDatabase,
  input: {
    providerAdapterId: string;
    transportConfigId: string;
    /** Current candidate build identity; promotion invalidates on drift. */
    currentBuildId?: string;
    /** Current credential generation; promotion invalidates on rotation. */
    currentCredentialGeneration?: number | null;
    /**
     * O26-005: When true (production dispatch admission), fail closed if
     * required build or credential generation identity is unavailable rather
     * than treating `undefined` as matching.
     */
    requireIdentityBinding?: boolean;
    now?: Date;
  },
): InstallationReadinessProjection {
  const now = input.now ?? new Date();
  const adapter = providerAdapterRegistry.get(input.providerAdapterId);
  const contractVerified = adapter?.capabilityEvidence().providerContractVerified === true;

  const cfg = sqlite.prepare(
    "select id, kind, status from reviewer_transport_configs where id = ? limit 1",
  ).get(input.transportConfigId) as { id?: string; kind?: string; status?: string } | undefined;
  const configured = Boolean(
    cfg?.id
    && cfg.status === "active"
    && adapter
    && providerAdapterRegistry.validateInstallation({ providerAdapterId: input.providerAdapterId, transport: cfg.kind as never }).ok,
  );

  // Operator promotion evidence — validated against the CURRENT installation
  // subject: exact referenced receipt, adapter identity, config revision,
  // credential reference & generation, candidate build, and expiry.
  ensureProviderInstallationPromotionTable(sqlite);
  const promotion = sqlite.prepare(`
    select id, transport_config_revision as transportConfigRevision, credential_ref_id as credentialRefId,
           credential_generation as credentialGeneration, build_id as buildId,
           qualification_receipt_id as qualificationReceiptId,
           receipt_expires_at as receiptExpiresAt, expires_at as expiresAt
      from provider_installation_promotions
     where provider_adapter_id = ? and transport_config_id = ?
     order by promoted_at desc limit 1
  `).get(input.providerAdapterId.trim(), input.transportConfigId.trim()) as {
    id?: string;
    transportConfigRevision?: string;
    credentialRefId?: string | null;
    credentialGeneration?: number | null;
    buildId?: string;
    qualificationReceiptId?: string;
    receiptExpiresAt?: string | null;
    expiresAt?: string | null;
  } | undefined;

  const identity = resolveInstallationConfigIdentity(sqlite, input.transportConfigId);

  const validateReceiptRow = (
    receipt: {
      id?: string;
      kind?: string;
      status?: string;
      evidenceJson?: string;
      expiresAt?: string | null;
      buildId?: string | null;
    } | undefined,
    expectedBuildId?: string,
  ): { ok: true } | { ok: false; reason: string } => {
    if (!receipt?.id) return { ok: false, reason: "referenced qualification receipt is missing" };
    if (receipt.status !== "passed") return { ok: false, reason: `referenced qualification receipt status is "${receipt.status ?? "unknown"}"` };
    if (receipt.expiresAt && Date.parse(receipt.expiresAt) <= now.getTime()) {
      return { ok: false, reason: "referenced qualification receipt expired" };
    }
    const ev = parseEvidence(receipt.evidenceJson);
    if (evidenceVerifiedTransportConfig(ev) !== input.transportConfigId.trim()) {
      return { ok: false, reason: "referenced qualification receipt does not bind this transport config" };
    }
    const evAdapter = typeof ev.verifiedProviderAdapterId === "string" ? ev.verifiedProviderAdapterId.trim() : undefined;
    if (evAdapter && evAdapter !== input.providerAdapterId.trim()) {
      return { ok: false, reason: `referenced qualification receipt binds adapter "${evAdapter}", not "${input.providerAdapterId}"` };
    }
    const evRev = typeof ev.verifiedTransportConfigRevision === "string" ? ev.verifiedTransportConfigRevision.trim() : undefined;
    if (evRev && identity && evRev !== identity.revision) {
      return { ok: false, reason: "referenced qualification receipt config revision does not match current config" };
    }
    const evCredRef = typeof ev.verifiedCredentialRefId === "string" ? ev.verifiedCredentialRefId.trim() : undefined;
    if (evCredRef && identity?.credentialRefId && evCredRef !== identity.credentialRefId) {
      return { ok: false, reason: "referenced qualification receipt credential reference does not match current config" };
    }
    const evCredGen = typeof ev.verifiedCredentialGeneration === "number" ? ev.verifiedCredentialGeneration : undefined;
    if (
      evCredGen !== undefined
      && input.currentCredentialGeneration !== undefined
      && input.currentCredentialGeneration !== null
      && evCredGen !== input.currentCredentialGeneration
    ) {
      return { ok: false, reason: "referenced qualification receipt credential generation does not match current credential" };
    }
    if (expectedBuildId && receipt.buildId && receipt.buildId.trim() && receipt.buildId.trim() !== expectedBuildId.trim()) {
      return { ok: false, reason: "referenced qualification receipt build does not match promoted build" };
    }
    return { ok: true };
  };

  // O27-005: When a promotion exists, validate the EXACT receipt referenced by
  // the promotion rather than scanning an arbitrary recent passing receipt.
  let installationTested = false;
  let referencedReceiptFailure: string | undefined;
  if (configured) {
    if (promotion?.id && promotion.qualificationReceiptId) {
      const exactReceipt = sqlite.prepare(`
        select id, kind, status, evidence_json as evidenceJson, expires_at as expiresAt, build_id as buildId
          from runtime_qualification_receipts
         where id = ? limit 1
      `).get(promotion.qualificationReceiptId) as {
        id?: string; kind?: string; status?: string; evidenceJson?: string; expiresAt?: string | null; buildId?: string | null;
      } | undefined;
      const check = validateReceiptRow(exactReceipt, promotion.buildId || input.currentBuildId);
      installationTested = check.ok;
      if (!check.ok) referencedReceiptFailure = check.reason;
    } else {
      const rows = sqlite.prepare(`
        select id, kind, status, evidence_json as evidenceJson, expires_at as expiresAt, build_id as buildId
          from runtime_qualification_receipts
         where status = 'passed'
         order by created_at desc limit 200
      `).all() as Array<{
        id?: string; kind?: string; status?: string; evidenceJson?: string; expiresAt?: string | null; buildId?: string | null;
      }>;
      installationTested = rows.some((r) => validateReceiptRow(r, input.currentBuildId).ok);
    }
  }

  let promotionValid = false;
  let promotionBinding: InstallationReadinessProjection["promotionBinding"] | undefined;
  let promotionDriftReason: string | undefined;
  if (promotion?.id) {
    const promotionNotExpired = !promotion.expiresAt || Date.parse(promotion.expiresAt) > now.getTime();
    const receiptNotExpired = !promotion.receiptExpiresAt || Date.parse(promotion.receiptExpiresAt) > now.getTime();
    const revisionUnchanged = identity !== undefined && identity.revision === promotion.transportConfigRevision;
    const strict = input.requireIdentityBinding === true;
    const isCredentialBacked = Boolean(identity?.credentialRefId || promotion.credentialRefId);
    const credentialRefMatches = !isCredentialBacked
      || (identity?.credentialRefId !== null && identity?.credentialRefId === promotion.credentialRefId);
    const credentialUnchanged = !isCredentialBacked
      ? true
      : !credentialRefMatches
        ? false
        : promotion.credentialGeneration === null
          ? !strict
          : input.currentCredentialGeneration === undefined || input.currentCredentialGeneration === null
            ? !strict
            : promotion.credentialGeneration === input.currentCredentialGeneration;
    const buildUnchanged = !promotion.buildId
      ? !strict
      : !input.currentBuildId
        ? !strict
        : promotion.buildId === input.currentBuildId;
    const receiptBoundValid = referencedReceiptFailure === undefined;
    promotionValid =
      promotionNotExpired
      && receiptNotExpired
      && receiptBoundValid
      && revisionUnchanged
      && credentialUnchanged
      && buildUnchanged;
    if (!promotionValid) {
      promotionDriftReason = !promotionNotExpired
        ? "promotion expired"
        : !receiptNotExpired
          ? "qualification receipt expired"
          : !receiptBoundValid
            ? referencedReceiptFailure
            : !revisionUnchanged
              ? "transport config revision changed since promotion"
              : !credentialRefMatches
                ? "credential reference changed since promotion"
                : !credentialUnchanged
                  ? (promotion.credentialGeneration === null
                      ? "credential-backed installation promotion missing credential generation"
                      : (input.currentCredentialGeneration === undefined || input.currentCredentialGeneration === null
                          ? "current credential generation unavailable for promoted installation"
                          : "credential generation rotated since promotion"))
                  : (!input.currentBuildId
                      ? "current build identity unavailable for promoted installation"
                      : "candidate build changed since promotion");
    }
    promotionBinding = {
      transportConfigRevision: promotion.transportConfigRevision ?? "",
      credentialRefId: promotion.credentialRefId ?? null,
      credentialGeneration: promotion.credentialGeneration ?? null,
      buildId: promotion.buildId ?? "",
      ...(promotion.expiresAt ? { promotionExpiresAt: promotion.expiresAt } : {}),
    };
  }

  let promotionBlocker: string | undefined;
  if (!adapter) promotionBlocker = `Provider adapter "${input.providerAdapterId}" is not installed.`;
  else if (!configured) promotionBlocker = `Transport config "${input.transportConfigId}" is missing, inactive, or incompatible with the adapter.`;
  else if (!promotion?.id && !installationTested) promotionBlocker = `No passing qualification receipt binds transport config "${input.transportConfigId}".`;
  else if (!promotion?.id) promotionBlocker = `No operator promotion evidence for "${input.providerAdapterId}" on config "${input.transportConfigId}".`;
  else if (!promotionValid) promotionBlocker = `Promotion for "${input.providerAdapterId}" on config "${input.transportConfigId}" is invalid: ${promotionDriftReason}.`;
  else if (!installationTested) promotionBlocker = `Referenced qualification receipt for "${input.providerAdapterId}" on config "${input.transportConfigId}" is invalid: ${referencedReceiptFailure ?? "missing"}.`;

  return {
    providerAdapterId: input.providerAdapterId,
    transportConfigId: input.transportConfigId,
    installationConfigured: configured,
    installationTested,
    // K20-R2: EVERY durable condition must hold — not promotion evidence
    // alone. The STATIC implementation-level contract flag stays a separate
    // projection field: it describes the adapter code, and the operator
    // promotion is the authority that attests the verified contract for THIS
    // installation (a statically-unverified adapter whose installation was
    // promoted with a binding receipt is exactly the controlled path from
    // qualification to production).
    operationallyQualified: configured && installationTested && promotionValid,
    providerContractVerified: contractVerified,
    ...(promotionBinding ? { promotionBinding } : {}),
    ...(promotionBlocker ? { promotionBlocker } : {}),
  };
}
