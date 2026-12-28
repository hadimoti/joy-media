# JOY Media CLI Recipes (Windows PowerShell & Linux POSIX)

All recipes below run **100% offline** against isolated, disposable project roots (`--projects-root`, `--sqlite-path`, or `JOY_MEDIA_HOME`) so live Desktop profiles (`%APPDATA%\@joy-media`, `Documents\JOY Projects`) and original media files stay untouched.

---

## Recipe 1 — Offline Skill Install & Safe Discovery

### Windows PowerShell (`$LASTEXITCODE`)

```powershell
$ErrorActionPreference = 'Stop'
$work = Join-Path $env:TEMP 'joy-kit03-discovery'
New-Item -ItemType Directory -Force -Path $work | Out-Null

joy-media skills install --local --dir $work --skill joy-media-cli --json
if ($LASTEXITCODE -ne 0) { throw "skills install failed ($LASTEXITCODE)" }

$caps = joy-media capabilities list --format json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $caps.ok) { throw "capabilities list failed ($LASTEXITCODE)" }

joy-media operations --json | Out-Null
if ($LASTEXITCODE -ne 0) { throw "operations failed ($LASTEXITCODE)" }

joy-media schema --format json | Out-Null
if ($LASTEXITCODE -ne 0) { throw "schema failed ($LASTEXITCODE)" }
```

### Linux / POSIX (`$?`)

```sh
set -eu
WORK="$(mktemp -d)"

joy-media skills install --local --dir "$WORK" --skill joy-media-cli --json
rc=$?; [ "$rc" -eq 0 ]

joy-media capabilities list --format json >/dev/null
rc=$?; [ "$rc" -eq 0 ]

joy-media operations --json >/dev/null
rc=$?; [ "$rc" -eq 0 ]

joy-media schema --format json >/dev/null
rc=$?; [ "$rc" -eq 0 ]
```

---

## Recipe 2 — Disposable Project, Media Import, Scoped Edit, Render & Undo

### Windows PowerShell (`$LASTEXITCODE`)

```powershell
$ErrorActionPreference = 'Stop'
$base = Join-Path $env:TEMP 'joy-cli-recipe-win'
$projectsRoot = Join-Path $base 'projects'
$outDir = Join-Path $base 'out'
$db = Join-Path $base 'profile.sqlite'
New-Item -ItemType Directory -Force -Path $projectsRoot, $outDir | Out-Null

# 1. Create a disposable .joyproj project with CAS idempotency key
$created = (joy-media project create "Recipe Win" --projects-root $projectsRoot --sqlite-path $db --idempotency-key "win-create-1" --format json) | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $created.ok) { throw "project create failed ($LASTEXITCODE)" }
$projectId = $created.result.projectId
$rev0 = $created.result.revision

# 2. Import original media without modifying source bytes
$srcHashBefore = (Get-FileHash '.\poster.png' -Algorithm SHA256).Hash.ToLowerInvariant()
$imported = (joy-media assets import '.\poster.png' --project $projectId --sqlite-path $db --json) | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "assets import failed ($LASTEXITCODE)" }
$assetId = $imported.assetId
$rev1 = $imported.revision

# 3. Render baseline PNG before edit
$basePng = Join-Path $outDir 'baseline.png'
joy-media render headless --project $projectId --out $basePng --preset png --sqlite-path $db --json
if ($LASTEXITCODE -ne 0) { throw "baseline render failed ($LASTEXITCODE)" }

# 4. Prepare and apply a scoped edit (timeline insert or bilingual text) under CAS
$planPath = Join-Path $base 'plan-insert.json'
$planJson = (joy-media edit prepare timeline.insertExistingAsset --asset $assetId --track track-0 --start 0 --duration 2 --project $projectId --expected-revision $rev1 --sqlite-path $db) | Out-String
if ($LASTEXITCODE -ne 0) { throw "edit prepare failed ($LASTEXITCODE)" }
[System.IO.File]::WriteAllText($planPath, $planJson, [System.Text.UTF8Encoding]::new($false))

$applied = (joy-media edit apply $planPath --project $projectId --expected-revision $rev1 --apply --sqlite-path $db --format json) | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $applied.ok) { throw "edit apply failed ($LASTEXITCODE)" }
$rev2 = $applied.result.receipt.resultingRevision

# 5. Stale revision must fail non-zero without mutating
joy-media edit prepare text.insertTemplate clean-title "Stale check" --start 0 --duration 1 --project $projectId --expected-revision $rev1 --sqlite-path $db --format json
if ($LASTEXITCODE -eq 0) { throw "expected stale revision refusal" }

# 6. Render edited MP4
$editedMp4 = Join-Path $outDir 'edited.mp4'
joy-media render headless --project $projectId --out $editedMp4 --preset mp4 --sqlite-path $db --json
if ($LASTEXITCODE -ne 0) { throw "headless mp4 failed ($LASTEXITCODE)" }

# 7. Reversible Undo restoring prior revision and rendered baseline
$undone = (joy-media edit undo $planPath --project $projectId --expected-revision $rev2 --apply --sqlite-path $db --format json) | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $undone.ok) { throw "edit undo failed ($LASTEXITCODE)" }

$restoredPng = Join-Path $outDir 'restored.png'
joy-media render headless --project $projectId --out $restoredPng --preset png --sqlite-path $db --json
if ($LASTEXITCODE -ne 0) { throw "restored render failed ($LASTEXITCODE)" }

$baseHash = (Get-FileHash $basePng -Algorithm SHA256).Hash
$restoredHash = (Get-FileHash $restoredPng -Algorithm SHA256).Hash
$srcHashAfter = (Get-FileHash '.\poster.png' -Algorithm SHA256).Hash.ToLowerInvariant()
if ($baseHash -ne $restoredHash -or $srcHashBefore -ne $srcHashAfter) { throw "parity/source check failed" }
```

