# PA-FK-01 · Kling Distribution, Client & Credit Eligibility Audit

- **Audit Date:** 2026-12-17
- **Target Product Branch:** `codex/joy-media-v116`
- **Decision:** `HOLD`
- **Live Provider Contacted:** `NO` (desk review of official published documentation only; zero signed-in account contact, zero remote generation, zero credit spend)

> **Non-Claim Notice:** Documentation existence and static review prove **neither protocol reachability nor authenticated desktop compatibility**. No Kling connector may be enabled or offered for generation until all three feasibility gates in `10-personal-ai-provider-integration.md` pass and an explicit owner `GO` decision is recorded.

---

## 1. Reviewed Official Sources (Dated References)

| Source                               | Official URL                         | Reviewed Scope                                                                                                                                                                                                                                                                                                           |
| ------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Official Kling MCP Guide             | https://kling.ai/app/mcp/guide       | OAuth flow, Personal workspace **paid credits** requirement, exclusions (Team benefits, bonus credits, off-peak free generation), tool hints (`who_am_i`, `query_membership_and_credits`, `text_to_image`, `image_to_image`, `text_to_video`, `image_to_video`, `generation_id`, `query_tasks`, `file_upload`, `logout`) |
| Hosted Kling MCP Endpoint            | https://kling.ai/mcp                 | Published remote endpoint (reachability and client eligibility unverified)                                                                                                                                                                                                                                               |
| Kling Terms of Service / User Policy | https://kling.ai/docs/user-policy/   | Product incorporation restrictions, automated interaction restrictions, branding, privacy, and content rules                                                                                                                                                                                                             |
| Kling Paid Service Terms (§9.3)      | https://kling.ai/docs/payment-policy | Paid rights sharing limitations, subscription/credit allocation rules, non-transferability                                                                                                                                                                                                                               |

---

## 2. Client, Workspace, Region & Credit-Class Applicability

- **Target Client Type:** Distributed third-party native desktop application (JOY Media Windows/Linux Electron app using RFC 8252 native OAuth + PKCE S256). Must NOT assume Runway's dynamic registration or callback rules apply to Kling.
- **Target Workspace & Credit Class:** Personal workspace **paid credits** ONLY. Official Kling MCP guidance explicitly excludes Team benefits, bonus credits, and off-peak free generation. A positive aggregate balance or separate purchased-credit balance alone is insufficient evidence of MCP eligibility.
- **Territory / Region Applicability:** Unverified across JOY Media distribution territories; regional endpoints, currency/plan rules, and payment eligibility must be verified before `GO`.
- **Logout vs Cancellation:** `logout` ends session credentials only — it is **NOT** remote job cancellation. Remote cancellation semantics must be verified independently.

---

## 3. Policy, Branding, Privacy, Retention, Upload & Rate Constraints

1. **Distribution, Incorporation & Paid-Rights Terms:** Must reconcile Kling Terms of Service restrictions on product incorporation and automated interaction, and Paid Service Terms §9.3 restrictions on sharing paid rights, against the official MCP connector guide — obtaining explicit applicable permission or written clarification where published terms do not clearly cover distributed third-party desktop clients like JOY Media.
2. **Branding, Privacy & Data Handling:** Respect required attribution and keep all OAuth tokens, authorization codes, upload tickets, signed URLs, and raw server arguments strictly inside main-process OS secure storage (never exposed to renderer, Worker, model, logs, project files, queue, or evidence).
3. **Uploads & Retention:** `file_upload` input transmission requires explicit user confirmation per request; input retention, moderation refusal behavior, and generated asset expiry windows must be verified before `PA-K`.
4. **Plan & Rate Limits:** Discover `who_am_i` and `query_membership_and_credits` per account before allowing generation; check `text_to_image`, `image_to_image`, `text_to_video`, and `image_to_video` availability independently and respect rate limits.
5. **Strictly Prohibited Substitutes:**
   - **NO** unofficial/undocumented APIs or browser automation.
   - **NO** session cookies or scraping.
   - **NO** reading external provider CLI credential files.
   - **NO** shared/embedded client secrets or JOY-managed/subsidized credit substitution.
   - ChatGPT sign-in NEVER substitutes for Kling authorization.

---

## 4. Unresolved Questions Blocking `GO` (Reason `HOLD` Remains Active)

1. **Terms Reconciliation & Distribution Clearance (`HOLD`):** Traceable legal/policy clearance reconciling Kling User Policy (product incorporation / automated interaction) and Paid Service Terms §9.3 with distributed desktop MCP client integration for JOY Media.
2. **Native OAuth Client Registration & Callback Support (`HOLD`):** Independent validation (under a future authorized trial with a disposable eligible account) of native desktop client registration, PKCE S256, loopback callback support, token refresh/reauthentication, and revocation — verified separately from Runway.
3. **Eligible Paid-Credit Settlement Proof (`HOLD`):** Under a separate approved capped trial, independent proof that the intended personal subscription paid-credit class is recognized and debited (excluding Team/bonus/off-peak pools), with reconciled before/after balance and zero JOY debit.
4. **Task & Cancellation Semantics (`HOLD`):** Independent verification of `generation_id`, `query_tasks`, asset expiry, remote cancellation availability (distinct from `logout`), and schema stability across image and video tools.
