import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { fileHash } from './fixtures.mjs';
import { inventory } from './inventory.mjs';
import { sourceInventoryDigest } from './control-dispositions.mjs';

function projectControls(sourceRows) {
  const file = 'apps/editor-web/src/ProjectLibrary.tsx';
  return sourceRows.flatMap((row) => {
    if (row.path !== file || row.kind !== 'jsx' || row.tag !== 'button') return [];
    if (row.props.className?.includes('project-library-actions-trigger')) {
      const [name] = row.names['aria-label'];
      assert.equal(name.kind, 'template');
      return [
        item('project-control', 'actions', name.parts.join('{project}'), { sourceRef: row.id }),
      ];
    }
    if (row.props.role !== '"menuitem"') return [];
    const [name] = row.names.content;
    assert.equal(name.kind, 'exact');
    return [
      item('project-control', name.text.toLowerCase().replaceAll(' ', '-'), name.text, {
        sourceRef: row.id,
      }),
    ];
  });
}

export function monitorControls(sourceRows) {
  return [
    ['scale', 'Preview scale ({value})', 'onClick'],
    ['close-scale', 'Close scale options', 'onClick'],
    ['zoom-fit', 'Zoom Fit', 'onClick'],
    ['zoom-preset', 'Zoom {value}', 'onClick'],
    ['zoom-percent', 'Zoom percent', 'onKeyDown'],
    ['fullscreen', 'Fullscreen preview', 'onClick'],
    ['proxy', 'Use proxy playback', 'onChange', 'CanvasFormatMenu.tsx'],
    ['quality', 'Preview quality', 'onChange'],
    ['format', 'Format: {value}{value}', 'onClick', 'App.tsx'],
    ['view', 'View options for Program Monitor', 'onClick', 'monitor/MonitorViewMenu.tsx'],
    ['crop', 'Crop', 'onClick'],
    ['step-back', 'Step back one frame', 'onClick', 'monitor/MonitorTimeControls.tsx'],
    [
      'jkl-reverse',
      'Reverse, press again to go faster (J)',
      'onClick',
      'monitor/MonitorTimeControls.tsx',
    ],
    ['jkl-stop', 'Stop (K)', 'onClick', 'monitor/MonitorTimeControls.tsx'],
    [
      'jkl-forward',
      'Play forward, press again to go faster (L)',
      'onClick',
      'monitor/MonitorTimeControls.tsx',
    ],
    ['step-forward', 'Step forward one frame', 'onClick', 'monitor/MonitorTimeControls.tsx'],
    ['mark-in', 'Set in point (I)', 'onClick', 'monitor/MonitorTimeControls.tsx'],
    ['mark-out', 'Set out point (O)', 'onClick', 'monitor/MonitorTimeControls.tsx'],
    [
      'clear-marks',
      'Clear in and out points (Shift+X)',
      'onClick',
      'monitor/MonitorTimeControls.tsx',
    ],
    ['play-in-out', 'Play in to out (/)', 'onClick', 'monitor/MonitorTimeControls.tsx'],
    ['loop', 'Loop on or off (\\)', 'onClick', 'monitor/MonitorTimeControls.tsx'],
  ].map(([target, label, handler, file = 'monitor/MonitorTransport.tsx']) => {
    const path = `apps/editor-web/src/${file}`;
    const matches = sourceRows.filter(
      (row) =>
        row.path === path &&
        row.kind === 'jsx' &&
        row.handlers.includes(handler) &&
        row.names['aria-label']?.some(
          (name) => (name.kind === 'exact' ? name.text : name.parts?.join('{value}')) === label,
        ),
    );
    assert.equal(
      matches.length,
      1,
      `Monitor action source: ${target} (${label}, ${handler}) in ${path}: found ${matches.length}`,
    );
    return item('monitor-control', target, label, { sourceRef: matches[0].id, handler });
  });
}

function item(category, target, label, details = {}) {
  return { id: `${category}/${target}`, category, target, label, ...details };
}