### Linux / POSIX (`$?`)

```sh
set -eu
BASE="$(mktemp -d)"
ROOT="$BASE/projects"
OUT="$BASE/out"
DB="$BASE/profile.sqlite"
mkdir -p "$ROOT" "$OUT"

# 1. Create disposable folder project
CREATED="$(joy-media project create "Recipe POSIX" --projects-root "$ROOT" --sqlite-path "$DB" --idempotency-key "posix-create-1" --format json)"
rc=$?; [ "$rc" -eq 0 ]
PROJECT_ID="$(node -e "const d = JSON.parse(process.argv[1]); if (!d.ok) process.exit(1); console.log(d.result.projectId)" "$CREATED")"

# 2. Import original media without modifying source bytes
SRC_SHA_BEFORE="$(sha256sum ./poster.png | awk '{print $1}')"
IMPORTED="$(joy-media assets import ./poster.png --project "$PROJECT_ID" --sqlite-path "$DB" --json)"
rc=$?; [ "$rc" -eq 0 ]
ASSET_ID="$(node -e "console.log(JSON.parse(process.argv[1]).assetId)" "$IMPORTED")"
REV1="$(node -e "console.log(JSON.parse(process.argv[1]).revision)" "$IMPORTED")"

# 3. Baseline PNG + scoped edit prepare/apply + MP4 render + undo
joy-media render headless --project "$PROJECT_ID" --out "$OUT/baseline.png" --preset png --sqlite-path "$DB" --json
PLAN="$BASE/plan-insert.json"
joy-media edit prepare timeline.insertExistingAsset --asset "$ASSET_ID" --track track-0 --start 0 --duration 2 --project "$PROJECT_ID" --expected-revision "$REV1" --sqlite-path "$DB" > "$PLAN"
APPLIED="$(joy-media edit apply "$PLAN" --project "$PROJECT_ID" --expected-revision "$REV1" --apply --sqlite-path "$DB" --format json)"
REV2="$(node -e "console.log(JSON.parse(process.argv[1]).result.receipt.resultingRevision)" "$APPLIED")"

joy-media render headless --project "$PROJECT_ID" --out "$OUT/edited.mp4" --preset mp4 --sqlite-path "$DB" --json
joy-media edit undo "$PLAN" --project "$PROJECT_ID" --expected-revision "$REV2" --apply --sqlite-path "$DB" --format json >/dev/null
joy-media render headless --project "$PROJECT_ID" --out "$OUT/restored.png" --preset png --sqlite-path "$DB" --json

[ "$(sha256sum "$OUT/baseline.png" | awk '{print $1}')" = "$(sha256sum "$OUT/restored.png" | awk '{print $1}')" ]
[ "$SRC_SHA_BEFORE" = "$(sha256sum ./poster.png | awk '{print $1}')" ]
```

---

## Recipe 3 — Bilingual EN/FA Title & Caption Automation (UTF-8 + ZWNJ `U+200C`)

