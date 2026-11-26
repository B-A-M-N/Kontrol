/**
 * Single-flight, policy-revalidated outbound ACP webhook delivery outbox.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import { agentWebhookQueue, type AgentWebhookQueueRow } from "../../db/schema.js";
import { validateWebhookUrl, type WebhookPolicy } from "../../webhook-policy.js";

export function createWebhookOutbox(database: DatabaseHandle, webhookPolicy?: WebhookPolicy) {
  const policy: WebhookPolicy = webhookPolicy ?? { enabled: false, allowedHosts: [] };
  const workerId = `webhook_worker_${randomUUID()}`;
  let webhookTimer: ReturnType<typeof setInterval> | undefined;
  let webhookRun: Promise<number> | undefined;

  async function processWebhooksOnce(): Promise<number> {
    const now = new Date().toISOString();
    database.sqlite.prepare(`
      update agent_webhook_queue
         set status = 'pending', claimed_by = null, claim_expires_at = null
       where status = 'processing' and claim_expires_at <= ?
    `).run(now);

    let delivered = 0;
    for (let index = 0; index < 10; index += 1) {
      const item = database.sqlite.transaction(() => {
        const candidate = database.sqlite.prepare(`
          select * from agent_webhook_queue
           where status = 'pending'
             and (next_retry_at is null or next_retry_at <= ?)
           order by created_at asc
           limit 1
        `).get(now) as AgentWebhookQueueRow | undefined;
        if (!candidate) return undefined;
        const claimUntil = new Date(Date.now() + 60_000).toISOString();
        const claimed = database.sqlite.prepare(`
          update agent_webhook_queue
             set status = 'processing', claimed_by = ?, claim_expires_at = ?
           where id = ? and status = 'pending'
        `).run(workerId, claimUntil, candidate.id);
        return claimed.changes === 1
          ? { ...candidate, status: "processing", claimedBy: workerId, claimExpiresAt: claimUntil }
          : undefined;
      })();
      if (!item) break;

      const raw = item as unknown as Record<string, unknown>;
      const targetUrl = (raw.target_url ?? raw.targetUrl ?? "") as string;
      if (!targetUrl) {
        throw new Error(`webhook queue row ${item.id} has no target_url`);
      }
      const retryCount = Number(raw.retry_count ?? raw.retryCount ?? 0);
      const maxRetries = Number(raw.max_retries ?? raw.maxRetries ?? 3);

      const policyError = validateWebhookUrl(targetUrl, policy);
      if (policyError) {
        database.db
          .update(agentWebhookQueue)
          .set({ status: "failed", lastError: `blocked_policy: ${policyError}`, claimedBy: null, claimExpiresAt: null })
          .where(and(eq(agentWebhookQueue.id, item.id), eq(agentWebhookQueue.status, "processing"), eq(agentWebhookQueue.claimedBy, workerId)))
          .run();
        continue;
      }

      try {
        const response = await fetch(targetUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: (raw.payload_json ?? item.payloadJson) as string,
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });

        if (response.status >= 300 && response.status < 400) {
          throw new Error(`webhook redirects are not permitted by delivery policy (HTTP ${response.status})`);
        }
        if (response.ok) {
          database.db
            .update(agentWebhookQueue)
            .set({ status: "delivered", claimedBy: null, claimExpiresAt: null })
            .where(and(eq(agentWebhookQueue.id, item.id), eq(agentWebhookQueue.status, "processing"), eq(agentWebhookQueue.claimedBy, workerId)))
            .run();
          delivered++;
        } else {
          throw new Error(`HTTP ${response.status}`);
        }
      } catch (error) {
        const nextRetryCount = retryCount + 1;
        let nextRetryAt: string | null = null;
        let finalStatus: "pending" | "failed" = "pending";
        const lastError = error instanceof Error ? error.message : String(error);

        if (nextRetryCount >= maxRetries) {
          finalStatus = "failed";
        } else {
          const delay = Math.pow(2, nextRetryCount) * 5_000;
          nextRetryAt = new Date(Date.now() + delay).toISOString();
        }

        database.db
          .update(agentWebhookQueue)
          .set({ retryCount: nextRetryCount, lastError, status: finalStatus, nextRetryAt, claimedBy: null, claimExpiresAt: null })
          .where(and(eq(agentWebhookQueue.id, item.id), eq(agentWebhookQueue.status, "processing"), eq(agentWebhookQueue.claimedBy, workerId)))
          .run();
      }
    }

    const retentionCutoff = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
    database.sqlite.prepare(`
      delete from agent_webhook_queue
       where status in ('delivered', 'failed') and created_at < ?
    `).run(retentionCutoff);

    return delivered;
  }

  function processWebhooks(): Promise<number> {
    if (webhookRun) return webhookRun;
    const run = processWebhooksOnce();
    let trackedRun!: Promise<number>;
    trackedRun = run.finally(() => {
      if (webhookRun === trackedRun) webhookRun = undefined;
    });
    webhookRun = trackedRun;
    return trackedRun;
  }

  if (policy.enabled) {
    webhookTimer = setInterval(() => {
      processWebhooks().catch((error) => {
        console.error(`[kontrol] webhook maintenance failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, 10_000);
  }

  function enqueueWebhook(runId: string, targetUrl: string, payload: unknown): void {
    const now = new Date().toISOString();
    database.db
      .insert(agentWebhookQueue)
      .values({
        id: `wh_${randomUUID()}`,
        runId,
        targetUrl,
        payloadJson: JSON.stringify(payload),
        status: "pending",
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        claimedBy: null,
        claimExpiresAt: null,
        createdAt: now,
        nextRetryAt: now,
      })
      .run();
  }

  async function drain(): Promise<void> {
    if (webhookTimer) clearInterval(webhookTimer);
    await webhookRun;
  }

  function close(): void {
    if (webhookTimer) clearInterval(webhookTimer);
  }

  return {
    enqueueWebhook,
    processWebhooks,
    drain,
    close,
  };
}