/**
 * Audited noninteractive catalog constants captured by `inventory.mjs` that are
 * passive feature flags / storage keys rather than shipped interactive catalogs.
 * Still require reviewed `noninteractive` dispositions + owner dependency witness.
 */
export const NONINTERACTIVE_CATALOG_CONSTANTS = Object.freeze([
  Object.freeze({
    path: 'apps/desktop/src/main/gpu-encode-fallback.ts',
    target: 'GPU_ENCODE_FALLBACK_FEATURE',
    ownerAction: 'ipc/export:start',
    reason: 'Static export encoder fallback feature identifier; passive configuration constant.',
  }),
  Object.freeze({
    path: 'apps/editor-web/src/custom-shortcuts.ts',
    target: 'SHORTCUT_STORAGE_KEY',
    ownerAction: 'setting-page/shortcuts',
    reason: 'Static localStorage key name for user keyboard shortcuts; passive persistence key.',
  }),
]);

/**
 * Shipped runtime catalog declarations indexed by `collectCatalog`.
 * Together with `NONINTERACTIVE_CATALOG_CONSTANTS`, these cover 100% of `kind === 'catalog'`
 * rows in `0af4b1cb` with zero unresolved catalog declarations.
 */
export const SHIPPED_CATALOG_DECLARATIONS = Object.freeze([
  ['apps/desktop/src/ipc.ts', 'IPC_CHANNELS'],
  ['apps/editor-web/src/app-menu.ts', 'APP_MENU_GROUPS'],
  ['apps/editor-web/src/commands/timeline-commands.tsx', 'TIMELINE_COMMANDS'],
  ['apps/editor-web/src/custom-shortcuts.ts', 'CUSTOMIZABLE_SHORTCUTS'],
  ['apps/editor-web/src/feature-architecture.ts', 'FEATURE_HUBS'],
  ['apps/editor-web/src/feature-architecture.ts', 'FEATURE_ACTIVATION_ROUTES'],
  ['apps/editor-web/src/shortcut-reference.ts', 'SHORTCUT_REFERENCE'],
  ['apps/editor-web/src/workspace.ts', 'PANEL_IDS'],
  ['apps/editor-web/src/settings-wording.ts', 'SETTINGS_PAGE_IDS'],
  ['packages/project-schema/src/text-template-catalog.ts', 'TEXT_TEMPLATES'],
  ['packages/project-persistence/src/profile-settings-contract.ts', 'WORKSPACE_PROFILE_PRESETS'],
  ['packages/transition-shaders/src/categories.ts', 'TRANSITION_CATEGORIES'],
  ['packages/motion-core/src/looks/packs/index.ts', 'BUILT_IN_LOOK_PACKS'],
  ['packages/commands/src/commands.ts', 'COMMAND_REGISTRY'],
  ['packages/commands/src/graph-commands.ts', 'GRAPH_COMMAND_REGISTRY'],
  ['packages/commands/src/artifact-commands.ts', 'ARTIFACT_COMMAND_REGISTRY'],
  ['apps/editor-web/src/joy-agent/ui/JoySlashMenu.tsx', 'JOY_SLASH_COMMANDS'],
]);

/**
 * Surfaces retired in Owner UI Review (`0af4b1cb`).
 * Kept explicit so `0A-05` reconciliation classifies them as `retired` (requiring
 * negative/destination retirement witnesses) and never silently drops or passes them.
 */
