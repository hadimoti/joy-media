# Third-party notices

## Repository code

Unless a file or directory is listed below with its own terms, JOY Media
source code is released under the MIT License in [`LICENSE`](LICENSE).

The local speech preflight does not verify the selected Persian Chatterbox
checkpoint. The upstream [MIT license change](https://huggingface.co/ramin-mahmoodi/Chatterbox-Persian-Expressive/commit/db2ce3243b6e93af0b3e44bda1287cb530731a24)
and [checkpoint record](https://huggingface.co/ramin-mahmoodi/Chatterbox-Persian-Expressive/commit/036bc77f73899e38a068c011ab554ae4b073e77b)
identify a weights release with SHA-256
`6afe503b1b1202633ecaa3bc931358c26769d3532775cd4df1020ff014e53847`
and size 2,143,989,752 bytes. Older checkpoints may have noncommercial terms.
The engine, tokenizer, base weights, reference audio and dependencies require
separate review; this reference does not establish distribution rights.

## JOY Agent Engine dependencies

- `ai` 7.0.92 — Apache-2.0; provider-neutral AI SDK Core used behind the JOY
  Agent Engine package boundary
- `@ai-sdk/openai-compatible` 3.0.43 — Apache-2.0; OpenAI-compatible provider
  adapter used for session-only BYOK transport
- `zod` 4.1.8 — MIT; runtime schema validation for agent boundaries

## Self-hosted editor fonts

The editor ships the following Fontsource packages at pinned versions in
`apps/editor-web/package.json`. Each package is licensed under the SIL Open
Font License 1.1 (OFL-1.1), and the package's `LICENSE` file remains available
in the installed dependency for audit and release attribution:

- `@fontsource-variable/inter` 5.2.6 — Inter Variable, Latin / Greek / Cyrillic
- `@fontsource-variable/vazirmatn` 5.2.6 — Vazirmatn Variable, Persian / Arabic / Latin
- `@fontsource/noto-sans-arabic` 5.2.6 — Noto Sans Arabic, Arabic / Persian / Latin
- `@fontsource/noto-naskh-arabic` 5.2.6 — Noto Naskh Arabic, Arabic / Persian / Latin
- `@fontsource-variable/cormorant-garamond` 5.3.1 — Cormorant Garamond Variable, Latin / Cyrillic
- `@fontsource-variable/playfair-display` 5.3.1 — Playfair Display Variable, Latin / Cyrillic
- `@fontsource/instrument-serif` 5.3.1 — Instrument Serif, Latin
- `@fontsource-variable/fraunces` 5.3.2 — Fraunces Variable, Latin
- `@fontsource-variable/source-serif-4` 5.3.2 — Source Serif 4 Variable, Latin / Greek / Cyrillic
- `@fontsource-variable/space-grotesk` 5.3.1 — Space Grotesk Variable, Latin
- `@fontsource-variable/syne` 5.3.1 — Syne Variable, Latin / Greek
- `@fontsource-variable/plus-jakarta-sans` 5.3.1 — Plus Jakarta Sans Variable, Latin
- `@fontsource-variable/montserrat` 5.3.1 — Montserrat Variable, Latin / Cyrillic
- `@fontsource-variable/jetbrains-mono` 5.3.1 — JetBrains Mono Variable, Latin / Greek / Cyrillic

The CSS is imported by `apps/editor-web/src/main.tsx`, so font files are
bundled into the application build rather than fetched from a CDN. The
complete license text and release attribution are shipped in
`apps/editor-web/public/licenses/fonts/OFL-1.1.txt` and
`apps/editor-web/public/licenses/fonts/FONT-ATTRIBUTIONS.md`. The catalog
metadata and compatibility aliases are code-owned in
`packages/project-schema/src/content-fonts.ts`.

Projects written before the migration may still contain retired Fontiran
family identifiers. They are treated as compatibility aliases and resolved to
the open local faces at render/export time; no retired font binaries ship in
the editor.

The former `apps/editor-web/public/fonts/` login-gate files were removed. The
login gate now uses the same bundled Fontsource Inter/Vazirmatn stack as the
editor, so there are no separate unverified font binaries in the artifact and
the Fontiran-specific asset redistribution gate is closed. Whole-artifact
owner/legal review remains a separate release decision.

## gl-transitions

- Project: [gl-transitions/gl-transitions](https://github.com/gl-transitions/gl-transitions)
- License: MIT (see `packages/transition-shaders/GL-TRANSITIONS-LICENSE`)
- Use: curated GLSL transition shaders vendored under `packages/transition-shaders/src/shaders/`
- Authors of included shaders are also recorded in `packages/transition-shaders/src/catalog.json` (`author` and `credit`)

Included shaders (35 from gl-transitions; author and licence as written in each file's own header):

- `fade.glsl` (Dissolve): gre, MIT
- `fadegrayscale.glsl` (Fade Grayscale): gre, MIT
- `wipeLeft.glsl` (Wipe Left): Jake Nelson, MIT
- `wipeRight.glsl` (Wipe Right): Jake Nelson, MIT
- `wipeUp.glsl` (Wipe Up): Jake Nelson, MIT
- `wipeDown.glsl` (Wipe Down): Jake Nelson, MIT
- `RadialWipe.glsl` (Radial Wipe): Xaychru, MIT
- `BrushWipe.glsl` (Brush Wipe): gre, MIT
- `Directional.glsl` (Slide): Gaëtan Renaudeau, MIT
- `SlideAwayRight.glsl` (Slide Away): lizhongjian, MIT
- `LeftRight.glsl` (Push from Right): zhmy, MIT
- `TopBottom.glsl` (Push from Bottom): zhmy, MIT
- `CrossZoom.glsl` (Cross Zoom): rectalogic, MIT
- `SimpleZoom.glsl` (Simple Zoom): 0gust1, MIT
- `ZoomInCircles.glsl` (Zoom Circles): dycm8009, MIT
- `Pinwheel.glsl` (Pinwheel): Mr Speaker, MIT
- `WhipSpin.glsl` (Whip Spin): gre, MIT
- `CircleCrop.glsl` (Circle Crop): fkuteken, MIT
- `HorizontalOpen.glsl` (Horizontal Open): martiniti, MIT
- `VerticalOpen.glsl` (Vertical Open): martiniti, MIT
- `Chessboard.glsl` (Chessboard): lql, MIT
- `windowslice.glsl` (Window Slice): gre, MIT
- `GlitchDisplace.glsl` (Glitch Displace): Matt DesLauriers, MIT
- `GlitchMemories.glsl` (Glitch Memories): Gunnar Roth, MIT
- `TvStatic.glsl` (TV Static): Brandon Anzaldi, MIT
- `Dreamy.glsl` (Dreamy): mikolalysenko, MIT
- `LinearBlur.glsl` (Linear Blur): gre, MIT
- `Overexposure.glsl` (Overexposure): Ben Zhang, MIT
- `EdgeGlow.glsl` (Edge Glow): Woohyun Kim, MIT
- `morph.glsl` (Morph): paniq, MIT
- `crosswarp.glsl` (Cross Warp): Eke Péter <peterekepeter@gmail.com>, MIT
- `ButterflyWaveScrawler.glsl` (Butterfly Wave): mandubian, MIT
- `Kaleidoscope.glsl` (Kaleidoscope): nwoeanhinnogaehr, MIT
- `Ripple.glsl` (Ripple): gre, MIT
- `InkBleed.glsl` (Ink Bleed): gre, MIT

JOY Media's own shaders (3), MIT, adapted from gl-transitions `FadeColor.glsl` by gre (MIT):

- `dipToBlack.glsl` (Dip to Black): JOY Media contributors, MIT
- `dipToWhite.glsl` (Dip to White): JOY Media contributors, MIT
- `dipToColour.glsl` (Dip to Colour): JOY Media contributors, MIT

`CrossZoom.glsl` and `GlitchDisplace.glsl` are changed for JOY Media: redundant `in` parameter qualifiers were removed so they compile in the editor. The shaders added in T-V08 come from gl-transitions commit `1fe42183109f1585efb7a282c9b6b1c459cd548f`; `InvertedPageCurl.glsl` (BSD 3 Clause) and `StereoViewer.glsl` (BSD 2 Clause) are not MIT and are not included.

## HTML overlay layout inspiration

Lower-third / title layout ideas were **re-authored** into ADR-0006 `joy-html-scene-1` packages (no OBS control panels, no wall-clock CSS, no remote fonts):

- [noeal-dac/Animated-Lower-Thirds](https://github.com/noeal-dac/Animated-Lower-Thirds) (MIT)
- [rse/lowerthird](https://github.com/rse/lowerthird) (MIT)
- Template ideas from [tomastimelock/web-overlay](https://github.com/tomastimelock/web-overlay)

## Optional Local Worker masking integrations

These projects are not vendored into the web application or VPS artifact.
Owners may install them on a paired Local Worker through the runner boundary
defined by ADR-0033.

- [facebookresearch/sam3](https://github.com/facebookresearch/sam3) — optional
  SAM 3.1 prompt/tracking adapter; gated checkpoint and custom SAM License.
- [facebookresearch/sam2](https://github.com/facebookresearch/sam2) — optional
  image/video segmentation adapter; Apache-2.0.
- [IDEA-Research/Grounded-SAM-2](https://github.com/IDEA-Research/Grounded-SAM-2)
  and [GroundingDINO](https://github.com/IDEA-Research/GroundingDINO) — optional
  text grounding for SAM 2; Apache-2.0.
- [ZhengPeng7/BiRefNet](https://github.com/ZhengPeng7/BiRefNet) — optional
  high-resolution matte model; MIT.
- [danielgatis/rembg](https://github.com/danielgatis/rembg) — used by the
  included image runner adapter; MIT. The package/model is installed and
  cached only on the Local Worker.

## Production runtime dependencies (current candidate)

- `mediabunny` 1.55.7 — MPL-2.0; used by the browser editor decoders under
  `apps/editor-web/src/media-observation/`. The full MPL-2.0 license text is
  shipped at `apps/editor-web/public/licenses/third-party/MPL-2.0.txt`. See
  `docs/reviews/joy-observation-decoder-selection.md` for the package-selection
  and source record.
- `nodemailer` 10.0.12 — MIT-0; API production dependency. This package is not
  bundled in the browser application.

## Shipped Agent Skills

- `skills/joy-film-craft/` — modified adaptation of [JamesDimachkie/make-the-film](https://github.com/JamesDimachkie/make-the-film)
  by James Dimachkie, licensed under Apache-2.0. Modified for JOY Media's bounded project
  inspection, single-revision scene placement, synchronous workprint inspection, one-repair
  circuit breaker, RTL `U+200C` shaping preservation, and decoded master delivery receipts.
  See `skills/joy-film-craft/NOTICE.md` for full attribution and Apache-2.0 Section 4 notices.

## Adapted OpenFilm modules

- Project: [openfilm/openfilm](https://github.com/openfilm/openfilm)
- Source commit / release: `da6c2f0` (`v0.5.7`)
- License: MIT License (`Copyright (c) 2026 OpenFilm contributors`)
- Vendored / adapted locations (MIT copyright and permission notices preserved in each file under `**/vendor/openfilm/` and `apps/desktop/src/main/acp/vendor/`; user-facing product strings scrubbed to JOY Media per upstream `TRADEMARK.md`):
  - `apps/desktop/src/main/acp/vendor/` — ACP agent definitions and external coding harness session runner (`agent-definitions`, `agents`)
  - `packages/agent-tools/src/vendor/openfilm/` — Point-to-Agent reference mark serialization and monitor draft box helpers (`prompt-reference`, `chat-marks`)
  - `packages/html-scene-runtime/src/vendor/openfilm/` — deterministic HTML scene host prelude, loopback folder server, non-destructive DOM overrides, ordered render-ahead pool, Windows commit-memory guard, and browser working-set monitor (`host`, `listen-local`, `folder-server`, `overrides`, `film-overrides`, `render-ahead`, `windows-memory`, `browser-memory`)
  - `packages/export-core/src/vendor/openfilm/` — progress-tied encoder watchdog, NVENC transient error detection, ProRes 4444 encoding option builders, and NLE motion/bake planning helpers (`encoder-wait`, `prores-encoders`, `nle-bake-plan`)
  - `packages/plugin-sdk/src/vendor/openfilm/` — Agent Skills `SKILL.md` frontmatter parser/validator and skill catalogue builder helpers (`skill-file`, `plugin-skills`)
  - `packages/timeline-engine/src/otio-interchange.ts` — NLE OpenTimelineIO interoperability adaptations (plain filesystem `target_url`, mirrored `Timeline.1`/`Stack.1` markers, frame-rate `RationalTime`, explicit `Stack.1.source_range`)
- Trademark notice: JOY Media is an independent product and is neither endorsed by nor affiliated with the OpenFilm project. Protocol identifier `openfilm-0.1` is referenced strictly for scene-runtime format compatibility.

## Adapted Hermes Agent patterns

- Project: [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)
- Source commits: `d02acbd7034a7ee0ef091ba471968e53535ae990` and `b1645bc40fa632d9a2abc3f683c8be608e53487f`
- License: MIT License (`Copyright (c) Nous Research`)
- Adapted locations in JOY Media (patterns re-authored in TypeScript for local-only desktop execution):
  - `apps/desktop/src/main/coding/checkpoints.ts` — checkpointing model adapted from `agent/checkpoints/manager.py` (`rev d02acbd7034a7ee0ef091ba471968e53535ae990`)
  - `apps/desktop/src/main/coding/coding-loop.ts` — bounded multi-step loop, segmented dispatch, guardrails, context pruning, and verification patterns adapted from `agent/conversation_loop.py`, `agent/tool_dispatch_helpers.py`, `agent/tool_call_batches.py`, `agent/tool_guardrails.py`, `agent/turn_tool_validation.py`, `agent/verification_evidence.py`, `agent/verification_stop.py`, and `agent/context_compressor_prune.py` (`rev b1645bc40fa632d9a2abc3f683c8be608e53487f`)
  - `apps/desktop/src/main/coding/workspace-boundary.ts` — workspace-context patterns adapted from Hermes Agent (`rev d02acbd7034a7ee0ef091ba471968e53535ae990`)
  - `apps/desktop/src/main/coding/workspace-tools.ts` — file/search/process tool designs adapted from `tools/builtin/files/`, `tools/terminal_tool.py`, and `tools/process_manage_tool.py` (`rev d02acbd7034a7ee0ef091ba471968e53535ae990`)
  - `apps/desktop/src/main/telegram/command-registry.ts` — command registry pattern adapted from `hermes_cli/commands.py` (`rev d02acbd7034a7ee0ef091ba471968e53535ae990`)

## ACP Multi-Agent Harness dependencies

- `@agentclientprotocol/sdk` 1.5.0 — Apache-2.0; Agent Client Protocol TypeScript SDK used in `apps/desktop` to communicate with local external coding agent harnesses over stdio NDJSON.

## Headless Scene Browser Runtime dependencies

- `playwright-core` 1.62.1 — Apache-2.0; browser automation library used by `packages/html-scene-runtime` and `apps/worker` to drive local Chromium/Edge/Electron instances for offline deterministic HTML scene rendering without bundling a test runner.

## Static landing site (`apps/site`) assets

- `apps/site/assets/fonts/Vazirmatn-VF.woff2` — Vazirmatn Variable v33.003 by Saber Rastikerdar, licensed under the SIL Open Font License 1.1 (OFL-1.1).
- `apps/site/assets/video/joy-media-v123-showcase.webm` soundtrack — music by Sascha Ende (`https://ende.app`), licensed under Creative Commons Attribution 4.0 International (CC BY 4.0).

## Adapted Google Creative Lab GemJam patterns

- Project: [googlecreativelab/agent-skills](https://github.com/googlecreativelab/agent-skills/tree/main/gemjam) (`gemjam/`)
- Source commit: `837d0592e5c22efb611826f5cc3ddb150f5eae91`
- License: Apache License, Version 2.0 (`Copyright 2026 Google LLC`)
- Apache-2.0 Section 4 Notice of Modifications (patterns re-authored for JOY Media's offline deterministic video/timeline architecture):
  - `packages/html-scene-runtime/src/beat-reactive.ts` — re-authored as pure, stateless `f(t)` TypeScript and browser ESM (`/__joy/libs/beat-reactive.js`) visual reaction envelopes and beat-grid helpers from `visual-stage.ts`, `gestures.ts`, `audio-harmonic-analysis`, and `symbolic-midi-and-theory`, with zero mutable state, zero wall-clock timers, and zero Web Audio APIs.
  - `packages/agent-tools/src/compact-grounding.ts` — adapted from `formatClipCompact` and `buildSongContext` for JOY Media integer `TimeUs` timestamps, honest beat-grid reporting, UTF-8 code-point-safe byte budgets, and Persian `U+200C` ZWNJ preservation.
  - `skills/joy-media-desktop/scripts/validate-scene.mjs` and the 4-layer skill structure under `skills/joy-media-desktop/` — adapted from `validate-clip.mjs` and GemJam's progressive-disclosure skill layout for offline `openfilm-0.1` scene validation (see `skills/joy-media-desktop/NOTICE.md`).
- Scope boundary: Zero `Tone.js`, `VexFlow`, `Essentia.js` (`AGPL-3.0`), or third-party sample recordings/models are included.

## Optional Local Open-Weight Model Bridges (`v1.2.3`)

JOY Media supports connecting separately installed, user-hosted local inference
servers over loopback HTTP (or explicitly opted-in RFC1918 LAN addresses).
Zero external server code, model weights, or runtime binaries are bundled in
JOY Media.

### Strata (optional external local LLM bridge)

- Project: [Niko1221/Strata](https://github.com/Niko1221/Strata)
- License: MIT License
- Integration boundary: optional user-hosted OpenAI-compatible local LLM server
  (default endpoint `http://127.0.0.1:8080/v1`) providing chat completions,
  vision, tool calls, and optional VRAM handoff endpoints (`/v1/unload`,
  `/v1/load`, `/v1/vram`).
- Zero Strata source code, binaries, or model weights are bundled or
  redistributed with JOY Media.
- Icon: `apps/editor-web/public/assets/ai-icons/strata.svg` is an original
  MIT-licensed geometric layered-strata mark created for JOY Media.

### WanGP (optional external local visual generation bridge)

- Project: [deepbeepmeep/WanGP](https://github.com/deepbeepmeep/WanGP)
- License: WanGP Community License 2.0
- Integration boundary (§7.4): JOY Media connects to a user-hosted WanGP server
  (`http://127.0.0.1:8000/mcp` or `http://127.0.0.1:7866/mcp`) solely as a
  separate process through JOY Media's cleanroom MIT TypeScript MCP v2.1
  Streamable HTTP client. Zero WanGP source code, models, weights, or binaries
  are bundled, linked into, or redistributed with JOY Media.
- Nominative disclosure (§7.3(b)): WanGP is an external third-party project by
  DeepBeepMeep distributed under the WanGP Community License 2.0. JOY Media is
  an independent, free, open-source MIT product and is neither affiliated with
  nor endorsed by DeepBeepMeep.
- Output sales notice (§6.2): Users who perform Direct Output Sales of media
  generated via their own WanGP instance should review WanGP Community License
  2.0 §6.2, including the `"Made with WanGP"` credit notice requirement where
  applicable.
- Icon: `apps/editor-web/public/assets/ai-icons/wangp.svg` is an original
  MIT-licensed cleanroom vector icon created for JOY Media; zero WanGP artwork
  or assets were copied.

## Release note (`v1.2.1`)

No new third-party runtime dependencies or bundled assets were introduced in JOY Media `v1.2.1`. All licenses and attributions above continue to apply.

## Release note (`v1.2.2`)

JOY Media `v1.2.2` adds the MIT-licensed Hermes Agent pattern adaptations documented under **Adapted Hermes Agent patterns** above. No new third-party runtime dependencies or bundled font/media licenses were introduced; all licenses and attributions above continue to apply.

## Release note (`v1.2.3`)

JOY Media `v1.2.3` adds optional client-side bridge integrations and original
MIT monochrome vector icons (`strata.svg`, `wangp.svg`) for user-hosted Strata
and WanGP servers as documented under **Optional Local Open-Weight Model Bridges**
above. No Strata or WanGP code, weights, binaries, or copyleft dependencies are
bundled. All licenses and attributions above continue to apply.

## Timeline ruler and zoom mathematical reference (OpenCut)

Adaptive timeline ruler interval selection, compact `MM:SS` / `Nf` frame label
hierarchy, device-pixel tick snapping, and logarithmic zoom slider / wheel
scaling curves in `apps/editor-web/src/timeline-ruler-scale.ts` and
`apps/editor-web/src/TimelineRuler.tsx` were re-authored for JOY Media's
rational microsecond (`TimeUs`) engine using mathematical patterns from:

- Project: [opencut-app/opencut](https://github.com/opencut-app/opencut) (commits `fdb4dff755faff2ee48efb673410438c55214046` and `e668010778568641babef2cc40be4703ae6916d6`)
- License: MIT (`Copyright 2025-2026 OpenCut`)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
