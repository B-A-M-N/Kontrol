/**
 * Owner-authorized workspace default review presets for enforced client work (P0-1 #2).
 *
 * A client may request a preset by name (e.g. `default`) when starting a
 * review-bound session, but ONLY an authenticated owner/reviewer can create or
 * modify presets. Clients can never grant themselves reviewer authority or
 * override the destination principal.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { workspaceReviewPresets, type WorkspaceReviewPresetRow } from "../db/schema.js";
import { resolveWorkspaceProjectIdForSession } from "../webui/review-context-resolver.js";
import type { ReviewTargetKind, WorkspaceReviewPreset } from "./types.js";

function rowToPreset(row: WorkspaceReviewPresetRow): WorkspaceReviewPreset {
  return {
    id: row.id,
    workspaceProjectId: row.workspaceProjectId,
    workspaceSessionId: row.workspaceSessionId ?? undefined,
    presetName: row.presetName,
    reviewTarget: row.reviewTarget as ReviewTargetKind,
    deliveryTransport: row.deliveryTransport as WorkspaceReviewPreset["deliveryTransport"],
    webuiProvider: row.webuiProvider ?? undefined,
    webuiProjectBindingId: row.webuiProjectBindingId ?? undefined,
    webuiProjectBindingRevision: row.webuiProjectBindingRevision ?? undefined,
    browserProfileId: row.browserProfileId ?? undefined,
    conversationMode: row.conversationMode ?? undefined,
    settlementMode: (row.settlementMode as WorkspaceReviewPreset["settlementMode"]) ?? undefined,
    maxReviewRounds: row.maxReviewRounds,
    ownerPrincipalId: row.ownerPrincipalId,
    ownerContextId: row.ownerContextId ?? undefined,
    status: row.status as "active" | "disabled",
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface UpsertWorkspaceReviewPresetInput {
  workspaceSessionId: string;
  presetName?: string;
  reviewTarget: ReviewTargetKind;
  deliveryTransport: "native_cdp" | "mcp_app" | "manual";
  webuiProvider?: string;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  browserProfileId?: string;
  conversationMode?: string;
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  maxReviewRounds?: number;
  ownerPrincipalId: string;
  ownerContextId?: string;
  status?: "active" | "disabled";
  expectedRevision?: number;
}

export function createWorkspaceReviewPresetStore(db: DatabaseHandle) {
  function upsertPreset(input: UpsertWorkspaceReviewPresetInput):
    | { ok: true; preset: WorkspaceReviewPreset }
    | { ok: false; code: string; message: string } {
    const projectRes = resolveWorkspaceProjectIdForSession(db, input.workspaceSessionId);
    if (!projectRes.ok) {
      return { ok: false, code: projectRes.code, message: projectRes.message };
    }
    const workspaceProjectId = projectRes.workspaceProjectId;
    const presetName = (input.presetName?.trim() || "default").toLowerCase();
    const now = new Date().toISOString();

    return db.sqlite.transaction(() => {
      const existing = db.db.select().from(workspaceReviewPresets)
        .where(and(
          eq(workspaceReviewPresets.workspaceProjectId, workspaceProjectId),
          eq(workspaceReviewPresets.presetName, presetName),
        ))
        .get();

      if (existing) {
        if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
          return {
            ok: false as const,
            code: "preset_revision_conflict",
            message: `Workspace review preset "${presetName}" revision conflict (expected ${input.expectedRevision}, current ${existing.revision}).`,
          };
        }
        const nextRev = existing.revision + 1;
        db.db.update(workspaceReviewPresets)
          .set({
            workspaceSessionId: input.workspaceSessionId,
            reviewTarget: input.reviewTarget,
            deliveryTransport: input.deliveryTransport,
            webuiProvider: input.webuiProvider ?? null,
            webuiProjectBindingId: input.webuiProjectBindingId ?? null,
            webuiProjectBindingRevision: input.webuiProjectBindingRevision ?? null,
            browserProfileId: input.browserProfileId ?? null,
            conversationMode: input.conversationMode ?? null,
            settlementMode: input.settlementMode ?? null,
            maxReviewRounds: input.maxReviewRounds ?? existing.maxReviewRounds,
            ownerPrincipalId: input.ownerPrincipalId,
            ownerContextId: input.ownerContextId ?? null,
            status: input.status ?? "active",
            revision: nextRev,
            updatedAt: now,
          })
          .where(and(
            eq(workspaceReviewPresets.id, existing.id),
            eq(workspaceReviewPresets.revision, existing.revision),
          ))
          .run();
        const fresh = db.db.select().from(workspaceReviewPresets)
          .where(eq(workspaceReviewPresets.id, existing.id))
          .get()!;
        return { ok: true as const, preset: rowToPreset(fresh) };
      }

      if (input.expectedRevision !== undefined) {
        return {
          ok: false as const,
          code: "preset_not_found",
          message: `Workspace review preset "${presetName}" does not exist (expectedRevision=${input.expectedRevision}).`,
        };
      }

      const id = `wrp_${randomUUID()}`;
      db.db.insert(workspaceReviewPresets).values({
        id,
        workspaceProjectId,
        workspaceSessionId: input.workspaceSessionId,
        presetName,
        reviewTarget: input.reviewTarget,
        deliveryTransport: input.deliveryTransport,
        webuiProvider: input.webuiProvider ?? null,
        webuiProjectBindingId: input.webuiProjectBindingId ?? null,
        webuiProjectBindingRevision: input.webuiProjectBindingRevision ?? null,
        browserProfileId: input.browserProfileId ?? null,
        conversationMode: input.conversationMode ?? null,
        settlementMode: input.settlementMode ?? null,
        maxReviewRounds: input.maxReviewRounds ?? 3,
        ownerPrincipalId: input.ownerPrincipalId,
        ownerContextId: input.ownerContextId ?? null,
        status: input.status ?? "active",
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }).run();
      const fresh = db.db.select().from(workspaceReviewPresets)
        .where(eq(workspaceReviewPresets.id, id))
        .get()!;
      return { ok: true as const, preset: rowToPreset(fresh) };
    }).immediate();
  }

  function getPresetForWorkspace(workspaceSessionId: string, presetName = "default"): WorkspaceReviewPreset | undefined {
    const projectRes = resolveWorkspaceProjectIdForSession(db, workspaceSessionId);
    if (!projectRes.ok) return undefined;
    const row = db.db.select().from(workspaceReviewPresets)
      .where(and(
        eq(workspaceReviewPresets.workspaceProjectId, projectRes.workspaceProjectId),
        eq(workspaceReviewPresets.presetName, presetName.trim().toLowerCase() || "default"),
      ))
      .get();
    return row ? rowToPreset(row) : undefined;
  }

  function getById(id: string): WorkspaceReviewPreset | undefined {
    const row = db.db.select().from(workspaceReviewPresets)
      .where(eq(workspaceReviewPresets.id, id))
      .get();
    return row ? rowToPreset(row) : undefined;
  }

  return {
    upsertPreset,
    getPresetForWorkspace,
    getById,
  };
}

export type WorkspaceReviewPresetStore = ReturnType<typeof createWorkspaceReviewPresetStore>;
