/**
 * Qualification-window authority (K-152-003).
 *
 * A qualification window is an explicitly authorized, time-bounded state that
 * permits required qualification workflows after a controlled deployment while
 * restricting unrelated autonomous dispatch. It persists beside existing
 * deployment state; it does not create a parallel lifecycle store and it never
 * performs a deployment itself.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { QualificationKind } from "../qualification/runtime-receipts.js";

export interface QualificationWindowPolicy {
  candidateBuildId: string;
  deploymentId: string;
  requiredQualificationKinds: QualificationKind[];
  expiresAt: string;
  failureDisposition: "rollback" | "retain_restricted_pending_operator";
}

export interface QualificationWindowRecord extends QualificationWindowPolicy {
  version: 1;
  openedAt: string;
  authorization: {
    operatorConfirmed: true;
    confirmationId: string;
  };
}

export type QualificationWindowPosture =
  | "qualification_only"
  | "pending_operator"
  | "expired"
  | "closed";

export function qualificationWindowPath(stateDir: string): string {
  return join(stateDir, "qualification-window.json");
}

export function openQualificationWindow(input: {
  stateDir: string;
  policy: QualificationWindowPolicy;
  authorization: { operatorConfirmed: boolean; confirmationId?: string };
  now?: Date;
}): QualificationWindowRecord {
  if (!input.authorization.operatorConfirmed || !input.authorization.confirmationId?.trim()) {
    throw new Error("Qualification window requires explicit operator confirmation with a confirmationId.");
  }
  if (!/^[A-Za-z0-9._:/-]{4,128}$/.test(input.authorization.confirmationId.trim())) {
    throw new Error("Qualification window confirmationId is invalid.");
  }
  const expiresAt = Date.parse(input.policy.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= (input.now?.getTime() ?? Date.now())) {
    throw new Error("Qualification window expiresAt must be a future timestamp.");
  }
  if (input.policy.requiredQualificationKinds.length === 0) {
    throw new Error("Qualification window requires at least one required qualification kind.");
  }
  const record: QualificationWindowRecord = {
    version: 1,
    ...input.policy,
    openedAt: (input.now ?? new Date()).toISOString(),
    authorization: {
      operatorConfirmed: true,
      confirmationId: input.authorization.confirmationId.trim(),
    },
  };
  mkdirSync(input.stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(qualificationWindowPath(input.stateDir), JSON.stringify(record, null, 2), { mode: 0o600 });
  return record;
}

export function readQualificationWindow(stateDir: string): QualificationWindowRecord | undefined {
  const path = qualificationWindowPath(stateDir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as QualificationWindowRecord;
    if (parsed?.version !== 1
      || parsed.authorization?.operatorConfirmed !== true
      || typeof parsed.authorization.confirmationId !== "string"
      || typeof parsed.candidateBuildId !== "string"
      || typeof parsed.deploymentId !== "string"
      || !Array.isArray(parsed.requiredQualificationKinds)
      || typeof parsed.expiresAt !== "string"
      || !["rollback", "retain_restricted_pending_operator"].includes(parsed.failureDisposition)) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export function evaluateQualificationWindow(input: {
  window?: QualificationWindowRecord;
  activeBuildId?: string;
  passedQualificationKinds: readonly QualificationKind[];
  now?: Date;
}): {
  posture: QualificationWindowPosture;
  allowsQualificationWorkflows: boolean;
  allowsUnrelatedAutonomousDispatch: boolean;
  pendingOperatorReason?: string;
} {
  const window = input.window;
  if (!window) {
    return {
      posture: "closed",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
    };
  }
  const now = (input.now ?? new Date()).getTime();
  if (now >= Date.parse(window.expiresAt)) {
    return {
      posture: "expired",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
      pendingOperatorReason: `qualification window expired at ${window.expiresAt}`,
    };
  }
  if (input.activeBuildId !== window.candidateBuildId) {
    return {
      posture: "pending_operator",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
      pendingOperatorReason: `running build ${String(input.activeBuildId)} is not the window candidate ${window.candidateBuildId}`,
    };
  }
  const passed = new Set(input.passedQualificationKinds);
  const missing = window.requiredQualificationKinds.filter((kind) => !passed.has(kind));
  if (missing.length === 0) {
    return {
      posture: "pending_operator",
      allowsQualificationWorkflows: false,
      allowsUnrelatedAutonomousDispatch: false,
      pendingOperatorReason: "all required qualification kinds passed; operator acceptance required",
    };
  }
  return {
    posture: "qualification_only",
    allowsQualificationWorkflows: true,
    allowsUnrelatedAutonomousDispatch: false,
  };
}
