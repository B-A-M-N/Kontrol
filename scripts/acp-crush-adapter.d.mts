export declare function resolveCrushMcpUrl(options?: {
  mcpUrl?: string;
  acpUrl?: string;
}): string;

export declare function workerEnvironment(
  run: {
    workspaceSessionId?: string;
    workSessionId?: string;
    workerControlFile?: string;
  },
  endpointEnv?: {
    KONTROL_MCP_URL?: string;
    KONTROL_ACP_URL?: string;
  },
): Record<string, string>;

export declare function prepareGuardedCrushLaunch<TLaunch = { command: string; args: string[]; env: Record<string, string> }>(options: {
  run: { workSessionId?: string; workspaceSessionId?: string };
  endpointEnv?: { KONTROL_MCP_URL?: string; KONTROL_ACP_URL?: string };
  prepareCredential: () => void | Promise<void>;
  buildLaunch: () => TLaunch;
  persistReceipt: (launch: TLaunch) => void | Promise<void>;
  cleanupCredential: () => void;
}): Promise<TLaunch>;
