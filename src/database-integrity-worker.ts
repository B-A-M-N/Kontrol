import Database from "better-sqlite3";
import { parentPort, workerData } from "node:worker_threads";

// tsx exposes CommonJS native modules through a namespace wrapper in worker
// threads, while the compiled ESM artifact receives the constructor directly.
const DatabaseConstructor = (Database as unknown as { default?: typeof Database }).default ?? Database;

interface IntegrityWorkerData {
  databasePath: string;
  delayMs?: number;
}

interface IntegrityWorkerResult {
  ok: boolean;
  detail: string;
  durationMs: number;
}

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function sendResult(result: IntegrityWorkerResult): void {
  if (parentPort) {
    parentPort.postMessage(result);
    return;
  }
  if (typeof process.send === "function") {
    process.send(result);
  }
}

async function runCheck(input: IntegrityWorkerData): Promise<void> {
  const startedAt = performance.now();
  let database: Database.Database | undefined;
  try {
    database = new DatabaseConstructor(input.databasePath, { readonly: true, fileMustExist: true });
    database.pragma("busy_timeout = 1000");
    // Test-only delay lets the regression test model a scan longer than the
    // supervisor's old probe timeout without blocking the serving isolate.
    if (input.delayMs && input.delayMs > 0) await sleep(input.delayMs);
    const result = database.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
    const detail = String(result?.quick_check ?? "quick_check returned no result");
    sendResult({
      ok: detail === "ok",
      detail,
      durationMs: Math.round(performance.now() - startedAt),
    });
  } catch (error) {
    sendResult({
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
      durationMs: Math.round(performance.now() - startedAt),
    });
  } finally {
    database?.close();
  }
}

if (parentPort && workerData) {
  void runCheck(workerData as IntegrityWorkerData);
} else {
  const dbPath = process.env.KONTROL_INTEGRITY_DB_PATH?.trim();
  const delayMs = Number(process.env.KONTROL_INTEGRITY_DELAY_MS ?? "0") || 0;
  if (dbPath) {
    void runCheck({ databasePath: dbPath, delayMs }).finally(() => {
      process.exit(0);
    });
  } else {
    process.once("message", (msg: IntegrityWorkerData) => {
      void runCheck(msg).finally(() => {
        process.exit(0);
      });
    });
  }
}
