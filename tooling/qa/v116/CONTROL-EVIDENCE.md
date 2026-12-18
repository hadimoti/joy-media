# Phase 0A control evidence

The matrix assigns a case to a registered action. A rendered source marker locates a control at a JSX source position. A trusted handler event binds that source position to the registered action only if its runtime identity also matches. Names alone supply investigation candidates. Duplicate controls keep their snapshot positions and stale markers stay open. Contract cases and production native receipts can prove a registered action without a JSX binding.

Run from the worktree root. Start the witness Vite server from the editor package in a separate terminal:

```powershell
pnpm --dir apps/editor-web exec vite --config ../../tooling/qa/v116/vite.witness.config.mjs --host 127.0.0.1 --port 4543 --strictPort
```

Generate artifacts for the same source and stage. Substitute a fresh output directory and the path to the exact disposable stage.

```powershell
$qa = 'test-output/v116/0A'
$stage = "$qa/staged-distinct-view-0a"
node tooling/qa/v116/inventory.mjs "$qa/static-inventory.json"
node tooling/qa/v116/control-catalog.mjs http://127.0.0.1:4543 $stage "$qa/control-catalog.json"
node tooling/qa/v116/control-matrix-run.mjs http://127.0.0.1:4543 "$qa/control-catalog.json" "$qa/control-browser-run"
node tooling/qa/v116/control-matrix.mjs "$qa/static-inventory.json" "$qa/control-catalog.json" "$qa/control-browser-run/run.json" "$qa/control-combined.json"
node --test tooling/qa/v116/control-matrix.test.mjs tooling/qa/v116/native-control-evidence.test.mjs
```

Reconcile existing native View and hub receipts with the catalog and inventory from their actual source revision. Each receipt lives alongside its own `source.json` with the source commit and staged renderer SHA. The example uses the previously captured `e4637a67` evidence.

```powershell
$qa = 'test-output/v116/0A'
$routes = "$qa/native-mcp-route-matrix-e4637a67"
node tooling/qa/v116/native-control-evidence.mjs "$qa/control-catalog-e4637a67.json" "$qa/native-control-input.json" "$routes/mcp-route-evidence.json" "$routes/mcp-media-tab-reconciliation.json" "$qa/native-mcp-fullscreen-e4637a67/mcp-fullscreen.json"
node tooling/qa/v116/control-matrix.mjs "$qa/static-inventory-e4637a67.json" "$qa/control-catalog-e4637a67.json" "$qa/control-matrix-source-e4637a67/run.json" "$qa/control-combined-e4637a67.json" "$qa/native-control-input.json"
```

Use `registrationsWithoutPass` for named coverage and `verifiedSourceActions` for proven JSX handlers. Inspect `runtimeControls` for individual visible occurrences and `sourceCandidates` for unmatched or dynamic controls. Earlier witness formats remain visible in `historicalSourceClaims`. An earlier failed attempt and a valid retry remain distinct cases. Read the underlying postcondition before treating a contract refusal or a UI operation as verified.

## Version 3 mixed-source reconciliation (0A-02)

V2 runs remain readable as diagnostics, preserving their source claims, original failures and retries. They cannot accept the new source gate without candidate qualification, class dispositions and inspected receipt payloads. An incomplete report is written and the CLI exits 1. Do not remove unresolved rows to pass.

The independent static inventory includes tracked and nonignored untracked runtime TypeScript sources. It records whole-file and exact-reference hashes, including passive landmarks seen by the DOM inventory. A dirty source file changes the inventory digest even when HEAD is unchanged. The catalog records independently collected shipped-member manifests, including timeline, graph and artifact commands. Constants such as storage keys still require audited retained-data dependency evidence.

### Freeze the required cases independently

