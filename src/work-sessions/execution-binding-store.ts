/**
 * Durable work-session worker execution affinity store (migration 164).
 *
 * Binds a Kontrol work session (and its entire review loop) to the exact
 * stable execution environment (agentId, harness/adapter, provider, model, and
 * stable runtime/provider generation). Ordinary continuations and agent replies
 * cannot overwrite or weaken this binding; only an explicitly committed handoff
 * may advance `bindingGeneration` to a new destination affinity.
 */
import type { DatabaseHandle } from "../db/client.js";
import {
  canonicalizeWorkerExecutionAffinity,
  type CanonicalExecutionIdentity,
  type RequiredWorkerExecutionAffinity,
  type WorkSessionExecutionBinding,
} from "../review-thread/worker-execution-identity.js";

interface BindingRow {
  work_session_id: string;
  binding_generation: number;
  agent_id: string;
  adapter: string;
  adapter_generation: string;
  adapter_build_id: string | null;
  adapter_content_sha256: string | null;
  provider: string;
  model: string;
  provider_generation: string | null;
  provider_config_sha256: string | null;
  runtime_generation: string | null;
  hermes_version: string | null;
  source_run_id: string;
  source_attempt_number: number;
  source_dispatch_idempotency_key: string;
  affinity_json: string;
  affinity_sha256: string;
  handoff_transfer_id: string | null;
  previous_affinity_sha256: string | null;
  bound_at: string;
  updated_at: string;
}

function rowToBinding(row: BindingRow): WorkSessionExecutionBinding {
  return {
    workSessionId: row.work_session_id,
    bindingGeneration: row.binding_generation,
    agentId: row.agent_id,
    adapter: row.adapter,
    adapterGeneration: row.adapter_generation,
    ...(row.adapter_build_id ? { adapterBuildId: row.adapter_build_id } : {}),
    ...(row.adapter_content_sha256 ? { adapterContentSha256: row.adapter_content_sha256 } : {}),
    provider: row.provider,
    model: row.model,
    ...(row.provider_generation ? { providerGeneration: row.provider_generation } : {}),
    ...(row.provider_config_sha256 ? { providerConfigSha256: row.provider_config_sha256 } : {}),
    ...(row.runtime_generation ? { runtimeGeneration: row.runtime_generation } : {}),
    ...(row.hermes_version ? { hermesVersion: row.hermes_version } : {}),
    sourceRunId: row.source_run_id,
    sourceAttemptNumber: row.source_attempt_number,
    sourceDispatchIdempotencyKey: row.source_dispatch_idempotency_key,
    affinityJson: row.affinity_json,
    affinitySha256: row.affinity_sha256,
    ...(row.handoff_transfer_id ? { handoffTransferId: row.handoff_transfer_id } : {}),
    ...(row.previous_affinity_sha256 ? { previousAffinitySha256: row.previous_affinity_sha256 } : {}),
    boundAt: row.bound_at,
    updatedAt: row.updated_at,
  };
}

export function bindingToRequiredAffinity(
  binding: WorkSessionExecutionBinding,
): RequiredWorkerExecutionAffinity {
  return {
    agentId: binding.agentId,
    adapter: binding.adapter,
    adapterGeneration: binding.adapterGeneration,
    ...(binding.adapterBuildId ? { adapterBuildId: binding.adapterBuildId } : {}),
    ...(binding.adapterContentSha256 ? { adapterContentSha256: binding.adapterContentSha256 } : {}),
    provider: binding.provider,
    model: binding.model,
    ...(binding.runtimeGeneration ? { runtimeGeneration: binding.runtimeGeneration } : {}),
    ...(binding.providerGeneration ? { providerGeneration: binding.providerGeneration } : {}),
    ...(binding.providerConfigSha256 ? { providerConfigSha256: binding.providerConfigSha256 } : {}),
    affinitySha256: binding.affinitySha256,
  };
}

export interface BindExecutionAffinityInput {
  workSessionId: string;
  identity: CanonicalExecutionIdentity;
  sourceRunId: string;
  sourceAttemptNumber: number;
  sourceDispatchIdempotencyKey: string;
}

export interface TransitionExecutionAffinityOnHandoffInput extends BindExecutionAffinityInput {
  handoffTransferId: string;
}

export interface WorkSessionExecutionBindingStore {
  get(workSessionId: string): WorkSessionExecutionBinding | undefined;
  /**
   * Persist the initial (generation 1) execution binding for a work session.
   * Idempotent for identical replays; never overwrites an existing binding.
   */
  bindInitial(input: BindExecutionAffinityInput): {
    ok: true;
    binding: WorkSessionExecutionBinding;
    created: boolean;
  } | {
    ok: false;
    reason: string;
    existing?: WorkSessionExecutionBinding;
  };
  /**
   * Atomically advance the work session's execution binding generation after
   * an explicitly authorized handoff has been accepted and committed.
   */
  transitionOnCommittedHandoff(input: TransitionExecutionAffinityOnHandoffInput): {
    ok: true;
    binding: WorkSessionExecutionBinding;
  } | {
    ok: false;
    reason: string;
  };
}

