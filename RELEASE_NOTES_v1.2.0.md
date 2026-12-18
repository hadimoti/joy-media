# JOY Media v1.2.0

JOY Media v1.2.0 brings local coding agent harnesses (36 ACP CLIs), Point-to-Agent canvas context, freeform `openfilm-0.1` HTML scenes with non-destructive `domOverrides`, parallel Chromium scene rendering with 4K UHD & ProRes 4444 NLE interchange, skill-bundled extensions, Personal AI media providers (Runway & Kling Chrome OAuth), and an Obsidian workspace polish pass across Desktop, CLI, and MCP. Core editing, 3D scenes, HTML scenes, and 4K encoding run 100% locally without a JOY account or server. [Windows x64 downloads](https://github.com/hadimoti/joy-media/releases/tag/v1.2.0) · [Windows & terminal guide](docs/USER-GUIDE-v1.2.0.md) · [Landing site](https://joyst.ir) · [نسخه فارسی](https://joyst.ir/fa)

## Agentic Editing & Local Coding Harnesses

- **36 Local Coding Harnesses via ACP (`Local Coding Harnesses`).** Run your own local coding CLI — **Claude Code, OpenAI Codex, Grok Build, Qwen Code, Kimi CLI, MiniMax mcode, Google Antigravity, Gemini CLI, OpenCode, ZCode (GLM), DeepSeek Harness, Kilo, Cursor Agent**, and 23 more — directly inside Joy Code over stdio ACP (with stream-JSON fallback for Claude/Qwen/Codex), auto-wired to JOY Media's Live-Editor MCP bridge with **Staged Approval** and fail-closed spend gates.
- **Point-to-Agent Spatial & Temporal Context.** Drag a region box directly on the Program Monitor (`[1]`, `[2]`, …) or select timeline clips/ranges to attach numbered visual context pills carrying exact microsecond timestamps, normalized region bounds, and frame thumbnails into Joy Code.
- **Contextual Pause & Steering + Live Plan Checklist.** Pause mid-run to steer or resume on empty input, inspect collapsible nested command/code-box steps, follow live multi-step planning checklists (`update_plan_steps`), render safe Markdown + RTL chat previews, and browse auto-titled sessions in a bounded 10-row scrollable History popover.
- **Personal AI Media Providers (Runway & Kling).** Connect your own Runway or Kling account via Chrome OAuth 2.1 + PKCE stored locally in Windows DPAPI / OS secure storage with explicit spend confirmation, redirect/error redaction guards, and direct local asset import.

## Agent-Native HTML Scenes, Render Pool & 4K Interchange

- **Freeform `openfilm-0.1` HTML Scenes.** Author deterministic `window.film.frame(t)` HTML scenes alongside JOY Media's existing `ctx.progress` templates under a strict offline Content Security Policy (`default-src 'self'`, zero external network fetches).
- **Non-Destructive `domOverrides`.** Manual edits made on top of HTML scenes persist in the project schema and deterministically re-apply after `window.film.frame(t)` so agent rewrites never wipe your tweaks.
- **Parallel Chromium Scene Pool & Hardware Guards.** Bounded parallel Chromium page pool with Windows commit-memory monitoring, browser working-set guards, and NVENC transient-stall detection/fallback during headless and desktop exports.
- **4K UHD & ProRes 4444 Alpha NLE Interchange.** Export up to 4K UHD and automatically bake dynamic HTML/3D clips into ProRes 4444 alpha `.mov` files for clean round-trip interchange with XMEML, FCPXML, OpenTimelineIO (OTIO), and CapCut.
- **Skill-Bundled Extensions & Catalog Modal.** Sandboxed plugins ship `skills/<name>/SKILL.md` + `agentAbout` metadata directly into Joy Code, managed through an Obsidian Extensions & Agent Skills Catalog modal with Safe Mode isolation.

## Obsidian Workspace, Timeline & Media QA Polish

- **Uniform Multi-Color Tracks & Accurate Fit-to-Width.** Standardized 62px track rows and 54px clips across all video, overlay, text, caption, 3D, and audio tracks with circular track color labels (Mango, Caribbean, Violet, Rose, Forest) that recolor clips and waveforms, plus accurate `Shift+Z` Fit-to-Width framing around authored clips.
- **Decoded Video Thumbnails & Hover-to-Play Preview.** Media library cards decode real poster frames (never blank checkerboards) and smoothly play muted single-slot inline previews on hover, with list/compact/grid modes and ambient card separation.
- **Full-Width Studio Audio Mixer.** Master bus gain/pan/limiter, LUFS loudness normalization, and per-track mute, solo, gain, and pan strips accessible directly from the timeline master meter rail.
- **Native Persian RTL & Self-Hosted Open Fonts.** Bundled SIL OFL-1.1 Inter, Vazirmatn, Noto Sans Arabic, and Noto Naskh Arabic across the editor, captions (preserving literal `U+200C` half-spaces), and the bilingual `joyst.ir` / `joyst.ir/fa` site.

## Capabilities and limits

| Area                             | Supported route                                                       | Scope and limits                                                                                                                                                              |
| -------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project folders and persistence  | Desktop and `joy-media project`                                       | Native `.joyproj` folders enforce single-writer WAL SQLite revision CAS across Desktop and CLI with atomic Undo/Redo and portable `.joyproject.json` packages.                |
| Local ACP coding harnesses       | Joy Code Settings -> Local Coding Harnesses                           | 36 supported local CLIs over stdio ACP/stream-JSON. Runs locally under your own CLI credentials/quotas with JOY's Live-Editor MCP bridge and Staged Approval defaults.        |
| HTML scenes & 3D rendering       | Desktop Program Monitor, `openfilm-0.1` scenes, and headless Chromium | Runs offline under strict CSP with non-destructive `domOverrides`, parallel Chromium render pool, 2 MIT procedural rigged humanoids, GLB import, and PNG-to-3D extrusion.     |
| 4K MP4, workprints & NLE exports | Desktop Export and `joy-media render`                                 | Synchronous workprints (`<= 6 s`), decoded master MP4 exports up to 4K UHD, and ProRes 4444 alpha baking for XMEML, FCPXML, OTIO, and CapCut interchange.                     |
| Platform targets                 | Windows x64 installer/ZIP, macOS Desktop (source), Linux CLI (source) | Prebuilt release binaries target Windows x64. macOS desktop and Linux headless CLI/MCP build cleanly from source (`pnpm install && pnpm build`).                              |
| Optional AI and privacy          | Joy Code, Runway/Kling Personal AI, `joy-media mcp`                   | Zero JOY account, zero JOY cloud server, zero telemetry. Credentials stay encrypted locally (Windows DPAPI / OS vault) and talk only to providers/CLIs you explicitly enable. |

[Windows & terminal guide](docs/USER-GUIDE-v1.2.0.md) · [CLI machine interface](docs/architecture/cli-machine-v1.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## Download and verification (unsigned Windows x64 binaries)

Download `joy-media-setup.exe` (recommended installer) or `joy-media-windows-x64-v1.2.0.zip` (portable archive) together with `SHA256SUMS.txt` from the [v1.2.0 GitHub Release](https://github.com/hadimoti/joy-media/releases/tag/v1.2.0) or [joyst.ir/download](https://joyst.ir/download).

**Important:** The Windows x64 binaries in `v1.2.0` are **not Authenticode code-signed**. Windows SmartScreen or local execution policy may display an unknown-publisher warning. Always verify the SHA-256 hash in PowerShell before running:

```powershell
Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
```

Continue only when the output matches the exact digest published in `SHA256SUMS.txt` and `joy-media-release-manifest.json`.
