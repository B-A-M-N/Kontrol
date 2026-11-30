/**
 * Installation-Specific Reviewer Transport Configuration Registry (K-WAKE-R2-012).
 *
 * Allows multiple external reviewer installations to maintain independent
 * HTTPS webhook endpoints/credentials or email relay profiles without sharing
 * one global endpoint or credential.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import {
  reviewerTransportConfigs,
  type ReviewerTransportConfigRow,
} from "../../db/schema.js";
import type { ReviewerTransportConfiguration } from "../types.js";
import { providerAdapterRegistry } from "../providers/registry.js";

export interface StoredTransportConfig {
  id: string;
  ownerPrincipalId: string;
  kind: ReviewerTransportConfiguration["kind"];
  providerAdapterId?: string;
  config: ReviewerTransportConfiguration;
  status: "active" | "disabled";
  createdAt: string;
  updatedAt: string;
}

function rowToConfig(row: ReviewerTransportConfigRow): StoredTransportConfig {
  const config = JSON.parse(row.configJson) as ReviewerTransportConfiguration;
  return {
    id: row.id,
    ownerPrincipalId: row.ownerPrincipalId,
    kind: row.kind as ReviewerTransportConfiguration["kind"],
    ...(row.providerAdapterId ? { providerAdapterId: row.providerAdapterId } : {}),
    config,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class ReviewerTransportConfigRegistry {
  constructor(private readonly db: DatabaseHandle) {}

  /**
   * K18-006: THE authoritative provider/transport installation check, enforced
   * at the durable registry's mutation boundary. Every caller of
   * register()/update() — MCP tools, CLI, startup validation, tests — goes
   * through this; validation cannot be bypassed by alternate callers.
   */
  private validateInstallation(config: ReviewerTransportConfiguration): void {
    if (config.kind === "https_webhook") {
      const check = providerAdapterRegistry.validateInstallation({
        providerAdapterId: config.providerAdapterId,
        transport: "https_webhook",
        // K18-006: configuration validation is MANDATORY. A missing
        // configuration must not be interpreted as successfully validated —
        // pass the full durable configuration through to the adapter's
        // validator.
        configuration: config as unknown,
      });
      if (!check.ok) {
        throw new Error(`incompatible_provider_installation: ${check.error}`);
      }
    }
  }

  register(input: {
    id?: string;
    ownerPrincipalId: string;
    config: ReviewerTransportConfiguration;
  }): StoredTransportConfig {
    if (input.config.kind === "email_relay") {
      const profile = input.config.deliveryProfileId?.trim() || "global";
      if (profile !== "global") {
        throw new Error(
          `unsupported_delivery_profile: email_relay currently supports only deliveryProfileId="global" (received "${profile}").`,
        );
      }
    }
    this.validateInstallation(input.config);
    const id = input.id?.trim() || `tcfg_${randomUUID()}`;
    const now = new Date().toISOString();
    const providerAdapterId = input.config.kind === "https_webhook" ? input.config.providerAdapterId : null;
    this.db.db.insert(reviewerTransportConfigs).values({
      id,
      ownerPrincipalId: input.ownerPrincipalId.trim(),
      kind: input.config.kind,
      providerAdapterId,
      configJson: JSON.stringify(input.config),
      status: "active",
      createdAt: now,
      updatedAt: now,
    }).run();
    return this.get(id)!;
  }

  get(id: string): StoredTransportConfig | undefined {
    const row = this.db.db.select().from(reviewerTransportConfigs)
      .where(eq(reviewerTransportConfigs.id, id))
      .get();
    return row ? rowToConfig(row) : undefined;
  }

  listForOwner(ownerPrincipalId: string): StoredTransportConfig[] {
    return this.db.db.select().from(reviewerTransportConfigs)
      .where(eq(reviewerTransportConfigs.ownerPrincipalId, ownerPrincipalId))
      .all()
      .map(rowToConfig);
  }

  /** K-WAKE-R4-018: Owner-scoped transport configuration update with optimistic timestamp check. */
  update(input: {
    id: string;
    ownerPrincipalId: string;
    config: ReviewerTransportConfiguration;
    expectedUpdatedAt?: string;
    now?: Date;
  }): { ok: true; config: StoredTransportConfig } | { ok: false; code: string; message: string } {
    if (input.config.kind === "email_relay") {
      const profile = input.config.deliveryProfileId?.trim() || "global";
      if (profile !== "global") {
        return {
          ok: false,
          code: "unsupported_delivery_profile",
          message: `email_relay currently supports only deliveryProfileId="global" (received "${profile}").`,
        };
      }
    }
    const existing = this.get(input.id);
    if (!existing || existing.ownerPrincipalId !== input.ownerPrincipalId) {
      return { ok: false, code: "not_found", message: `Transport config "${input.id}" not found or not owned by caller.` };
    }
    if (existing.kind !== input.config.kind) {
      return { ok: false, code: "kind_immutable", message: `Cannot change transport config kind from "${existing.kind}" to "${input.config.kind}".` };
    }
    if (input.expectedUpdatedAt && existing.updatedAt !== input.expectedUpdatedAt) {
      return { ok: false, code: "revision_conflict", message: "Transport config was modified concurrently." };
    }
    // K18-006: the same authoritative validation guards updates.
    try {
      this.validateInstallation(input.config);
    } catch (error) {
      return {
        ok: false,
        code: "incompatible_provider_installation",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    const nowIso = (input.now ?? new Date()).toISOString();
    const providerAdapterId = input.config.kind === "https_webhook" ? input.config.providerAdapterId : null;
    this.db.sqlite.prepare(`
      update reviewer_transport_configs
         set provider_adapter_id = ?,
             config_json = ?,
             updated_at = ?
       where id = ? and owner_principal_id = ?
    `).run(providerAdapterId, JSON.stringify(input.config), nowIso, input.id, input.ownerPrincipalId);
    return { ok: true, config: this.get(input.id)! };
  }

  /** K-WAKE-R4-018: Disable transport config and fence pending invocations on dependent enrollments. */
  disable(id: string, ownerPrincipalId: string, now = new Date()): { ok: true; config: StoredTransportConfig; fencedInvocations: number } | { ok: false; code: string; message: string } {
    const existing = this.get(id);
    if (!existing || existing.ownerPrincipalId !== ownerPrincipalId) {
      return { ok: false, code: "not_found", message: `Transport config "${id}" not found or not owned by caller.` };
    }
    const nowIso = now.toISOString();
    let fencedInvocations = 0;
    this.db.sqlite.transaction(() => {
      this.db.sqlite.prepare(`
        update reviewer_transport_configs
           set status = 'disabled',
               updated_at = ?
         where id = ? and owner_principal_id = ?
      `).run(nowIso, id, ownerPrincipalId);
      const fenced = this.db.sqlite.prepare(`
        update reviewer_invocations
           set state = 'blocked_auth',
               blocker_code = 'transport_config_disabled',
               blocker_reason = 'Transport configuration was disabled by operator.',
               revision = revision + 1,
               updated_at = ?
         where enrollment_id in (
           select id from external_reviewer_enrollments where transport_config_id = ?
         )
           and state = 'pending'
      `).run(nowIso, id);
      fencedInvocations = Number(fenced.changes ?? 0);
    })();
    return { ok: true, config: this.get(id)!, fencedInvocations };
  }
}