1. Complete 0A-01 for the exact isolated candidate. Record its provenance manifest hash as `build_identity`, with executable/process/window, renderer, main, preload, worker and isolated profile evidence.
2. Collect the current inventory and catalog. Prepare and independently review the required control × state × input × variant case list before acceptance. Keep applicable pointer, keyboard, native semantic, rejection/disabled, history and recovery cases. This tooling validates that contract; the 0A inventory/sweep owners supply its complete application coverage.
3. Save a separate `requirements.json` containing `origin: "independent-preflight"`, `candidate_sha`, `build_identity`, `source_inventory_sha256`, `catalog_sha256`, `review: {by,at,reason}` and `cases`. Use actual review identity/time. Never derive it by filtering cases that happened to pass. A changed requirement list needs a new review; do not regenerate it to hide a missing case or earlier failure.
4. Save `qualification`, `sourceDispositions` and `evidenceRecords` in `reconciliation.json`. `matrixQualification({inventory,catalog,expected,buildIdentity,requiredCaseManifest})` fingerprints the frozen inputs; `expected` must equal the reviewed case list. Changing source, catalog, requirements, build or evidence invalidates qualification.
5. Collect and inspect actual receipt files, register their hashes and reconcile. A contract cannot replace a control input, and native delivery alone cannot prove its postcondition.

```powershell
node tooling/qa/v116/control-matrix.mjs inventory.json catalog.json run.json report.json more-run.json --dispositions reconciliation.json --requirements requirements.json
```

Artifact paths resolve relative to the file containing each record. Qualified mode hashes and reads the actual linked files. Expected IDs, observed IDs, state contents and acceptance-relevant observation fields must agree with receipt payloads. Dropped failed attempts/witnesses, uninspected artifacts, stale markers/hashes, unknown runtime controls, duplicate dispositions and unresolved sources fail. Reports retain distinct action, rendered-instance, source-reference and attempt counts.

### One witnessed disposition per static reference

Common fields: `source`, `class`, matching `sourceSha256`/`referenceSha256`, nonempty unique `caseIds`, and inspected `evidenceIds`. They bind the exact inventory row to real passing cases. A source location or prose alone cannot resolve it.

| Class            | Required evidence                                                                                                                                                                                                                                                                                           |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `interactive`    | JSX control, original trusted v2 semantic-action/source witness, actual input/result, and `instances: [{state,index,caseIds}]`. Every visible occurrence needs its own trusted witness with state/index and `unique: true`. `agent-desktop-mcp` cases require native evidence; contracts cannot substitute. |
| `registration`   | Call reference; a `registration` source proof with exact target/arguments, action, receiving authority and invocation ID. Preserve applicable accepted/refused cases. Listener attachments cannot use this class to avoid lifecycle evidence.                                                               |
| `catalog`        | `variants: [{id,action,caseIds}]` exactly equal to independent `catalog.declarations` members. The `catalog` proof retains exact declaration values and observed variant IDs. Every variant needs a passing action whose `catalogVariant` matches.                                                          |
| `wiring`         | Registered `ownerAction` and a `wiring` proof of exact target/arguments, correlated dispatch, balanced attach/detach/remaining counts, no duplicate dispatch and no stale callbacks.                                                                                                                        |
| `delegated`      | JSX wrapper, resolved interactive/delegated `ownerSource`, and `delegated` proof of its rendered instance and dispatch to that owner. Missing owners, cycles and data-only owners fail.                                                                                                                     |
| `noninteractive` | Audited `review: {by,at,reason}`, retained-data `ownerAction` and `dependency` proof of consuming behavior. Interactive controls, listener/call references and shipped variant catalogs cannot be relabeled as passive data.                                                                                |
| `retired`        | Audited reason and `retirement` proof of a negative test, plus the receiving action for a redirect. A visible old control still needs a witnessed redirect interaction; a claimed unreachable control cannot stay visibly reachable.                                                                        |

