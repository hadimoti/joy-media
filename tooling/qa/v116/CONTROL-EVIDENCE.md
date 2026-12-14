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
