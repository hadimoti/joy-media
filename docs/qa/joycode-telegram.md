# JoyCode Telegram Remote Control — QA & Verification Runbook

**Release:** JOY Media Desktop v1.2.2
**Updated:** 2026-12-23
**Related Docs:** [Release Notes](../../RELEASE_NOTES_v1.2.2.md) · [User Guide](../USER-GUIDE-v1.2.2.md) · [Architecture State](../../STATE.md)

## Shipped Architecture & Capability Boundaries

- **Off by default, desktop-hosted gateway:** Telegram remote control (`apps/desktop/src/main/telegram/`) is disabled by default with zero startup network traffic. There is no JOY cloud server, JOY account, or telemetry in the loop.
- **Storage vs. transport vs. model providers:**
  - **Local OS-encrypted secret storage:** The user's dedicated BotFather token is stored locally under `joy.telegram.bot.<profileId>` via `electron-secret-store.ts` (Windows DPAPI / OS secure storage, fail-closed with no plaintext fallback and no renderer/IPC getter).
  - **Telegram server transport (`api.telegram.org:443`):** When enabled and paired, Telegram servers carry user messages, session labels, status notices, screened replies, diffs, action summaries, and approval details for the paired 1:1 private chat. Outbound messages are screened for secrets, private keys, local paths, and hidden reasoning, and disable link previews; messages already delivered to Telegram remain outside JOY's control.
  - **Model provider / local harness calls:** Prompts, bounded recent conversation, and allowed composition/workspace summaries go directly to the user's selected cloud or local provider or local ACP harness.
  - **Local-only privacy mode:** Turning on Local-only mode blocks Telegram network traffic and remote turns.
- **Pairing, `/rc` sharing & lifecycle:** On desktop, the user connects their bot in **JoyCode Settings → Telegram**, pairs one private 1:1 Telegram account via a 5-minute single-use deep link with desktop `XXX-XXX` confirmation, shares a conversation via `/rc` (revoking via `/rc off` or Desktop controls), selects it in Telegram via `/sessions` (or `/resume`) if needed, and can `/detach`, pause, revoke pairing, or disconnect at any time.
- **Remote editing, ACP/Qwen limits & authorized coding workspace:**
  - New `/rc` shares default to `timeline-editing` policy (`AgentPanel.tsx`). Legacy `replies-only` grants remain supported when explicitly present, but do not define new shares.
  - Remote Telegram execution supports configured JoyCode model providers and audited local ACP harnesses with a verified zero-tool/closed-MCP boundary — currently **Qwen Code (`qwen`)** built-in (`joy-acp-bridge.ts`). Other local ACP harnesses without a verified boundary fail closed on Telegram.
  - Authorizing a project coding folder on desktop via `/workspace` enables bounded workspace coding controls from desktop and Telegram `/rc` (`/diff`, `/jobs`, `/undo`, `/steer`, `/plan`, `/goal`, `/tasks`, `/queue`, `/btw`, `/compact`, `/model` within the same provider/agent, `/effort`, `/status`, `/help`).
- **Approval modes (ephemeral per attached session; always starts `off`):**
  - **`/approve off`** (default): asks **Approve once** / **Reject** (or `/deny`) for every timeline edit and coding action.
  - **`/approve auto`** (`auto-safe`): auto-applies safe timeline additions only (markers & titles); destructive timeline edits and all coding workspace writes/commands still require explicit approval.
  - **`/approve all`** (`auto-all`): enables session-scoped automatic **timeline edits including destructive timeline edits** (`router.ts`, `gateway.ts`) and non-destructive coding actions, while **destructive coding actions remain excluded** and still require explicit approval (`coding-session-manager.ts`). Resets automatically to `off` on `/approve off`, session switch, `/detach`, revocation, or restart; changes can be previewed and reverted with `/undo` (or desktop Undo).

## Evidence Boundary: Automated Offline Verification vs. Manual Live Checks

- **Automated offline verification (CI & local test suites):** Uses isolated SQLite databases, disposable temp `.joyproj` folders, deterministic fake providers/CLI peers, fake clocks, and scripted fake HTTPS Bot API transports. Proves pairing, routing, remote timeline editing, `/approve off|auto|all`, coding workspace controls, crash recovery, secret/path redaction, and rollback with **zero** live Telegram network traffic and **zero** paid model calls.
- **Optional user-configured live checks:** Live Telegram Bot API usage is strictly user-configured and opt-in. Automated tests and CI must never hit `api.telegram.org` or use real BotFather tokens.

