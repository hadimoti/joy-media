# PA-FR-01 · Runway Distribution, Client & Credit Eligibility Audit

- **Audit Date:** 2026-12-17
- **Target Product Branch:** `codex/joy-media-v116`
- **Decision:** `HOLD`
- **Live Provider Contacted:** `NO` (desk review of official published documentation only; zero signed-in account contact, zero remote generation, zero credit spend)

> **Non-Claim Notice:** Documentation existence and static review prove **neither protocol reachability nor authenticated desktop compatibility**. No Runway connector may be enabled or offered for generation until all three feasibility gates in `10-personal-ai-provider-integration.md` pass and an explicit owner `GO` decision is recorded.

---

## 1. Reviewed Official Sources (Dated References)

| Source                                | Official URL                                                                        | Reviewed Scope                                                                                                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runway MCP Overview                   | https://runway.com/mcp                                                              | Streamable HTTP transport, OAuth 2.1 with PKCE, dynamic client registration, browser sign-in                                                                               |
| Official Runway MCP Plugin            | https://github.com/runwayml/runway-mcp-plugin                                       | Reference client architecture and media tool names (`whoami`, `list_workspaces`, `show_plans_and_credits`, `generate_image`, `generate_video`, `get_task`, upload helpers) |
| Hosted MCP Endpoint                   | https://mcp.runwayml.com/mcp                                                        | Published remote endpoint (reachability and client eligibility unverified)                                                                                                 |
| Runway MCP Connection & Billing Guide | https://help.runwayml.com/hc-en-us/articles/51931843164691-Connecting-to-Runway-MCP | Account credit consumption including retries; Unlimited/Explore allowances do not make MCP generation free                                                                 |
| Runway Credit Rules                   | https://help.runwayml.com/hc-en-us/articles/15124877443219-How-do-credits-work      | Distinction between app/personal subscription balances vs developer/API balances; workspace attribution                                                                    |
| Runway Terms of Use (§1–§2)           | https://runway.com/terms-of-use                                                     | Service restrictions, third-party distribution rights, API rights, branding, and data handling                                                                             |

---

## 2. Client, Workspace, Region & Credit-Class Applicability

- **Target Client Type:** Distributed third-party native desktop application (JOY Media Windows/Linux Electron app using RFC 8252 loopback OAuth 2.1 + PKCE S256 public client).
- **Target Workspace & Credit Class:** User's own **Personal** workspace paid subscription/app credit balance ONLY. Team workspaces, ambiguous billing pools, and developer/API credit substitution are explicitly excluded unless verified and separately approved.
- **Territory / Region Applicability:** Unverified for all distribution regions where JOY Media users reside; must be confirmed against Runway Terms of Use and local payment/service availability before `GO`.
- **Retries & Billing Attribution:** Runway MCP billing documentation indicates credit consumption can occur on retries and Unlimited/Explore allowances do not waive MCP credit debits. Unknown price must block submission until a credible estimate or upper bound is obtained.

---

## 3. Policy, Branding, Privacy, Retention, Upload & Rate Constraints

1. **Distribution & Branding:** Must obtain traceable permission/clarity confirming a distributed third-party desktop MCP client is permitted under Runway Terms of Use (§1–§2), including required attribution, branding marks, and restrictions on product incorporation.
2. **Privacy & Data Handling:** No raw OAuth tokens, authorization codes, upload tickets, signed URLs, or provider-returned shell instructions may enter renderer state, logs, project files, queue persistence, or evidence artifacts. Provider-returned descriptions are treated as untrusted data.
3. **Uploads & Retention:** Reference image/video uploads require explicit per-request user confirmation; provider-side upload retention and output asset expiry windows must be verified before implementing `PA-R`.
4. **Plan & Rate Limits:** Plan eligibility, per-workspace credit classes, rate limits (`429`/retry-after), and remote cancellation semantics must be independently verified per model and parameter set.
5. **Strictly Prohibited Substitutes:**
   - **NO** unofficial/undocumented APIs or browser automation.
   - **NO** session cookies or scraping.
   - **NO** reading external provider CLI credential files.
   - **NO** shared/embedded client secrets or JOY-managed/subsidized credit substitution.
   - ChatGPT sign-in NEVER substitutes for Runway authorization.

---

## 4. Unresolved Questions Blocking `GO` (Reason `HOLD` Remains Active)

1. **Distribution Clearance (`HOLD`):** Written or unambiguous published confirmation that a distributed third-party desktop app (JOY Media) may register and connect as a public OAuth 2.1 MCP client using end-users' personal balances under Runway Terms of Use §1–§2.
2. **Native Loopback OAuth Compatibility (`HOLD`):** Independent validation (under a future authorized trial with a disposable eligible account) of issuer metadata, dynamic client registration or public client ID eligibility, loopback redirect URI policy, scopes, refresh token rotation, and remote revocation.
3. **Personal Credit Settlement Proof (`HOLD`):** Under a separate approved capped trial, independent proof that a minimal synthetic generation debits the user's personal workspace balance (with zero JOY debit), reconciles estimate vs settlement, and rejects team/ambiguous workspaces.
4. **Media & Cancel Schema Verification (`HOLD`):** Confirmed live `tools/list` schemas, output expiry windows, upload handling, and whether remote task cancellation stops or refunds credits.
