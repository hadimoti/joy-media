# ![JOY Media](docs/images/v1.1.2/github/editorial-cover.webp)

**A local-first Windows desktop editor, headless CLI, and MCP studio for graphic, motion, and 3D design.** Layer artwork, video, bilingual typography, and rigged 3D scenes on a rational microsecond timeline — with no account and no cloud upload.

[![Windows downloads](docs/images/v1.1.2/github/windows-downloads.png)](https://github.com/hadimoti/joy-media/releases/tag/v1.1.4)
[![Designer guide](docs/images/v1.1.2/github/designer-guide.png)](docs/USER-GUIDE-v1.1.4.md)
[![Release notes](docs/images/v1.1.2/github/release-notes.png)](RELEASE_NOTES_v1.1.4.md)
[![MIT License](docs/images/v1.1.2/github/mit-license.png)](LICENSE)

## What changed in v1.1.4

- **Native `.joyproj` folders and precision timeline.** Self-contained WAL SQLite project folders shared across Desktop and CLI, legacy v1.1.2 migration with rollback, rational microsecond editing (ripple, roll, slip, slide, A/V sync locks, markers, compound clips), and FCPXML / OTIO / EDL interchange.
- **Editable 3D scenes and MIT rigged humanoids.** Multi-primitive GLB intake, offline PNG-to-3D extrusion, two procedural 18-bone MIT humanoid actors (`humanoid-stylized-neutral`, `humanoid-mannequin-articulated`) with facial/breathing morph targets and five skeletal takes, plus occurrence-aware 3D + HTML card compositing.
- **Fast zero-poll filmmaking (`joy-film-craft`).** Fused `scene.importAndPlace`, synchronous `render workprint` (`<= 6 s` MP4 + contact sheet + seam frames + text crops + `audioPeakDb` in one call), decode-verified `render master`, and bilingual English/Persian RTL caption shaping.
- **9-tool stdio MCP & Agent Kit.** Connect Codex, Claude Code, or Cursor directly to `joy-media mcp` using the bundled skills or the standalone [`hadimoti/joy-media-agent-kit`](https://github.com/hadimoti/joy-media-agent-kit) repository.

Core editing, 3D rendering, and MP4 encoding run locally without a JOY account or AI model. Local speech requires opt-in Python and model setup. Optional Joy Code requests go directly to the AI provider you configure, using your own key or plan. [Release notes and limits](RELEASE_NOTES_v1.1.4.md) · [Windows, terminal, and Agent Kit guide](docs/USER-GUIDE-v1.1.4.md) · [joyst.ir](https://joyst.ir)

## From type and 3D on a canvas to a finished MP4

[![JOY Media v1.1.4 Studio showing a logo reveal in the Program Monitor, multi-track Timeline clips, Inspector transform controls, and the Joy Code sidebar.](docs/images/v1.1.4/studio.webp)](docs/images/v1.1.4/studio.webp)

1. **Build the frame.** Choose a canvas format, bring in video, artwork, `.glb` props, or a built-in rigged 3D actor, and stack elements across tracks.
2. **Shape the type, look, and lighting.** Position titles and 3D cameras in the Monitor, apply Living Looks or `.cube` LUTs, and refine bilingual English/Persian RTL captions.
3. **Verify and cut.** Scrub keyframes on the rational timeline or run a synchronous `render workprint` contact sheet check from Joy Code or the CLI.
4. **Export the master.** Select **Export MP4** (or `joy-media render master`) to encode and decode-verify the final H.264/AAC MP4 on your PC.

[![Frame from the Form & Time MP4 showing Persian and English titles beside gold rings on a dark grid.](docs/images/v1.1.4/rendered-frame.webp)](docs/images/v1.1.4/rendered-frame.webp)

[Projects workspace](docs/images/v1.1.4/projects.webp) · [3D Scene panel](docs/images/v1.1.4/3d-scene.webp) · [Typography panel](docs/images/v1.1.4/typography.webp) · [Color & Enhance panel](docs/images/v1.1.4/color.webp) · [Joy Code settings](docs/images/v1.1.4/joy-code-settings.webp)

## Install on Windows

Download `joy-media-setup.exe`, the portable ZIP `joy-media-windows-x64-v1.1.4.zip`, and `SHA256SUMS.txt` from the [v1.1.4 Windows release](https://github.com/hadimoti/joy-media/releases/tag/v1.1.4) or [joyst.ir/download](https://joyst.ir/download), then verify the SHA-256 hash in PowerShell:

```powershell
Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
```

Match the hash to the installer entry in `SHA256SUMS.txt`. The Windows binaries are unsigned, so Windows SmartScreen may warn before first launch. [Installation and portable setup](docs/USER-GUIDE-v1.1.4.md#install-and-check-the-download)

## Agent Kit, help, and contributor setup

- [v1.1.4 Windows, terminal, and Agent Kit guide](docs/USER-GUIDE-v1.1.4.md) · [v1.1.4 release notes](RELEASE_NOTES_v1.1.4.md)
- [JOY Media Agent Kit (`hadimoti/joy-media-agent-kit`)](https://github.com/hadimoti/joy-media-agent-kit) — skills + 9-tool MCP config for Codex, Claude Code, and Cursor
- [v1.1.2 designer walkthroughs](docs/USER-GUIDE-v1.1.2.md) · [v1.1.2 release notes](RELEASE_NOTES_v1.1.2.md)
- [Developer and contributor guide](docs/DEVELOPMENT.md) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [MIT License](LICENSE)

JOY Media is built with Electron, React, PixiJS, and Three.js and released under the MIT License.
