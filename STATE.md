# JOY Media — Current State & Architecture Ledger

**Last Updated:** 2026-12-23 (UTC)
**Target Release:** `v1.2.2` (Pre-publication candidate — MIT Open Source; latest tagged release: `v1.2.1`)
**Primary Surfaces:** Local-First Desktop NLE (Windows x64 installer/ZIP, macOS from source), Headless CLI & 11-Tool Stdio MCP Server (Windows/macOS/Linux)
**Public Landing Site:** Static bilingual EN/FA RTL site at [`https://joyst.ir`](https://joyst.ir) / [`https://joyst.ir/fa`](https://joyst.ir/fa) (`apps/site`, zero scripts, zero forms, zero cookies, zero server API)  
**Historical Log:** Preserved at [`docs/archive/STATE-historical-2026-09-18.md`](docs/archive/STATE-historical-2026-09-18.md)

---

## 1. Executive Summary & Architecture

JOY Media is a **100% local-first, open-source MIT video editor, headless CLI, and agentic MCP studio**. All account gates, hosted servers, billing, and telemetry have been permanently retired.

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                       JOY Media Desktop & Headless CLI                     │
│  Electron + React 19 · Native .joyproj WAL SQLite · Rational Microseconds  │
│  Pixi/WebGL 3D & Effects · Offline openfilm-0.1 HTML Scenes (Strict CSP)   │
│  Parallel Chromium Pool · FFmpeg 4K UHD & ProRes 4444 Alpha Interchange    │
│  Joy Code (Scoped Creative Skills · 36 ACP Harnesses · Point-to-Agent)     │
│  11-Tool Local Stdio MCP Server (joy-media mcp) · OS Credential Vault      │
└────────────────────────────────────────────────────────────────────────────┘
                                     │
                 Direct optional provider / local CLI calls
             (User's own API keys, OAuth sessions, local CLIs, or
              opt-in personal Telegram bot; zero JOY server or telemetry)
```

- **Transactional `.joyproj` Persistence:** Authoritative WAL SQLite project heads with revision-fenced CAS commits, idempotent command replay, atomic Undo/Redo shared across Desktop and CLI, and portable `.joyproject.json` packages.
- **Native Persian RTL & Self-Hosted Fonts:** Bundled SIL OFL-1.1 Inter, Vazirmatn, Noto Sans Arabic, and Noto Naskh Arabic across the editor, safe-margin RTL titles and captions (preserving literal `U+200C` half-spaces), and `joyst.ir/fa`.
- **Agentic Editing & Extensions:** Joy Code combines a deterministic zero-LLM creative skill router (4K/8K budgeted, read-only QC isolated), 36 local ACP coding harnesses, Point-to-Agent canvas/timeline context pills (`[1]`, `[2]`), optional desktop-hosted Telegram remote control (`/rc`, off by default, with timeline editing, authorized `/workspace` coding controls, supported provider/audited Qwen Code routes, and `/approve off|auto|all`), Personal AI media providers (Runway & Kling Chrome OAuth 2.1 + PKCE), and skill-bundled extensions (`skills/<name>/SKILL.md`) with Safe Mode isolation.

---

## 2. Release v1.2.2 Candidate Highlights

See [`RELEASE_NOTES_v1.2.2.md`](RELEASE_NOTES_v1.2.2.md) and [`docs/USER-GUIDE-v1.2.2.md`](docs/USER-GUIDE-v1.2.2.md) for the complete user-facing breakdown (historical [`RELEASE_NOTES_v1.2.1.md`](RELEASE_NOTES_v1.2.1.md) and [`RELEASE_NOTES_v1.2.0.md`](RELEASE_NOTES_v1.2.0.md) remain intact):

1. **Joy Code Creative Skill Router & Read-Only QC Isolation** (`packages/agent-tools/src/creative-skill-directory.ts`, `apps/editor-web/src/joy-agent/`): deterministic EN/FA skill routing, host-enforced `allowedOperationKinds`, bounded 4K/8K context budgeting, strict read-only QC inspection, exact target/direction trim validation, and a local-only checkpointed coding loop (`apps/desktop/src/main/coding/`).
2. **Optional Desktop-Hosted Telegram Remote Control (`/rc`)** (`apps/desktop/src/main/telegram/`, `apps/editor-web/src/joy-agent/ui/TelegramConnection.tsx`): off by default with zero startup network traffic; OS-encrypted local BotFather token storage (distinct from Telegram server transport for messages/replies/diffs/approvals and direct calls to the selected cloud/local model provider); single-use `XXX-XXX` pairing; `/rc` session sharing (`timeline-editing` default for new shares; legacy `replies-only` grants supported without defining new shares), `/sessions`, `/detach`, and revocation; remote timeline editing and authorized `/workspace` coding controls over configured providers or audited ACP harnesses (currently Qwen Code, failing closed for unverified harnesses); ephemeral per-attachment `/approve off` (ask every time), `/approve auto` (safe timeline additions only), and `/approve all` (session-scoped automatic timeline edits including destructive timeline edits plus non-destructive coding actions, while destructive coding actions still require approval; resets on `/approve off`, switch, detach, or restart; `/undo` rollback).
3. **Enhance Previews, Live Looks & Studio Polish** (`tooling/previews/`, `apps/editor-web/src/EnhanceLooksHost.tsx`, `apps/editor-web/src/LooksPanel.tsx`): rebuilt photographic previews across 37 GPU effects, 38 animated GL transition strips, and live clip/output Looks with instant compare, plus 3D thumbnails and synchronized preview playback.
4. **RTL Title Anchoring, Multi-Track Z-Order & Immediate Export** (`apps/editor-web/src/text-template-transaction.ts`, `packages/project-persistence/src/prepared-title.ts`, `apps/editor-web/src/video-clip-spec.ts`, `apps/editor-web/src/desktop-project-open.tsx`): first-strong-letter RTL anchor calculation, consistent multi-track video layering across Program Monitor and MP4 export, and settled save/revision reconciliation for immediate MP4 export.
5. **11-Tool Stdio MCP & Truthful Bilingual `apps/site` Builds** (`packages/agent-tools/src/mcp-server.ts`, `apps/site/`): 11 local stdio MCP tools (including `joy_scene_write_html` and `joy_scene_inspect_frame`) and dynamic `v1.2.2` English/Persian RTL site rendering with explicit pre-release checksum status and fail-closed `--require-sums` publishing guard.

---

## 3. Release Status (`v1.2.2` Pre-Publication)

- **Tagged & Published Release:** `v1.2.1` remains the latest tagged public release until final `v1.2.2` browser CI, release candidate packaging, six immutable payload SHA-256 checksums (`apps/site/release/v1.2.2/SHA256SUMS.txt`), and owner approval complete.
- **Placeholder Protection:** `apps/site/scripts/build.mjs` emits `hash_source=placeholder` for `v1.2.2` until final immutable artifacts exist and aborts if `--require-sums` / `SITE_REQUIRE_SUMS=1` is set without `v1.2.2` checksums.
