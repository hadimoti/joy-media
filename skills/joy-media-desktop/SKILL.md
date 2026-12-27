---
name: joy-media-desktop
description: Operate JOY Media v1.2.2 on Windows Desktop via local stdio MCP (`joy-media mcp`) and native UI with strict window/workspace verification, offline-first asset discovery, CAS revision safety, bilingual EN/FA RTL support, original-media preservation, and independent export verification.
---

# JOY Media Desktop

Use this skill when driving JOY Media on Windows Desktop through the local stdio MCP server (`joy-media mcp`) or bounded Desktop IPC workflows. Read [TOOLS.md](./TOOLS.md) for full tool schemas, `joy_edit` operation payloads, protocol framing, and error codes. For making an open-brief short film end to end in three host turns plus at most one batched repair, pair this guide with [joy-film-craft](../joy-film-craft/SKILL.md). For finding local offline assets (3D GLBs, HDRIs, PBR textures, LUTs, VFX, 2D graphics, SFX/ambience/music) before using cloud stock, pair with [joy-media-assets](../joy-media-assets/SKILL.md).

## 1. Window & Workspace Identification

Before opening, inspecting, or editing any project, verify the target JOY Media Desktop window and confined workspace:

1. **Bind `windowId` and project identity:** Confirm the live Desktop `windowId`, window title, bound `projectId`, and disposable or explicitly assigned folder confinement (`--projects-root`, `--output-root`, `--sqlite-path`). Never send edits to an unidentified, destroyed, or mismatched window.
2. **Lifecycle cancellation:** Bind operations to the Desktop window's lifetime (`AgentRequestRegistry` / `cancelWhenPageGoes`). If the window reloads (`did-start-loading`), crashes (`render-process-gone`), or closes (`closed`), abort in-flight MCP/IPC requests immediately and re-verify before continuing.
3. **Never infer state from handshake alone:** A successful `initialize` or `ping` establishes protocol framing only—never project identity, revision currency, edit success, or output validity.
4. **Stay inside disposable/assigned roots:** Never touch real user profiles, installed JOY Media program files, `%APPDATA%\@joy-media`, or unassigned `Documents\JOY Projects`. Use isolated `JOY_MEDIA_HOME` / `USERPROFILE` / `APPDATA` / `LOCALAPPDATA` directories for test runs.

## 2. Workspace States

Always track and respect the four workspace states:

- **`Unavailable`:** No verified JOY Desktop window or confined project is reachable (or `initialize` / `joy_capabilities` returns `JOY_HOST_UNAVAILABLE`). Do not guess paths or execute writes; ask for an explicitly confined disposable project or report unavailability.
- **`Observed`:** The target `windowId` and project (`projectId`, `revision`, `sourceKind`) are confirmed via `joy_project_open`, `joy_project_inspect`, or `joy_targets_discover`. Record `projectId` and `revision` before preparing any mutation.
- **`Writable`:** The task explicitly authorizes edits, the target `windowId` and `projectId` match an active JOY Desktop window inside `--projects-root`, and every mutation carries exact `expectedRevision` and a unique `idempotencyKey`.
- **`Conflict`:** A write fails with `REVISION_CONFLICT` (returning `actualRevision`), or the Desktop window reloads/changes project. Stop writing immediately, re-read the project via `joy_project_open` / `joy_project_inspect`, inspect intervening changes, and never retry blindly against a stale revision.

## 3. Local Stdio MCP Entrypoint & Tools

Start the local stdio MCP server with explicit confinement flags:

```sh
joy-media mcp --projects-root <confined-projects-dir> --output-root <confined-outputs-dir> --sqlite-path <profile.sqlite>
```

- **Protocol versions:** `2025-03-26` (NDJSON, default) and `2024-11-05` (`Content-Length` framing). Host semver `1.1.4`; max 4 MiB JSON-RPC message; stdout carries JSON-RPC frames only.
- **Live shipped MCP tools (9 total):**
  - `joy_capabilities` — Inspect host version, supported MCP protocol versions, active `allowedProjectRoots` / `allowedOutputRoots`, render presets, configured `stockProviders` status (boolean/source only; zero key characters disclosed), and supported edit operations.
  - `joy_project_open` — Open a saved project by `projectId` or confined `projectPath` (read-only `?immutable=1` SQLite for `.joyproj`) and read `revision` and summary.
  - `joy_project_inspect` — Inspect composition dimensions, tracks, clips, `visualObjects`, captions, 3D scenes, assets, `capabilities` (`geometry` sidecar + supported ops/presets), and `fonts`.
  - `joy_targets_discover` — Paginate addressable project targets (`clips`, `tracks`, `markers`, `captions`, `scenes`, `objects`, `assets`) or search configured stock media via `kind: "stock"` (`query`, optional `mediaKind`, `provider`, `limit`, `page`; `projectId` optional).
  - `joy_edit` — Apply one schema-validated operation (`dependsOn: []`, including fused `scene.importAndPlace`, `scene.placeScene`, `scene.placePreset`, and `stock.importAndPlace` to download, stage into `.joyproj`, and place stock media onto a timeline track in one atomic commit) under CAS `expectedRevision` and `idempotencyKey`.
  - `joy_undo` — Roll back the latest committed edit under CAS `expectedRevision` and `idempotencyKey`.
  - `joy_render` — Render deterministic `png`, `rgba`, `mp4`, `prores`, `headless-png`, `headless-mp4`, zero-poll QC `workprint`, async `master`, or bounded `deliver: true` master delivery into confined `allowedOutputRoots`.
  - `joy_job_cancel` — Cancel an async `joy_render` job cleanly with zero partial artifact (`partialFilePresent: false`).
  - `joy_list_operations` — Static editor operation registry compatibility view (`mcpExecution: not-supported`; use `joy_capabilities` and `joy_edit` for live MCP execution).

