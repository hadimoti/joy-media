# JOY Media v1.2.3 · Windows, Terminal, Local Bridges, ACP & MCP Guide

Edit locally on Windows x64 (or build from source on macOS Desktop / Linux CLI) without a JOY account or cloud upload. Use Desktop to cut on the multi-track timeline, attach Point-to-Agent canvas regions, run scoped EN/FA Joy Code creative skills, connect your own local **Strata** LLM and **WanGP** visual generation servers, connect any of 36 local ACP coding harnesses, optionally enable desktop-hosted Telegram remote control (`/rc`), render offline `openfilm-0.1` HTML scenes and 3D actors, or script headless exports via the bundled `joy-media` CLI and `joy-media mcp` stdio server.

## Install and verify the download

1. Download `joy-media-setup.exe` (installer) or `joy-media-windows-x64-v1.2.3.zip` (portable ZIP) along with `SHA256SUMS.txt` from the release page or [joyst.ir/download](https://joyst.ir/download).
2. Verify the SHA-256 digest in PowerShell before launching:

   ```powershell
   Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
   Get-FileHash .\joy-media-windows-x64-v1.2.3.zip -Algorithm SHA256
   ```

   Compare `Hash` against the matching line in `SHA256SUMS.txt`.

3. Run `joy-media-setup.exe` to install or upgrade in-place under `%LOCALAPPDATA%\Programs\JOY Media`, create Desktop and Start Menu shortcuts, and add `bin\` (`joy-media` and `joy`) to your user `PATH`. Upgrading preserves `%APPDATA%\@joy-media` and `Documents\JOY Projects`. _(Binaries are unsigned, so Windows SmartScreen may warn before first launch.)_
4. For portable use without installing, extract `joy-media-windows-x64-v1.2.3.zip` and run `joy-media-win32-x64\joy-media.exe` (GUI) or `joy-media-win32-x64\bin\joy-media.cmd` (CLI).
5. Open a new terminal and verify:

   ```powershell
   joy-media --version
   joy-media doctor
   ```

## Local Open-Weight Model Bridges (Strata LLM + WanGP Visuals)

JOY Media `v1.2.3` can connect directly to separately installed, user-hosted **Strata** (local LLM/vision inference) and **WanGP** (local video/image generation via MCP v2.1) servers running on your workstation. Zero Strata or WanGP code, weights, or binaries are bundled inside JOY Media.

Open **`Joy Code -> Local Bridges (Strata & WanGP)…`** (or **`Ctrl+K`** -> _"Local Bridges"_) or **Settings -> Local Models & Runtimes** (also linked from **AI Models & Providers**) to configure either bridge. Non-secret bridge settings are stored locally (`joy-media.local-bridges.v1` mirrored to `~/.joy-media/local-bridges.json`), while any optional API keys or Bearer tokens are stored exclusively in OS-encrypted DPAPI storage.

### Connecting Strata (Local LLM Bridge)

1. Start your own Strata server (default OpenAI-compatible endpoint: `http://127.0.0.1:8080/v1`). Pasting `http://127.0.0.1:8080` automatically normalizes to `/v1`.
2. In the **Strata Local LLM Bridge** card, enter the server URL and an optional API key (encrypted via OS DPAPI; leave empty for keyless loopback servers).
3. Click **Test & Sync** to inspect `/health` (or `/v1/status`), `/v1/models`, and `/props`. JOY Media detects whether a model is loaded or sleeping (`--lazy`), context length, max output tokens, tool-calling support, and vision (`mmproj`) support.
4. Configure reasoning and caching behavior:
   - **Default Effort (`Off` / `Low` / `Medium` / `High`):** Maps cleanly to Strata's `reasoning_effort` field (`Off` sends `reasoning_effort: 'none'`, keeping quick probes sub-second and avoiding wasted thinking tokens).
   - **KV prefix-cache preservation:** JOY Media preserves `reasoning_content` across multi-turn tool-call continuations so Strata maintains KV prefix-cache hits mid-run.
   - **Output ceiling & timeout:** Uses the `'strata-local'` adapter ceiling (`16,384` tokens default, expandable up to `32,768` when advertised by `/v1/models`) and a configurable `600,000 ms` (10-minute) stream idle timeout so large lazy loads and CPU vision prefills complete reliably.
5. Use the 1-click **`Use as JoyCode Workhorse`** or **`Use as Quick Model`** buttons to assign Strata directly to your JoyCode agent slots.

When your loaded Strata model reports vision support, Point-to-Agent crop attachments and `joy_scene_inspect_frame` QC inspections stay 100% offline.

### Connecting WanGP (Local Visual Generation Bridge)

1. Start your own WanGP server with External MCP v2.1 enabled:
   - **WebUI + MCP preset:** `http://127.0.0.1:8000/mcp` (launched with `--mcp-webui`)
   - **Standalone MCP preset:** `http://127.0.0.1:7866/mcp` (launched with `--mcp --mcp-transport streamable-http`)
     Pasting just the root origin automatically normalizes to `/mcp`.
2. In the **WanGP Local Visual Bridge** card, choose your authentication mode:
   - **None** (default for local `127.0.0.1` servers)
   - **Bearer Key** (stored in OS-encrypted DPAPI storage)
   - **MCP OAuth 2.1** (PKCE + RFC 7591 dynamic client registration for WanGP `--mcp-auth`; automatically re-registers after WanGP restarts)
3. Click **Test & Sync Models** to discover installed video and image models/templates and current queue depth, then select optional defaults for video and image generation.
4. Open **`Create -> Generate`** in the editor dock to generate shots without leaving your timeline:
   - Supports **Video (Text-to-Video / Image-to-Video)** and **Image (Text-to-Image / Edit)**.
   - Stage optional **Start Frame**, **End Frame**, or **Reference Images** directly from your Project Library or capture the current Program Monitor frame for I2V conditioning (uploaded locally via `create_file_upload` with SHA-256 verification).
   - **0-credit local preflight:** Click **`Generate Locally (0 credits)`** to run `wangp_validate` before queuing (catches missing checkpoints or invalid resolutions upfront with no paid-credit block).
   - Live step progress, cooperative **Cancel GPU Job**, automatic SHA-256 download + `ffprobe` verification, **Reveal in Library**, and 1-click **Place on Timeline**.

### Single-GPU VRAM Handoff (`Strata <-> WanGP`)

If you run both Strata and WanGP on the same GPU (for example, a 16 GB VRAM card paired with 64–128 GB system RAM), choose how Strata yields VRAM during WanGP jobs in the Strata card's **GPU Coexistence** dropdown:

- **`Auto-unload Strata VRAM during WanGP jobs` (default, `unload-during-visual`):** Calls `POST /v1/unload?wait=1` before submitting a WanGP job so WanGP gets full GPU VRAM, then calls `POST /v1/load` when generation finishes (on high-RAM machines, the OS page cache keeps weights warm for fast reloads).
- **`Elastic VRAM` (`elastic-vram`):** Calls `POST /v1/vram` with a configurable reserve (`12,000 MiB` default) to shrink Strata's GPU allocation during visual jobs, then restores it afterward.
- **`Keep loaded` (`keep-loaded`):** Leaves Strata resident in VRAM during WanGP jobs (best for dual-GPU rigs or very small model pairs).

### Opt-in LAN Bridge Support & `Local-only` Privacy Mode

- **Loopback default:** `127.0.0.1` and `localhost` endpoints are classified as `localOnly: true` (`dataLeavesDevice: false`) and work seamlessly with **`Local-only privacy mode`** enabled. Local WanGP jobs use the `'local-generation'` permission class, separate from remote paid `'generation'` providers, so turning on Local-only mode blocks cloud Runway/Kling/MiniMax calls while permitting local Strata + WanGP + offline speech/assets with zero external network egress.
- **Opt-in LAN bridge:** To point Strata or WanGP at another machine on your home or studio network, enter its private RFC1918 IPv4 address (`10.0.0.0/8`, `172.16.0.0/12`, or `192.168.0.0/16`) and explicitly enable the **Allow LAN local server address** toggle. LAN bridges are marked as leaving the local device to that LAN host (`dataLeavesDevice: true`). Link-local/metadata addresses (`169.254.0.0/16`), `0.0.0.0`, multicast, userinfo, queries/fragments, and DNS rebinding from public hostnames to private IPs are always blocked.

### WanGP Community License 2.0 Disclosure

> **Third-party notice:** WanGP is an external third-party tool by DeepBeepMeep distributed under the **WanGP Community License 2.0**. JOY Media is an independent, free, open-source MIT application and is neither affiliated with nor endorsed by DeepBeepMeep. Zero WanGP source code, model weights, or binaries are bundled in JOY Media; interoperability occurs solely over a separate-process MCP v2.1 HTTP connection (§7.4). If you perform Direct Output Sales of media generated using your own WanGP instance, review WanGP Community License 2.0 §6.2, including the `"Made with WanGP"` credit notice requirement where applicable.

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
- **Floating Model & Thinking Effort drawer & turn footer:** Select models directly from the floating composer popover (including local Strata models, Qwen models, and side **Thinking effort** levels `Off`, `Low`, `Medium`, `High`), cancel live ACP streams with Stop (`■`), and use `Copy` or `Branch` from completed assistant turn footers.
- **36 Local ACP Harnesses:** Open **Joy Code -> Settings -> AI Models -> External Coding Agents (ACP)** to auto-detect installed local CLIs with searchable model pickers and interactive approval for `joy_edit` operations.
- **Optional Desktop-Hosted Telegram Remote Control (`/rc`, Off by Default):** Open **Joy Code -> Settings -> Telegram** on Desktop to connect your own dedicated BotFather token (stored in OS-encrypted local storage with no plaintext fallback) and pair one private 1:1 Telegram account via a 5-minute single-use deep link with desktop `XXX-XXX` confirmation. Share a conversation from Desktop with `/rc` (revoke with `/rc off`, `/detach`, or Disconnect), select it in Telegram with `/sessions` if needed, and optionally authorize a project coding folder via `/workspace`. Approval modes always start at **`/approve off`** (ask every time), with **`/approve auto`** and session-scoped **`/approve all`** available, and edits/checkpoints can be previewed and reverted via `/undo`.

## Embedded Color Grading, Typography, Enhance Previews & Immediate Export

- **Embedded Pro Color Grading (`Inspector -> Color`):** Click **Color** in the Inspector to access **Adjust**, circular **3-Way Lift / Gamma / Gain + Offset Color Wheels**, **RGB Curves**, **8-Band HSL + Eyedropper**, **Looks**, and **Live Scopes** (docked or floating window), or jump straight there via **`Enhance -> Looks -> Grade in Inspector`**.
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

JOY Media ships a **15-tool** local stdio MCP server (`joy-media mcp` — including `joy_bridges_status`, `joy_generation_models`, `joy_generation_submit`, and `joy_generation_status`) plus portable skills (`joy-media-desktop`, `joy-media-cli`, `joy-film-craft`, `joy-media-assets`):

```powershell
# Example: register JOY Media MCP in Codex CLI
codex mcp add joy-media -- joy-media mcp
```

All MCP, ACP, and CLI edits run locally against your `.joyproj` folders with revision checks and atomic Undo support.
