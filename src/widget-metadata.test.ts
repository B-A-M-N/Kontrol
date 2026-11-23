import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "kontrol-widget-metadata-"));
const appArtifactPath = join(root, "workspace-app.html");
const previousAppArtifactPath = process.env.KONTROL_WORKSPACE_APP_HTML_PATH;
writeFileSync(appArtifactPath, [
  "<!doctype html>",
  '<html lang="en"><head><meta charset="UTF-8"><title>Kontrol Diff</title>',
  "<style>#app{color:red}</style></head><body><main id=\"app\"></main>",
  "<script>window.__KONTROL_WORKSPACE_APP_BOOTSTRAPPED=true;</script></body></html>",
].join("\n"));
// Several server modules resolve Workspace App metadata during import. Keep
// this metadata-only test independent of the later production UI build.
process.env.KONTROL_WORKSPACE_APP_HTML_PATH = appArtifactPath;
try {
  const [
    { Client },
    { InMemoryTransport },
    { createMcpServer },
    { loadConfig },
    { createReviewCheckpointManager },
    { ProcessSessionManager },
    { WorkspaceRegistry },
    { workspaceAppModelAndAppMeta },
  ] = await Promise.all([
    import("@modelcontextprotocol/client"),
    import("@modelcontextprotocol/server"),
    import("./mcp/workspace-server.js"),
    import("./config.js"),
    import("./review-checkpoints.js"),
    import("./process-sessions.js"),
    import("./workspaces.js"),
    import("./bridge/shared.js"),
  ]);
  const bridgeCallableMeta = workspaceAppModelAndAppMeta() as { ui?: Record<string, unknown>; "openai/outputTemplate"?: string };
  // P0 correction: workflow tools stay Workspace-App-callable AND
  // model-callable; the old app-only visibility hid the review/delegation
  // workflow from the model entirely.
  assert.deepEqual(bridgeCallableMeta.ui?.visibility, ["model", "app"], "bridge workflow tools remain callable from the Workspace App and the model");
  assert.equal(bridgeCallableMeta.ui?.resourceUri, undefined, "bridge data tools must not select the Workspace App renderer");
  assert.equal(bridgeCallableMeta["openai/outputTemplate"], undefined, "bridge data tools must not advertise a ChatGPT renderer");
  mkdirSync(join(root, "src"), { recursive: true });
  for (const mode of ["changes", "full"] as const) {
    const config = loadConfig({
      KONTROL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "kontrol-hermetic-config-")),
      KONTROL_ALLOWED_ROOTS: root,
      KONTROL_WORKTREE_ROOT: join(root, `.worktrees-${mode}`),
      KONTROL_AGENT_DIR: join(root, `.agent-${mode}`),
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_TUNNEL_REVIEWER_SECRET: `reviewer-${"x".repeat(48)}`,
      KONTROL_ACP_ENABLED: "false",
      KONTROL_POLICY_MODE: mode === "full" ? "ask" : "allow",
      KONTROL_LOG_LEVEL: "error",
      KONTROL_LOG_REQUESTS: "0",
      KONTROL_WIDGETS: mode,
      KONTROL_TOOL_MODE: "full",
      PORT: "1",
    });
    const workspaces = new WorkspaceRegistry(config);
    const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(root, `.snapshots-${mode}`) });
    const processSessions = new ProcessSessionManager({ childEnvironmentAllowlist: [] });
    const server = createMcpServer(
      config,
      workspaces,
      checkpoints,
      processSessions,
      undefined,
      undefined,
      {} as never,
      undefined,
      undefined,
      {} as never,
    );
    const client = new Client({ name: `widget-metadata-${mode}`, version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
      const workspaceMeta = byName.get("open_workspace")?._meta as Record<string, any> | undefined;
      assert.equal(workspaceMeta?.ui, undefined, "open_workspace returns structured workspace data and must not select the app renderer");
      assert.equal(workspaceMeta?.["openai/outputTemplate"], undefined, "new tool metadata must not advertise a legacy output template");
      const opened = await client.callTool({ name: "open_workspace", arguments: { path: root, mode: "checkout" } });
      assert.equal((opened.structuredContent as Record<string, unknown> | undefined)?.tool, "open_workspace", "open_workspace structured result must carry a validated discriminator");
      assert.equal(opened._meta?.tool, "open_workspace", "open_workspace must carry the host metadata discriminator");
      const showUi = byName.get("show_workspace_ui");
      assert.ok(showUi, `${mode} mode must expose the on-demand workspace UI tool`);
      const appResources = await import("./workspace-app-resource.js");
      const showUiMeta = showUi._meta as { ui?: { resourceUri?: string }; "openai/outputTemplate"?: string } | undefined;
      assert.equal(showUiMeta?.ui?.resourceUri, appResources.WORKSPACE_APP_URI, "show_workspace_ui must advertise the canonical modern Workspace App resource");
      assert.equal(showUiMeta?.["openai/outputTemplate"], appResources.WORKSPACE_APP_URI,
        "show_workspace_ui must point openai/outputTemplate at the exact same canonical modern Workspace App resource");
      for (const name of ["read", "grep", "ls", "poll_process"]) {
        const toolMeta = byName.get(name)?._meta as Record<string, unknown> | undefined;
        const ui = toolMeta?.ui as { resourceUri?: string; visibility?: string[] } | undefined;
        assert.equal(Boolean(ui), mode === "full", `${name} app-callable metadata must follow ${mode} mode`);
        assert.equal(ui?.resourceUri, undefined, `${name} must not advertise the Workspace App as its result renderer`);
        assert.equal(toolMeta?.["openai/outputTemplate"], undefined, `${name} must not select a ChatGPT renderer`);
        if (mode === "full") assert.deepEqual(ui?.visibility, ["app"], `${name} must be callable from the app`);
      }
      for (const name of ["bash", "exec_command", "write", "edit"]) {
        const toolMeta = byName.get(name)?._meta as Record<string, unknown> | undefined;
        const ui = toolMeta?.ui as { resourceUri?: string; visibility?: string[] } | undefined;
        if (mode === "full") {
          // mode=full runs with KONTROL_POLICY_MODE=ask, so policy-gated
          // execution tools advertise conditional-approval renderer metadata.
          assert.equal(ui?.resourceUri, appResources.WORKSPACE_APP_URI, `${name} must advertise conditional-approval Workspace App URI when policy can ask`);
          assert.equal(toolMeta?.["openai/outputTemplate"], appResources.WORKSPACE_APP_URI, `${name} openai/outputTemplate must match canonical Workspace App URI`);
          assert.equal(toolMeta?.["kontrol/rendererMode"], "conditional_approval", `${name} must declare conditional_approval renderer mode`);
          assert.deepEqual(ui?.visibility, ["model", "app"], `${name} must remain callable from model and app`);
        } else {
          // mode=changes here runs with KONTROL_POLICY_MODE=allow, so policy cannot ask.
          assert.equal(ui?.resourceUri, undefined, `${name} must not advertise renderer when policy cannot ask`);
          assert.equal(toolMeta?.["openai/outputTemplate"], undefined, `${name} must not advertise outputTemplate when policy cannot ask`);
        }
      }
      const showChangesMeta = byName.get("show_changes")?._meta as Record<string, unknown> | undefined;
      const showChangesUi = showChangesMeta?.ui as { resourceUri?: string } | undefined;
      assert.equal(showChangesUi?.resourceUri, appResources.WORKSPACE_APP_URI, "show_changes is a deliberate render entry point");
      assert.equal(showChangesMeta?.["openai/outputTemplate"], appResources.WORKSPACE_APP_URI);
      assert.equal(byName.has("show_changes"), true, `${mode} mode must expose show_changes for explicit aggregate review`);
      if (mode === "full") {
        const approvalCenterMeta = byName.get("open_approval_center")?._meta as Record<string, unknown> | undefined;
        const approvalCenterUi = approvalCenterMeta?.ui as { resourceUri?: string; visibility?: string[] } | undefined;
        assert.equal(approvalCenterUi?.resourceUri, appResources.WORKSPACE_APP_URI, "open_approval_center is a deliberate render entry point");
        assert.equal(approvalCenterMeta?.["openai/outputTemplate"], appResources.WORKSPACE_APP_URI);
        const pendingApprovalsUi = byName.get("list_pending_approvals")?._meta?.ui as { resourceUri?: string; visibility?: string[] } | undefined;
        // P0 correction: approval data tools stay app-callable AND
        // model-callable; the old app-only visibility hid them from the model.
        assert.deepEqual(pendingApprovalsUi?.visibility, ["model", "app"], "pending approval data remains callable from the app and the model");
        assert.equal(pendingApprovalsUi?.resourceUri, undefined, "approval data must not select the app renderer");
      }
      const workspaceAppResource = appResources.workspaceAppResourceMeta();
      assert.deepEqual(workspaceAppResource.ui.permissions, { clipboardWrite: {} }, "Workspace App must request optional clipboard-write permission under _meta.ui without assuming it is granted");
      assert.equal("permissions" in workspaceAppResource, false, "resource metadata must not expose permissions at the root");
    } finally {
      await client.close();
      await server.close();
      await checkpoints.drain();
    }
  }
} finally {
  if (previousAppArtifactPath === undefined) delete process.env.KONTROL_WORKSPACE_APP_HTML_PATH;
  else process.env.KONTROL_WORKSPACE_APP_HTML_PATH = previousAppArtifactPath;
  rmSync(root, { recursive: true, force: true });
}

console.log("widget-metadata.test.ts: all assertions passed");