```sh
# 1. Insert bilingual title preserving Persian ZWNJ (می‌سازد)
joy-media edit prepare text.insertTemplate clean-title "JOY Studio — استودیو جوی می‌سازد" --start 0 --duration 2 --project "$PROJECT_ID" --expected-revision "$REV" --sqlite-path "$DB" > title-plan.json
joy-media edit apply title-plan.json --project "$PROJECT_ID" --expected-revision "$REV" --apply --sqlite-path "$DB" --format json

# 2. Import UTF-8 VTT/SRT captions under CAS + idempotency key, then inspect & export
joy-media caption import ./captions-fa.vtt --project "$PROJECT_ID" --start 0 --expected-revision "$REV_NEXT" --idempotency-key "cap-fa-1" --apply --sqlite-path "$DB" --json
joy-media caption cues --project "$PROJECT_ID" --clip "$CAPTION_CLIP_ID" --sqlite-path "$DB" --json
joy-media caption export --project "$PROJECT_ID" --clip "$CAPTION_CLIP_ID" --output "$OUT/exported-fa.srt" --sqlite-path "$DB" --json

# 3. Reversible caption undo
joy-media caption undo --project "$PROJECT_ID" --expected-revision "$REV_CAP" --idempotency-key "cap-fa-1" --apply --sqlite-path "$DB" --json
```

---

## Recipe 4 — Offline 3D Scene Inspection, GLB Check & Headless Render Limits

```sh
# Read-only metadata inspection (no WebGL / no source file reads)
joy-media scene inspect --project "$PROJECT_ID" --sqlite-path "$DB" --format json

# Export & inspect GLB with folder-confined texture checks
joy-media scene export-glb --project "$PROJECT_ID" --out "$OUT/scene.glb" --sqlite-path "$DB" --json
joy-media scene inspect-glb "$OUT/scene.glb" --project-folder "$PROJECT_FOLDER" --json
joy-media scene check-resources --project "$PROJECT_ID" --project-folder "$PROJECT_FOLDER" --sqlite-path "$DB" --json

# Host WebGL/CPU backend check + 3D fixture rasterization with checksum manifest
joy-media render --host-report --json
joy-media render --headless-fixture default-cube --out "$OUT/scene3d" --checksum-manifest "$OUT/scene3d/manifest.json" --json
```

> Note: Offscreen MP4 encoding (`render encode`) currently refuses 3D scene objects, and no standalone headless CLI verb converts a PNG into a 3D turntable.

---

## Recipe 5 — Independent Export Verification (`joy-media verify export` + `ffprobe` + `ffmpeg`)

### Windows PowerShell

```powershell
# 1. Built-in JOY local decoder verification (NOT an FFprobe wrapper)
joy-media verify export $editedMp4 --expected-frames 4 --json
if ($LASTEXITCODE -ne 0) { throw "verify export failed ($LASTEXITCODE)" }

# 2. Independent FFprobe stream & frame-count check
$probe = ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,height,nb_frames -of json $editedMp4 | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $probe.streams[0].codec_name -ne 'h264') { throw "ffprobe verification failed" }

# 3. Full raw frame decode check (exit 0 with zero decode errors)
ffmpeg -v error -i $editedMp4 -f null -
if ($LASTEXITCODE -ne 0) { throw "ffmpeg full decode failed ($LASTEXITCODE)" }
```

### Linux / POSIX

```sh
# 1. Built-in JOY local decoder verification (NOT an FFprobe wrapper)
joy-media verify export "$OUT/edited.mp4" --expected-frames 4 --json
rc=$?; [ "$rc" -eq 0 ]

# 2. Independent FFprobe stream & frame-count check
ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,height,nb_frames -of json "$OUT/edited.mp4"
rc=$?; [ "$rc" -eq 0 ]

# 3. Full raw frame decode check
ffmpeg -v error -i "$OUT/edited.mp4" -f null -
rc=$?; [ "$rc" -eq 0 ]
```

---

## Recipe 6 — Film Craft Fast Path (`joy-film-craft`)

Pair with [joy-film-craft](../joy-film-craft/SKILL.md) to assemble, check once in a synchronous workprint, optionally apply one batched repair, and collect a decoded master receipt in minimal turns.

```powershell
# 1. Inspect once (revision, tracks, capabilities, fonts)
$insp = joy-media project inspect --project $projectId --sqlite-path $db --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "project inspect failed ($LASTEXITCODE)" }

# 2. Place and stage in one CAS-checked edit (GLB import or MIT preset)
$placed = joy-media scene place-preset default-cube --project $projectId --track new-visual-track --start-us 0 --duration-us 3000000 --expected-revision $insp.revision --idempotency-key film-place-1 --sqlite-path $db --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "scene place-preset failed ($LASTEXITCODE)" }

# 3. Synchronous zero-poll workprint + contact sheet + seam frames + text crops + audioPeakDb
$wp = joy-media render workprint --project $projectId --output $workprintMp4 --proof-frame 42 --sqlite-path $db --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "render workprint failed ($LASTEXITCODE)" }

# 4. Async master submit + bounded single-call decoded delivery receipt
$job = joy-media render master --project $projectId --output $masterMp4 --sqlite-path $db --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "render master failed ($LASTEXITCODE)" }
$delivery = joy-media render status --job $job.jobId --deliver --sqlite-path $db --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "render status --deliver failed ($LASTEXITCODE)" }
```

