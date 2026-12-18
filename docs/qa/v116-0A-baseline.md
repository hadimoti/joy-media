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

Run `node tooling/qa/v116/run.mjs --verify-repairs` on the repaired build. It expects both Format entry points to open the existing dialog and every repair case to show its intended state. Run `node tooling/qa/v116/run.mjs --manual` to leave the isolated Showcase open until the test window closes.
Pass `--stage=<unpacked path>` when testing a candidate staged separately from an app already running.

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
- `native-46ec6e52/extra-fixtures/results.json` shows Animate's Spatial tab blocked after selecting Presets with no clip. The repair leaves the tab strip active while the target-dependent form controls stay disabled.
- `native-46ec6e52/workspace-tab-groups-debug.json` shows tablist roles and tab stops reverting after changing workspace presets. The repair attaches accessibility state when Dockview inserts the new wrapper into its group.
- Source observation uses the BT.601 matrix for AVC coded at 480, 486 or 576 lines in a landscape raster up to 720 pixels wide when matrix, primaries and transfer are untagged. Mediabunny otherwise supplies BT.709 on Chromium. The hint is limited to the observation decoder and retains the source's signaled range. Cropped web rasters, square or portrait rasters, tags and other codecs use the existing observation configuration. Monitor playback, proxies and export use their respective decode paths. The original C-078 pixel limits and additional real tagged, PAL, full-range and portrait fixtures cover the assumption.
- The four Window Focus commands move into their named panel content. The original native build focused each panel's Close button, and the staged baseline repair focused the tab header. Asset Library Storage and Joy Code Settings now use the shared dialog keyboard behaviour to move focus inside, keep Tab within the dialog, close on Escape and return focus. Original native action and focus witnesses are under `test-output/v116/0A/native-menu-baseline-reconciliation.json`.

The repaired native run is in `test-output/v116/0A/native-0ee3a3f5`. It recorded 52 ms first sampled video frame, 33 ms wheel, 30 ms drag and no sampled dropped frames. Its 418 ms longest task, 575 MiB process-memory growth and 10,577 additional listeners after three reopen cycles exceeded the provisional limits. Decoder concurrency remains unmeasured. Native memory/listener growth is an observation over the current test sequence and does not establish a leak.

The follow-up at `dff28f7e` includes process samples before warmup, after quick reopen cycles and after 68.9 s idle on the same Showcase view. The renderer count rose from two to five during the cycles and returned to two at idle. Renderer working set was 303 MiB before the cycles and 324 MiB at idle. GPU private memory was 534 MiB before the cycles and 540 MiB at idle. Separate forced-GC samples reduced the renderer listener count from 24,593 to 8,429 and held it near 8,433 over three more cycles. The raw results are `native-46ec6e52/process-memory-cycles.json`, `native-46ec6e52/process-memory-idle.json` and `native-80c97b62/reopen-metrics.json` under `test-output/v116/0A`.

## Coverage still open

The static file is an independent source-reference inventory. It records source positions, candidate labels, handlers, keyboard registrations and catalogs. It includes conditional controls that a renderer snapshot can miss. It needs case-by-case reconciliation with the rendered DOM, UI Automation and witnessed native actions. A source location is not a permanent action identity.

The full browser run at `dff28f7e` observed 938 distinct case IDs with no missing or extra results. It recorded 913 expected outcomes (including seven expected failures), 18 unexpected and seven skipped. The archived original renderer reproduced the five-versus-six session picker assertion and the compact MP4 preview intercepting Add. Unit runs reported 16,286 passes and 57 skips with a Vitest reporting RPC timeout in one shard. See `candidate-test-reconciliation.json`, `candidate-e2e.log`, and `baseline-browser-focused-v2.log` under `test-output/v116/0A`.

Native spot checks cover missing media, Reverse and Undo/Redo, linked/detached audio, bilingual captions, workspace persistence, 3D return focus and two physical displays. The synthetic proxy run exercises VFR and nonzero PTS. A complete legacy/upgrade and media-state matrix, physical 100% and 150% scaling, OS IME, peak decoder concurrency, GPU/worker faults, provider-backed acceptance and visual review remain open.

