# NOTICE

This skill directory (`skills/joy-media-desktop/`) includes modified adaptations of:

- **Project:** `googlecreativelab/agent-skills` (`gemjam/`)
- **Author:** Google LLC (`Copyright 2026 Google LLC`)
- **Source:** https://github.com/googlecreativelab/agent-skills/tree/main/gemjam
- **Source Commit:** `837d0592e5c22efb611826f5cc3ddb150f5eae91`
- **License:** Apache License, Version 2.0 (`Apache-2.0`)

## Notice of Modifications (Apache-2.0 Section 4)

The following files in `skills/joy-media-desktop/` are JOY Media v1.2.3 adaptations inspired by Google Creative Lab's `gemjam` skill architecture and offline CLI validator:

- `skills/joy-media-desktop/scripts/validate-scene.mjs` — Adapted from `gemjam/skills/symbolic-midi-and-theory/scripts/validate-clip.mjs` into a zero-dependency Node ESM pre-flight validator for JOY Media `openfilm-0.1` HTML scenes, scene directories, `joy_scene_write_html` MCP payloads, `AgentHtmlSceneRecordV1`, and `SceneManifestV1` files.
- `skills/joy-media-desktop/SKILL.md`, `references/openfilm-html-scenes-and-beat-sync.md`, and `resources/html-scene-payload.schema.json` — Adapted to the 4-layer progressive-disclosure skill layout (`SKILL.md`, `references/`, `resources/`, `scripts/`) for deterministic offline HTML scenes and `/__joy/libs/beat-reactive.js` synchronization.

No `Tone.js`, `VexFlow`, `Essentia.js` (`AGPL-3.0`), or third-party sample recordings/models are included in this skill directory or in JOY Media.

You may obtain a copy of the Apache License, Version 2.0 at:
https://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
