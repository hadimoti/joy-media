# JOY Media v1.1.4

JOY Media v1.1.4 unifies Desktop, the headless CLI, and the 9-tool stdio MCP server on native `.joyproj` project folders, rational microsecond timelines, editable offline 3D scenes with MIT rigged humanoid actors, and the zero-poll `joy-film-craft` filmmaking workflow. Core editing, 3D rendering, and MP4 encoding run locally without a JOY account or server. [Windows x64 downloads](https://github.com/hadimoti/joy-media/releases/tag/v1.1.4) · [Windows and terminal guide](docs/USER-GUIDE-v1.1.4.md) · [JOY Media Agent Kit](https://github.com/hadimoti/joy-media-agent-kit)

## Desktop and `.joyproj` persistence

- **Native `.joyproj` folders.** Projects live in self-contained folders (`Documents\JOY Projects` by default) with an authoritative WAL SQLite head, revision-checked CAS commits, idempotent command replay, Undo/Redo parity, and portable `.joyproject.json` packages. Legacy v1.1.2 projects migrate into verified `.joyproj` folders with automatic rollback on preflight faults.
- **Precision timeline and editorial tools.** Rational timebase (`1_000_000` ticks/sec), ripple/roll/slip/slide trims, linked A/V sync locks, markers, compound clips, and NLE interchange (Final Cut Pro XML, OpenTimelineIO, EDL).
- **Color, Effects, and Audio.** Shared Pixi/CPU/FFmpeg effect definitions, `.cube` 3D LUTs, scopes, all five Living Looks (including bounded offline audio-baked curves), track mixer buses with sample-peak limiting, bilingual English/Persian RTL caption shaping (preserving literal `U+200C` half-spaces), and opt-in local speech transcription/synthesis.
- **Editable 3D scenes and MIT rigged humanoids.** Multi-primitive GLB intake, offline PNG-to-3D logo/product extrusion, two clean-room MIT procedural 18-bone skinned humanoid actors (`humanoid-stylized-neutral`, `humanoid-mannequin-articulated`) with morph targets (`jawOpen`, `browUp`, `smile`, `blink`, `chestBreath`) and five procedural skeletal clips (`idle-breathe`, `talk-gesture`, `walk-in-place`, `turn-to-camera`, `hero-hold`), plus occurrence-aware 3D + HTML card composition in headless exports.

## Joy Code, CLI, and 9-tool MCP Agent Kit

- **In-app Joy Code and provider controls.** Bring your own API key (encrypted locally via Windows DPAPI), supported OAuth plan sign-in, or loopback local model. Every mutation uses revision-fenced commit safety, monotonic deadlines, pre-dispatch tool-slot reservation, and a 1-repair circuit breaker so agent runs never stall.
- **Fast 3-turn filmmaking (`joy-film-craft`).** Fused project/catalog inspection, single-commit `scene.importAndPlace` / `placePreset` (camera + 3-point lighting + skeletal take), synchronous `render workprint` (`<= 6 s`, `640x360` default, returning `workprintPath`, `contactSheetPath`, seam frames, text crops, proof frame, and `audioPeakDb` with zero status polls), and `render master` (`1920x1080` verified H.264/AAC MP4).
- **Optional supervised Sculta sidecar.** Opt-in out-of-process `joy-media asset import-sculta` runs external `sculta` behind a strict MIT license firewall with Job Object / process-group tree cleanup and imports only validated GLB bytes into the project. No GPL/AGPL code, WASM, or dependencies are bundled in JOY Media.
- **Agent Kit (`joy-media mcp`).** First-class 9-tool stdio JSON-RPC MCP server (`2025-03-26` NDJSON and `2024-11-05` Content-Length framing) plus portable skills (`joy-media-desktop`, `joy-media-cli`, `joy-film-craft`) installable into Codex, Claude Code, and Cursor via `joy-plugin bundle-install` or the standalone [`hadimoti/joy-media-agent-kit`](https://github.com/hadimoti/joy-media-agent-kit) repository.

## Capabilities and limits

| Area                         | Supported route                                                                                   | Scope and limits                                                                                                                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project folders and packages | Desktop and `joy-media project`                                                                   | `.joyproj` folders enforce single-writer revision CAS across Desktop and CLI. Portable `.joyproject.json` packages identify omitted oversized or missing originals on unpack.                              |
| 3D scenes and actors         | Desktop 3D viewport, `scene.importAndPlace`, and headless WebGL/CPU export                        | Ships 2 MIT procedural rigged humanoids, multi-primitive GLB import, and offline PNG extrusion. External `sculta` sculpting is optional and never bundled.                                                 |
| Headless MP4 and workprints  | Installed or extracted Windows x64 package (`render encode`, `render workprint`, `render master`) | Workprints cap synchronous verification to `<= 6 s` (`640x360` default). Master H.264/AAC MP4 exports decode and verify every stream before publication (up to 600 s, even dimensions, `<= 2,073,600` px). |
| Local speech                 | Desktop Captions and `worker speech`                                                              | Opt-in local Python and model files. Synthesis requires explicit speaker consent; Chatterbox Persian Expressive requires `--purpose personal-noncommercial`.                                               |
| Optional AI and MCP          | Joy Code, `joy-media agent`, and `joy-media mcp`                                                  | Provider requests use only your configured account/quotas with zero JOY Media servers. Local editing, 3D rendering, CLI scripting, and MP4 delivery require no AI model.                                   |

[Windows and terminal guide](docs/USER-GUIDE-v1.1.4.md) · [CLI machine interface](docs/architecture/cli-machine-v1.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## Download and verification (unsigned Windows x64 binaries)

Download `joy-media-setup.exe` (recommended installer) or `joy-media-windows-x64-v1.1.4.zip` (portable archive) together with `SHA256SUMS.txt` from the [v1.1.4 GitHub Release](https://github.com/hadimoti/joy-media/releases/tag/v1.1.4) or [joyst.ir/download](https://joyst.ir/download).

**Important:** The Windows x64 binaries in `v1.1.4` are **not Authenticode code-signed**. Windows SmartScreen or local execution policy may display an unknown-publisher warning. Always verify the SHA-256 hash in PowerShell before running:

```powershell
Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
```

Continue only when the output matches the exact digest published in `SHA256SUMS.txt` and `joy-media-release-manifest.json`.
