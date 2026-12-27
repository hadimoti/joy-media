# `openfilm-0.1` HTML Scenes & Deterministic Beat Sync

Use this reference when authoring freeform offline `openfilm-0.1` HTML scenes for JOY Media via `joy_scene_write_html` and verifying frames via `joy_scene_inspect_frame`.

## 1. Deterministic `window.film` Contract

Every `openfilm-0.1` entry HTML must register `window.film` (or `globalThis.film`) with a pure, stateless `frame(t, mode)` function. Headless rendering (`ParallelChromiumSceneDriver` / `joy_render`) may seek frames out of order across parallel Chromium workers, so `frame(t)` must depend **only** on `t` (seconds) and constant inputs—never on `Date.now()`, `performance.now()`, `Math.random()`, `requestAnimationFrame` accumulators, or external network resources.

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/__joy/fonts/inter.css" />
    <link rel="stylesheet" href="/__joy/fonts/vazirmatn.css" />
    <style>
      html,
      body {
        margin: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
        background: #0b0d12;
        color: #f4f6fb;
        font-family: 'Inter Variable', 'Inter', sans-serif;
      }
      #stage {
        position: relative;
        width: 100%;
        height: 100%;
        display: grid;
        place-items: center;
      }
      .fa-title {
        direction: rtl;
        font-family: 'Vazirmatn Variable', 'Vazirmatn', sans-serif;
        font-weight: 700;
        font-size: 64px;
      }
    </style>
  </head>
  <body>
    <div id="stage">
      <div id="badge" class="fa-title" dir="rtl" lang="fa">داستان کوتاه آغاز می‌شود</div>
    </div>
    <script type="module">
      import { sampleBeatReaction } from '/__joy/libs/beat-reactive.js';

      // Measured beat timestamps in microseconds (TimeUs) from audio analysis.
      const BEAT_TIMES_US = [250_000, 750_000, 1_250_000, 1_750_000, 2_250_000];
      const badge = document.getElementById('badge');

      window.film = {
        duration: 3.0,
        width: 1920,
        height: 1080,
        async ready() {
          await document.fonts.ready;
        },
        frame(t, _mode) {
          const hit = sampleBeatReaction(t, BEAT_TIMES_US, { unit: 'us' });
          const scale = 1 + hit.pulse * 0.14;
          badge.style.transform = `scale(${scale.toFixed(4)})`;
          badge.style.opacity = String((0.75 + hit.accent * 0.25).toFixed(4));
        },
      };
    </script>
  </body>
