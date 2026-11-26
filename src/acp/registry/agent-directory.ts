/**
 * Durable ACP agent directory, credential lifecycle, and liveness management.
 */
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import { agentRegistry } from "../../db/schema.js";
import {
  adapterMetadataSha256,
  AgentRegistrationError,
  credentialHashMatches,
  rowToAgentInfo,
  sanitiseAdapterMetadata,
  type AdapterRuntimeMetadata,
  type AgentInfo,
  type AgentRegistration,
  type AgentRegistrationResult,
} from "./types.js";

export function createAgentDirectory(database: DatabaseHandle) {
  function get(id: string): AgentInfo | undefined {
    const row = database.db
      .select()
      .from(agentRegistry)
      .where(eq(agentRegistry.id, id))
      .get();
    return row ? rowToAgentInfo(row) : undefined;
  }

  function listAll(): AgentInfo[] {
    return database.db.select().from(agentRegistry).all().map(rowToAgentInfo);
  }

  function listAlive(): AgentInfo[] {
    return listAll().filter((a) => a.alive);
  }

  function unregister(id: string): void {
    database.db.delete(agentRegistry).where(eq(agentRegistry.id, id)).run();
  }

  function reconcile(id: string, registration: AgentRegistration): void {
    const now = new Date().toISOString();
    const metadata = sanitiseAdapterMetadata(registration.runtimeMetadata);
    database.db
      .update(agentRegistry)
      .set({
        url: registration.url,
        description: registration.description ?? null,
        role: registration.role ?? "agent",
        capabilitiesJson: registration.capabilities ? JSON.stringify(registration.capabilities) : null,
        tags: registration.tags?.join(",") ?? null,
        ttlSeconds: registration.ttlSeconds ?? 60,
        lastHeartbeat: now,
        runtimeMetadataJson: metadata ? JSON.stringify(metadata) : null,
        runtimeMetadataSha256: metadata ? adapterMetadataSha256(metadata) : null,
      })
      .where(eq(agentRegistry.id, id))
      .run();
  }

  function register(registration: AgentRegistration): AgentRegistrationResult {
    const now = new Date().toISOString();
    const result = database.sqlite.transaction(() => {
      const byId = registration.agentId
        ? database.sqlite.prepare("select id, name, agent_credential_hash from agent_registry where id = ?")
          .get(registration.agentId) as { id: string; name: string; agent_credential_hash?: string | null } | undefined
        : undefined;
      const byName = database.sqlite
        .prepare("select id, name, agent_credential_hash from agent_registry where name = ?")
        .get(registration.name) as { id: string; name: string; agent_credential_hash?: string | null } | undefined;

      if (registration.agentId && !byId) {
        throw new AgentRegistrationError(`Unknown agent identity: ${registration.agentId}`, "agent_identity_not_found", 404);
      }
      if (byId && byName && byId.id !== byName.id) {
        throw new AgentRegistrationError(`Agent name ${registration.name} belongs to another identity`, "agent_identity_conflict", 409);
      }

      const existing = byId ?? byName;
      if (existing) {
        if (existing.name !== registration.name) {
          throw new AgentRegistrationError(
            `Agent identity ${existing.id} is registered as ${existing.name}, not ${registration.name}`,
            "agent_identity_conflict",
            409,
          );
        }
        if (!registration.agentId || registration.agentId !== existing.id) {
          throw new AgentRegistrationError(
            `Agent identity ${existing.id} already exists; agentId and its credential are required to re-register it`,
            "agent_credential_required",
            409,
          );
        }
        if (!credentialHashMatches(existing.agent_credential_hash, registration.agentCredential)) {
          throw new AgentRegistrationError(`Invalid credential for agent identity ${existing.id}`, "agent_credential_invalid", 403);
        }
        const hasMetadataUpdate = registration.runtimeMetadata !== undefined;
        const metadata = hasMetadataUpdate ? sanitiseAdapterMetadata(registration.runtimeMetadata) : undefined;
        if (hasMetadataUpdate) {
          database.sqlite.prepare(`
            update agent_registry
               set url = ?, description = ?, public_key = ?, capabilities_json = ?,
                   tags = ?, role = ?, last_heartbeat = ?, ttl_seconds = ?,
                   runtime_metadata_json = ?, runtime_metadata_sha256 = ?
             where id = ?
          `).run(
            registration.url,
            registration.description ?? null,
            registration.publicKey ?? null,
            registration.capabilities ? JSON.stringify(registration.capabilities) : null,
            registration.tags?.join(",") ?? null,
            registration.role ?? "agent",
            now,
            registration.ttlSeconds ?? 60,
            metadata ? JSON.stringify(metadata) : null,
            metadata ? adapterMetadataSha256(metadata) : null,
            existing.id,
          );
        } else {
          database.sqlite.prepare(`
            update agent_registry
               set url = ?, description = ?, public_key = ?, capabilities_json = ?,
                   tags = ?, role = ?, last_heartbeat = ?, ttl_seconds = ?
             where id = ?
          `).run(
            registration.url,
            registration.description ?? null,
            registration.publicKey ?? null,
            registration.capabilities ? JSON.stringify(registration.capabilities) : null,
            registration.tags?.join(",") ?? null,
            registration.role ?? "agent",
            now,
            registration.ttlSeconds ?? 60,
            existing.id,
          );
        }
        return { id: existing.id, agentCredential: undefined };
      }

      if (registration.agentCredential) {
        throw new AgentRegistrationError("An agent credential cannot create a new identity", "agent_credential_invalid", 403);
      }

      const newId = `agent_${randomUUID()}`;
      const agentCredential = `agcred_${randomUUID()}`;
      const metadata = sanitiseAdapterMetadata(registration.runtimeMetadata);
      database.sqlite.prepare(`
        insert into agent_registry
          (id, name, url, description, public_key, capabilities_json, tags, role, agent_credential_hash, runtime_metadata_json, runtime_metadata_sha256, last_heartbeat, created_at, ttl_seconds)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId,
        registration.name,
        registration.url,
        registration.description ?? null,
        registration.publicKey ?? null,
        registration.capabilities ? JSON.stringify(registration.capabilities) : null,
        registration.tags?.join(",") ?? null,
        registration.role ?? "agent",
        createHash("sha256").update(agentCredential).digest("hex"),
        metadata ? JSON.stringify(metadata) : null,
        metadata ? adapterMetadataSha256(metadata) : null,
        now,
        now,
        registration.ttlSeconds ?? 60,
      );
      return { id: newId, agentCredential };
    })();

    const agent = get(result.id)! as AgentRegistrationResult;
    if (result.agentCredential) agent.agentCredential = result.agentCredential;
    return agent;
  }

  function verifyAgentCredential(agentId: string, presented: string | undefined): boolean {
    if (!presented) return false;
    const row = database.sqlite.prepare("select agent_credential_hash from agent_registry where id = ?")
      .get(agentId) as { agent_credential_hash?: string | null } | undefined;
    if (!row?.agent_credential_hash) return false;
    return credentialHashMatches(row.agent_credential_hash, presented);
  }

  function rotateAgentCredential(agentId: string, presentedCredential?: string, operatorAuthorized = false): string {
    const nextCredential = `agcred_${randomUUID()}`;
    const changed = database.sqlite.transaction(() => {
      const row = database.sqlite.prepare("select agent_credential_hash from agent_registry where id = ?")
        .get(agentId) as { agent_credential_hash?: string | null } | undefined;
      if (!row) throw new AgentRegistrationError(`Unknown agent identity: ${agentId}`, "agent_identity_not_found", 404);
      if (!operatorAuthorized && !credentialHashMatches(row.agent_credential_hash, presentedCredential)) {
        throw new AgentRegistrationError(`Invalid credential for agent identity ${agentId}`, "agent_credential_invalid", 403);
      }
      return database.sqlite.prepare("update agent_registry set agent_credential_hash = ? where id = ?")
        .run(createHash("sha256").update(nextCredential).digest("hex"), agentId).changes > 0;
    })();
    if (!changed) throw new AgentRegistrationError(`Unknown agent identity: ${agentId}`, "agent_identity_not_found", 404);
    return nextCredential;
  }

  function revokeAgentCredential(agentId: string, presentedCredential?: string, operatorAuthorized = false): void {
    database.sqlite.transaction(() => {
      const row = database.sqlite.prepare("select agent_credential_hash from agent_registry where id = ?")
        .get(agentId) as { agent_credential_hash?: string | null } | undefined;
      if (!row) throw new AgentRegistrationError(`Unknown agent identity: ${agentId}`, "agent_identity_not_found", 404);
      if (!operatorAuthorized && !credentialHashMatches(row.agent_credential_hash, presentedCredential)) {
        throw new AgentRegistrationError(`Invalid credential for agent identity ${agentId}`, "agent_credential_invalid", 403);
      }
      database.sqlite.prepare("update agent_registry set agent_credential_hash = null where id = ?").run(agentId);
    })();
  }

  function ensure(registration: AgentRegistration): AgentInfo {
    const existing = listAll().find((a) => a.name === registration.name);
    if (existing) {
      if (existing.alive) {
        reconcile(existing.id, registration);
        return get(existing.id)!;
      }
      unregister(existing.id);
    }
    return register(registration);
  }

  function heartbeat(id: string, presentedCredential?: string): boolean {
    const now = new Date().toISOString();
    const result = presentedCredential
      ? database.sqlite.prepare(
        "update agent_registry set last_heartbeat = ? where id = ? and agent_credential_hash = ?",
      ).run(now, id, createHash("sha256").update(presentedCredential).digest("hex"))
      : database.db.update(agentRegistry).set({ lastHeartbeat: now }).where(eq(agentRegistry.id, id)).run();
    return result.changes > 0;
  }

  function getAgentAdapterMetadata(agentId?: string): AdapterRuntimeMetadata | undefined {
    if (!agentId) return undefined;
    const row = database.sqlite.prepare(
      "select runtime_metadata_json, runtime_metadata_sha256 from agent_registry where id = ?",
    ).get(agentId) as { runtime_metadata_json?: string | null; runtime_metadata_sha256?: string | null } | undefined;
    if (!row?.runtime_metadata_json || !row.runtime_metadata_sha256) return undefined;
    const metadata = sanitiseAdapterMetadata(JSON.parse(row.runtime_metadata_json));
    if (!metadata || adapterMetadataSha256(metadata) !== row.runtime_metadata_sha256) return undefined;
    return metadata;
  }

  function pruneExpired(): number {
    const now = new Date();
    const rows = database.db.select().from(agentRegistry).all();
    let count = 0;
    for (const row of rows) {
      const heartbeatTime = new Date(row.lastHeartbeat);
      const ttl = row.ttlSeconds * 1000;
      if (now.getTime() - heartbeatTime.getTime() > ttl) {
        database.db.delete(agentRegistry).where(eq(agentRegistry.id, row.id)).run();
        count++;
      }
    }
    return count;
  }

  return {
    register,
    getAgentAdapterMetadata,
    verifyAgentCredential,
    rotateAgentCredential,
    revokeAgentCredential,
    ensure,
    unregister,
    heartbeat,
    get,
    listAlive,
    listAll,
    pruneExpired,
  };
}
