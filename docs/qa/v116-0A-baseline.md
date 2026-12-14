# JOY Media 1.1.6 slice 0A

The baseline is JOY Media 1.1.5 at `2e8d72428a06353be33f01e6e0d41e585c1ab58c`. Build the renderer, desktop and worker from the same checkout and stage them with the existing unpacked target. Use new output directories or preserve old staging before invoking that target again.

```powershell
pnpm typecheck
pnpm --filter @joy-media/editor-web build
pnpm --filter @joy-media/desktop build
pnpm --filter @joy-media/worker build
pnpm --filter @joy-media/desktop package:unpacked
node --test tooling/qa/v116/fixtures.test.mjs
node tooling/qa/v116/inventory.mjs test-output/v116/0A/static-inventory.json
node tooling/qa/v116/run.mjs
```

Run `node tooling/qa/v116/run.mjs --verify-repairs` on the repaired build. It expects both Format entry points to open the existing dialog and the five repaired defects to be absent. Run `node tooling/qa/v116/run.mjs --manual` to leave the isolated Showcase open until the test window closes.

The runner uses Electron 44.3.0 with the staged production renderer and compiled main, preload and worker. It applies scratch home, profile, AppData, project, download and temporary paths before importing Electron main. It rejects a library root outside its synthetic home. Each run gets a new directory under `test-output/v116/0A`. Keep that directory for evidence. The test bootstrap blocks remote HTTP(S) requests in the renderer. The fixture supplies no credentials and performs no provider calls.

## Baseline observations

The observed results below are under `test-output/v116/0A/native-5b5eaba6`. The app ran on the primary 3840 × 2160 display at 175%. The viewport was 2195 × 1187 CSS px. One separate Agent Desktop run under `manual-3afbc135` produced a native screenshot and observed the Showcase entry open through UI Automation.

| Case                     | Baseline                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Shell and monitor Format | One reachable trigger at each of the two locations                                                                                    |
| Dock navigation          | Ten mounted custom tab labels without tab-role ancestors                                                                              |
| Monitor wheel            | Horizontal-only Shift wheel is ignored. Plain vertical wheel changes zoom.                                                            |
| Timeline DSP status      | Inserting an empty audio track yields ready indicators whose accessible labels assert active processing. Undo removes the test track. |
| Timeline track header    | At 168 CSS px, the hover controls and track name overlap. Controls cannot receive pointer input before hover.                         |

The media manifest records SHA-256 for ten disposable files. The native run starts an empty project and imports and places a numbered CFR video, a numbered VFR video, a synthetic stereo-impulse WAV and a still image. It also opens the app's built-in Timeline Elements Showcase. Long media, distinct same-name media, bilingual caption files and a Joy Code attachment are copied and hashed for further scenarios. Their presence does not establish that the app exercised them.

Budgets are in `tooling/qa/v116/performance.mjs`. Each metric has a measured value or an explicit unmeasured status. The baseline recorded input, video presentation, process memory, renderer listeners and renderer long tasks. The concurrent broad test suites add load, so these numbers need a quiet-machine repeat before they set a regression reference.

## Bounded repairs

- The dock exposes named tabs and a separate Close button. Each group maintains one selected tab. Arrow keys, Enter and Space activate the intended panel.
- The monitor uses horizontal Shift-wheel on Windows when there is no vertical delta. It leaves plain horizontal scrolling unconsumed.
- Track labels and controls use separate rows. All five controls passed hit tests at the 120 CSS px minimum. An empty track no longer reports active processing. The test Undo removes the seeded empty track.
- The Monitor Format trigger reads the current popup from the editor context. `native-20a2f64d` first showed the dialog open while the Monitor trigger still reported collapsed. The separate physical/UIA run recorded that mismatch in `native-5e725dbb/candidate-showcase-monitor-format-uia.json`.

The repaired native run is in `test-output/v116/0A/native-0ee3a3f5`. It recorded 52 ms first sampled video frame, 33 ms wheel, 30 ms drag and no sampled dropped frames. Its 418 ms longest task, 575 MiB process-memory growth and 10,577 additional listeners after three reopen cycles exceeded the provisional limits. Decoder concurrency remains unmeasured. Native memory/listener growth is an observation over the current test sequence and does not establish a leak.

## Coverage still open

The static file is an independent source-reference inventory. It records source positions, candidate labels, handlers, keyboard registrations and catalogs. It includes conditional controls that a renderer snapshot can miss. It needs case-by-case reconciliation with the rendered DOM, UI Automation and witnessed native actions. A source location is not a permanent action identity.

The runner does not yet cover all legacy/upgrade and missing/proxy/linked/reversed fixture states, all locales and DPI modes, peak decoder concurrency, GPU/worker faults or provider-backed acceptance. The broad browser and unit test results, exhaustive input matrix and visual review must accompany any slice acceptance. No 7A or release acceptance follows from this baseline.
