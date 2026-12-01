/**
 * Shared deployment & systemd service domain types.
 *
 * Extracted out of `src/service.ts` so `src/deployment/*` modules never
 * reverse-import types or helpers from `../service.js`.
 */
import type { KontrolServiceComponent } from "../user-config.js";
import type { RollbackCapsuleReference } from "./rollback-capsule.js";

export type UnitProbeState = "active" | "failed" | "inactive" | "unknown";

export interface TunnelChannelState {
  /** The tunnel health endpoint answered. */
  reachable: boolean;
  /** The main MCP channel is enabled with a non-failed probe. */
  operational?: boolean;
  /** Raw main-channel enabled flag, when observed. */
  mainEnabled?: boolean;
  /** Raw main-channel probe status, when observed. */
  probeStatus?: string;
  /** Human-readable detail for verdicts and diagnostics (no secrets). */
  detail?: string;
}

export interface ServiceBuild {
  artifactPath: string;
  buildId: string;
  contentSha256: string;
  schemaVersion: number;
  minReadableSchemaVersion: number;
  maxReadableSchemaVersion: number;
}

/**
 * Explicit instance-scoped deployment identity (K20 Phase C).
 * Authoritative source for which systemd units belong to a managed Kontrol
 * instance; replaces broad `/^kontrol-.+\.service$/` filename scanning.
 */
export interface ManagedDeploymentIdentity {
  instanceId: string;
  stateDir: string;
  coreServiceName: string;
  aggregateTargetName: string;
  ownedMemberUnits: string[];
  dataRoot?: string;
  stateManifestPath?: string;
  environmentFile?: string;
  listeningPorts?: number[];
}

export interface InstalledServiceState extends ServiceBuild {
  serviceName: string;
  deploymentId: string;
  installedAt: string;
  /** Installed component graph (adapters/tunnel), persisted so deployment
   * reconciliation can verify systemd component evidence. */
  serviceComponents?: KontrolServiceComponent[];
  /** Explicit instance ownership manifest (K20 Phase C). */
  deploymentIdentity?: ManagedDeploymentIdentity;
}

export interface ServicePaths {
  dataRoot: string;
  releasesRoot: string;
  statePath: string;
  stateDir: string;
  unitPath: string;
  environmentFile: string;
  serviceName: string;
  instanceId?: string;
  aggregateTargetName?: string;
}

export type UpgradeCrashCheckpoint =
  | "after_prepared"
  | "after_stop"
  | "after_activate_before_ready"
  | "after_ready_before_commit";

export interface ExternalDeploymentWorkerLaunch {
  unitName: string;
  deploymentId: string;
  operation: "upgrade" | "recover-deployment";
  command: string[];
  args: string[];
  workingDirectory: string;
  environmentFile?: string;
  setEnv: Record<string, string>;
}

export interface ServiceCommandDependencies {
  /** Test seam for selecting an immutable checkout or installed candidate. */
  currentArtifactPath?: () => string;
  /** Test seam for the exact CLI entry point performing a promotion. */
  executingCliPath?: () => string;
  /** Test seam for the systemd control boundary. */
  systemctl?: (paths: ServicePaths, args: string[]) => void;
  /** Test seam for the Linux/systemd availability check. */
  requireSystemd?: () => void;
  /** Test seam for readiness and exact artifact identity verification. */
  waitForReady?: (paths: ServicePaths, expected: InstalledServiceState) => Promise<void>;
  /** Test seam for unit active-state probes (stop verification, status). */
  probeUnitActive?: (unit: string) => boolean;
  /** Test seam for full unit-state probes (status verdict). */
  probeUnit?: (unit: string) => UnitProbeState;
  /** Test seam for auxiliary endpoint reachability (status verdict). */
  probeComponentEndpoint?: (unit: string, port: number) => Promise<{ reachable: boolean; detail?: string }>;
  /** Test seam for the tunnel MCP channel probe (status + recovery). */
  probeTunnelChannel?: (healthPort: number) => Promise<TunnelChannelState>;
  /** Test seam for persistent enablement probes (member reconciliation). */
  probeUnitEnabled?: (unit: string) => boolean | null;
  /** Test seam for reading /proc/self/cgroup (Kontrol service cgroup fence). */
  readSelfCgroup?: () => string | undefined;
  /** Test seam for launching an external transient systemd deployment worker. */
  launchDeploymentWorker?: (options: ExternalDeploymentWorkerLaunch) => void;
  /** Test seam for deterministic crash injection at upgrade checkpoints. */
  onUpgradeCheckpoint?: (checkpoint: UpgradeCrashCheckpoint, context: { deploymentId: string }) => void;
}

/**
 * Outcome of a member-enablement restore: which units were disabled and
 * enabled, and which prior states could not be determined. Unknown priors
 * are conservatively re-enabled (members are meant to be enabled) but stay
 * listed under `unresolved` so the journal never silently claims an exact
 * restoration it could not prove.
 */
export interface MemberEnablementRestore {
  disabled: string[];
  enabled: string[];
  unresolved: string[];
}

export interface DeploymentRecord {
  deploymentId: string;
  operation: "install" | "start" | "stop" | "restart" | "upgrade" | "uninstall" | "recover-tunnel" | "recover-deployment";
  stage: "prepare" | "prepared" | "stop" | "activate" | "rollback" | "commit" | "rollback_failed" | "failed";
  /** Disambiguates a candidate commit from a rollback-restored commit. */
  outcome?: "committed" | "rolled_back";
  previous?: InstalledServiceState;
  candidate?: InstalledServiceState;
  rollbackCapsule?: RollbackCapsuleReference;
  recovery?: {
    recoveredAt: string;
    resumedFromStage: DeploymentRecord["stage"];
    legacyWithoutRollbackCapsule: boolean;
    legacyRollbackUsed?: boolean;
    limitation?: string;
  };
  databaseRestore?: unknown;
  memberRestore?: MemberEnablementRestore;
  error?: string;
  updatedAt: string;
}

export interface DeploymentRecoveryResult {
  deploymentId: string;
  resumedFromStage: DeploymentRecord["stage"];
  outcome: "committed" | "rolled_back";
  activeBuildId: string;
  legacyWithoutRollbackCapsule: boolean;
  legacyRollbackUsed: boolean;
  limitation?: string;
}

export interface DeploymentTransactionInspection {
  deploymentId?: string;
  recordPath?: string;
  operation?: DeploymentRecord["operation"];
  stage?: DeploymentRecord["stage"];
  /** Authoritative reconciled verdict distinguishing commit, rollback, rollback_failed, failed, in_progress, and unknown. */
  status: "commit" | "rollback" | "rollback_failed" | "failed" | "in_progress" | "unknown";
  installedBuildId?: string;
  liveBuildId?: string;
  candidateBuildId?: string;
  previousBuildId?: string;
  lockHeld: boolean;
  error?: string;
  detail: string;
  updatedAt?: string;
}
