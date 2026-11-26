# JOY Media v1.1.3 - policy, recovery and UI progress

> **Latest continuation - 26 November 2026:** Read [combined packaged acceptance and audio correction](COMBINED-ACCEPTANCE-2026-11-26.md) first. Packaged UI/privacy/import/native/consent/plugin checks passed on cb63; the reviewed background fix, full CI and complete audio-window journey passed on a959. A05 CLI/Inspector/Motion/Graph work remains active and under review. The owner performs the eventual release upload.

26 November 2026, Asia/Tehran. Implementation is active. This checkpoint records completed work through `ff7d90963540745a937bb30d56617bc7897d4a3d`, while the owner's newer status/GIF/composer request is being implemented.

## Verified increment

Implementation remains active on the authorized JOY Media v1.1.3 takeover. The owner also requested two scoped Joy Code UI changes. This increment records completed work through product/UI commit `ff7d90963540745a937bb30d56617bc7897d4a3d`; the second status/GIF/composer change is actively being implemented and is not claimed complete.

Repository: `C:/Users/HadiMoti/.codex/worktrees/joy-media-v113-implementation/joy-media`, branch `codex/joy-media-v113`. Evidence root: `C:/jgp/v113-g0-1795505014732`. Earlier consent/renderer acceptance is in `docs/qa/v1.1.3/RESUME-2026-11-26.md`; the new chronological repository checkpoint is `docs/qa/v1.1.3/POLICY-RECOVERY-2026-11-26.md`.

### C03 policy invalidation: reproduced, fixed, independently reviewed, packaged green

The frozen native regression SHA-256 `98398a7bebbcf9dca67ba819d17318a74e87759996518e6fcc56d5b7edf3bd05` reproduced a stale visible preview and Apply after Settings revoked `timeline.write` on the old abde33c4 portable. `resume-native-policy-red-abde33c4-r1` preserves the intended failure, screenshot, trace, test snapshot, unchanged native head/receipt/Undo and no extra transport. No stale Apply click or unauthorized write occurred.

Product fix `b992f98b3e859cc8e64af223ad488c6891d98b6e` compares a pending prepared edit with its captured private policy digest, disables stale approval immediately, and clears only the matching pre-commit change/run/epoch, deferred acknowledgement, native capture and preview. It preserves already committing/verifying receipt reconciliation and the separate optional image-review consent controller. The typed message explains that settings changed, the preview was discarded, no edits were applied, and a new request is needed. It does not issue fresh approval authority.

Seven focused suites passed 66 tests, with editor typecheck, scoped lint, formatting and diff checks. Independent GPT-6.2 Sol approved the exact five source/unit hashes plus the frozen native regression. Review receipt: `resume-c03-sol-review-b992f98b.json`.

Full clean `pnpm verify:ci` at b992f98b passed: 1,043 files, 11,671 passing tests, 28 skipped; typecheck, lint, formatting, production build and dependency audit passed. Source remained clean and unchanged. The complete command took 539.755 seconds; the test-suite portion took 454.94 seconds. Evidence: `resume-ci-b992f98b-r1`.

Fresh portable build `resume-candidate-b992f98b-r1` passed all five stages and manifest/extraction/source guards. ZIP SHA-256: `a71e2e5b89cd8c2ad03d938b07ebdfbfea15317bfc8684214ed24ea1ce0bdf46`. This is a portable package; no new setup/upgrade acceptance is claimed.

The entire native approval spec passed 10/10 in 71.653 seconds, one worker and zero retries/skips/unexpected/flaky results: `resume-native-approval-b992f98b-r1`. It covers project sessions, competing session-index writer, loopback 401/402/429/503 failures, ordinary native Apply/Undo, the unchanged policy regression, pending-response cancellation/restart, and renderer-crash recovery.

The policy case automatically removed the old proposal without Apply. HTTP arrivals stayed at five and the full native head/receipts/Undo stayed identical through four 500 ms checks and permission restoration. Restoring permission did not restore old authority. Only a fresh prompt advanced requests to seven. Explicit Apply changed caption burn-in, receipts 2 to 3 and Undo 0 to 1; Undo restored the exact prior bundle, produced receipt 4 and cleared Undo. No more requests or state changes occurred on shutdown. Independent runtime receipt: `resume-c03-runtime-sol-review-b992f98b.json`.

### Consent compatibility and preserved first failure

The first b992 consent attempt failed before a prepared preview: its loopback fixture rejected an unexpected additional tool turn after validate_proposal; zero private images were sent. The later two serial cases did not run. Preserve `resume-observation-consent-b992f98b-r1` and its original trace and snapshot; the extra repair turn's cause remains unresolved.

One identical rerun at unchanged test SHA `391e9a53d835ce59d228610379e289994ad81046f139afc8f721a87eeaeb327b` passed all three cases in 18.403 seconds: `resume-observation-consent-b992f98b-r2`. Allow sent exactly four distinct decoded 320x180 JPEGs totaling 28,068 bytes only after consent. Cancel and stale Allow following media-read revocation sent no private request; total HTTP stayed 10 to 10 through live checks and close. The complete native head stayed unchanged. Independent parity receipt: `resume-c03-consent-parity-sol-review-b992f98b.json`.

