# Third-party notices for the JOY Media desktop package

The file paths in this notice are relative to the directory containing the packaged app's THIRD_PARTY_NOTICES.md.

## JOY Media

JOY Media source code is released under the MIT License. See the [project license](LICENSE).

## Bundled editor fonts

The packaged editor includes 14 Fontsource packages: Inter Variable (`@fontsource-variable/inter` 5.2.6), Vazirmatn Variable (`@fontsource-variable/vazirmatn` 5.2.6), Noto Sans Arabic (`@fontsource/noto-sans-arabic` 5.2.6), Noto Naskh Arabic (`@fontsource/noto-naskh-arabic` 5.2.6), Cormorant Garamond Variable (`@fontsource-variable/cormorant-garamond` 5.3.1), Playfair Display Variable (`@fontsource-variable/playfair-display` 5.3.1), Instrument Serif (`@fontsource/instrument-serif` 5.3.1), Fraunces Variable (`@fontsource-variable/fraunces` 5.3.2), Source Serif 4 Variable (`@fontsource-variable/source-serif-4` 5.3.2), Space Grotesk Variable (`@fontsource-variable/space-grotesk` 5.3.1), Syne Variable (`@fontsource-variable/syne` 5.3.1), Plus Jakarta Sans Variable (`@fontsource-variable/plus-jakarta-sans` 5.3.1), Montserrat Variable (`@fontsource-variable/montserrat` 5.3.1), and JetBrains Mono Variable (`@fontsource-variable/jetbrains-mono` 5.3.1). These fonts are licensed under the SIL Open Font License 1.1. See the complete [OFL-1.1 license](renderer/licenses/fonts/OFL-1.1.txt) and [font attributions](renderer/licenses/fonts/FONT-ATTRIBUTIONS.md).

## Mediabunny

Mediabunny 1.55.7 is used by the browser editor media decoders and is licensed under the Mozilla Public License 2.0. See the complete [MPL-2.0 license](renderer/licenses/third-party/MPL-2.0.txt) and the [Mediabunny v1.55.7 source](https://github.com/Vanilagy/mediabunny/tree/v1.55.7).

## gl-transitions

The editor includes vendored transition shaders from [gl-transitions/gl-transitions](https://github.com/gl-transitions/gl-transitions), licensed under the MIT License. See the complete [gl-transitions license](renderer/licenses/third-party/GL-TRANSITIONS-LICENSE).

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

## playwright-core

The Worker imports `playwright-core` 1.62.1 for its GPU preview host. It is licensed under the Apache License 2.0. See its [license](node_modules/playwright-core/LICENSE) and [third-party notices](node_modules/playwright-core/ThirdPartyNotices.txt).

## @agentclientprotocol/sdk

The Desktop ACP bridge imports `@agentclientprotocol/sdk` 1.5.0 for connecting local coding harnesses over stdio JSON-RPC. It is licensed under the Apache License 2.0. See its [license](node_modules/@agentclientprotocol/sdk/LICENSE).

## OpenFilm

JOY Media v1.2.1 adapts and vendors selected MIT-licensed runtime modules from OpenFilm (commit `da6c2f0`, MIT License, Copyright (c) OpenFilm contributors) for the ACP local-harness bridge, Point-to-Agent marks, `openfilm-0.1` offline HTML scene host, `SKILL.md` frontmatter parser, and NLE ProRes alpha baking helpers. Each adapted module retains its original MIT license header.

## Adapted Hermes Agent patterns

JOY Media v1.2.2 adapts MIT-licensed patterns from [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) (commits `d02acbd7034a7ee0ef091ba471968e53535ae990` and `b1645bc40fa632d9a2abc3f683c8be608e53487f`, MIT License, Copyright (c) Nous Research) for local-only desktop coding checkpoints (`checkpoints.ts`), bounded coding-loop dispatch/guardrails/verification (`coding-loop.ts`), workspace boundaries (`workspace-boundary.ts`), workspace tools (`workspace-tools.ts`), and Telegram command registration (`command-registry.ts`). Each adapted module retains its MIT attribution header.

## Adapted Google Creative Lab GemJam patterns

JOY Media v1.2.3 adapts Apache-2.0 patterns from [googlecreativelab/agent-skills](https://github.com/googlecreativelab/agent-skills/tree/main/gemjam) (commit `837d0592e5c22efb611826f5cc3ddb150f5eae91`, Copyright 2026 Google LLC) for stateless deterministic `f(t)` beat-reactive envelopes (`beat-reactive.ts`), compact `TimeUs` grounding (`compact-grounding.ts`), and offline `openfilm-0.1` scene validation (`validate-scene.mjs`). Zero `Tone.js`, `VexFlow`, `Essentia.js` (`AGPL-3.0`), or Web Audio dependencies are bundled.

## Timeline ruler and zoom mathematical reference (OpenCut)

JOY Media v1.2.3 adapts MIT-licensed mathematical patterns from [opencut-app/opencut](https://github.com/opencut-app/opencut) (commits `fdb4dff755faff2ee48efb673410438c55214046` and `e668010778568641babef2cc40be4703ae6916d6`, Copyright 2025-2026 OpenCut, MIT License) for adaptive timeline ruler intervals, `MM:SS` / `Nf` frame labels, device-pixel tick snapping, and logarithmic zoom curves.

## Optional Local Open-Weight Model Bridges (Strata & WanGP)

JOY Media v1.2.3 supports connecting user-hosted local servers over loopback HTTP or opt-in RFC1918 LAN. Zero Strata or WanGP source code, weights, or binaries are bundled or redistributed with JOY Media:

- **Strata** ([Niko1221/Strata](https://github.com/Niko1221/Strata), MIT License): optional external OpenAI-compatible local LLM server.
- **WanGP** ([deepbeepmeep/WanGP](https://github.com/deepbeepmeep/WanGP), WanGP Community License 2.0): external third-party project by DeepBeepMeep accessed solely as a separate process over MCP v2.1 HTTP (§7.4). JOY Media is an independent MIT project and is neither affiliated with nor endorsed by DeepBeepMeep. Users performing Direct Output Sales of WanGP-generated outputs should review WanGP Community License 2.0 §6.2 (`"Made with WanGP"` notice).

## Optional Persian Chatterbox speech checkpoint provenance

The local speech preflight does not verify the selected Persian Chatterbox checkpoint. The upstream [MIT license change](https://huggingface.co/ramin-mahmoodi/Chatterbox-Persian-Expressive/commit/db2ce3243b6e93af0b3e44bda1287cb530731a24) and [checkpoint record](https://huggingface.co/ramin-mahmoodi/Chatterbox-Persian-Expressive/commit/036bc77f73899e38a068c011ab554ae4b073e77b) identify a weights release with SHA-256 `6afe503b1b1202633ecaa3bc931358c26769d3532775cd4df1020ff014e53847` and size 2,143,989,752 bytes. Older checkpoints may have noncommercial terms. The engine, tokenizer, base weights, reference audio, and dependencies require separate review; this reference does not establish distribution rights.

## Showcase video soundtrack

The JOY Media website showcase video (`apps/site/assets/video/joy-media-v123-showcase.webm`) uses background music by Sascha Ende (`ende.app`), licensed under Creative Commons Attribution 4.0 International (CC BY 4.0).
