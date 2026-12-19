<p align="center">
  <a href="https://joyst.ir">
    <img src="docs/images/v1.2.0/video-poster.webp" alt="JOY Media v1.2.0 — Local-First Video Studio & Agentic NLE" width="100%" />
  </a>
</p>

<h1 align="center">JOY Media v1.2.1</h1>

<p align="center">
  <strong>Local-first desktop video editor, headless CLI, and agentic MCP studio.</strong><br/>
  Transactional SQLite NLE · Native Persian RTL · Point-to-Agent · 36 Local ACP Coding Harnesses · 4K UHD &amp; ProRes 4444
</p>

<p align="center">
  <a href="https://joyst.ir"><strong>Watch Launch Film on joyst.ir</strong></a> ·
  <a href="https://github.com/hadimoti/joy-media/releases/tag/v1.2.1"><strong>Download v1.2.1 (Windows)</strong></a> ·
  <a href="RELEASE_NOTES_v1.2.1.md"><strong>Release Notes</strong></a> ·
  <a href="https://joyst.ir/fa"><strong>نسخه فارسی</strong></a> ·
  <a href="LICENSE"><strong>MIT License</strong></a>
</p>

---

[![JOY Media v1.2.0 Obsidian workspace showing Create Media panel, 16:9 Program Monitor, Inspector accordions, Joy Code sidebar, and 5-color uniform multi-track timeline.](docs/images/v1.2.0/hero.webp)](docs/images/v1.2.0/hero.webp)

## What's New in v1.2.1

- **Joy Code Floating Model + Thinking Effort Flyout & Turn Footer.** Live ACP token/tool streaming with Stop (`■`) cancellation, floating Qwen model (`Qwen4-Max`, `Qwen3.8-Max`, `Qwen3.8-Flash`) + side **Thinking effort** flyout (`Off`/`Low`/`Medium`/`High`) + `Manage providers`, pinned bottom spinner & floating JOY activity badge, and completed assistant report footers with `Copy`, `Branch` (persisted fork), and live relative timestamps.
- **Interactive Live MCP & `.joyproj` Confinement.** Packaged `joy-media-live` re-binds cleanly after `loadURL`, supports interactive `joy_edit` approval (`importMedia`, `setCompositionDuration`, `addTrack`) and full `joy_project_inspect` text/style/duration introspection, and opens authorized `.joyproj` catalog roots.
- **Multi-Span Typography & Canvas 2D Precision.** Explicit `\n` + box-width word wrapping, exact sub-pixel multi-span horizontal centering, independent `visualObjectId` cloning on `Split at playhead`, editable `Highlight Word` styled spans, and clip-bound `Fade In`/`Fade Out` opacity keyframes.
- **Program Monitor, Create Hub & 3D Scene Polish.** Primary Play/Pause (`▶`/`⏸`) transport button (`Space`/`K`), `V1` frame-hold across text edits, cross-track waveform retention, Timeline Fit-to-width & live Audio Mixer popover, `.joyproj`-relative video posters & hover previews, flush edge-to-edge Create Hub grids with zero sub-tab scrollbars, and full GLB hierarchy in `3D Scene` Outliner.

## Highlights from v1.2.0

- **36 Local Coding Harnesses via ACP (`Local Coding Harnesses`).** Run your own local coding CLI — **Claude Code, Codex, Grok Build, Qwen Code, Kimi, MiniMax mcode, OpenCode, ZCode (GLM), DeepSeek Harness, Kilo, Cursor, Gemini CLI, Google Antigravity**, and 23 more — directly inside Joy Code over stdio ACP, auto-wired to JOY Media's Live-Editor MCP bridge with **Staged Approval** and fail-closed spend gates.
- **Point-to-Agent Spatial & Temporal Context.** Drag a region box directly on the Program Monitor (`[1]`, `[2]`, …) or select timeline clips/ranges to attach visual thumbnail context pills with exact microsecond timestamps and normalized coordinates to Joy Code.
- **Freeform `openfilm-0.1` HTML Scenes & Non-Destructive `domOverrides`.** Author deterministic `window.film.frame(t)` HTML scenes under a strict offline CSP alongside JOY's existing templates; manual edits persist as `domOverrides` re-applied after every frame so agent rewrites never wipe your tweaks.
- **Parallel Chromium Scene Pool & 4K ProRes 4444 NLE Interchange.** Bounded parallel Chromium page pool with Windows commit-memory guards and NVENC stall fallback, plus automatic ProRes 4444 alpha MOV baking for XMEML, FCPXML, and CapCut exports.
- **Skill-Bundled Extensions & Catalog Modal.** Sandboxed plugins ship `skills/<name>/SKILL.md` + `agentAbout` directly into Joy Code with Safe Mode isolation.
- **Obsidian Workspace & Live QA Polish.** Uniform 62px multi-color tracks (circular track color labels recoloring clips & canvas waveforms), instant decoded video card thumbnails with single-slot hover-to-play preview, accurate Fit-to-Width (`Shift+Z`), full-width Studio Audio Mixer console, Contextual Pause & Steering in Joy Code, and Personal AI Media Providers (Runway & Kling Chrome OAuth 2.1 + PKCE in your local OS-encrypted vault).

