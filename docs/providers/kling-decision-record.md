# PA-FK-04 · Signed Kling Feasibility Decision Record (`HOLD`)

- **Provider:** Kling (Personal AI Provider Integration — `PA-FK`)
- **Decision:** `HOLD`
- **Connector Status:** `DISABLED` (zero production Kling adapter, OAuth client, or UI entry enabled)
- **Decision Date:** `2026-12-17`
- **Approver / Recording Authority:** `HOLD` recorded by JOY Media v1.1.6 Engineering Governance (`PA-FK-04` desk-review gate). Upgrading this decision from `HOLD` to `GO` requires explicit Product Owner sign-off (`Hadi Moti`) plus independent review after `PA-FK-02` and `PA-FK-03` pass.
- **Exact Product SHA:** `0af4b1cbf85abe24d897b7888671fd6d338808fc` (branch `codex/joy-media-v116`; accepted `PA-FK-01` audit lineage `f96fe9d8eb896e38f90ba3ad4835cb111b13b0ab` / `scope114-qwen`)
- **Independent Provider Decision:** Strictly independent of Runway (`PA-FR-04`). A future `GO`, `HOLD`, or `NO-GO` verdict for Runway never alters Kling's status.

> **Non-Closure Scope Notice (`PA-FK-04-C04`):** Recording this truthful `HOLD` decision closes documentation task `PA-FK-04` **only**. It does **NOT** close the Kling feasibility gate (`PA-FK`), does **NOT** enable any Kling connector or adapter (`PA-K`), grants **zero** remote sign-in, upload, or spending authority, and does **NOT** remove any remaining Kling feasibility or implementation weight from the milestone tracker.

---

## 1. Documentation Snapshot

- **Audited Artifact:** `docs/providers/kling-eligibility-audit.md`
- **Audit Date:** `2026-12-17`
- **Artifact SHA-256:** `2771f4c57f7992dae1c02290348905c7b9861e5a5fe49690558d79f607e8553a`
- **Snapshot Scope:** Desk review of published Kling primary sources only; zero live provider contact, zero protocol reachability claims, and zero authenticated desktop compatibility claims.

| Primary Source | Official URL | Snapshot Date |
|---|---|---|
| Official Kling MCP Guide | https://kling.ai/app/mcp/guide | 2026-12-17 |
| Hosted Kling MCP Endpoint | https://kling.ai/mcp | 2026-12-17 |
| Kling Terms of Service / User Policy | https://kling.ai/docs/user-policy/ | 2026-12-17 |
| Kling Paid Service Terms (§9.3) | https://kling.ai/docs/payment-policy | 2026-12-17 |

---

## 2. Feasibility Proof IDs & Gate Matrix

Per `10-personal-ai-provider-integration.md`, **`GO` requires ALL three feasibility checks to pass** (`PA-FK-01` + `PA-FK-02` + `PA-FK-03`). Unresolved evidence remains **`HOLD`**; prohibited use is marked **`NO-GO`**. Local fixtures alone can never earn `GO`.

| Proof ID | Gate Requirement | Status | Evidence / Rationale |
|---|---|---|---|
| `PA-FK-01` | Distribution, client, paid-credit & terms (§9.3 / User Policy) desk audit | **ACCEPTED (`HOLD`)** | Accepted on C114 (`f96fe9d8eb896e38f90ba3ad4835cb111b13b0ab`, `scope114-qwen`); `docs/providers/kling-eligibility-audit.md` (`HOLD`, unresolved User Policy / Paid Service Terms §9.3 reconciliation & OAuth/credit boundaries) |
| `PA-FK-02` | Bounded native OAuth + PKCE S256 loopback compatibility validation (independent of Runway) | **NOT RUN (`HOLD`)** | Blocked pending terms reconciliation and separate owner authorization for a disposable eligible account trial (0 live sign-in trials performed) |
| `PA-FK-03` | Capped personal paid-credit settlement & reconciliation proof | **NOT RUN (`HOLD`)** | Blocked pending `PA-FK-02` and separate capped owner spending approval (0 synthetic requests submitted, 0 credits spent) |

---

## 3. Model, Account & Access Limits

- **Active Runtime Limit (Current `HOLD` State):**
  - Connector status: **DISABLED** (`0` Kling models exposed, `0` Kling OAuth flows registered, `0` outbound Kling network calls permitted).
  - No unofficial APIs, browser automation, session cookies, provider CLI credential files, shared/embedded client secrets, or JOY-managed/subsidized credit substitutes are permitted.
  - ChatGPT sign-in NEVER substitutes for Kling authorization.
- **Conditional Boundary Limits Required Before Any Future `GO`:**
  - Eligible credit class limited strictly to Personal workspace **paid credits** ONLY; Team benefits, bonus credits, and off-peak free generation are explicitly excluded, and a positive aggregate balance alone is insufficient evidence of MCP eligibility.
  - Native OAuth client registration, PKCE S256, and loopback callback compatibility must be validated independently of Runway.
  - `logout` ends session credentials only and is **NOT** remote job cancellation; remote cancellation semantics must be verified separately from `generation_id` and `query_tasks`.
  - Explicit per-request user confirmation required for `file_upload` input transmission and chargeable generation; `who_am_i` and `query_membership_and_credits` must be discovered per account; raw tokens, authorization codes, upload tickets, and signed URLs strictly isolated to OS secure storage in main process.
  - `text_to_image`, `image_to_image`, `text_to_video`, and `image_to_video` availability, parameter constraints, rate limits, moderation refusals, and output expiry windows must be verified live per account only after `PA-FK-02` and `PA-FK-03` pass.

---

## 4. Unresolved Items Blocking `GO`

1. Traceable terms reconciliation and written/applicable clearance reconciling Kling User Policy (product incorporation & automated interaction) and Paid Service Terms §9.3 (sharing paid rights) with distributed third-party desktop MCP integration for JOY Media.
2. Independent bounded validation (`PA-FK-02`) of native desktop OAuth client registration, PKCE S256, loopback callback support, token refresh/reauthentication, revocation, and A/B account isolation (verified separately from Runway).
3. Independent capped debit proof (`PA-FK-03`) demonstrating that personal subscription paid credits (excluding Team/bonus/off-peak pools) settle a minimal synthetic job with reconciled before/after balance and zero JOY debit.
4. Verified live schemas and operational semantics for `who_am_i`, `query_membership_and_credits`, `generation_id`, `query_tasks`, `file_upload`, remote cancellation (distinct from `logout`), asset expiry, and rate limits.

---

## 5. Revalidation Triggers

This decision record MUST be revalidated (and re-signed before any status change) whenever any of the following occur:
1. Written or unambiguous published legal/terms clearance is obtained from Kling (or Kling Terms of Service / Paid Service Terms §9.3 are confirmed to prohibit distributed third-party desktop MCP clients, triggering immediate transition to **`NO-GO`**).
2. Kling updates its User Policy, Paid Service Terms (§9.3), Official MCP Guide, hosted endpoint (`https://kling.ai/mcp`), or OAuth/credit rules.
3. The Product Owner issues a separate written authorization approving bounded live trials for `PA-FK-02` and/or `PA-FK-03`.
4. Any product commit/SHA change occurs prior to a proposed `GO` upgrade (prior sign-offs do not carry forward across candidate SHAs without re-verification).
5. Ninety (90) days elapse since `2026-12-17`, or prior to any production release candidate packaging.
