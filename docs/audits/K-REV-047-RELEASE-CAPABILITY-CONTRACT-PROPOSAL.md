# K-REV-047 — Release Capability Contract (Option A Adopted)

**Status:** **ADOPTED & IMPLEMENTED** (2026-12-07) per explicit operator authorization, separating **private operational deployment** (`private_operational_deployment`), **general-purpose public release** (`public_general_mcp`), and **provider-qualified ChatGPT release** (`public_chatgpt_qualified`, retained as the default strict track).
**Implementation:** `scripts/lib/release-evidence-contract.mjs` (`RELEASE_POLICY_TRACKS`, `validateQualificationForTrack`, `policyTracks`, `hostIntegrations`), `scripts/lib/release-verify.mjs` (refuses `private_operational_deployment` for npm publication; defaults to `public_chatgpt_qualified`), and `docs/release.md`.

---

## 1. Structural Problem Statement

As documented in `docs/mcp-tool-catalog-ack.md` and `docs/release.md`:

1. Kontrol's current universal stable-beta release gate requires `externalCatalogFresh === true`, which demands a machine-verified `host_integration` producer confirming ChatGPT's internal callable-tool registry matches Kontrol's deployed catalog.
2. The current ChatGPT MCP host integration does **not** expose a trusted producer for its internal callable registry. Operator captures are permanently classified as `operator_reported` and `host_capture_unsupported`.
3. Consequently, **no Kontrol candidate—even one that passes every code, artifact, security, migration, 12-hour endurance, uptime, and operational-receipt gate—can satisfy the current universal `combined` publication predicate.**

Weakening or waiving `hostRegistrationVerified` to obtain a green result would be a contract violation and is explicitly rejected. Instead, the release contract itself should separate **general Kontrol release qualification** from **provider-specific host integration acceptance**.

---

## 2. Proposed Capability-Scoped Qualification Model

Define four explicit, non-overlapping qualification claims in the versioned release evidence contract (`receiptVersion: 2+`):

| Claim | Field | Authority & Required Evidence | What It Authorizes |
|---|---|---|---|
| **Code Qualified** | `codeQualified` | Clean checkout, canonical runtime/security/policy/migration/package test suites, fault matrix (`supervised-mission-loop`), immutable candidate build, source identity stability. | Engineering readiness; candidate eligible for isolated deployment UAT and endurance soak. Never authorizes publication. |
| **Artifact Qualified** | `artifactQualified` | `codeQualified` + release-local import closure (`validate-release.mjs`), isolated boot smoke, installed-product UAT against exact immutable artifact, independent content-hash verification (`verifyReleaseArtifact`). | Artifact eligible for isolated deployment and endurance qualification. Never authorizes publication. |
| **Deployment Qualified** | `deploymentQualified` | `artifactQualified` + 12-hour uninterrupted continuity soak (`validateBetaSoakEvidence`) + 12-hour CI-attested deployment uptime bound to the exact same `serviceName`, `stateDirectory`, `generationId`, `instanceId`, `buildId`, `sourceSha`, and `contentSha256` + fresh, build/subject-bound operational receipts (`validateOperationalReceiptReport`) for the declared deployment profile + verified external transport. | Eligible for general-purpose Kontrol release (CLI, MCP server, stdio/HTTP/tunnel transport, ACP workers) **without** claiming ChatGPT-specific host registry verification. |
| **Host Integration Qualified** | `hostIntegrations.<provider>.qualified` | `deploymentQualified` + provider-specific, independently verified host evidence (e.g., `chatgpt_mcp_host`: trusted host-integration catalog acknowledgement + official OAuth consent/execution receipt; `generic_mcp_client`: strict MCP protocol + catalog-ack conformance). | Eligible to advertise and ship with `<provider>` declared operationally supported. |

---

## 3. Proposed Publication Eligibility Policy (Requires Operator Approval)

Under this proposal, publication tracks are explicitly declared in the release manifest and receipt:

1. **General Release (`releaseTrack: "general_mcp"`):**
   - Requires `codeQualified && artifactQualified && deploymentQualified`.
   - Must explicitly declare `unsupportedHostClaims: ["chatgpt_host_catalog_registry"]` in release notes and package metadata whenever `hostIntegrations.chatgpt_mcp_host.qualified !== true`.
   - Never claims or implies `hostRegistrationVerified: true`.
2. **Provider-Qualified Release (`releaseTrack: "chatgpt_qualified"`):**
   - Requires `general_mcp` **plus** `hostIntegrations.chatgpt_mcp_host.qualified === true` (binding `hostRegistrationVerified === true` + official ChatGPT OAuth acceptance receipt).
   - Remains blocked until OpenAI/ChatGPT exposes a trusted catalog-registration producer or an independently verifiable host integration mechanism.

---

## 4. Non-Negotiable Safeguards Retained

- **No silent downgrade:** A receipt cannot omit a required check or reclassify a failed check as optional.
- **No self-declared qualification:** Every publication track is validated by `scripts/lib/release-evidence-contract.mjs`.
- **No evidence pooling:** Qualification-environment uptime/soak evidence cannot satisfy a production-deployment claim.
- **No manufactured observations:** Operator-reported captures remain `operator_reported` and never upgrade to `host_integration`.

---

## 5. Operator Decision Required

Choose one of the following before modifying `scripts/lib/release-evidence-contract.mjs`:

- **Option A (Recommended):** Adopt the two-track capability-scoped policy (`general_mcp` vs `chatgpt_qualified`), keeping `chatgpt_qualified` strictly blocked on genuine host-integration evidence while allowing `general_mcp` publication once `deploymentQualified` is fully earned.
- **Option B (Status Quo):** Keep the universal single-track gate requiring `hostRegistrationVerified === true` for all npm publications (accepting that npm publication remains structurally blocked until ChatGPT exposes a trusted catalog producer).
