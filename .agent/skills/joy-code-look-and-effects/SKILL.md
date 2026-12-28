---
name: joy-code-look-and-effects
description: Use when a user asks for a coherent visual look, a filter, a text backdrop, or a restrained visual effect.
---

# Look and Effects

1. Resolve the target object and read a representative source frame when available. Read the `looks` context for eligible Living Looks and the `presets` context for effect catalog entries.
2. Apply a Living Look only through the separate Living Looks workflow (`look_apply` and its normal prepared preview) when the host exposes it and the target satisfies that Look's constraints. Existing Look IDs are `editorial-clean`, `product-precision`, `kinetic-type`, `quiet-documentary` and `music-pulse`.
3. Read the current Effects catalog for compatible entries. A preset ID such as `cinematic-contrast` and a processing effect such as `brightness-contrast` serve different roles. Neither establishes that Joy Code can apply the effect.
4. These Effect Studio entries are discoverable for selection, and the preset lookup marks them non-runnable in Joy Code. There is no current canonical Joy Code operation for ordinary filter or effect application. Use Effect Studio for those presets. `Interview Neutral`, `Warm Documentary`, `Readable Backdrop` and `Product Focus` are design targets without native preset mappings. A caption plate in `joy-clean` or `joy-karaoke-pop` styles captions only. When a look benefits from texture overlays, alpha VFX sprite sheets, or backdrop art, follow `joy-code-asset-discovery` and search local `library` (`category-texture`, `category-effects`, `category-background`) before suggesting cloud stock.
5. Compare before and after at the same time and crop, including the darkest detail and brightest highlight in motion. Check the defining contour, natural skin or product color, caption contrast and overlay edges. If bloom, grain or a flare hides the action, reduce it where supported or omit it. Report what is staged versus suggested. Refresh stale context and stage only supported changes for approval.
