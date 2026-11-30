---
name: kontrol-operations
description: Runtime identity, health, capability discovery, qualification states, and diagnostics for Kontrol. Use when checking whether Kontrol is connected, ready, available, or qualified, or when diagnosing tool-catalog staleness and degraded capability.
version: 0.1.0
---

# Kontrol Operations

Kontrol exposes runtime health and capability through structured projections. For ordinary status questions, read those projections — never inspect SQLite, parse process logs, or run shell commands against the runtime state directory.

## The four states (do not conflate them)

| State | Meaning | Failure class |
|---|---|---|
| **Connected** | The MCP transport accepts authenticated calls | transport/session problem |
| **Ready** | The relevant runtime dependencies are serviceable (`/healthz` liveness, `/core-readyz` core serviceability, `/readyz` adds operational dependencies) | dependency problem |
| **Available** | The requested capability is exposed and executable in the current tool catalog and role | authorization/catalog problem |
| **Qualified** | Current evidence proves the capability on the exact applicable generation | evidence/qualification gap |

Each state can hold alone. A connected transport does not prove readiness; an exposed tool is not a qualified capability; qualified evidence from an earlier build does not qualify the current generation.

## Capability discovery (authoritative sources)

- `open_workspace` returns `toolSurface` (version + required structured inspection tools) and workspace `capabilities` in its result. If your client catalog omits a required inspection tool, the surface is stale: refresh or initialize a fresh MCP connection. Until then continue with available bounded structured tools.
- The live `tools/list` catalog is the authority for what is callable in this connection. A skill describing a capability is never evidence that the corresponding tools are present; always check the catalog.
- Authenticated diagnostics expose pending/rejected parity as machine-readable degradation rather than hiding it.

## Qualification vs availability

Receipts bind to an exact build identity. A qualification receipt recorded against an earlier serving build does not qualify the current one — expect "stale" receipts after a build replacement and report that distinction instead of claiming current qualification from old evidence. Operational qualification (live end-to-end receipts) is separate from source verification and from package verification; never merge them in a status claim.

## Catalog staleness

The server sends bounded list-changed notifications after initialize and when a GET SSE stream is established. Clients without the extension remain visibly unqualified. When tool calls fail with unknown-tool errors after a server update, the client catalog is stale: perform a fresh MCP initialize rather than retrying the same call.

## Boundaries

- Diagnostics surfaces that expose build, session, or workflow details require the appropriate authenticated boundary; unauthenticated liveness exposes boolean status only.
- Never claim a capability is available, qualified, or healthy without a current observation of the corresponding projection. "It worked earlier" is history, not status.
- Do not restart components to resolve an observation; restarts are operator actions and can invalidate current qualification evidence.

## When to Use This Skill

- Answering "is Kontrol up / ready / can it do X right now"
- Interpreting tool-surface version, stale catalogs, and unknown-tool errors
- Distinguishing connected, ready, available, and qualified in a status report
- Reporting degraded capability without overclaiming
