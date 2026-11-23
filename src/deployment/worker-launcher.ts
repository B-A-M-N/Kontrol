/**
 * External transient systemd deployment worker launcher & cgroup fence.
 *
 * Extracted from `src/service.ts` so cgroup self-termination protection and
 * `systemd-run --user` isolation are independently testable collaborators.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type {
  ExternalDeploymentWorkerLaunch,
  ServiceCommandDependencies,
  ServicePaths,
} from "../service.js";

export const SAFE_DEPLOYMENT_WORKER_ENV_KEYS = [
  "HOME",
  "PATH",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "KONTROL_CONFIG_FILE",
  "KONTROL_HOST",
  "KONTROL_PORT",
] as const;

export const SECRET_ENV_KEY_PATTERN = /(SECRET|TOKEN|PASSWORD|API_?KEY|CREDENTIAL|COOKIE|AUTH)/i;

export function detectKontrolServiceCgroup(
  paths: ServicePaths,
  dependencies: Pick<ServiceCommandDependencies, "readSelfCgroup"> = {},
): string | undefined {
  let raw: string | undefined;
  if (dependencies.readSelfCgroup) {
    raw = dependencies.readSelfCgroup();
  } else if (process.platform === "linux") {
    try {
      raw = readFileSync("/proc/self/cgroup", "utf8");
    } catch {
      return undefined;
    }
  }
  if (!raw) return undefined;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const secondColon = trimmed.indexOf(":", trimmed.indexOf(":") + 1);
    const cgroupPath = secondColon >= 0 ? trimmed.slice(secondColon + 1) : trimmed;
    const segments = cgroupPath.split("/").filter(Boolean);
    for (const segment of segments) {
      if (segment.startsWith("kontrol-deployment-")) continue;
      if (segment === paths.serviceName || /^kontrol-.+\.service$/.test(segment)) {
        return segment;
      }
    }
  }
  return undefined;
}

export function assertNotInKontrolServiceCgroup(
  paths: ServicePaths,
  operation: "upgrade" | "recover-deployment",
  dependencies: ServiceCommandDependencies,
): void {
  const cgroupUnit = detectKontrolServiceCgroup(paths, dependencies);
  if (cgroupUnit) {
    throw new Error(
      `Refusing synchronous \`kontrol service ${operation}\` inside Kontrol systemd service cgroup (${cgroupUnit}): `
      + "stopping kontrol.target kills every process in this cgroup even with detached=true. "
      + `Re-run with \`--detach\` to launch an isolated transient user-systemd worker unit outside kontrol.target.`,
    );
  }
}

function sanitizeUnitNameSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 180);
}

export function launchExternalDeploymentWorker(input: {
  paths: ServicePaths;
  deploymentId: string;
  operation: "upgrade" | "recover-deployment";
  cliEntry: string;
  workerArgs: string[];
  env: NodeJS.ProcessEnv;
  dependencies: ServiceCommandDependencies;
}): { unitName: string } {
  const suffix = input.operation === "recover-deployment"
    ? `recover-${input.deploymentId}`
    : input.deploymentId;
  const unitName = `kontrol-deployment-${sanitizeUnitNameSegment(suffix)}.service`;
  const workingDirectory = input.paths.dataRoot;
  mkdirSync(workingDirectory, { recursive: true, mode: 0o700 });

  const setEnv: Record<string, string> = {
    KONTROL_STATE_DIR: input.paths.stateDir,
    KONTROL_SERVICE_DATA_DIR: input.paths.dataRoot,
    KONTROL_USER_SERVICE_NAME: input.paths.serviceName,
    KONTROL_USER_ENV_FILE: input.paths.environmentFile,
  };
  for (const key of SAFE_DEPLOYMENT_WORKER_ENV_KEYS) {
    const val = input.env[key];
    if (typeof val === "string" && val.length > 0 && !/[\r\n]/.test(val) && !SECRET_ENV_KEY_PATTERN.test(key)) {
      setEnv[key] = val;
    }
  }

  const environmentFile = existsSync(input.paths.environmentFile) ? input.paths.environmentFile : undefined;
  const command = [process.execPath, input.cliEntry, "service", ...input.workerArgs];
  const systemdRunArgs: string[] = [
    "--user",
    `--unit=${unitName}`,
    `--description=Kontrol deployment worker (${input.operation} ${input.deploymentId})`,
    "--collect",
    "--property=Type=simple",
    "--property=KillMode=process",
    `--property=WorkingDirectory=${workingDirectory}`,
    ...(environmentFile ? [`--property=EnvironmentFile=${environmentFile}`] : []),
    ...Object.entries(setEnv)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `--setenv=${k}=${v}`),
    "--",
    ...command,
  ];

  const launch: ExternalDeploymentWorkerLaunch = {
    unitName,
    deploymentId: input.deploymentId,
    operation: input.operation,
    command,
    args: systemdRunArgs,
    workingDirectory,
    ...(environmentFile ? { environmentFile } : {}),
    setEnv,
  };

  if (input.dependencies.launchDeploymentWorker) {
    input.dependencies.launchDeploymentWorker(launch);
    return { unitName };
  }

  const result = spawnSync("systemd-run", systemdRunArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().slice(0, 400);
    throw new Error(
      `Failed to launch external systemd deployment worker (${unitName}) via systemd-run --user (status ${result.status ?? "unknown"})${detail ? `: ${detail}` : ""}`,
    );
  }
  return { unitName };
}
