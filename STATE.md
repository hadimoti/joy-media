# JOY Media — Current State & Architecture Ledger

**Last Updated:** 2026-12-18 (UTC)  
**Release:** `v1.2.0` (MIT Open Source)  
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

## 2. Release v1.2.0 Highlights

See [`RELEASE_NOTES_v1.2.0.md`](RELEASE_NOTES_v1.2.0.md) and [`docs/USER-GUIDE-v1.2.0.md`](docs/USER-GUIDE-v1.2.0.md) for the complete user-facing breakdown:

1. **36 Local ACP Coding Harnesses** (`apps/desktop/src/main/acp/`, `packages/joy-agent-engine/`) auto-wired to JOY Media's local MCP bridge with Staged Approval and spend gates.
2. **Point-to-Agent Spatial & Temporal Context** (`packages/agent-tools/`, `apps/editor-web/`) attaching numbered canvas region thumbnails and timeline selections into Joy Code.
3. **Freeform `openfilm-0.1` HTML Scenes & Non-Destructive `domOverrides`** (`packages/html-scene-runtime/`) under strict offline CSP with parallel Chromium render pool, Windows commit-memory guard, and NVENC stall fallback.
4. **4K UHD & ProRes 4444 Alpha NLE Interchange** (`packages/export-core/`, `packages/timeline-engine/`) for XMEML, FCPXML, OTIO, and CapCut.
5. **Skill-Bundled Extensions & Obsidian Workspace Polish** (`packages/plugin-sdk/`, `apps/editor-web/`): Extensions & Agent Skills Catalog modal, uniform 62px multi-color tracks, decoded video card thumbnails + hover-to-play preview, accurate Fit-to-Width (`Shift+Z`), and full-width Studio Audio Mixer.
6. **Static Bilingual `joyst.ir` Landing Site** (`apps/site/`): Obsidian neutral theme, self-hosted SIL OFL-1.1 Vazirmatn variable font, `.webm` showcase video, strict zero-script CSP, and verified RTL `/fa` layout.

---

## 3. Verification Summary (`main` — PR #59)

| Lane                                     | Scope                                                         | Result   |
| :--------------------------------------- | :------------------------------------------------------------ | :------- |
| `ci / check`                             | `pnpm verify:ci` (typecheck, lint, format, 18k+ Vitest, prod) | **PASS** |
| `ci / browser-e2e`                       | `desktop-primary` (136/136), `compact`, `minimum`             | **PASS** |
| `ci-dev / static + unit/integration`     | `verify:ci` + Linux POSIX `pnpm run test:harness`             | **PASS** |
| `ci-dev / landing site build and checks` | `apps/site` Vitest + Playwright (`/`, `/fa`, axe WCAG AA)     | **PASS** |
| `ci-dev / browser suite`                 | `desktop-primary`, `compact`, `minimum`                       | **PASS** |
| Packaged Windows Desktop & CLI Smoke     | `package:unpacked`, `test:smoke-packaged`, `Setup-JoyMedia`   | **PASS** |
| Trademark & Third-Party License Audit    | `node scripts/check-trademark-clean.mjs` (0 violations)       | **PASS** |
