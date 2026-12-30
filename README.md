<h1 align="center">JOY Media v1.2.5</h1>

<p align="center">
  <strong>Local-first desktop video editor, headless CLI, and agentic MCP studio.</strong><br/>
  Windows, Linux &amp; macOS (Source) · Transactional SQLite NLE · Local Strata &amp; WanGP Bridges · Circular Color Wheels &amp; Scopes · Native Persian RTL · 36 Local ACP Harnesses · 4K UHD &amp; ProRes 4444
</p>

<p align="center">
  <a href="https://joyst.ir"><strong>Watch Launch Film on joyst.ir</strong></a> ·
  <a href="https://github.com/hadimoti/joy-media/releases/tag/v1.2.5"><strong>Download v1.2.5</strong></a> ·
  <a href="RELEASE_NOTES_v1.2.5.md"><strong>Release Notes</strong></a> ·
  <a href="docs/USER-GUIDE-v1.2.3.md"><strong>User Guide</strong></a> ·
  <a href="https://joyst.ir/fa"><strong>نسخه فارسی</strong></a> ·
  <a href="LICENSE"><strong>MIT License</strong></a>
</p>

---

[![JOY Media v1.2.5 Obsidian studio showing embedded circular 3-Way Color Wheels in Inspector -> Color, 3D sculpture in Program Monitor, offline Audio/3D Asset Library, Joy Code sidebar, and 60fps OpenCut-inspired precision Timeline.](apps/site/assets/img/hero.webp)](apps/site/assets/img/hero.webp)

## What's New in v1.2.5

