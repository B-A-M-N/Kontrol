/**
 * K20-003 — authoritative provider installation-readiness projection and
 * controlled promotion path.
 *
 * Implementation-level provider contract support (what the adapter CODE can
 * do) stays statically declared in the adapter. Installation-specific
 * operational readiness (what a CONFIGURED installation has proven) is
 * resolved here from durable state:
 *   - the installation's durable transport configuration (configured = the
 *     reviewer_transport_configs row exists, is active, and its kind matches
 *     the adapter's supported transport), and
 *   - authoritative qualification evidence (a PASSING runtime qualification
 *     receipt whose evidence binds this exact transport configuration).
 *
 * Readiness is never hardcoded: an installation without a passing receipt
 * stays unverified regardless of adapter code, and a receipt bound to a
 * different installation never promotes this one. A controlled promotion
 * (promotion evidence recorded by the operator) is the ONLY path from
 * qualification evidence to production admission.
 */
import { createHash } from "node:crypto";
import type { SqliteDatabase } from "../../db/client.js";
import { providerAdapterRegistry } from "./registry.js";

/**
 * The durable installation-readiness projection for one transport
 * configuration. `operationallyQualified` requires promotion evidence —
 * never implied by configuration or by a passing receipt alone.
 */
export interface InstallationReadinessProjection {
  providerAdapterId: string;
  transportConfigId: string;
  /** Durable configuration exists, is active, kind matches the adapter. */
  installationConfigured: boolean;
  /** A passing qualification receipt binds THIS exact transport config. */
  installationTested: boolean;
  /** Operator-recorded promotion evidence exists and is unexpired. */
  operationallyQualified: boolean;
  /** Implementation-level contract support from the adapter (static). */
  providerContractVerified: boolean;
  /** Reason the installation is not (yet) production-admissible, when so. */
  promotionBlocker?: string;
}

/**
 * K20-003: the promotion evidence shape. Recorded durably by the owner/
 * operator after a successful installation qualification run; production
 * admission consumes ONLY this record, never the raw receipt.
 */
export interface ProviderInstallationPromotionRecord {
  providerAdapterId: string;
  transportConfigId: string;
  /** Qualification receipt whose evidence proves THIS installation. */
  qualificationReceiptId: string;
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
    qualification_receipt_id text not null,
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

/** K20-003: controlled promotion — records operator-authorized promotion evidence. */
export function recordProviderInstallationPromotion(
  sqlite: SqliteDatabase,
  input: ProviderInstallationPromotionRecord & { id?: string },
): string {
  ensureProviderInstallationPromotionTable(sqlite);
  if (!input.providerAdapterId.trim() || !input.transportConfigId.trim()) {
    throw new Error("Provider installation promotion requires providerAdapterId and transportConfigId.");
  }
  if (!input.qualificationReceiptId.trim()) {
    throw new Error("Provider installation promotion requires a qualificationReceiptId.");
  }
  if (!input.authorizedByPrincipalId.trim()) {
    throw new Error("Provider installation promotion requires the authorizing principal.");
  }
  // The referenced receipt must exist, be passing, and bind this exact
  // installation — a promotion is never recorded on unverified evidence.
  const receipt = sqlite.prepare(
    "select id, kind, status, evidence_json as evidenceJson from runtime_qualification_receipts where id = ? limit 1",
  ).get(input.qualificationReceiptId) as { id?: string; kind?: string; status?: string; evidenceJson?: string } | undefined;
  if (!receipt?.id || receipt.status !== "passed") {
    throw new Error(`Promotion requires a PASSING qualification receipt; "${input.qualificationReceiptId}" is ${receipt?.status ?? "missing"}.`);
  }
  const evidence = parseEvidence(receipt.evidenceJson);
  const bindsThisInstallation = evidenceVerifiedTransportConfig(evidence) === input.transportConfigId.trim();
  if (!bindsThisInstallation) {
    throw new Error(
      `Qualification receipt "${input.qualificationReceiptId}" does not bind transport config "${input.transportConfigId}"; promotion refused.`,
    );
  }
  const id = input.id ?? `piprom_${createHash("sha256").update(`${input.providerAdapterId}:${input.transportConfigId}:${input.qualificationReceiptId}:${input.promotedAt}`).digest("hex").slice(0, 24)}`;
  sqlite.prepare(`
    insert into provider_installation_promotions (
      id, provider_adapter_id, transport_config_id, qualification_receipt_id,
      authorized_by_principal_id, promoted_at, expires_at
    ) values (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.providerAdapterId.trim(),
    input.transportConfigId.trim(),
    input.qualificationReceiptId.trim(),
    input.authorizedByPrincipalId.trim(),
    input.promotedAt,
    input.expiresAt ?? null,
  );
  return id;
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
 * K20-003: THE authoritative installation-readiness projection. Resolved
 * from durable state only — never from adapter-declared booleans.
 */
export function resolveInstallationReadiness(
  sqlite: SqliteDatabase,
  input: {
    providerAdapterId: string;
    transportConfigId: string;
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

  // Installation-tested: a PASSING receipt whose evidence binds this exact
  // transport config. A receipt for a different installation never promotes
  // this one.
  let installationTested = false;
  if (configured) {
    const rows = sqlite.prepare(`
      select evidence_json as evidenceJson from runtime_qualification_receipts
       where status = 'passed'
       order by created_at desc limit 200
    `).all() as Array<{ evidenceJson?: string }>;
    installationTested = rows.some((r) => evidenceVerifiedTransportConfig(parseEvidence(r.evidenceJson)) === input.transportConfigId.trim());
  }

  // Operationally qualified: controlled promotion evidence, unexpired, for
  // THIS adapter + config.
  ensureProviderInstallationPromotionTable(sqlite);
  const promotion = sqlite.prepare(`
    select id, expires_at as expiresAt from provider_installation_promotions
     where provider_adapter_id = ? and transport_config_id = ?
     order by promoted_at desc limit 1
  `).get(input.providerAdapterId.trim(), input.transportConfigId.trim()) as { id?: string; expiresAt?: string | null } | undefined;
  const promotionValid = Boolean(
    promotion?.id
    && (!promotion.expiresAt || Date.parse(promotion.expiresAt) > now.getTime()),
  );

  let promotionBlocker: string | undefined;
  if (!adapter) promotionBlocker = `Provider adapter "${input.providerAdapterId}" is not installed.`;
  else if (!configured) promotionBlocker = `Transport config "${input.transportConfigId}" is missing, inactive, or incompatible with the adapter.`;
  else if (!contractVerified) promotionBlocker = `Provider contract for "${input.providerAdapterId}" has not been independently verified against the real provider.`;
  else if (!installationTested) promotionBlocker = `No passing qualification receipt binds transport config "${input.transportConfigId}".`;
  else if (!promotionValid) promotionBlocker = `No unexpired operator promotion evidence for "${input.providerAdapterId}" on config "${input.transportConfigId}".`;

  return {
    providerAdapterId: input.providerAdapterId,
    transportConfigId: input.transportConfigId,
    installationConfigured: configured,
    installationTested,
    operationallyQualified: promotionValid,
    providerContractVerified: contractVerified,
    ...(promotionBlocker ? { promotionBlocker } : {}),
  };
}
