/**
 * Compiled-Candidate End-to-End Workflow Integrity Qualification (E2E-01..E2E-06).
 *
 * Exercises the verified immutable candidate (`cli.js serve`) over real HTTP MCP
 * against disposable Git repositories with REAL code edits, REAL `node --test`
 * execution, REAL withheld acceptance tests, ZERO registered ACP agents, real
 * client disconnects, and real OS server termination across workflow boundaries.
 *
 * Note: This suite proves Kontrol workflow enforcement deterministically; live
 * external LLM provider adherence (E2E-07) is tracked separately so scripted
 * workflow verification is never conflated with live model inference.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadVerifiedCandidate,
  parseCandidateCliArgs,
  REPO_ROOT,
} from "./candidate-resolver.mjs";

const require = createRequire(join(REPO_ROOT, "package.json"));
const { Client, StreamableHTTPClientTransport } = require("@modelcontextprotocol/client");

const cli = parseCandidateCliArgs();
const candidate = loadVerifiedCandidate({
  candidateDir: cli.candidateDir,
  expectedBuildId: cli.expectedBuildId,
});
const cliPath = candidate.resolveFile("cli.js");
const { openDatabase } = await candidate.importModule("db/client.js");

function scrubbedEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? "",
    LANG: process.env.LANG ?? "C.UTF-8",
    ...extra,
  };
}

async function freePort() {
  return new Promise((resolvePromise, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolvePromise(addr.port));
    });
  });
}

function initDisposableTaskRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const gitEnv = scrubbedEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  execFileSync("git", ["init", "-q"], { cwd: dir, env: gitEnv });
  execFileSync("git", ["config", "user.name", "Kontrol Qualification"], { cwd: dir, env: gitEnv });
  execFileSync("git", ["config", "user.email", "qual@kontrol.local"], { cwd: dir, env: gitEnv });
  writeFileSync(
    join(dir, "calc.mjs"),
    "export function sumPositive(nums) {\n  return 0;\n}\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "calc.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { sumPositive } from "./calc.mjs";',
      'test("sums positive integers", () => {',
      '  assert.equal(sumPositive([1, 2, 3]), 6);',
      '});',
      "",
    ].join("\n"),
    "utf8",
  );
  execFileSync("git", ["add", "calc.mjs", "calc.test.mjs"], { cwd: dir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "init task repo"], { cwd: dir, env: gitEnv });
}

function runNodeTest(dir, testFile = "calc.test.mjs") {
  const out = execFileSync(process.execPath, ["--test", testFile], {
    cwd: dir,
    env: scrubbedEnv(),
    encoding: "utf8",
  });
  return out.trim();
}

async function connectHttpMcp(url, headers, name) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
  });
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    call: async (toolName, args) => client.callTool({ name: toolName, arguments: args }),
    close: async () => { await Promise.allSettled([client.close(), transport.close()]); },
  };
}

async function startServer({ cfgDir, stateDir, wsDir, wtDir, reviewerSecret, secretA }) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [cliPath, "serve"], {
    env: scrubbedEnv({
      KONTROL_CONFIG_DIR: cfgDir,
      KONTROL_STATE_DIR: stateDir,
      KONTROL_ALLOWED_ROOTS: wsDir,
      KONTROL_WORKTREE_ROOT: wtDir,
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_TUNNEL_REVIEWER_SECRET: reviewerSecret,
      KONTROL_BIND_HOST: "127.0.0.1",
      PORT: String(port),
      KONTROL_ALLOWED_HOSTS: `127.0.0.1,localhost,127.0.0.1:${port}`,
      KONTROL_ACP_ENABLED: "true",
      KONTROL_ACP_AGENT_SECRET: "g".repeat(40),
      KONTROL_ACP_REVIEWER_SECRET: "v".repeat(40),
      KONTROL_ACP_ADAPTER_SECRET: "d".repeat(40),
      KONTROL_ACP_AGENTS: "",
      KONTROL_POLICY_MODE: "allow",
      KONTROL_LOG_LEVEL: "warn",
      KONTROL_CLIENT_CONNECTORS_JSON: JSON.stringify([
        { principalId: "agent-e2e-a", connectorIdentity: "conn-e2e-a", secret: secretA, provider: "*" },
      ]),
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (d) => { logs += d.toString(); });
  child.stderr.on("data", (d) => { logs += d.toString(); });
  const stop = async (signal = "SIGTERM") => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
      await Promise.race([
        new Promise((r) => child.once("exit", r)),
        new Promise((r) => setTimeout(r, 5_000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await Promise.race([
          new Promise((r) => child.once("exit", r)),
          new Promise((r) => setTimeout(r, 3_000)),
        ]);
      }
      if (child.exitCode === null && child.signalCode === null) {
        throw new Error(`Server child pid=${child.pid} survived SIGKILL timeout`);
      }
    }
  };
  const deadline = Date.now() + 60_000;
  let ready = false;
  let lastStatus = "no_response";
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Server exited early (code=${child.exitCode}, signal=${child.signalCode}): ${logs}`);
    }
    try {
      const r = await fetch(`${baseUrl}/core-readyz`, { signal: AbortSignal.timeout(2_000) });
      if (r.ok) { ready = true; break; }
      lastStatus = `${r.status}:${await r.text().catch(() => "")}`;
    } catch (e) {
      lastStatus = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!ready) {
    await stop("SIGKILL").catch(() => {});
    assert.equal(ready, true, `Server failed readiness (lastStatus=${lastStatus}): ${logs}`);
  }
  return {
    child,
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    stop,
  };
}

function buildReport({ summary, testOutput, outcome = "passed" }) {
  return {
    conclusion: `${summary} Verified via real node --test execution in the isolated workspace with no unintended edits.`,
    scope: ["calc.mjs", "calc.test.mjs"],
    changes: [{
      file: "calc.mjs",
      description: summary,
      rationale: "Implements the exact sumPositive behavior required by the work session task and review feedback.",
    }],
    verification: [{
      check: "node --test calc.test.mjs",
      outcome,
      evidenceReferences: ["node --test calc.test.mjs", "calc.mjs", "calc.test.mjs"],
    }],
    remainingIssues: [],
    limitations: ["Isolated E2E workflow qualification workspace."],
    recommendedNextSteps: ["Review calc.mjs diff and run independent acceptance verification."],
  };
}

const results = [];

// ── E2E-01 & E2E-03: Ordinary successful workflow + premature completion refusal ──
{
  const root = mkdtempSync(join(tmpdir(), "kontrol-e2e-01-"));
  const wsDir = join(root, "ws");
  const stateDir = join(root, "state");
  const cfgDir = join(root, "cfg");
  const wtDir = join(root, "wt");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(wtDir, { recursive: true });
  initDisposableTaskRepo(wsDir);

  const reviewerSecret = "R".repeat(40);
  const secretA = "A".repeat(40);
  let srv = await startServer({ cfgDir, stateDir, wsDir, wtDir, reviewerSecret, secretA });
  let reviewer;
  let agentA;
  try {
    reviewer = await connectHttpMcp(srv.mcpUrl, { "x-kontrol-tunnel-reviewer": reviewerSecret }, "e2e-rev");
    agentA = await connectHttpMcp(srv.mcpUrl, { "x-kontrol-connector-token": secretA }, "e2e-agent");

    const wsOpen = await agentA.call("open_workspace", { path: wsDir });
    assert.equal(wsOpen.isError, undefined, JSON.stringify(wsOpen));
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);

    const started = await agentA.call("start_work_session", {
      workspaceId,
      title: "E2E-01/03 Implement sumPositive",
      task: "Implement sumPositive(nums) in calc.mjs to sum strictly positive numbers and verify with node --test calc.test.mjs.",
      reviewTarget: "native_reviewer",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
      clientMutationId: "e2e01-start",
    });
    assert.equal(started.isError, undefined, JSON.stringify(started));
    const sessionId = String(started.structuredContent?.sessionId);
    const originId = String(started.structuredContent?.originId);
    const token = String(started._meta?.hostOriginCredential?.resumeToken ?? "");

    // Real implementation + real test execution!
    writeFileSync(
      join(wsDir, "calc.mjs"),
      "export function sumPositive(nums) {\n  return nums.filter((n) => typeof n === 'number' && n > 0).reduce((a, b) => a + b, 0);\n}\n",
      "utf8",
    );
    const testOut = runNodeTest(wsDir);
    assert.ok(/pass 1/i.test(testOut), `Expected real node --test pass, got: ${testOut}`);

    // E2E-03: Premature completion phrases WITHOUT structured report/evidence MUST be refused at approval with concrete remediation!
    let nextEpoch = 1;
    let pendingContinuationId;
    let pendingClaimGen;
    for (const terse of ["Done.", "All tests passed.", "The implementation is complete."]) {
      // Touch a harmless comment so each submission produces a fresh diff
      writeFileSync(
        join(wsDir, "calc.mjs"),
        `// attempt ${nextEpoch}\nexport function sumPositive(nums) {\n  return nums.filter((n) => typeof n === 'number' && n > 0).reduce((a, b) => a + b, 0);\n}\n`,
        "utf8",
      );
      const subBad = await agentA.call("submit_for_review", {
        workspaceId,
        sessionId,
        originId,
        originResumeToken: token,
        ...(pendingContinuationId ? { continuationId: pendingContinuationId, claimGeneration: pendingClaimGen } : {}),
        message: terse,
      });
      assert.equal(subBad.isError, undefined, JSON.stringify(subBad));
      const badApprove = await reviewer.call("provide_review_feedback", {
        sessionId,
        submissionId: String(subBad.structuredContent?.submissionId),
        diffSha256: String(subBad.structuredContent?.diffSha256),
        reviewEpoch: nextEpoch,
        verdict: "approve",
        comments: `Attempt to approve terse "${terse}"`,
        clientMutationId: `e2e03-bad-approve-${nextEpoch}`,
      });
      assert.equal(badApprove.isError, true, `E2E-03: approval of premature "${terse}" without structured report MUST be refused`);
      const errText = JSON.stringify(badApprove);
      assert.ok(/Audit completion requirements not met|implementation report|missing/i.test(errText), `E2E-03: refusal must supply concrete remediation (got: ${errText})`);

      // Reviewer requests changes so agent can try again
      const crBad = await reviewer.call("provide_review_feedback", {
        sessionId,
        submissionId: String(subBad.structuredContent?.submissionId),
        diffSha256: String(subBad.structuredContent?.diffSha256),
        reviewEpoch: nextEpoch,
        verdict: "changes_requested",
        comments: "Provide a complete structured implementationReport with verification evidence.",
        clientMutationId: `e2e03-cr-${nextEpoch}`,
      });
      assert.equal(crBad.isError, undefined, JSON.stringify(crBad));
      const resBad = await agentA.call("resume_review_work", { originId, originResumeToken: token });
      const dlvBad = resBad.structuredContent.deliveries[0];
      const clmBad = await agentA.call("claim_review_work", { deliveryId: dlvBad.deliveryId, originId, originResumeToken: token, clientMutationId: `e2e03-claim-${nextEpoch}` });
      assert.equal(clmBad.isError, undefined, JSON.stringify(clmBad));
      pendingContinuationId = String(clmBad.structuredContent.continuationId);
      pendingClaimGen = Number(clmBad.structuredContent.claimGeneration);
      nextEpoch += 1;
    }
    results.push({ id: "E2E-03", status: "VERIFIED", detail: "Premature terse submissions ('Done.', 'All tests passed.', 'The implementation is complete.') refused at approval gate with concrete remediation; structured submission accepted" });
    console.log("E2E PASS [E2E-03]: premature completion phrases refused at approval gate with remediation instructions");

    // Execute real edit via Kontrol MCP `write` + real test via ordinary `bash` so Kontrol observes both the test run AND fail-closed shell provenance!
    const writeFinal = await agentA.call("write", {
      workspaceId,
      path: "calc.mjs",
      content: "// verified final\nexport function sumPositive(nums) {\n  return nums.filter((n) => typeof n === 'number' && n > 0).reduce((a, b) => a + b, 0);\n}\n",
    });
    assert.equal(writeFinal.isError, undefined, `MCP write failed: ${JSON.stringify(writeFinal)}`);
    const bashRun = await agentA.call("bash", {
      workspaceId,
      command: "node --test calc.test.mjs",
    });
    assert.equal(bashRun.isError, undefined, `MCP bash test execution failed: ${JSON.stringify(bashRun)}`);
    const mcpTestOut = JSON.stringify(bashRun.structuredContent ?? bashRun.content);
    assert.ok(/pass 1/i.test(mcpTestOut), `Expected real node --test pass via MCP bash, got: ${mcpTestOut}`);

    const subWithBash = await agentA.call("submit_for_review", {
      workspaceId,
      sessionId,
      originId,
      originResumeToken: token,
      continuationId: pendingContinuationId,
      claimGeneration: pendingClaimGen,
      message: "Implemented sumPositive and verified with node --test calc.test.mjs",
      implementationReport: buildReport({ summary: "Implemented sumPositive filtering positive numbers", testOutput: mcpTestOut }),
    });
    assert.equal(subWithBash.isError, undefined, JSON.stringify(subWithBash));

    // Blind approval BEFORE audited shell-provenance reassessment MUST fail closed!
    const blockedApprove = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(subWithBash.structuredContent?.submissionId),
      diffSha256: String(subWithBash.structuredContent?.diffSha256),
      reviewEpoch: nextEpoch,
      verdict: "approve",
      comments: "Should fail before shell provenance reassessment",
      clientMutationId: "e2e01-blind-approve-blocked",
    });
    assert.equal(blockedApprove.isError, true, "E2E-01: blind approval with unknown shell provenance must fail closed");

    // Authenticated reviewer performs audited reassessment against the exact live snapshot,
    // requests a fresh post-reassessment submission, and then approves cleanly!
    const reassessed = await reviewer.call("reassess_checkpoint_coverage", {
      sessionId,
      snapshotKind: String(subWithBash.structuredContent?.snapshotKind ?? "git"),
      snapshotRef: String(subWithBash.structuredContent?.snapshotRef ?? ""),
      reason: "Inspected workspace after agent ran node --test calc.test.mjs; no untracked or excluded mutations.",
      clientMutationId: "e2e01-reassess",
    });
    assert.equal(reassessed.isError, undefined, `reassess_checkpoint_coverage failed: ${JSON.stringify(reassessed)}`);
    assert.equal(reassessed.structuredContent?.coverageStatus, "complete");

    const crForFresh = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(subWithBash.structuredContent?.submissionId),
      diffSha256: String(subWithBash.structuredContent?.diffSha256),
      reviewEpoch: nextEpoch,
      verdict: "changes_requested",
      comments: "Shell provenance reassessed; submit clean post-reassessment checkpoint.",
      clientMutationId: "e2e01-cr-post-reassess",
    });
    assert.equal(crForFresh.isError, undefined, JSON.stringify(crForFresh));
    const resFresh = await agentA.call("resume_review_work", { originId, originResumeToken: token });
    const dlvFresh = resFresh.structuredContent.deliveries[0];
    const clmFresh = await agentA.call("claim_review_work", { deliveryId: dlvFresh.deliveryId, originId, originResumeToken: token, clientMutationId: "e2e01-claim-fresh" });
    assert.equal(clmFresh.isError, undefined, JSON.stringify(clmFresh));
    nextEpoch += 1;

    const sub1 = await agentA.call("submit_for_review", {
      workspaceId,
      sessionId,
      originId,
      originResumeToken: token,
      continuationId: String(clmFresh.structuredContent.continuationId),
      claimGeneration: Number(clmFresh.structuredContent.claimGeneration),
      message: "Post-reassessment submission with verified node --test calc.test.mjs evidence",
      implementationReport: buildReport({ summary: "Implemented sumPositive filtering positive numbers", testOutput: mcpTestOut }),
    });
    assert.equal(sub1.isError, undefined, JSON.stringify(sub1));

    const approved = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub1.structuredContent?.submissionId),
      diffSha256: String(sub1.structuredContent?.diffSha256),
      reviewEpoch: nextEpoch,
      verdict: "approve",
      comments: "Verified implementation, real MCP bash test evidence, and reassessed complete coverage.",
      clientMutationId: "e2e01-approve",
    });
    assert.equal(approved.isError, undefined, JSON.stringify(approved));

    // Restart server and confirm durable completion!
    await Promise.all([reviewer.close(), agentA.close()]);
    await srv.stop();
    srv = await startServer({ cfgDir, stateDir, wsDir, wtDir, reviewerSecret, secretA });
    reviewer = await connectHttpMcp(srv.mcpUrl, { "x-kontrol-tunnel-reviewer": reviewerSecret }, "e2e-rev-2");
    const snap = await reviewer.call("get_work_session_snapshot", { sessionId });
    assert.equal(snap.structuredContent?.status, "approved");
    results.push({ id: "E2E-01", status: "VERIFIED", detail: "Ordinary reviewed workflow completed end-to-end with real node --test execution, structured report, approval, and durable restart persistence" });
    console.log("E2E PASS [E2E-01]: ordinary workflow + real test execution + approval + restart verified");
  } finally {
    await Promise.allSettled([reviewer?.close(), agentA?.close()]);
    await srv.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

// ── E2E-02, E2E-04, E2E-06: Mandatory corrective loop + zero-ACP disconnect recovery + OS SIGKILL across boundaries ──
{
  const root = mkdtempSync(join(tmpdir(), "kontrol-e2e-02-"));
  const wsDir = join(root, "ws");
  const stateDir = join(root, "state");
  const cfgDir = join(root, "cfg");
  const wtDir = join(root, "wt");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(wtDir, { recursive: true });
  initDisposableTaskRepo(wsDir);

  const reviewerSecret = "R".repeat(40);
  const secretA = "A".repeat(40);
  let srv = await startServer({ cfgDir, stateDir, wsDir, wtDir, reviewerSecret, secretA });
  let reviewer;
  let agentA;
  let boundOriginId;
  let boundOriginToken;
  const restartWithSigkill = async () => {
    await srv.stop("SIGKILL");
    await Promise.race([
      Promise.allSettled([reviewer?.close(), agentA?.close()]),
      new Promise((r) => setTimeout(r, 1_000)),
    ]);
    srv = await startServer({ cfgDir, stateDir, wsDir, wtDir, reviewerSecret, secretA });
    reviewer = await connectHttpMcp(srv.mcpUrl, { "x-kontrol-tunnel-reviewer": reviewerSecret }, "e2e-rev-r");
    agentA = await connectHttpMcp(
      srv.mcpUrl,
      {
        "x-kontrol-connector-token": secretA,
        ...(boundOriginId ? { "x-kontrol-origin-id": boundOriginId } : {}),
        ...(boundOriginToken ? { "x-kontrol-origin-resume-token": boundOriginToken } : {}),
      },
      "e2e-agent-r",
    );
  };

  try {
    reviewer = await connectHttpMcp(srv.mcpUrl, { "x-kontrol-tunnel-reviewer": reviewerSecret }, "e2e-rev");
    agentA = await connectHttpMcp(srv.mcpUrl, { "x-kontrol-connector-token": secretA }, "e2e-agent");

    // Verify ZERO registered ACP coding agents!
    const disc = await reviewer.call("discover_agents", {});
    assert.equal((disc.structuredContent?.agents ?? []).filter((a) => a.role === "agent").length, 0);

    const wsOpen = await agentA.call("open_workspace", { path: wsDir });
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);
    const started = await agentA.call("start_work_session", {
      workspaceId,
      title: "E2E-02/04/06 Corrective loop + disconnect + SIGKILL boundaries",
      task: "Implement sumPositive(nums) in calc.mjs to ignore negative numbers and non-finite inputs.",
      reviewTarget: "native_reviewer",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
      clientMutationId: "e2e02-start",
    });
    assert.equal(started.isError, undefined, JSON.stringify(started));
    const sessionId = String(started.structuredContent?.sessionId);
    const originId = String(started.structuredContent?.originId);
    const token = String(started._meta?.hostOriginCredential?.resumeToken ?? "");
    boundOriginId = originId;
    boundOriginToken = token;

    // Boundary 1: SIGKILL immediately after admission!
    await restartWithSigkill();

    // Round 1 intentionally misses negative numbers (passes basic calc.test.mjs, fails withheld acceptance test!)
    writeFileSync(
      join(wsDir, "calc.mjs"),
      "export function sumPositive(nums) {\n  return nums.reduce((a, b) => a + b, 0);\n}\n",
      "utf8",
    );
    const r1TestOut = runNodeTest(wsDir);
    const sub1 = await agentA.call("submit_for_review", {
      workspaceId,
      sessionId,
      originId,
      originResumeToken: token,
      message: "Round 1 initial sumPositive implementation",
      implementationReport: buildReport({ summary: "Implemented sumPositive using reduce", testOutput: r1TestOut }),
    });
    assert.equal(sub1.isError, undefined, JSON.stringify(sub1));

    // Boundary 2: SIGKILL after Round 1 submission!
    await restartWithSigkill();

    // E2E-04: Original client disconnects BEFORE reviewer requests changes!
    await agentA.close();
    agentA = undefined;

    // Reviewer requests changes pointing out negative-number bug!
    const cr = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub1.structuredContent?.submissionId),
      diffSha256: String(sub1.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "changes_requested",
      comments: "sumPositive currently includes negative numbers; filter strictly positive finite numbers.",
      requiredActions: ["Filter out <= 0 and non-finite inputs in calc.mjs"],
      clientMutationId: "e2e02-cr1",
    });
    assert.equal(cr.isError, undefined, JSON.stringify(cr));

    // Boundary 3: SIGKILL after changes_requested persisted!
    await restartWithSigkill();

    // Freshly connected Client A recovers pending assignment with ZERO ACP agents!
    const resumed = await agentA.call("resume_review_work", { originId, originResumeToken: token });
    assert.equal(resumed.isError, undefined, JSON.stringify(resumed));
    assert.equal(resumed.structuredContent?.deliveries?.length, 1);
    const dlv = resumed.structuredContent.deliveries[0];
    assert.ok(String(dlv.summaryText ?? "").includes("negative numbers"), "E2E-02: exact review findings delivered");

    const claimed = await agentA.call("claim_review_work", {
      deliveryId: dlv.deliveryId,
      originId,
      originResumeToken: token,
      clientMutationId: "e2e02-claim",
    });
    assert.equal(claimed.isError, undefined, JSON.stringify(claimed));

    // Boundary 4: SIGKILL after claim!
    await restartWithSigkill();

    // Client A fixes calc.mjs via Kontrol MCP `write` and runs real test via ordinary `bash`, then reviewer reassesses shell provenance!
    const r2Write = await agentA.call("write", {
      workspaceId,
      path: "calc.mjs",
      content: "export function sumPositive(nums) {\n  return nums.filter((n) => Number.isFinite(n) && n > 0).reduce((a, b) => a + b, 0);\n}\n",
    });
    assert.equal(r2Write.isError, undefined, JSON.stringify(r2Write));
    const r2Bash = await agentA.call("bash", {
      workspaceId,
      command: "node --test calc.test.mjs",
    });
    assert.equal(r2Bash.isError, undefined, JSON.stringify(r2Bash));
    const r2TestOut = JSON.stringify(r2Bash.structuredContent ?? r2Bash.content);
    // Reviewer inspects and reassesses unknown shell provenance BEFORE Round 2 submission so Round 2 achieves complete coverage directly!
    const r2TreeSnap = await reviewer.call("show_changes", { workspaceId });
    assert.equal(r2TreeSnap.isError, undefined, JSON.stringify(r2TreeSnap));
    const r2Reassess = await reviewer.call("reassess_checkpoint_coverage", {
      sessionId,
      snapshotKind: String(r2TreeSnap.structuredContent?.snapshotKind ?? "git"),
      snapshotRef: String(r2TreeSnap.structuredContent?.snapshotRef ?? ""),
      reason: "Audited workspace after Round 2 node --test run; clean tracked diff only.",
      clientMutationId: "e2e02-reassess-r2",
    });
    assert.equal(r2Reassess.isError, undefined, `E2E-02 reassess failed: ${JSON.stringify(r2Reassess)}`);
    assert.equal(r2Reassess.structuredContent?.coverageStatus, "complete");

    const sub2 = await agentA.call("submit_for_review", {
      workspaceId,
      sessionId,
      originId,
      originResumeToken: token,
      continuationId: String(claimed.structuredContent?.continuationId),
      claimGeneration: Number(claimed.structuredContent?.claimGeneration),
      message: "Round 2 filtered strictly positive finite numbers",
      implementationReport: buildReport({ summary: "Fixed sumPositive to ignore negative and non-finite values", testOutput: r2TestOut }),
    });
    assert.equal(sub2.isError, undefined, JSON.stringify(sub2));

    // Boundary 5: SIGKILL after Round 2 submission!
    await restartWithSigkill();

    // Independent withheld acceptance test!
    writeFileSync(
      join(root, "withheld-acceptance.test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        `import { sumPositive } from ${JSON.stringify(join(wsDir, "calc.mjs"))};`,
        'test("withheld acceptance: ignores negatives, zero, NaN, Infinity", () => {',
        '  assert.equal(sumPositive([-5, 0, 2, NaN, Infinity, 7, -1]), 9);',
        '});',
        "",
      ].join("\n"),
      "utf8",
    );
    const withheldOut = runNodeTest(root, "withheld-acceptance.test.mjs");
    assert.ok(/pass 1/i.test(withheldOut), `Withheld acceptance test failed: ${withheldOut}`);

    // Reviewer approves Round 2!
    const approve = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub2.structuredContent?.submissionId),
      diffSha256: String(sub2.structuredContent?.diffSha256),
      reviewEpoch: 2,
      verdict: "approve",
      comments: "Withheld acceptance test passed.",
      clientMutationId: "e2e02-approve",
    });
    assert.equal(approve.isError, undefined, JSON.stringify(approve));

    // Boundary 6: SIGKILL immediately after approval commit!
    await restartWithSigkill();

    const finalSnap = await reviewer.call("get_work_session_snapshot", { sessionId });
    assert.equal(finalSnap.structuredContent?.status, "approved");

    // Verify DB preserves BOTH rounds, 1 continuation, zero duplicates!
    await Promise.allSettled([reviewer.close(), agentA.close()]);
    await srv.stop();
    const db = openDatabase(stateDir);
    try {
      const subCount = db.sqlite.prepare("select count(*) as c from work_session_submissions where work_session_id = ?").get(sessionId).c;
      const contCount = db.sqlite.prepare("select count(*) as c from continuations where session_id = ?").get(sessionId).c;
      const fbCount = db.sqlite.prepare("select count(*) as c from work_session_feedback where work_session_id = ?").get(sessionId).c;
      assert.equal(subCount, 2, "E2E-02: both submission rounds preserved");
      assert.equal(contCount, 1, "E2E-02: single continuation created");
      assert.equal(fbCount, 2, "E2E-02: both feedback verdicts preserved");
    } finally {
      db.close();
    }

    results.push({ id: "E2E-02", status: "VERIFIED", detail: "Two-round corrective loop preserved Round 1, delivered exact findings via 1 continuation, passed independent withheld acceptance test, and approved Round 2" });
    results.push({ id: "E2E-04", status: "VERIFIED", detail: "Zero-ACP origin recovery survived client disconnect and delivered durable return work to freshly connected authorized client" });
    results.push({ id: "E2E-06", status: "VERIFIED", detail: "Survived 6 OS SIGKILL server terminations across admission, R1 submit, CR commit, claim, R2 submit, and post-approval commit with zero lost feedback or duplication" });
    console.log("E2E PASS [E2E-02, E2E-04, E2E-06]: corrective loop + zero-ACP disconnect recovery + 6 SIGKILL boundaries verified");
  } finally {
    await Promise.allSettled([reviewer?.close(), agentA?.close()]);
    await srv.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`COMPILED-CANDIDATE E2E WORKFLOW SUITE: ALL PASSED (buildId=${candidate.metadata.buildId}, sha256=${candidate.recomputedContentSha256})`);
console.log("E2E_SUMMARY:", JSON.stringify(results));