export const OWNER_REVIEW_RETIRED_UI_SURFACES = Object.freeze([
  Object.freeze({
    id: 'retired-effect-studio',
    label: 'Effect Studio (retired in 0af4b1cb)',
    destinationAction: 'feature/enhance/effects',
    matchesRow: (row) => row.path.startsWith('apps/editor-web/src/effect-studio/'),
  }),
  Object.freeze({
    id: 'retired-motion-studio',
    label: 'Motion Studio (retired in 0af4b1cb)',
    destinationAction: 'feature/enhance/motion',
    matchesRow: (row) => row.path.startsWith('apps/editor-web/src/motion-studio/'),
  }),
  Object.freeze({
    id: 'retired-my-motions-and-create-motion',
    label: 'My Motions & Create Motion sections in MotionPanel (retired in 0af4b1cb)',
    destinationAction: 'feature/enhance/motion',
    matchesRow: (row) =>
      row.path === 'apps/editor-web/src/MotionPanel.tsx' &&
      (row.names?.['aria-label']?.some(
        (name) => name.kind === 'exact' && /^(?:My Motions|Create Motion)$/u.test(name.text),
      ) === true ||
        /My Motions|Create Motion/u.test(row.text ?? '')),
  }),
  Object.freeze({
    id: 'retired-empty-timeline-strip',
    label: 'Empty timeline strip (TimelineEmptyState, retired in 0af4b1cb)',
    destinationAction: 'panel/timeline',
    matchesRow: (row) => row.path === 'apps/editor-web/src/TimelineEmptyState.tsx',
  }),
  Object.freeze({
    id: 'retired-empty-animated-properties-row',
    label:
      'Empty Animated Properties row (TimelinePropertyLanes returns null when empty in 0af4b1cb)',
    destinationAction: 'panel/timeline',
    matchesRow: (row) =>
      row.path === 'apps/editor-web/src/TimelinePropertyLanes.tsx' &&
      /No animated properties/u.test(row.text ?? ''),
  }),
]);

/**
 * Verifies interactive and decorative controls introduced or refined in Owner UI Review `0af4b1cb`:
 * - Circular track color button (`TimelinePanel.tsx`) uniquely bound to `handleTrackColorClick`.
 * - `SlidingTabFrame.tsx` (`aria-hidden="true"`) contributes 0 interactive JSX rows.
 */
export function ownerReviewControls(sourceRows) {
  const trackColorMatches = sourceRows.filter(
    (row) =>
      row.path === 'apps/editor-web/src/TimelinePanel.tsx' &&
      row.kind === 'jsx' &&
      row.tag === 'button' &&
      row.props?.className?.includes('timeline-track-kind-button') &&
      row.props?.title === '"Change track color"' &&
      row.props?.['aria-haspopup'] === '"menu"' &&
      row.props?.onClick === '{handleTrackColorClick}' &&
      row.names?.['aria-label']?.some(
        (name) =>
          name.kind === 'template' &&
          name.parts.join('{track}') === 'Change label color for {track}',
      ),
  );
  assert.equal(
    trackColorMatches.length,
    1,
    `Owner review circular track color button in TimelinePanel.tsx: found ${trackColorMatches.length}`,
  );

  const slidingTabInteractive = sourceRows.filter(
    (row) => row.path === 'apps/editor-web/src/SlidingTabFrame.tsx' && row.kind === 'jsx',
  );
  assert.equal(
    slidingTabInteractive.length,
    0,
    `SlidingTabFrame.tsx must stay purely decorative (aria-hidden): found ${slidingTabInteractive.length} interactive JSX rows`,
  );

  return [
    item('track-control', 'label-color', 'Change label color for {track}', {
      sourceRef: trackColorMatches[0].id,
      handler: 'onClick',
      decorativeFramesVerified: ['apps/editor-web/src/SlidingTabFrame.tsx'],
    }),
  ];
}

/**
 * Reconciles every `kind === 'catalog'` row and `0af4b1cb` retired UI surface in a static
 * inventory without silently dropping rows or granting unreviewed passes.
 */
