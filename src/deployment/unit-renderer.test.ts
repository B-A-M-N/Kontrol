import assert from "node:assert/strict";
import { systemdQuote } from "./unit-renderer.js";

const EXEC_START_PATTERN = /^ExecStart=\/usr\/bin\/env node ".*dist(?:\/|\\\\)cli\.js" serve$/m;

// 1. POSIX path
const posixLine = `ExecStart=/usr/bin/env node ${systemdQuote("/opt/kontrol/dist/cli.js")} serve`;
assert.equal(posixLine, 'ExecStart=/usr/bin/env node "/opt/kontrol/dist/cli.js" serve');
assert.match(posixLine, EXEC_START_PATTERN);

// 2. Windows drive-letter path (systemdQuote escapes backslashes)
const winLine = `ExecStart=/usr/bin/env node ${systemdQuote("C:\\Users\\runneradmin\\kontrol\\dist\\cli.js")} serve`;
assert.equal(winLine, 'ExecStart=/usr/bin/env node "C:\\\\Users\\\\runneradmin\\\\kontrol\\\\dist\\\\cli.js" serve');
assert.match(winLine, EXEC_START_PATTERN);

// 3. Path containing spaces (POSIX and Windows)
const winSpaced = `ExecStart=/usr/bin/env node ${systemdQuote("C:\\Temp Folder\\My App\\dist\\cli.js")} serve`;
assert.match(winSpaced, EXEC_START_PATTERN);
const posixSpaced = `ExecStart=/usr/bin/env node ${systemdQuote("/tmp/kontrol release dir/dist/cli.js")} serve`;
assert.match(posixSpaced, EXEC_START_PATTERN);

// 4. Negative cases: wrong executable or source checkout path must NOT match
assert.doesNotMatch(
  `ExecStart=/usr/bin/env node ${systemdQuote("/opt/kontrol/src/cli.ts")} serve`,
  EXEC_START_PATTERN,
);
assert.doesNotMatch(
  `ExecStart=/usr/bin/env tsx ${systemdQuote("/opt/kontrol/dist/cli.js")} serve`,
  EXEC_START_PATTERN,
);
assert.doesNotMatch(
  `ExecStart=/usr/bin/env node ${systemdQuote("C:\\Users\\runneradmin\\kontrol\\dist\\server.js")} serve`,
  EXEC_START_PATTERN,
);

console.log("deployment/unit-renderer.test.ts: all assertions passed");
