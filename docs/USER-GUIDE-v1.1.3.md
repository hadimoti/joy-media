# JOY Media v1.1.3 · Windows and terminal guide

Edit locally without a JOY account. Use Desktop to design on the canvas or use the bundled CLI to inspect, edit, and deliver supported saved projects without an AI model. [Release notes and capability limits](../RELEASE_NOTES_v1.1.3.md)

## Install and check the download

1. Choose `joy-media-setup.exe` or `joy-media-windows-x64-v1.1.3.zip` and get `SHA256SUMS.txt` from the same page. [v1.1.3 Windows x64 downloads](https://github.com/hadimoti/joy-media/releases/tag/v1.1.3)
2. In PowerShell, run the command for the file you downloaded. Compare its `Hash` to the entry for that exact filename in `SHA256SUMS.txt`.

   ```powershell
   Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
   Get-FileHash .\joy-media-windows-x64-v1.1.3.zip -Algorithm SHA256
   ```

3. For installation, use the native setup EXE. It is unsigned. Windows may warn or block it under local policy. The ZIP's `install.cmd` calls `Setup-JoyMedia.ps1`, which can be refused by the existing PowerShell execution policy.
4. For portable use, extract the whole ZIP. Open `joy-media.exe` inside `joy-media-win32-x64`. For terminal work, use `.\bin\joy-media.cmd` from that folder. The standalone CLI bundle alone lacks the companion renderer needed for MP4 encoding, frame sampling, and audio-baked Looks.

After installing, open a new PowerShell window and run `joy-media --version`. The installed `joy` alias uses the same CLI. To follow the examples from a portable folder, replace `joy-media` with `.\bin\joy-media.cmd`, or set a PowerShell alias for the current shell.

```powershell
Set-Alias joy-media (Resolve-Path .\bin\joy-media.cmd).Path
joy-media --version
```

## Edit and deliver in Desktop

1. In **Projects**, create or open a project and choose a canvas format. To reopen a project saved by the CLI in the same local profile, use **Open saved project** and enter its project ID.
2. Import files into the Asset Library, select a target track, and place media on the Timeline. Audio cards let you audition audio first. For a missing library card, reconnect its drive or restore the original, then select **Retry**.
3. Add a title from **Edit → Text**. Use the **Program Monitor** and **Inspector** to adjust placement, crop, and type. Monitor guides are editor overlays. The Monitor's **Bring forward** and **Send backward** actions step eligible overlapping layers on the same track.
4. Use the Timeline to make timing changes and check the track's lock, mute, visibility, or Solo state. Use **Color** and **Enhance** to refine the look. Check the preview before rendering, especially with animated effects or a custom LUT.
5. Open **Captions → Transcript** to review and correct cue text and timing, and use **Style** for caption appearance. Check burn-in when you want captions in the picture.
6. Select **Export MP4**, review the preset and any missing-source prompt, and check **Recent processes** for the output.

The v1.1.2 guide has illustrated walkthroughs of shared editor workflows. [Projects and workspaces](USER-GUIDE-v1.1.2.md#projects-and-workspaces) · [Typography and captions](USER-GUIDE-v1.1.2.md#typography-and-captions) · [Audio, Timeline and delivery](USER-GUIDE-v1.1.2.md#audio-timeline-and-delivery)

## Find a saved project from PowerShell

```powershell
joy-media project list --native --format json
joy-media help edit
joy-media capabilities list --format json
joy-media catalog list effects --format json
joy-media schema --format json
```

On a stock Windows profile the CLI's default project database is `%APPDATA%\@joy-media\desktop\joy-media.sqlite3`. `JOY_MEDIA_HOME` moves CLI data and puts its default database at `<JOY_MEDIA_HOME>\desktop\joy-media.sqlite3`. For an explicit database, pass `--sqlite-path` on project commands. If you use an override, use the same path throughout the workflow.

Desktop and CLI can share the saved project when they address the same Desktop database and can access its originals. An isolated CLI home does not switch Desktop's profile or relocate its asset library. To move work to another computer, take an editable package and any omitted originals. Set up provider credentials separately on each host.

## Make a title, review it, and encode it

Run these steps in order from a folder where you can write new files. Check each JSON response for success before using its result.

```powershell
$created = joy-media project create "Title demo" --native --width 640 --height 360 --format json | ConvertFrom-Json
$projectId = $created.result.projectId
$baseRevision = $created.result.revision
$created.result
```

Prepare the title and save the response as UTF-8. Inspect the proposed operation and run the read-only check.

```powershell
$planPath = Join-Path $PWD.Path ("title-" + $projectId + ".json")
$plan = joy-media edit prepare text.insertTemplate clean-title "Opening" --start 0.2 --duration 1.2 --preset center --project $projectId --expected-revision $baseRevision --format json | Out-String
[IO.File]::WriteAllText($planPath, $plan, [Text.UTF8Encoding]::new($false))
Get-Content -LiteralPath $planPath
joy-media edit apply --input $planPath --project $projectId --dry-run --format json
```

Approve the reviewed plan, sample its saved frame, and export and verify the MP4.

```powershell
$saved = joy-media edit apply --input $planPath --project $projectId --expected-revision $baseRevision --apply --format json | ConvertFrom-Json
$revision = $saved.result.receipt.resultingRevision
$frame = "preview-$projectId.png"
$mp4 = "title-$projectId.mp4"
joy-media monitor frame --project $projectId --expected-revision $revision --start 0.5 --output $frame --format json
joy-media render encode --project $projectId --expected-revision $revision --preset mp4 --output $mp4 --idempotency-key "title-$projectId" --format json
joy-media verify export $mp4 --format json
```

The encode route needs a working local H.264/AAC encoder and supported project content. An existing output is refused unless you explicitly pass `--replace`. Keep the same render key and arguments to retry the same request. Use `job start`, `job show`, `job wait`, and `job cancel` for queued local delivery. The legacy `render` and `render plan` commands write a manifest with `mediaProduced: false`.

To Undo the title while the applied revision is still current, use the same plan and the revision returned by Apply. If the project has changed since the edit, read the current state before preparing another change.

```powershell
joy-media edit undo --input $planPath --project $projectId --expected-revision $revision --apply --format json
```

For scripts, `--format json` returns one versioned document and `--format ndjson` streams records with a terminal result. `--non-interactive` defaults to versioned JSON. Legacy `--json` keeps command-specific shapes, including the legacy render progress stream. Use `--input -` on `edit apply` or `edit undo` to read a reviewed UTF-8 plan from a pipe. [Machine interface and exit codes](architecture/cli-machine-v1.md)

## Effects, Color, transitions, and Living Looks

Inspect the actual installed catalog and the saved project before preparing an edit. Replace the quoted IDs below with IDs from your project.

```powershell
joy-media catalog list effects --format json
joy-media catalog list color --format json
joy-media catalog list transitions --format json
joy-media catalog show transitions "gl:fade" --format json
joy-media edit transitions --project $projectId --format json
joy-media edit looks --project $projectId --format json
joy-media help edit
```

Effect and Color operations use the same prepare, dry-run, apply, and Undo workflow as the title example. Read an effect's catalog entry for its parameters, supported targets, and animatable numeric controls. Static-only controls cannot receive keyframes. Effect key times use composition time; clip Color keys use time relative to the clip; output Color keys use output time. Hue Shift is signed: negative and positive values remain on their respective sides of zero, and editing an inherited animation preserves the other saved keys.

A transition joins eligible consecutive clips on the same root track. Use `transition.addAtJunction` with the outgoing and incoming clip IDs, track, duration, and an optional catalog preset; the default is `gl:fade`. Use `transition.setPreset`, `transition.setParam`, `transition.setKeyframe`, `transition.removeKeyframe`, or `transition.remove` to prepare later changes. Transition key times are relative to the transition window. `edit transition-keyframes TRANSITION_ID --param NAME` reads those saved times. A preset change resets static parameter defaults while retaining saved keys. Locks, an ambiguous junction, a shared clip controller, or an unsupported target cause a refusal before Apply.

`edit looks` exposes the five built-in packs, required and optional slots, complete control options, and saved instances. `look.apply PACK_ID --params JSON` accepts `bindings` from slot IDs to saved object or caption-clip IDs, `controls`, and optional `bakeFromAudio`. It is an `edit prepare` operation; it does not apply a change by itself. After Apply, use the saved instance ID with `look.update`, `look.resetOverrides`, or `look.detach`.

Look updates retain manually overridden bindings. Reset requires the explicit `bindingIds` you want the Look to control again; it replaces those bindings' motion with the newly compiled curves. Detach removes the Look link while keeping the current appearance and motion. Review each plan against the current saved revision, especially after changing an owner, track lock, or source.

For an audio bake, use the full Windows package and an eligible saved mono or stereo audio original. The selected root composition clip supplies its placement and source in-point. The decoder reads only that source window, with a 128 MiB encoded-file limit and a 512 MiB decoded-window limit. The bake measures loudness or transients; it does not use a model or infer musical meaning. Silence can produce a flat rest line. A window outside the source, a Look with no numeric motion to drive, a missing original, or invalid audio is refused. Cancel an in-progress bake before Apply when you do not want to stage the result.

## Inspect media, captions, and packages

For the following examples, replace the quoted sample IDs with IDs from your project. `timeline query` and `track list` give saved clip and track IDs.

```powershell
joy-media timeline query --project $projectId --format json
joy-media track list --project $projectId --format json
joy-media assets list --search "voice" --kind audio --format json
joy-media assets inspect "ASSET_ID" --project $projectId --format json
joy-media caption cues --project $projectId --clip "CAPTION_CLIP_ID" --format json
joy-media caption export --project $projectId --clip "CAPTION_CLIP_ID" --output ".\captions.srt" --timeline-relative --format json
```

Use `.vtt` for WebVTT. `--timeline-relative` is available for root-timeline caption clips. Omit it for clip-relative cue times. CLI media import accepts PCM WAV, supported static PNG, and verified H.264 MP4. Use `assets relink ASSET_ID FILE --project PROJECT_ID` with matching original bytes. To substitute a different source, import it first and review `edit prepare media.replaceAsset OLD_ASSET_ID NEW_ASSET_ID --project PROJECT_ID`. Check the preview for supported uses and references that still need attention. Relink and replacement do not recover unsupported LUT or opaque graph references.

```powershell
joy-media project package pack $projectId --output ".\Title demo.joyproject.json" --format json
joy-media project package inspect ".\Title demo.joyproject.json" --format json
```

A `.joyproject.json` package carries an editable document and can embed eligible originals. Review missing or omitted media before moving the project. For CLI import, run `project package unpack FILE --project NEW_ID --idempotency-key KEY` to review the import. Repeat the same command with `--apply --expected-package-digest DIGEST` using the preview's `contentDigest`. Choose an unused project ID. `project export` and `project import` are the older JSON snapshot commands.

## Work interactively in Studio

Run `joy-media studio` in a real terminal for the project picker, or `joy-media studio --project PROJECT_ID` to open a saved project. At the Studio prompt, use `/help`, `/search`, `/history`, and Tab completion. Try `title`, `timeline`, `tracks`, `looks`, `transitions`, or `edit`. Use `apply` or `discard` when reviewing a plan, `undo` for the last eligible edit, and `frame` or `encode` for saved output. Read the exact prompts before confirming.

## Use a Desktop profile from the terminal

Open a project in Desktop once to initialize the editor preferences for that profile. On Windows the default Desktop user-data directory is `%APPDATA%\@joy-media\desktop`. Pass the absolute directory with `--desktop-profile`. Profile commands reject project IDs and database overrides and use their own revision. When saving a profile review for `profile apply`, write UTF-8 without a BOM.

```powershell
$desktopProfile = Join-Path $env:APPDATA '@joy-media\desktop'
joy-media settings show --desktop-profile $desktopProfile --format json
joy-media guide show --desktop-profile $desktopProfile --format json
joy-media workspace list --desktop-profile $desktopProfile --format json
joy-media plugin list --desktop-profile $desktopProfile --format json
joy-media studio --desktop-profile $desktopProfile
```

Set `$desktopProfile` to the actual user-data directory if Desktop uses a custom path. In profile Studio, try `settings set timelineSnapping true` for a review, then follow the `apply` or `discard` prompt. In scripts, `settings set`, `guide add`, `workspace restore`, and `plugin enable` preview by default. Save the review and use `profile apply PLAN_FILE --desktop-profile DIRECTORY --apply`, or repeat the reviewed intent with `--expected-profile-revision`, `--idempotency-key`, and `--apply`. `profile undo REQUEST_KEY` also needs `--expected-profile-revision` with the applied revision and `--apply`.

Guide add and move use authored frame pixels and require `--frame-extent` for the relevant axis. Reload Desktop to restore a workspace preset and its existing saved layout. Plugin commands cover the shipped Demo Panel under the current safe-mode policy and grants. A denial such as `PROFILE_PLUGIN_DENIED` means the requested change was refused. [Profile command source](../apps/cli/src/commands/profile-command.ts)

## Local speech and optional Joy Code

- **Local speech.** Start with `joy-media worker speech status --format json`, then `joy-media help worker` for the supported flags. Local Whisper transcription reads an eligible project original and writes a new JSON file. Local Kokoro or Chatterbox synthesis writes a new WAV. Install and configure Python, dependencies, and models explicitly. The CLI does not install them for you.
- **Voice rights.** Synthesis needs `--consent`. Use reference audio only with permission. For eligible registered project audio without timeline placement, the CLI uses `--library-reference` with an explicit project and asset. JOY Media v1.1.3 requires `--purpose personal-noncommercial` and an eligible reference asset for its Chatterbox Persian Expressive route. Check the license supplied with the exact model version you download. [Model attribution and license](https://huggingface.co/ramin-mahmoodi/Chatterbox-Persian-Expressive)
- **Joy Code.** Open a project, choose or create a session, and configure a provider only if you want model-assisted work. Review the proposed change and its target before **Approve & apply**. Use **Stop** on a pending run and check the saved project if an approved write was already in progress. Share frames or audio only when you intend to grant that scope. Provider availability, quotas, and charges come from the provider. [Joy Code settings and permissions](USER-GUIDE-v1.1.2.md#joy-code-settings-and-permissions)
