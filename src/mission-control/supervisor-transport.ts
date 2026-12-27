import type { MissionControlPorts } from "./service.js";
import type { BeginMissionInput, MissionCaller } from "./types.js";
import type { WebUiReviewBootstrapPlan } from "../webui-projects/types.js";

type SupervisorTransportPorts = Pick<MissionControlPorts, "webuiReviewBootstrap" | "resolveWebUiSettlementMode">;
type SupervisorOptions = Pick<BeginMissionInput,
  "workspaceSessionId" | "decisionMode" | "webuiProvider" | "webuiConversationMode" | "webuiSettlementMode" | "pinnedTargetId">;

/** Plan supervisor delivery only; the submission review route is a separate authority. */
export async function planMissionSupervisorTransport(
  input: SupervisorOptions,
  caller: MissionCaller,
  ports: SupervisorTransportPorts,
): Promise<WebUiReviewBootstrapPlan | undefined> {
  if (input.decisionMode !== "webui_guarded") return undefined;
  const bootstrap = ports.webuiReviewBootstrap;
  if (!bootstrap) throw new Error("webui_setup_required (bootstrap_unavailable): WebUI review bootstrap is unavailable; refusing to dispatch worker without supervisor transport.");
  const settlementMode = input.webuiSettlementMode ?? ports.resolveWebUiSettlementMode?.(input.webuiProvider ?? "chatgpt");
  const result = await bootstrap.preflight({
    workspaceSessionId: input.workspaceSessionId,
    operatorPrincipalId: caller.principalId ?? "",
    ownerContextId: caller.ownerContextId ?? caller.principalId,
    provider: input.webuiProvider,
    purpose: "supervisor_transport",
    ...(settlementMode ? { settlementMode } : {}),
    conversationMode: input.webuiConversationMode,
    pinnedTargetId: input.pinnedTargetId,
  });
  if (!result.ok) throw new Error(`webui_setup_required (${result.code}): ${result.message}`);
  return result.plan;
}

export async function attachMissionSupervisorTransport(
  workSessionId: string,
  plan: WebUiReviewBootstrapPlan,
  requested: SupervisorOptions["webuiSettlementMode"],
  ports: SupervisorTransportPorts,
): Promise<void> {
  if (!ports.webuiReviewBootstrap) throw new Error("WebUI supervisor bootstrap disappeared after preflight.");
  await ports.webuiReviewBootstrap.attachToWorkSession(workSessionId, plan, {
    purpose: "supervisor_transport",
    settlementMode: plan.settlementMode ?? requested ?? ports.resolveWebUiSettlementMode?.(plan.provider) ?? "reviewer_only",
  });
}
