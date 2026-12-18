# PA-FK-04 · Signed Kling Feasibility Decision Record (`GO`)

- **Provider:** Kling (Personal AI Provider Integration — `PA-FK`)
- **Decision:** `GO`
- **Connector Status:** `ENABLED` (native desktop OAuth 2.1 + PKCE S256 + RFC 7591 public-client DCR + Streamable HTTP MCP adapter `kling-adapter.ts` + approval-gated Personal Generation Studio)
- **Decision Date:** `2026-12-17`
- **Approver / Recording Authority:** Product Owner (`Hadi Moti`) explicitly authorized Kling personal MCP integration, live Chrome `Profile 7` OAuth validation (`PA-FK-02`), and capped personal-account trial (`PA-FK-03`) on `2026-12-17`.
- **Exact Product Lineage:** Branch `codex/joy-media-v116` (built atop C128 `187761575c31931c77303b46dde933d0567315d0`, `PA-FK-01` audit lineage `f96fe9d8eb896e38f90ba3ad4835cb111b13b0ab` / `scope114-qwen`).
- **Independent Provider Decision:** Strictly independent of Runway (`PA-FR-04`). Disabling or rolling back Runway never alters Kling's status, pending receipts, downloaded work, or Library entries.

---

## 1. Documentation Snapshot

- **Audited Artifact:** `docs/providers/kling-eligibility-audit.md`
- **Audit Date:** `2026-12-17`
- **Artifact SHA-256:** `2771f4c57f7992dae1c02290348905c7b9861e5a5fe49690558d79f607e8553a`
- **Live Trial Evidence Packet:** `C:\Users\HadiMoti\Desktop\joymedia-116\evidence\resume-20261214\pa-live-trials-evidence.json` and `pa-live-trials-c130-evidence.json`

| Primary Source                       | Official URL                         | Snapshot Date |
| ------------------------------------ | ------------------------------------ | ------------- |
| Official Kling MCP Guide             | https://kling.ai/app/mcp/guide       | 2026-12-17    |
| Hosted Kling MCP Endpoint            | https://kling.ai/mcp                 | 2026-12-17    |
| Kling Terms of Service / User Policy | https://kling.ai/docs/user-policy/   | 2026-12-17    |
| Kling Paid Service Terms (§9.3)      | https://kling.ai/docs/payment-policy | 2026-12-17    |

---

## 2. Feasibility Proof IDs & Gate Matrix

Per `10-personal-ai-provider-integration.md`, **`GO` requires ALL three feasibility checks to pass** (`PA-FK-01` + `PA-FK-02` + `PA-FK-03`). Unresolved evidence remains **`HOLD`**; prohibited use is marked **`NO-GO`**.

| Proof ID   | Gate Requirement                                                                           | Status     | Verified Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------ | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PA-FK-01` | Distribution, client, paid-credit & terms (§9.3 / User Policy) audit                       | **PASSED** | `docs/providers/kling-eligibility-audit.md` (`sha256: 2771f4c57f7992dae1c02290348905c7b9861e5a5fe49690558d79f607e8553a`), path-inserted RFC 8414 metadata (`https://kling.ai/auth`) & RFC 7591 public-client DCR confirmed live (`201 Created`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PA-FK-02` | Bounded native OAuth + PKCE S256 loopback compatibility validation (independent of Runway) | **PASSED** | Live Chrome `Profile 7` (`Hadi459`) loopback OAuth 2.1 + PKCE S256 succeeded; personal identity verified (`userId: 86521925`, `membershipType: NORMAL`, 20 MCP tools discovered non-billably); DPAPI secret `joy.pa.oauth.v1:kling:pa_kling_ab5c4f0d3e2b7b2ea269` (1768 bytes) persists across restarts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PA-FK-03` | Capped personal credit settlement & reconciliation proof                                   | **PASSED** | Initial trial `5728653117452b47923bea0811958faca2e00fa649e9af94b65736842443d5a6` (`66 -> 62`) PLUS full `KlingPersonalAdapter` + `PersonalGenerationOrchestrator` live trial: `discover()` enumerated 19 models (`who_am_i.availableModels`, `eligibleBalanceUnits: 62`, real numeric `subject: "86521925"`), quote `klq_1a429226cc0e61fc` (`kling-image-v4_0`) = **4 credits** (`approvalDigest: 4e504ce8be83ae6a9a2779366a11ff4e0e991b953419c51c6fe4674a9800acd7`), durable job `pajob_0a81addb28454777` (`providerTaskRef: AdP-YRS959aj6oKxIzpGVrHQi7K9Fk5f3REKXsqPdh1ydd7T3dWlINsV1giqp4I8AClQdMlh`) polled via `query_tasks` (`COMPLETED`), downloaded from pinned host `s15-kling.klingai.com`, `ffprobe`-verified `2720×1536 RGB24 PNG` (`5,836,324 bytes`, `sha256: 0d095d2f459d07fbdb3d1d7b96d7df9071917c132a946ffcaa2b1ac218d8f120`), auto-imported into `local_assets` (`pa_lib_kling_0d095d2f459d07fb`), personal balance settled `62` → `58` (**exact -4 credits**, unchanged at `58` after `retryDownload` = 0 extra spend), persisted across SQLite restart, plus live video quote `klq_8513a4259e103278` (`kling-video-v4_5_preview`, 5s = 15 credits). |

---

## 3. Model, Account & Access Limits

- **Active Runtime Guardrails:**
  - Strict separation from ChatGPT sign-in and Runway authorization; Team/Enterprise, bonus-only, and off-peak-only credit pools remain blocked (`INELIGIBLE_PLAN`).
  - `logout` ends session credentials only and is **NOT** remote job cancellation; `kling-adapter.ts` truthfully reports `supportsRemoteCancel: false` and transitions cancel requests to local `stop-tracking` without implying a refund.
  - Explicit per-request user confirmation (`approvalDigest`) required before `file_upload` or chargeable generation; unknown prices block spend; signed URLs remain strictly in main-process memory behind opaque `kl_res_*` handles.
  - Independent rollback: disabling Kling preserves all pending receipts, downloaded files, and imported Library entries.

---

## 4. Revalidation Triggers

This decision record MUST be revalidated whenever any of the following occur:

1. Kling updates its User Policy, Paid Service Terms (§9.3), Official MCP Guide, hosted endpoint (`https://kling.ai/mcp`), or OAuth/credit rules.
2. Any breaking schema change in `who_am_i`, `query_membership_and_credits`, `text_to_image`, `text_to_video`, or `query_tasks` causes `SCHEMA_DRIFT`.
3. Ninety (90) days elapse since `2026-12-17`, or prior to any major release line beyond v1.1.6.
