# JOY Media Unified Asset Library — Taxonomy & License Reference

Root: `$JOY_MEDIA_ASSET_LIBRARY` (for example `~/joy-media-assets` or `%USERPROFILE%\joy-media-assets`; `37,134` indexed assets, `99.26 GiB`, `2,431` packs, `977` grouped PBR material sets, `20,209` native JOY `catalog.json` entries).

## Domains & Categories

| Domain      | Category                        | Count | Size (MiB) | In `catalog.json` | Formats                       |
| ----------- | ------------------------------- | ----: | ---------: | ----------------: | ----------------------------- |
| `3d`        | `props-and-packs`               | 7,805 |    5,931.0 |                 0 | `.glb`                        |
| `3d`        | `environments-and-architecture` | 2,267 |       57.9 |                 0 | `.glb`                        |
| `3d`        | `props-and-kits`                | 1,537 |       26.5 |                 0 | `.glb`                        |
| `3d`        | `environments-and-worlds`       |   799 |      939.8 |                 0 | `.glb`                        |
| `3d`        | `vehicles`                      |   651 |       25.9 |                 0 | `.glb`                        |
| `3d`        | `interiors`                     |   600 |    1,070.3 |                 0 | `.glb`                        |
| `3d`        | `kenney-kits`                   |   228 |       11.5 |                 0 | `.glb`                        |
| `3d`        | `characters`                    |   113 |       14.3 |                 0 | `.glb`                        |
| `3d`        | `characters-and-animations`     |    26 |       71.1 |                 0 | `.glb`                        |
| `2d`        | `icons`                         | 5,139 |       40.9 |             5,138 | `.svg`, `.png`                |
| `2d`        | `sprites`                       | 4,910 |      863.2 |             4,210 | `.png`, `.svg`, `.json`       |
| `2d`        | `ui-graphics`                   | 1,348 |      170.6 |             1,324 | `.svg`, `.png`, `.json`       |
| `2d`        | `backgrounds`                   |   221 |       26.3 |               193 | `.png`, `.json`               |
| `2d`        | `illustrations`                 |   205 |      314.0 |               205 | `.png`                        |
| `2d`        | `shapes`                        |   142 |       14.8 |               142 | `.png`                        |
| `2d`        | `photos`                        |   135 |      713.7 |               135 | `.png`                        |
| `2d`        | `typography-and-text`           |    93 |       37.8 |                93 | `.png`                        |
| `2d`        | `cursors`                       |    73 |        0.1 |                72 | `.svg`, `.png`, `.json`       |
| `2d`        | `patterns`                      |    54 |       72.6 |                54 | `.png`                        |
| `2d`        | `arrows`                        |    34 |        3.3 |                34 | `.png`                        |
| `2d`        | `brand-logos`                   |    25 |       12.5 |                25 | `.png`                        |
| `2d`        | `visual-effects`                |    21 |       17.8 |                21 | `.png`                        |
| `2d`        | `creative-elements`             |     4 |        0.3 |                 4 | `.png`, `.jpg`                |
| `materials` | `pbr-textures`                  | 4,248 |    2,807.0 |             4,223 | `.jpg`, `.png`                |
| `audio`     | `sfx`                           | 3,571 |   59,170.4 |             3,571 | `.wav`, `.mp3`                |
| `audio`     | `ambience`                      |   302 |   24,533.5 |               302 | `.wav`                        |
| `audio`     | `music`                         |   103 |      636.4 |               103 | `.mp3`                        |
| `audio`     | `voice`                         |     9 |       86.6 |                 9 | `.wav`                        |
| `lighting`  | `hdri`                          | 1,154 |    2,434.9 |                 0 | `.hdr` (1K & 2K)              |
| `vfx`       | `sprite-sheets`                 |   682 |      467.5 |               341 | `.png` (2048 alpha) + `.json` |
| `ui-code`   | `svelte-components`             |   324 |        0.5 |                 0 | `.svelte`                     |
| `color`     | `luts`                          |   301 |       41.7 |                 0 | `.cube`                       |
| `video`     | `clips`                         |    10 |    1,024.0 |                10 | `.mp4`                        |

## Fast Filter Vocabularies

- **10 Music Moods (`--domain audio --category music --subcategory <mood>`):**
  `uplifting` (12), `driving` (11), `action` (10), `bouncy` (10), `bright` (10), `calm` (10), `dark` (10), `epic` (10), `relaxed` (10), `suspenseful` (10).
- **Top PBR Surfaces (`pbr --surface <name>`):**
  `outdoor` (177), `floor` (167), `wall` (108), `wood` (92), `man-made` (66), `terrain` (45), `fabric` (43), `brick` (30), `rock` (23), `roofing` (19), `natural` (19), `concrete` (18), `bricks` (18), `facade` (15), `plaster-concrete` (14), `metal` (13), `tiles` (12), `sign` (10), `ground` (9), `asphalt` (9), `sand` (8), `plaster` (7), `gravel` (6), `snow` (5), `clay` (5).
- **HDRI Lighting (`--domain lighting`):**
  1,154 Poly Haven `.hdr` files (CC0) in `lighting/hdri-1k-polyhaven/` and `lighting/hdri-2k-polyhaven/` (`indoor`, `outdoor`, `studio`, `night`, `sunset`, `sunrise`, `overcast`, `urban`, `nature`).
- **Film LUTs (`--domain color`):**
  301 `.cube` files in `color/luts-film/film-luts/` (film stocks, B&W, cinema) and `color/luts-film/slaycamera-luts/`.
- **Native `catalog.json` `category-*` Tags (first tag on every one of the 20,209 catalog items):**
  `category-sfx`, `category-ambience`, `category-music`, `category-voice`, `category-icon`, `category-ui`, `category-sprite`, `category-background`, `category-cursor`, `category-texture`, `category-effects`, `category-clips`, `category-illustration`, `category-shape`, `category-photo`, `category-text`, `category-pattern`, `category-arrow`, `category-logo`, `category-creative-elements`.

## License Matrix

| License                     | Assets | Attribution Required | AI/ML Training | Key Sources / Notes                                                                    |
| --------------------------- | -----: | :------------------: | :------------: | -------------------------------------------------------------------------------------- |
| `CC0`                       | 10,198 |          No          |      Yes       | Kenney 3D (4,796 GLBs), Poly Haven (HDRIs & PBR), ambientCG (PBR)                      |
| `Bundled JOY Media Library` |  3,092 |          No          |      Yes       | Legacy JOY Media audio, graphics, and MP4 clips                                        |
| `MIT`                       |    324 |          No          |      Yes       | VinUI `.svelte` components                                                             |
| `Pexels / Pixabay License`  |      3 |          No          |      Yes       | Legacy stock clips/images                                                              |
| `CC BY 4.0`                 | 17,572 |       **Yes**        |      Yes       | vinish.dev (2D/3D/VFX/SFX), Incompetech / Kevin MacLeod (103 music MP3s)               |
| `CC BY 3.0`                 |  4,180 |       **Yes**        |      Yes       | game-icons.net (4,180 SVGs; credit contributor from path)                              |
| `MIT / CC BY 4.0`           |    301 |       **Yes**        |      Yes       | Film LUTs & SlayCamera LUTs                                                            |
| `Sonniss GDC Royalty-Free`  |  1,464 |          No          |     **NO**     | Commercial production OK; **no standalone redistribution; strictly no AI/ML training** |