export function createWorkSessionExecutionBindingStore(
  db: DatabaseHandle,
): WorkSessionExecutionBindingStore {
  const selectRow = db.sqlite.prepare(
    "select * from work_session_execution_bindings where work_session_id = ?",
  );
  const insertInitialRow = db.sqlite.prepare(`
    insert into work_session_execution_bindings (
      work_session_id, binding_generation, agent_id, adapter, adapter_generation,
      adapter_build_id, adapter_content_sha256, provider, model, provider_generation,
      provider_config_sha256, runtime_generation, hermes_version,
      source_run_id, source_attempt_number, source_dispatch_idempotency_key,
      affinity_json, affinity_sha256, handoff_transfer_id, previous_affinity_sha256,
      bound_at, updated_at
    ) values (
      @work_session_id, 1, @agent_id, @adapter, @adapter_generation,
      @adapter_build_id, @adapter_content_sha256, @provider, @model, @provider_generation,
      @provider_config_sha256, @runtime_generation, @hermes_version,
      @source_run_id, @source_attempt_number, @source_dispatch_idempotency_key,
      @affinity_json, @affinity_sha256, null, null,
      @now, @now
    )
  `);
  const updateForHandoffRow = db.sqlite.prepare(`
    update work_session_execution_bindings
       set binding_generation = @binding_generation,
           agent_id = @agent_id,
           adapter = @adapter,
           adapter_generation = @adapter_generation,
           adapter_build_id = @adapter_build_id,
           adapter_content_sha256 = @adapter_content_sha256,
           provider = @provider,
           model = @model,
           provider_generation = @provider_generation,
           provider_config_sha256 = @provider_config_sha256,
           runtime_generation = @runtime_generation,
           hermes_version = @hermes_version,
           source_run_id = @source_run_id,
           source_attempt_number = @source_attempt_number,
           source_dispatch_idempotency_key = @source_dispatch_idempotency_key,
           affinity_json = @affinity_json,
           affinity_sha256 = @affinity_sha256,
           handoff_transfer_id = @handoff_transfer_id,
           previous_affinity_sha256 = @previous_affinity_sha256,
           updated_at = @now
     where work_session_id = @work_session_id
  `);

  function getVerified(workSessionId: string): WorkSessionExecutionBinding | undefined {
    const row = selectRow.get(workSessionId) as BindingRow | undefined;
    if (!row) return undefined;
    const binding = rowToBinding(row);
    // Cryptographically verify persisted affinity_json matches affinity_sha256.
    try {
      const parsed = JSON.parse(binding.affinityJson) as Record<string, unknown>;
      const recanon = canonicalizeWorkerExecutionAffinity(parsed);
      if (!recanon || recanon.affinitySha256 !== binding.affinitySha256) {
        return undefined;
      }
      if (recanon.affinity.agentId !== binding.agentId) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    return binding;
  }

  return {
    get(workSessionId) {
      return getVerified(workSessionId);
    },

    bindInitial(input) {
      const canonical = canonicalizeWorkerExecutionAffinity(input.identity);
      if (!canonical) {
        return { ok: false, reason: "Cannot bind execution affinity: missing agentId." };
      }
      const { affinity, affinityJson, affinitySha256 } = canonical;
      if (!affinity.adapter || !affinity.adapterGeneration || !affinity.provider || !affinity.model) {
        return {
          ok: false,
          reason: "Cannot bind initial execution affinity: adapter, adapterGeneration, provider, and model are required.",
        };
      }

      const tx = db.sqlite.transaction(() => {
        const existingRow = selectRow.get(input.workSessionId) as BindingRow | undefined;
        if (existingRow) {
          const existing = getVerified(input.workSessionId);
          if (!existing) {
            return { ok: false as const, reason: "Existing work-session execution binding is corrupt; refusing overwrite." };
          }
          if (existing.affinitySha256 === affinitySha256) {
            return { ok: true as const, binding: existing, created: false };
          }
          return {
            ok: false as const,
            reason: `Work session ${input.workSessionId} is already bound to execution affinity ${existing.affinitySha256}; refusing overwrite with ${affinitySha256}.`,
            existing,
          };
        }
        const now = new Date().toISOString();
        insertInitialRow.run({
          work_session_id: input.workSessionId,
          agent_id: affinity.agentId,
          adapter: affinity.adapter,
          adapter_generation: affinity.adapterGeneration,
          adapter_build_id: affinity.adapterBuildId ?? null,
          adapter_content_sha256: affinity.adapterContentSha256 ?? null,
          provider: affinity.provider,
          model: affinity.model,
          provider_generation: affinity.providerGeneration ?? null,
          provider_config_sha256: affinity.providerConfigSha256 ?? null,
          runtime_generation: affinity.runtimeGeneration ?? null,
          hermes_version: input.identity.hermesVersion ?? null,
          source_run_id: input.sourceRunId,
          source_attempt_number: input.sourceAttemptNumber,
          source_dispatch_idempotency_key: input.sourceDispatchIdempotencyKey,
          affinity_json: affinityJson,
          affinity_sha256: affinitySha256,
          now,
        });
        const created = getVerified(input.workSessionId)!;
        return { ok: true as const, binding: created, created: true };
      });
      return tx();
    },

    transitionOnCommittedHandoff(input) {
      if (!input.handoffTransferId?.trim()) {
        return { ok: false, reason: "handoffTransferId is required to transition execution affinity." };
      }
      const canonical = canonicalizeWorkerExecutionAffinity(input.identity);
      if (!canonical) {
        return { ok: false, reason: "Cannot transition execution affinity: missing agentId." };
      }
      const { affinity, affinityJson, affinitySha256 } = canonical;
      if (!affinity.adapter || !affinity.adapterGeneration || !affinity.provider || !affinity.model) {
        return {
          ok: false,
          reason: "Cannot transition execution affinity: destination identity missing adapter, adapterGeneration, provider, or model.",
        };
      }

      const tx = db.sqlite.transaction(() => {
        const now = new Date().toISOString();
        const existingRow = selectRow.get(input.workSessionId) as BindingRow | undefined;
        if (!existingRow) {
          insertInitialRow.run({
            work_session_id: input.workSessionId,
            agent_id: affinity.agentId,
            adapter: affinity.adapter,
            adapter_generation: affinity.adapterGeneration,
            adapter_build_id: affinity.adapterBuildId ?? null,
            adapter_content_sha256: affinity.adapterContentSha256 ?? null,
            provider: affinity.provider,
            model: affinity.model,
            provider_generation: affinity.providerGeneration ?? null,
            provider_config_sha256: affinity.providerConfigSha256 ?? null,
            runtime_generation: affinity.runtimeGeneration ?? null,
            hermes_version: input.identity.hermesVersion ?? null,
            source_run_id: input.sourceRunId,
            source_attempt_number: input.sourceAttemptNumber,
            source_dispatch_idempotency_key: input.sourceDispatchIdempotencyKey,
            affinity_json: affinityJson,
            affinity_sha256: affinitySha256,
            now,
          });
          db.sqlite.prepare(
            "update work_session_execution_bindings set handoff_transfer_id = ? where work_session_id = ?",
          ).run(input.handoffTransferId.trim(), input.workSessionId);
          return { ok: true as const, binding: getVerified(input.workSessionId)! };
        }
        // Idempotent replay of the exact same committed handoff transfer.
        if (existingRow.handoff_transfer_id === input.handoffTransferId.trim()
          && existingRow.affinity_sha256 === affinitySha256) {
          const verified = getVerified(input.workSessionId);
          return verified
            ? { ok: true as const, binding: verified }
            : { ok: false as const, reason: "Persisted execution binding failed integrity verification." };
        }
        updateForHandoffRow.run({
          work_session_id: input.workSessionId,
          binding_generation: existingRow.binding_generation + 1,
          agent_id: affinity.agentId,
          adapter: affinity.adapter,
          adapter_generation: affinity.adapterGeneration,
          adapter_build_id: affinity.adapterBuildId ?? null,
          adapter_content_sha256: affinity.adapterContentSha256 ?? null,
          provider: affinity.provider,
          model: affinity.model,
          provider_generation: affinity.providerGeneration ?? null,
          provider_config_sha256: affinity.providerConfigSha256 ?? null,
          runtime_generation: affinity.runtimeGeneration ?? null,
          hermes_version: input.identity.hermesVersion ?? null,
          source_run_id: input.sourceRunId,
          source_attempt_number: input.sourceAttemptNumber,
          source_dispatch_idempotency_key: input.sourceDispatchIdempotencyKey,
          affinity_json: affinityJson,
          affinity_sha256: affinitySha256,
          handoff_transfer_id: input.handoffTransferId.trim(),
          previous_affinity_sha256: existingRow.affinity_sha256,
          now,
        });
        return { ok: true as const, binding: getVerified(input.workSessionId)! };
      });
      return tx();
    },
  };
}