## Current Offline Acceptance Matrix

Every journey below is verified across **both** desktop storage routes:

1. **Catalog route** (`LocalDatabase.joyCodeSessions` / `desktop.joy-code.project.*`)
2. **Folder-worker route** (`.joyproj` `project.sqlite` via `createProjectFolderWorkerRuntime` / `joy-code.project-session`)

| #   | Acceptance Journey                           | Storage Routes   | Pass Conditions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Primary Test Coverage                                                                                                            |
| --- | -------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Desktop → Telegram → desktop continuity**  | Catalog + Folder | Share session via `/rc` / grant with phone-safe alias and verified route; select via `/sessions`; continue conversation remotely; reopen project & panel. Same session ID on both surfaces; persisted user/assistant turns survive reopen; desktop draft unchanged; outbound payloads scrub secrets/local paths.                                                                                                                                                                                                                                                                    | `AgentPanel.telegram.test.tsx`, `continuity-e2e.test.ts`, `acp-joined-continuity.test.ts`, `session-coordinator.test.ts`         |
| 2   | **Remote timeline editing & approval modes** | Catalog + Folder | Under `timeline-editing` grants: `/approve off` gates all edits on **Approve once** / **Reject** (and blocks stale revisions after desktop edits); `/approve auto` auto-applies safe additions (markers/titles) while gating destructive edits; `/approve all` auto-applies session-scoped timeline edits including destructive ones and resets on `/approve off`, switch, detach, or restart; `/status`, `/help approve`, `/approve`, and confirmations accurately disclose both destructive timeline auto-all and destructive coding exclusion; single Undo restores prior state. | `acp-editing-e2e.test.ts`, `approve-and-proposals.test.ts`, `router.test.ts`, `gateway.test.ts`                                  |
| 3   | **Authorized coding workspace controls**     | Catalog + Folder | With desktop `/workspace` authorized: `/diff` renders unified diffs, `/jobs` lists/stops owned jobs, `/undo` previews and restores checkpoints safely without overwriting external edits, `/steer` / `/queue` / `/goal` / `/tasks` / `/btw` / `/compact` work cleanly; destructive coding actions remain excluded from `/approve all` and always ask Approve once; redacted approval cards strip inline buttons fail-closed.                                                                                                                                                        | `remote-controls.test.ts`, `coding-harness.test.ts`, `coding-isolation-cancel.test.ts`, `workspace-io-context.test.ts`           |
| 4   | **Revocation, isolation & ACP fail-closed**  | Catalog + Folder | Second sender, expired/replayed callback, archived/unshared session, mismatched/changed model, copied folder project, cross-provider `/model` switch, revoked pairing, and unverified ACP harnesses fail closed with zero leaked titles/replies and zero implicit fallback.                                                                                                                                                                                                                                                                                                         | `AgentPanel.telegram.test.tsx`, `pairing.test.ts`, `router.test.ts`, `gateway.test.ts`, `joy-acp-bridge.remote-telegram.test.ts` |
| 5   | **Interrupted work & crash recovery**        | Catalog + Folder | Crashes/transport drops after user save, after provider dispatch, and after reply save; cold start, sleep, editor loss, and offline backlog. Restore reconciles via exact IDs with **0 extra provider dispatches** and **0 duplicate rows**; uncertain sends offer explicit **"Show saved reply"** retrieval without regeneration.                                                                                                                                                                                                                                                  | `recovery.test.ts`, `journal-reconciliation.test.ts`, `poller.test.ts`, `delivery.test.ts`                                       |
| 6   | **Privacy, local-only, capacity & rollback** | Catalog + Folder | Local-only privacy mode, missing transfer consent, exhausted receipt capacity (256-receipt cap), or disconnected/paused state blocks dispatch before any model call. Disconnect drains polling, invalidates bindings/callbacks, revokes grants, clears local token handle, and leaves saved desktop history intact with zero network calls on reopen.                                                                                                                                                                                                                               | `TelegramConnection.test.tsx`, `AgentPanel.telegram.test.tsx`, `gateway.test.ts`, `ipc-handlers.test.ts`                         |

