<p align="center">
  <a href="https://joyst.ir">
    <img src="docs/images/v1.2.0/video-poster.webp" alt="JOY Media — Local-First Video Studio & Agentic NLE" width="100%" />
  </a>
</p>

<h1 align="center">JOY Media v1.2.2</h1>

<p align="center">
  <strong>Local-first desktop video editor, headless CLI, and agentic MCP studio.</strong><br/>
  Transactional SQLite NLE · Native Persian RTL · Scoped Joy Code Skills · 36 Local ACP Coding Harnesses · 4K UHD &amp; ProRes 4444
</p>

<p align="center">
  <a href="https://joyst.ir"><strong>Watch Launch Film on joyst.ir</strong></a> ·
  <a href="https://github.com/hadimoti/joy-media/releases/tag/v1.2.2"><strong>Download v1.2.2 (Windows)</strong></a> ·
  <a href="RELEASE_NOTES_v1.2.2.md"><strong>Release Notes</strong></a> ·
  <a href="https://joyst.ir/fa"><strong>نسخه فارسی</strong></a> ·
  <a href="LICENSE"><strong>MIT License</strong></a>
</p>

---

[![JOY Media Obsidian workspace showing Create Media panel, 16:9 Program Monitor, Inspector accordions, Joy Code sidebar, and 5-color uniform multi-track timeline.](docs/images/v1.2.0/hero.webp)](docs/images/v1.2.0/hero.webp)

## What's New in v1.2.2

- **Deterministic Joy Code Creative Skill Router & Read-Only QC Isolation.** Zero-LLM EN/FA skill routing with host-enforced `allowedOperationKinds`, bounded 4K/8K small-model context budgeting, strict read-only QC inspection (zero mutation/repair tools exposed on pure inspection or negated edit prompts), exact clip-target and trim-direction validation, and a local-only checkpointed coding loop.
- **Optional Desktop-Hosted Telegram Remote Control (`/rc`).** Off by default with zero startup network traffic. Desktop users can opt in with their own BotFather token stored in the OS-encrypted local vault, pair one private Telegram account via a single-use `XXX-XXX` deep link, share a session via `/rc` (and select with `/sessions`, `/detach`, or revoke anytime), and run remote Joy Code conversations, timeline editing, and authorized `/workspace` coding controls over supported providers or audited ACP harnesses (currently Qwen Code; other local ACP harnesses fail closed). When enabled, Telegram messages, replies, diffs, action summaries, and approval details travel through Telegram servers, while model requests go directly to your selected cloud or local provider. Approval modes start at `/approve off` (ask every time), with `/approve auto` (safe timeline additions only; destructive edits and coding actions ask) and session-scoped `/approve all` (auto-applies timeline edits including destructive timeline edits and non-destructive coding actions until `/approve off`, switch, detach, or restart; use `/undo` to roll back; destructive coding actions still require approval).
- **Rebuilt Enhance Previews & Live Looks.** Refreshed photographic previews across 37 GPU effects, 38 animated GL transition strips, and live clip/output color Looks with intensity, bypass, and instant before/after compare, plus 3D thumbnail rendering and synchronized preview playback.
- **Persian RTL Anchoring, Multi-Track Video Z-Order & Immediate Export.** First-strong-letter direction detection anchors Persian RTL titles cleanly inside safe margins with `U+200C` (ZWNJ) preserved across Desktop, Joy Code, and CLI; higher video tracks (`V2` over `V1`, including nested compounds) composite identically in Program Monitor and MP4 export; and settled save/revision checks allow immediate MP4 export after live edits without cold reopen.
- **11-Tool Local Stdio MCP & Truthful Bilingual Site Builds.** `joy-media mcp` ships 11 stdio tools including `joy_scene_write_html` and `joy_scene_inspect_frame`; `apps/site` dynamically targets `v1.2.2` across English and Persian RTL (`/fa`) with fail-closed checksum guards and intact historical release records.

## Highlights from v1.2.0 – v1.2.1

