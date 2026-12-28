---
name: joy-media-cli
description: 'Use the JOY Media CLI v1.2.3 on Windows and Linux for source-verified headless project discovery, compact timeline grounding, local Asset Library search, scoped timeline and bilingual EN/FA edits with CAS undo, offline speech presets & synthesis, openfilm-0.1 HTML/3D scene validation & staging, offline rendering, 15-tool stdio MCP serving, and independent export verification. Reach this skill when scripting CLI commands, parsing JSON/NDJSON output, or running offline video/caption/speech/HTML/3D workflows.'
---

# JOY Media CLI (v1.2.3)

Use the installed `joy-media` executable (or `joy`) from Windows PowerShell or a POSIX shell (`bash`/`sh`). Always verify current flags with `joy-media <command> --help`. Isolate test or disposable runs with `--projects-root`, `--sqlite-path`, or `JOY_MEDIA_HOME` so live Desktop profiles (`%APPDATA%\@joy-media`, `Documents\JOY Projects`) and original media are never touched.

See [RECIPES.md](./RECIPES.md) for copy-pasteable PowerShell (`$LASTEXITCODE`) and POSIX (`$?`) automation recipes. For end-to-end short-film authoring in 3 host turns + at most 1 repair, also install and follow [joy-film-craft](../joy-film-craft/SKILL.md). For fast offline discovery across the 37,771-asset local library (2,477 packs across 3D GLBs, 2D graphics, PBR materials, HDRIs, LUTs, VFX, audio, video) and license/attribution checks, pair with [joy-media-assets](../joy-media-assets/SKILL.md).

## Safe discovery & offline skill installation

These read-only discovery commands inspect local capability metadata without editing projects or making network requests:

```sh
joy-media operations --json
joy-media capabilities list --format json
joy-media schema --format json
joy-media skills list --json
joy-media skills install --local --dir <workspace> --json
joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]
```

- PowerShell uses the identical command invocations; capture `$LASTEXITCODE` immediately after every native `joy-media` call. POSIX shells expose exit status in `$?`; capture it before running another command.
- `capabilities list --format json` returns exact registered operations and delivery routes; `operations --json` inspects editor operation availability (`does not apply` an edit); `schema --format json` prints the `schemaVersion: 1` machine envelope schema.
- `skills install --local --dir <workspace> [--skill joy-media-desktop|joy-media-cli|joy-film-craft|joy-media-assets] --json` installs the shipped offline skill files into `<workspace>/.agents/skills/` and returns SHA-256 receipts (rejects remote URLs, `..` traversal, and symlinks/junctions).

## Studio & speech boundary

The command help is `joy-media studio [--project <catalog-id>]`. Studio is an interactive local editor and requires both stdin and stdout to be terminals; it is not a headless scripting interface. In its prompt, type `/help` (plus `/search`, `/history`, `quit`) to see current interactive actions. Direct local speech commands are separate, scriptable ahead of the terminal guard, and available directly at top level: `joy-media speech status --json`, `joy-media speech presets [--language en-US|fa-IR] [--json]`, `joy-media speech transcribe`, and `joy-media speech synthesize` (also aliased as `joy-media studio speech status`, `joy-media studio speech ...`, and `joy-media worker speech ...`); check their `--help` for required `--project`, `--asset`, `--language`, `--text-file`, `--consent`, and `--output` options. Do not treat interactive Studio action names as CLI subcommands.

## Machine output (`--format json` / `--format ndjson` vs `--json`)

- `--format json` requests one `schemaVersion: 1` JSON envelope (`requestId`, `command`, `ok`, `exitCode`, `warnings`, `result` or structured `error` with `code`, `message`, `retryable`, `remediation`).
- `--format ndjson` streams newline-delimited JSON objects with increasing `sequence` and `type` in `started`, `progress`, `approval_required`, `completed`, `failed`, or `cancelled`. Parse each non-empty line independently; do not parse the whole stream as one JSON document.
- In machine output mode stdout is reserved exclusively for JSON/NDJSON without ANSI color; human logs and diagnostics go to stderr.
- Exit codes are authoritative: `0` ok, `1` command failure (stale revision, missing project/clip, decode failure), `2` invalid usage/arguments, `130`/`143` signal interruption (`SIGINT`/`SIGTERM`).
- Legacy `--json` is route-specific (for example `project show`, `assets import`, `timeline split`, `render headless`, `verify export`); consult `--help` for each command's legacy `--json` shape.

## Scoped edits, bilingual EN/FA & reversible Undo

