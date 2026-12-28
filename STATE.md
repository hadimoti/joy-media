# JOY Media — Current State & Architecture Ledger

**Last Updated:** 2026-12-28 (UTC)
**Target Release:** `v1.2.3` (MIT Open Source)
**Primary Surfaces:** Local-First Desktop NLE (Windows x64 installer/ZIP, macOS from source), Headless CLI & 15-Tool Stdio MCP Server (Windows/macOS/Linux)
**Public Landing Site:** Static bilingual EN/FA RTL site at [`https://joyst.ir`](https://joyst.ir) / [`https://joyst.ir/fa`](https://joyst.ir/fa) (`apps/site`, zero scripts, zero forms, zero cookies, zero server API)  
**Historical Log:** Preserved at [`docs/archive/STATE-historical-2026-09-18.md`](docs/archive/STATE-historical-2026-09-18.md)

---

## 1. Executive Summary & Architecture

JOY Media is a **100% local-first, open-source MIT video editor, headless CLI, and agentic MCP studio**. All account gates, hosted servers, billing, and telemetry have been permanently retired.

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                       JOY Media Desktop & Headless CLI                     │
│  Electron + React 19 · Native .joyproj WAL SQLite · Rational Microseconds  │
│  Embedded Circular Color Wheels/Curves/HSL/Scopes · 60fps Precision Ruler  │
│  Pixi/WebGL 3D & Effects · Offline openfilm-0.1 + Beat-Reactive Runtime    │
│  Parallel Chromium Pool · FFmpeg 4K UHD & ProRes 4444 Alpha Interchange    │
│  Joy Code (Scoped Skills · 36 ACP Harnesses · Strata LLM & WanGP Bridges)  │
│  15-Tool Local Stdio MCP Server (joy-media mcp) · OS Credential Vault      │
└────────────────────────────────────────────────────────────────────────────┘
                                     │
         Direct optional local bridges, cloud providers, or local CLIs
       (Loopback Strata/WanGP allowed in Local-only mode; user's own keys,
        OAuth sessions, local CLIs, or opt-in Telegram bot; zero JOY server)
```

- **Transactional `.joyproj` Persistence:** Authoritative WAL SQLite project heads with revision-fenced CAS commits, idempotent command replay, atomic Undo/Redo (bounded `<= 200` snapshots) shared across Desktop and CLI, and portable `.joyproject.json` packages.
- **Pro Color Grading & Native Persian RTL:** Embedded `ColorPanel` (`Inspector -> Color`) with circular 3-Way + Offset Color Wheels, RGB Curves, 8-Band HSL, Looks, and Live Scopes; unified 3-Gray Obsidian Studio Palette (`#262626`/`#191919`/`#323232`); bundled SIL OFL-1.1 Inter, Vazirmatn, Noto Sans Arabic, and Noto Naskh Arabic; MIT Persian Chatterbox presets & fine-tuned Persian Whisper v2 STT.
- **Agentic Editing, Local Bridges & Extensions:** Joy Code combines a deterministic zero-LLM creative skill router (4K/8K budgeted, read-only QC isolated), local open-weight model bridges (**Strata** LLM/vision + **WanGP** MCP v2.1 visual generation with single-GPU VRAM handoff), 36 local ACP coding harnesses, Point-to-Agent canvas/timeline context pills (`[1]`, `[2]`), optional desktop-hosted Telegram remote control (`/rc`, off by default, with timeline editing, final MP4 export delivery, authorized `/workspace` coding controls, supported provider/audited Qwen Code routes, and `/approve off|auto|all`), Personal AI media providers (Runway & Kling Chrome OAuth 2.1 + PKCE), and skill-bundled extensions (`skills/<name>/SKILL.md`) with Safe Mode isolation.

---

## 2. Release v1.2.3 Highlights

See [`RELEASE_NOTES_v1.2.3.md`](RELEASE_NOTES_v1.2.3.md) and [`docs/USER-GUIDE-v1.2.3.md`](docs/USER-GUIDE-v1.2.3.md) for the complete user-facing breakdown (historical `RELEASE_NOTES_v1.2.2.md`, `RELEASE_NOTES_v1.2.1.md`, and `RELEASE_NOTES_v1.2.0.md` remain intact):

1. **Local Open-Weight Model Bridges (Strata LLM + WanGP Visuals)** (`apps/desktop/src/main/providers/local-bridges*`, `apps/editor-web/src/LocalBridgesSection.tsx`, `apps/editor-web/src/PersonalGenerationStudio.tsx`): loopback & opt-in RFC1918 LAN bridges for user-hosted Strata (MIT) and WanGP (WanGP Community License 2.0, zero code/weights bundled), automatic single-GPU VRAM handoff (`/v1/unload?wait=1` -> `/v1/load` or `/v1/vram`), 0-credit `wangp_validate` preflight, I2V start/end/reference frame staging, `'local-generation'` permission isolation for Local-only mode, `Joy Code -> Local Bridges (Strata & WanGP)…` menu entry, and 3-way parity across Joy Code, Live Desktop MCP, Stdio MCP, and CLI (`joy-media bridges`, `joy-media generate`).
2. **Embedded Pro Color Grading & 3-Gray Obsidian Studio Palette** (`apps/editor-web/src/InspectorPanel.tsx`, `apps/editor-web/src/ColorPanel.tsx`, `apps/editor-web/src/styles/`): full lazy-loaded `ColorPanel` embedded in `Inspector -> Color` (circular 3-Way Lift/Gamma/Gain + Offset Color Wheels, RGB Curves, 8-Band HSL, Looks, Live Scopes + floating Scopes window), `Enhance -> Looks -> Grade in Inspector` handoff, unified `#262626`/`#191919`/`#323232` polarity preserving `#000000` top bar & inputs, always-labeled dock tabs with inline close buttons, and custom optical iris Joy Code emblem.
3. **OpenCut-Inspired Precision Timeline Ruler, Grid & 60fps Overhaul** (`apps/editor-web/src/timeline-ruler-scale.ts`, `apps/editor-web/src/TimelineRuler.tsx`, `apps/editor-web/src/TimelinePanel.tsx`): adaptive ruler intervals, compact `MM:SS` / `Nf` frame labels, device-pixel snapping, logarithmic zoom curves (MIT reference from `opencut-app/opencut`), separated track gutter with inset horizontal scrollbar, unified track spacing, camera/music-note SVG track icons, and 60fps scrub/scroll/zoom fixes.
4. **MIT Persian Speech, GemJam Beat-Reactive Runtime & Live Monitor Stage** (`packages/html-scene-runtime/src/beat-reactive.ts`, `packages/agent-tools/src/compact-grounding.ts`, `apps/editor-web/src/MonitorAgentStage.tsx`, `apps/desktop/src/main/telegram/`): MIT Persian Chatterbox presets + fine-tuned Persian Whisper v2 STT, stateless deterministic `f(t)` beat-reactive library and offline scene validator (Apache-2.0 GemJam adaptations), live Program Monitor build stage, reliable ACP completion summaries, and final MP4 export attachment in Joy Code & Telegram `/rc`.
5. **15-Tool Local Stdio MCP, `6x` Faster CLI & Wave H Deep Debug** (`packages/agent-tools/src/mcp-server.ts`, `apps/cli/`, `apps/editor-web/vite.config.ts`): expanded `joy-media mcp` to 15 tools (`joy_bridges_status`, `joy_generation_models`, `joy_generation_submit`, `joy_generation_status`), `~6x` CLI startup speedup, `joy-settings` chunk splitting keeping `editor-*.js` under the 640 KiB ceiling, and 60+ deep-debug reliability and 60Hz rendering fixes.

---

## 3. Release Status (`v1.2.3` Checksums Verified)

- **Windows x64 Release Payload:** Built on clean `main` commit `918d909ea8488e8663b1b26de2783e6be43d6f29` (`release: JOY Media v1.2.3 (#65)`), smoke-verified via `joy-media.exe --smoke` and `smoke-standalone.mjs`, with all 6 immutable payload digests recorded in `apps/site/release/v1.2.3/SHA256SUMS.txt` (`sha256=f3e31f6a73aaebe5644fab2342a53b4c34e6606a4ade264b71807d362aa9c669`).
- **Landing Site Build Integrity:** `apps/site/scripts/build.mjs --require-sums` builds with `release_tag=v1.2.3` and `hash_source=SHA256SUMS.txt` (zero placeholder digests).
- **Historical Checksum Preservation:** `v1.1.0`, `v1.1.1`, `v1.2.0`, `v1.2.1`, and `v1.2.2` `SHA256SUMS.txt` records remain intact under `apps/site/release/`.
