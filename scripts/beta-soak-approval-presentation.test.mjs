// Regression test for the two qualification-hardening fixes:
//   1. scripts/probe-mcp-tunnel.mjs sends both x-kontrol-tunnel-reviewer and
//      x-kontrol-reviewer-token without leaking the credential to stdout/stderr,
//      and fails when the server rejects a missing/wrong reviewer credential.
//   2. scripts/beta-soak.mjs performs the full approval presentation lifecycle
//      (report_approval_presentation -> acknowledge_approval_presentation ->
//      provide_policy_approval with exact correlation IDs) instead of bypassing it.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();

// 1. Verify scripts/probe-mcp-tunnel.mjs header forwarding, rejection on bad
//    credential, and zero credential leakage in output.
{
  const observedHeaders = [];
  const expectedSecret = "probe-test-reviewer-secret-do-not-leak-987654321";

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      observedHeaders.push({
        method: req.method,
        url: req.url,
        tunnelReviewer: req.headers["x-kontrol-tunnel-reviewer"],
        reviewerToken: req.headers["x-kontrol-reviewer-token"],
      });
      if (
        req.headers["x-kontrol-tunnel-reviewer"] !== expectedSecret
        || req.headers["x-kontrol-reviewer-token"] !== expectedSecret
      ) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "reviewer credential rejected" }));
        return;
      }
      // Return a controlled 400 after recording the headers so the probe exits quickly.
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "mock-stop-after-auth-check" }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/mcp`;

  const runProbe = (secret) => new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        join(root, "scripts", "probe-mcp-tunnel.mjs"),
        "--url", baseUrl,
        "--timeout-ms", "2000",
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          ...(secret ? { KONTROL_MCP_TUNNEL_REVIEWER: secret } : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });

  try {
    // Valid secret: both headers must be forwarded and secret must never appear in logs.
    const withSecret = await runProbe(expectedSecret);
    assert.ok(observedHeaders.length > 0, "probe must contact the MCP endpoint");
    assert.equal(observedHeaders[0].tunnelReviewer, expectedSecret, "x-kontrol-tunnel-reviewer must be sent");
    assert.equal(observedHeaders[0].reviewerToken, expectedSecret, "x-kontrol-reviewer-token must be sent");
    assert.ok(!withSecret.stdout.includes(expectedSecret), "reviewer secret must never leak to stdout");
    assert.ok(!withSecret.stderr.includes(expectedSecret), "reviewer secret must never leak to stderr");

    // Wrong secret: server rejects with 403 and probe must exit non-zero.
    observedHeaders.length = 0;
    const withWrong = await runProbe("wrong-secret-value");
    assert.notEqual(withWrong.code, 0, "probe must fail when reviewer credential is rejected");
    assert.ok(!withWrong.stdout.includes("wrong-secret-value"), "wrong secret must not leak to stdout");
    assert.ok(!withWrong.stderr.includes("wrong-secret-value"), "wrong secret must not leak to stderr");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// 2. Verify scripts/beta-soak.mjs wires completeApprovalPresentation() for both
//    continuity and approval-resume flows and forwards correlation IDs.
{
  const soakSource = readFileSync(join(root, "scripts", "beta-soak.mjs"), "utf8");
  assert.match(soakSource, /async function completeApprovalPresentation\(/,
    "beta-soak must implement completeApprovalPresentation()");
  assert.match(soakSource, /name:\s*"report_approval_presentation"/,
    "beta-soak must call report_approval_presentation");
  assert.match(soakSource, /name:\s*"acknowledge_approval_presentation"/,
    "beta-soak must call acknowledge_approval_presentation");
  assert.match(soakSource, /deliveryCorrelationId:\s*presentation\.deliveryCorrelationId/,
    "beta-soak must pass exact deliveryCorrelationId");
  assert.match(soakSource, /presentationCorrelationId/,
    "beta-soak must pass exact presentationCorrelationId");
}

console.log("beta-soak-approval-presentation.test.mjs: all assertions passed");