- **36 Local Coding Harnesses via ACP (`Local Coding Harnesses`).** Run your own local coding CLI — **Claude Code, Codex, Grok Build, Qwen Code, Kimi, MiniMax mcode, OpenCode, ZCode (GLM), DeepSeek Harness, Kilo, Cursor, Gemini CLI, Google Antigravity**, and 23 more — directly inside Joy Code over stdio ACP with live token/tool streaming, Stop (`■`) cancellation, floating model + **Thinking effort** flyout, turn footers (`Copy`, `Branch`), and **Staged Approval**.
- **Point-to-Agent Spatial & Temporal Context.** Drag a region box directly on the Program Monitor (`[1]`, `[2]`, …) or select timeline clips/ranges to attach visual thumbnail context pills with exact microsecond timestamps and normalized coordinates to Joy Code.
- **Freeform `openfilm-0.1` HTML Scenes & Non-Destructive `domOverrides`.** Author deterministic `window.film.frame(t)` HTML scenes under a strict offline CSP alongside JOY's existing templates; manual edits persist as `domOverrides` re-applied after every frame so agent rewrites never wipe your tweaks.
- **Parallel Chromium Scene Pool & 4K ProRes 4444 NLE Interchange.** Bounded parallel Chromium page pool with Windows commit-memory guards and NVENC stall fallback, plus automatic ProRes 4444 alpha MOV baking for XMEML, FCPXML, and CapCut exports.
- **Skill-Bundled Extensions & Obsidian Workspace.** Sandboxed plugins ship `skills/<name>/SKILL.md` + `agentAbout` into Joy Code with Safe Mode isolation; uniform multi-color tracks, full-width Studio Audio Mixer with LUFS normalization, GLB `3D Scene` Outliner, and Personal AI Media Providers (Runway & Kling Chrome OAuth 2.1 + PKCE in your local OS-encrypted vault).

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

Download `joy-media-setup.exe` or portable `joy-media-windows-x64-v1.2.2.zip` and `SHA256SUMS.txt` from [GitHub Releases (`v1.2.2`)](https://github.com/hadimoti/joy-media/releases/tag/v1.2.2) or [joyst.ir/download](https://joyst.ir/download), then verify the checksum in PowerShell:

```powershell
Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
```

Match the output against the published `v1.2.2` `SHA256SUMS.txt`. The Windows installer adds Desktop & Start Menu shortcuts and places `joy` / `joy-media` on your `PATH`. _(Binaries are currently unsigned, so Windows SmartScreen may warn before first launch.)_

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
- **Bring Your Own AI & Transparent Transport.** Optional API keys, OAuth tokens, and optional personal Telegram bot tokens are encrypted locally via Windows DPAPI / OS secure storage with no plaintext fallback and zero JOY server in the loop. Model requests go directly to the cloud or local provider or local CLI harness you select; when opt-in Telegram remote control is enabled, Telegram messages, replies, diffs, action summaries, and approval details transit Telegram servers (`api.telegram.org`) to your paired private chat.

## License & Attribution

- **JOY Media** is released under the [MIT License](LICENSE).
- See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled fonts (Inter, Vazirmatn, Noto Sans/Naskh Arabic — SIL OFL-1.1), Mediabunny (MPL-2.0), gl-transitions (MIT), `playwright-core` & `@agentclientprotocol/sdk` (Apache-2.0), adapted OpenFilm runtime modules (MIT, commit `da6c2f0`), adapted Hermes Agent patterns (MIT), and launch video soundtrack attribution (Sascha Ende, `ende.app`, CC BY 4.0).
- Additional docs: [Release Notes (v1.2.2)](RELEASE_NOTES_v1.2.2.md) · [User Guide (v1.2.2)](docs/USER-GUIDE-v1.2.2.md) · [Release Notes (v1.2.1)](RELEASE_NOTES_v1.2.1.md) · [Release Notes (v1.2.0)](RELEASE_NOTES_v1.2.0.md) · [Developer Guide](docs/DEVELOPMENT.md) · [joyst.ir](https://joyst.ir)
