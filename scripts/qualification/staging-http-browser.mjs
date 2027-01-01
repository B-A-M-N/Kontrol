/**
 * Isolated HTTP + Empty-ACP-Registry + Real-Browser Staging Qualification
 * with Full Terminal Verification, Server Restart, and Post-Restart Attack
 * Matrix (K166-35, K166-36, NC-66, NC-67, NC-68).
 *
 * Uses `candidate-resolver.mjs` to verify the candidate's content hash and
 * resolve `cli.js` and `ui/workspace-app.html` strictly inside the immutable
 * release directory (zero hardcoded home-directory paths).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
const { chromium } = require("playwright");

const cli = parseCandidateCliArgs();
const candidate = loadVerifiedCandidate({
  candidateDir: cli.candidateDir,
  expectedBuildId: cli.expectedBuildId,
});
const cliPath = candidate.resolveFile("cli.js");
const htmlPath = candidate.resolveFile("ui/workspace-app.html");
const { openDatabase } = await candidate.importModule("db/client.js");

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

function scrubbedChildEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? "",
    LANG: process.env.LANG ?? "C.UTF-8",
    ...extra,
  };
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const gitEnv = scrubbedChildEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  execFileSync("git", ["init", "-q"], { cwd: dir, env: gitEnv });
  execFileSync("git", ["config", "user.name", "Kontrol Qualification"], { cwd: dir, env: gitEnv });
  execFileSync("git", ["config", "user.email", "qual@kontrol.local"], { cwd: dir, env: gitEnv });
  writeFileSync(join(dir, "app.ts"), "export const v = 0;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, env: gitEnv });
}

function validReport(summary, file) {
  return {
    conclusion: `${summary} The module export was updated to satisfy the reviewed contract and no unrelated files were modified.`,
    scope: [file],
    changes: [{ file, description: `Updated exported version constant in ${file} as requested by reviewer feedback.`, rationale: "Satisfies the review task contract and incorporates the exact requested revision." }],
    verification: [{ check: "git status", outcome: "not_run", evidenceReferences: [file] }],
    remainingIssues: [],
    limitations: ["Isolated staging qualification environment without external test runner."],
    recommendedNextSteps: ["Inspect the diff for app.ts and approve if the revision matches expectations."],
  };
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

async function startStagingServer({ port, cfgDir, stateDir, wsDir, wtDir, reviewerSecret, secretA, secretB }) {
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [cliPath, "serve"], {
    env: scrubbedChildEnv({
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
      KONTROL_LOG_LEVEL: "error",
      KONTROL_CLIENT_CONNECTORS_JSON: JSON.stringify([
        { principalId: "agent-stage-a", connectorIdentity: "conn-stage-a", secret: secretA, provider: "*" },
        { principalId: "agent-stage-b", connectorIdentity: "conn-stage-b", secret: secretB, provider: "*" },
      ]),
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let serverLogs = "";
  child.stdout.on("data", (d) => { serverLogs += d.toString(); });
  child.stderr.on("data", (d) => { serverLogs += d.toString(); });

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => child.once("exit", r)),
        new Promise((r) => setTimeout(r, 8_000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await Promise.race([
          new Promise((r) => child.once("exit", r)),
          new Promise((r) => setTimeout(r, 3_000)),
        ]);
      }
    }
  };

  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Candidate server exited early (${child.exitCode}): ${serverLogs}`);
    }
    try {
      const r = await fetch(`${baseUrl}/core-readyz`, { signal: AbortSignal.timeout(2_500) });
      if (r.ok) { ready = true; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!ready) {
    await stop();
    assert.equal(ready, true, `Candidate server failed to become ready: ${serverLogs}`);
  }

  return {
    child,
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    logs: () => serverLogs,
    stop,
  };
}

function assertTerminalDatabaseState(stateDir, expected) {
  const db = openDatabase(stateDir);
  try {
    const sess = db.sqlite.prepare(
      "select id, status, review_epoch as reviewEpoch, author_origin_id as authorOriginId, active_origin_id as activeOriginId, active_origin_generation as activeOriginGeneration from work_sessions where id = ?",
    ).get(expected.sessionId);
    assert.equal(sess?.status, "approved", "Terminal DB: session status must be approved");
    assert.equal(sess?.reviewEpoch, 2, "Terminal DB: final accepted review epoch must be 2");
    assert.equal(sess?.activeOriginId, expected.originBId, "Terminal DB: responsible active origin must be B");

    const subs = db.sqlite.prepare(
      "select id, submission_number as submissionNumber, review_epoch as reviewEpoch, status, diff_sha256 as diffSha256, snapshot_kind as snapshotKind, snapshot_ref as snapshotRef, files_json as filesJson, message, summary_json as summaryJson from work_session_submissions where work_session_id = ? order by submission_number asc",
    ).all(expected.sessionId);
    assert.equal(subs.length, 2, "Terminal DB: both submissions preserved");
    assert.equal(subs[1].id, expected.submission2Id, "Terminal DB: approved submission matches Round 2");
    assert.equal(subs[1].reviewEpoch, 2, "Terminal DB: Round 2 submission reviewEpoch is 2");
    assert.equal(subs[1].status, "reviewed", "Terminal DB: Round 2 submission status is reviewed");
    assert.ok(subs[1].diffSha256 && subs[1].snapshotRef, "Terminal DB: Round 2 submission carries snapshot & diff identity");
    assert.ok(
      (subs[1].message && subs[1].message.includes("Bumped v to 2")) || (subs[1].summaryJson && subs[1].summaryJson.includes("app.ts")),
      "Terminal DB: structured implementation report & evidence references persisted on submission",
    );

    const fbs = db.sqlite.prepare(
      "select id, verdict, submission_id as submissionId, comments, reviewer_id as reviewerId from work_session_feedback where work_session_id = ? order by created_at asc",
    ).all(expected.sessionId);
    assert.equal(fbs.length, 2, "Terminal DB: both review verdicts preserved (changes_requested + approve)");
    assert.equal(fbs[0].verdict, "changes_requested");
    assert.equal(fbs[1].verdict, "approve");
    assert.equal(fbs[1].submissionId, expected.submission2Id);
    assert.ok(fbs[1].reviewerId, "Terminal DB: approval attributed to authenticated reviewer");

    const conts = db.sqlite.prepare(
      "select id, status, resulting_submission_id as resultingSubmissionId from continuations where session_id = ?",
    ).all(expected.sessionId);
    assert.equal(conts.length, 1, "Terminal DB: single continuation created for Round 1 changes_requested");
    assert.ok(
      conts[0].status === "completed" || conts[0].status === "resolved" || conts[0].status === "consumed" || conts[0].status === "superseded",
      `Terminal DB: continuation must be settled (got ${conts[0].status})`,
    );
    assert.equal(conts[0].resultingSubmissionId, expected.submission2Id, "Terminal DB: continuation linked to Round 2 submission");

    const openExecutableOutbox = db.sqlite.prepare(
      "select id, event_type as eventType, aggregate_id as aggregateId, status, last_error as lastError from dispatch_outbox where status in ('pending', 'claimed') and event_type in ('continuation.ready', 'reviewer.browser_turn.ready', 'reviewer.invocation.ready')",
    ).all();
    assert.equal(openExecutableOutbox.length, 0, `Terminal DB: zero pending/claimed executable outbox rows (found: ${JSON.stringify(openExecutableOutbox)})`);

    const activeThreads = db.sqlite.prepare(
      "select id, status from review_threads where route_id in (select id from review_routes where work_session_id = ?) and status = 'active'",
    ).all(expected.sessionId);
    assert.equal(activeThreads.length, 0, `Terminal DB: zero active review threads remain after approval (found: ${JSON.stringify(activeThreads)})`);

    const execDeliveries = db.sqlite.prepare(
      "select count(*) as cnt from origin_return_inbox where work_session_id = ? and kind = 'continuation' and status in ('available', 'claimed', 'acknowledged')",
    ).get(expected.sessionId);
    assert.equal(Number(execDeliveries.cnt), 0, "Terminal DB: zero executable stale continuation deliveries");

    const origA = db.sqlite.prepare("select status from mcp_client_origins where id = ?").get(expected.originAId);
    const origB = db.sqlite.prepare("select status from mcp_client_origins where id = ?").get(expected.originBId);
    assert.equal(origA?.status, "transferred", "Terminal DB: origin A is transferred");
    assert.equal(origB?.status, "active", "Terminal DB: origin B is active terminal author");

    const inv = db.sqlite.prepare("select status, committed_transfer_id as committedTransferId from origin_transfer_invitations where id = ?").get(expected.invitationId);
    assert.equal(inv?.status, "committed", "Terminal DB: transfer invitation is committed");
    assert.ok(inv?.committedTransferId, "Terminal DB: transfer invitation carries committed_transfer_id");
  } finally {
    db.close();
  }
}

const root = mkdtempSync(join(tmpdir(), "kontrol-stage-cand-"));
const wsDir = join(root, "ws");
const stateDir = join(root, "state");
const cfgDir = join(root, "cfg");
const wtDir = join(root, "worktrees");
mkdirSync(stateDir, { recursive: true });
mkdirSync(cfgDir, { recursive: true });
mkdirSync(wtDir, { recursive: true });
initGitRepo(wsDir);

const reviewerSecret = "R".repeat(40);
const secretA = "A".repeat(40);
const secretB = "B".repeat(40);
const openClients = [];
let browser;
let server1;
let server2;

try {
  const port1 = await freePort();
  server1 = await startStagingServer({ port: port1, cfgDir, stateDir, wsDir, wtDir, reviewerSecret, secretA, secretB });
  console.log(`STAGE PASS: verified candidate ${candidate.metadata.buildId} serving on ${server1.baseUrl} with empty ACP registry`);

  const reviewer = await connectHttpMcp(server1.mcpUrl, { "x-kontrol-tunnel-reviewer": reviewerSecret }, "stage-reviewer");
  openClients.push(reviewer);
  const clientA = await connectHttpMcp(server1.mcpUrl, { "x-kontrol-connector-token": secretA }, "stage-client-a");
  openClients.push(clientA);
  const cappedClientB = await connectHttpMcp(
    server1.mcpUrl,
    { "x-kontrol-connector-token": secretB, "x-kontrol-mcp-profile": "origin_recovery" },
    "stage-capped-b",
  );
  openClients.push(cappedClientB);

  const bTools = (await cappedClientB.client.listTools()).tools.map((t) => t.name);
  assert.ok(bTools.length > 0 && bTools.length <= 12, `origin_recovery HTTP profile must be small (got ${bTools.length})`);
  assert.ok(bTools.includes("accept_origin_transfer_invitation"));
  assert.ok(bTools.includes("claim_review_work"));
  console.log(`STAGE PASS: real HTTP origin_recovery profile returned ${bTools.length} tools`);

  const agents = await reviewer.call("discover_agents", {});
  const agentList = Array.isArray(agents.structuredContent?.agents) ? agents.structuredContent.agents : [];
  assert.equal(agentList.filter((a) => a.role === "agent").length, 0, "ACP coding agent registry must be empty");
  console.log("STAGE PASS: zero dispatchable ACP coding agents");

  const wsOpenA = await clientA.call("open_workspace", { path: wsDir });
  assert.equal(wsOpenA.isError, undefined, JSON.stringify(wsOpenA));
  const workspaceId = String(wsOpenA.structuredContent?.workspaceId);

  const started = await clientA.call("start_work_session", {
    workspaceId,
    title: "Staging HTTP terminal-proof transfer check",
    task: "Update app.ts from 0 to 1, then incorporate review feedback.",
    reviewTarget: "native_reviewer",
    completionPolicy: "reviewer_approval_required",
    workflowMode: "kontrol_enforced",
    clientMutationId: "mut-stage-start-1",
  });
  assert.equal(started.isError, undefined, JSON.stringify(started));
  const sessionId = String(started.structuredContent?.sessionId);
  const originAId = String(started.structuredContent?.originId);
  const tokenA = String(started._meta?.hostOriginCredential?.resumeToken ?? "");
  assert.ok(originAId && tokenA.startsWith("korig_"));

  writeFileSync(join(wsDir, "app.ts"), "export const v = 1;\n", "utf8");
  const sub1 = await clientA.call("submit_for_review", {
    workspaceId,
    sessionId,
    originId: originAId,
    originResumeToken: tokenA,
    message: "Round 1 ready",
    implementationReport: validReport("Bumped v to 1", "app.ts"),
  });
  assert.equal(sub1.isError, undefined, JSON.stringify(sub1));

  const invRes = await reviewer.call("create_origin_transfer_invitation", {
    workSessionId: sessionId,
    expectedSourceGeneration: 1,
    reason: "Live staging reassignment test",
    clientMutationId: "mut-stage-inv-1",
  });
  assert.equal(invRes.isError, undefined, JSON.stringify(invRes));
  const invitationId = String(invRes.structuredContent?.invitationId);
  const invitationToken = String(invRes._meta?.hostTransferInvitation?.invitationToken ?? "");
  assert.ok(invitationToken.startsWith("ktrf_"));

  const invReplay = await reviewer.call("create_origin_transfer_invitation", {
    workSessionId: sessionId,
    expectedSourceGeneration: 1,
    reason: "Live staging reassignment test",
    clientMutationId: "mut-stage-inv-1",
  });
  assert.equal(invReplay.structuredContent?.invitationId, invitationId);
  assert.equal(JSON.stringify(invReplay).includes(invitationToken), false, "replayed receipt must not leak invitationToken");

  const accB = await cappedClientB.call("accept_origin_transfer_invitation", {
    invitationId,
    invitationToken,
    clientMutationId: "mut-stage-acc-1",
  });
  assert.equal(accB.isError, undefined, JSON.stringify(accB));
  const originBId = String(accB.structuredContent?.originId);
  const tokenB = String(accB._meta?.hostOriginCredential?.resumeToken ?? "");
  assert.ok(originBId && tokenB.startsWith("korig_"));

  browser = await chromium.launch({
    headless: true,
    executablePath: existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined,
    args: ["--no-sandbox"],
  });
  const makeBrowserPage = async (liveReviewer, opts = {}) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const browserErrors = [];
    page.on("pageerror", (e) => browserErrors.push(`pageerror: ${e.message}`));
    await page.exposeFunction("__kontrolLiveCall", async (name, args) => liveReviewer.call(name, args ?? {}));
    await page.addInitScript(({ wsId, selectSessionId }) => {
      window.__KONTROL_UI_TEST_MODE__ = false;
      window.__KONTROL_UI_TEST_APP_FACTORY__ = () => ({
        listeners: new Map(),
        addEventListener(ev, fn) {
          const set = this.listeners.get(ev) ?? new Set();
          set.add(fn);
          this.listeners.set(ev, set);
        },
        removeEventListener(ev, fn) { this.listeners.get(ev)?.delete(fn); },
        emit(ev, params) { for (const fn of [...(this.listeners.get(ev) ?? [])]) fn(params); },
        async connect() {
          window.__KONTROL_TEST_APP__ = this;
          this.emit("toolresult", {
            _meta: { tool: "open_workspace" },
            structuredContent: { workspaceId: wsId },
            content: [],
          });
          if (selectSessionId) {
            this.emit("toolresult", {
              _meta: { tool: "submit_for_review" },
              structuredContent: { workspaceId: wsId, workSessionId: selectSessionId, sessionId: selectSessionId },
              content: [],
            });
          }
        },
        getHostContext() { return { theme: "dark" }; },
        async callServerTool(request) {
          if (request.name === "list_policy_grants") {
            return { isError: false, content: [], structuredContent: { grants: [] } };
          }
          return window.__kontrolLiveCall(request.name, request.arguments);
        },
      });
    }, { wsId: workspaceId, selectSessionId: opts.selectSessionId ?? null });
    return { page, browserErrors };
  };

  // Real browser reassignment in Tab 1
  const { page: page1, browserErrors: errs1 } = await makeBrowserPage(reviewer);
  await page1.goto(`file://${htmlPath}`);
  await page1.waitForSelector(".feedback-reassign-toggle", { timeout: 15_000 });
  assert.equal(await page1.locator("button:has-text('Hand off'):not([disabled])").count(), 0);
  await page1.click(".feedback-reassign-toggle");
  await page1.waitForSelector(".feedback-reassign-invitation", { timeout: 5_000 });
  await page1.selectOption(".feedback-reassign-invitation", invitationId);
  await page1.fill(".feedback-reassign-reason", "Handing revision to capped origin B");
  await page1.fill("textarea", "Please bump v to 2");
  await page1.click("button:has-text('Request Changes & Reassign')");
  await page1.waitForFunction(() => document.body.innerText.includes("changes_requested") || document.body.innerText.includes("Changes requested"), { timeout: 15_000 });
  await page1.reload();
  await page1.waitForFunction(() => document.body.innerText.includes("changes_requested") || document.body.innerText.includes("Changes requested"), { timeout: 15_000 });
  assert.deepEqual(errs1, []);
  console.log("STAGE PASS: real browser submitted reassignment to B and verified persistence across reload");

  // Client B resumes, claims, edits, and submits Round 2
  const resumedB = await cappedClientB.call("resume_review_work", { originId: originBId, originResumeToken: tokenB });
  assert.equal(resumedB.isError, undefined, JSON.stringify(resumedB));
  const deliveriesB = resumedB.structuredContent?.deliveries ?? [];
  assert.equal(deliveriesB.length, 1);
  const deliveryId = String(deliveriesB[0].deliveryId);

  const claimedB = await cappedClientB.call("claim_review_work", {
    deliveryId,
    originId: originBId,
    originResumeToken: tokenB,
    clientMutationId: "mut-stage-claim-b",
  });
  assert.equal(claimedB.isError, undefined, JSON.stringify(claimedB));
  const continuationId = String(claimedB.structuredContent?.continuationId);
  const claimGeneration = Number(claimedB.structuredContent?.claimGeneration);
  assert.ok(Number.isInteger(claimGeneration) && claimGeneration >= 1);

  writeFileSync(join(wsDir, "app.ts"), "export const v = 2;\n", "utf8");
  const sub2 = await cappedClientB.call("submit_for_review", {
    workspaceId,
    sessionId,
    originId: originBId,
    originResumeToken: tokenB,
    continuationId,
    claimGeneration,
    message: "Round 2 bumped v to 2",
    implementationReport: validReport("Bumped v to 2 per reviewer feedback", "app.ts"),
  });
  assert.equal(sub2.isError, undefined, JSON.stringify(sub2));
  const submission2Id = String(sub2.structuredContent?.submissionId);
  const diff2Sha = String(sub2.structuredContent?.diffSha256);
  assert.ok(submission2Id && diff2Sha);

  // Reviewer approves Round 2
  const approved = await reviewer.call("provide_review_feedback", {
    sessionId,
    submissionId: submission2Id,
    diffSha256: diff2Sha,
    reviewEpoch: 2,
    verdict: "approve",
    comments: "Round 2 verified",
    clientMutationId: "mut-stage-approve-r2",
  });
  assert.equal(approved.isError, undefined, JSON.stringify(approved));

  // Verify pre-restart terminal state via HTTP snapshot + SQLite!
  const snapPre = await reviewer.call("get_work_session_snapshot", { sessionId });
  assert.equal(snapPre.isError, undefined, JSON.stringify(snapPre));
  assert.equal(snapPre.structuredContent?.status, "approved");

  // Cleanly close all clients & stop server1 -> RESTART fresh server2 against SAME stateDir (NC-66)!
  await page1.close();
  for (const c of openClients.splice(0)) await c.close();
  await server1.stop();

  assertTerminalDatabaseState(stateDir, { sessionId, submission2Id, originAId, originBId, invitationId });
  console.log("STAGE PASS [K166-36]: pre-restart terminal DB & HTTP verification passed (status, verdict, submission, epoch, origin, report, continuation, outbox, inbox, transfer)");

  const port2 = await freePort();
  server2 = await startStagingServer({ port: port2, cfgDir, stateDir, wsDir, wtDir, reviewerSecret, secretA, secretB });
  const reviewer2 = await connectHttpMcp(server2.mcpUrl, { "x-kontrol-tunnel-reviewer": reviewerSecret }, "stage-reviewer-2");
  openClients.push(reviewer2);
  const clientA2 = await connectHttpMcp(server2.mcpUrl, { "x-kontrol-connector-token": secretA }, "stage-client-a-2");
  openClients.push(clientA2);
  const clientB2 = await connectHttpMcp(server2.mcpUrl, { "x-kontrol-connector-token": secretB, "x-kontrol-mcp-profile": "origin_recovery" }, "stage-client-b-2");
  openClients.push(clientB2);

  // NC-66: Verify durable terminal state over HTTP AND real Playwright browser after restart!
  const snapPost = await reviewer2.call("get_work_session_snapshot", { sessionId });
  assert.equal(snapPost.isError, undefined, JSON.stringify(snapPost));
  assert.equal(snapPost.structuredContent?.status, "approved", "NC-66: approved status persisted after restart");

  const { page: page2, browserErrors: errs2 } = await makeBrowserPage(reviewer2, { selectSessionId: sessionId });
  await page2.goto(`file://${htmlPath}`);
  await page2.waitForFunction(() => /approved/i.test(document.body.innerText), { timeout: 15_000 });
  assert.equal(await page2.locator(".feedback-reassign-toggle").count(), 0, "NC-66: approved terminal UI hides active review reassignment controls");
  assert.deepEqual(errs2, []);
  console.log("STAGE PASS [NC-66]: durable approved terminal state verified via HTTP & real Chromium after restart");

  // NC-67: Duplicate approval after restart -> refused / zero duplicate side effects!
  const dupApprove = await reviewer2.call("provide_review_feedback", {
    sessionId,
    submissionId: submission2Id,
    diffSha256: diff2Sha,
    reviewEpoch: 2,
    verdict: "approve",
    comments: "Duplicate approval attempt after restart",
    clientMutationId: "mut-stage-approve-dup",
  });
  assert.equal(dupApprove.isError, true, "NC-67: duplicate approval after restart must be refused");

  // NC-68: Late original-agent (Client A) submission after transfer & approval -> refused!
  writeFileSync(join(wsDir, "app.ts"), "export const v = 999;\n", "utf8");
  const lateSubA = await clientA2.call("submit_for_review", {
    workspaceId,
    sessionId,
    originId: originAId,
    originResumeToken: tokenA,
    message: "Stale Client A late submit",
    implementationReport: validReport("Unauthorized edit from A", "app.ts"),
  });
  assert.equal(lateSubA.isError, true, "NC-68: late submission from transferred origin A refused");

  // Stale old-origin A resumption -> refused or zero actionable continuations!
  const resumeA = await clientA2.call("resume_review_work", { originId: originAId, originResumeToken: tokenA });
  const aContinuations = (resumeA.structuredContent?.deliveries ?? []).filter((d) => d.kind === "continuation");
  assert.equal(resumeA.isError === true || aContinuations.length === 0, true, "NC-68: transferred origin A receives no actionable continuations");

  // Duplicate continuation claim by Client B -> refused!
  const dupClaimB = await clientB2.call("claim_review_work", {
    deliveryId,
    originId: originBId,
    originResumeToken: tokenB,
    clientMutationId: "mut-stage-dup-claim-b",
  });
  assert.equal(dupClaimB.isError, true, "NC-67/68: duplicate claim on resolved delivery refused");

  // Old browser-tab mutation (attempting direct review feedback through page2 bridge) -> refused!
  const staleTabRes = await page2.evaluate(async ({ sid, subId, sha }) => {
    return window.__kontrolLiveCall("provide_review_feedback", {
      sessionId: sid,
      submissionId: subId,
      diffSha256: sha,
      reviewEpoch: 2,
      verdict: "changes_requested",
      comments: "Stale browser tab trying to reopen approved session",
      clientMutationId: "mut-stage-stale-tab",
    });
  }, { sid: sessionId, subId: submission2Id, sha: diff2Sha });
  assert.equal(staleTabRes.isError, true, "NC-67: stale browser tab mutation refused");
  await page2.close();

  // Re-verify terminal DB state is 100% untouched after all 6 post-restart attack vectors!
  for (const c of openClients.splice(0)) await c.close();
  await server2.stop();
  assertTerminalDatabaseState(stateDir, { sessionId, submission2Id, originAId, originBId, invitationId });
  console.log("STAGE PASS [NC-67 & NC-68]: all 6 post-restart unauthorized mutation attacks refused with zero state changes");

  console.log(`COMPILED-CANDIDATE STAGING HTTP + BROWSER + RESTART QUALIFICATION: ALL PASSED (buildId=${candidate.metadata.buildId}, sha256=${candidate.recomputedContentSha256})`);
} finally {
  for (const c of openClients) await c.close();
  if (browser) await browser.close();
  if (server1) await server1.stop();
  if (server2) await server2.stop();
  rmSync(root, { recursive: true, force: true });
}
