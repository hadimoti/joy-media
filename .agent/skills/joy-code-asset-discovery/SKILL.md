---
name: joy-code-asset-discovery
description: Use when a user asks to find, choose, or pair local audio, SFX, music, images, icons, backgrounds, textures, VFX overlays, or video clips from the JOY Media Asset Library before searching cloud stock.
---

# Asset Discovery

1. Read `overview` and `assets` first to check what is already imported in the active project. Any resolved project asset in `assets` can be placed onto a matching track with `timeline.insertExistingAsset` via `validate_proposal`.
2. Query the local offline `library` domain (`read_project_context` with `domain: "library"` and a focused `query`) **before** calling `stock_search` or `stock_import`. Combine subject terms with kind (`audio`, `image`, `video`) or normalized `category-*` tags:
   - **Audio:** `category-sfx`, `category-ambience`, `category-music` (moods: `action`, `bouncy`, `bright`, `calm`, `dark`, `driving`, `epic`, `relaxed`, `suspenseful`, `uplifting`), `category-voice`.
   - **2D & Graphics:** `category-icon`, `category-ui`, `category-sprite`, `category-background`, `category-illustration`, `category-photo`, `category-shape`, `category-text`, `category-pattern`, `category-arrow`, `category-logo`, `category-cursor`.
   - **Textures, VFX & Video:** `category-texture`, `category-effects` (alpha VFX sprite sheets), `category-clips`.
3. Match each candidate to one job in the shot. Verify dimensions, `durationUs`, orientation, pack consistency and source rights. A search hit is a candidate. At the intended crop, check that the subject or action is identifiable without a caption. For audio check the lead-in and decay. For an overlay check actual transparency on the destination background. If only metadata is available, mark these checks pending.
4. Keep the execution boundary exact:
   - Stage `timeline.insertExistingAsset` only for resolved IDs in the project's `assets` domain or newly returned by `stock_import` in this run.
   - For matching items found only in the read-only `library` domain, recommend the exact `displayName`, `id`, `kind`, `tags`, and dimensions/duration so the user can add them from the Assets panel; never invent a library-import operation or file path.
   - The local library also stores 3D `.glb` models, `.hdr` lighting, grouped PBR material sets, and `.cube` film LUTs outside the audio/image/video `library` catalog; point the user to the Assets / 3D / Look workflows when those domains fit best.
5. Use `stock_search` and `stock_import` only within the requested sourcing scope when local results are unsuitable and a provider is configured. Respect offline-only requests. Report missing required subjects instead of replacing them with unrelated placeholders.
6. Surface license notes cleanly: mark `CC BY 4.0` (vinish.dev, Incompetech / Kevin MacLeod) and `CC BY 3.0` (game-icons.net) recommendations as requiring attribution, and mark Sonniss GDC SFX as royalty-free for commercial production with no standalone redistribution and strictly no AI/ML training.
