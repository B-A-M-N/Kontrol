/**
 * Pure systemd user-unit & component-manifest renderer.
 *
 * Extracted from `src/service.ts` so unit generation and component validation
 * have zero side effects or systemd process coupling.
 */
import { join, posix } from "node:path";
import { loadKontrolFiles, type KontrolServiceComponent } from "../user-config.js";
import { SCHEMA_INCOMPATIBLE_EXIT_CODE } from "../lifecycle-coordinator.js";
import {
  withTunnelReviewerAuth,
  withWebUiTunnelAuth,
  WEBUI_TUNNEL_UNSET_ENV,
} from "../service-tunnel-reviewer.js";

export const TUNNEL_CORE_WAIT_TIMEOUT_MS = 60_000;

function joinArtifactCli(artifactPath: string): string {
  return artifactPath.startsWith("/") && !artifactPath.includes("\\")
    ? posix.join(artifactPath, "cli.js")
    : join(artifactPath, "cli.js");
}

export function systemdQuote(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error("systemd values cannot contain newlines");
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("\t", "\\t")}"`;
}

export function componentServiceName(name: string, instanceId?: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(name)) {
    throw new Error(`Invalid service component name: ${JSON.stringify(name)}. Use lowercase letters, digits, and dashes (max 39 chars).`);
  }
  const normalizedInstance = instanceId?.trim().toLowerCase();
  if (normalizedInstance && normalizedInstance !== "default" && normalizedInstance !== "core") {
    if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(normalizedInstance)) {
      throw new Error(`Invalid Kontrol instanceId: ${JSON.stringify(instanceId)}. Use lowercase letters, digits, and dashes (max 39 chars).`);
    }
    return `kontrol-${normalizedInstance}-${name}.service`;
  }
  return `kontrol-${name}.service`;
}

export function validateServiceComponents(components: unknown): KontrolServiceComponent[] {
  if (components === undefined) return [];
  if (!Array.isArray(components)) throw new Error("serviceComponents must be an array.");
  const seen = new Set<string>();
  return components.map((raw) => {
    if (!raw || typeof raw !== "object") throw new Error("serviceComponents entries must be objects.");
    const entry = raw as Partial<KontrolServiceComponent>;
    if (entry.kind !== "adapter" && entry.kind !== "tunnel") {
      throw new Error(`serviceComponents[].kind must be "adapter" or "tunnel".`);
    }
    const name = entry.name;
    componentServiceName(name ?? "");
    if (seen.has(name!)) throw new Error(`Duplicate service component name: ${name}`);
    seen.add(name!);
    if (!Array.isArray(entry.command) || entry.command.length === 0 || entry.command.some((part) => typeof part !== "string" || !part)) {
      throw new Error(`serviceComponents[${name}].command must be a nonempty array of argv strings.`);
    }
    if (entry.command[0].includes("/") || entry.command[0] === "sudo" || entry.command[0] === "sh" || entry.command[0] === "bash") {
      throw new Error(`serviceComponents[${name}].command must start with a plain executable name resolved from PATH (no shell wrappers, no absolute paths).`);
    }
    if (entry.port !== undefined && (!Number.isInteger(entry.port) || entry.port < 1 || entry.port > 65535)) {
      throw new Error(`serviceComponents[${name}].port must be a TCP port number.`);
    }
    if (entry.required !== undefined && typeof entry.required !== "boolean") {
      throw new Error(`serviceComponents[${name}].required must be a boolean.`);
    }
    if (entry.authority !== undefined && entry.authority !== "human" && entry.authority !== "webui") {
      throw new Error(`serviceComponents[${name}].authority must be "human" or "webui".`);
    }
    let validatedEnv: Record<string, string> | undefined;
    if (entry.env !== undefined) {
      if (!entry.env || typeof entry.env !== "object" || Array.isArray(entry.env)) {
        throw new Error(`serviceComponents[${name}].env must be a string map.`);
      }
      validatedEnv = {};
      for (const [k, v] of Object.entries(entry.env)) {
        if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(k)) {
          throw new Error(`serviceComponents[${name}].env key ${JSON.stringify(k)} must be an uppercase environment variable name.`);
        }
        if (/(SECRET|TOKEN|PASSWORD|API_?KEY|CREDENTIAL|COOKIE|AUTH)/i.test(k)) {
          throw new Error(`serviceComponents[${name}].env refuses secret-shaped key ${JSON.stringify(k)}; place secrets in the 0600 EnvironmentFile instead.`);
        }
        if (typeof v !== "string" || /[\r\n]/.test(v)) {
          throw new Error(`serviceComponents[${name}].env[${k}] must be a single-line string.`);
        }
        validatedEnv[k] = v;
      }
    }
    return {
      name: name!,
      kind: entry.kind,
      ...(entry.authority !== undefined ? { authority: entry.authority } : {}),
      command: entry.command,
      ...(entry.port !== undefined ? { port: entry.port } : {}),
      ...(entry.required !== undefined ? { required: entry.required } : {}),
      ...(validatedEnv && Object.keys(validatedEnv).length > 0 ? { env: validatedEnv } : {}),
    };
  });
}

export function readServiceComponents(env: NodeJS.ProcessEnv = process.env): KontrolServiceComponent[] {
  const files = loadKontrolFiles(env);
  return validateServiceComponents(files.config.serviceComponents);
}