### Legacy `replies-only` Share Compatibility (Historical Note)

Earlier Phase 1 shares used a `replies-only` grant policy (`policy: 'replies-only'`). Legacy `replies-only` grants remain covered by automated regression tests (`AgentPanel.telegram.test.tsx`, `acp-editing-e2e.test.ts` step 1, `approve-and-proposals.test.ts`) to verify that explicit/legacy `replies-only` shares still refuse remote edits and `/approve auto|all`, without defining the behavior of new `/rc` shares (which default to `timeline-editing`).

## Secret-Hygiene, Transport & Screening Checks

Run all checks offline with synthetic tokens (never real BotFather tokens):

1. **Feature off by default (zero startup network calls):**
   - With Telegram disabled or unconfigured, verify `TelegramGateway` performs zero outbound Bot API calls on startup and `apps/desktop/src/no-remote-endpoints.test.ts` passes.
2. **Credential isolation & OS encryption enforcement:**
   - Bot token is stored exclusively under profile-scoped handle `joy.telegram.bot.<profileId>` via `electron-secret-store.ts`.
   - `safeStorage.isEncryptionAvailable()` is required and Linux `basic_text` backend is rejected fail-closed (no plaintext fallback, no browser `localStorage` token storage).
   - No preload/IPC token getter exists (`apps/desktop/src/preload/preload.test.ts`), and child/ACP environments cannot read `joy.telegram.bot.*` handles.
3. **Redaction, formatting & fail-closed screening (`delivery.ts`):**
   - Raw tokens, URL-encoded tokens, Bot API URLs, private keys, local filesystem paths, and hidden reasoning tags are stripped or blocked before reaching Telegram, logs, diagnostics, or SQLite state.
   - Outbound messages use sanitized Telegram HTML (`parseMode: 'HTML'`) with deterministic plain-text fallback on HTTP 400 parse errors, disable link previews, split at grapheme boundaries within 3,800 UTF-16 code units (verified for EN, FA with `U+200C` ZWNJ, and ZWJ emoji), and strip interactive buttons when an approval card's body is redacted (`"View this reply on desktop."`).
4. **Transport & API surface restriction (`bot-client.ts`, `types.ts`):**
   - HTTPS requests are restricted strictly to `api.telegram.org:443` with 3xx redirects rejected and allowlisted methods only: `getMe`, `getWebhookInfo`, `getUpdates`, `sendMessage`, `editMessageText`, `sendChatAction`, `answerCallbackQuery`, `setMyCommands`.
   - Active webhook presence or `401`/`403`/`409` stops polling cleanly without modifying third-party webhooks or fighting another poller.

## Offline Verification Command Checklist

Run from the repository root:

```powershell
# Telegram gateway, router, approvals, remote controls, ACP editing, and coding workspace suites
pnpm exec vitest run apps/desktop/src/main/telegram/approve-and-proposals.test.ts
pnpm exec vitest run apps/desktop/src/main/telegram/remote-controls.test.ts
pnpm exec vitest run apps/desktop/src/main/telegram/acp-editing-e2e.test.ts
pnpm exec vitest run apps/desktop/src/main/telegram apps/desktop/src/main/coding

# Editor UI disclosure & panel integration suites
pnpm exec vitest run apps/editor-web/src/joy-agent/ui/TelegramConnection.test.tsx
pnpm exec vitest run apps/editor-web/src/AgentPanel.telegram.test.tsx

# Typecheck & builds
pnpm typecheck
pnpm --filter @joy-media/editor-web build
pnpm --filter @joy-media/desktop build
```

## Runtime / User-Level Rollback Procedure

1. In **JoyCode Settings → Telegram**, click **Disconnect** (or enable **Local-only** privacy mode / click **Pause** or **Revoke pairing**).
2. Confirm the gateway aborts any in-flight long poll, drains active polling, invalidates live bindings and callback tokens, revokes all session grants, clears the local `joy.telegram.bot.<profileId>` secret handle, and disables `telegram_bot_config`.
3. Reopen saved catalog and `.joyproj` folder projects with Telegram disabled and verify zero Telegram network calls occur while full saved desktop history and editing workflows continue normally.
4. Remember: messages already delivered to Telegram remain outside JOY's control; delete or revoke any test bot token in BotFather when finished with manual testing.