export function reconcileCatalogInventory(sourceInventory) {
  const shippedSet = new Set(
    SHIPPED_CATALOG_DECLARATIONS.map(([path, target]) => `${path}::${target}`),
  );
  const passiveMap = new Map(
    NONINTERACTIVE_CATALOG_CONSTANTS.map((entry) => [`${entry.path}::${entry.target}`, entry]),
  );

  const shippedCatalogs = [];
  const noninteractiveConstants = [];
  const unresolvedCatalogs = [];

  for (const row of sourceInventory.rows) {
    if (row.kind !== 'catalog') continue;
    const key = `${row.path}::${row.target}`;
    if (shippedSet.has(key)) {
      shippedCatalogs.push({ source: row.id, path: row.path, target: row.target });
    } else if (passiveMap.has(key)) {
      const spec = passiveMap.get(key);
      noninteractiveConstants.push({
        source: row.id,
        path: row.path,
        target: row.target,
        class: 'noninteractive',
        ownerAction: spec.ownerAction,
        reason: spec.reason,
        sourceSha256: row.sourceSha256,
        referenceSha256: row.referenceSha256,
      });
    } else {
      unresolvedCatalogs.push({ source: row.id, path: row.path, target: row.target });
    }
  }

  const retiredSurfaces = OWNER_REVIEW_RETIRED_UI_SURFACES.map((surface) => {
    const matchedRows = sourceInventory.rows.filter((row) => surface.matchesRow(row));
    return {
      id: surface.id,
      label: surface.label,
      destinationAction: surface.destinationAction,
      requiredProofKind: 'retirement',
      matchedSourceCount: matchedRows.length,
      sources: matchedRows.map((row) => row.id),
    };
  });

  return {
    sha: sourceInventory.sha,
    totalCatalogRows:
      shippedCatalogs.length + noninteractiveConstants.length + unresolvedCatalogs.length,
    shippedCatalogs,
    noninteractiveConstants,
    unresolvedCatalogs,
    retiredSurfaces,
    catalogCoverageComplete: unresolvedCatalogs.length === 0,
  };
}

