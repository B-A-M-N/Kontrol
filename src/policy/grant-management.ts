/**
 * Policy grant listing and single/bulk revocation MCP tool registrations.
 */
import * as z from "zod/v4";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { workspaceAppModelAndAppMeta } from "../bridge/shared.js";
import type { ApprovalScope } from "../policy.js";
import {
  authorityErrorResponse,
  grantAuthorizedForAuthority,
  ownerPrincipalId,
  resolvePolicyReviewerAuthority,
} from "./reviewer-authority.js";
import {
  registerMutationPolicyTool,
  runAtomicPersistence,
  type PolicyToolConfig,
} from "./types.js";

export function registerPolicyGrantTools(server: McpServer, config: PolicyToolConfig): void {
  registerAppTool(
    server,
    "list_policy_grants",
    {
      title: "List policy grants",
      description: "List durable effective policy approvals. Reviewer-only; scope filters are optional.",
      inputSchema: {
        scope: z.enum(["work_session", "workspace"]).optional(),
        scopeId: z.string().min(1).optional(),
        workspaceId: z.string().min(1).optional().describe("Return effective workspace grants and work-session grants for this workspace, in bounded pages."),
        afterId: z.string().min(1).optional().describe("Cursor from the previous workspace-scoped grant page."),
        limit: z.number().int().min(1).max(200).optional(),
      },
      outputSchema: {
        grants: z.array(z.object({
          id: z.string(),
          principalId: z.string(),
          scope: z.string(),
          scopeId: z.string(),
          approvalKey: z.string(),
          createdAt: z.string(),
          expiresAt: z.string().optional(),
          reviewerId: z.string().optional(),
        })),
        nextCursor: z.string().optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ scope, scopeId, workspaceId, afterId, limit }) => {
      const authority = resolvePolicyReviewerAuthority(config);
      if (authority.kind === "none") return authorityErrorResponse(authority);
      const scopedOwner = authority.ownerContextId;
      if (workspaceId) {
        if (scope || scopeId) {
          return { content: [{ type: "text" as const, text: "Workspace-scoped grant listing cannot be combined with scope filters." }], isError: true };
        }
        const page = config.policyEngine.listGrantsForWorkspace(workspaceId, afterId, limit, scopedOwner, ownerPrincipalId(config));
        const grants = page.grants.filter((grant) => grantAuthorizedForAuthority(config, authority, grant));
        return {
          content: [{ type: "text" as const, text: `${grants.length} effective policy grant(s) in this page.` }],
          structuredContent: { grants, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
        };
      }
      if (afterId) {
        return { content: [{ type: "text" as const, text: "afterId requires workspaceId." }], isError: true };
      }
      const grants = config.policyEngine.listGrants(scope as ApprovalScope | undefined, scopeId)
        .filter((grant) => grantAuthorizedForAuthority(config, authority, grant));
      return { content: [{ type: "text" as const, text: `${grants.length} effective policy grant(s).` }], structuredContent: { grants } };
    },
  );

  registerMutationPolicyTool(
    server,
    "revoke_policy_grant",
    {
      title: "Revoke policy grant",
      description:
        "Revoke EXACTLY ONE durable policy approval by its grant id (the id returned by list_policy_grants). "
        + "Other grants in the same scope are untouched. To revoke every grant in a scope at once, use "
        + "revoke_policy_grants instead. Reviewer-only.",
      inputSchema: {
        grantId: z.string().min(1).describe("Exact grant id from list_policy_grants."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { status: z.string(), grantId: z.string() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    config,
    async ({ grantId }) => {
      const grant = config.policyEngine.listGrants().find((candidate) => candidate.id === grantId);
      const authority = resolvePolicyReviewerAuthority(config);
      if (authority.kind === "none") return authorityErrorResponse(authority);
      if (!grant) {
        return { content: [{ type: "text" as const, text: `Unknown or already-revoked policy grant: ${grantId}.` }], isError: true };
      }
      if (!grantAuthorizedForAuthority(config, authority, grant)) {
        return { content: [{ type: "text" as const, text: "Forbidden: policy grant is outside this reviewer's authorized scope." }], isError: true };
      }
      runAtomicPersistence(config, () => {
        config.policyEngine.revokeGrant(grantId);
        config.eventStore.appendEvent({
          type: "policy.grants.revoked",
          sessionId: grant.scopeId,
          payload: {
            scope: grant.scope,
            scopeId: grant.scopeId,
            grantId,
            principalId: grant.principalId,
            ownerContextId: authority.ownerContextId,
            exact: true,
          },
        });
      });
      return {
        content: [{ type: "text" as const, text: `Revoked policy grant ${grantId} (${grant.scope}:${grant.scopeId}).` }],
        structuredContent: { status: "revoked", grantId },
      };
    },
  );

  registerMutationPolicyTool(
    server,
    "revoke_policy_grants",
    {
      title: "Revoke policy grants (bulk)",
      description:
        "BULK: revoke ALL durable policy approvals for an exact work session or workspace scope — every grant, "
        + "every principal, every approval key in that scope. For a single grant, use revoke_policy_grant with "
        + "the grant id. Reviewer-only.",
      inputSchema: {
        scope: z.enum(["work_session", "workspace"]),
        scopeId: z.string().min(1),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { status: z.string(), scope: z.string(), scopeId: z.string() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    config,
    async ({ scope, scopeId }) => {
      const authority = resolvePolicyReviewerAuthority(config);
      if (authority.kind === "none") return authorityErrorResponse(authority);
      const grants = config.policyEngine.listGrants(scope as ApprovalScope | undefined, scopeId);
      if (grants.some((grant) => !grantAuthorizedForAuthority(config, authority, grant))) {
        return { content: [{ type: "text" as const, text: "Forbidden: scope contains grants outside this reviewer's authorized scope." }], isError: true };
      }
      runAtomicPersistence(config, () => {
        config.policyEngine.revokeScope(scope as ApprovalScope, scopeId);
        config.eventStore.appendEvent({
          type: "policy.grants.revoked",
          sessionId: scopeId,
          payload: { scope, scopeId, bulk: true, ownerContextId: authority.ownerContextId },
        });
      });
      return { content: [{ type: "text" as const, text: `Revoked ${scope} policy grants for ${scopeId}.` }], structuredContent: { status: "revoked", scope, scopeId } };
    },
  );
}