## Control verification matrix

Start the existing Playwright fixture API and editor web servers on loopback. Use the same checkout for the AST inventory, live catalog and browser run. Supply the unpacked candidate for the native IPC and shared-package registrations.

```powershell
node --test tooling/qa/v116/fixtures.test.mjs tooling/qa/v116/control-matrix.test.mjs
node tooling/qa/v116/inventory.mjs test-output/v116/0A/static-inventory.json
node tooling/qa/v116/control-catalog.mjs http://127.0.0.1:4173 apps/desktop/dist/joy-media-unpacked test-output/v116/0A/control-catalog.json
node tooling/qa/v116/control-matrix-run.mjs http://127.0.0.1:4173 test-output/v116/0A/control-catalog.json test-output/v116/0A/control-matrix-browser
node tooling/qa/v116/control-matrix.mjs test-output/v116/0A/static-inventory.json test-output/v116/0A/control-catalog.json test-output/v116/0A/control-matrix-browser/run.json test-output/v116/0A/control-matrix-report.json
```

Give each browser run a fresh output directory. The disposable context allows only its Vite origin. The report records explicit cases by registration, fixture state, input method and postcondition. It includes a list of registrations and source references without cases. Shortcut change-and-reset cases verify the configuration path. Shortcut reference cases verify the displayed group, key and description. The default transport cases separately verify global keyboard behavior.

To collect exact JSX event locations, start the editor server with the QA-only Vite config. The instrumented serve path records trusted handler calls and checks that a semantic match belongs to the case's catalog action before linking the AST row. Supporting handler calls and label-only candidates are reported separately.

```powershell
pnpm --filter @joy-media/editor-web exec vite --config ../../tooling/qa/v116/vite.witness.config.mjs --host 127.0.0.1 --port 4173
```

The contract config observes actual IPC handler, document command and Look compiler results inside Vitest. The reporter joins each observation to a passing test in the same source revision and preserves accepted and refused outcomes. Stock outcomes with substitute I/O and paired-title's editor-frame refusal are local contract evidence.

```powershell
$env:JOY_V116_CONTRACT_OUTPUT = Join-Path (Get-Location) 'test-output/v116/0A/control-contract'
New-Item -ItemType Directory -Path $env:JOY_V116_CONTRACT_OUTPUT -ErrorAction Stop
pnpm exec vitest run --config tooling/qa/v116/vitest.contract.config.mjs packages/commands/src packages/motion-core/src/looks/packs apps/desktop/src/main/ipc-handlers.test.ts apps/desktop/src/main/ipc-sign-in.test.ts apps/desktop/src/main/ipc-sign-in-attempts.test.ts apps/desktop/src/main/media-channel.test.ts --reporter=default --reporter=json --outputFile.json=test-output/v116/0A/control-contract/vitest.json
node tooling/qa/v116/control-contract-report.mjs test-output/v116/0A/control-contract test-output/v116/0A/control-catalog.json test-output/v116/0A/contract-run.json
```

The native menu runner accepts a separate unpacked stage and a distinct QA Electron executable. It uses a transparent, non-focusable window and an isolated profile. Its File > Export case probes the saved synthetic MP4 with FFprobe. Its Window cases check actual window state and closure. Append the contract and native `run.json` paths after the matrix report destination to reconcile evidence from all three runs.

The clamped-buffer reproduction runs Chromium with SwiftShader and a simulated reported 2048-pixel GPU cap. Start the same local editor server and use `node tooling/qa/v116/measure-clamped-surface.mjs http://127.0.0.1:4173 test-output/v116/0A/clamped-surface.json`. The repaired Pixi renderer retained the 2048 × 1152 buffer and RGBA sample while removing 32 backing-buffer writes per eight frames. The native longest task, working-set growth, listener growth and peak decoder concurrency still require their own measurements.