export async function collectCatalog({ origin, stage, sourceRoot }) {
  const sourceInventory = inventory({ sourceRoot });
  const sourceInventorySha256 = sourceInventoryDigest(sourceInventory);
  const projectActions = projectControls(sourceInventory.rows);
  const monitorActions = monitorControls(sourceInventory.rows);
  const activationDeclaration = sourceInventory.rows.find(
    (row) =>
      row.path === 'apps/editor-web/src/feature-architecture.ts' &&
      row.target === 'FEATURE_ACTIVATION_ROUTES',
  );
  assert(activationDeclaration?.memberKeys?.length, 'Missing activation route declarations');
  const url = new URL(origin);
  assert.equal(url.protocol, 'http:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.origin, origin);
  const browser = await chromium.launch();
  let editor;
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
    editor = await page.evaluate(
      async ({ activationKeys }) => {
        const modules = [
          '/src/app-menu.ts',
          '/src/feature-architecture.ts',
          '/src/panel-metadata.ts',
          '/src/custom-shortcuts.ts',
          '/src/shortcut-reference.ts',
          '/src/settings-wording.ts',
          '/src/text-template-catalog.ts',
          '/src/commands/timeline-commands.tsx',
          '/src/joy-agent/ui/JoySlashMenu.tsx',
          '/src/workspace.ts',
          '/src/workspace-presets.ts',
        ];
        const [
          menu,
          features,
          panels,
          shortcuts,
          reference,
          settings,
          templates,
          timeline,
          slashMenu,
          workspace,
          presets,
        ] = await Promise.all(modules.map((path) => import(path)));
        return {
          menu: menu.APP_MENU_GROUPS,
          features: Object.values(features.FEATURE_HUBS).flatMap(({ id, tools }) =>
            tools.map((tool) => ({
              ...tool,
              hub: id,
              route: features.featureActivationRoute(tool.id),
            })),
          ),
          panels: panels.PANEL_METADATA,
          shortcuts: shortcuts.CUSTOMIZABLE_SHORTCUTS,
          shortcutReference: reference.SHORTCUT_REFERENCE,
          settings: settings.SETTINGS_PAGE_IDS.map((id) => ({
            id,
            ...settings.SETTINGS_PAGES[id],
          })),
          templates: templates.TEXT_TEMPLATES.map(({ id, name, label, title }) => ({
            id,
            label: label ?? title ?? name,
          })),
          timelineCommands: timeline.TIMELINE_COMMANDS.map(({ id, label }) => ({ id, label })),
          slashCommands: slashMenu.JOY_SLASH_COMMANDS.map(({ id, label }) => ({ id, label })),
          panelIds: workspace.PANEL_IDS,
          workspacePresets: presets.WORKSPACE_PRESETS,
          activationRoutes: activationKeys.map((id) => ({
            id,
            route: features.featureActivationRoute(id),
          })),
        };
      },
      { activationKeys: activationDeclaration.memberKeys },
    );
  } finally {
    await browser.close();
  }

  const ipcPath = join(stage, 'dist/ipc.js');
  const packages = join(stage, 'node_modules/@joy-media');
  const load = (name) => import(pathToFileURL(join(packages, name, 'dist/index.js')).href);
  const [ipc, commands, transitions, motion, artifacts] = await Promise.all([
    import(pathToFileURL(ipcPath).href),
    load('commands'),
    load('transition-shaders'),
    load('motion-core'),
    import(pathToFileURL(join(packages, 'commands/dist/artifact-commands.js')).href),
  ]);
  assert(editor.features.every((feature) => feature.route));
  const rows = [
    ...projectActions,
    ...monitorActions,
    ...editor.menu.flatMap(({ id, label, items }) => [
      item('menu-group', id, label),
      ...items.map((entry) =>
        item('menu', `${id}/${entry.id}`, entry.label, {
          menu: id,
          action: entry.id,
          shortcut: entry.shortcut,
          declaredDisabled: entry.disabled ?? false,
        }),
      ),
    ]),
    ...editor.features.map(({ id, label, ...feature }) =>
      item('feature', `${feature.hub}/${id}`, label, feature),
    ),
    ...editor.panels.map(({ id, label, ...panel }) => item('panel', id, label, panel)),
    ...editor.shortcuts.map(([action, label, keys]) => item('shortcut', action, label, { keys })),
    ...editor.shortcutReference.flatMap(({ title, rows }) =>
      rows.map(({ keys, action }) =>
        item('shortcut-reference', `${title}/${keys}`, action, { keys }),
      ),
    ),
    ...editor.settings.map(({ id, name, title }) => item('setting-page', id, name, { title })),
    ...editor.templates.map(({ id, label }) => item('text-template', id, label)),
    ...editor.workspacePresets.map(({ id, label }) => item('workspace-preset', id, label)),
    ...editor.timelineCommands.map(({ id, label }) => item('timeline-command', id, label)),
    ...editor.slashCommands.map(({ id, label }) => item('slash-command', id, label)),
    ...ipc.IPC_CHANNELS.map((channel) => item('ipc', channel, channel)),
    ...Object.entries(commands.COMMAND_REGISTRY).map(([id, definition]) =>
      item('document-command', id, definition.description, {
        internalOnly: definition.internalOnly ?? false,
      }),
    ),
    ...Object.entries(commands.GRAPH_COMMAND_REGISTRY).map(([id, definition]) =>
      item('graph-command', id, definition.description),
    ),
    ...Object.entries(artifacts.ARTIFACT_COMMAND_REGISTRY).map(([id, definition]) =>
      item('artifact-command', id, definition.description),
    ),
    ...transitions
      .listTransitionShaders()
      .map(({ id, label, category, options }) =>
        item('transition', id, label, { group: category, options }),
      ),
    ...transitions.TRANSITION_CATEGORIES.map(({ id, label }) =>
      item('transition-category', id, label),
    ),
    ...motion.BUILT_IN_LOOK_PACKS.map(({ id, title }) => item('look-pack', id, title)),
  ];
  assert.equal(new Set(rows.map(({ id }) => id)).size, rows.length, 'Duplicate catalog action ID');
  assert(
    rows.every(({ label }) => typeof label === 'string' && label.length > 0),
    'Unnamed catalog action',
  );
  const variants = (category) =>
    rows
      .filter((entry) => entry.category === category)
      .map(({ target: id, id: action }) => ({ id, action }));
  const declare = (path, target, members) => {
    const candidates = sourceInventory.rows.filter(
      (row) => row.kind === 'catalog' && row.path === path && row.target === target,
    );
    assert.equal(candidates.length, 1, `Missing/ambiguous catalog declaration: ${target}`);
    assert(members.length > 0, `Empty runtime catalog: ${target}`);
    assert(
      members.every(({ action }) => rows.some(({ id }) => id === action)),
      `Unknown runtime variant: ${target}`,
    );
    return { source: candidates[0].id, target, variants: members };
  };
  const declarations = [
    declare('apps/desktop/src/ipc.ts', 'IPC_CHANNELS', variants('ipc')),
    declare('apps/editor-web/src/app-menu.ts', 'APP_MENU_GROUPS', [
      ...variants('menu-group'),
      ...variants('menu'),
    ]),
    declare(
      'apps/editor-web/src/commands/timeline-commands.tsx',
      'TIMELINE_COMMANDS',
      variants('timeline-command'),
    ),
    declare(
      'apps/editor-web/src/custom-shortcuts.ts',
      'CUSTOMIZABLE_SHORTCUTS',
      variants('shortcut'),
    ),
    declare('apps/editor-web/src/feature-architecture.ts', 'FEATURE_HUBS', variants('feature')),
    declare(
      'apps/editor-web/src/feature-architecture.ts',
      'FEATURE_ACTIVATION_ROUTES',
      editor.activationRoutes.map(({ id, route }) => {
        assert(route, `Unresolved activation route: ${id}`);
        return { id, action: `feature/${route.hub}/${route.toolId}` };
      }),
    ),
    declare(
      'apps/editor-web/src/shortcut-reference.ts',
      'SHORTCUT_REFERENCE',
      variants('shortcut-reference'),
    ),
    declare(
      'apps/editor-web/src/workspace.ts',
      'PANEL_IDS',
      editor.panelIds.map((id) => ({ id, action: `panel/${id}` })),
    ),
    declare(
      'apps/editor-web/src/settings-wording.ts',
      'SETTINGS_PAGE_IDS',
      variants('setting-page'),
    ),
    declare(
      'packages/project-schema/src/text-template-catalog.ts',
      'TEXT_TEMPLATES',
      variants('text-template'),
    ),
    declare(
      'packages/project-persistence/src/profile-settings-contract.ts',
      'WORKSPACE_PROFILE_PRESETS',
      variants('workspace-preset'),
    ),
    declare(
      'packages/transition-shaders/src/categories.ts',
      'TRANSITION_CATEGORIES',
      variants('transition-category'),
    ),
    declare(
      'packages/motion-core/src/looks/packs/index.ts',
      'BUILT_IN_LOOK_PACKS',
      variants('look-pack'),
    ),
    declare('packages/commands/src/commands.ts', 'COMMAND_REGISTRY', variants('document-command')),
    declare(
      'packages/commands/src/graph-commands.ts',
      'GRAPH_COMMAND_REGISTRY',
      variants('graph-command'),
    ),
    declare(
      'packages/commands/src/artifact-commands.ts',
      'ARTIFACT_COMMAND_REGISTRY',
      variants('artifact-command'),
    ),
    declare(
      'apps/editor-web/src/joy-agent/ui/JoySlashMenu.tsx',
      'JOY_SLASH_COMMANDS',
      variants('slash-command'),
    ),
  ];
  assert.equal(
    sourceInventoryDigest(inventory({ sourceRoot })),
    sourceInventorySha256,
    'Source changed while collecting the catalog',
  );
  return {
    editorSource: sourceInventory.sha,
    sourceInventorySha256,
    stage: { ipc: fileHash(ipcPath), entry: fileHash(join(stage, 'renderer/index.html')) },
    declarations,
    rows,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [origin, stage, output] = process.argv.slice(2);
  if (!origin || !stage || !output)
    throw Error(
      'Usage: node control-catalog.mjs <loopback Vite origin> <unpacked stage> <output.json>',
    );
  const catalog = await collectCatalog({ origin, stage: resolve(stage) });
  writeFileSync(output, `${JSON.stringify(catalog, null, 2)}\n`);
  console.log(`${catalog.rows.length} named registered items`);
}
