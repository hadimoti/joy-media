# JOY Media v1.1.4 · Windows, terminal, and Agent Kit guide

Edit locally on Windows x64 without a JOY account or cloud upload. Use Desktop to design on the canvas, use the bundled `joy-media` (`joy`) CLI for headless editing and MP4 encoding, or connect external coding agents through the 9-tool `joy-media mcp` stdio server. [Release notes and capability limits](../RELEASE_NOTES_v1.1.4.md)

## Install and check the download

1. Download `joy-media-setup.exe` (installer) or `joy-media-windows-x64-v1.1.4.zip` (portable ZIP) along with `SHA256SUMS.txt` from the [v1.1.4 Windows x64 release](https://github.com/hadimoti/joy-media/releases/tag/v1.1.4).
2. Verify the SHA-256 digest in PowerShell before launching:

   ```powershell
   Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
   Get-FileHash .\joy-media-windows-x64-v1.1.4.zip -Algorithm SHA256
   ```

   Compare `Hash` against the matching line in `SHA256SUMS.txt`.

3. Run `joy-media-setup.exe` to install under `%LOCALAPPDATA%\Programs\JOY Media`, create Desktop and Start Menu shortcuts, and add `bin\` (`joy` and `joy-media`) to your user `PATH`. The binaries are unsigned, so Windows SmartScreen may warn before first launch.
4. For portable use without installing, extract `joy-media-windows-x64-v1.1.4.zip` and run `joy-media-win32-x64\joy-media.exe` (GUI) or `joy-media-win32-x64\bin\joy-media.cmd` (CLI).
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

Legacy v1.1.2 projects can be upgraded safely into `.joyproj` folders from Desktop or CLI; preflight failures roll back cleanly without mutating the source project.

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

# 4. Encode and decode-verify the 1080p master MP4
joy-media render master --project $projectId --expected-revision $revision --output .\master.mp4 --idempotency-key "master-$projectId" --format json
joy-media verify export .\master.mp4 --format json
```

## Connect Codex, Claude Code, or Cursor (Agent Kit)

JOY Media v1.1.4 includes a local 9-tool stdio MCP server (`joy-media mcp`) and three skills (`joy-media-desktop`, `joy-media-cli`, `joy-film-craft`).

- **From the standalone Agent Kit repository:** Follow [`hadimoti/joy-media-agent-kit`](https://github.com/hadimoti/joy-media-agent-kit) to install the skills and `.mcp.json` / `.codex-plugin` / `.claude-plugin` / `.cursor` manifests into any workspace.
- **Manual MCP registration (Codex CLI example):**

  ```powershell
  codex mcp add joy-media -- joy-media mcp
  ```

All MCP and CLI edits run locally against your `.joyproj` folders with revision checks and Undo support.
