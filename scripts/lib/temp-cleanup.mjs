import { rmSync } from "node:fs";

export const TRANSIENT_WIN32_CLEANUP_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

/**
 * Remove a temporary directory with bounded retries and narrow Windows
 * transient-lock classification. Never silently suppresses unrelated
 * filesystem errors, and never masks a primary test/operation error.
 */
export function removeTempDirectory(
  targetPath,
  {
    platform = process.platform,
    maxRetries = 10,
    retryDelayMs = 100,
    tolerateWindowsTransient = false,
    label = "cleanup",
    rm = rmSync,
    warn = console.warn,
  } = {},
) {
  try {
    rm(targetPath, { recursive: true, force: true, maxRetries, retryDelay: retryDelayMs });
    return { ok: true, path: targetPath };
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "UNKNOWN";
    const isTransientWin32 = platform === "win32" && TRANSIENT_WIN32_CLEANUP_CODES.has(code);
    if (isTransientWin32 && tolerateWindowsTransient) {
      warn(`[${label}] transient Windows cleanup residue (${code}) at ${targetPath}`);
      return { ok: false, path: targetPath, code, transient: true, error };
    }
    const wrapped = new Error(
      `[${label}] failed to remove ${targetPath} (${code}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
    wrapped.code = code;
    throw wrapped;
  }
}

/**
 * Run cleanup in a `finally` block without masking an already-thrown primary
 * error. If no primary error occurred, a non-tolerated cleanup error propagates.
 */
export function cleanupPreservingPrimaryError(targetPath, primaryError, options = {}) {
  try {
    return removeTempDirectory(targetPath, options);
  } catch (cleanupError) {
    if (primaryError) {
      const warn = options.warn ?? console.warn;
      warn(
        `[${options.label ?? "cleanup"}] secondary cleanup failure after primary error: ` +
        `${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
      return { ok: false, path: targetPath, code: cleanupError?.code ?? "UNKNOWN", transient: false, error: cleanupError };
    }
    throw cleanupError;
  }
}
