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
  assert.equal(resolveDefaultConversationMode({ transport: "native_cdp", hasProjectBinding: false }), "isolated_review");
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

// 7. Single claim authority in review-workflow.ts & normalized settlement in reviewer-job-store.ts.
{
  const workflow = readFileSync(join(SRC_ROOT, "review-workflow.ts"), "utf8");
  assert.ok(workflow.includes("requireCurrentReviewClaim"), "review-workflow.ts must use requireCurrentReviewClaim");
  const jobStore = readFileSync(join(SRC_ROOT, "review-thread/reviewer-job-store.ts"), "utf8");
  assert.ok(jobStore.includes("createBrowserAttemptSettlement"), "reviewer-job-store.ts must use createBrowserAttemptSettlement");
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
  ];
  for (const [file, maxLines] of ratchets) {
    const actual = lineCount(file);
    assert.ok(actual <= maxLines, `${file} exceeded decomposition ratchet (${actual} > ${maxLines} lines)`);
  }
  console.log("PASS guardrail-9: shared runtime provider registry & decomposition file-size ratchets verified");
}

console.log("ALL architecture guardrails passed.");