Diagnostic-only commit `bfd8e937f8ddce9ea818c9f94042c6b68846a8e5` adds a finite allowlist of shape/category/boolean/error-code fields only on the already-rejected unexpected-turn branch. It changes no fixture flow or acceptance assertion and records no raw tool text, paths, prompts, arbitrary keys or image bytes. Exact test hash `dc84432b17ff50ec56cb97246210f0a837b17c0dd2408ae636480f0306712038` passed formatting, lint, standalone strict TypeScript and independent Sol review.

On the later ff7d9096 portable, all three instrumented consent cases passed on their first invocation in 17.010 seconds: `resume-observation-consent-ff7d9096-r1`. Source, archive, executable, Worker, owner-catalog and cleanup guards passed. This successful run does not erase the earlier unexplained failure.

### Two bounded SQLite capacity proofs: no storage defect reproduced

Both use the retained unchanged abde33c4 portable and isolated synthetic profiles. They limit only a small SQLite connection; they do not exhaust host disk or alter owner permissions.

1. Packaged CLI proof `resume-capacity-rollback-abde33c4-2IN0kd/verified.json` raised genuine SQLite error 13 during receipt insertion after transient head/Undo writes. The connection was capped at 30 pages of 4096 bytes (122,880 bytes). Explicit rollback completed without secondary failure; all seven tables, prior Undo and receipts exactly matched baseline. The public CLI returned its expected sanitized COMMAND_FAILED. The exact plan then committed once, replay was unchanged, and Undo restored the exact prior bundle. Receipts: 2 -> 2 -> 3 -> 3 -> 4. Every integrity/artifact/catalog guard passed. The earlier `...-fvbSmm` run preserves a harness assertion that incorrectly expected an internal code to be public; its independent rollback readback passed, but retry/replay/Undo were not reached.
2. Direct packaged-store diagnostic `resume-direct-store-capacity-abde33c4-IhOJ2k/observed.json` called actual SqliteProjectHeadStore.commitWithUndo with a valid bundle containing a bounded 1 MiB pluginData string. The connection cap was 13 pages (53,248 bytes). Actual head UPDATE raised SQLite error 13 while the transaction remained active. Explicit rollback completed, and the same original native error object escaped; no error masking occurred. Full schema, all six native tables, prior Undo, two receipts, integrity and guards were unchanged. This direct API diagnostic bypasses CLI/renderer approval and does not separately claim retry/replay.

The earlier 12 KB engine-only probe's automatic-rollback behavior did not reproduce in either actual product path. No storage product change is justified by those capacity results.

### A02 actual importer interruption: atomic recovery passed; staging cleanup remains open

A single independently reviewed bounded run on b992 is retained at `resume-package-import-kill-b992f98b-Zyqf5B/observed.json`. It used actual packaged `project package unpack` and two synthetic WAVs totaling 3,288 bytes. The preload paused after the real second stage fsync; an independent process confirmed the first immutable original existed, the second did not, and the full SQLite state had not changed. Parent/child PID, nonce and phase were checked before terminating only the owned importer.

After process death, full durable state, existing project/Undo and synthetic shared library remained unchanged. Exact same package/digest/key retry created one project, one receipt and two internal media records. Replay was a no-op. The first original was reused with its inode and bytes preserved. Receipt counts: 2 -> 2 -> 3 -> 3; integrity and all guards passed.

The run deliberately exited 2 because two original 1,644-byte .partial paths remained after retry and replay: one was a hard-link alias of the first final original, the other a standalone stage. It is not a complete cleanup pass and is not evidence of a corrupt or partially committed project. Independent review: `resume-a02-interruption-sol-review-b992f98b.json`. The evidence/profile has not been cleaned.

Next implementation is a conservative stage-only recovery rule using strict generated names, canonical scope and identity guards, and the existing process-liveness helper's confirmed ESRCH result. Live, PID-reused, inaccessible, unknown and special entries must remain. Preserve canonical-original ctime validation; do not weaken it to make concurrent cleanup pass. Scan bounds and progress through larger directories need explicit handling. No reclaimer source has been changed yet.

### Owner-requested Joy Code title UI: completed and visually verified

Commit `ff7d90963540745a937bb30d56617bc7897d4a3d` removes Joy Code's activity outlines around the dock title and panel and its yellow dot. It moves the existing PNG from the Settings row to immediately before the dock title, keeps it visible, rotates during actual work including cancel-pending, and stops at idle/approval/terminal states. Reduced motion remains supported. Other panels' cues and existing close/focus semantics remain scoped separately.

