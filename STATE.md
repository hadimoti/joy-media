# JOY Media — Current State & Architecture Ledger

**Last Updated:** 2026-12-19 (UTC)  
**Release:** `v1.2.1` (MIT Open Source)  
**Primary Surfaces:** Local-First Desktop NLE (Windows x64 installer/ZIP, macOS from source), Headless CLI & 9-Tool Stdio MCP Server (Windows/macOS/Linux)  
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
│  Joy Code (36 Local ACP Harnesses · Point-to-Agent · Staged Approval)      │
│  9-Tool Local Stdio MCP Server (joy-media mcp) · Local OS Credential Vault │
└────────────────────────────────────────────────────────────────────────────┘
                                     │
                 Direct optional provider / local CLI calls
             (User's own API keys, OAuth sessions, or local CLIs;
              zero JOY server, zero cloud project upload, zero telemetry)
```

- **Transactional `.joyproj` Persistence:** Authoritative WAL SQLite project heads with revision-fenced CAS commits, idempotent command replay, atomic Undo/Redo shared across Desktop and CLI, and portable `.joyproject.json` packages.
- **Native Persian RTL & Self-Hosted Fonts:** Bundled SIL OFL-1.1 Inter, Vazirmatn, Noto Sans Arabic, and Noto Naskh Arabic across the editor, RTL captions (preserving literal `U+200C` half-spaces), and `joyst.ir/fa`.
- **Agentic Editing & Extensions:** Joy Code integrates 36 local ACP coding harnesses, Point-to-Agent canvas/timeline context pills (`[1]`, `[2]`), Contextual Pause & Steering, live multi-step checklists, Personal AI media providers (Runway & Kling Chrome OAuth 2.1 + PKCE), and skill-bundled extensions (`skills/<name>/SKILL.md`) with Safe Mode isolation.

---

## 2. Release v1.2.1 Highlights

See [`RELEASE_NOTES_v1.2.1.md`](RELEASE_NOTES_v1.2.1.md) and [`docs/USER-GUIDE-v1.2.1.md`](docs/USER-GUIDE-v1.2.1.md) for the complete user-facing breakdown:

1. **Joy Code ACP Streaming, Floating Qwen Model/Effort Flyout & Turn Footer** (`apps/desktop/src/main/acp/`, `apps/editor-web/src/joy-agent/`): live token/tool streaming with Stop (`■`) cancellation, floating `Qwen4-Max`/`Qwen3.8-Max`/`Qwen3.8-Flash` picker + side **Thinking effort** flyout (`Off`/`Low`/`Medium`/`High`) + `Manage providers`, pinned bottom spinner & floating JOY activity badge, completed report footer (`Copy`, `Branch`, relative timestamp), and `12px` CSS type-floor compliance.
2. **Live `joy-media-live` MCP Bridge & `.joyproj` Confinement** (`apps/desktop/src/main/acp/joy-live-mcp-bridge.ts`): post-`loadURL` bridge re-binding, interactive `joy_edit` approval (`importMedia`, `setCompositionDuration`, `addTrack`), rich `joy_project_inspect` introspection, and catalog `.joyproj` parent-folder confinement.
3. **Typography & Canvas 2D Rendering** (`packages/renderer-pixi/`, `apps/editor-web/`): multi-line `\n` + box-width wrapping, exact sub-pixel multi-span horizontal centering, independent `visualObjectId` cloning on `Split at playhead`, editable `Highlight Word` spans, and clip-bound `Fade In`/`Fade Out` opacity keyframes.
4. **Program Monitor, Timeline, Create Hub & 3D Scene** (`apps/editor-web/`): primary Play/Pause (`▶`/`⏸`) transport button, `V1` video frame-hold across text edits, cross-track waveform retention, Fit-to-width & live Audio Mixer popover, `.joyproj`-relative video posters & hover playback, flush edge-to-edge Create Hub grids with zero sub-tab scrollbars, full GLB hierarchy in `3D Scene` Outliner, fresh cover thumbnails on save, and Inspector draft flush before clip switching.
5. **Static Bilingual `joyst.ir` Landing Site** (`apps/site/`): updated to `v1.2.1` with published `SHA256SUMS.txt`, Obsidian neutral theme, self-hosted SIL OFL-1.1 Vazirmatn variable font, `.webm` showcase video, strict zero-script CSP, and verified RTL `/fa` layout.

---

## 3. Verification Summary (`v1.2.1` Release Gate)

| Lane                                     | Scope                                                          | Result   |
| :--------------------------------------- | :------------------------------------------------------------- | :------- |
| `ci / check`                             | `pnpm verify:ci` (typecheck, lint, format, Vitest, prod build) | **PASS** |
| `ci / browser-e2e`                       | `desktop-primary`, `compact`, `minimum`                        | **PASS** |
| `ci-dev / static + unit/integration`     | `verify:ci` + Linux POSIX `pnpm run test:harness`              | **PASS** |
| `ci-dev / landing site build and checks` | `apps/site` Vitest + Playwright (`/`, `/fa`, axe WCAG AA)      | **PASS** |
| `ci-dev / browser suite`                 | `desktop-primary`, `compact`, `minimum`                        | **PASS** |
| Packaged Windows Desktop & CLI Smoke     | `package:installer`, `SHA256SUMS.txt` verified                 | **PASS** |
| Trademark & Third-Party License Audit    | `node scripts/check-trademark-clean.mjs` (0 violations)        | **PASS** |
