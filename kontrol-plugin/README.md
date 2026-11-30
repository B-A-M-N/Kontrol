# Kontrol Plugin

Canonical plugin packaging for the Kontrol control plane. The hosted plugin is
App-backed; its immutable identity is preserved across updates:

| Identity | Value |
|---|---|
| Manifest name | `dev-6a526f280aec81919bd3c5c6b9ad5a15` |
| App ID | `asdk_app_6a526f280aec81919bd3c5c6b9ad5a15` |

Product/user-visible branding is **Kontrol**. Do not attempt a hosted rename by
changing immutable manifest identifiers; a platform-side rename, if one becomes
available, is an explicitly authorized connection migration, not an ordinary
plugin update. The legacy `devdesktop` name survives only as a compatibility
alias (Workspace App resource URIs in `src/workspace-app-resource.ts`); new
surface uses the Kontrol identity.

## Layout

```
kontrol-plugin/
├── plugin.json              # Portable manifest (source of truth for version)
├── .codex-plugin/plugin.json # Host-compatible manifest (must agree on version)
├── .app.json                # Existing App identity binding
├── release-contract.json    # Expected identities, runtime range, skill source
├── validate.mjs             # Package + release-contract verification
├── README.md                # This file
└── artifacts/               # Generated archives + release metadata (gitignored)
```

Skills are **not** maintained here. Canonical skill sources live in
`.codex/skills/<name>/SKILL.md`; the packaging script copies them into the
archive. Never edit a skill copy inside this directory — edit the canonical
source and rebuild.

## Build

```sh
node scripts/build-plugin-package.mjs
```

Produces `kontrol-plugin/artifacts/kontrol-plugin-update-<version>.zip` and
`release-metadata-<version>.json`. The archive is deterministic: fixed
timestamps, fixed entry order — the same inputs always produce the same
SHA-256. Version comes from `release-contract.json` and must match both
manifests; the script fails closed on disagreement.

## Validate

```sh
cd kontrol-plugin && node validate.mjs            # staging layout
node validate.mjs --archive artifacts/kontrol-plugin-update-1.1.0.zip  # the ZIP itself
```

Validation covers: manifest parse + name/version agreement, release-contract
identities, declared skill inventory (no hardcoded count), schema pointers,
App binding, secrets scan, negative-authority checks, and — with `--archive` —
every ZIP member against the canonical source hashes.

## Publish (operator action)

1. Build and validate (both staging and the generated ZIP).
2. Fresh-read the installed release in the Plugin Creator backend; record the
   release ID into `release-metadata-<version>.json`
   `publication.expectedBackendReleaseId`.
3. Upload the archive as an **update** to the existing plugin
   (`plugin_asdk_app_6a526f280aec81919bd3c5c6b9ad5a15`). Do not create a
   replacement App.
4. After upload, read back the installed release and only then flip
   `publication.status` from `candidate_not_installed`. A candidate is never
   reported as installed/published from local evidence alone.

Rollback: re-upload the previous archive. Skill-only packages change no tool,
connection, identity, or auth surface.

## Release contract

`release-contract.json` declares the plugin version, the supported Kontrol
runtime range (`supportedRuntime`), required WebUI protocol IDs (from
`src/mcp/protocol-contract-registry.ts`), and the canonical skill source.
Plugin releases are independently versioned from the runtime; a plugin at
`1.1.0` is compatible with any runtime satisfying the declared range.
`capabilityPolicy: discover_at_runtime` — a skill describing a capability is
never evidence the corresponding tools are present in the current catalog;
tools are discovered from the live `tools/list` surface.