- **Never overwrite original source media.** `assets import <local.wav|local.png|local.mp4> --project <id> --sqlite-path <db> --json` hashes and stores content-addressed copies while leaving original files untouched.
- **Local offline Asset Library discovery (check BEFORE cloud stock):**
  - Query the unified local asset library (`$JOY_MEDIA_ASSET_LIBRARY`, for example `~/joy-media-assets` or `%USERPROFILE%\joy-media-assets`) first via [joy-media-assets](../joy-media-assets/SKILL.md) (`node <library>/_index/find-assets.mjs search|packs|pbr|bundle|credits --json`) for all 9 domains (including 3D GLBs, HDRIs, PBR sets, LUTs, VFX, audio, 2D, video).
  - Verify native JOY catalog entries (`audio`, `image`, `video`) directly via CLI: `joy-media assets list --library <dir> [--kind audio|image|video] [--search <text>] [--limit 1-200] [--cursor <c>] --json`.
  - Import selected files safely into a project via `joy-media assets import <path> --project <id> --json` (or `joy-media scene import-glb` for 3D GLBs) without modifying library originals.
- **Stock media discovery & import (`pexels`, `pixabay`, `unsplash`, `coverr` — fallback when local library has no fit):**
  - Manage keys securely without exposing them in shell history: `joy-media stock auth list [--json]` (alias `joy-media stock providers [--json]`), `printenv PEXELS_API_KEY | joy-media stock auth set pexels --key-stdin` (or `--api-key <KEY>` / `--key <KEY>`), `joy-media stock auth remove <provider>`, and `joy-media stock auth test [provider] [--json]`.
  - Search configured stock providers: `joy-media stock search <query> [--kind all|image|video] [--provider all|pexels|pixabay|unsplash|coverr] [--limit 12] [--page 1] [--json]`.
  - Download into the local Asset Library and optionally import/place into a `.joyproj` or saved project in one CAS-checked commit: `joy-media stock pull <stockId> [--library-dir <dir>] [--project <id-or-path>] [--place] [--track <trackId>] [--start <sec>] [--duration <sec>] [--json]`.
- **CAS & idempotency safety:** Pass `--idempotency-key <unique-key>` on versioned `project create` and capture the returned `projectId` and `revision`. Prepare edits with `joy-media edit prepare <op> ... --project <id> --expected-revision <rev> --sqlite-path <db> --format json`, review the prepared plan, then commit with `joy-media edit apply <plan.json> --project <id> --expected-revision <rev> --apply --sqlite-path <db> --format json` (or `--input <plan.json>` / `--input=-`). Roll back CLI edits with `joy-media edit undo <plan.json> --project <id> --expected-revision <new-rev> --apply`, or unwind up to 32 sequential revisions over the 15-tool `joy-media mcp` stdio server via `joy_undo`.
- **Direct timeline cuts:** Folder/native saved projects support `timeline query`, `track list`, `edit prepare timeline.insertExistingAsset|timeline.splitClip|timeline.trimClip|timeline.removeClip`. Legacy SQLite and exported JSON project files support `timeline add-clip`, `timeline split`, `timeline trim`, and `timeline remove-clip`.
- **Bilingual EN/FA captions & titles:** Preserve UTF-8 and Persian ZWNJ (`U+200C`) across `text.insertTemplate`, `text.setContent`, `caption.setSegmentText`, `joy-media caption cues --project PROJECT_ID --clip CAPTION_CLIP_ID`, `joy-media caption export --output <new.srt|new.vtt|new.ass> [--timeline-relative]`, `joy-media caption import <file.srt|file.vtt> --start <sec> --expected-revision <rev> --idempotency-key <key> --apply`, and `joy-media caption undo`.

## Offline HTML/3D scene scope & render routes

- **Read-only 3D metadata, `openfilm-0.1` HTML scenes, GLB checks & fused film staging:**
  - `joy-media project inspect <id> [--with-capabilities] [--compact [--budget 4k|standard]]` returns `revision`, `tracks`, `capabilities` (3D/HTML/sculta sidecar state), `fonts`, and optional UTF-8/ZWNJ-safe `compactGrounding` in one call.
  - `joy-media scene validate <file-or-dir-or-payload.json> [--json]` runs zero-dependency offline pre-flight validation of `openfilm-0.1` HTML scenes, directories, and MCP payloads (exit `0` valid, `1` issues, `2` unreadable).
  - `joy-media scene write-html --project <id> --source <index.html|scene-dir> [--scene-id <id>] [--name <title>] [--track <trackId>] [--start-us <n>] [--duration-us <n>] [--no-place] --expected-revision <rev> --idempotency-key <key> --json` validates, stages non-symlink sidecars into `visual.agentHtmlScenes`, and commits under CAS with optional timeline placement.
  - `joy-media scene inspect --project PROJECT_ID` reads saved 3D camera, lights, materials, render layers, and editable scene metadata without loading files or invoking WebGL.
  - `joy-media scene import-glb`, `joy-media scene place-preset`, and `joy-media scene generate-prop` verify/stage a GLB or MIT preset onto a track in a single revision-checked commit.
  - `joy-media scene export-glb --project <id> --out <new.glb>`, `joy-media scene inspect-glb <file.glb> [--project-folder <dir>]`, and `joy-media scene check-resources --project <id> --project-folder <dir>` inspect/export GLB scenes and verify project-confined texture references.
