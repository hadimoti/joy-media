---
name: joy-media-assets
description: Find, rank, license-check, and pick local offline assets from the unified JOY Media Asset Library (37,134 assets across 3D GLBs, 2D graphics/SVGs, PBR materials, HDRIs, film LUTs, VFX sprite sheets, SFX/ambience/music, and video) before using cloud stock or generating assets. Use when sourcing props, characters, environments, textures, lighting, audio, LUTs, VFX, or graphics for any JOY Media film, Reel, Short, or 3D scene.
---

# JOY Media Asset Discovery

Search the local asset library at `$JOY_MEDIA_ASSET_LIBRARY` (for example `~/joy-media-assets` or `%USERPROFILE%\joy-media-assets`) before calling cloud stock providers (`joy-media stock`, `stock_search`) or generating synthetic media. Query the SQLite FTS5 index through `_index/find-assets.mjs` (zero dependencies, built-in `node:sqlite`, <5 ms per query) instead of scanning folders manually.

Consult [TAXONOMY.md](./TAXONOMY.md) when you need exact domain/category slugs, the 10 music moods, PBR surface types, `category-*` catalog tags, or the full license matrix.

## 1. Decompose the brief into cohesive asset roles

List the concrete asset roles the brief requires before searching:

- **Hero & world:** 3D `.glb` subject/environment or 2D background/illustration/photo
- **Look & light:** `.hdr` environment map (2K for hero reflections, 1K for background/fast preview), complete PBR texture set, `.cube` film LUT
- **Motion & accents:** 2048 px alpha `.png` VFX sprite sheet (+ matching `.json` grid spec), 2D icons/UI kits
- **Soundscape:** Music bed (pick by mood), ambience bed, and hit/transition SFX

Prefer **style cohesion**: pick multiple models, sprites, or icons from one themed pack (`packs` → `pack`) rather than mixing incompatible art styles across unrelated packs.

## 2. Query the local index first

Run `node <library>/_index/find-assets.mjs` (where `<library>` is your `JOY_MEDIA_ASSET_LIBRARY` path; add `--json` for structured machine parsing; queries automatically run strict `AND` first and fall back to BM25-ranked `OR` when multi-term `AND` returns 0 hits):

```sh
# 1. One-shot creative kit across all domains (3D, HDRI, PBR, 2D, VFX, Music, SFX, LUT)
node "$JOY_MEDIA_ASSET_LIBRARY/_index/find-assets.mjs" bundle cyberpunk --mood driving --light night --lut film --per-domain 4 --json

# 2. Browse cohesive themed packs (2,431 packs), then inspect one pack
node "$JOY_MEDIA_ASSET_LIBRARY/_index/find-assets.mjs" packs sci-fi --domain 3d --limit 10 --json
node "$JOY_MEDIA_ASSET_LIBRARY/_index/find-assets.mjs" pack packs-cyberpunk-vehicles --limit 30 --json

# 3. Targeted FTS5 search with technical & license filters
node "$JOY_MEDIA_ASSET_LIBRARY/_index/find-assets.mjs" search "whoosh transition" --domain audio --category sfx --max-dur 3 --json
node "$JOY_MEDIA_ASSET_LIBRARY/_index/find-assets.mjs" search "fire explosion" --domain vfx --ext .png --limit 10 --json
node "$JOY_MEDIA_ASSET_LIBRARY/_index/find-assets.mjs" search "portrait" --domain 2d --orientation portrait --in-catalog --json

# 4. Complete grouped PBR material sets (albedo + normal + roughness + displacement + ao/arm)
node "$JOY_MEDIA_ASSET_LIBRARY/_index/find-assets.mjs" pbr concrete --limit 8 --json

# 5. Live taxonomy lookup (exact categories, moods, PBR surfaces)
node "$JOY_MEDIA_ASSET_LIBRARY/_index/find-assets.mjs" taxonomy 3d
```

For native JOY catalog-only verification (`audio`, `image`, `video` — 20,209 entries), `joy-media assets list --library "$JOY_MEDIA_ASSET_LIBRARY" --kind <audio|image|video> --search <term> --json` confirms live CLI visibility and `fileExists: true`.

## 3. Verify technical fit before staging

Check every candidate before importing or referencing it:

- **Frame geometry:** Match orientation (`--orientation portrait|landscape|square`) and minimum resolution (`--min-width`) to the target composition (`1080x1920` for Reels/Shorts, `1920x1080` for landscape).
- **Audio timing:** Use `--min-dur` / `--max-dur` so hit SFX match beats (typically 0.3–3 s) and music/ambience beds cover the full edit without awkward loops.
- **3D GLBs:** Verify mesh bounds, scale, and animations with `joy-media scene inspect-glb <absolutePath>` before staging; keep models from one pack for consistent polygon density and shading.
- **VFX sprite sheets:** Pair each `.png` sheet with its sibling `.json` metadata file for exact grid dimensions and frame count.
- **PBR materials:** Always pull through `pbr <query>` so all channels (`albedo`, `normal`, `roughness`, `displacement`, `ao`, `arm`) stay matched to one material set.

## 4. Audit licenses and attribution (mandatory)

Run `credits` on every selected asset ID or path before delivering any output:

```sh
node "$JOY_MEDIA_ASSET_LIBRARY/_index/find-assets.mjs" credits <id-or-path-1> <id-or-path-2> --json
```

- **Include every returned attribution line** in your delivery handoff for `CC BY 4.0` (vinish.dev, Incompetech / Kevin MacLeod) and `CC BY 3.0` (game-icons.net contributor credit) assets. Use `--no-attribution` during search when zero-credit assets (`CC0`, `MIT`, bundled) are required.
- **Sonniss GDC hard rule (`aiTrainingAllowed: false`):** Commercial use in films, videos, and games is permitted without attribution, **never redistribute raw WAV files standalone, and strictly never use Sonniss assets for AI/ML training or fine-tuning**. Pass `--ai-ok` whenever gathering assets for any ML/training pipeline.

## 5. Bridge into JOY Media cleanly

Never edit, rename, move, or overwrite originals inside your `JOY_MEDIA_ASSET_LIBRARY` directory.

- **Audio / Image / Video (`inJoyCatalog: true`):** Import into a project with `joy-media assets import <absolutePath> --project <id> --json` (hashes and copies safely into the project), then place via `timeline.insertExistingAsset` under CAS `--expected-revision` and `--idempotency-key`.
- **3D GLB models (`domain: 3d`):** Stage with `joy-media scene import-glb` (CLI) or `joy_edit` `scene.importAndPlace` (MCP).
- **HDRI / PBR / LUT / VFX / VinUI:** Reference verified `absolutePath`s in 3D/renderer/shader configs or import image sheets via `assets import`.
- **Fallback rule:** Call `joy-media stock search` or `stock_search` only when the local library lacks a suitable match, and record why local search fell short.

Done when every creative role has a verified local candidate (or explicit local-miss justification), technical fit is confirmed, and `credits` output has been recorded with zero unresolved license warnings.
