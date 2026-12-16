import { describe, expect, it } from 'vitest';
import {
  dockLayoutKey,
  legacySeedDockLayout,
  seedDockLayout,
  type ViewModeStorage,
} from './dock-layout.js';
import {
  compactWorkspaceKeys,
  WORKSPACE_RESET_SNAPSHOT_KEY,
  workspacePresetLayout,
  workspacePresetLayoutKey,
} from './workspace-presets.js';
import {
  migrateAllSavedWorkspaces,
  readPreservedPostMigrationWorkspace,
  rollbackWorkspaceMigration,
  workspaceMigrationBackupKey,
} from './workspace-layout-migration.js';

function createMemoryStorage(initial: Record<string, string> = {}): ViewModeStorage & {
  readonly data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function makeCustomLegacyLayout(
  mode: 'widescreen' | 'vertical',
  options: {
    readonly customSize?: number;
    readonly activeView?: string;
    readonly includeFloatingAndPopout?: boolean;
    readonly includeUnknownAndAutomationTabs?: boolean;
  } = {},
): Record<string, unknown> {
  const base = structuredClone(legacySeedDockLayout(mode)) as Record<string, unknown>;
  const grid = base.grid as Record<string, unknown>;
  const root = grid.root as Record<string, unknown>;
  const panels = base.panels as Record<string, unknown>;

  if (options.customSize !== undefined) {
    const children = root.data as Record<string, unknown>[];
    children[0]!.size = options.customSize;
    children[1]!.size = 2200 - options.customSize;
  }

  // Inject retired motion panel + legacy alias + automation/custom tabs to exercise migration.
  panels.motion = { id: 'motion', contentComponent: 'motion', title: 'Motion' };
  panels['custom-plugin-tab'] = {
    id: 'custom-plugin-tab',
    contentComponent: 'custom-plugin-tab',
    title: 'Custom Plugin',
  };
  panels.workflows = { id: 'workflows', contentComponent: 'workflows', title: 'Workflows' };
  panels.jobs = { id: 'jobs', contentComponent: 'jobs', title: 'Jobs' };
  panels.flow = { id: 'flow', contentComponent: 'flow', title: 'Flow' };

  const patchLeaf = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    if (rec.type === 'leaf' && rec.data && typeof rec.data === 'object') {
      const data = rec.data as Record<string, unknown>;
      if (data.id === 'context' && Array.isArray(data.views)) {
        data.views = [
          'inspector',
          'motion',
          ...(options.includeUnknownAndAutomationTabs
            ? ['jobs', 'workflows', 'custom-plugin-tab']
            : []),
        ];
        data.activeView = options.activeView ?? 'inspector';
      }
      if (data.id === 'timeline-row' && Array.isArray(data.views)) {
        if (!data.views.includes('flow')) data.views.push('flow');
      }
    }
    if (Array.isArray(rec.data)) rec.data.forEach(patchLeaf);
  };
  patchLeaf(root);

  if (options.includeFloatingAndPopout) {
    panels.diagnostics = {
      id: 'diagnostics',
      contentComponent: 'diagnostics',
      title: 'Diagnostics',
    };
    panels.plugins = { id: 'plugins', contentComponent: 'plugins', title: 'Plugins' };
    base.floatingGroups = [
      {
        data: { id: 'floating-1', views: ['diagnostics'], activeView: 'diagnostics' },
        position: { left: 40, top: 60, width: 360, height: 280 },
      },
    ];
    base.popoutGroups = [
      {
        data: { id: 'popout-1', views: ['plugins'], activeView: 'plugins' },
        gridReferenceGroup: 'context',
        position: { left: 100, top: 100, width: 420, height: 320 },
      },
    ];
    base.activeGroup = 'floating-1';
  }

  return base;
}

