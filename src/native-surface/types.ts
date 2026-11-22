/**
 * Transport-independent Native TUI Surface Protocol for Kontrol.
 *
 * Adopts the semantic SurfaceAction / HostAction contract from
 * `acp-native-surface` (v0.3.1, schema/surface-action.schema.json) while
 * preserving Kontrol as the sole authority for ACP transport, PTYs,
 * workspace leases, durable event logs, review barriers, and approvals.
 */
import { z } from "zod/v4";

export const NATIVE_SURFACE_CAPABILITY = "io.kontrol.nativeSurface" as const;
export const NATIVE_SURFACE_PROTOCOL_VERSION = 1 as const;

export const NATIVE_SURFACE_ACTION_KINDS = Object.freeze([
  "session.lifecycle",
  "chat.append",
  "chat.close",
  "tool.upsert",
  "approval.open",
  "approval.close",
  "client.request",
  "client.request_resolved",
  "plan.replace",
  "status.update",
  "diagnostic.append",
  "error.append",
] as const);

export type NativeSurfaceActionKind = (typeof NATIVE_SURFACE_ACTION_KINDS)[number];

const NATIVE_SURFACE_ACTION_KIND_SET = new Set<string>(NATIVE_SURFACE_ACTION_KINDS);

export const NATIVE_SURFACE_HOST_ACTION_KINDS = Object.freeze([
  "tui.submit_prompt",
  "tui.select_permission",
  "tui.deny_permission",
  "tui.cancel_turn",
  "tui.change_mode",
  "tui.change_config",
  "tui.switch_session",
  "tui.new_session",
  "tui.load_session",
  "tui.fork_session",
  "tui.resume_session",
  "tui.list_sessions",
  "tui.close_session",
  "tui.set_model",
] as const);

export type NativeSurfaceHostActionKind = (typeof NATIVE_SURFACE_HOST_ACTION_KINDS)[number];

/**
 * Validated client capability advertised via MCP `initialize`
 * `capabilities.extensions["io.kontrol.nativeSurface"]`.
 *
 * Never inferred from `clientPlatformHint` or `clientInfo.name`.
 */
export interface NativeSurfaceCapability {
  version: typeof NATIVE_SURFACE_PROTOCOL_VERSION;
  actions: readonly NativeSurfaceActionKind[];
}

/**
 * Top-level fields strictly conform to `acp-native-surface`
 * `schema/surface-action.schema.json` (`additionalProperties: false`).
 * Kontrol-authoritative correlation IDs (`workSessionId`, `runId`,
 * `approvalId`, `authority`) travel inside `payload`.
 */
export interface NativeSurfaceAction {
  action: NativeSurfaceActionKind;
  agent: string;
  session_id: string | null;
  payload: Record<string, unknown>;
  seq: number;
  at: string;
}

export interface NativeSurfaceHostAction {
  action: NativeSurfaceHostActionKind;
  session_id?: string | null;
  payload: Record<string, unknown>;
}

export const nativeSurfaceActionSchema = z.object({
  action: z.enum(NATIVE_SURFACE_ACTION_KINDS),
  agent: z.string(),
  session_id: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  seq: z.number().int().min(1),
  at: z.string(),
});

/**
 * Parse and validate an explicit `io.kontrol.nativeSurface` extension from
 * MCP client capabilities. Returns `undefined` when absent or unsupported.
 */
export function parseNativeSurfaceCapability(
  clientCapabilities?: { extensions?: Record<string, unknown> },
): NativeSurfaceCapability | undefined {
  const raw = clientCapabilities?.extensions?.[NATIVE_SURFACE_CAPABILITY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== NATIVE_SURFACE_PROTOCOL_VERSION) {
    return undefined;
  }
  if (record.actions === undefined) {
    return {
      version: NATIVE_SURFACE_PROTOCOL_VERSION,
      actions: NATIVE_SURFACE_ACTION_KINDS,
    };
  }
  if (!Array.isArray(record.actions)) {
    return undefined;
  }
  const seen = new Set<NativeSurfaceActionKind>();
  const actions: NativeSurfaceActionKind[] = [];
  for (const item of record.actions) {
    if (typeof item === "string" && NATIVE_SURFACE_ACTION_KIND_SET.has(item)) {
      const kind = item as NativeSurfaceActionKind;
      if (!seen.has(kind)) {
        seen.add(kind);
        actions.push(kind);
      }
    }
  }
  return {
    version: NATIVE_SURFACE_PROTOCOL_VERSION,
    actions: Object.freeze(actions),
  };
}
