/**
 * K-REV-023: independent delivery fencing registry.
 *
 * Tracks each live HTTP response surface (SSE stream, streaming POST,
 * long-poll waiter) that carries session delivery, keyed by MCP session id.
 * Committed authority invalidation invokes forceTerminateSessionResponses
 * BEFORE transport.close() attempts: writers are restored, heartbeats
 * stopped, request controllers aborted, and the physical response destroyed —
 * so already-authorized delivery stops even when the SDK transport close
 * later rejects, throws, or never settles. forceDestroySessionSockets is the
 * last-resort wire cutoff after the close budget exhausts.
 *
 * Entries are bounded by concurrent HTTP requests; each entry is removed on
 * response close, so the registry cannot accumulate stale surfaces.
 */

import type { Request } from "express";
import type { ServerResponse } from "node:http";

export interface ActiveDeliverySurface {
  request: Request;
  response: ServerResponse;
  /** Aborts the request's downstream work (admission, waiters, execution). */
  abortRequest: () => void;
  /** Stops this surface's SSE heartbeat writer, if one is running. */
  stopHeartbeat: () => void;
  /** Restores the instrumented write/end writers before forced destruction. */
  readonly restoreWriters: () => void;
}

const activeDeliverySurfaces = new Map<string, Set<ActiveDeliverySurface>>();

const MAX_SURFACES_PER_SESSION = 128;

export function registerActiveDeliverySurface(sessionId: string, surface: ActiveDeliverySurface): () => void {
  let set = activeDeliverySurfaces.get(sessionId);
  if (!set) {
    set = new Set();
    activeDeliverySurfaces.set(sessionId, set);
  }
  if (set.size >= MAX_SURFACES_PER_SESSION) {
    // Bounded: refuse to track beyond the cap; the surface still functions,
    // it just cannot be force-terminated by session id. Concurrent surfaces
    // per session are already admission-bounded well below this.
    return () => {};
  }
  set.add(surface);
  return () => {
    const current = activeDeliverySurfaces.get(sessionId);
    if (!current) return;
    current.delete(surface);
    if (current.size === 0) activeDeliverySurfaces.delete(sessionId);
  };
}

/** Forced delivery termination for one session's live response surfaces. */
export function forceTerminateSessionResponses(sessionId: string): number {
  const set = activeDeliverySurfaces.get(sessionId);
  if (!set || set.size === 0) return 0;
  let terminated = 0;
  for (const surface of [...set]) {
    terminated++;
    try {
      surface.stopHeartbeat();
    } catch {
      /* already stopped */
    }
    try {
      surface.abortRequest();
    } catch {
      /* controller already aborted */
    }
    try {
      if (!surface.response.writableEnded || !surface.response.destroyed) {
        surface.restoreWriters();
        surface.response.destroy();
      }
    } catch {
      /* response already gone */
    }
  }
  activeDeliverySurfaces.delete(sessionId);
  return terminated;
}

/** Last-resort physical socket cutoff for a session's live requests. */
export function forceDestroySessionSockets(sessionId: string): number {
  const set = activeDeliverySurfaces.get(sessionId);
  if (!set || set.size === 0) return 0;
  let destroyed = 0;
  for (const surface of [...set]) {
    const socket = surface.request.socket;
    if (socket && !socket.destroyed) {
      destroyed++;
      socket.destroy();
    }
  }
  return destroyed;
}
