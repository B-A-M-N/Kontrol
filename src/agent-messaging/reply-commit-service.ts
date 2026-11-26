/**
 * Canonical Consultation Reply Commit Service (K-WAKE-R4-002, K-WAKE-R4-024).
 *
 * Single transport-independent authority for committing a reviewer's reply to
 * an agent consultation message. Both interactive/browser `resolve_agent_message`
 * and external-invocation `resolve_consultation` delegate here so BOTH paths
 * atomically commit:
 *   1. Canonical reply (`agentMessages.acceptReply`)
 *   2. `agent.message.reply_accepted` event (deferred publish until after commit)
 *   3. `agent.reply.ready` durable delivery outbox admission (so the waiting
 *      worker actually receives the reply and resumes)
 *   4. Optional caller-supplied `onBeforeCommit` transaction hook (delivery
 *      settlement receipt or invocation settlement + receipt)
 */
import type { DatabaseHandle } from "../db/client.js";
import type { AgentMessage, AgentMessageManager, AgentMessageReply } from "../agent-messages.js";
import type { AgentRegistryManager } from "../acp-registry.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { EventStore, EventStoreEvent } from "../event-log.js";

export interface CommitConsultationReplyDeps {
  db?: DatabaseHandle;
  agentMessages: AgentMessageManager;
  agentRegistry?: AgentRegistryManager;
  eventStore?: EventStore;
  dispatchOutbox?: DispatchOutbox;
}

export interface CommitConsultationReplyInput {
  messageId: string;
  workSessionId: string;
  body: string;
  reviewerPrincipalId: string;
  /** Runs inside the same SQLite transaction after reply + outbox admission. */
  onBeforeCommit?: (ctx: {
    message: AgentMessage;
    reply: AgentMessageReply;
    created: boolean;
  }) => void;
}

export type CommitConsultationReplyResult =
  | {
      ok: true;
      message: AgentMessage;
      reply: AgentMessageReply;
      created: boolean;
      outboxEnqueued: boolean;
    }
  | {
      ok: false;
      code: "message_not_found" | "empty_reply";
      message: string;
    };

export function commitCanonicalConsultationReply(
  deps: CommitConsultationReplyDeps,
  input: CommitConsultationReplyInput,
): CommitConsultationReplyResult {
  if (!input.body || !input.body.trim()) {
    return {
      ok: false,
      code: "empty_reply",
      message: "Consultation reply must not be empty or whitespace-only.",
    };
  }
  const existing = deps.agentMessages.get(input.messageId);
  if (!existing || existing.workSessionId !== input.workSessionId) {
    return {
      ok: false,
      code: "message_not_found",
      message: `Agent message ${input.messageId} not found for work session ${input.workSessionId}.`,
    };
  }

  let deferredEvent: EventStoreEvent | undefined;
  const runTx = () => {
    const acceptedResult = deps.agentMessages.acceptReply({
      messageId: input.messageId,
      workSessionId: input.workSessionId,
      body: input.body,
      reviewerPrincipalId: input.reviewerPrincipalId,
    });
    const accepted = acceptedResult.reply;
    const currentAttempt = existing.runId && deps.agentRegistry
      ? deps.agentRegistry.getLatestDispatchAttemptForRun(existing.runId)
      : undefined;
    const destinationAgent = currentAttempt?.agentId && deps.agentRegistry
      ? deps.agentRegistry.listAlive().find((agent) => agent.id === currentAttempt.agentId)
      : undefined;
    if (acceptedResult.created && deps.eventStore) {
      deferredEvent = deps.eventStore.appendEvent({
        type: "agent.message.reply_accepted",
        sessionId: input.workSessionId,
        payload: {
          messageId: input.messageId,
          replyId: accepted.id,
          replyRevision: accepted.replyRevision,
          status: accepted.status,
          replyBody: accepted.body,
          deliveryAttemptNumber: currentAttempt?.attemptNumber,
          destinationAgentId: currentAttempt?.agentId,
          destinationAgentName: destinationAgent?.name,
          replyToKind: existing.kind,
        },
      }, { publish: false });
    }
    let outboxEnqueued = false;
    if (deps.dispatchOutbox) {
      deps.dispatchOutbox.enqueue({
        eventType: "agent.reply.ready",
        aggregateId: accepted.id,
        aggregateRevision: accepted.replyRevision,
        payload: {
          replyId: accepted.id,
          messageId: input.messageId,
          workSessionId: input.workSessionId,
        },
      });
      outboxEnqueued = true;
    }
    input.onBeforeCommit?.({
      message: existing,
      reply: accepted,
      created: acceptedResult.created,
    });
    return {
      ok: true as const,
      message: existing,
      reply: accepted,
      created: acceptedResult.created,
      outboxEnqueued,
    };
  };

  const committed = deps.db ? deps.db.sqlite.transaction(runTx)() : runTx();
  if (deferredEvent && deps.eventStore) {
    deps.eventStore.publishEvents([deferredEvent]);
  }
  return committed;
}