Five existing focused suites passed 37 tests; editor TypeScript, lint, formatting and diff checks passed. Independent Sol approved all seven exact hashes. A fresh portable passed build/manifest/extraction/source guards: `resume-candidate-ff7d9096-r1`, ZIP SHA-256 `654be2b00fa4295f766272e5370fdae9a299d4c9f0dc7a08e545296d95881d8d`. Full CI was last run at b992; do not relabel it as a full ff7 run.

Actual packaged visual evidence is `resume-joy-code-title-visual-ff7d9096-r1`: idle, working and awaiting-approval screenshots plus full-window image; PNG precedes the title, old Settings slot and yellow marker are absent, activity pseudo-elements are absent, transform changes only during work, and reduced-motion pauses it. This synthetic local-model check stops before Apply. The owner catalog, archive and source stayed unchanged, and owned-process cleanup passed. Independent receipt: `resume-joy-code-title-sol-review-ff7d9096.json`. Root inspected the screenshot and showed it to the owner.

### Current active work and next offline tasks

The owner then requested a single-line Joy Code status with `C:/Users/HadiMoti/Desktop/joycode-state.gif` before its text, no empty spacer below it, approval cards between status and composer, and automatic conversation scrolling as messages update. Layout/behavior implementation is active and uncommitted; no completion is claimed yet.

The supplied GIF is 2,363,287 bytes, 978x967, 90 frames, 40 ms each, 3.6 seconds, infinite loop, with transparency in every frame. Source SHA-256 `e3015d52f52bfb11e4b076c994e2a0f9ad2cdf1516febbbd3ffb61d0ed86040f` remains unchanged. A premultiplied-alpha resize produced a 30x30 GIF of 14,352 bytes (99.3927% smaller), all 90 distinct frames and original timing retained. Every decoded frame has transparent pixels/corners and no visible green matte. New asset `apps/editor-web/src/brand-assets/joycode-state.gif` SHA-256 `0bbb19142ecfc08b72e28276e8d72c90113c8e7373b37cf8ddc2957371308bf0` will display at 24px. A 407-byte transparent still `joycode-state-static.png`, SHA-256 `8292e26084ec026870bc9727b5d206bd09a314472272cbbe08a888b2b3e8398d`, preserves the exact alpha and visible first-frame colors for reduced motion. Metadata and copy receipts are in `resume-joycode-state-source-20261126`.

A12.2 retained plugin setter is a reproduced source-level gap: at unchanged b992, a captured EditorPluginHost.setProjectData writes its namespace after disable, after safe mode, and for an unknown plugin ID. Each performed one in-memory storage write; allowed controls passed. `resume-plugin-revocation-source-red-b992f98b-r1/observed.json` is an intended-red diagnostic using only an in-memory Map, not a GUI, arbitrary plugin execution or network proof. The only production caller is the bundled Demo panel, with no migration/maintenance caller. The bounded future fix must recheck current canMount before mutating, preserving previously stored data across disable.

Read-only follow-up also found global local-only policy guards/persistence but no visible Settings setter, and a refusal after draft clearing; packaged reproduction remains due. Actual packaged QC on a planted-fault media file plus clean moving control is another offline evidence gap. These are distinct from live paid-provider/model availability, owner-attended acceptance and exact-candidate external deployment approval.

Publication remains HOLD while authorized implementation and offline acceptance continue. No Git push, paid provider call, service restart, broad gbrain-pc synchronization or release publication occurred in this increment. The owner catalog remains SHA-256 `3daf7569cd829748063c2affaa711998dcdfada9e4c34d99817caeddef13c4ae`.

## Shared Gbrain checkpoint

The authenticated MCP appended this completed increment to `ops/joy-media-v113-implementation-2026-11-24` with request UUID `d2eb0e01-39ac-41b0-8810-43d66c029c83`, expected revision `5f6a7714-a6c0-44be-9169-88d6577f0a11`, and content origin `inferred`. New revision `9b32c427-6caa-4229-8403-1d0e7d20cf6d` was verified by exact full readback. The complete previous 100,038-character prefix remains; the new body is 113,477 characters and the appended heading occurs once. Intended and readback SHA-256 both equal `5684b42c9ae203612909635b520834c653c7464c939f77ac735dc12cbabab0bb`. Embedding and mention links were queued, not certified completed.

Evidence is `C:/jgp/v113-g0-1795505014732/resume-gbrain-policy-capacity-b992f98b-20261126`, containing the previous full page/body, exact request, write result and full verified page. The updater exited 0 after one guarded write. The read-only `gbrain doctor --json --fast` exited 0 with overall warnings because its named connection check skips database checks in fast mode. Raw output is `resume-gbrain-doctor-fast-policy-20261126.json`; no full DB health or repair is claimed.

Local receipt: `C:/Users/HadiMoti/Desktop/gbrain-pc/receipts/joy-media-v113-policy-ui-ff7d9096-2026-11-26.md`. Preserve later memory and workbench changes when correcting a checkpoint: read the current page/revision, use a new request UUID and compare-and-swap, and read back the full result. The prior full body is retained for scoped recovery. No broad PC sync or service restart was performed.
