# JOY Media v1.2.2 · Windows, Terminal, ACP & MCP Guide

Edit locally on Windows x64 (or build from source on macOS Desktop / Linux CLI) without a JOY account or cloud upload. Use Desktop to cut on the multi-track timeline, attach Point-to-Agent canvas regions, run scoped EN/FA Joy Code creative skills or connect any of 36 local ACP coding harnesses, optionally enable desktop-hosted Telegram remote control (`/rc`) for shared conversations, timeline editing, and authorized `/workspace` coding controls, render offline `openfilm-0.1` HTML scenes and 3D actors, or script headless exports via the bundled `joy-media` CLI and 11-tool `joy-media mcp` stdio server. [Release notes and capability limits](../RELEASE_NOTES_v1.2.2.md)

## Install and verify the download

1. Download `joy-media-setup.exe` (installer) or `joy-media-windows-x64-v1.2.2.zip` (portable ZIP) along with `SHA256SUMS.txt` from the [v1.2.2 Windows x64 release](https://github.com/hadimoti/joy-media/releases/tag/v1.2.2) or [joyst.ir/download](https://joyst.ir/download).
2. Verify the SHA-256 digest in PowerShell before launching:

   ```powershell
   Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
   Get-FileHash .\joy-media-windows-x64-v1.2.2.zip -Algorithm SHA256
   ```

   Compare `Hash` against the matching line in the `v1.2.2` `SHA256SUMS.txt`.

3. Run `joy-media-setup.exe` to install or upgrade in-place under `%LOCALAPPDATA%\Programs\JOY Media`, create Desktop and Start Menu shortcuts, and add `bin\` (`joy-media` and `joy`) to your user `PATH`. Upgrading preserves `%APPDATA%\@joy-media` and `Documents\JOY Projects`. _(Binaries are unsigned, so Windows SmartScreen may warn before first launch.)_
4. For portable use without installing, extract `joy-media-windows-x64-v1.2.2.zip` and run `joy-media-win32-x64\joy-media.exe` (GUI) or `joy-media-win32-x64\bin\joy-media.cmd` (CLI).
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

## Joy Code: Scoped Creative Skills, 36 ACP Harnesses & Optional Telegram Continuity

- **Point-to-Agent canvas selection:** Drag over any visual area on the Program Monitor (or select timeline clips/ranges) to attach numbered `[1]`, `[2]` pills containing normalized bounds, exact microsecond timestamps, and frame thumbnails directly to your Joy Code prompt.
- **Deterministic creative skill routing & read-only QC:** Joy Code routes English and Persian editing prompts to scoped operation sets enforced by the host. Pure inspection prompts (such as audio or export quality checks, or prompts that explicitly forbid edits) remain strictly read-only with zero mutation tools exposed, and trims enforce explicit clip targets and head/tail direction.
- **Floating Model & Thinking Effort drawer & turn footer:** Select models directly from the floating composer popover (including Qwen models and side **Thinking effort** levels `Off`, `Low`, `Medium`, `High`), cancel live ACP streams with Stop (`■`), and use `Copy` or `Branch` from completed assistant turn footers.
- **36 Local ACP Harnesses:** Open **Joy Code -> Settings -> AI Models -> External Coding Agents (ACP)** to auto-detect installed local CLIs with searchable model pickers and interactive approval for `joy_edit` operations.
- **Optional Desktop-Hosted Telegram Remote Control (`/rc`, Off by Default):** Open **Joy Code -> Settings -> Telegram** on Desktop to connect your own dedicated BotFather token (stored in OS-encrypted local storage with no plaintext fallback) and pair one private 1:1 Telegram account via a 5-minute single-use deep link with desktop `XXX-XXX` confirmation. Share a conversation from Desktop with `/rc` (revoke with `/rc off`, `/detach`, or Disconnect), select it in Telegram with `/sessions` if needed, and optionally authorize a project coding folder via `/workspace`. The gateway runs on desktop with zero JOY server, while Telegram traffic reaches Telegram servers (carrying your messages, replies, status, diffs, action summaries, and approval details; messages already delivered to Telegram remain outside JOY's control) and model requests reach your selected cloud or local provider or audited local ACP harness (currently **Qwen Code (`qwen`)** built-in; other local ACP harnesses without a verified zero-tool boundary fail closed on Telegram). New `/rc` shares enable remote timeline editing (legacy `replies-only` grants do not define new shares). Approval modes always start at **`/approve off`** (ask every time): **`/approve auto`** auto-applies safe timeline additions only (retaining confirmation for destructive timeline edits and all coding actions), and **`/approve all`** auto-applies session-scoped timeline edits **including destructive timeline edits** plus non-destructive coding actions while **excluding destructive coding actions** (which still require explicit approval). Because `/approve all` can immediately commit destructive timeline changes, it is scoped to the current attached session, resets automatically on `/approve off`, session switch, `/detach`, revocation, or restart, and edits/checkpoints can be previewed and reverted via `/undo`.

## Typography, Enhance Previews, Multi-Track Video & Immediate Export

- **Safe-margin Persian RTL & multi-line titles:** First-strong-letter direction detection anchors Persian RTL titles cleanly inside safe margins with `U+200C` (ZWNJ) preserved across Desktop, Joy Code, and CLI. Use **Split at playhead** to clone an independent text object so edits never leak across the cut.
- **Rebuilt Enhance Previews & Live Looks:** Preview 37 GPU effects, 38 animated GL transition strips, and live clip/output Looks with intensity, bypass, and instant before/after compare.
- **Multi-track z-order & immediate MP4 export:** Higher video tracks (`V2` over `V1`, including nested compound clips) composite consistently in both the live Program Monitor and MP4 exports. Settled save/revision reconciliation lets you click **Start MP4 export** immediately after editing without reopening the project.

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

JOY Media v1.2.2 ships a local 11-tool stdio MCP server (`joy-media mcp`) — adding `joy_scene_write_html` and `joy_scene_inspect_frame` alongside project open/inspect, target discovery, CAS-guarded edit/undo, render, cancel, and operation listing — plus portable skills (`joy-media-desktop`, `joy-media-cli`, `joy-film-craft`, `joy-media-assets`):

```powershell
# Example: register JOY Media MCP in Codex CLI
codex mcp add joy-media -- joy-media mcp
```

All MCP, ACP, and CLI edits run locally against your `.joyproj` folders with revision checks and atomic Undo support.
