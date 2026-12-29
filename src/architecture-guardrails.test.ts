/**
 * Architecture & single-authority guardrail test suite.
 *
 * Enforces structural invariants established by the Kontrol Architecture,
 * Recomposition, and Workflow Completion Pass so drift cannot silently
 * reintroduce duplicate route materializers, synthetic kontrol_ui threads,
 * provider-hardcoded browser sessions, process-local auth provider maps,
 * or reverse imports from `src/service.ts` into `src/deployment/*`.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  DEFAULT_REVIEW_LOOP_MAX_ROUNDS,
  DEFAULT_SUPERVISOR_MAX_ROUNDS,
  isActionableReviewerContext,
  resolveDefaultConversationMode,
} from "./review-routing/defaults.js";
import { normalizeAndValidateReviewRouteSpec } from "./review-routing/spec.js";

const SRC_ROOT = resolve(import.meta.dirname);

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

const allSrcFiles = walkTsFiles(SRC_ROOT);
const nonTestSrcFiles = allSrcFiles.filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx"));

function rel(file: string): string {
  return relative(SRC_ROOT, file).replace(/\\/g, "/");
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

// 1. Single route materializer: ONLY `src/review-routing/materializer.ts`
// (excluding low-level stores that define the methods) may call
// `reviewRoutes.configure(`, `ensureAutomatedTransportBinding(`, or
// `ensureInteractiveReviewThread(`.
{
  const forbiddenOutsideMaterializer = [
    /\breviewRoutes\.configure\s*\(/,
    /\bensureAutomatedTransportBinding\s*\(/,
    /\bensureInteractiveReviewThread\s*\(/,
  ];
  const allowedCallers = new Set([
    "review-routing/materializer.ts",
    "review-handoff/route-store.ts",
    "review-thread/thread-store.ts",
  ]);
  const violations: string[] = [];
  for (const file of nonTestSrcFiles) {
    const r = rel(file);
    if (allowedCallers.has(r)) continue;
    const code = stripComments(readFileSync(file, "utf8"));
    for (const pattern of forbiddenOutsideMaterializer) {
      if (pattern.test(code)) {
        violations.push(`${r} matches ${pattern}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Only src/review-routing/materializer.ts may orchestrate route/thread materialization, found violations: ${violations.join("; ")}`,
  );
  console.log("PASS guardrail-1: single ReviewRouteMaterializer authority enforced across src/");
}

// 2. ReviewRouteStore.createHandoff must never fabricate `kontrol_ui` / `pending_activation` threads.
{
  const routeStore = stripComments(readFileSync(join(SRC_ROOT, "review-handoff/route-store.ts"), "utf8"));
  assert.ok(!routeStore.includes('"kontrol_ui"'), "route-store.ts must not fabricate hostKind: kontrol_ui threads");
  assert.ok(!routeStore.includes("'kontrol_ui'"), "route-store.ts must not fabricate hostKind: kontrol_ui threads");
  assert.ok(!routeStore.includes("insert(reviewThreads)"), "route-store.ts must never insert synthetic review_threads rows inside createHandoff");
  console.log("PASS guardrail-2: ReviewRouteStore.createHandoff never fabricates kontrol_ui / pending_activation threads");
}

// 3. Browser controller & project browser session must remain provider-neutral
// (no createChatGptProjectDriver import, no hardcoded https://chatgpt.com/).
{
  for (const target of [
    "review-browser/browser-controller.ts",
    "review-browser/webui-project-browser-session.ts",
  ]) {
    const code = stripComments(readFileSync(join(SRC_ROOT, target), "utf8"));
    assert.ok(!code.includes("createChatGptProjectDriver"), `${target} must not import createChatGptProjectDriver`);
    assert.ok(!code.includes("https://chatgpt.com"), `${target} must not hardcode https://chatgpt.com`);
  }
  console.log("PASS guardrail-3: browser-controller and webui-project-browser-session are provider-neutral");
}

// 4. Manual auth provider must be persisted in SQLite, never kept in a process-local Map.
{
  for (const target of [
    "review-browser/browser-controller.ts",
    "review-browser/browser-auth-coordinator.ts",
  ]) {
    const code = stripComments(readFileSync(join(SRC_ROOT, target), "utf8"));
    assert.ok(!code.includes("manualAuthProviders"), `${target} must not keep a process-local manualAuthProviders Map`);
  }
  const schema = readFileSync(join(SRC_ROOT, "db/schema.ts"), "utf8");
  assert.ok(schema.includes("manual_auth_provider"), "db/schema.ts must declare manual_auth_provider column");
  console.log("PASS guardrail-4: manual auth provider is durable in SQLite, not process-local memory");
}

// 5. `src/deployment/*.ts` (non-test) must have ZERO reverse imports from `../service.js`.
{
  const deploymentDir = join(SRC_ROOT, "deployment");
  const deploymentFiles = walkTsFiles(deploymentDir).filter((file) => !file.endsWith(".test.ts"));
  const reverseImports: string[] = [];
  for (const file of deploymentFiles) {
    const code = stripComments(readFileSync(file, "utf8"));
    if (/from\s+["']\.\.\/service(?:\.js|\.ts)?["']/.test(code)) {
      reverseImports.push(rel(file));
    }
  }
  assert.deepEqual(
    reverseImports,
    [],
    `src/deployment/* must not reverse-import ../service.js: ${reverseImports.join(", ")}`,
  );
  console.log("PASS guardrail-5: zero reverse imports from ../service.js in src/deployment/*");
}

// 6. Canonical defaults imported across all route entry points; no stray `?? 3` review-loop default.
{
  assert.equal(DEFAULT_REVIEW_LOOP_MAX_ROUNDS, 5);
  assert.equal(DEFAULT_SUPERVISOR_MAX_ROUNDS, 10);
  assert.equal(resolveDefaultConversationMode({ transport: "native_cdp", hasProjectBinding: true }), "persistent_project_thread");
  assert.equal(resolveDefaultConversationMode({ transport: "native_cdp", hasProjectBinding: false }), "persistent_session_thread");
  assert.equal(resolveDefaultConversationMode({ transport: "native_cdp", hasProjectBinding: false, supportsPersistentSessionThread: false }), "isolated_review");
  assert.equal(resolveDefaultConversationMode({ transport: "mcp_app", hasProjectBinding: true }), "pinned_conversation");
  assert.equal(resolveDefaultConversationMode({ transport: "manual", hasProjectBinding: true }), "isolated_review");

  for (const target of [
    "bridge/handoff-tools/route-tools.ts",
    "bridge/dispatch/review-route-planner.ts",
    "cli.ts",
    "review-routing/spec.ts",
  ]) {
    const code = readFileSync(join(SRC_ROOT, target), "utf8");
    assert.ok(
      code.includes("review-routing/defaults.js") || code.includes("./defaults.js"),
      `${target} must consume canonical defaults from src/review-routing/defaults.ts`,
    );
  }
  console.log("PASS guardrail-6: canonical review-routing defaults shared across all entry points");
}

// 7. Single claim authority in review-workflow & normalized settlement in reviewer-job-store.
{
  const workflow = readFileSync(join(SRC_ROOT, "review-workflow/feedback-service.ts"), "utf8");
  assert.ok(workflow.includes("requireCurrentReviewClaim"), "review-workflow/feedback-service.ts must use requireCurrentReviewClaim");
  const jobStore = readFileSync(join(SRC_ROOT, "review-thread/reviewer-job-store.ts"), "utf8");
  assert.ok(jobStore.includes("createBrowserAttemptSettlement"), "review-thread/reviewer-job-store.ts must use createBrowserAttemptSettlement");
  console.log("PASS guardrail-7: review-workflow claim authority & reviewer-job-store settlement authority wired");
}

// 8. Discriminated ReviewRouteSpec & actionable reviewer-context behavioral checks.
{
  assert.equal(isActionableReviewerContext(undefined), false);
  assert.equal(isActionableReviewerContext(""), false);
  assert.equal(isActionableReviewerContext("unknown-owner"), false);
  assert.equal(isActionableReviewerContext("cli:session-1"), false);
  assert.equal(isActionableReviewerContext("principal:rev-1|mcp-session:sess-1"), true);

  // Unbound native_cdp isolated_review succeeds for BOTH ChatGPT and Gemini without a Project binding.
  for (const provider of ["chatgpt", "gemini"] as const) {
    const normalized = normalizeAndValidateReviewRouteSpec({
      transport: "native_cdp",
      purpose: "review_loop",
      settlementMode: "reviewer_only",
      mode: "isolated_review",
      ownerPrincipalId: "principal:rev-1",
      ownerContextId: "principal:rev-1|mcp-session:s1",
      provider,
      browserProfileId: "profile-1",
      maxReviewRounds: DEFAULT_REVIEW_LOOP_MAX_ROUNDS,
    });
    assert.equal(normalized.transport, "native_cdp", `unbound native_cdp isolated_review must succeed for ${provider}`);
    assert.equal(normalized.provider, provider);
  }

  // Unbound native_cdp persistent_project_thread fails closed.
  assert.throws(
    () =>
      normalizeAndValidateReviewRouteSpec({
        transport: "native_cdp",
        purpose: "review_loop",
        settlementMode: "reviewer_only",
        mode: "persistent_project_thread",
        ownerPrincipalId: "principal:rev-1",
        ownerContextId: "principal:rev-1|mcp-session:s1",
        provider: "chatgpt",
        browserProfileId: "profile-1",
        maxReviewRounds: DEFAULT_REVIEW_LOOP_MAX_ROUNDS,
      }),
    /webui_project_unbound|Project binding/i,
  );

  // mcp_app cannot use persistent_project_thread or non-actionable reviewerContextId.
  assert.throws(() =>
    normalizeAndValidateReviewRouteSpec({
      transport: "mcp_app",
      purpose: "review_loop",
      settlementMode: "reviewer_only",
      mode: "persistent_project_thread" as unknown as "isolated_review",
      ownerPrincipalId: "principal:rev-1",
      ownerContextId: "principal:rev-1|mcp-session:s1",
      reviewerPrincipalId: "principal:rev-1",
      reviewerContextId: "principal:rev-1|mcp-session:s1",
      maxReviewRounds: DEFAULT_REVIEW_LOOP_MAX_ROUNDS,
    }),
  );

  assert.throws(
    () =>
      normalizeAndValidateReviewRouteSpec({
        transport: "mcp_app",
        purpose: "review_loop",
        settlementMode: "reviewer_only",
        mode: "isolated_review",
        ownerPrincipalId: "principal:rev-1",
        ownerContextId: "unknown-owner",
        reviewerPrincipalId: "principal:rev-1",
        reviewerContextId: "unknown-owner",
        maxReviewRounds: DEFAULT_REVIEW_LOOP_MAX_ROUNDS,
      }),
    /mcp_app_reviewer_context_required/,
  );

  // manual route cannot use non-isolated mode.
  assert.throws(() =>
    normalizeAndValidateReviewRouteSpec({
      transport: "manual",
      purpose: "review_loop",
      settlementMode: "reviewer_only",
      mode: "persistent_project_thread" as unknown as "isolated_review",
      ownerPrincipalId: "local-cli-operator",
      ownerContextId: "local-cli-operator",
      maxReviewRounds: DEFAULT_REVIEW_LOOP_MAX_ROUNDS,
    }),
  );

  console.log("PASS guardrail-8: discriminated ReviewRouteSpec & reviewer-context invariants verified");
}

// 9. Single runtime WebUI provider registry wired in composition root + file-size ratchets on decomposed authorities.
{
  const serverSrc = readFileSync(join(SRC_ROOT, "server.ts"), "utf8");
  assert.ok(serverSrc.includes("const webuiProviders = createDefaultWebUiProviderRegistry()"), "server.ts must instantiate one shared webuiProviders registry");
  assert.ok(serverSrc.includes("providers: webuiProviders"), "server.ts must inject shared webuiProviders into collaborators");

  const lineCount = (relPath: string): number =>
    readFileSync(join(SRC_ROOT, relPath), "utf8").split(/\r?\n/).length;

  const ratchets: Array<[string, number]> = [
    ["review-browser/browser-controller.ts", 260],
    ["review-routing/materializer.ts", 360],
    ["review-routing/activation-coordinator.ts", 280],
    ["review-routing/effective-route-resolver.ts", 340],
    ["review-routing/dispatch-validation.ts", 260],
    ["review-thread/job-store/attempt-settlement.ts", 220],
    ["review-workflow/review-claim-authority.ts", 160],
    ["deployment/types.ts", 210],
    // Targeted god-object recomposition facades:
    ["cli/qualification.ts", 150],
    ["cli/webui-setup.ts", 150],
    ["review-workflow.ts", 150],
    ["policy-tools.ts", 150],
    ["acp-registry.ts", 150],
    ["acp-gateway.ts", 150],
    ["bridge/dispatch-service.ts", 150],
    ["review-thread/reviewer-job-store.ts", 260],
    ["review-browser/turn-dispatcher.ts", 100],
    ["review-browser/review-target-coordinator.ts", 120],
    // Section 13: Implementation-module size ratchets (not just thin facades):
    ["participants/store.ts", 80],
    ["participants/tools.ts", 80],
    ["participants/workspace-authority.ts", 240],
    ["participants/credential-authority.ts", 350],
    ["participants/capability-policy.ts", 190],
    ["participants/capability-verifier.ts", 220],
    ["participants/directory.ts", 200],
    ["participants/execution-binding.ts", 130],
    ["participants/enrollment-authority.ts", 390],
    ["participants/revocation-authority.ts", 130],
    ["participants/governance-authority.ts", 120],
    ["participants/authorization-service.ts", 370],
    ["participants/http-exchange-route.ts", 130],
    ["participants/execution-lease-authority.ts", 260],
    ["participants/continuation-bridge.ts", 480],
    ["participants/delegation-budget.ts", 250],
    ["participants/assignment-store.ts", 510],
    ["participants/delegation-authority.ts", 390],
    ["bridge/dispatch/session-admission.ts", 370],
    ["bridge/review-participant-guard.ts", 150],
    ["qualification/protocol/run-store.ts", 260],
    ["qualification/protocol/settlement-evidence.ts", 190],
    ["qualification/protocol/state-projection.ts", 230],
    ["qualification/protocol/fixture-factory.ts", 200],
    ["qualification/protocol/fixture-cleanup.ts", 170],
    ["qualification/protocol/admission-phases.ts", 260],
    ["qualification/protocol/lifecycle.ts", 450],
    ["bridge/qualification-tools.ts", 470],
    ["review-browser/browser-health-projector.ts", 210],
    ["review-workflow/feedback-service.ts", 300],
    ["review-workflow/feedback-validation.ts", 350],
    ["review-workflow/reviewer-independence-authority.ts", 260],
    ["review-workflow/cancellation-quiescence.ts", 430],
    ["review-workflow/cancellation-service.ts", 420],
    ["review-browser/dispatch/dispatcher.ts", 495],
    ["review-browser/dispatch/attempt-outcome-handler.ts", 470],
    ["review-browser/dispatch/delivery-executor.ts", 240],
    ["review-browser/dispatch/shutdown-fencing.ts", 80],
    ["review-browser/chatgpt-page-driver.ts", 215],
    ["review-browser/draft-observation.ts", 80],
    ["review-browser/chatgpt/page-readiness.ts", 255],
    ["review-browser/chatgpt/composer-observer.ts", 320],
    ["review-browser/chatgpt/draft-preparation.ts", 310],
    ["review-browser/chatgpt/submission-transport.ts", 160],
    ["review-browser/chatgpt/acceptance-observer.ts", 270],
    ["review-browser/chatgpt/generation-observer.ts", 150],
    ["review-thread/job-store/draft-ownership.ts", 270],
    ["review-browser/targets/conversation-binding.ts", 380],
    ["review-browser/targets/binding-persistence.ts", 320],
    ["bridge/dispatch/execution.ts", 370],
    ["bridge/dispatch/reservation-reconciler.ts", 290],
    ["cli/qualification/workflows/reviewed-task.ts", 490],
    ["cli/qualification/workflows/persistent-review.ts", 290],
    ["cli/qualification/workflows/federation.ts", 570],
  ];
  for (const [file, maxLines] of ratchets) {
    const actual = lineCount(file);
    assert.ok(actual <= maxLines, `${file} exceeded decomposition ratchet (${actual} > ${maxLines} lines)`);
  }
  console.log("PASS guardrail-9: shared runtime provider registry & decomposition file-size ratchets verified");
}

// 10. Dependency-direction, cycle detection & single-authority invariants for recomposed domains & federation.
{
  const isolatedDomains = ["participants", "policy", "review-workflow", "acp", "qualification/protocol"];
  const reverseViolations: string[] = [];
  for (const domain of isolatedDomains) {
    const domainFiles = walkTsFiles(join(SRC_ROOT, domain)).filter((f) => !f.endsWith(".test.ts") && !f.endsWith(".test.tsx"));
    for (const file of domainFiles) {
      const code = stripComments(readFileSync(file, "utf8"));
      if (/from\s+["'](?:\.\.\/)+(?:server|service|cli)(?:\.js|\.ts)?["']/.test(code)) {
        reverseViolations.push(rel(file));
      }
    }
  }
  assert.deepEqual(
    reverseViolations,
    [],
    `Recomposed domains must not reverse-import server/service/cli: ${reverseViolations.join(", ")}`,
  );

  // Zero internal import cycles inside each decomposed domain (Section 13).
  const cycleDomains = ["participants", "qualification/protocol", "review-workflow", "policy", "review-browser/dispatch"];
  for (const domain of cycleDomains) {
    const dir = join(SRC_ROOT, domain);
    const domainFiles = walkTsFiles(dir).filter((f) => !f.endsWith(".test.ts") && !f.endsWith(".test.tsx"));
    const fileSet = new Set(domainFiles.map((f) => rel(f)));
    const adj = new Map<string, string[]>();
    for (const file of domainFiles) {
      const fromRel = rel(file);
      const code = stripComments(readFileSync(file, "utf8"));
      const deps: string[] = [];
      for (const match of code.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
        const spec = match[1]!;
        const resolvedTs = rel(resolve(file, "..", spec.replace(/\.js$/, ".ts")));
        if (fileSet.has(resolvedTs)) deps.push(resolvedTs);
      }
      adj.set(fromRel, deps);
    }
    const state = new Map<string, "visiting" | "done">();
    const visit = (node: string, stack: string[]) => {
      state.set(node, "visiting");
      for (const next of adj.get(node) ?? []) {
        if (state.get(next) === "visiting") {
          const cycle = [...stack.slice(stack.indexOf(next)), next].join(" -> ");
          assert.fail(`Dependency cycle detected in src/${domain}/: ${cycle}`);
        }
        if (!state.has(next)) visit(next, [...stack, next]);
      }
      state.set(node, "done");
    };
    for (const node of adj.keys()) {
      if (!state.has(node)) visit(node, [node]);
    }
  }

  const workResultTools = readFileSync(join(SRC_ROOT, "bridge/work-result-tools.ts"), "utf8");
  const eventTools = readFileSync(join(SRC_ROOT, "bridge/event-tools.ts"), "utf8");
  const lifecycleAuthority = readFileSync(join(SRC_ROOT, "work-session-lifecycle.ts"), "utf8");
  for (const [name, source] of [["work-result-tools", workResultTools], ["event-tools", eventTools]] as const) {
    assert.match(source, /resolveLogicalTerminalOutcome\(/,
      `bridge/${name}.ts must consume the shared logical settlement resolver`);
  }
  assert.match(lifecycleAuthority, /function resolveLogicalTerminalOutcome[\s\S]*CANONICAL_TERMINAL_EVENT_TYPES\.filter/,
    "logical settlement resolver must consume canonical terminal event taxonomy");

  // F-009: Single canonical reviewer-independence authority (zero duplicate assertNoParticipantRoleConflict).
  const feedbackValidation = readFileSync(join(SRC_ROOT, "review-workflow/feedback-validation.ts"), "utf8");
  assert.ok(
    feedbackValidation.includes("assertReviewerIndependence"),
    "review-workflow/feedback-validation.ts must enforce canonical assertReviewerIndependence",
  );
  const dupRoleConflictFiles = nonTestSrcFiles
    .filter((f) => stripComments(readFileSync(f, "utf8")).includes("assertNoParticipantRoleConflict"))
    .map(rel);
  assert.deepEqual(
    dupRoleConflictFiles,
    [],
    `Duplicate assertNoParticipantRoleConflict must not exist anywhere in src/: ${dupRoleConflictFiles.join(", ")}`,
  );

  // F-008: Single canonical cancellation authority (no duplicate propagateCancellation in src/participants/).
  const dupCancelFiles = walkTsFiles(join(SRC_ROOT, "participants"))
    .filter((f) => !f.endsWith(".test.ts"))
    .filter((f) => stripComments(readFileSync(f, "utf8")).includes("propagateCancellation"))
    .map(rel);
  assert.deepEqual(
    dupCancelFiles,
    [],
    `Duplicate propagateCancellation must not exist in src/participants/: ${dupCancelFiles.join(", ")}`,
  );

  // B-002 & Section 10: Provider-neutral review-browser/dispatch/* and gemini-provider-driver must NEVER import chatgpt-page-driver.
  const dispatchFiles = walkTsFiles(join(SRC_ROOT, "review-browser/dispatch")).filter((f) => !f.endsWith(".test.ts"));
  const chatgptDispatchImports = dispatchFiles
    .filter((f) => stripComments(readFileSync(f, "utf8")).includes("chatgpt-page-driver"))
    .map(rel);
  assert.deepEqual(
    chatgptDispatchImports,
    [],
    `src/review-browser/dispatch/* must remain provider-neutral (no chatgpt-page-driver import): ${chatgptDispatchImports.join(", ")}`,
  );
  const geminiDriverSrc = stripComments(readFileSync(join(SRC_ROOT, "review-browser/gemini-provider-driver.ts"), "utf8"));
  assert.ok(
    !geminiDriverSrc.includes("chatgpt-page-driver"),
    "Section 10: gemini-provider-driver.ts must import provider-neutral draft-observation.ts, never chatgpt-page-driver.ts",
  );

  const participantStore = readFileSync(join(SRC_ROOT, "participants/store.ts"), "utf8");
  assert.ok(
    !participantStore.includes("participant_work_sessions"),
    "src/participants/ must reuse canonical work_sessions, never create a parallel session engine",
  );
  // F-014: No fallback to generic finalizeCancellation() in participant lifecycle tools.
  const lifecycleToolSrc = stripComments(readFileSync(join(SRC_ROOT, "participants/tools/lifecycle.ts"), "utf8"));
  assert.ok(!lifecycleToolSrc.includes("finalizeCancellation"), "F-014: lifecycle.ts must never fall back to finalizeCancellation()");
  // F-025: No generic task:supervise parent-session shortcut in delegation-authority.ts.
  const delegationSrc = stripComments(readFileSync(join(SRC_ROOT, "participants/delegation-authority.ts"), "utf8"));
  assert.ok(!delegationSrc.includes("task:supervise"), "F-025: delegation-authority.ts must not grant parent authority via generic task:supervise");
  // F-020: No raw participantCredential returned by MCP enrollment tool or accepted in lifecycle/delegation tool schemas.
  const enrollmentToolSrc = stripComments(readFileSync(join(SRC_ROOT, "participants/tools/enrollment.ts"), "utf8"));
  assert.ok(!enrollmentToolSrc.includes("participantCredential"), "F-020: enrollment.ts must never return raw participantCredential");
  assert.ok(!lifecycleToolSrc.includes("participantCredential"), "F-020: lifecycle.ts must not accept raw participantCredential in tool schema");
  const delegationToolSrc = stripComments(readFileSync(join(SRC_ROOT, "participants/tools/delegation.ts"), "utf8"));
  assert.ok(!delegationToolSrc.includes("delegatingParticipantCredential"), "F-020: delegation.ts must not accept raw credential in tool schema");

  // K-148 single-authority invariants:
  const sessionToolsSrc = stripComments(readFileSync(join(SRC_ROOT, "bridge/session-tools.ts"), "utf8"));
  const qualToolsSrc = stripComments(readFileSync(join(SRC_ROOT, "bridge/qualification-tools.ts"), "utf8"));
  const cliQualStatusSrc = stripComments(readFileSync(join(SRC_ROOT, "cli/qualification/status.ts"), "utf8"));
  assert.ok(sessionToolsSrc.includes("resolveQualificationContext"), "K-148-001: Workspace App surface must consume resolveQualificationContext");
  assert.ok(qualToolsSrc.includes("resolveQualificationContext"), "K-148-001: runtime qualification identity must consume resolveQualificationContext");
  assert.ok(cliQualStatusSrc.includes("resolveQualificationContext"), "K-148-001: CLI qualify status must consume resolveQualificationContext");
  const workspaceServerSrc = stripComments(readFileSync(join(SRC_ROOT, "mcp/workspace-server.ts"), "utf8"));
  assert.ok(workspaceServerSrc.includes("evaluateParticipantToolBoundary"), "K-148-003: MCP boundary must enforce evaluateParticipantToolBoundary");
  const composerObsSrc = stripComments(readFileSync(join(SRC_ROOT, "review-browser/chatgpt/composer-observer.ts"), "utf8"));
  assert.ok(!composerObsSrc.includes("collect(document)"), "K-148-005: composer-observer.ts must never fall back to document-wide Send search");
  const freshProvSrc = stripComments(readFileSync(join(SRC_ROOT, "review-browser/targets/fresh-target-provisioning.ts"), "utf8"));
  assert.ok(freshProvSrc.includes("createTargetLifecycleAuthority"), "K-148-006: fresh-target-provisioning.ts must route disposal through TargetLifecycleAuthority");
  console.log("PASS guardrail-10: dependency direction, zero-cycle check, provider neutrality & single-authority invariants verified");
}

console.log("ALL architecture guardrails passed.");
