# PA-FR-04 · Signed Runway Feasibility Decision Record (`HOLD`)

- **Provider:** Runway (Personal AI Provider Integration — `PA-FR`)
- **Decision:** `HOLD`
- **Connector Status:** `DISABLED` (zero production Runway adapter, OAuth client, or UI entry enabled)
- **Decision Date:** `2026-12-17`
- **Approver / Recording Authority:** `HOLD` recorded by JOY Media v1.1.6 Engineering Governance (`PA-FR-04` desk-review gate). Upgrading this decision from `HOLD` to `GO` requires explicit Product Owner sign-off (`Hadi Moti`) plus independent review after `PA-FR-02` and `PA-FR-03` pass.
- **Exact Product SHA:** `0af4b1cbf85abe24d897b7888671fd6d338808fc` (branch `codex/joy-media-v116`; accepted `PA-FR-01` audit lineage `f96fe9d8eb896e38f90ba3ad4835cb111b13b0ab` / `scope114-qwen`)
- **Independent Provider Decision:** Strictly independent of Kling (`PA-FK-04`). A future `GO`, `HOLD`, or `NO-GO` verdict for Kling never alters Runway's status.

> **Non-Closure Scope Notice (`PA-FR-04-C04`):** Recording this truthful `HOLD` decision closes documentation task `PA-FR-04` **only**. It does **NOT** close the Runway feasibility gate (`PA-FR`), does **NOT** enable any Runway connector or adapter (`PA-R`), grants **zero** remote sign-in, upload, or spending authority, and does **NOT** remove any remaining Runway feasibility or implementation weight from the milestone tracker.

---

## 1. Documentation Snapshot

- **Audited Artifact:** `docs/providers/runway-eligibility-audit.md`
- **Audit Date:** `2026-12-17`
- **Artifact SHA-256:** `6ccc281003c53ff05a4f9f749576cde0f535e3713dc750144f317d8a707ac7bd`
- **Snapshot Scope:** Desk review of published Runway primary sources only; zero live provider contact, zero protocol reachability claims, and zero authenticated desktop compatibility claims.

| Primary Source | Official URL | Snapshot Date |
|---|---|---|
| Runway MCP Overview | https://runway.com/mcp | 2026-12-17 |
| Official Runway MCP Plugin | https://github.com/runwayml/runway-mcp-plugin | 2026-12-17 |
| Hosted Runway MCP Endpoint | https://mcp.runwayml.com/mcp | 2026-12-17 |
| Runway MCP Connection & Billing Guide | https://help.runwayml.com/hc-en-us/articles/51931843164691-Connecting-to-Runway-MCP | 2026-12-17 |
| Runway Credit Rules | https://help.runwayml.com/hc-en-us/articles/15124877443219-How-do-credits-work | 2026-12-17 |
| Runway Terms of Use (§1–§2) | https://runway.com/terms-of-use | 2026-12-17 |

---

## 2. Feasibility Proof IDs & Gate Matrix

Per `10-personal-ai-provider-integration.md`, **`GO` requires ALL three feasibility checks to pass** (`PA-FR-01` + `PA-FR-02` + `PA-FR-03`). Unresolved evidence remains **`HOLD`**; prohibited use is marked **`NO-GO`**. Local fixtures alone can never earn `GO`.

| Proof ID | Gate Requirement | Status | Evidence / Rationale |
|---|---|---|---|
| `PA-FR-01` | Distribution, client, workspace, credit & terms eligibility desk audit | **ACCEPTED (`HOLD`)** | Accepted on C114 (`f96fe9d8eb896e38f90ba3ad4835cb111b13b0ab`, `scope114-qwen`); `docs/providers/runway-eligibility-audit.md` (`HOLD`, unresolved Terms §1–§2 distribution clearance & client/credit boundaries) |
| `PA-FR-02` | Bounded native OAuth 2.1 + PKCE S256 loopback compatibility validation | **NOT RUN (`HOLD`)** | Blocked pending written distribution clearance and separate owner authorization for a disposable eligible account trial (0 live sign-in trials performed) |
| `PA-FR-03` | Capped personal-subscription credit debit & reconciliation proof | **NOT RUN (`HOLD`)** | Blocked pending `PA-FR-02` and separate capped owner spending approval (0 synthetic requests submitted, 0 credits spent) |

---

## 3. Model, Account & Access Limits

- **Active Runtime Limit (Current `HOLD` State):**
  - Connector status: **DISABLED** (`0` Runway models exposed, `0` Runway OAuth flows registered, `0` outbound Runway network calls permitted).
  - No unofficial APIs, browser automation, session cookies, provider CLI credential files, shared/embedded client secrets, or JOY-managed/subsidized credit substitutes are permitted.
  - ChatGPT sign-in NEVER substitutes for Runway authorization.
- **Conditional Boundary Limits Required Before Any Future `GO`:**
  - Eligible credit class limited strictly to the user's own **Personal** workspace paid subscription/app credit balance; Team workspaces, ambiguous billing pools, developer/API credit substitution, and assumptions that Unlimited/Explore allowances make MCP generation free are excluded.
  - Unknown price must block submission until a credible estimate or provider upper bound exists; retries must never silently double-bill.
  - Explicit per-request user confirmation required for reference uploads and chargeable generation; provider-returned descriptions/shell text treated as untrusted data; raw tokens, authorization codes, upload tickets, and signed URLs strictly isolated to OS secure storage in main process.
  - Model catalog, parameter schemas, rate limits, asset expiry windows, and remote cancellation semantics must be discovered and verified live per account only after `PA-FR-02` and `PA-FR-03` pass.

---

## 4. Unresolved Items Blocking `GO`

1. Traceable distribution/terms clearance confirming a distributed third-party desktop MCP client (JOY Media) may connect under Runway Terms of Use (§1–§2), including required branding, attribution, territory coverage, and data handling.
2. Independent bounded validation (`PA-FR-02`) of issuer metadata, public-client registration/redirect URI policy, PKCE S256, token refresh/reauthentication, remote revocation, and A/B account isolation.
3. Independent capped debit proof (`PA-FR-03`) reconciling estimate vs actual personal-workspace credit settlement with zero JOY debit and explicit rejection of team/ambiguous workspaces.
4. Verified live `tools/list` schemas, upload retention, output expiry windows, rate-limit headers, and remote cancellation credit behavior.

---

## 5. Revalidation Triggers

This decision record MUST be revalidated (and re-signed before any status change) whenever any of the following occur:
1. Written or unambiguous published distribution/terms clearance is obtained from Runway (or Runway explicitly prohibits distributed third-party desktop MCP clients, triggering immediate transition to **`NO-GO`**).
2. Runway updates its Terms of Use, MCP Connection & Billing Guide, Credit Rules, hosted endpoint (`https://mcp.runwayml.com/mcp`), or OAuth 2.1 registration policy.
3. The Product Owner issues a separate written authorization approving bounded live trials for `PA-FR-02` and/or `PA-FR-03`.
4. Any product commit/SHA change occurs prior to a proposed `GO` upgrade (prior sign-offs do not carry forward across candidate SHAs without re-verification).
5. Ninety (90) days elapse since `2026-12-17`, or prior to any production release candidate packaging.
