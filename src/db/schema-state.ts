/**
 * Shared fail-closed schema-version & migration-ledger integrity resolver
 * (Audit P1-4 + Corrective Review K166-12).
 *
 * Returns a strict three-state union so callers NEVER conflate an unreadable,
 * locked, missing, corrupt, truncated, gapped, future, or mismatched
 * `kontrol_schema_migrations` ledger with a valid legacy database:
 * - `known_legacy`: positively validated contiguous ledger strictly below `minVersion`
 * - `known_current`: positively validated contiguous ledger >= `minVersion`
 * - `unknown`: ledger missing, empty, corrupt, locked, gapped, future, or name-mismatched
 *
 * Only `known_legacy` may tolerate the absence of an optional newer table.
 * `unknown` MUST fail closed.
 */
import type { DatabaseHandle } from "./client.js";
import { LATEST_SCHEMA_VERSION, migrationChain } from "./migrations.js";
import { isMissingTableError } from "../review-workflow/cancellation-proof.js";

export type AppliedSchemaState =
  | { kind: "known_legacy"; version: number }
  | { kind: "known_current"; version: number }
  | { kind: "unknown"; reason: string; error?: unknown };

const EXPECTED_MIGRATION_NAMES = new Map<number, string>(
  migrationChain.map((m) => [m.version, m.name]),
);

export function resolveAppliedSchemaState(
  db: DatabaseHandle,
  minVersion: number,
): AppliedSchemaState {
  try {
    const rows = db.sqlite.prepare(
      "select version, name from kontrol_schema_migrations order by version asc",
    ).all() as Array<{ version?: unknown; name?: unknown }>;

    if (rows.length === 0) {
      return {
        kind: "unknown",
        reason: "kontrol_schema_migrations ledger is empty; schema version cannot be established.",
      };
    }

    let maxVersion = 0;
    const seen = new Set<number>();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const version = row.version;
      const name = row.name;
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
        return {
          kind: "unknown",
          reason: `kontrol_schema_migrations contains invalid version (${String(version)}).`,
        };
      }
      if (typeof name !== "string" || name.trim().length === 0) {
        return {
          kind: "unknown",
          reason: `kontrol_schema_migrations entry v${version} has missing/invalid migration name.`,
        };
      }
      if (seen.has(version)) {
        return {
          kind: "unknown",
          reason: `kontrol_schema_migrations contains duplicate version entry v${version}.`,
        };
      }
      seen.add(version);
      if (version > LATEST_SCHEMA_VERSION) {
        return {
          kind: "unknown",
          reason: `kontrol_schema_migrations contains unsupported future version v${version} (latest supported is v${LATEST_SCHEMA_VERSION}).`,
        };
      }
      const expectedName = EXPECTED_MIGRATION_NAMES.get(version);
      if (!expectedName || expectedName !== name) {
        return {
          kind: "unknown",
          reason: `kontrol_schema_migrations identity mismatch at v${version} (found "${name}", expected "${expectedName ?? "unknown"}").`,
        };
      }
      if (version > maxVersion) maxVersion = version;
    }

    // Verify full contiguous history 1..maxVersion (catches truncated/gapped ledgers).
    for (let v = 1; v <= maxVersion; v += 1) {
      if (!seen.has(v)) {
        return {
          kind: "unknown",
          reason: `kontrol_schema_migrations ledger is incomplete: missing intermediate migration v${v} (max v${maxVersion}).`,
        };
      }
    }

    // Detect downgraded ledger paired with newer physical schema tables (K166-12).
    if (maxVersion < 165) {
      const v165Table = db.sqlite.prepare(
        "select name from sqlite_master where type = 'table' and name in ('mcp_client_origins', 'origin_return_inbox', 'submission_origin_links', 'origin_credential_exchanges', 'origin_transfer_invitations', 'continuation_migration_conflicts', 'work_session_admission_reservations', 'origin_transfer_intents') limit 1",
      ).get() as { name?: string } | undefined;
      if (v165Table?.name) {
        return {
          kind: "unknown",
          reason: `Schema ledger reports v${maxVersion} but physical table "${v165Table.name}" from a newer schema already exists.`,
        };
      }
    }
    if (maxVersion < 166) {
      const v166Table = db.sqlite.prepare(
        "select name from sqlite_master where type = 'table' and name in ('work_session_admission_reservations', 'origin_transfer_intents') limit 1",
      ).get() as { name?: string } | undefined;
      if (v166Table?.name) {
        return {
          kind: "unknown",
          reason: `Schema ledger reports v${maxVersion} but physical table "${v166Table.name}" from v166 already exists.`,
        };
      }
    }

    if (maxVersion < minVersion) {
      return { kind: "known_legacy", version: maxVersion };
    }
    return { kind: "known_current", version: maxVersion };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      kind: "unknown",
      reason: `kontrol_schema_migrations could not be read: ${msg}`,
      error,
    };
  }
}

/**
 * Tolerates a missing feature table ONLY when `tableName` is explicitly missing
 * AND the schema ledger positively confirms a complete, valid older schema (< `minVersion`).
 * On `known_current` or `unknown` schema states, OR on any non-missing-table error,
 * returns `false` so the caller fails closed.
 */
export function shouldTolerateMissingTable(
  db: DatabaseHandle,
  error: unknown,
  tableName: string,
  minVersion: number,
): boolean {
  if (!isMissingTableError(error, tableName)) {
    return false;
  }
  const state = resolveAppliedSchemaState(db, minVersion);
  return state.kind === "known_legacy";
}
