/**
 * Thin ParticipantStore facade composing `directory.ts`, `enrollment-authority.ts`,
 * `assignment-store.ts`, and `credential-authority.ts` (R-003).
 */
import type { DatabaseHandle } from "../db/client.js";
import type { ParticipantRow } from "../db/schema.js";
import { createAssignmentStore } from "./assignment-store.js";
import { verifyPersistedParticipantCredential } from "./credential-authority.js";
import { createParticipantDirectory, rowToParticipantRecord } from "./directory.js";
import { createEnrollmentAuthority } from "./enrollment-authority.js";
import type { ParticipantRecord } from "./types.js";

export interface CreateParticipantStoreOptions {
  resolveCurrentGeneration?: (row: ParticipantRow) => string | undefined;
}

export function createParticipantStore(
  database: DatabaseHandle,
  options?: CreateParticipantStoreOptions,
) {
  const directory = createParticipantDirectory(database, options?.resolveCurrentGeneration);
  const enrollment = createEnrollmentAuthority(database, directory);
  const assignments = createAssignmentStore(database, directory);

  function verifyCredential(
    participantId: string,
    rawCredential: string | undefined,
    expectedPrincipalId?: string,
  ): ParticipantRecord {
    const row = verifyPersistedParticipantCredential(database, {
      participantId,
      rawToken: rawCredential,
      expectedPrincipalId,
    });
    return rowToParticipantRecord(row, {
      currentTransportGeneration: options?.resolveCurrentGeneration?.(row),
    });
  }

  return {
    ...directory,
    ...enrollment,
    ...assignments,
    verifyCredential,
  };
}

export type ParticipantStore = ReturnType<typeof createParticipantStore>;
