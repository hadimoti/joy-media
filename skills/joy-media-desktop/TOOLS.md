# JOY Media Local Stdio MCP Tool Reference (`KIT-01` / v1.1.4)

Complete reference for external coding agents connecting to JOY Media's local stdio MCP server (`joy-media mcp`). See also [joy-film-craft](../joy-film-craft/SKILL.md) for end-to-end short-film authoring rules and [joy-media-assets](../joy-media-assets/SKILL.md) for local offline Asset Library discovery before cloud stock.

## Startup, CLI Flags & Transport

```sh
joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]
```

- **Windows space-safe spawning:** When installed under a path with spaces (e.g. `C:\Users\...\JOY Media\bin\`), prefer invoking `bin\joy-cli-node.exe "<install>\resources\app\cli\joy-media-bundle.mjs" ...` with `shell: false`, or `powershell.exe -NoProfile -File "<install>\bin\joy-media.ps1" ...`, or `cmd.exe /d /s /c ""...\bin\joy-media.cmd" ..."` with `windowsVerbatimArguments: true` (naive `cmd.exe /c` strips outer quotes when both launcher path and arguments contain spaces).

- **CLI flags & env fallbacks:**
  - `--projects-root <dir>` (env `JOY_MCP_PROJECTS_ROOT`): comma/semicolon-separated confined root directories for `.joyproj` folder access. Defaults to the directory containing `--sqlite-path`.
  - `--output-root <dir>` (env `JOY_MCP_OUTPUT_ROOT`): comma/semicolon-separated confined root directories for `joy_render` outputs. Defaults to `<dirname(sqlitePath)>/mcp-outputs`.
  - `--sqlite-path <file>` (env `JOY_MEDIA_SQLITE_PATH`, or `<JOY_MEDIA_HOME>/desktop/joy-media.sqlite3`): local SQLite catalog and MCP receipt/undo database.
- **Protocol versions & framing:**
  - `2025-03-26` (default): NDJSON (one JSON-RPC 2.0 object per line `\n`).
  - `2024-11-05`: LSP-style `Content-Length: <utf8-bytes>\r\n\r\n<json>` framing.
  - Max message size: `4 MiB` (`4194304` UTF-8 bytes, `JOY_MCP_MAX_MESSAGE_BYTES`). Strict UTF-8 decoding; stdout emits JSON-RPC responses only.
- **Handshake sequence:**
  1. Request `initialize` with `{ protocolVersion: "2025-03-26" | "2024-11-05", capabilities: {}, clientInfo: { name, version }, joyHostVersion?: "1.1.4", joyMinVersion?: "1.1.4" }`.
  2. Send notification `notifications/initialized` (no `id`) before calling `ping`, `tools/list`, or `tools/call`.

## Shipped MCP Tools (9 Tools)

### 1. `joy_capabilities`

Read-only capability discovery.

- **Arguments:** `{}` (`additionalProperties: false`)
- **Returns:** `{ ok: true, joyVersion, mcpProtocolVersions, confinement: { allowedProjectRoots, allowedOutputRoots }, host: { available, platform, renderPresets }, capabilities, sidecars, stockProviders, operations }` (`stockProviders` reports `{ id, label, supports, configured, source, docsUrl }`; zero key characters or secrets are ever returned)

### 2. `joy_project_open`

Read-only project head lookup (uses `?immutable=1` read-only SQLite for `.joyproj` folders).

- **Arguments:** `{ projectId?: string, projectPath?: string }` (`oneOf` `projectId` or `projectPath`; `projectPath` must stay inside `allowedProjectRoots` with zero symlinks/junctions or `..` segments).
- **Returns:** `{ ok: true, projectId, title, revision, sourceKind, summary: { width, height, fps, durationUs, tracksCount, visualTracksCount, audioTracksCount, clipsCount, captionsCount, scenesCount, assetsCount, visualObjectsCount } }` (`tracksCount === tracks.length`, covering both visual and audio tracks).

### 3. `joy_project_inspect`

Read-only full structural inspection.

- **Arguments:** `{ projectId?: string, projectPath?: string }`
- **Returns:** Snapshot fields plus `composition`, `tracks`, `clips`, `visualObjects`, `captions`, `scenes`, `assets`, `capabilities` (`supports3dScenes`, `supportsHtmlScenes`, `supportedOperations`, `renderPresets`, `geometry` sculta sidecar state), `sidecars`, and installed `fonts`.

### 4. `joy_targets_discover`

Paginated discovery of editable project target IDs or live stock media search (`kind: "stock"`).

- **Arguments:**
  - Project targets: `{ projectId?, projectPath?, kind?: "all" | "clips" | "tracks" | "markers" | "captions" | "scenes" | "objects" | "assets", offset?: integer >= 0, limit?: integer 1..100 }` (`projectId` or `projectPath` required).
  - Stock search: `{ kind: "stock", query: string, mediaKind?: "all" | "image" | "video", provider?: "all" | "pexels" | "pixabay" | "unsplash" | "coverr", limit?: integer 1..100, page?: integer >= 1, projectId?, projectPath? }` (`projectId`/`projectPath` optional).
- **Returns:**
  - Project targets: `{ ok: true, projectId, revision, kind, offset, limit, tracks, clips, objects, markers, captions, scenes, assets?, nextOffset? }`
  - Stock search: `{ ok: true, kind: "stock", query, mediaKind, page, items, configuredProviders, providerErrors }` (`items` contains public metadata `id, provider, providerAssetId, kind, title, author, authorUrl?, sourceUrl?, thumbnailToken, previewToken, width, height, durationSec?, mimeType, tags` — zero raw signed URLs cross MCP)

### 5. `joy_edit`

CAS-guarded, idempotent single-operation edit.

- **Arguments:**
  ```json
  {
    "projectId": "<id>",
    "expectedRevision": "<current-revision>",
    "idempotencyKey": "<unique-key>",
    "operation": {
      "kind": "text.setContent",
      "objectId": "title-1",
      "content": "JOY Studio — استودیو جوی"
    }
  }
  ```
- **Notes:** Optional `id` and `dependsOn: []` (must be empty for single-op MCP calls) are defaulted if omitted.
- **Returns:** `{ ok: true, projectId, previousRevision, revision, receiptId, operationKind, assetId?, clipId?, trackId?, sourceSha256?, attributionTracked?, attribution?, replayed }`
- **Supported `operation.kind` values (21 verified kinds):**
  - Timeline: `timeline.trimClip` (`compositionId, trackId, clipId, newStartUs, newEndUs`), `timeline.splitClip` (`compositionId, trackId, clipId, atUs`), `timeline.moveClip` (`compositionId, sourceTrackId, targetTrackId, clipId, newStartUs`), `timeline.removeClip` (`compositionId, trackId, clipId`), `timeline.insertExistingAsset` (`compositionId, targetTrackId, assetId, startUs, durationUs`)
  - Stock media (fused download, `.joyproj` stage, and placement): `stock.importAndPlace` (`stockId, trackId?, startUs?, durationUs?`) — returns `assetId`, `clipId`, `trackId`, `sourceSha256`, `attributionTracked?`, and `attribution` (`{ provider, author, authorUrl?, sourceUrl? }`)
  - Text:
    - `text.insertTemplate` (`templateId, content, startUs, durationUs, placementPreset: "center" | "top" | "upper" | "bottom" | "lower-third"`, plus optional `fontFamily, fontWeight (100..900), fontSizePx (8..512), color (#RGB|#RRGGBB), maxWidthPx (16..8192), shadow | textShadow ({ color, offsetX, offsetY, blurPx, opacity }), accentWord, accentColor, highlightSpans: [{ word, color } | { start, end, color }]`)
    - `text.setContent` (`objectId, content`)
    - `text.setTemplate` (`objectId, templateId`)
    - `text.setStyle` (`objectId`, plus any of `fontFamily, fontWeight, fontSizePx, color, maxWidthPx, shadow | textShadow, accentWord, accentColor, highlightSpans`)
  - Motion: `motion.setKeyframe` (`binding, key`), `motion.removeKeyframe` (`binding, timeUs`)
    - Exact canonical `motion.setKeyframe` payload:
      ```json
      {
        "kind": "motion.setKeyframe",
        "binding": {
          "ownerKind": "visual-object",
          "ownerId": "<object-id>",
          "propertyId": "opacity",
          "timeDomain": "composition"
        },
        "key": {
          "kind": "scalar",
          "timeUs": 0,
          "value": 0,
          "interpolation": "linear"
        }
      }
      ```
      - `binding.propertyId`: `"opacity"`, `"x"`, `"y"`, `"scaleX"`, `"scaleY"`, or `"rotationDeg"`. (Unambiguous shorthand `{ objectId, property }` is also normalized to `{ ownerKind: "visual-object", ownerId, propertyId, timeDomain: "composition" }`.)
      - `binding.ownerRef`: optional alternative to `ownerId` (`{ kind: "visual-object", ref: "<ref>" }`).
      - `key.kind`: `"scalar" | "angle" | "hue"`; `key.interpolation`: `"hold" | "linear" | "eased" | "bezier"` (optional `bezier: { x1, y1, x2, y2 }`).
    - Exact canonical `motion.removeKeyframe` payload: `{ kind: "motion.removeKeyframe", binding: { ownerKind, ownerId, propertyId, timeDomain }, timeUs }`.
  - Captions: `caption.setSegmentText` (`captionClipId, segmentId, text`), `caption.setSegmentTiming` (`captionClipId, segmentId, startUs, endUs`), `caption.setTemplate` (`captionClipId, templateId`), `caption.setBurnIn` (`enabled`)
  - Transitions: `transition.addAtJunction` (`outgoingClipId, incomingClipId, transitionId, durationUs`), `transition.remove` (`transitionId`)
  - 3D Scene placement (fused single-revision): `scene.importAndPlace` (`targetTrack, glbPath|scultaSource, startUs, durationUs, camera?, lighting?, take?`), `scene.placeScene` (`sceneId, targetTrack, startUs, durationUs`), `scene.placePreset` (`presetId, targetTrack, startUs, durationUs, camera?, lighting?`)

### 6. `joy_undo`

CAS-guarded, idempotent rollback of the latest edit.

- **Arguments:** `{ projectId, expectedRevision, idempotencyKey }`
- **Returns:** `{ ok: true, projectId, previousRevision, revision, undoneRevision, restoredRevision, receiptId, replayed }`

### 7. `joy_render`

CAS-guarded, path-confined offline render.

- **Arguments:**
  ```json
  {
    "projectId": "<id>",
    "expectedRevision": "<current-revision>",
    "idempotencyKey": "<unique-key>",
    "preset": "png",
    "outputPath": "<confined-output-root>/frame.png",
    "timeUs": 0,
    "async": false
  }
  ```
- **Allowed `preset` / `format`:** `png`, `rgba`, `mp4`, `prores`, `headless-png`, `headless-mp4`, `workprint` (synchronous zero-poll QC bundle with `quality`: `"standard"` | `"960x540"`, `rate`, `proofFrameIndex`, `strictRange`), and `master` (async submit; call `joy_render` with `{ projectId, deliver: true, jobId, maxWaitMs? }` once to collect the decoded delivery receipt — `expectedRevision`, `idempotencyKey`, and `outputPath` are optional when `deliver: true` and `jobId` are supplied, while remaining required when submitting a new render job).
- **Confinement:** `outputPath` must reside inside `allowedOutputRoots`, never contain symlinks/junctions or `..`, and never target inside a `.joyproj` folder.
- **Returns:** `{ ok: true, jobId, status: "running" | "completed", projectId, revision, preset, format, outputPath, bytes?, sha256?, workprintPath?, contactSheetPath?, seamFrames?, textCrops?, proofFrame?, audioPeakDb?, excerptOnly?, replayed }`

### 8. `joy_job_cancel`

Cancel an in-flight async `joy_render` job cleanly.

- **Arguments:** `{ jobId: string }`
- **Returns:** `{ ok: true, jobId, status: "canceled", outputPath?, partialFilePresent: false, alreadyCanceled? }`

### 9. `joy_list_operations`

Static compatibility registry view only.

- **Arguments:** `{}` (`additionalProperties: false`)
- **Returns:** `{ authority: "static-editor-operation-registry", availabilityScope: "static-descriptor", mcpExecution: "not-supported", operations, nativeOnlyCli }`
- **Note:** Always prefer `joy_capabilities` and `joy_edit` for live MCP execution; `joy_list_operations` reports `mcpExecution: not-supported` metadata only.

## Error Codes (`JOY_MCP_ERROR_CODES`)

- **Protocol / validation (`jsonrpc.error`):** `MCP_NOT_INITIALIZED`, `MCP_ALREADY_INITIALIZED`, `MCP_PROTOCOL_UNSUPPORTED`, `JOY_HOST_INCOMPATIBLE`, `JOY_HOST_UNAVAILABLE`, `MCP_MESSAGE_TOO_LARGE`, `MCP_INVALID_ARGUMENTS`, `MCP_PATH_CONFINEMENT_VIOLATION`
- **Tool execution (`result.isError: true`):**
  - `PROJECT_NOT_FOUND` — unknown `projectId` or invalid `.joyproj` folder.
  - `REVISION_CONFLICT` — includes `{ expectedRevision, actualRevision }`; stop, re-open/re-inspect project, and transition workspace state to `Conflict`.
  - `IDEMPOTENCY_CONFLICT` — `idempotencyKey` was previously committed with different arguments.
  - `OPERATION_VALIDATION_FAILED` — schema, constraint, or target mismatch (e.g., blank text or missing object ID).
  - `JOB_NOT_FOUND` / `JOB_NOT_CANCELLABLE` / `JOB_CANCELED` / `RENDER_FAILED` — render lifecycle errors.

## Independent Verification Checklist

1. Confirm target JOY Desktop `windowId` and bound `projectId` match before each tool call.
2. Read `joy_project_open` / `joy_project_inspect` to record baseline `revision` and verify original media assets remain untouched.
3. Run `joy_edit` with exact `expectedRevision` and unique `idempotencyKey`, then re-inspect to verify EN/FA UTF-8/ZWNJ content.
4. Run `joy_render` to a fresh file inside `allowedOutputRoots`, then independently decode/probe it with `ffprobe`, PNG/MP4 frame decode, or `joy-media verify export <file.mp4> --json`.
5. Run `joy_undo` when testing reversibility, re-render, and verify decoded baseline parity and unchanged original media SHA-256 hashes.
