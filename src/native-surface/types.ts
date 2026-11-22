/**
 * Transport-independent Native TUI Surface Protocol for Kontrol.
 *
 * Adopts the exact `acp-native-surface` v2 `SurfaceAction` schema
 * (`schema/surface-action.schema.json`) and v3 `HostAction` schema
 * (`schema/host-action.schema.json`) plus explicitly namespaced Kontrol
 * extensions (`kontrol.approval.present`, `kontrol.approval.acknowledge`,
 * `kontrol.review.feedback`), while preserving Kontrol as the sole authority
 * for ACP transport, PTYs, workspace leases, durable event logs, review
 * barriers, and approvals.
 */
import { z } from "zod/v4";

export const NATIVE_SURFACE_CAPABILITY = "io.kontrol.nativeSurface" as const;
export const NATIVE_SURFACE_PROTOCOL_VERSION = 1 as const;
export const SURFACE_ACTION_SCHEMA_VERSION = 2 as const;
export const HOST_ACTION_SCHEMA_VERSION = 3 as const;
export const NATIVE_SURFACE_DISPATCH_TOOL = "dispatch_native_surface_host_action" as const;

/** Full upstream `acp-native-surface` v2 `SurfaceAction` enum. */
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

/**
 * Subset of v2 `SurfaceAction` kinds genuinely emitted by Kontrol's projector.
 * Capability negotiation advertises and intersects ONLY implemented actions
 * (omitting unimplemented `client.request` / `client.request_resolved`).
 */
export const IMPLEMENTED_NATIVE_SURFACE_ACTION_KINDS = Object.freeze([
  "session.lifecycle",
  "chat.append",
  "chat.close",
  "tool.upsert",
  "approval.open",
  "approval.close",
  "plan.replace",
  "status.update",
  "diagnostic.append",
  "error.append",
] as const);

export type ImplementedNativeSurfaceActionKind = (typeof IMPLEMENTED_NATIVE_SURFACE_ACTION_KINDS)[number];

const IMPLEMENTED_SURFACE_ACTION_SET = new Set<string>(IMPLEMENTED_NATIVE_SURFACE_ACTION_KINDS);

/**
 * Inbound HostAction kinds genuinely implemented by Kontrol's
 * `dispatch_native_surface_host_action` entrypoint.
 *
 * Notice what is intentionally omitted:
 * - generic unsolicited `prompt` / `tui.submit_prompt` is NOT advertised in the
 *   default capability list because exact-session unsolicited prompt injection
 *   is not yet wired (`hostActionFeatures.prompt` advertises
 *   `{ messageReply: true, unsolicited: false }` and `kontrol.message.reply`
 *   is advertised for explicit clarification replies).
 * - `cancel` / `tui.cancel_turn`: must NOT silently destroy a durable work session.
 * - local-subprocess lifecycle actions (`new_session`, `fork_session`, `set_mode`, etc.).
 */
export const SUPPORTED_NATIVE_SURFACE_HOST_ACTION_KINDS = Object.freeze([
  "kontrol.message.reply",
  "respond",
  "tui.select_permission",
  "deny_permission",
  "tui.deny_permission",
  "cancel_permission",
  "tui.cancel_permission",
  "kontrol.approval.present",
  "kontrol.approval.acknowledge",
  "kontrol.reviewer.note",
  "kontrol.review.feedback",
] as const);

export type SupportedNativeSurfaceHostActionKind = (typeof SUPPORTED_NATIVE_SURFACE_HOST_ACTION_KINDS)[number];

const SUPPORTED_HOST_ACTION_SET = new Set<string>(SUPPORTED_NATIVE_SURFACE_HOST_ACTION_KINDS);

export type NativeSurfaceHostActionFeatures = {
  readonly prompt: {
    readonly messageReply: true;
    readonly unsolicited: false;
    readonly [key: string]: boolean;
  };
  readonly [key: string]: {
    readonly [key: string]: boolean;
  };
};

export const NATIVE_SURFACE_HOST_ACTION_FEATURES: NativeSurfaceHostActionFeatures = Object.freeze({
  prompt: Object.freeze({
    messageReply: true,
    unsolicited: false,
  }),
});

/**
 * Validated client capability advertised via MCP `initialize`
 * `capabilities.extensions["io.kontrol.nativeSurface"]`.
 *
 * Never inferred from `clientPlatformHint` or `clientInfo.name`.
 */
export interface NativeSurfaceCapability {
  version: typeof NATIVE_SURFACE_PROTOCOL_VERSION;
  surfaceActionSchemaVersion: typeof SURFACE_ACTION_SCHEMA_VERSION;
  hostActionSchemaVersion: typeof HOST_ACTION_SCHEMA_VERSION;
  surfaceActions: readonly ImplementedNativeSurfaceActionKind[];
  hostActions: readonly SupportedNativeSurfaceHostActionKind[];
  hostActionFeatures: NativeSurfaceHostActionFeatures;
  /** Compatibility alias equal to `surfaceActions`. */
  actions: readonly ImplementedNativeSurfaceActionKind[];
}

