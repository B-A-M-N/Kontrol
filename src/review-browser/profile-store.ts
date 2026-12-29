import { chmod, lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewBrowserProfiles, reviewBrowserProviderAuth } from "../db/schema.js";

export type ReviewerBrowserMode = "headed" | "headless";
export type ReviewerBrowserProfileStatus = "stopped" | "starting" | "login_required" | "ready" | "busy" | "recovering" | "blocked";
export type ReviewerBrowserAuthState = "unknown" | "manual_auth_required" | "manual_auth_in_progress" | "handoff_pending" | "authenticated" | "auth_blocked";

export interface ReviewerBrowserProfile {
  id: string;
  ownerPrincipalId: string;
  browserEngine: "chromium";
  mode: ReviewerBrowserMode;
  status: ReviewerBrowserProfileStatus;
  authState: ReviewerBrowserAuthState;
  authRevision: number;
  generation: number;
  accountIdentitySha256?: string;
  accountIdentityAssurance: "verified" | "unverified";
  browserReadyAt?: string;
  lastVerifiedAt?: string;
  manualAuthPid?: number;
  manualAuthProcessStartIdentity?: string;
  manualAuthBootIdentity?: string;
  manualAuthGeneration?: number;
  manualAuthProvider?: string;
  browserProduct?: string;
  remoteDebuggingEnabled?: boolean;
  browserLaunchDiagnostic?: string;
}

const PROFILE_ID = /^[a-z][a-z0-9-]{0,47}$/;