---

## Visual Tour

<table>
  <tr>
    <td width="50%">
      <a href="docs/images/v1.2.0/point-to-agent.webp">
        <img src="docs/images/v1.2.0/point-to-agent.webp" alt="Point-to-Agent spatial box [1] attached as a context pill in Joy Code" />
      </a>
      <br/><strong>Point-to-Agent Spatial Context</strong> — Select any region on the Program Monitor to attach numbered <code>[1]</code> frame pills to Joy Code.
    </td>
    <td width="50%">
      <a href="docs/images/v1.2.0/acp-harnesses.webp">
        <img src="docs/images/v1.2.0/acp-harnesses.webp" alt="36 Local Coding Harnesses (ACP) inside Joy Code Settings" />
      </a>
      <br/><strong>36 Local ACP Coding Harnesses</strong> — Auto-detected CLIs with per-harness model selectors, Live-Editor MCP, and staged write approval.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <a href="docs/images/v1.2.0/audio-mixer.webp">
        <img src="docs/images/v1.2.0/audio-mixer.webp" alt="Full-Width Studio Audio Mixer Console with Master Bus Limiter and per-track faders" />
      </a>
      <br/><strong>Full-Width Studio Audio Mixer</strong> — Master bus gain/pan/limiter, LUFS normalization, and per-track mute, solo, gain, and pan strips.
    </td>
    <td width="50%">
      <a href="docs/images/v1.2.0/personal-ai.webp">
        <img src="docs/images/v1.2.0/personal-ai.webp" alt="Runway and Kling Personal AI accounts in Unified Settings" />
      </a>
      <br/><strong>Personal AI Media (Runway &amp; Kling)</strong> — Chrome OAuth 2.1 + PKCE stored in OS-encrypted local vault with explicit spend approval.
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

Download `joy-media-setup.exe` or portable `joy-media-windows-x64-v1.2.1.zip` and `SHA256SUMS.txt` from [GitHub Releases (`v1.2.1`)](https://github.com/hadimoti/joy-media/releases/tag/v1.2.1) or [joyst.ir/download](https://joyst.ir/download), then verify the checksum in PowerShell:

```powershell
Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
```

Match the output against `SHA256SUMS.txt`. The Windows installer adds Desktop & Start Menu shortcuts and places `joy` / `joy-media` on your `PATH`. _(Binaries are currently unsigned, so Windows SmartScreen may warn before first launch.)_

### macOS Desktop & Linux CLI (Build from Source)

JOY Media targets **Windows + macOS** for the Electron desktop studio and **Linux** for the headless CLI & MCP server.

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
joy-media inspect --project ./MyFilm.joyproj --json
joy-media render master --project ./MyFilm.joyproj --out output.mp4
joy-media mcp --project ./MyFilm.joyproj
```

---

## Architecture & Privacy

- **100% Local-First.** Core editing, 3D scenes, GPU effects, HTML scenes, and 4K MP4/ProRes encoding run completely offline with zero JOY server, zero account wall, and zero telemetry.
- **Portable `.joyproj` Folders.** Transactional WAL SQLite project heads with CAS revision guards and atomic Undo shared across Desktop and CLI.
- **Bring Your Own AI.** Optional API keys and OAuth tokens are encrypted locally via Windows DPAPI / OS secure storage and sent directly to the provider or local CLI harness you choose.

## License & Attribution

- **JOY Media** is released under the [MIT License](LICENSE).
- See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled fonts (Inter, Vazirmatn, Noto Sans/Naskh Arabic — SIL OFL-1.1), Mediabunny (MPL-2.0), gl-transitions (MIT), `playwright-core` & `@agentclientprotocol/sdk` (Apache-2.0), adapted OpenFilm runtime modules (MIT, commit `da6c2f0`), and launch video soundtrack attribution (Sascha Ende, `ende.app`, CC BY 4.0).
- Additional docs: [Release Notes (v1.2.1)](RELEASE_NOTES_v1.2.1.md) · [User Guide (v1.2.1)](docs/USER-GUIDE-v1.2.1.md) · [Release Notes (v1.2.0)](RELEASE_NOTES_v1.2.0.md) · [Developer Guide](docs/DEVELOPMENT.md) · [joyst.ir](https://joyst.ir)
