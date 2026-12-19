# JOY Media v1.2.1 · Windows, Terminal, ACP & MCP Guide

Edit locally on Windows x64 (or build from source on macOS Desktop / Linux CLI) without a JOY account or cloud upload. Use Desktop to cut on the multi-track timeline, attach Point-to-Agent canvas regions or connect any of 36 local ACP coding harnesses inside Joy Code (including live streaming and the floating Qwen model + Thinking effort flyout), render offline `openfilm-0.1` HTML scenes and 3D actors, or script headless exports via the bundled `joy-media` CLI and 9-tool `joy-media mcp` stdio server. [Release notes and capability limits](../RELEASE_NOTES_v1.2.1.md)

## Install and verify the download

1. Download `joy-media-setup.exe` (installer) or `joy-media-windows-x64-v1.2.1.zip` (portable ZIP) along with `SHA256SUMS.txt` from the [v1.2.1 Windows x64 release](https://github.com/hadimoti/joy-media/releases/tag/v1.2.1) or [joyst.ir/download](https://joyst.ir/download).
2. Verify the SHA-256 digest in PowerShell before launching:

   ```powershell
   Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
   Get-FileHash .\joy-media-windows-x64-v1.2.1.zip -Algorithm SHA256
   ```

   Compare `Hash` against the matching line in `SHA256SUMS.txt`.

3. Run `joy-media-setup.exe` to install or upgrade in-place under `%LOCALAPPDATA%\Programs\JOY Media`, create Desktop and Start Menu shortcuts, and add `bin\` (`joy-media` and `joy`) to your user `PATH`. Upgrading preserves `%APPDATA%\@joy-media` and `Documents\JOY Projects`. _(Binaries are unsigned, so Windows SmartScreen may warn before first launch.)_
4. For portable use without installing, extract `joy-media-windows-x64-v1.2.1.zip` and run `joy-media-win32-x64\joy-media.exe` (GUI) or `joy-media-win32-x64\bin\joy-media.cmd` (CLI).
5. Open a new terminal and verify:

   ```powershell
   joy-media --version
   joy-media doctor
   ```

## Native `.joyproj` projects across Desktop and CLI

Desktop and CLI share native `.joyproj` project folders (`Documents\JOY Projects` by default, or authorized parent catalog folders) with WAL SQLite revision safety:

```powershell
joy-media project list --native --format json
$created = joy-media project create "Studio Promo" --native --width 1920 --height 1080 --format json | ConvertFrom-Json
$projectId = $created.result.projectId
$revision  = $created.result.revision
```

## Joy Code: Model + Thinking Effort Flyout, Branching & 36 ACP Harnesses

- **Point-to-Agent canvas selection:** Drag over any visual area on the Program Monitor (or select timeline clips/ranges) to attach numbered `[1]`, `[2]` pills containing normalized bounds, exact microsecond timestamps, and frame thumbnails directly to your Joy Code prompt.
- **Floating Model & Thinking Effort drawer (Qwen):** Click the model selector in the Joy Code composer to pick `Qwen4-Max`, `Qwen3.8-Max`, or `Qwen3.8-Flash` (discovered via live `qwen --list-models`), hover/open the side **Thinking effort** flyout (`Off`, `Low`, `Medium`, `High`) to forward `--reasoning-effort` or `--thinking disabled`, or jump straight to **Manage providers**.
- **Completed turn footer (`Copy`, `Branch`, timestamp):** Every completed assistant report includes one-click **Copy**, **Branch** (forks a persisted session from that message), and a live relative timestamp (`just now`, `5m ago`, …).
- **Live MCP & Interactive Approval:** Open **Joy Code -> Settings -> AI Models -> External Coding Agents (ACP)** to auto-detect installed local CLIs with searchable model pickers. Connected harnesses stream tokens/tool updates live, support Stop (`■`) cancellation, and request interactive approval for `joy_edit` operations including `importMedia`, `setCompositionDuration`, and `addTrack`.

## Typography, Program Monitor & 3D Scene Workflow

- **Multi-line titles & independent splits:** Press `Enter` for multi-line titles or rely on box-width wrapping with exact sub-pixel centering across styled spans. Use **Split at playhead** to clone an independent text object so edits never leak across the cut.
- **Editable `Highlight Word` & clip-bound fades:** Edit styled spans directly inside the Inspector; `Fade In` and `Fade Out` opacity keyframes stay bound to the clip's own duration.
- **Transport, posters & GLB hierarchy:** Use the primary Play/Pause (`▶`/`⏸`) button (`Space`/`K`) on the Program Monitor, hold `V1` video frames smoothly while refining text overlays, browse flush edge-to-edge Create Hub grids (`Media`, `Templates`, `Text`, `Voices`) with `.joyproj`-relative video posters, and inspect the full GLB node hierarchy inside **3D Scene → Outliner**.

## Freeform `openfilm-0.1` HTML Scenes & 4K ProRes 4444 Interchange

- Author deterministic HTML scenes implementing `window.film.frame(t)` under JOY Media's offline CSP. Any manual tweaks made in the editor persist as non-destructive `domOverrides` re-applied after each frame render.
- Export up to **4K UHD** H.264/AAC MP4 or exchange timelines with Premiere Pro, DaVinci Resolve, Final Cut Pro, and CapCut (XMEML, FCPXML, OTIO, CapCut) with automatic ProRes 4444 alpha baking for dynamic HTML and 3D clips.

## Fast 3D scenes, rigged humanoids, and zero-poll workprints

Place built-in MIT rigged humanoid actors (`humanoid-stylized-neutral` or `humanoid-mannequin-articulated`) or multi-primitive `.glb` assets with camera, 3-point lighting, and skeletal animation in one revision-checked commit, then verify synchronously with a workprint before rendering the master MP4:

```powershell
# 1. Inspect project and available 3D presets / looks / transitions
joy-media capabilities list --format json

# 2. Prepare and apply a fused 3D actor or GLB placement
$planPath = Join-Path $PWD.Path "place-actor.json"
$plan = joy-media edit prepare scene.importAndPlace --params '{"presetId":"humanoid-stylized-neutral","clipName":"talk-gesture","cameraPreset":"medium-two-shot","lightingPreset":"studio-three-point","startUs":0,"durationUs":4000000}' --project $projectId --expected-revision $revision --format json | Out-String
[IO.File]::WriteAllText($planPath, $plan, [Text.UTF8Encoding]::new($false))
$applied = joy-media edit apply --input $planPath --project $projectId --expected-revision $revision --apply --format json | ConvertFrom-Json
$revision = $applied.result.receipt.resultingRevision

# 3. Render a synchronous <= 6 s workprint + contact sheet + audio peak check (zero status polls)
joy-media render workprint --project $projectId --expected-revision $revision --start 0 --duration 4 --output .\workprint.mp4 --format json

# 4. Encode and decode-verify the master MP4
joy-media render master --project $projectId --expected-revision $revision --output .\master.mp4 --idempotency-key "master-$projectId" --format json
joy-media verify export .\master.mp4 --format json
```

## Connect External Agents via MCP (`joy-media mcp`)

JOY Media v1.2.1 ships a local 9-tool stdio MCP server (`joy-media mcp`) and portable skills (`joy-media-desktop`, `joy-media-cli`, `joy-film-craft`):

```powershell
# Example: register JOY Media MCP in Codex CLI
codex mcp add joy-media -- joy-media mcp
```

All MCP, ACP, and CLI edits run locally against your `.joyproj` folders with revision checks and atomic Undo support.