</html>
```

## 2. Offline Virtual Mounts (`/__joy/...`)

`openfilm-0.1` scenes run behind a strict loopback CSP with zero external network access. Reference bundled fonts and libraries **only** through these local virtual mounts:

| Virtual Path                         | Purpose                                   | Notes                                                                                               |
| ------------------------------------ | ----------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `/__joy/fonts/vazirmatn.css`         | Persian / Arabic variable UI & title font | Rewrites `./files/*` automatically to `/__joy/fonts/vazirmatn/files/*`                              |
| `/__joy/fonts/inter.css`             | Latin variable sans-serif font            | Rewrites `./files/*` automatically                                                                  |
| `/__joy/fonts/noto-sans-arabic.css`  | Arabic / Persian sans fallback            | Also supports `/__joy/fonts/noto-sans-arabic/files/*`                                               |
| `/__joy/fonts/noto-naskh-arabic.css` | Arabic / Persian serif / Naskh face       | Also supports `/__joy/fonts/noto-naskh-arabic/files/*`                                              |
| `/__joy/libs/beat-reactive.js`       | Deterministic beat-reactive visual math   | Canonical ESM mount; aliases: `/__joy/libs/beat-reactive.mjs`, `/__joy/libs/beat-reactive/index.js` |
| `/__joy/libs/three/three.module.js`  | Offline Three.js ES module                | Also serves sibling files under `/__joy/libs/three/...`                                             |
| `/__joy/libs/gsap/index.js`          | Offline GSAP tween engine                 | Also serves files under `/__joy/libs/gsap/...`                                                      |

Never load `http://`, `https://`, or protocol-relative `//` URLs. Standard inline SVG XML namespaces (`http://www.w3.org/2000/svg`, `http://www.w3.org/1999/xlink`, `http://www.w3.org/1998/Math/MathML`, `http://www.w3.org/1999/xhtml`) are permitted.

## 3. Beat-Reactive Visual Sync (Zero Web Audio Inside HTML)

Headless `joy_render` captures visual RGBA frames via Chromium screenshots only; any sound created with `AudioContext`, `OfflineAudioContext`, or `Tone.js` inside an HTML scene is **not** captured in exported audio. Keep all music, SFX, and voiceover on timeline PCM tracks (`@joy-media/audio-core`), and pass measured beat timestamps (`beatTimesUs`) or a `BeatEnvelopeEstimate` object into `/__joy/libs/beat-reactive.js`.

Exported functions from `/__joy/libs/beat-reactive.js`:

1. `beatTimesUsToSeconds(beatTimesUs)` — Converts integer microsecond cues to deduplicated sorted seconds.
2. `extractCueSecondsFromEnvelope(envelope)` — Extracts `{ cuesSec, strengths, firstBeatSec, bpm }` from a `BeatEnvelopeEstimate` (honoring `silent: true` and `hasBeatGrid: false` without inventing BPM).
3. `computeBeatGridPosition(timeSec, options)` — Computes `{ barIndex, beatInBar, beatPhase, nearestBeatIndex, nearestBeatSec }` respecting `firstBeatSec` downbeat offset and `timeSignature`.
4. `snapTimeSecToBeatGrid(timeSec, options)` — Snaps `timeSec` to the nearest measured cue or grid beat within `toleranceSec`.
5. `activeCueIndicesAtTime(sortedCuesSec, timeSec, maxLookbackSec)` — $O(\log N + k)$ lookback query for active hits.
6. `evaluateLayerEnvelope(ageSec, options)` — Closed-form attack/hold/release envelope (`intensity`, `progress`, `scale`, `active`).
7. `sampleBeatReaction(timeSec, cuesOrEnvelope, options)` — Returns `{ pulse, accent, ripple, bloom, opening, beatIndex, timeSinceBeatSec, progressToNextBeat }` deterministically from `timeSec` alone.

Pass `{ reducedMotion: true }` when a calm or accessibility-safe visual curve is requested.

## 4. Bilingual EN/FA & RTL Shaping

- Set `dir="rtl"` and `lang="fa"` explicitly on Persian text elements and load `/__joy/fonts/vazirmatn.css`.
- Preserve literal `U+200C` (ZWNJ) inside Persian words such as `داستان کوتاه آغاز می‌شود` — never normalize it into spaces or strip it.
- Keep the JOY Media Desktop host shell strictly LTR (`dir="ltr"`).

## 5. Pre-Flight CLI Validation & Frame Verification

Before calling `joy_scene_write_html`, validate your raw HTML, scene directory, or JSON payload offline using the bundled zero-dependency validator (`../scripts/validate-scene.mjs`) against `../resources/html-scene-payload.schema.json`:

```sh
node <skill-dir>/scripts/validate-scene.mjs payload.json --json
node <skill-dir>/scripts/validate-scene.mjs scene-dir --json
node <skill-dir>/scripts/validate-scene.mjs - --json < scene.html
```

Exit codes: `0` = valid (`stdout` JSON), `1` = validation defects (`issues` array), `2` = CLI usage or unreadable input.

Coded errors checked offline:

- `SCENE_CONTRACT_MISSING` — Entry HTML lacks `window.film` / `globalThis.film` or `frame(t, mode)`.
- `SCENE_EXTERNAL_URL_FORBIDDEN` — External `http://`, `https://`, or protocol-relative `//` URL found.
- `SCENE_UNKNOWN_VIRTUAL_ASSET` — Unmounted `/__joy/...` path or traversal segment.
- `SCENE_WEB_AUDIO_UNEXPORTED` — `AudioContext`, `OfflineAudioContext`, or `Tone.js` detected inside HTML.
- `SCENE_FORBIDDEN_API` — `WebSocket`, `EventSource`, `navigator.requestMIDIAccess`, `localStorage`, `sessionStorage`, or `indexedDB` detected.
- `SCENE_PATH_TRAVERSAL` / `SCENE_MISSING_LOCAL_ASSET` — Unsafe relative path (`..`, `\`) or missing local file in directory / `files` map.
- `SCENE_PAYLOAD_SCHEMA` — Invalid dimensions (`width`/`height` in `[2, 7680]`), `fps` in `[1, 240]`, `durationUs >= 1`, `entryPath`, or required MCP fields.

After `joy_scene_write_html` succeeds, call `joy_scene_inspect_frame` at multiple timestamps (for example at a beat hit and mid-transition) and verify `consoleErrors: []`, `orphanedOverrideSelectors: []`, and clean typography/safe-area framing before rendering.
