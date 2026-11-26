# Review Thread Authority

## Purpose

This directory owns durable reviewer-thread identity, explicit activation authority, and message lifecycle for bounded review loops.

## Ownership

The review workflow and handoff stores own submission and feedback authority. This subtree owns the persistent reviewer context associated with a route generation.

## Local Contracts

- There is one Kontrol reviewer thread per `(routeId, routeEpoch)`.
- Activation secrets are one-time, expiring, principal-scoped capabilities. Persist only SHA-256 hashes and consume grants transactionally.
- Reviewer authorization comes from the authenticated principal and server-issued MCP transport session. Caller-supplied conversation IDs and attribution headers are never authorization.
- A fresh transport session must present a valid one-time activation grant before it can retrieve packets or claim feedback authority; copying the original conversation ID does not transfer the binding.
- Host conversation IDs are correlation metadata; `hostBindingVerified` remains false without a trusted host adapter receipt.
- Thread messages are immutable per `(threadId, submissionId, reviewEpoch)` and distinguish activation wait, queued delivery, presentation, claim, and committed feedback.
- Clarification and blocker messages may enter the task-bound native-CDP conversation as advisory WebUI requests. They use the existing agent-message and reply stores; a reviewer reply settles the browser turn but never acts as a review verdict or permission grant.
- Browser dispatch leases are separate from logical review responsibility. Expired pre-dispatch attempts may be requeued; any attempt past the durable dispatch boundary remains uncertain or requires exact conversation reconciliation and is never resent automatically.
- An uncertain browser attempt can be requeued only by an authenticated reviewer bound to the active thread after explicitly confirming that the immutable prompt is absent. Persist a principal-bound resolution receipt and hash of the inspection note; if prompt acceptance is possible, preserve the fence and wait for authenticated feedback.
- The bounded reviewer packet is prepared and content-hashed with the submission transaction; a retry cannot replace an already-prepared packet.
- The implementing agent's provider-native session is independent of the reviewer thread and work-session IDs.
- Reviewer decisions travel through the existing MCP handoff tools; do not build a separate reviewer-facing UI or approval screen. Human approvals use the existing Approval Center.

## Work Guidance

Keep thread activation and reviewer claims fail-closed across route-epoch changes, pause/resume, release, and reviewer rebinding. Host message delivery is transport into the active WebUI context, not a reviewer UI surface. Browser-backed native-CDP routes support four explicit conversation modes (governed by `src/review-routing/defaults.ts` and `src/review-thread/conversation-policy.ts`):
- `persistent_project_thread` (default when a verified WebUI Project binding exists): creates exactly one fresh conversation inside the verified bound WebUI Project on the first round of a work session, atomically promotes and persists its exact `conversationUrl`/`conversationKey`/`conversationFingerprint` onto the durable `review_threads` row via CAS, reuses that same conversation and tab across `changes_requested` rounds, and releases only the local browser target handle on terminal `approve`/`reject` without deleting the remote conversation.
- `persistent_session_thread` (default on unbound persistent-thread-capable providers such as ChatGPT and Gemini): creates one fresh conversation on the first round and promotes it onto `review_threads` for reuse across subsequent `changes_requested` rounds of the same work session without requiring provider-native Project isolation.
- `isolated_review`: explicit per-delivery fresh ephemeral conversation (`fresh_ephemeral`) that binds to the attempt only and closes the transient browser target after feedback settles.
- `pinned_conversation`: reuses an explicitly human-selected pre-existing conversation; pinned conversations must never be inferred from historical thread binding.
In `persistent_project_thread` and Project-bound `isolated_review`, fresh conversation creation requires an exact verified browser profile, an exact verified WebUI Project binding, and a durable browser-turn attempt owning the creation (serialized per browser profile). Browser attempts track `deliveryPhase` (`idle` → `draft_prepared` → `submission_dispatched` → `submission_accepted` → `settled`) and `draftPresent` so expired `draft_prepared` leases fence as `blocked_browser` (`lease_expired_with_prepared_draft`) requiring explicit draft recovery (`resolvePreparedDraftForRetry`), while expired post-send leases fence as `uncertain` (`lease_expired_after_dispatch_boundary`).

## Verification

- `npm run test:review-thread`
- `node src/acp-stdio-duplex-integration.test.mjs`
- `npm run typecheck`

## Child DOX Index

| Path | Purpose |
|------|---------|
| `reviewer-job-store.ts` | Durable leases and lifecycle for browser-delivered review turns |
| `review-packet.ts` | Bounded, hashed submission packet projection |
| `thread-store.ts`, `host-adapter.ts` | Reviewer thread identity, activation, message lifecycle, and MCP Apps host delivery |
| `review-thread.test.ts`, `review-thread-mcp.test.ts` | Review thread store and MCP lifecycle checks |