See [TOOLS.md](./TOOLS.md) for complete schemas, arguments, and error handling.

## 4. CAS Revision & Idempotency Safety

1. Read current `revision` via `joy_project_open` or `joy_project_inspect` before every mutation.
2. Supply exact `expectedRevision` and a fresh `idempotencyKey` on `joy_edit`, `joy_undo`, and `joy_render`.
3. Replaying the exact same `(projectId, idempotencyKey, arguments)` returns `replayed: true` without duplicating the edit; reusing an `idempotencyKey` with different arguments fails with `IDEMPOTENCY_CONFLICT`.
4. On `REVISION_CONFLICT`, read `actualRevision`, re-inspect the project, and decide intentionally; use `joy_undo` for reversible rollback.

## 5. Bilingual EN/FA & UI Shell Direction Rules

- **Strictly LTR UI Shell:** Keep the JOY Media Desktop shell, top header, menus, docks, and tabs left-to-right (`dir="ltr"`) using graphite dark tokens (`#000000` app canvas, `#262626` panels/tabs, `#191919` boxes/cards).
- **Bilingual Content Fidelity:** Project titles, `text.setContent`, `text.insertTemplate`, and captions (`caption.setSegmentText`) support English and Persian RTL (`dir="auto"`, Unicode NFC normalization, preserving ZWNJ `U+200C`). Always inspect after writing to verify exact string preservation.

## 6. Original Media Safety & Honest Output Verification

- **Preserve originals:** Never overwrite, rename, or delete imported source media or project-owned originals. `joy_render` outputs are confined to `--output-root` and strictly refused inside `.joyproj` directories (`MCP_PATH_CONFINEMENT_VIOLATION`).
- **Offline-first Asset Library & scoped stock network boundary:** Project opens, edits, and renders run offline with zero external network requests. Check the local offline Asset Library first via [joy-media-assets](../joy-media-assets/SKILL.md) (and `joy-media assets list --library <dir> --search <term> --json`) before calling cloud stock actions (`joy_targets_discover` with `kind: "stock"`, `joy_edit` with `stock.importAndPlace`, or `joy-media stock ...`), which contact configured stock providers (`pexels`, `pixabay`, `unsplash`, `coverr`). Never modify or overwrite files inside the local Asset Library.
- **Honest verification:** Separate each claim in your final report:
  1. Handshake (`initialize` / `ping` / `tools/list`)
  2. Window binding + observed `projectId` and `revision`
  3. Edit/undo receipt (`previousRevision` -> `revision`, `idempotencyKey`)
  4. Render receipt (`outputPath`, `bytes`, `sha256`)
  5. **Independent decode verification:** Probe/decode delivered artifacts with `ffprobe`, full PNG/MP4 frame decode, or `joy-media verify export <file.mp4> --json` (and compare pre/post pixels or hashes) before claiming delivery.

## 7. `openfilm-0.1` HTML Scenes, Beat Sync & Pre-Flight Validation

When authoring freeform offline HTML motion scenes via `joy_scene_write_html` and verifying frames via `joy_scene_inspect_frame`:

- Read [references/openfilm-html-scenes-and-beat-sync.md](./references/openfilm-html-scenes-and-beat-sync.md) for the stateless `window.film.frame(t, mode)` contract, `/__joy/fonts/*` & `/__joy/libs/*` virtual mounts (including `/__joy/libs/beat-reactive.js`), and bilingual RTL `Vazirmatn` + `U+200C` shaping.
- Match [resources/html-scene-payload.schema.json](./resources/html-scene-payload.schema.json) for `joy_scene_write_html` payloads and `AgentHtmlSceneRecordV1` records.
- Never use `AudioContext`, `Tone.js`, or external `http(s)://` URLs inside HTML scenes; keep audio on timeline PCM tracks (`@joy-media/audio-core`) and drive visuals deterministically from measured `beatTimesUs`.
- **Verification Steps:** Run `node <skill-dir>/scripts/validate-scene.mjs <scene-or-payload> --json` (must exit `0` with `valid: true`) before `joy_scene_write_html`, then visually check rendered frames with `joy_scene_inspect_frame` (`consoleErrors: []`, `orphanedOverrideSelectors: []`).

## v1.2.2 surfaces

Confirm flags with `joy-media <command> --help`. Additional v1.2.x surfaces:

- `joy-media assets list|import|inspect` + [joy-media-assets](../joy-media-assets/SKILL.md) (`_index/find-assets.mjs`) for local offline discovery across 37,134 categorized assets before cloud stock.
- `joy-media agent chat|run|probe|config|provider|model|slot|models` drives the built-in Joy Agent (`run` mutates only with `--apply`; never pass API keys on the command line).
- `joy-media stock auth|search|pull`, `joy-media worker status|speech|upscale|denoise`, `joy-media render cover|gif|sequence|storyboard|bus`, `joy-media catalog list|show`, `joy-media job start|list|show|wait|cancel`, `joy-media qc <file>`, `joy-media doctor` / `doctor-local`, `joy-media workflow list|inspect`, and `joy-media graph inspect`.