async function ensurePrivateDirectory(path: string): Promise<void> {
  const absolute = resolve(path);
  const parent = dirname(absolute);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await mkdir(absolute, { recursive: true, mode: 0o700 });
  const stat = await lstat(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Reviewer browser profile paths must be real directories, not symlinks.");
  const resolvedReal = await realpath(absolute);
  const darwinOsTmpPrefix = process.platform === "darwin"
    && (absolute.startsWith("/var/") || absolute.startsWith("/tmp/"))
    && resolvedReal === `/private${absolute}`;
  const win32ShortNameMatch = process.platform === "win32"
    && resolvedReal.toLowerCase() === join(await realpath(parent), basename(absolute)).toLowerCase();
  if (resolvedReal !== absolute && !darwinOsTmpPrefix && !win32ShortNameMatch) {
    throw new Error("Reviewer browser profile path resolves through a symlink.");
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("Reviewer browser profile directory belongs to another local user.");
  await chmod(absolute, 0o700);
}

function fromRow(row: typeof reviewBrowserProfiles.$inferSelect): ReviewerBrowserProfile {
  return {
    id: row.id,
    ownerPrincipalId: row.ownerPrincipalId,
    browserEngine: "chromium",
    mode: row.mode as ReviewerBrowserMode,
    status: row.status as ReviewerBrowserProfileStatus,
    authState: row.authState as ReviewerBrowserAuthState,
    authRevision: row.authRevision,
    generation: row.generation,
    accountIdentitySha256: row.accountIdentitySha256 ?? undefined,
    accountIdentityAssurance: row.accountIdentityAssurance === "verified" ? "verified" : "unverified",
    browserReadyAt: row.browserReadyAt ?? undefined,
    lastVerifiedAt: row.lastVerifiedAt ?? undefined,
    manualAuthPid: row.manualAuthPid ?? undefined,
    manualAuthProcessStartIdentity: row.manualAuthProcessStartIdentity ?? undefined,
    manualAuthBootIdentity: row.manualAuthBootIdentity ?? undefined,
    manualAuthGeneration: row.manualAuthGeneration ?? undefined,
    manualAuthProvider: row.manualAuthProvider ?? undefined,
    browserProduct: row.browserProduct ?? undefined,
    remoteDebuggingEnabled: row.remoteDebuggingEnabled ?? undefined,
    browserLaunchDiagnostic: row.browserLaunchDiagnostic ?? undefined,
  };
}

export interface ReviewerBrowserProviderAuth {
  profileId: string;
  provider: string;
  authState: ReviewerBrowserAuthState;
  authRevision: number;
  accountIdentitySha256?: string;
  accountIdentityAssurance: "verified" | "unverified";
  lastVerifiedAt?: string;
}

export interface ReviewerBrowserProfileStore {
  create(input: { id: string; ownerPrincipalId: string; mode?: ReviewerBrowserMode }): ReviewerBrowserProfile;
  get(profileId: string): ReviewerBrowserProfile | undefined;
  listForOwner(ownerPrincipalId: string): ReviewerBrowserProfile[];
  profileDirectory(profileId: string): Promise<string>;
  getProviderAuth(profileId: string, provider: string): ReviewerBrowserProviderAuth | undefined;
  /**
   * Provider-native CAS authority: atomically increments the provider's own
   * `auth_revision` in `review_browser_provider_auth` (fenced by physical
   * `expectedBrowserGeneration` and optional `expectedProviderAuthRevision`)
   * without mutating any other provider's auth revision.
   */
  completeProviderAuthentication(input: {
    profileId: string;
    provider: string;
    expectedBrowserGeneration: number;
    expectedProviderAuthRevision?: number;
  }): ReviewerBrowserProviderAuth;
  /**
   * Provider-native CAS authority: records verified opaque account identity on
   * `review_browser_provider_auth` under `(profile_id, provider, auth_revision)`
   * CAS plus physical `expectedBrowserGeneration` fence.
   */
  recordProviderAccountIdentity(input: {
    profileId: string;
    provider: string;
    expectedBrowserGeneration?: number;
    expectedProviderAuthRevision: number;
    accountIdentitySha256?: string;
    assurance: "verified" | "unverified";
  }): ReviewerBrowserProviderAuth;
  upsertProviderAuth(input: {
    profileId: string;
    provider: string;
    authState: ReviewerBrowserAuthState;
    expectedProviderAuthRevision?: number;
    incrementRevision?: boolean;
    accountIdentitySha256?: string | null;
    accountIdentityAssurance?: "verified" | "unverified";
    verified?: boolean;
  }): ReviewerBrowserProviderAuth;
  transition(input: {
    profileId: string; expectedGeneration: number; status: ReviewerBrowserProfileStatus;
    mode?: ReviewerBrowserMode; authState?: ReviewerBrowserAuthState; verified?: boolean; browserReady?: boolean;
    manualAuthOwner?: { pid: number; generation: number; processStartIdentity?: string; bootIdentity?: string; provider?: string };
    manualAuthProvider?: string | null;
    clearManualAuthOwner?: boolean;
    browserLaunch?: { product: string; remoteDebuggingEnabled: boolean; diagnostic?: string };
  }): ReviewerBrowserProfile;
  /** ChatGPT-only compatibility wrapper around `completeProviderAuthentication`. */
  completeAuthentication(input: { profileId: string; expectedGeneration: number; provider?: string }): ReviewerBrowserProfile;
  /** ChatGPT-only compatibility wrapper around `recordProviderAccountIdentity`. */
  recordAccountIdentity(input: {
    profileId: string;
    expectedGeneration: number;
    expectedAuthRevision: number;
    accountIdentitySha256?: string;
    assurance: "verified" | "unverified";
    provider?: string;
  }): ReviewerBrowserProfile;
}

export function createReviewerBrowserProfileStore(database: DatabaseHandle, stateDir: string): ReviewerBrowserProfileStore {
  const profileRoot = join(resolve(stateDir), "reviewer-browser", "profiles");
  const assertId = (value: string) => {
    if (!PROFILE_ID.test(value)) throw new Error("Reviewer browser profile IDs must be lowercase names using letters, digits, and hyphens.");
  };
  const fromProviderAuthRow = (row: typeof reviewBrowserProviderAuth.$inferSelect): ReviewerBrowserProviderAuth => ({
    profileId: row.profileId,
    provider: row.provider,
    authState: row.authState as ReviewerBrowserAuthState,
    authRevision: row.authRevision,
    accountIdentitySha256: row.accountIdentitySha256 ?? undefined,
    accountIdentityAssurance: row.accountIdentityAssurance === "verified" ? "verified" : "unverified",
    lastVerifiedAt: row.lastVerifiedAt ?? undefined,
  });
  const syncProviderAuth = (input: {
    profileId: string;
    provider: string;
    authState: ReviewerBrowserAuthState;
    authRevision: number;
    accountIdentitySha256?: string | null;
    accountIdentityAssurance?: "verified" | "unverified";
    lastVerifiedAt?: string | null;
    now: string;
  }) => {
    const existing = database.db.select().from(reviewBrowserProviderAuth)
      .where(and(eq(reviewBrowserProviderAuth.profileId, input.profileId), eq(reviewBrowserProviderAuth.provider, input.provider)))
      .get();
    if (existing) {
      database.db.update(reviewBrowserProviderAuth).set({
        authState: input.authState,
        authRevision: input.authRevision,
        ...(input.accountIdentitySha256 !== undefined ? { accountIdentitySha256: input.accountIdentitySha256 } : {}),
        ...(input.accountIdentityAssurance !== undefined ? { accountIdentityAssurance: input.accountIdentityAssurance } : {}),
        ...(input.lastVerifiedAt !== undefined ? { lastVerifiedAt: input.lastVerifiedAt } : {}),
        updatedAt: input.now,
      }).where(and(eq(reviewBrowserProviderAuth.profileId, input.profileId), eq(reviewBrowserProviderAuth.provider, input.provider))).run();
    } else {
      database.db.insert(reviewBrowserProviderAuth).values({
        profileId: input.profileId,
        provider: input.provider,
        authState: input.authState,
        authRevision: input.authRevision,
        accountIdentitySha256: input.accountIdentitySha256 ?? null,
        accountIdentityAssurance: input.accountIdentityAssurance ?? "unverified",
        lastVerifiedAt: input.lastVerifiedAt ?? null,
        createdAt: input.now,
        updatedAt: input.now,
      }).run();
    }
  };
  return {
    create(input) {
      assertId(input.id);
      if (!input.ownerPrincipalId.trim()) throw new Error("A reviewer browser profile requires an authenticated owner principal.");
      const now = new Date().toISOString();
      const existing = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, input.id)).get();
      if (existing) {
        if (existing.ownerPrincipalId !== input.ownerPrincipalId) throw new Error("Reviewer browser profile belongs to another principal.");
        return fromRow(existing);
      }
      database.db.insert(reviewBrowserProfiles).values({
        id: input.id,
        ownerPrincipalId: input.ownerPrincipalId,
        browserEngine: "chromium",
        mode: input.mode ?? "headed",
        status: "stopped",
        authState: "unknown",
        generation: 0,
        createdAt: now,
        updatedAt: now,
      }).run();
      syncProviderAuth({
        profileId: input.id,
        provider: "chatgpt",
        authState: "unknown",
        authRevision: 1,
        accountIdentitySha256: null,
        accountIdentityAssurance: "unverified",
        lastVerifiedAt: null,
        now,
      });
      return fromRow(database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, input.id)).get()!);
    },
    get(profileId) {
      assertId(profileId);
      const row = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, profileId)).get();
      return row ? fromRow(row) : undefined;
    },
    listForOwner(ownerPrincipalId) {
      return database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.ownerPrincipalId, ownerPrincipalId)).all().map(fromRow);
    },
    getProviderAuth(profileId, provider) {
      assertId(profileId);
      const normProvider = provider.trim().toLowerCase();
      if (!normProvider) return undefined;
      const row = database.db.select().from(reviewBrowserProviderAuth)
        .where(and(eq(reviewBrowserProviderAuth.profileId, profileId), eq(reviewBrowserProviderAuth.provider, normProvider)))
        .get();
      if (row) return fromProviderAuthRow(row);
      if (normProvider === "chatgpt") {
        const legacy = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, profileId)).get();
        if (legacy) {
          return {
            profileId: legacy.id,
            provider: "chatgpt",
            authState: legacy.authState as ReviewerBrowserAuthState,
            authRevision: legacy.authRevision,
            accountIdentitySha256: legacy.accountIdentitySha256 ?? undefined,
            accountIdentityAssurance: legacy.accountIdentityAssurance === "verified" ? "verified" : "unverified",
            lastVerifiedAt: legacy.lastVerifiedAt ?? undefined,
          };
        }
      }
      return undefined;
    },
    completeProviderAuthentication(input) {
      assertId(input.profileId);
      const normProvider = input.provider.trim().toLowerCase();
      if (!normProvider) throw new Error("Provider name is required.");
      const now = new Date().toISOString();
      return database.sqlite.transaction(() => {
        const current = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, input.profileId)).get();
        if (!current || current.generation !== input.expectedBrowserGeneration) {
          throw new Error("Reviewer browser profile generation changed concurrently during provider authentication completion.");
        }
        const existingProviderRow = database.db.select().from(reviewBrowserProviderAuth)
          .where(and(eq(reviewBrowserProviderAuth.profileId, input.profileId), eq(reviewBrowserProviderAuth.provider, normProvider)))
          .get();
        if (existingProviderRow) {
          if (
            input.expectedProviderAuthRevision !== undefined
            && existingProviderRow.authRevision !== input.expectedProviderAuthRevision
          ) {
            throw new Error(
              `Provider authentication revision changed concurrently for (${input.profileId}, ${normProvider}): expected ${input.expectedProviderAuthRevision}, actual ${existingProviderRow.authRevision}.`,
            );
          }
          const nextRevision = existingProviderRow.authRevision + 1;
          const updatedProvider = database.db.update(reviewBrowserProviderAuth).set({
            authState: "authenticated",
            authRevision: nextRevision,
            accountIdentitySha256: null,
            accountIdentityAssurance: "unverified",
            lastVerifiedAt: now,
            updatedAt: now,
          }).where(and(
            eq(reviewBrowserProviderAuth.profileId, input.profileId),
            eq(reviewBrowserProviderAuth.provider, normProvider),
            eq(reviewBrowserProviderAuth.authRevision, existingProviderRow.authRevision),
          )).run();
          if (updatedProvider.changes !== 1) {
            throw new Error("Provider authentication completion lost its compare-and-swap.");
          }
        } else {
          if (
            input.expectedProviderAuthRevision !== undefined
            && input.expectedProviderAuthRevision !== 0
            && input.expectedProviderAuthRevision !== 1
          ) {
            throw new Error(
              `Provider authentication row for (${input.profileId}, ${normProvider}) does not match expected revision ${input.expectedProviderAuthRevision}.`,
            );
          }
          const initialNextRevision = input.expectedProviderAuthRevision === 1 ? 2 : 1;
          database.db.insert(reviewBrowserProviderAuth).values({
            profileId: input.profileId,
            provider: normProvider,
            authState: "authenticated",
            authRevision: initialNextRevision,
            accountIdentitySha256: null,
            accountIdentityAssurance: "unverified",
            lastVerifiedAt: now,
            createdAt: now,
            updatedAt: now,
          }).run();
        }

        const providerRowAfter = database.db.select().from(reviewBrowserProviderAuth)
          .where(and(eq(reviewBrowserProviderAuth.profileId, input.profileId), eq(reviewBrowserProviderAuth.provider, normProvider)))
          .get()!;

        // Update physical browser profile status and clear manual-auth handoff owner;
        // ONLY mirror legacy global authRevision/account fields when provider === "chatgpt".
        // For non-ChatGPT providers, never leave the physical profile stuck in
        // manual_auth_in_progress/handoff_pending — restore legacy authState from
        // ChatGPT's provider row (or "unknown") without contaminating ChatGPT auth.
        const chatgptRow = normProvider === "chatgpt"
          ? undefined
          : database.db.select().from(reviewBrowserProviderAuth)
              .where(and(eq(reviewBrowserProviderAuth.profileId, input.profileId), eq(reviewBrowserProviderAuth.provider, "chatgpt")))
              .get();
        const restoredLegacyAuthState = ["manual_auth_in_progress", "handoff_pending"].includes(current.authState)
          ? ((chatgptRow?.authState as ReviewerBrowserAuthState | undefined) ?? "unknown")
          : (current.authState as ReviewerBrowserAuthState);
        const updatedProfile = database.db.update(reviewBrowserProfiles).set({
          status: "ready",
          ...(normProvider === "chatgpt" ? {
            authState: "authenticated",
            authRevision: providerRowAfter.authRevision,
            accountIdentitySha256: null,
            accountIdentityAssurance: "unverified",
            lastVerifiedAt: now,
          } : {
            authState: restoredLegacyAuthState,
          }),
          manualAuthPid: null,
          manualAuthProcessStartIdentity: null,
          manualAuthBootIdentity: null,
          manualAuthGeneration: null,
          manualAuthProvider: null,
          updatedAt: now,
        }).where(and(
          eq(reviewBrowserProfiles.id, current.id),
          eq(reviewBrowserProfiles.generation, current.generation),
        )).run();
        if (updatedProfile.changes !== 1) {
          throw new Error("Reviewer browser profile generation changed concurrently during provider authentication completion.");
        }
        return fromProviderAuthRow(providerRowAfter);
      })();
    },
    recordProviderAccountIdentity(input) {
      assertId(input.profileId);
      const normProvider = input.provider.trim().toLowerCase();
      if (!normProvider) throw new Error("Provider name is required.");
      const now = new Date().toISOString();
      const sha = input.assurance === "verified" && input.accountIdentitySha256?.trim()
        ? input.accountIdentitySha256.trim()
        : null;
      const assurance = sha ? "verified" : "unverified";
      return database.sqlite.transaction(() => {
        const current = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, input.profileId)).get();
        if (!current || (input.expectedBrowserGeneration !== undefined && current.generation !== input.expectedBrowserGeneration)) {
          throw new Error("Reviewer browser profile generation changed concurrently during provider account identity recording.");
        }
        const existingProviderRow = database.db.select().from(reviewBrowserProviderAuth)
          .where(and(eq(reviewBrowserProviderAuth.profileId, input.profileId), eq(reviewBrowserProviderAuth.provider, normProvider)))
          .get();
        if (!existingProviderRow || existingProviderRow.authRevision !== input.expectedProviderAuthRevision) {
          throw new Error("Provider authRevision changed concurrently during provider account identity recording.");
        }
        const updatedProvider = database.db.update(reviewBrowserProviderAuth).set({
          accountIdentitySha256: sha,
          accountIdentityAssurance: assurance,
          updatedAt: now,
        }).where(and(
          eq(reviewBrowserProviderAuth.profileId, input.profileId),
          eq(reviewBrowserProviderAuth.provider, normProvider),
          eq(reviewBrowserProviderAuth.authRevision, input.expectedProviderAuthRevision),
        )).run();
        if (updatedProvider.changes !== 1) {
          throw new Error("Provider account identity recording lost its compare-and-swap.");
        }
        if (normProvider === "chatgpt") {
          database.db.update(reviewBrowserProfiles).set({
            accountIdentitySha256: sha,
            accountIdentityAssurance: assurance,
            updatedAt: now,
          }).where(and(
            eq(reviewBrowserProfiles.id, current.id),
            eq(reviewBrowserProfiles.generation, current.generation),
          )).run();
        }
        return fromProviderAuthRow(
          database.db.select().from(reviewBrowserProviderAuth)
            .where(and(eq(reviewBrowserProviderAuth.profileId, input.profileId), eq(reviewBrowserProviderAuth.provider, normProvider)))
            .get()!,
        );
      })();
    },
    upsertProviderAuth(input) {
      assertId(input.profileId);
      const normProvider = input.provider.trim().toLowerCase();
      if (!normProvider) throw new Error("Provider name is required.");
      const now = new Date().toISOString();
      const existing = database.db.select().from(reviewBrowserProviderAuth)
        .where(and(eq(reviewBrowserProviderAuth.profileId, input.profileId), eq(reviewBrowserProviderAuth.provider, normProvider)))
        .get();
      if (
        input.expectedProviderAuthRevision !== undefined
        && (existing?.authRevision ?? 0) !== input.expectedProviderAuthRevision
      ) {
        throw new Error(
          `Provider authRevision mismatch for (${input.profileId}, ${normProvider}): expected ${input.expectedProviderAuthRevision}, actual ${existing?.authRevision ?? 0}.`,
        );
      }
      const nextRevision = existing
        ? (input.incrementRevision ? existing.authRevision + 1 : existing.authRevision)
        : 1;
      syncProviderAuth({
        profileId: input.profileId,
        provider: normProvider,
        authState: input.authState,
        authRevision: nextRevision,
        accountIdentitySha256: input.accountIdentitySha256,
        accountIdentityAssurance: input.accountIdentityAssurance,
        lastVerifiedAt: input.verified ? now : (existing?.lastVerifiedAt ?? null),
        now,
      });
      if (normProvider === "chatgpt") {
        // Mirror ChatGPT authState/lastVerifiedAt onto legacy profile columns for
        // backward-compatible ChatGPT readers without altering physical browser status
        // or touching any other provider's auth row.
        const currentProfile = database.db.select().from(reviewBrowserProfiles)
          .where(eq(reviewBrowserProfiles.id, input.profileId)).get();
        if (currentProfile && !["manual_auth_in_progress", "handoff_pending"].includes(currentProfile.authState)) {
          database.db.update(reviewBrowserProfiles).set({
            authState: input.authState,
            ...(input.verified ? { lastVerifiedAt: now } : {}),
            updatedAt: now,
          }).where(eq(reviewBrowserProfiles.id, input.profileId)).run();
        }
      }
      const updated = database.db.select().from(reviewBrowserProviderAuth)
        .where(and(eq(reviewBrowserProviderAuth.profileId, input.profileId), eq(reviewBrowserProviderAuth.provider, normProvider)))
        .get()!;
      return fromProviderAuthRow(updated);
    },
    async profileDirectory(profileId) {
      assertId(profileId);
      const profile = this.get(profileId);
      if (!profile) throw new Error("Reviewer browser profile is not registered.");
      await ensurePrivateDirectory(profileRoot);
      const directory = join(profileRoot, profileId);
      await ensurePrivateDirectory(directory);
      if (dirname(resolve(directory)) !== resolve(profileRoot)) throw new Error("Reviewer browser profile path escaped its private profile root.");
      return directory;
    },
    transition(input) {
      const current = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, input.profileId)).get();
      if (!current || current.generation !== input.expectedGeneration) throw new Error("Reviewer browser profile generation changed concurrently.");
      const generation = input.status === "starting" ? current.generation + 1 : current.generation;
      const now = new Date().toISOString();
      const updated = database.db.update(reviewBrowserProfiles).set({
        status: input.status,
        authState: input.authState ?? current.authState,
        mode: input.mode ?? current.mode,
        generation,
        browserReadyAt: input.browserReady ? now : current.browserReadyAt,
        lastVerifiedAt: input.verified ? now : current.lastVerifiedAt,
        ...(input.browserLaunch ? {
          browserProduct: input.browserLaunch.product,
          remoteDebuggingEnabled: input.browserLaunch.remoteDebuggingEnabled,
          browserLaunchDiagnostic: input.browserLaunch.diagnostic ?? null,
        } : {}),
        ...(input.clearManualAuthOwner ? {
          manualAuthPid: null,
          manualAuthProcessStartIdentity: null,
          manualAuthBootIdentity: null,
          manualAuthGeneration: null,
          manualAuthProvider: input.manualAuthProvider !== undefined ? input.manualAuthProvider : null,
        } : input.manualAuthOwner ? {
          manualAuthPid: input.manualAuthOwner.pid,
          manualAuthProcessStartIdentity: input.manualAuthOwner.processStartIdentity ?? null,
          manualAuthBootIdentity: input.manualAuthOwner.bootIdentity ?? null,
          manualAuthGeneration: input.manualAuthOwner.generation,
          ...(input.manualAuthOwner.provider !== undefined
            ? { manualAuthProvider: input.manualAuthOwner.provider }
            : input.manualAuthProvider !== undefined
              ? { manualAuthProvider: input.manualAuthProvider }
              : {}),
        } : input.manualAuthProvider !== undefined ? {
          manualAuthProvider: input.manualAuthProvider,
        } : {}),
        updatedAt: now,
      }).where(and(eq(reviewBrowserProfiles.id, current.id), eq(reviewBrowserProfiles.generation, current.generation))).run();
      if (updated.changes !== 1) throw new Error("Reviewer browser profile transition lost its compare-and-swap.");
      const nextProfile = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, current.id)).get()!;
      // Only mirror legacy ChatGPT provider auth on explicit non-handoff auth transitions
      // (physical manual-auth handoff states belong to the physical browser, not ChatGPT).
      const isPhysicalHandoffState = input.authState === "manual_auth_in_progress" || input.authState === "handoff_pending";
      if ((input.authState !== undefined && !isPhysicalHandoffState) || input.verified) {
        syncProviderAuth({
          profileId: current.id,
          provider: "chatgpt",
          authState: nextProfile.authState as ReviewerBrowserAuthState,
          authRevision: nextProfile.authRevision,
          lastVerifiedAt: nextProfile.lastVerifiedAt,
          now,
        });
      }
      return fromRow(nextProfile);
    },
    completeAuthentication(input) {
      const requestedProvider = input.provider?.trim().toLowerCase() || "chatgpt";
      if (requestedProvider !== "chatgpt") {
        throw new Error(
          `completeAuthentication is a ChatGPT-only compatibility wrapper (got provider="${requestedProvider}"); use completeProviderAuthentication for multi-provider authentication.`,
        );
      }
      this.completeProviderAuthentication({
        profileId: input.profileId,
        provider: "chatgpt",
        expectedBrowserGeneration: input.expectedGeneration,
      });
      return fromRow(database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, input.profileId)).get()!);
    },
    recordAccountIdentity(input) {
      const requestedProvider = input.provider?.trim().toLowerCase() || "chatgpt";
      if (requestedProvider !== "chatgpt") {
        throw new Error(
          `recordAccountIdentity is a ChatGPT-only compatibility wrapper (got provider="${requestedProvider}"); use recordProviderAccountIdentity for multi-provider account identity.`,
        );
      }
      // Ensure the ChatGPT provider-auth row exists with matching revision (for raw SQLite test fixtures)
      const current = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, input.profileId)).get();
      if (!current || current.generation !== input.expectedGeneration || current.authRevision !== input.expectedAuthRevision) {
        throw new Error("Reviewer browser profile generation or authRevision changed concurrently during account identity recording.");
      }
      const existingProviderRow = database.db.select().from(reviewBrowserProviderAuth)
        .where(and(eq(reviewBrowserProviderAuth.profileId, input.profileId), eq(reviewBrowserProviderAuth.provider, "chatgpt")))
        .get();
      if (!existingProviderRow) {
        const now = new Date().toISOString();
        syncProviderAuth({
          profileId: current.id,
          provider: "chatgpt",
          authState: current.authState as ReviewerBrowserAuthState,
          authRevision: current.authRevision,
          accountIdentitySha256: current.accountIdentitySha256,
          accountIdentityAssurance: current.accountIdentityAssurance === "verified" ? "verified" : "unverified",
          lastVerifiedAt: current.lastVerifiedAt,
          now,
        });
      }
      this.recordProviderAccountIdentity({
        profileId: input.profileId,
        provider: "chatgpt",
        expectedBrowserGeneration: input.expectedGeneration,
        expectedProviderAuthRevision: input.expectedAuthRevision,
        accountIdentitySha256: input.accountIdentitySha256,
        assurance: input.assurance,
      });
      return fromRow(database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, input.profileId)).get()!);
    },
  };
}
