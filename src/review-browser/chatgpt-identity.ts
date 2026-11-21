/**
 * Versioned ChatGPT URL & conversation/project identity parser (P0.10, P0.12).
 *
 * Single source of truth used by:
 *   - target-binding.ts
 *   - chatgpt-page-driver.ts
 *   - chatgpt-project-driver.ts
 *   - browser-controller.ts
 *
 * Supports both ordinary conversations (`/c/<conv>`) and Project-scoped
 * conversations (`/g/<projectKey>/c/<conv>`) without duplicating regexes.
 */
import { createHash } from "node:crypto";

export interface ChatGptConversationIdentity {
  conversationKey: string;
  projectKey?: string;
  canonicalUrl: string;
}

export interface ChatGptProjectIdentity {
  projectKey: string;
  canonicalUrl: string;
  conversationKey?: string;
}

const CHATGPT_HOSTS = new Set(["chatgpt.com", "www.chatgpt.com"]);
const ORDINARY_CONV_PATH = /^\/c\/([A-Za-z0-9_-]{8,160})\/?$/;
const PROJECT_CONV_PATH = /^\/g\/(g-p-[A-Za-z0-9_-]{4,160})\/c\/([A-Za-z0-9_-]{8,160})\/?$/;
const PROJECT_ROOT_PATH = /^\/g\/(g-p-[A-Za-z0-9_-]{4,160})(?:\/project)?\/?$/;

export const ChatGptProjectIdentityParserV1 = {
  version: 1 as const,

  parseConversation(rawUrl: string): ChatGptConversationIdentity | undefined {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return undefined;
    }
    if (
      parsed.protocol !== "https:"
      || !CHATGPT_HOSTS.has(parsed.hostname.toLowerCase())
      || parsed.username
      || parsed.password
    ) {
      return undefined;
    }

    const projectMatch = parsed.pathname.match(PROJECT_CONV_PATH);
    if (projectMatch) {
      const projectKey = projectMatch[1]!;
      const conversationKey = projectMatch[2]!;
      return {
        conversationKey,
        projectKey,
        canonicalUrl: `https://chatgpt.com/g/${projectKey}/c/${conversationKey}`,
      };
    }

    const ordinaryMatch = parsed.pathname.match(ORDINARY_CONV_PATH);
    if (ordinaryMatch) {
      const conversationKey = ordinaryMatch[1]!;
      return {
        conversationKey,
        canonicalUrl: `https://chatgpt.com/c/${conversationKey}`,
      };
    }

    return undefined;
  },

  parseProject(rawUrl: string): ChatGptProjectIdentity | undefined {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return undefined;
    }
    if (
      parsed.protocol !== "https:"
      || !CHATGPT_HOSTS.has(parsed.hostname.toLowerCase())
      || parsed.username
      || parsed.password
    ) {
      return undefined;
    }

    const convMatch = parsed.pathname.match(PROJECT_CONV_PATH);
    if (convMatch) {
      const projectKey = convMatch[1]!;
      return {
        projectKey,
        canonicalUrl: `https://chatgpt.com/g/${projectKey}/project`,
        conversationKey: convMatch[2]!,
      };
    }

    const rootMatch = parsed.pathname.match(PROJECT_ROOT_PATH);
    if (rootMatch) {
      const projectKey = rootMatch[1]!;
      return {
        projectKey,
        canonicalUrl: `https://chatgpt.com/g/${projectKey}/project`,
      };
    }

    return undefined;
  },

  fingerprint(conversationKey: string, projectKey?: string): string {
    if (projectKey) {
      return createHash("sha256")
        .update(`kontrol-review-project-conversation-v1\0${projectKey}\0${conversationKey}`)
        .digest("hex");
    }
    return createHash("sha256")
      .update(`kontrol-review-conversation-v1\0${conversationKey}`)
      .digest("hex");
  },
};
