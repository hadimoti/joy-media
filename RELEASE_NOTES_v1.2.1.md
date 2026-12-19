# JOY Media v1.2.1

JOY Media v1.2.1 is a live-QA and creator-workflow polish release across Joy Code, the live `joy-media-live` MCP bridge, Canvas 2D multi-span typography, Program Monitor transport, Timeline/Audio Mixer, Create Hub layout, and the `3D Scene` Outliner. Core editing, 3D scenes, HTML scenes, and 4K encoding run 100% locally without a JOY account or server. [Windows x64 downloads](https://github.com/hadimoti/joy-media/releases/tag/v1.2.1) · [Windows & terminal guide](docs/USER-GUIDE-v1.2.1.md) · [Landing site](https://joyst.ir) · [نسخه فارسی](https://joyst.ir/fa)

## Joy Code ACP Streaming, Floating Model/Effort Drawer & Turn Footer

- **Live ACP Token & Tool Streaming with Model Forwarding and Stop (`■`) Cancellation.** External coding harnesses now stream tokens and tool updates live into Joy Code, forward the active model selection per harness, and cancel cleanly via the Stop button.
- **Floating Qwen Model & Thinking Effort Flyout Drawer.** Select `Qwen4-Max`, `Qwen3.8-Max`, or `Qwen3.8-Flash` (via live `qwen --list-models` discovery) directly from the floating composer popover, with a side **Thinking effort** flyout (`Off` / `Low` / `Medium` / `High`) forwarding `--reasoning-effort` or `--thinking disabled`, plus a **Manage providers** shortcut.
- **Completed Assistant Report Footer (`Copy`, `Branch`, Relative Time).** Completed Joy Code assistant messages display a clean footer with one-click `Copy`, `Branch` (persisted session fork at that message), and live relative timestamps (`just now`, `5m ago`, …) — with zero thumbs-up/down buttons.
- **Pinned Live Turn Indicator & Floating JOY Activity Badge.** Active turns stay pinned at the bottom of the transcript with a live spinner and a floating JOY activity badge including pause control.
- **Settings, Connections Hub & `12px` Type Floor.** Cached per-session CLI detection with full uncapped model catalogs and searchable model pickers, active-state synchronization across Settings and Composer, 29 ACP harness logos, and `12px` minimum CSS type-floor compliance.
- **Vertical 9:16 Reel & 3D Frame-1 Guidance (PR #60).** Added built-in `joy-film-craft` and first-party content skill rules for vertical 9:16 Reels, Shorts, and 3D clips (frame-1 claim & subject, bilingual EN/FA captions keeping literal `U+200C`, safe zones, motion by ~1.5s, and honest metrics).

## Live `joy-media-live` MCP Bridge & `.joyproj` Confinement

- **Post-`loadURL` Live Bridge Re-Binding.** Packaged Electron builds cleanly re-bind `joy-media-live` after `loadURL` so live sessions connect immediately without restarts.
- **Interactive `joy_edit` Approval & Rich `joy_project_inspect`.** Interactive approval cards now support `importMedia`, `setCompositionDuration`, and `addTrack`, while `joy_project_inspect` returns full text, style, and duration introspection.
- **`.joyproj` Parent-Folder Confinement.** External `.joyproj` roots under authorized parent catalog folders open and inspect cleanly while keeping traversal protection intact.

## Typography & Canvas 2D Rendering

- **Multi-Line Wrapping & Sub-Pixel Multi-Span Centering.** Explicit `\n` breaks and box-width word wrapping work reliably in the Canvas 2D renderer with exact sub-pixel horizontal centering across styled spans.
- **Independent `Split at playhead` Text Objects.** Splitting a text clip clones an independent `visualObjectId` so edits to one half never mutate the other.
- **Editable `Highlight Word` Templates & Clip-Bound Fades.** `Highlight Word` styled spans are editable directly in the Inspector, and `Fade In` / `Fade Out` opacity keyframes bind properly to clip boundaries.

## Program Monitor, Timeline, Create Hub & 3D Scene

- **Primary Play/Pause Transport Toggle & Frame Hold.** Added a prominent Play/Pause (`▶` / `⏸`) button synced with `Space`/`K`, and the Program Monitor holds the underlying `V1` video frame cleanly across text edits.
- **Cross-Track Waveforms, Fit-to-Width & Live Audio Mixer.** Moving or reordering clips across tracks preserves waveforms and previews; Timeline keeps uniform track heights with track color accents, Fit-to-width framing, and a live Audio Mixer popover.
- **`.joyproj` Video Posters, Flush Create Hub & Full GLB Outliner.** Create → Media resolves `.joyproj`-relative video posters with hover playback and hides false OPFS relink banners on valid desktop paths; all four Create sub-tabs (`Media`, `Templates`, `Text`, `Voices`) use flush edge-to-edge card grids with zero sub-tab vertical scrollbars; `3D Scene` Outliner lists the full GLB node hierarchy; project covers refresh on save; and Inspector drafts flush before switching clips.

## Capabilities and limits

| Area                             | Supported route                                                       | Scope and limits                                                                                                                                                              |
| -------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project folders and persistence  | Desktop and `joy-media project`                                       | Native `.joyproj` folders enforce single-writer WAL SQLite revision CAS across Desktop and CLI with atomic Undo/Redo and portable `.joyproject.json` packages.                |
| Local ACP coding harnesses       | Joy Code Settings -> Local Coding Harnesses                           | 36 supported local CLIs over stdio ACP/stream-JSON. Runs locally under your own CLI credentials/quotas with JOY's Live-Editor MCP bridge and Staged Approval defaults.        |
| HTML scenes & 3D rendering       | Desktop Program Monitor, `openfilm-0.1` scenes, and headless Chromium | Runs offline under strict CSP with non-destructive `domOverrides`, parallel Chromium render pool, 2 MIT procedural rigged humanoids, GLB import, and PNG-to-3D extrusion.     |
| 4K MP4, workprints & NLE exports | Desktop Export and `joy-media render`                                 | Synchronous workprints (`<= 6 s`), decoded master MP4 exports up to 4K UHD, and ProRes 4444 alpha baking for XMEML, FCPXML, OTIO, and CapCut interchange.                     |
| Platform targets                 | Windows x64 installer/ZIP, macOS Desktop (source), Linux CLI (source) | Prebuilt release binaries target Windows x64. macOS desktop and Linux headless CLI/MCP build cleanly from source (`pnpm install && pnpm build`).                              |
| Optional AI and privacy          | Joy Code, Runway/Kling Personal AI, `joy-media mcp`                   | Zero JOY account, zero JOY cloud server, zero telemetry. Credentials stay encrypted locally (Windows DPAPI / OS vault) and talk only to providers/CLIs you explicitly enable. |

[Windows & terminal guide](docs/USER-GUIDE-v1.2.1.md) · [Previous release notes (v1.2.0)](RELEASE_NOTES_v1.2.0.md) · [CLI machine interface](docs/architecture/cli-machine-v1.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## Download and verification (unsigned Windows x64 binaries)

Download `joy-media-setup.exe` (recommended installer) or `joy-media-windows-x64-v1.2.1.zip` (portable archive) together with `SHA256SUMS.txt` from the [v1.2.1 GitHub Release](https://github.com/hadimoti/joy-media/releases/tag/v1.2.1) or [joyst.ir/download](https://joyst.ir/download).

**Important:** The Windows x64 binaries in `v1.2.1` are **not Authenticode code-signed**. Windows SmartScreen or local execution policy may display an unknown-publisher warning. Always verify the SHA-256 hash in PowerShell before running:

```powershell
Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
```

Continue only when the output matches the exact digest published in `SHA256SUMS.txt` and `joy-media-release-manifest.json`.