describe('workspace-layout-migration (7A-03)', () => {
  it('migrates all saved workspace forms while preserving user proportions, floating/popout groups, active tabs, and automation/custom tabs', () => {
    const wideEditKey = dockLayoutKey('widescreen');
    const verticalLegacyKey = 'joy-media.dock-layout.vertical.v10';
    const verticalTargetKey = dockLayoutKey('vertical');
    const enhanceKey = workspacePresetLayoutKey('widescreen', 'enhance');
    const automateKey = workspacePresetLayoutKey('vertical', 'automate');
    const compactKeys = compactWorkspaceKeys('widescreen', 'edit');

    const wideLayout = makeCustomLegacyLayout('widescreen', {
      customSize: 1520,
      activeView: 'jobs',
      includeFloatingAndPopout: true,
      includeUnknownAndAutomationTabs: true,
    });
    const verticalLegacy = makeCustomLegacyLayout('vertical', {
      customSize: 1610,
      includeUnknownAndAutomationTabs: true,
    });
    const enhanceLayout = makeCustomLegacyLayout('widescreen', {
      includeUnknownAndAutomationTabs: true,
    });
    const automateLayout = workspacePresetLayout('automate', 'vertical');
    (automateLayout as Record<string, unknown>).panels = {
      ...((automateLayout as Record<string, unknown>).panels as Record<string, unknown>),
      motion: { id: 'motion', contentComponent: 'motion', title: 'Motion' },
    };
    const compactBackup = makeCustomLegacyLayout('widescreen', { customSize: 1440 });
    const compactSaved = makeCustomLegacyLayout('widescreen', { customSize: 1380 });
    const resetSnapshot = {
      [wideEditKey]: JSON.stringify(makeCustomLegacyLayout('widescreen', { customSize: 1490 })),
      'joy-media.view-mode': 'widescreen',
    };

    const storage = createMemoryStorage({
      [wideEditKey]: JSON.stringify(wideLayout),
      [verticalLegacyKey]: JSON.stringify(verticalLegacy),
      [enhanceKey]: JSON.stringify(enhanceLayout),
      [automateKey]: JSON.stringify(automateLayout),
      [compactKeys.backup]: JSON.stringify(compactBackup),
      [compactKeys.saved]: JSON.stringify(compactSaved),
      [WORKSPACE_RESET_SNAPSHOT_KEY]: JSON.stringify(resetSnapshot),
    });

    const report = migrateAllSavedWorkspaces(storage);
    expect(report.changed).toBe(true);
    expect(report.failures).toEqual([]);
    expect(report.retiredKeys).toContain(verticalLegacyKey);
    expect(storage.getItem(verticalLegacyKey)).toBeNull();
    expect(storage.getItem(verticalTargetKey)).not.toBeNull();

    // Verify widescreen edit proportions, floating/popout groups, active tab, and automation/custom tabs survived.
    const migratedWide = JSON.parse(storage.getItem(wideEditKey)!) as Record<string, unknown>;
    const wideGrid = migratedWide.grid as { root: { data: { size: number }[] } };
    expect(wideGrid.root.data[0]!.size).toBe(1520);
    expect(wideGrid.root.data[1]!.size).toBe(680);
    expect(migratedWide.activeGroup).toBe('floating-1');
    expect(migratedWide.floatingGroups).toHaveLength(1);
    expect(migratedWide.popoutGroups).toHaveLength(1);

    const wideJson = JSON.stringify(migratedWide);
    expect(wideJson).toContain('"jobs"');
    expect(wideJson).toContain('"flow"');
    expect(wideJson).toContain('"workflows"');
    expect(wideJson).toContain('"custom-plugin-tab"');
    expect(wideJson).toContain('"scene3d"');
    expect(wideJson).not.toContain('"motion"');

    // Verify reset snapshot migrated embedded layout while preserving non-layout entries.
    const migratedSnapshot = JSON.parse(storage.getItem(WORKSPACE_RESET_SNAPSHOT_KEY)!) as Record<
      string,
      string
    >;
    expect(migratedSnapshot['joy-media.view-mode']).toBe('widescreen');
    expect(migratedSnapshot[wideEditKey]).not.toContain('"motion"');
    expect(migratedSnapshot[wideEditKey]).toContain('1490');

    // Verify strict idempotency on repeat run.
    const secondRun = migrateAllSavedWorkspaces(storage);
    expect(secondRun.changed).toBe(false);
    expect(secondRun.migratedKeys).toEqual([]);
    expect(secondRun.retiredKeys).toEqual([]);
    expect(secondRun.failures).toEqual([]);
  });

  it('preserves readable old state untouched when input is malformed or storage readback fails', () => {
    const legacyKey = 'joy-media.dock-layout.widescreen.v11';
    const targetKey = dockLayoutKey('widescreen');
    const badPresetKey = workspacePresetLayoutKey('vertical', 'enhance');
    const validLegacyRaw = JSON.stringify(makeCustomLegacyLayout('widescreen', { customSize: 1600 }));

    // Case 1: Malformed JSON stays intact, never deleted.
    const storage = createMemoryStorage({
      [badPresetKey]: '{not-valid-json',
    });
    const malformedReport = migrateAllSavedWorkspaces(storage);
    expect(malformedReport.failures).toHaveLength(1);
    expect(storage.getItem(badPresetKey)).toBe('{not-valid-json');

    // Case 2: Readback mismatch fails closed and refuses to retire legacy key.
    const base = createMemoryStorage({
      [legacyKey]: validLegacyRaw,
    });
    let targetWritten = false;
    const faultyStorage: ViewModeStorage = {
      getItem: (key) =>
        key === targetKey && targetWritten ? 'corrupted-readback' : base.getItem(key),
      setItem: (key, value) => {
        if (key === targetKey) targetWritten = true;
        base.setItem(key, value);
      },
      removeItem: (key) => {
        if (key === targetKey) targetWritten = false;
        base.removeItem(key);
      },
    };
    const faultyReport = migrateAllSavedWorkspaces(faultyStorage);
    expect(faultyReport.failures.some((f) => f.key === legacyKey)).toBe(true);
    expect(base.getItem(legacyKey)).toBe(validLegacyRaw);
  });

  it('rolls back to pre-migration backups without dropping newly saved post-migration data', () => {
    const wideEditKey = dockLayoutKey('widescreen');
    const verticalLegacyKey = 'joy-media.dock-layout.vertical.v9';
    const verticalTargetKey = dockLayoutKey('vertical');

    const originalWideRaw = JSON.stringify(
      makeCustomLegacyLayout('widescreen', { customSize: 1555 }),
    );
    const originalVerticalRaw = JSON.stringify(
      makeCustomLegacyLayout('vertical', { customSize: 1480 }),
    );

    const storage = createMemoryStorage({
      [wideEditKey]: originalWideRaw,
      [verticalLegacyKey]: originalVerticalRaw,
    });

    const migrated = migrateAllSavedWorkspaces(storage);
    expect(migrated.changed).toBe(true);
    expect(storage.getItem(workspaceMigrationBackupKey(wideEditKey))).toBe(originalWideRaw);
    expect(storage.getItem(verticalLegacyKey)).toBeNull();

    // User customizes their widescreen layout AFTER migration.
    const postMigrationUserSave = JSON.stringify({
      ...(seedDockLayout('widescreen') as Record<string, unknown>),
      userPostMigrationMarker: 'keep-my-work',
    });
    storage.setItem(wideEditKey, postMigrationUserSave);

    const rollback = rollbackWorkspaceMigration(storage);
    expect(rollback.rolledBack).toBe(true);
    expect(rollback.failures).toEqual([]);
    expect(rollback.restoredKeys).toContain(wideEditKey);
    expect(rollback.restoredKeys).toContain(verticalLegacyKey);
    expect(rollback.preservedPostMigrationKeys).toContain(wideEditKey);

    // Original layouts restored cleanly...
    expect(storage.getItem(wideEditKey)).toBe(originalWideRaw);
    expect(storage.getItem(verticalLegacyKey)).toBe(originalVerticalRaw);
    // Unmodified promoted vertical target key removed on rollback.
    expect(storage.getItem(verticalTargetKey)).toBeNull();
    // ...AND newly saved post-migration data is preserved intact, never dropped!
    expect(readPreservedPostMigrationWorkspace(storage, wideEditKey)).toBe(postMigrationUserSave);
  });
});
