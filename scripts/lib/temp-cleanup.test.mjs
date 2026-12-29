import assert from "node:assert/strict";
import { cleanupPreservingPrimaryError, removeTempDirectory } from "./temp-cleanup.mjs";

const warnings = [];
const warn = (msg) => warnings.push(msg);

function makeFsError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// 1. Transient Windows lock codes are tolerated ONLY when explicitly enabled on win32.
for (const code of ["EBUSY", "EPERM", "ENOTEMPTY"]) {
  const res = removeTempDirectory("C:\\tmp\\locked", {
    platform: "win32",
    tolerateWindowsTransient: true,
    label: "test",
    warn,
    rm: () => { throw makeFsError(code, "locked"); },
  });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.equal(res.code, code);
}
assert.equal(warnings.length, 3);

// 2. Non-transient errors are NEVER suppressed even on win32.
assert.throws(
  () => removeTempDirectory("C:\\tmp\\bad", {
    platform: "win32",
    tolerateWindowsTransient: true,
    label: "test",
    warn,
    rm: () => { throw makeFsError("EACCES", "permission denied"); },
  }),
  /EACCES/,
);

// 3. POSIX transient errors are NEVER suppressed.
assert.throws(
  () => removeTempDirectory("/tmp/locked", {
    platform: "linux",
    tolerateWindowsTransient: true,
    label: "test",
    warn,
    rm: () => { throw makeFsError("EBUSY", "busy"); },
  }),
  /EBUSY/,
);

// 4. cleanupPreservingPrimaryError does not mask a primary error.
const primary = new Error("primary test failure");
const secondaryWarnings = [];
const preserved = cleanupPreservingPrimaryError("/tmp/bad", primary, {
  platform: "linux",
  label: "test",
  warn: (msg) => secondaryWarnings.push(msg),
  rm: () => { throw makeFsError("EACCES", "cleanup denied"); },
});
assert.equal(preserved.ok, false);
assert.equal(secondaryWarnings.length, 1);
assert.match(secondaryWarnings[0], /secondary cleanup failure/);

// 5. cleanupPreservingPrimaryError throws when there is NO primary error.
assert.throws(
  () => cleanupPreservingPrimaryError("/tmp/bad", null, {
    platform: "linux",
    label: "test",
    rm: () => { throw makeFsError("EACCES", "cleanup denied"); },
  }),
  /EACCES/,
);

console.log("temp-cleanup.test.mjs: all assertions passed");
