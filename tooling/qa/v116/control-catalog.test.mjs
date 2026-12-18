import assert from 'node:assert/strict';
import test from 'node:test';
import {
  monitorControls,
  ownerReviewControls,
  reconcileCatalogInventory,
} from './control-catalog.mjs';
import { inventory } from './inventory.mjs';

const current = inventory();

test('preserves the Monitor actions and binds each one to its current source handler', () => {
  const expected = [
    ['scale', 'monitor/MonitorTransport.tsx', 'onClick'],
    ['close-scale', 'monitor/MonitorTransport.tsx', 'onClick'],
    ['zoom-fit', 'monitor/MonitorTransport.tsx', 'onClick'],
    ['zoom-preset', 'monitor/MonitorTransport.tsx', 'onClick'],
    ['zoom-percent', 'monitor/MonitorTransport.tsx', 'onKeyDown'],
    ['fullscreen', 'monitor/MonitorTransport.tsx', 'onClick'],
    ['proxy', 'CanvasFormatMenu.tsx', 'onChange'],
    ['quality', 'monitor/MonitorTransport.tsx', 'onChange'],
    ['format', 'App.tsx', 'onClick'],
    ['view', 'monitor/MonitorViewMenu.tsx', 'onClick'],
    ['crop', 'monitor/MonitorTransport.tsx', 'onClick'],
    ...[
      'step-back',
      'jkl-reverse',
      'jkl-stop',
      'jkl-forward',
      'step-forward',
      'mark-in',
      'mark-out',
      'clear-marks',
      'play-in-out',
      'loop',
    ].map((id) => [id, 'monitor/MonitorTimeControls.tsx', 'onClick']),
  ];
  const actions = monitorControls(current.rows);
  assert.deepEqual(
    actions.map(({ id }) => id),
    expected.map(([id]) => `monitor-control/${id}`),
  );
  assert.equal(new Set(actions.map(({ sourceRef }) => sourceRef)).size, expected.length);
  for (const [index, [target, file, handler]] of expected.entries()) {
    const action = actions[index];
    const row = current.rows.find(({ id }) => id === action.sourceRef);
    assert.equal(action.target, target);
    assert.equal(action.handler, handler);
    assert.equal(row.kind, 'jsx');
    assert.equal(row.path, `apps/editor-web/src/${file}`);
    assert(row.handlers.includes(handler));
  }
});

test('reports missing and ambiguous anchors without dropping their action', () => {
  const proxy = monitorControls(current.rows).find(({ target }) => target === 'proxy');
  const anchor = current.rows.find(({ id }) => id === proxy.sourceRef);
  assert.throws(
    () => monitorControls(current.rows.filter(({ id }) => id !== anchor.id)),
    /Monitor action source: proxy .*CanvasFormatMenu\.tsx.*found 0/u,
  );
  assert.throws(
    () => monitorControls([...current.rows, { ...anchor, id: `${anchor.id}:duplicate` }]),
    /Monitor action source: proxy .*CanvasFormatMenu\.tsx.*found 2/u,
  );
});

test('binds Format to the shell trigger, Proxy to its dialog checkbox and Scale to the zoom drawer', () => {
  const rows = new Map(current.rows.map((row) => [row.id, row]));
  const actions = new Map(monitorControls(current.rows).map((action) => [action.target, action]));
  const source = (action) => rows.get(actions.get(action).sourceRef);

  assert.equal(source('format').props['aria-controls'], '{CANVAS_FORMAT_POPOVER_ID}');
  assert.deepEqual(source('format').names['aria-label'][0].parts, ['Format: ', '', '']);
  assert.equal(source('proxy').props.type, '"checkbox"');
  assert.equal(source('scale').props['aria-controls'], '"monitor-zoom-drawer"');
  assert.equal(source('quality').tag, 'select');
  assert.equal(source('view').props['aria-controls'], '{MONITOR_VIEW_POPOVER_ID}');
  assert.equal(source('crop').props.disabled, '{!cropAvailable && !cropMode}');
  assert.equal(source('loop').props['aria-pressed'], '{controls.loop}');
});

test('captures the installed catalog declarations and their real editor input registrations', () => {
  for (const [path, name] of [
    ['apps/editor-web/src/settings-wording.ts', 'SETTINGS_PAGE_IDS'],
    ['packages/project-schema/src/text-template-catalog.ts', 'TEXT_TEMPLATES'],
    ['packages/project-persistence/src/profile-settings-contract.ts', 'WORKSPACE_PROFILE_PRESETS'],
    ['packages/transition-shaders/src/categories.ts', 'TRANSITION_CATEGORIES'],
    ['packages/motion-core/src/looks/packs/index.ts', 'BUILT_IN_LOOK_PACKS'],
  ]) {
    const [row, ...duplicates] = current.rows.filter(
      (row) => row.path === path && row.target === name && row.kind === 'catalog',
    );
    assert(row, `Missing ${name} declaration`);
    assert.equal(duplicates.length, 0);
    assert.equal(row.sourceSha256, current.sourceFiles.find((file) => file.path === path)?.sha256);
  }
  for (const [path, target, firstArg] of [
    ['monitor/MonitorViewport.tsx', 'scopedKeyTable.setScope', 'MONITOR_KEY_SCOPE'],
    ['TimelinePanel.tsx', 'scopedKeyTable.setScope', 'TIMELINE_KEY_SCOPE'],
    ['monitor/MonitorPanel.tsx', 'registerEditorPointerDndRoot', 'programSurface'],
    ['TimelinePanel.tsx', 'registerEditorPointerDndRoot', 'root'],
    ['focus-modality.ts', 'doc.addEventListener', "'focusin'"],
    ['focus-modality.ts', 'doc.addEventListener', "'focusout'"],
  ]) {
    const matches = current.rows.filter(
      (row) =>
        row.path === `apps/editor-web/src/${path}` &&
        row.kind === 'call' &&
        row.target === target &&
        row.arguments[0] === firstArg,
    );
    assert.equal(matches.length, 1, `Missing or ambiguous ${path} ${target} ${firstArg}`);
  }
});

