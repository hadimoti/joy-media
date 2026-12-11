# NOTICE

This skill directory (`skills/joy-film-craft/`) includes a modified adaptation of:

- **Project:** `make-the-film`
- **Author:** James Dimachkie
- **Source:** https://github.com/JamesDimachkie/make-the-film
- **License:** Apache License, Version 2.0 (`Apache-2.0`)

## Notice of Modifications (Apache-2.0 Section 4)

`skills/joy-film-craft/SKILL.md` is a modified JOY Media adaptation of `make-the-film`.
Modifications for JOY Media v1.1.4+ include:

- Mapping the workflow to JOY Media's bounded inspection (`project inspect` / `joy_project_inspect`), single-revision scene placement (`scene import-glb` / `scene place-preset` / `joy_edit`), synchronous zero-poll workprint bundle (`render workprint` / `joy_render`), and bounded master delivery receipt (`render master` + `render status --deliver` / `joy_render`).
- Enforcing the hard turn budget, one-repair circuit breaker against the inspected revision, open-finding receipt persistence, honest measurement vs. listening reporting, and RTL Persian shaping with literal `U+200C` preservation.
- Shipping template-free guidance without upstream starter examples.

You may obtain a copy of the Apache License, Version 2.0 at:
https://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
