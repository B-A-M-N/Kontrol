import assert from "node:assert/strict";
import {
  createWebUiSafeSubmissionProjection,
  isCloudProtectedPath,
  parseDiffGitHeaderPaths,
  projectDiffForCloud,
  projectGitStatusForCloud,
  redactCloudText,
  sanitizeCloudReviewPayload,
  unquoteGitPath,
} from "./webui-cloud-projection.js";

// Classifier: protected vs. templates, extended credential locations
for (const p of [".env", ".env.local", "a/.env.production", "server.pem", "x/id_rsa", ".git-credentials",
  ".aws/credentials", "home/.docker/config.json", "kubeconfig", "application_default_credentials.json",
  "AuthKey_X.p8", "store.jks", "infra/prod.tfvars", "secrets dir/anything.txt".replace("anything.txt", "secrets.json")]) {
  assert.equal(isCloudProtectedPath(p), true, `${p} is protected`);
}
for (const p of [".env.example", ".env.sample", "src/app.ts", "README.md", "docs/environment.md"]) {
  assert.equal(isCloudProtectedPath(p), false, `${p} is not protected`);
}

// Quoted / C-escaped paths
assert.equal(unquoteGitPath('"secrets dir/server.pem"'), "secrets dir/server.pem");
assert.equal(unquoteGitPath('"caf\\303\\251/.env"'), "café/.env");
assert.deepEqual(parseDiffGitHeaderPaths('diff --git "a/secrets dir/server.pem" "b/secrets dir/server.pem"'),
  ["secrets dir/server.pem", "secrets dir/server.pem"]);
assert.deepEqual(parseDiffGitHeaderPaths("diff --git a/my dir/x.ts b/my dir/x.ts"), ["my dir/x.ts"]);

// Diff projection: reproduced bypass (quoted PEM) must be structurally omitted
const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----";
const diff = [
  'diff --git "a/secrets dir/server.pem" "b/secrets dir/server.pem"',
  "new file mode 100644",
  "--- /dev/null",
  '+++ "b/secrets dir/server.pem"',
  ...pem.split("\n").map((l) => `+${l}`),
  "diff --git a/.env b/.env",
  "+API_KEY=sk-abcdefghijklmnopqrstuvwxyz0123456789",
  "diff --git a/src/app.ts b/src/app.ts",
  "+++ b/src/app.ts",
  "+export const ok = true;",
  "diff --git a/old.txt b/.env.local",
  "rename from old.txt",
  "rename to .env.local",
  "+SECRET=1",
].join("\n");
const projected = projectDiffForCloud(diff);
assert.equal(projected.omittedProtectedCount, 3);
assert.ok(!projected.patch.includes("PRIVATE KEY"), "PEM must not survive");
assert.ok(!projected.patch.includes("MIIEvQ"), "PEM body must not survive");
assert.ok(!projected.patch.includes("sk-abc"), ".env hunk must not survive");
assert.ok(!projected.patch.includes("server.pem") && !projected.patch.includes(".env"), "omission marker never names protected files");
assert.ok(projected.patch.includes("export const ok = true;"));

// Unparsable header fails closed
assert.equal(projectDiffForCloud('diff --git "a/unterminated\n+secret').omittedProtectedCount, 1);

// Git status: two-column porcelain + rename forms (reproduced bypass)
const status = projectGitStatusForCloud(["?? .env", " M .env.local", "M  src/app.ts", "R  old.txt -> .env.prod", '?? "secrets dir/server.pem"', "?? .env.example"].join("\n"));
assert.equal(status.omittedProtectedCount, 4);
assert.ok(status.text.includes("src/app.ts") && status.text.includes(".env.example"));
assert.ok(!status.text.includes(".env.local") && !status.text.includes("server.pem") && !status.text.includes(".env.prod"));

// Textual redaction incl. PEM defense in depth, recursive payload sanitation
assert.ok(!redactCloudText(`x\n${pem}\ny`).includes("MIIEvQ"));
const deep = sanitizeCloudReviewPayload({ a: [{ b: `token=abcdef1234567890SECRET` }], c: pem });
assert.ok(!JSON.stringify(deep).includes("abcdef1234567890SECRET"));
assert.ok(!JSON.stringify(deep).includes("MIIEvQ"));

// Submission projection: incomplete inspection + stable projection hash + file list omission
const sub = createWebUiSafeSubmissionProjection({
  diff, files: [{ path: ".env" }, { path: "src/app.ts" }, { path: "new.txt", previousPath: "server.pem" }], message: "update token=hunter2hunter2",
});
assert.equal(sub.inspectionComplete, false);
assert.deepEqual(sub.inspectionLimitations, ["protected_paths_omitted", "secret_values_redacted"]);
assert.deepEqual(sub.files.map((f) => f.path), ["src/app.ts"]);
assert.ok(!(sub.message ?? "").includes("hunter2hunter2"));
assert.match(sub.cloudProjectionSha256, /^[a-f0-9]{64}$/);

// Secret redaction alone marks inspection incomplete
const secretOnly = createWebUiSafeSubmissionProjection({
  diff: "diff --git a/src/a.ts b/src/a.ts\n+const key = 'sk-12345678901234567890';",
  files: [{ path: "src/a.ts" }],
});
assert.equal(secretOnly.inspectionComplete, false);
assert.deepEqual(secretOnly.inspectionLimitations, ["secret_values_redacted"]);

const clean = createWebUiSafeSubmissionProjection({ diff: "diff --git a/src/a.ts b/src/a.ts\n+x", files: [{ path: "src/a.ts" }] });
assert.equal(clean.inspectionComplete, true);
assert.deepEqual(clean.inspectionLimitations, []);

console.log("webui-cloud-projection.test.ts: all assertions passed");