Non-JSX/delegation proofs live in a result's `sourceProofs` list. Each includes `source`, `kind`, `trusted: true`, matching file/reference hashes, exact case `action`, actual `observed` result and the class-specific fields. Exactly one proof of the required source/kind is allowed per linked case. Extract these records from inspected evidence; the schema does not authorize invented trace assertions.

### Linked receipt contents and native identity

Each evidence record has `id`, `kind` (`native`, `browser`, `contract`, or supplemental `review`), `path`, `sha256`, `candidate_sha`, `build_identity` and `inspected: true`. Results name their `evidenceIds`. Every expected case needs inspected outcome evidence, including supplemental cases without JSX or disposition bindings. Any `agent-desktop-mcp` input requires a native receipt regardless of source class. A screenshot or review may support inspection but cannot supply a case outcome alone.

Native/browser/contract artifacts are immutable JSON receipts with `candidate_sha`, `build_identity`, `source_inventory_sha256`, `finished`, `states`, `expected`, `observations` and any `failedWitnesses`. The reconciler checks the actual file's case/state/proof data, not a second caller-authored summary. Observations contain `id`, `status`, `observed` and any `witnessVersion`, `witnesses` and `sourceProofs`. Keep the raw receipt separate from the run indexing it, avoiding a self-referential file hash.

Native receipt fields:

- `nativeContext`: positive `processId`, exact `windowId`, `isolatedProfile`, matching `build_identity`, and SHA-256 values for `executableSha256`, `rendererSha256`, `mainSha256`, `preloadSha256` and `workerSha256`. Renderer identity equals the catalog stage entry. Populate from verified 0A-01 provenance, never title alone.
- `nativeReceipts`: one record per linked native case, with `caseId`, the same process/window, `before: {snapshotId,processId,windowId,targetRef,targetMatches:1}`, the actual normalized `request: {command,targetRef,processId,windowId}`, the normalized raw Agent Desktop `action` envelope, and `after: {snapshotId,processId,windowId,inspected:true,observed}`. Each native-backed expected case declares its preflight `nativeCommand`.
- The request targets the exact unique ref from the before snapshot, uses the preflight command and agrees with the action result. Both snapshots carry the same candidate process/window identity; the after snapshot is fresh. The action reports delivery to that window. `delivered_unverified` is only acceptable with a separately inspected after-state proving the exact result. Observe uncertainty before retrying.

Retain the original Agent Desktop captures and failures alongside normalized receipts. The normalized shape does not replace the required native observe–act–inspect procedure.

### Assemble catalog dispositions from reviewed cases

For each shipped declaration, independently preflight the membership observation with its exact inventory ID in `catalogMembership`. Attach the actual declaration and runtime membership proof in the inspected receipt. For each required variant outcome, preflight `catalogSource`, `catalogVariant`, and the matching registered `action`. Keep physical and native input obligations in those cases where applicable. A membership case may also be a variant case when it supplies both kinds of evidence.

```powershell
node tooling/qa/v116/control-catalog-dispositions.mjs inventory.json catalog.json requirements.json catalog-dispositions.json run.json more-run.json
```

The tool checks the original receipt bytes, uses the v3 reconciler, and emits only catalog dispositions that pass. Supply the same runs, requirements, and `--dispositions catalog-dispositions.json` to the final reconciliation. Use `-` in place of the requirements path for a diagnostic count of named action passes. That mode emits no dispositions. A nonzero exit reports at least one catalog row still requiring review or evidence.

### Bounded validator checks

```powershell
node --test tooling/qa/v116/control-catalog-dispositions.test.mjs tooling/qa/v116/control-dispositions.test.mjs tooling/qa/v116/control-matrix.test.mjs tooling/qa/v116/native-control-evidence.test.mjs
```

These tests use explicitly synthetic format fixtures. They prove acceptance/rejection behavior of the reconciliation code, including mixed evidence classes, artifact tampering, omission, stale identity and lifecycle/variant failures. They are not native JOY Media application evidence and cannot close 0A or the live part of 0A-02.
