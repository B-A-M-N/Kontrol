/**
 * `kontrol tunnel` — first-class CLI lifecycle for the OpenAI Secure MCP Tunnel.
 * Supports:
 *   kontrol tunnel run [--authority human|webui] [tunnel-args...]
 *   kontrol tunnel doctor [--authority human|webui] [--json]
 *   kontrol tunnel status [--json]
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { loadKontrolFiles, type KontrolFiles } from "../user-config.js";

const WEBUI_TUNNEL_PASSTHROUGH_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

export type TunnelAuthority = "human" | "webui";

export interface TunnelResolution {
  authority: TunnelAuthority;
  bin: string;
  binAvailable: boolean;
  profile: string;
  tunnelId?: string;
  secretConfigured: boolean;
  secretValid: boolean;
  secretName: string;
  childEnv: NodeJS.ProcessEnv;
  args: string[];
}

export function resolveTunnelBinary(env: NodeJS.ProcessEnv = process.env): { bin: string; available: boolean } {
  const explicit = env.KONTROL_TUNNEL_CLIENT_BIN?.trim();
  if (explicit) {
    return { bin: explicit, available: existsSync(explicit) };
  }
  const defaultBin = "tunnel-client";
  const probe = spawnSync("which", [defaultBin], { encoding: "utf8" });
  return { bin: defaultBin, available: probe.status === 0 };
}

export function resolveTunnelPlan(
  rawArgs: string[],
  env: NodeJS.ProcessEnv = process.env,
  filesOverride?: KontrolFiles,
): TunnelResolution {
  const args = [...rawArgs];
  let authority: TunnelAuthority = (env.KONTROL_TUNNEL_AUTHORITY as TunnelAuthority) || "human";
  const authorityIdx = args.indexOf("--authority");
  if (authorityIdx !== -1 && authorityIdx + 1 < args.length) {
    const val = args[authorityIdx + 1]?.toLowerCase();
    if (val === "human" || val === "webui") {
      authority = val;
    } else {
      throw new Error(`Invalid --authority "${val}": must be "human" or "webui".`);
    }
    args.splice(authorityIdx, 2);
  } else {
    const eqIdx = args.findIndex((a) => a.startsWith("--authority="));
    if (eqIdx !== -1) {
      const val = args[eqIdx]!.slice("--authority=".length).toLowerCase();
      if (val === "human" || val === "webui") {
        authority = val;
      } else {
        throw new Error(`Invalid --authority "${val}": must be "human" or "webui".`);
      }
      args.splice(eqIdx, 1);
    }
  }

  const files = filesOverride ?? loadKontrolFiles(env);
  const { bin, available: binAvailable } = resolveTunnelBinary(env);

  let profile = authority === "webui"
    ? (env.KONTROL_WEBUI_TUNNEL_PROFILE ?? "kontrol_supervisor_mcp")
    : (env.KONTROL_TUNNEL_PROFILE ?? "sample_mcp_with_dcr");
  const profileIdx = args.indexOf("--profile");
  if (profileIdx !== -1 && profileIdx + 1 < args.length) {
    profile = args[profileIdx + 1]!;
  }

  let tunnelId = authority === "webui"
    ? env.KONTROL_WEBUI_TUNNEL_ID?.trim()
    : env.KONTROL_TUNNEL_ID?.trim();
  const idIdx = args.indexOf("--control-plane.tunnel-id");
  if (idIdx !== -1 && idIdx + 1 < args.length) {
    tunnelId = args[idIdx + 1]!;
  }

  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of WEBUI_TUNNEL_PASSTHROUGH_ENV) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }

  let secretConfigured = false;
  let secretValid = false;
  let secretName = "";

  if (authority === "webui") {
    secretName = "KONTROL_WEBUI_REVIEWER_SECRET";
    const webuiSecret = env.KONTROL_WEBUI_REVIEWER_SECRET?.trim() || files.auth.webuiReviewerSecret?.trim();
    if (webuiSecret) {
      secretConfigured = true;
      if (webuiSecret.length >= 32 && webuiSecret !== files.auth.tunnelReviewerSecret) {
        secretValid = true;
        childEnv.KONTROL_WEBUI_REVIEWER_SECRET = webuiSecret;
      }
    }
  } else {
    secretName = "KONTROL_TUNNEL_REVIEWER_SECRET";
    const tunnelSecret = env.KONTROL_TUNNEL_REVIEWER_SECRET?.trim()
      || env.KONTROL_ACP_REVIEWER_SECRET?.trim()
      || files.auth.tunnelReviewerSecret?.trim();
    if (tunnelSecret) {
      secretConfigured = true;
      if (tunnelSecret.length >= 32) {
        secretValid = true;
        childEnv.KONTROL_TUNNEL_REVIEWER_SECRET = tunnelSecret;
      }
    }
  }

  const tunnelArgs = [
    "--profile", profile,
    "--harpoon.hosts-include-loopback=false",
    ...(tunnelId ? ["--control-plane.tunnel-id", tunnelId] : []),
    ...(authority === "webui"
      ? ["--mcp.extra-headers", "X-Kontrol-WebUI-Reviewer-Token: env:KONTROL_WEBUI_REVIEWER_SECRET"]
      : ["--mcp.extra-headers", "X-Kontrol-Tunnel-Reviewer: env:KONTROL_TUNNEL_REVIEWER_SECRET"]),
    ...args.filter((a) => !["--profile", "--control-plane.tunnel-id"].includes(a) && !a.startsWith("--profile=") && !a.startsWith("--control-plane.tunnel-id=")),
  ];

  return {
    authority,
    bin,
    binAvailable,
    profile,
    tunnelId: tunnelId || undefined,
    secretConfigured,
    secretValid,
    secretName,
    childEnv,
    args: tunnelArgs,
  };
}

export async function runTunnelClient(
  rawArgs: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const plan = resolveTunnelPlan(rawArgs, env);
  if (!plan.binAvailable) {
    throw new Error(`Tunnel client binary "${plan.bin}" not found in PATH or KONTROL_TUNNEL_CLIENT_BIN.`);
  }
  if (!plan.secretConfigured) {
    if (plan.authority === "webui") {
      throw new Error("Missing webuiReviewerSecret in auth.json or KONTROL_WEBUI_REVIEWER_SECRET. Run 'kontrol webui setup' first.");
    } else {
      throw new Error("Missing tunnelReviewerSecret in auth.json or KONTROL_TUNNEL_REVIEWER_SECRET. Run 'kontrol init' first.");
    }
  }
  if (!plan.secretValid) {
    throw new Error(`${plan.secretName} must be at least 32 characters and distinct from other reviewer credentials.`);
  }

  return new Promise<number>((resolveExit, reject) => {
    const child = spawn(plan.bin, plan.args, {
      env: plan.childEnv,
      stdio: "inherit",
    });
    const onSigTerm = () => { child.kill("SIGTERM"); };
    const onSigInt = () => { child.kill("SIGINT"); };
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);
    const cleanup = () => {
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
    };
    child.on("error", (err) => {
      cleanup();
      reject(err);
    });
    child.on("exit", (code, signal) => {
      cleanup();
      if (signal) {
        resolveExit(128);
        return;
      }
      resolveExit(code ?? 1);
    });
  });
}

export function runTunnelDoctor(
  rawArgs: string[],
  env: NodeJS.ProcessEnv = process.env,
): { ok: boolean; checks: Record<string, { status: "PASS" | "WARN" | "FAIL"; detail: string }> } {
  const files = loadKontrolFiles(env);
  const plan = resolveTunnelPlan(rawArgs, env, files);
  const checks: Record<string, { status: "PASS" | "WARN" | "FAIL"; detail: string }> = {};

  checks.binary = {
    status: plan.binAvailable ? "PASS" : "FAIL",
    detail: plan.binAvailable ? `found ${plan.bin}` : `missing ${plan.bin} (install tunnel-client or set KONTROL_TUNNEL_CLIENT_BIN)`,
  };

  checks.authority = {
    status: "PASS",
    detail: `mode=${plan.authority} profile=${plan.profile}${plan.tunnelId ? ` tunnelId=${plan.tunnelId}` : ""}`,
  };

  checks.secret = {
    status: plan.secretValid ? "PASS" : "FAIL",
    detail: plan.secretValid
      ? `${plan.secretName} present (>=32 chars)`
      : plan.secretConfigured
        ? `${plan.secretName} invalid (<32 chars or reused)`
        : `${plan.secretName} missing in auth.json and environment`,
  };

  if (files.authExists) {
    try {
      const mode = lstatSync(files.authPath).mode & 0o777;
      checks.authPermissions = {
        status: (mode & 0o077) === 0 ? "PASS" : "FAIL",
        detail: `mode=${mode.toString(8)}${(mode & 0o077) === 0 ? "" : " (run 'kontrol auth repair-permissions')"}`
      };
    } catch (e: any) {
      checks.authPermissions = { status: "FAIL", detail: e.message };
    }
  }

  const ok = Object.values(checks).every((c) => c.status === "PASS");
  return { ok, checks };
}

export async function runTunnelCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "run";
  const rest = args.slice(1);

  if (sub === "run") {
    const code = await runTunnelClient(rest);
    process.exitCode = code;
    return;
  }

  if (sub === "doctor") {
    const report = runTunnelDoctor(rest);
    if (args.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log("Tunnel Doctor:");
      for (const [name, check] of Object.entries(report.checks)) {
        console.log(`  [${check.status}] ${name}: ${check.detail}`);
      }
      console.log(`Overall: ${report.ok ? "PASS" : "FAIL"}`);
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (sub === "status") {
    const files = loadKontrolFiles();
    const humanPlan = resolveTunnelPlan(["--authority", "human"], process.env, files);
    const webuiPlan = resolveTunnelPlan(["--authority", "webui"], process.env, files);
    const status = {
      human: {
        profile: humanPlan.profile,
        secretConfigured: humanPlan.secretValid,
      },
      webui: {
        profile: webuiPlan.profile,
        secretConfigured: webuiPlan.secretValid,
      },
      clientAvailable: humanPlan.binAvailable,
    };
    if (args.includes("--json")) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log("Kontrol Tunnel Status:");
      console.log(`  Binary available: ${status.clientAvailable}`);
      console.log(`  Human tunnel:     profile=${status.human.profile} secret=${status.human.secretConfigured ? "configured" : "missing"}`);
      console.log(`  WebUI tunnel:     profile=${status.webui.profile} secret=${status.webui.secretConfigured ? "configured" : "missing"}`);
    }
    return;
  }

  console.error(`Unknown tunnel subcommand "${sub}". Usage: kontrol tunnel run [--authority human|webui] | kontrol tunnel doctor | kontrol tunnel status`);
  process.exitCode = 2;
}