- **Headless 3D & PNG-to-3D honesty:** Offscreen MP4 encoding currently refuses 3D scene objects, and no standalone headless CLI verb reconstructs an arbitrary PNG into a 3D turntable yet (PNG-to-3D runs in Desktop/renderer workflows). For headless 3D raster verification, use `joy-media render --host-report --json` and `joy-media render --headless-fixture default-cube --out <dir> --checksum-manifest <manifest.json> --json`.
- **Render route comparison:**
  - `joy-media render workprint --project <id> --output <new.mp4> [--quality standard|960x540] [--rate <r>] [--proof-frame <n>] [--strict-range] --json` — synchronous zero-poll film workprint MP4 plus contact sheet, decoded seam frames, native-resolution text crops, and measured `audioPeakDb`.
  - `joy-media render master --project <id> --output <new.mp4> [--rate <r>] [--strict-range] --json` + `joy-media render status --job <id> --deliver [--max-wait-ms <ms>] --json` — async 1080p master job and bounded one-call decoded delivery receipt (or `--cancel`).
  - `joy-media render headless --project <id> --out <new-file> [--preset png|rgba|mp4|prores] [--at <sec>] [--json]` — deterministic offline CPU-headless single-frame PNG/RGBA or bitexact H.264 MP4 / ProRes MOV artifact via `@joy-media/renderer-headless` (and FFmpeg for video).
  - `joy-media render encode --project <id> --output <new.mp4> --idempotency-key <key> [--preset mp4|prores] [--start <s> --end <s>] [--json]` — encodes and fully decodes a local saved project as H.264/AAC MP4 (or ProRes MOV) using the packaged offscreen renderer.
  - `joy-media monitor frame --project <id> --start <s> --output <new.png|new.jpg|new.webp|new.tif>` — samples one still frame without modifying the project.

## Independent export verification (JOY decoder + FFprobe)

- **Built-in JOY verifier:** `joy-media verify export PATH_TO_EXISTING_FILE.mp4 --json` (also supports `.mov` and `--expected-frames <n>`) runs JOY's packaged local offscreen decoder to validate MP4/MOV box extents and decode every video/audio frame locally without changing the file. This is not an FFprobe command or an FFprobe compatibility wrapper.
- **External FFprobe / FFmpeg decode check:** Independently verify stream geometry, codec, and full decode using `ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,height,nb_frames -of json <file.mp4>` and `ffmpeg -v error -i <file.mp4> -f null -` (see [RECIPES.md](./RECIPES.md)).

## v1.2.3 surfaces

Confirm flags with `joy-media <command> --help`. Additional v1.2.3 surfaces:

- `joy-media assets list|import|inspect` + [joy-media-assets](../joy-media-assets/SKILL.md) (`_index/find-assets.mjs`) for local offline search across 37,771 categorized assets (2,477 packs) before cloud stock.
- `joy-media speech status|presets|transcribe|synthesize` discovers installed MIT voice presets without leaking raw host paths, reports `persianModelSource`, and runs local offline STT/TTS (`--consent` for synthesis; MIT Persian allows commercial use).
- `joy-media scene validate` and `joy-media scene write-html` validate and commit `openfilm-0.1` HTML scenes headlessly; `joy-media project inspect <id> --compact [--budget 4k|standard]` emits bounded compact timeline grounding.
- `joy-media mcp` exposes all 15 documented stdio MCP tools (including headless `joy_scene_write_html`, `joy_scene_inspect_frame`, `joy_bridges_status`, `joy_generation_models`, `joy_generation_submit`, and `joy_generation_status`) with 32-step sequential `joy_undo`.
- `joy-media agent chat|run|probe|config|provider|model|slot|models` drives the built-in Joy Agent (`run` mutates only with `--apply`; never pass API keys on the command line).
- `joy-media worker status|speech|upscale|denoise` runs local GPU work (`--consent` for speech; MIT Persian supports general/commercial use with `--asset` or preset `--name`; outputs must be new files).
- `joy-media render cover|gif|sequence|storyboard|bus` sits beside `workprint`, `master`, `headless`, and `encode`.
- `joy-media catalog list|show`, `joy-media job start|list|show|wait|cancel`, `joy-media qc <file>`, `joy-media doctor` / `doctor-local`, `joy-media workflow list|inspect`, and `joy-media graph inspect`.