test('0A-05: reconciles 0af4b1cb circular track color button, decorative SlidingTabFrame, retired surfaces, and all catalog rows with zero unresolved entries', () => {
  const reviewActions = ownerReviewControls(current.rows);
  assert.deepEqual(
    reviewActions.map(({ id }) => id),
    ['track-control/label-color'],
  );
  const colorRow = current.rows.find(({ id }) => id === reviewActions[0].sourceRef);
  assert.equal(colorRow?.path, 'apps/editor-web/src/TimelinePanel.tsx');
  assert.equal(colorRow?.tag, 'button');
  assert.equal(colorRow?.props?.title, '"Change track color"');

  // Every catalog row in the repository is reconciled cleanly as either a shipped declaration
  // or an audited noninteractive constant — zero unresolved catalog rows.
  const reconciliation = reconcileCatalogInventory(current);
  assert.equal(reconciliation.catalogCoverageComplete, true);
  assert.deepEqual(reconciliation.unresolvedCatalogs, []);
  assert.ok(reconciliation.shippedCatalogs.length >= 16);
  assert.deepEqual(reconciliation.noninteractiveConstants.map(({ target }) => target).sort(), [
    'GPU_ENCODE_FALLBACK_FEATURE',
    'SHORTCUT_STORAGE_KEY',
  ]);

  // Retired 0af4b1cb UI surfaces remain explicitly indexed and require retirement proofs (never silently passed).
  const retiredById = new Map(reconciliation.retiredSurfaces.map((entry) => [entry.id, entry]));
  for (const id of [
    'retired-effect-studio',
    'retired-motion-studio',
    'retired-my-motions-and-create-motion',
    'retired-empty-timeline-strip',
    'retired-empty-animated-properties-row',
  ]) {
    const entry = retiredById.get(id);
    assert(entry, `Missing retired surface group: ${id}`);
    assert.equal(entry.requiredProofKind, 'retirement');
  }
  // After 2A-03 physical retirement, zero source rows remain under effect-studio/ or motion-studio/.
  assert.equal(retiredById.get('retired-empty-animated-properties-row').matchedSourceCount, 0);
  assert.equal(retiredById.get('retired-effect-studio').matchedSourceCount, 0);
  assert.equal(retiredById.get('retired-motion-studio').matchedSourceCount, 0);

  // Synthetic check: any reintroduced retired studio row is immediately captured under retiredSurfaces.
  const withRetiredLeak = reconcileCatalogInventory({
    ...current,
    rows: [
      ...current.rows,
      {
        id: 'apps/editor-web/src/effect-studio/Leak.tsx:1:1',
        path: 'apps/editor-web/src/effect-studio/Leak.tsx',
        kind: 'jsx',
        tag: 'button',
      },
      {
        id: 'apps/editor-web/src/motion-studio/Leak.tsx:1:1',
        path: 'apps/editor-web/src/motion-studio/Leak.tsx',
        kind: 'jsx',
        tag: 'button',
      },
    ],
  });
  const syntheticRetired = new Map(
    withRetiredLeak.retiredSurfaces.map((entry) => [entry.id, entry]),
  );
  assert.equal(syntheticRetired.get('retired-effect-studio').matchedSourceCount, 1);
  assert.equal(syntheticRetired.get('retired-motion-studio').matchedSourceCount, 1);

  // An unclassified new catalog row fails closed instead of being silently ignored.
  const withUnknownCatalog = {
    ...current,
    rows: [
      ...current.rows,
      {
        id: 'apps/editor-web/src/fake.ts:1:1',
        path: 'apps/editor-web/src/fake.ts',
        kind: 'catalog',
        target: 'UNCLASSIFIED_NEW_ROUTES',
        sourceSha256: 'a'.repeat(64),
        referenceSha256: 'b'.repeat(64),
      },
    ],
  };
  const failed = reconcileCatalogInventory(withUnknownCatalog);
  assert.equal(failed.catalogCoverageComplete, false);
  assert.equal(failed.unresolvedCatalogs.length, 1);
  assert.equal(failed.unresolvedCatalogs[0].target, 'UNCLASSIFIED_NEW_ROUTES');
});
