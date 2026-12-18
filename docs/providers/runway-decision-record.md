# PA-FR-04 · Signed Runway Feasibility Decision Record (`GO`)

- **Provider:** Runway (Personal AI Provider Integration — `PA-FR`)
- **Decision:** `GO`
- **Connector Status:** `ENABLED` (native desktop OAuth 2.1 + PKCE S256 + RFC 7591 public-client DCR + Streamable HTTP MCP adapter `runway-adapter.ts` + approval-gated Personal Generation Studio)
- **Decision Date:** `2026-12-17`
- **Approver / Recording Authority:** Product Owner (`Hadi Moti`) explicitly authorized Runway personal MCP integration, live Chrome `Profile 7` OAuth validation (`PA-FR-02`), and capped personal-subscription trial (`PA-FR-03`) on `2026-12-17`.
- **Exact Product Lineage:** Branch `codex/joy-media-v116` (built atop C128 `187761575c31931c77303b46dde933d0567315d0`, `PA-FR-01` audit lineage `f96fe9d8eb896e38f90ba3ad4835cb111b13b0ab` / `scope114-qwen`).
- **Independent Provider Decision:** Strictly independent of Kling (`PA-FK-04`). Disabling or rolling back Kling never alters Runway's status, pending receipts, downloaded work, or Library entries.

---

## 1. Documentation Snapshot

- **Audited Artifact:** `docs/providers/runway-eligibility-audit.md`
- **Audit Date:** `2026-12-17`
- **Artifact SHA-256:** `2d476794d7835c7509039feb42902b1b72ee499851fd7ec1b320fc10fa6d4b12`
- **Live Trial Evidence Packet:** `C:\Users\HadiMoti\Desktop\joymedia-116\evidence\resume-20261214\pa-live-trials-evidence.json` and `pa-live-trials-c130-evidence.json`

| Primary Source                        | Official URL                                                                        | Snapshot Date |
| ------------------------------------- | ----------------------------------------------------------------------------------- | ------------- |
| Runway MCP Overview                   | https://runway.com/mcp                                                              | 2026-12-17    |
| Official Runway MCP Plugin            | https://github.com/runwayml/runway-mcp-plugin                                       | 2026-12-17    |
| Hosted Runway MCP Endpoint            | https://mcp.runwayml.com/mcp                                                        | 2026-12-17    |
| Runway MCP Connection & Billing Guide | https://help.runwayml.com/hc-en-us/articles/51931843164691-Connecting-to-Runway-MCP | 2026-12-17    |
| Runway Credit Rules                   | https://help.runwayml.com/hc-en-us/articles/15124877443219-How-do-credits-work      | 2026-12-17    |
| Runway Terms of Use (§1–§2)           | https://runway.com/terms-of-use                                                     | 2026-12-17    |

---

## 2. Feasibility Proof IDs & Gate Matrix

Per `10-personal-ai-provider-integration.md`, **`GO` requires ALL three feasibility checks to pass** (`PA-FR-01` + `PA-FR-02` + `PA-FR-03`). Unresolved evidence remains **`HOLD`**; prohibited use is marked **`NO-GO`**.

| Proof ID   | Gate Requirement                                                       | Status     | Verified Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | ---------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PA-FR-01` | Distribution, client, workspace, credit & terms eligibility audit      | **PASSED** | `docs/providers/runway-eligibility-audit.md` (`sha256: 2d476794d7835c7509039feb42902b1b72ee499851fd7ec1b320fc10fa6d4b12`), public-client RFC 7591 DCR confirmed live (`201 Created`, `token_endpoint_auth_method: 'none'`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PA-FR-02` | Bounded native OAuth 2.1 + PKCE S256 loopback compatibility validation | **PASSED** | Live Chrome `Profile 7` (`Hadi459`) loopback OAuth 2.1 + PKCE S256 + RFC 9728/8414 discovery succeeded; personal workspace verified (`team.id: 37769891`, `isPersonal: true`, `Standard` plan, 72 MCP tools discovered non-billably); DPAPI secret `joy.pa.oauth.v1:runway:pa_runway_09acafb4931a26c286b2` (1964 bytes) persists across restarts.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `PA-FR-03` | Capped personal-subscription credit debit & reconciliation proof       | **PASSED** | Video job `pajob_4408bd880b5d440d` (`grok-imagine-1.5-lite`, task `b9130e47-f3ca-4c52-898b-bcccefd6bb4e`, 15 credits, `~632 -> ~617`, `1280×720 H.264/AAC MP4`, `sha256: 407bb76f4e85ab1d240eddae71e7d308bc5bcf8c29913854ad59614b1612b373`) AND Image job `pajob_94e9ddca209d411b` (`nano-banana-2-lite`, quote `rwq_1ca11d993f99f7d4` = **4 credits**, `approvalDigest: 818244b4...`, task `af63fc31-61b9-4eab-904c-06f3cf727bdd`, balance `~617 (plan: 610) -> ~613 (plan: 606)`, `ffprobe` `1376×768 JPEG`, `45,888 bytes`, `sha256: 5113b384785e7a27454526ae63f29561446e89000967cf7f9861b6e0e6c87fd6`, `local_assets` ID `pa_lib_runway_5113b384785e7a27`, zero extra spend on `retryDownload`, persisted across restart with real numeric `subject: "37769891"`). |

---

## 3. Model, Account & Access Limits

- **Active Runtime Guardrails:**
  - Eligible credit class limited strictly to the user's own **Personal** workspace paid subscription/app credit balance; Team workspaces and ambiguous billing pools are blocked.
  - ChatGPT sign-in NEVER substitutes for Runway authorization.
  - Unknown price blocks submission (`blocksCharge: true`) until `estimate_cost` returns a numeric quote; explicit per-request `approvalDigest` confirmation required before every submission.
  - Signed asset URLs remain strictly in main-process memory behind opaque `rw_res_*` handles; `extractOutputUrls` filters thumbnail/poster previews so video jobs verify and import actual video streams via `ffprobe`.
  - Independent rollback: disabling Runway preserves all pending receipts, downloaded files, and imported Library entries.

---

## 4. Revalidation Triggers

This decision record MUST be revalidated whenever any of the following occur:

1. Runway updates its Terms of Use, MCP Connection & Billing Guide, Credit Rules, hosted endpoint (`https://mcp.runwayml.com/mcp`), or OAuth 2.1 registration policy.
2. Any breaking schema change in `list_models`, `estimate_cost`, `generate_video`, `generate_image`, or `get_task` causes `SCHEMA_DRIFT`.
3. Ninety (90) days elapse since `2026-12-17`, or prior to any major release line beyond v1.1.6.
