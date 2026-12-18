# JOY Media v1.2.0 · Windows, Terminal, ACP & MCP Guide

Edit locally on Windows x64 (or build from source on macOS Desktop / Linux CLI) without a JOY account or cloud upload. Use Desktop to cut on the multi-track timeline, attach Point-to-Agent canvas regions or connect any of 36 local ACP coding harnesses inside Joy Code, render offline `openfilm-0.1` HTML scenes and 3D actors, or script headless exports via the bundled `joy-media` CLI and 9-tool `joy-media mcp` stdio server. [Release notes and capability limits](../RELEASE_NOTES_v1.2.0.md)

## Install and verify the download

1. Download `joy-media-setup.exe` (installer) or `joy-media-windows-x64-v1.2.0.zip` (portable ZIP) along with `SHA256SUMS.txt` from the [v1.2.0 Windows x64 release](https://github.com/hadimoti/joy-media/releases/tag/v1.2.0) or [joyst.ir/download](https://joyst.ir/download).
2. Verify the SHA-256 digest in PowerShell before launching:

   ```powershell
   Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
   Get-FileHash .\joy-media-windows-x64-v1.2.0.zip -Algorithm SHA256
   ```

   Compare `Hash` against the matching line in `SHA256SUMS.txt`.

3. Run `joy-media-setup.exe` to install or upgrade in-place under `%LOCALAPPDATA%\Programs\JOY Media`, create Desktop and Start Menu shortcuts, and add `bin\` (`joy-media` and `joy`) to your user `PATH`. Upgrading preserves `%APPDATA%\@joy-media` and `Documents\JOY Projects`. _(Binaries are unsigned, so Windows SmartScreen may warn before first launch.)_
4. For portable use without installing, extract `joy-media-windows-x64-v1.2.0.zip` and run `joy-media-win32-x64\joy-media.exe` (GUI) or `joy-media-win32-x64\bin\joy-media.cmd` (CLI).
5. Open a new terminal and verify:

   ```powershell
   joy-media --version
   joy-media doctor
   ```

## Native `.joyproj` projects across Desktop and CLI

Desktop and CLI share native `.joyproj` project folders (`Documents\JOY Projects` by default) with WAL SQLite revision safety:

```powershell
joy-media project list --native --format json
$created = joy-media project create "Studio Promo" --native --width 1920 --height 1080 --format json | ConvertFrom-Json
$projectId = $created.result.projectId
$revision  = $created.result.revision
```

## Point-to-Agent & 36 Local ACP Coding Harnesses

- **Point-to-Agent canvas selection:** In Desktop, activate the region selector on the Program Monitor and drag over any visual area (or select timeline clips/ranges) to attach numbered `[1]`, `[2]` pills containing normalized bounds, exact microsecond timestamps, and frame thumbnails directly to your Joy Code prompt.
- **Local Coding Harnesses (ACP):** Open **Joy Code -> Settings -> AI Models -> External Coding Agents (ACP)** to auto-detect installed local CLIs (`claude`, `codex`, `grok`, `qwen`, `kimi`, `mcode`, `agy`, `gemini`, `opencode`, `zcode`, `dsh`, `kilo`, `cursor-agent`, and 23 more). Select **Use** on any authenticated harness to route Joy Code through it with JOY Media's Live-Editor MCP bridge and **Staged Approval** enabled by default.
- **Contextual Pause & Steering:** Click **Pause** during an active Joy Code run to inspect progress, add steering instructions, or click **Resume** with empty input to continue cleanly.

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

JOY Media v1.2.0 ships a local 9-tool stdio MCP server (`joy-media mcp`) and portable skills (`joy-media-desktop`, `joy-media-cli`, `joy-film-craft`):

```powershell
# Example: register JOY Media MCP in Codex CLI
codex mcp add joy-media -- joy-media mcp
```

All MCP, ACP, and CLI edits run locally against your `.joyproj` folders with revision checks and atomic Undo support.