---

## Recipe 7 — Local Offline Asset Discovery & License Audit (`joy-media-assets`)

Search the local Asset Library (`$env:JOY_MEDIA_ASSET_LIBRARY`, e.g. `$HOME\joy-media-assets`) first before calling `joy-media stock search`. Pair with [joy-media-assets](../joy-media-assets/SKILL.md).

```powershell
$library = if ($env:JOY_MEDIA_ASSET_LIBRARY) { $env:JOY_MEDIA_ASSET_LIBRARY } else { Join-Path $HOME 'joy-media-assets' }
$finder = Join-Path $library '_index\find-assets.mjs'

# 1. One-shot creative kit across 3D, HDRI, PBR, 2D, VFX, music, SFX, and LUTs
$kit = node $finder bundle cyberpunk --mood driving --light night --lut film --per-domain 3 --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "bundle query failed ($LASTEXITCODE)" }

# 2. Targeted search + license/attribution audit
$sfx = node $finder search "whoosh transition" --domain audio --category sfx --max-dur 3 --limit 5 --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "sfx search failed ($LASTEXITCODE)" }
$credits = node $finder credits $sfx.items[0].relativePath --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "credits check failed ($LASTEXITCODE)" }

# 3. Verify native JOY catalog visibility & safely import into project (originals untouched)
joy-media assets list --library $library --kind audio --search whoosh --limit 5 --json
if ($LASTEXITCODE -ne 0) { throw "assets list failed ($LASTEXITCODE)" }
joy-media assets import $sfx.items[0].absolutePath --project $projectId --sqlite-path $db --json
if ($LASTEXITCODE -ne 0) { throw "assets import failed ($LASTEXITCODE)" }
```

---

## Recipe 8 — v1.2.3 Speech Presets, `openfilm-0.1` HTML Scenes & Compact Grounding

### Windows PowerShell (`$LASTEXITCODE`)

```powershell
# 1. Check offline speech engine readiness & installed MIT voice presets (no host paths leaked)
$speechStatus = joy-media speech status --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "speech status failed ($LASTEXITCODE)" }
$presets = joy-media speech presets --language fa-IR --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "speech presets failed ($LASTEXITCODE)" }

# 2. Validate and stage an openfilm-0.1 HTML scene directory under CAS
joy-media scene validate .\scenes\intro-card --json
if ($LASTEXITCODE -ne 0) { throw "scene validate failed ($LASTEXITCODE)" }
$written = joy-media scene write-html --project $projectId --source .\scenes\intro-card --scene-id intro-card --name "Intro Card" --track new-visual-track --start-us 0 --duration-us 3000000 --expected-revision $rev --idempotency-key "html-scene-1" --sqlite-path $db --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "scene write-html failed ($LASTEXITCODE)" }

# 3. Emit bounded compact timeline grounding (<= 560 bytes for 4k tier, UTF-8/ZWNJ safe)
joy-media project inspect $projectId --compact --budget 4k --sqlite-path $db --json
if ($LASTEXITCODE -ne 0) { throw "project inspect --compact failed ($LASTEXITCODE)" }
```

### Linux / POSIX (`$?`)

```sh
joy-media speech status --json >/dev/null
rc=$?; [ "$rc" -eq 0 ]
joy-media speech presets --json >/dev/null
rc=$?; [ "$rc" -eq 0 ]

joy-media scene validate ./scenes/intro-card --json
rc=$?; [ "$rc" -eq 0 ]
joy-media scene write-html --project "$PROJECT_ID" --source ./scenes/intro-card --scene-id intro-card --name "Intro Card" --track new-visual-track --start-us 0 --duration-us 3000000 --expected-revision "$REV" --idempotency-key "html-scene-1" --sqlite-path "$DB" --json
rc=$?; [ "$rc" -eq 0 ]

joy-media project inspect "$PROJECT_ID" --compact --budget 4k --sqlite-path "$DB" --json
rc=$?; [ "$rc" -eq 0 ]
```