export function renderServiceComponentUnit(component: KontrolServiceComponent, options: {
  artifactPath: string;
  buildId: string;
  environmentFile: string;
  workingDirectory: string;
  coreServiceName?: string;
  aggregateTargetName?: string;
  instanceId?: string;
}): string {
  const isWebUiTunnel = component.kind === "tunnel" && component.authority === "webui";
  const command = component.kind === "tunnel"
    ? (isWebUiTunnel ? withWebUiTunnelAuth(component.command) : withTunnelReviewerAuth(component.command))
    : component.command;
  return renderComponentServiceUnit({
    serviceName: componentServiceName(component.name, options.instanceId),
    kind: component.kind,
    authority: component.authority,
    description: component.kind === "tunnel"
      ? (isWebUiTunnel
        ? `Kontrol Supervisor Narrow WebUI Tunnel (${component.name})`
        : `Kontrol Secure MCP Tunnel (${component.name})`)
      : `Kontrol ACP adapter (${component.name})`,
    command,
    artifactPath: options.artifactPath,
    buildId: options.buildId,
    environmentFile: options.environmentFile,
    workingDirectory: options.workingDirectory,
    ...(options.coreServiceName ? { coreServiceName: options.coreServiceName } : {}),
    ...(options.aggregateTargetName ? { aggregateTargetName: options.aggregateTargetName } : {}),
    ...(component.env ? { env: component.env } : {}),
  });
}

export function renderComponentServiceUnit(options: {
  serviceName: string;
  description: string;
  command: string[];
  kind: "adapter" | "tunnel";
  authority?: "human" | "webui";
  artifactPath: string;
  buildId: string;
  environmentFile: string;
  workingDirectory: string;
  coreServiceName?: string;
  aggregateTargetName?: string;
  env?: Record<string, string>;
}): string {
  const targetName = options.aggregateTargetName?.trim() || "kontrol.target";
  const coreUnit = options.coreServiceName?.trim() || "kontrol-core.service";
  const execArgs = options.command.map((part) => {
    const substituted = part.replaceAll("@ARTIFACT", options.artifactPath);
    return /[\s"]/.test(substituted) ? systemdQuote(substituted) : substituted;
  }).join(" ");
  const artifactCli = joinArtifactCli(options.artifactPath);
  const startupGate = options.kind === "tunnel"
    ? [`ExecStartPre=/usr/bin/env node ${systemdQuote(artifactCli)} service wait-core-ready --timeout-ms ${TUNNEL_CORE_WAIT_TIMEOUT_MS}`]
    : [];
  return [
    "[Unit]",
    `Description=${options.description}`,
    `PartOf=${targetName}`,
    `After=${coreUnit}`,
    "StartLimitIntervalSec=60",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${options.workingDirectory}`,
    `EnvironmentFile=${options.environmentFile}`,
    ...(options.kind === "tunnel" && options.authority === "webui"
      ? [`UnsetEnvironment=${WEBUI_TUNNEL_UNSET_ENV.join(" ")}`]
      : []),
    `Environment=${systemdQuote(`KONTROL_LAUNCHER=systemd`)}`,
    `Environment=${systemdQuote(`KONTROL_EXPECTED_BUILD_ID=${options.buildId}`)}`,
    `Environment=${systemdQuote(`KONTROL_ARTIFACT_PATH=${options.artifactPath}`)}`,
    `Environment=${systemdQuote(`KONTROL_LAUNCH_GENERATION_ID=${options.buildId}`)}`,
    ...Object.entries(options.env ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `Environment=${systemdQuote(`${k}=${v.replaceAll("@ARTIFACT", options.artifactPath)}`)}`),
    ...startupGate,
    `ExecStart=/usr/bin/env ${execArgs}`,
    "Restart=on-failure",
    "RestartSec=5",
    "KillMode=control-group",
    "",
    "[Install]",
    `WantedBy=${targetName}`,
    "",
  ].join("\n");
}

export function renderKontrolTargetUnit(memberUnits: string[], coreUnit: string): string {
  const wanted = [...new Set([coreUnit, ...memberUnits])];
  return [
    "[Unit]",
    "Description=Kontrol control plane (core + configured adapters/tunnel)",
    `Wants=${wanted.join(" ")}`,
    `Requires=${coreUnit}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function renderUserServiceUnit(options: {
  serviceName: string;
  artifactPath: string;
  buildId: string;
  schemaVersion: number;
  maxReadableSchemaVersion: number;
  deploymentId: string;
  stateDir: string;
  environmentFile: string;
  workingDirectory: string;
  aggregateTargetName?: string;
}): string {
  const targetName = options.aggregateTargetName?.trim() || "kontrol.target";
  const artifactCli = joinArtifactCli(options.artifactPath);
  return [
    "[Unit]",
    "Description=Kontrol local MCP core",
    `PartOf=${targetName}`,
    "StartLimitIntervalSec=60",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${options.workingDirectory}`,
    `EnvironmentFile=${options.environmentFile}`,
    `Environment=${systemdQuote("KONTROL_LAUNCHER=systemd")}`,
    `Environment=${systemdQuote(`KONTROL_EXPECTED_BUILD_ID=${options.buildId}`)}`,
    `Environment=${systemdQuote(`KONTROL_EXPECTED_SCHEMA_VERSION=${options.schemaVersion}`)}`,
    `Environment=${systemdQuote(`KONTROL_EXPECTED_MAX_SCHEMA_VERSION=${options.maxReadableSchemaVersion}`)}`,
    `Environment=${systemdQuote(`KONTROL_DEPLOYMENT_ID=${options.deploymentId}`)}`,
    `Environment=${systemdQuote(`KONTROL_ARTIFACT_PATH=${options.artifactPath}`)}`,
    `Environment=${systemdQuote(`KONTROL_STATE_DIR=${options.stateDir}`)}`,
    `ExecStart=/usr/bin/env node ${systemdQuote(artifactCli)} serve`,
    "Restart=on-failure",
    `RestartPreventExitStatus=${SCHEMA_INCOMPATIBLE_EXIT_CODE}`,
    "RestartSec=5",
    "KillMode=control-group",
    "Nice=0",
    "CPUWeight=100",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}
