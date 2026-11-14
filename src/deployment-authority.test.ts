// Deployment-track authority resolution.
//
// generation.json is a tmux-track record. A systemd deployment never updates
// it, so a checkout's stale record must never be treated as live authority for
// the running service. These tests pin the priority order (runtime lock →
// server identity → committed service manifest → generation record) and the
// same-track rule that decides whether a persisted record is compared at all.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGenerationAuthority } from "./deployment-authority.js";
import { processStartToken } from "./runtime-lock.js";

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), "kontrol-authority-state-"));
  const releasesRoot = mkdtempSync(join(tmpdir(), "kontrol-authority-releases-"));
  return { stateDir, releasesRoot };
}

function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function writeLiveLock(stateDir: string, artifactPath: string, buildId: string, generationId = "gen-live") {
  writeJson(join(stateDir, "runtime.lock"), {
    lockToken: "token",
    launcher: "systemd",
    launcherPid: process.pid,
    launcherStartToken: processStartToken(process.pid),
    generationId,
    buildId,
    artifactPath,
    port: 1,
    acquiredAt: new Date().toISOString(),
  });
}

try {
  // ── Priority: a live runtime lock is the authority ──
  {
    const { stateDir, releasesRoot } = fixture();
    const artifact = join(releasesRoot, "live-build");
    writeLiveLock(stateDir, artifact, "live-build");
    const authority = resolveGenerationAuthority(stateDir);
    assert.equal(authority.source, "runtime-lock");
    assert.equal(authority.activeBuildId, "live-build");
    assert.equal(authority.generationId, "gen-live");
    assert.equal(authority.artifactPath, artifact);
    assert.equal(authority.generationRecordStatus, "unavailable");
  }

  // ── Cross-track: a tmux record from another artifact root is historical ──
  {
    const { stateDir, releasesRoot } = fixture();
    const artifact = join(releasesRoot, "live-build");
    writeLiveLock(stateDir, artifact, "live-build");
    writeJson(join(stateDir, "generation.json"), {
      status: "active",
      activeBuildId: "tmux-build",
      artifactPath: "/home/bamn/devspace/releases/tmux-build",
    });
    const authority = resolveGenerationAuthority(stateDir);
    assert.equal(authority.activeBuildId, "live-build", "the live lock wins over the stale record");
    assert.equal(authority.generationRecordSameTrack, false);
    assert.equal(authority.generationRecordStatus, "historical");
    assert.equal(authority.generationRecordActiveBuildId, "tmux-build");
  }

  // ── Same-track: a record under the live artifact root is compared ──
  {
    const { stateDir, releasesRoot } = fixture();
    const artifact = join(releasesRoot, "live-build");
    writeLiveLock(stateDir, artifact, "live-build");
    writeJson(join(stateDir, "generation.json"), {
      status: "active",
      activeBuildId: "tmux-build",
      artifactPath: artifact,
    });
    const authority = resolveGenerationAuthority(stateDir);
    assert.equal(authority.generationRecordSameTrack, true);
    assert.equal(authority.generationRecordStatus, "live");
    assert.equal(authority.activeBuildId, "live-build");
  }

  // ── Fallback: server identity when no live lock exists ──
  {
    const { stateDir, releasesRoot } = fixture();
    const artifact = join(releasesRoot, "identity-build");
    writeJson(join(stateDir, "server.identity.json"), {
      pid: process.pid,
      processStartTime: processStartToken(process.pid),
      instanceId: "srv_test",
      buildId: "identity-build",
      buildSha: "unknown",
      buildDirty: 0,
      startedAt: new Date().toISOString(),
      command: "test",
      generationId: "gen-identity",
      artifactPath: artifact,
    });
    const authority = resolveGenerationAuthority(stateDir);
    assert.equal(authority.source, "server-identity");
    assert.equal(authority.activeBuildId, "identity-build");
  }

  // ── Fallback: committed service manifest when no live runtime exists ──
  {
    const { stateDir, releasesRoot } = fixture();
    const otherRoot = mkdtempSync(join(tmpdir(), "kontrol-authority-other-"));
    const artifact = join(releasesRoot, "manifest-build");
    writeJson(join(stateDir, "service.json"), { buildId: "manifest-build", artifactPath: artifact });
    writeJson(join(stateDir, "generation.json"), {
      status: "active",
      activeBuildId: "tmux-build",
      artifactPath: join(otherRoot, "tmux-build"),
    });
    const authority = resolveGenerationAuthority(stateDir);
    assert.equal(authority.source, "service-manifest");
    assert.equal(authority.activeBuildId, "manifest-build");
    assert.equal(authority.generationRecordStatus, "historical",
      "a tmux record outside the committed artifact root is historical");
  }

  // ── Fallback: the generation record is the sole evidence on a tmux track ──
  {
    const { stateDir, releasesRoot } = fixture();
    const artifact = join(releasesRoot, "tmux-build");
    writeJson(join(stateDir, "generation.json"), {
      status: "active",
      activeBuildId: "tmux-build",
      artifactPath: artifact,
    });
    const authority = resolveGenerationAuthority(stateDir);
    assert.equal(authority.source, "generation-record");
    assert.equal(authority.activeBuildId, "tmux-build");
    assert.equal(authority.generationRecordStatus, "live");
  }

  // ── No evidence at all is an explicit unavailable state ──
  {
    const { stateDir } = fixture();
    const authority = resolveGenerationAuthority(stateDir);
    assert.equal(authority.source, "unavailable");
    assert.equal(authority.activeBuildId, undefined);
    assert.equal(authority.generationRecordStatus, "unavailable");
  }

  console.log("deployment-authority.test.ts: all assertions passed");
} finally {
  // mkdtemp directories are pruned by the host; nothing else to clean.
}