/**
 * Server capability advertisement exposed in MCP `initialize`
 * `capabilities.extensions["io.kontrol.nativeSurface"]`.
 */
export function serverNativeSurfaceCapabilityAdvertisement(): {
  [key: string]: string | number | boolean | string[] | NativeSurfaceHostActionFeatures;
} {
  return {
    version: NATIVE_SURFACE_PROTOCOL_VERSION,
    surfaceActionSchemaVersion: SURFACE_ACTION_SCHEMA_VERSION,
    hostActionSchemaVersion: HOST_ACTION_SCHEMA_VERSION,
    surfaceActions: [...IMPLEMENTED_NATIVE_SURFACE_ACTION_KINDS],
    hostActions: [...SUPPORTED_NATIVE_SURFACE_HOST_ACTION_KINDS],
    hostActionFeatures: NATIVE_SURFACE_HOST_ACTION_FEATURES,
    dispatchTool: NATIVE_SURFACE_DISPATCH_TOOL,
    authority: "kontrol",
  };
}

/**
 * Exact upstream `acp-native-surface` v2 `SurfaceAction` schema:
 * - non-empty `agent`
 * - non-empty `session_id`
 * - `seq >= 0` integer
 * - ISO-8601 date-time `at`
 * - strict object (`additionalProperties: false`)
 */
export const nativeSurfaceActionSchema = z.object({
  action: z.enum(NATIVE_SURFACE_ACTION_KINDS),
  agent: z.string().min(1),
  session_id: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  seq: z.number().int().min(0),
  at: z.iso.datetime({ offset: true }),
}).strict();

export type NativeSurfaceAction = z.infer<typeof nativeSurfaceActionSchema>;

/**
 * Parse and validate an explicit `io.kontrol.nativeSurface` extension from
 * MCP client capabilities. Returns `undefined` when absent or unsupported.
 *
 * Accepts `surfaceActions` (preferred) or `actions` (compat alias), and
 * optional `hostActions`, intersecting each strictly against Kontrol's
 * genuinely implemented sets.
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
  if (
    record.surfaceActionSchemaVersion !== undefined
    && record.surfaceActionSchemaVersion !== SURFACE_ACTION_SCHEMA_VERSION
  ) {
    return undefined;
  }
  if (
    record.hostActionSchemaVersion !== undefined
    && record.hostActionSchemaVersion !== HOST_ACTION_SCHEMA_VERSION
  ) {
    return undefined;
  }

  const rawSurfaceActions = record.surfaceActions !== undefined ? record.surfaceActions : record.actions;
  let surfaceActions: readonly ImplementedNativeSurfaceActionKind[];
  if (rawSurfaceActions === undefined) {
    surfaceActions = IMPLEMENTED_NATIVE_SURFACE_ACTION_KINDS;
  } else if (Array.isArray(rawSurfaceActions)) {
    const seen = new Set<ImplementedNativeSurfaceActionKind>();
    const filtered: ImplementedNativeSurfaceActionKind[] = [];
    for (const item of rawSurfaceActions) {
      if (typeof item === "string" && IMPLEMENTED_SURFACE_ACTION_SET.has(item)) {
        const kind = item as ImplementedNativeSurfaceActionKind;
        if (!seen.has(kind)) {
          seen.add(kind);
          filtered.push(kind);
        }
      }
    }
    surfaceActions = Object.freeze(filtered);
  } else {
    return undefined;
  }

  let hostActions: readonly SupportedNativeSurfaceHostActionKind[];
  if (record.hostActions === undefined) {
    hostActions = SUPPORTED_NATIVE_SURFACE_HOST_ACTION_KINDS;
  } else if (Array.isArray(record.hostActions)) {
    const seen = new Set<SupportedNativeSurfaceHostActionKind>();
    const filtered: SupportedNativeSurfaceHostActionKind[] = [];
    for (const item of record.hostActions) {
      if (typeof item === "string" && SUPPORTED_HOST_ACTION_SET.has(item)) {
        const kind = item as SupportedNativeSurfaceHostActionKind;
        if (!seen.has(kind)) {
          seen.add(kind);
          filtered.push(kind);
        }
      }
    }
    hostActions = Object.freeze(filtered);
  } else {
    return undefined;
  }

  return {
    version: NATIVE_SURFACE_PROTOCOL_VERSION,
    surfaceActionSchemaVersion: SURFACE_ACTION_SCHEMA_VERSION,
    hostActionSchemaVersion: HOST_ACTION_SCHEMA_VERSION,
    surfaceActions,
    hostActions,
    hostActionFeatures: NATIVE_SURFACE_HOST_ACTION_FEATURES,
    actions: surfaceActions,
  };
}