- **Linux Desktop, CLI, Worker & Packaging Support (PR #87).** Adds `package:linux` to emit `.tar.gz`, `.deb`, and `AppImage` artifacts with `.sha256` sidecars, a `256x256` PNG icon, `.desktop` `x-scheme-handler/joy` + `CHROME_DESKTOP` integration, Ozone/Wayland auto-hinting, fail-closed `libsecret`/`kwallet5`/`kwallet6` keyring diagnostics, detached POSIX worker process-group reaping, `EXDEV` atomic export fallback, Desktop <-> CLI XDG SQLite parity, Linux `doctor-local`, `deep-filter` Linux binary wiring, and `h264_nvenc` -> `h264_vaapi` -> `libx264` encoder chains.
- **v1.2.4 Runtime Performance, Live QA & Agent Evals (PR #86, folded into v1.2.5).** Up to `40x` faster Color Grade v2, `8.7x` faster 1080p compositor, `55x` faster CAS SQLite snapshots, `5x` faster sharded CI, 10 Project 15/16 live QA fixes plus 26 Stage-2 runtime bug fixes, offline `AGENTS.md` + `pnpm eval:agent` 10/10 harness, and 317 dead files removed (plus 94 obsolete/vacuous test suites).

## Earlier Highlights (v1.2.3)

- **Local Open-Weight Model Bridges (Strata LLM + WanGP Visuals).** Connect your own user-hosted [Strata](https://github.com/Niko1221/Strata) (MIT, `http://127.0.0.1:8080/v1`) LLM/vision server and [WanGP](https://github.com/deepbeepmeep/WanGP) (WanGP Community License 2.0, MCP v2.1 `http://127.0.0.1:8000/mcp` or `:7866/mcp`) video/image generator directly from **`Joy Code -> Local Bridges (Strata & WanGP)…`** or **Settings -> Local Models & Runtimes**. Includes automatic single-GPU VRAM handoff (`/v1/unload?wait=1` -> `/v1/load` or `/v1/vram`), 0-credit `wangp_validate` preflight, I2V start/end/reference frame staging, `'local-generation'` permission separation for **Local-only privacy mode**, and opt-in RFC1918 LAN support. _(Zero Strata or WanGP code, weights, or binaries are bundled in JOY Media.)_
- **Embedded Pro Color Grading (`Inspector -> Color`) & 3-Gray Obsidian Studio.** Full pro `ColorPanel` embedded right inside **`Inspector -> Color`** — circular **3-Way Lift/Gamma/Gain + Offset Color Wheels**, **RGB Curves**, **8-Band HSL + Eyedropper**, **Looks**, and **Live Scopes** (plus floating Scopes window) with `Enhance -> Looks -> Grade in Inspector` handoff. The entire studio UI is unified onto a crisp 3-gray obsidian polarity (`#262626` panels / `#191919` recessed boxes / `#323232` borders, preserving pure `#000000` top bar and inputs) with always-labeled dock tabs and a custom optical iris Joy Code emblem.
- **OpenCut-Inspired Precision Timeline Ruler, Adaptive Grid & 60fps Overhaul.** Adaptive ruler interval selection, compact `MM:SS` / `Nf` frame labels, device-pixel tick snapping, logarithmic zoom curves (MIT mathematical reference from `opencut-app/opencut`), separated track gutter with inset scrollbar, unified vertical track gaps, SVG camera & music-note track icons, and smooth 60fps scrub/scroll/zoom performance.
- **MIT Persian Speech, GemJam Beat-Reactive Runtime & Live Program Monitor Stage.** Unlocks MIT Persian Chatterbox voice presets alongside 12 studio voices and fine-tuned Persian Whisper v2 STT; adds stateless deterministic `f(t)` beat-reactive visual envelopes (`/__joy/libs/beat-reactive.js`) and offline scene validation adapted from Apache-2.0 Google Creative Lab GemJam; shows a live build stage in the Program Monitor while Joy Code builds scenes; fixes empty ACP replies; and attaches verified MP4 exports directly in Joy Code chats and opt-in **Telegram `/rc`** sessions.
- **15-Tool Local Stdio MCP, `6x` Faster CLI & Wave H Deep Debug.** Expands `joy-media mcp` to **15 stdio tools** (adding `joy_bridges_status`, `joy_generation_models`, `joy_generation_submit`, and `joy_generation_status`) with 3-way parity across Joy Code, Live Desktop MCP, Stdio MCP, and CLI (`joy-media bridges`, `joy-media generate`), `~6x` faster CLI startup, `joy-settings` bundle chunk splitting, and 60+ deep-debug reliability and 60Hz rendering fixes.

## Core Studio Foundations (v1.2.0 – v1.2.2)

- **36 Local Coding Harnesses via ACP (`Local Coding Harnesses`).** Run your own local coding CLI — **Claude Code, Codex, Grok Build, Qwen Code, Kimi, MiniMax mcode, OpenCode, ZCode (GLM), DeepSeek Harness, Kilo, Cursor, Gemini CLI, Google Antigravity**, and 23 more — directly inside Joy Code over stdio ACP with live streaming, Stop (`■`) cancellation, floating model + **Thinking effort** drawer, and **Staged Approval**.
- **Deterministic Joy Code Creative Skill Router & Optional Telegram `/rc`.** Zero-LLM EN/FA skill routing with host-enforced `allowedOperationKinds`, read-only QC isolation, and optional desktop-hosted Telegram remote control (`/rc`, off by default, OS-encrypted BotFather token; when enabled, Telegram traffic reaches `api.telegram.org` and model calls go to your selected provider or audited Qwen Code ACP harness, with `/approve off|auto|all` and `/undo`).
- **Point-to-Agent Spatial Context, Freeform `openfilm-0.1` HTML Scenes & 4K ProRes 4444 Interchange.** Drag `[1]` region boxes on the Program Monitor; author offline CSP HTML scenes with non-destructive `domOverrides`; render via a parallel Chromium pool with NVENC fallback; export 4K UHD MP4 or ProRes 4444 alpha MOVs for XMEML, FCPXML, OTIO, and CapCut; and connect Runway & Kling personal AI plans via Chrome OAuth 2.1 + PKCE.

---

## Visual Tour

<table>
  <tr>
    <td width="50%">
      <a href="apps/site/assets/img/local-bridges.webp">
        <img src="apps/site/assets/img/local-bridges.webp" alt="Settings -> Local Models & Runtimes showing Strata Local LLM Bridge and WanGP Local Visual Bridge with GPU coexistence handoff" />
      </a>
      <br/><strong>Local Open-Weight Bridges (Strata &amp; WanGP)</strong> — Connect local LLM/vision and WanGP MCP v2.1 visual generators with automatic single-GPU VRAM handoff.
    </td>
    <td width="50%">
      <a href="apps/site/assets/img/acp-harnesses.webp">
        <img src="apps/site/assets/img/acp-harnesses.webp" alt="36 Local Coding Harnesses (ACP) inside Joy Code Settings" />
      </a>
      <br/><strong>36 Local ACP Coding Harnesses</strong> — Auto-detected CLIs with per-harness model pickers, Live-Editor MCP, and staged write approval.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <a href="apps/site/assets/img/enhance-effects.webp">
        <img src="apps/site/assets/img/enhance-effects.webp" alt="Enhance Effects panel with 37 GPU effects alongside Program Monitor and embedded circular Color Wheels" />
      </a>
      <br/><strong>37 GPU Effects &amp; Embedded Color Wheels</strong> — Photographic previews, 38 GL transitions, Looks, circular 3-Way Color Wheels, RGB Curves, HSL, and Live Scopes.
    </td>
    <td width="50%">
      <a href="apps/site/assets/img/audio-mixer.webp">
        <img src="apps/site/assets/img/audio-mixer.webp" alt="Full-Width Studio Audio Mixer Console with Master Bus Limiter and per-track faders" />
      </a>
      <br/><strong>Full-Width Studio Audio Mixer</strong> — Master bus gain/pan/limiter, LUFS normalization, and per-track mute, solo, gain, and pan strips.
    </td>
  </tr>
</table>

---

## Supported Local ACP Coding Harnesses (36 Total)

| Category                         | Supported Harnesses                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Featured Frontier CLIs**       | Claude Code (`claude`), OpenAI Codex (`codex`), Grok Build (`grok`), Qwen Code (`qwen`), Kimi CLI (`kimi`), MiniMax Code (`mcode`), Google Antigravity (`agy`), Gemini CLI (`gemini`)                                                                                                                                                                                   |
| **Open & Multi-Model Harnesses** | OpenCode (`opencode`), ZCode / GLM (`zcode`), DeepSeek Harness (`dsh`), Kilo CLI (`kilo`), Cursor Agent (`cursor-agent`), Goose, Aider, Cline, Roo Code, Amp, Factory Droid, Augment (`auggie`), Windsurf, Continue, Crush, Amazon Q / Kiro, GitHub Copilot CLI, Mistral Vibe, Pi Agent, Warp Oz, Plandex, Mentat, Sweep, Forge, Tabby, Smol Developer, Void, Zed Agent |

> Every ACP harness connects strictly to JOY Media's local stdio/HTTP MCP bridge, respects protected SQLite/secret file guardrails, and defaults to **Staged Approval** for timeline and document edits.

---

## Install & Verify

### Windows Desktop (Recommended)

Download `joy-media-setup.exe` or portable `joy-media-windows-x64-v1.2.5.zip` and `SHA256SUMS.txt` from [GitHub Releases (`v1.2.5`)](https://github.com/hadimoti/joy-media/releases/tag/v1.2.5) or [joyst.ir/download](https://joyst.ir/download), then verify the checksum in PowerShell:

```powershell
Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
```

Match the output against the published `v1.2.5` `SHA256SUMS.txt`. The Windows installer adds Desktop & Start Menu shortcuts and places `joy` / `joy-media` on your `PATH`. _(Binaries are currently unsigned, so Windows SmartScreen may warn before first launch.)_

### Linux Desktop/CLI/Worker & macOS Source

JOY Media targets **Windows x64** (installer/ZIP), **Linux Desktop/CLI/Worker** (`.tar.gz`, `.deb`, `AppImage` with `.sha256` sidecars via `pnpm --filter @joy-media/desktop package:linux`, plus source), and **macOS Desktop/CLI** (from source).

```bash
git clone https://github.com/hadimoti/joy-media.git
cd joy-media
pnpm install
pnpm typecheck
pnpm --filter @joy-media/cli build
```

Headless CLI & stdio MCP usage:

```bash
joy-media project list --json
joy-media bridges status --json
joy-media inspect --project ./MyFilm.joyproj --json
joy-media render master --project ./MyFilm.joyproj --out output.mp4
joy-media mcp --project ./MyFilm.joyproj
```

---

## Architecture & Privacy

- **100% Local-First.** Core editing, pro color grading, 3D scenes, GPU effects, HTML scenes, local Strata/WanGP bridges, and 4K MP4/ProRes encoding run completely offline with zero JOY server, zero account wall, and zero telemetry.
- **Portable `.joyproj` Folders.** Transactional WAL SQLite project heads with CAS revision guards and atomic Undo shared across Desktop and CLI.
- **Bring Your Own AI & Transparent Transport.** Optional API keys, OAuth tokens, and optional personal Telegram bot tokens are encrypted locally via Windows DPAPI / OS secure storage with no plaintext fallback and zero JOY server in the loop. Turning on **Local-only privacy mode** permits loopback Strata + WanGP + offline speech/assets while blocking cloud providers and Telegram traffic. When opt-in Telegram remote control is enabled, Telegram messages, replies, exported media, diffs, action summaries, and approval details transit Telegram servers (`api.telegram.org`) to your paired private chat.

## License & Attribution

- **JOY Media** is released under the [MIT License](LICENSE).
- See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled fonts (Inter, Vazirmatn, Noto Sans/Naskh Arabic — SIL OFL-1.1), Mediabunny (MPL-2.0), gl-transitions (MIT), `playwright-core` & `@agentclientprotocol/sdk` (Apache-2.0), adapted OpenFilm runtime modules (MIT, commit `da6c2f0`), adapted Hermes Agent patterns (MIT), adapted Google Creative Lab GemJam patterns (Apache-2.0), OpenCut timeline ruler mathematical reference (MIT), optional user-hosted Strata (MIT) & WanGP (WanGP Community License 2.0 nominative disclosure — zero code/weights bundled), MIT Persian Chatterbox provenance, and launch video soundtrack attribution (Sascha Ende, `ende.app`, CC BY 4.0).
- Additional docs: [Release Notes (v1.2.5)](RELEASE_NOTES_v1.2.5.md) · [Release Notes (v1.2.3)](RELEASE_NOTES_v1.2.3.md) · [User Guide (v1.2.3)](docs/USER-GUIDE-v1.2.3.md) · [Release Notes (v1.2.2)](RELEASE_NOTES_v1.2.2.md) · [Release Notes (v1.2.1)](RELEASE_NOTES_v1.2.1.md) · [Release Notes (v1.2.0)](RELEASE_NOTES_v1.2.0.md) · [Developer Guide](docs/DEVELOPMENT.md) · [joyst.ir](https://joyst.ir)
