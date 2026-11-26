# A06 speech runner and consent checkpoint - 26 November 2026

The latest product source is `9025bd72f72ba6ccaa669f44102237ded35f677d`. Two reviewed corrections are integrated locally. The broader A06 workflow and the original release plan remain active.

## Runner termination

Main commit `4b3132cc4d101f482132d9f2b866b1bc70c4eb23` fixes the shared local speech runner's completion handling. An actually spawned fixture child killed with SIGTERM exposed the old wait on a null exit code: it only returned after the test's cancellation fallback. A missing executable also produced an unhandled promise rejection. The unchanged old-source failures are retained.

The runner now observes close/error completion and captures errors immediately. Existing process-tree cancellation remains covered. Focused validation passed 49 tests with one existing skip across three files; Worker TypeScript, scoped ESLint, Prettier and diff checks passed. This proves process lifecycle behavior using synthetic local children, not speech inference.

Evidence: `C:\jgp\v113-g0-1795505014732\resume-a06-runner-termination-66c6e10a`. Sol's exact-source approval is `sol-source-review.json`, SHA-256 `f3814df8f6649d46be17a069d1443683832692a71f05684e810c4435273908d8`. Author commit: `3b0e7c5e9eb3585648a0ba1f3b353b205f866a76`.

## Explicit Persian consent

Main commit `9025bd72f72ba6ccaa669f44102237ded35f677d` changes the form and Desktop together. Desktop used to convert acknowledged general consent into personal-noncommercial consent. A meaningful failing test proved that a mismatched request was queued.

Sol held the first Desktop-only patch because the actual Persian form supplied that mismatch. A second failing component test reproduced the form problem and retained Persian ZWNJ text. The four-file correction derives one purpose, names personal, non-commercial use at the Persian checkbox, sends the same purpose in the request and consent, and rejects a mismatch before Desktop queues a job. English general consent and the existing consent resets remain covered.

Focused validation passed 136 tests in five files. Desktop and editor TypeScript, scoped ESLint, Prettier and diff checks passed. Evidence: `C:\jgp\v113-g0-1795505014732\resume-a06-explicit-speech-consent-66c6e10a`. Both earlier failures and the blocking review are retained. Final approval: `sol-r2-source-review.json`, SHA-256 `d2d9217573e0690db4675a8c4c44da85ee3f95f4c4c4e01bff018cd1d646ee36`. Author commit: `4c41784fc684a1dbea1f581da0962271bc478f8c`.

## Active plan

A05 remains isolated and unintegrated. Its initial core/CLI/Studio source passed review, and Inspector/Motion/Graph passed focused tests. The next review found a real lock gap: Inspector and Motion received a raw visual dispatcher, allowing a canonical transform write when any owning track was locked, including a lock applied during a drag. The authors are extracting the shared authoritative owner/lock check and adding real EditorSession regressions. Their revised source requires a fresh exact review before integration. The historical blocking review is `resume-a05-graph-bridge-cb63be5f-r1/sol-blocking-review.json`, SHA-256 `ffe17dccffe4bf8f93ed0829034803fb4643ef3df050fd8fba2bbdae8a165925`.

A06 headless dispatch remains in development. Four meaningful red tests show that current Worker/Studio transcribe and synthesize commands return usage instead of typed setup and consent errors. The isolated evidence is `resume-a06-cli-speech-dispatch-66c6e10a`. Planned dispatch must reuse the Worker runner, bind consent to a verified eligible project reference, preserve originals, publish only new validated output files, and support cancellation and machine output. These commands are not yet accepted.

The last complete clean CI and portable audio-window acceptance still belong to a95928d8 in [combined packaged acceptance](COMBINED-ACCEPTANCE-2026-11-26.md). They are not verification of the new speech commits. The next combined candidate needs its own full checks and actual packaged evidence.

G3 is active; G4 and G5 are pending. Continue the complete original plan, including broader transform workflows, actual English/Persian speech and captions, combined media cases, accessibility, installer/upgrade and final candidate gates. Preserve the first unexplained pre-consent failure for final disposition. Model installation, actual model terms/reference consent and trusted-environment acceptance remain separate from these source corrections.

The owner performs the eventual release upload. No upload, publication or push has occurred.
