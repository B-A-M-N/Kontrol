/**
 * Kontrol-authoritative translator for inbound `acp-native-surface` HostActions.
 *
 * Native TUI hosts emit semantic host actions (`tui.select_permission`,
 * `tui.deny_permission`, `tui.cancel_turn`, `tui.submit_prompt`, etc.).
 * Under Kontrol, these MUST route through Kontrol's authenticated MCP
 * control-plane tools — never directly to an ACP subprocess.
 */
import type { NativeSurfaceHostAction } from "./types.js";

export type KontrolHostActionTranslation =
  | {
      supported: true;
      authority: "kontrol";
      tool: "provide_policy_approval" | "cancel_work_session" | "provide_review_feedback" | "resolve_agent_message";
      arguments: Record<string, unknown>;
    }
  | {
      supported: false;
      authority: "kontrol";
      reason: string;
    };

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function translateNativeSurfaceHostAction(
  hostAction: NativeSurfaceHostAction,
  context: { workSessionId: string; workspaceId?: string },
): KontrolHostActionTranslation {
  const payload = hostAction.payload ?? {};

  switch (hostAction.action) {
    case "tui.select_permission": {
      const approvalId = asString(payload.approvalId) ?? asString(payload.request_id);
      const optionId = asString(payload.optionId) ?? asString(payload.option_id) ?? asString(payload.decision);
      if (!approvalId || !optionId) {
        return {
          supported: false,
          authority: "kontrol",
          reason: "tui.select_permission requires approvalId/request_id and optionId/option_id.",
        };
      }
      return {
        supported: true,
        authority: "kontrol",
        tool: "provide_policy_approval",
        arguments: {
          approvalId,
          decision: optionId,
          ...(asString(payload.reason) ? { reason: asString(payload.reason) } : {}),
        },
      };
    }

    case "tui.deny_permission": {
      const approvalId = asString(payload.approvalId) ?? asString(payload.request_id);
      if (!approvalId) {
        return {
          supported: false,
          authority: "kontrol",
          reason: "tui.deny_permission requires approvalId/request_id.",
        };
      }
      return {
        supported: true,
        authority: "kontrol",
        tool: "provide_policy_approval",
        arguments: {
          approvalId,
          decision: "deny",
          ...(asString(payload.reason) ? { reason: asString(payload.reason) } : {}),
        },
      };
    }

    case "tui.cancel_turn": {
      const sessionId = asString(hostAction.session_id) ?? context.workSessionId;
      return {
        supported: true,
        authority: "kontrol",
        tool: "cancel_work_session",
        arguments: {
          sessionId,
          ...(asString(payload.reason) ? { reason: asString(payload.reason) } : {}),
        },
      };
    }

    case "tui.submit_prompt": {
      const text = asString(payload.text) ?? asString(payload.prompt) ?? asString(payload.feedback);
      if (!text) {
        return {
          supported: false,
          authority: "kontrol",
          reason: "tui.submit_prompt requires non-empty text/prompt.",
        };
      }
      const messageId = asString(payload.messageId);
      if (messageId) {
        return {
          supported: true,
          authority: "kontrol",
          tool: "resolve_agent_message",
          arguments: {
            messageId,
            reply: text,
          },
        };
      }
      const sessionId = asString(hostAction.session_id) ?? context.workSessionId;
      return {
        supported: true,
        authority: "kontrol",
        tool: "provide_review_feedback",
        arguments: {
          sessionId,
          decision: "changes_requested",
          feedback: text,
        },
      };
    }

    default:
      return {
        supported: false,
        authority: "kontrol",
        reason: `Host action "${hostAction.action}" is controlled by Kontrol work-session lifecycle rather than direct ACP transport.`,
      };
  }
}
