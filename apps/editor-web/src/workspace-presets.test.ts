import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  collapseJoyCodeGroup,
  compactDockLayout,
  DEFAULT_VIEW_MODE,
  dockLayoutKey,
  legacySeedDockLayout,
  migrateLegacyDockLayout,
  seedDockLayout,
  serializeDockLayout,
  verticalDockLayout,
} from './dock-layout.js';
import {
  compactWorkspaceKeys,
  enterCompactWorkspace,
  firstRunWorkspaceLayout,
  isCompactWorkspace,
  matchesSerializedLegacyFactory,
  joyCodeWidthKey,
  leaveCompactWorkspace,
  planWorkspaceLayout,
  persistWorkspacePresetLayout,
  resetWorkspaceStorage,
  restoreWorkspaceResetSnapshot,
  WORKSPACE_RESET_SNAPSHOT_KEY,
  WORKSPACE_PRESETS,
  workspacePresetLayoutKey,
  workspacePresetLayout,
} from './workspace-presets.js';
import {
  DEFAULT_EDITOR_UI_PREFERENCES,
  EDITOR_UI_PREFERENCES_KEY,
  loadEditorUiPreferences,
} from './ui-preferences.js';
import { PANEL_IDS } from './workspace.js';

function leafIds(layout: unknown): string[] {
  const ids: string[] = [];
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const record = value as Record<string, unknown>;
    if (record.type === 'leaf' && record.data && typeof record.data === 'object') {
      const data = record.data as Record<string, unknown>;
      if (typeof data.id === 'string') ids.push(data.id);
    }
    Object.values(record).forEach(visit);
  };
  visit(layout);
  return ids;
}

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
    entries() {
      return [...map.entries()];
    },
  };
}

function leafViews(layout: unknown, id: string): string[] {
  const views: string[] = [];
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const record = value as Record<string, unknown>;
    if (record.type === 'leaf' && record.data && typeof record.data === 'object') {
      const data = record.data as Record<string, unknown>;
      if (data.id === id && Array.isArray(data.views)) {
        views.push(...data.views.filter((view): view is string => typeof view === 'string'));
      }
    }
    Object.values(record).forEach(visit);
  };
  visit(layout);
  return views;
}

function leafActiveView(layout: unknown, id: string): string | undefined {
  let activeView: string | undefined;
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const record = value as Record<string, unknown>;
    if (record.type === 'leaf' && record.data && typeof record.data === 'object') {
      const data = record.data as Record<string, unknown>;
      if (data.id === id && typeof data.activeView === 'string') activeView = data.activeView;
    }
    Object.values(record).forEach(visit);
  };
  visit(layout);
  return activeView;
}

function cssRuleBody(stylesheet: string, selector: string, fromIndex = 0): string {
  const ruleStart = stylesheet.indexOf(`${selector} {`, fromIndex);
  if (ruleStart < 0) throw new Error(`Missing CSS rule for ${selector}`);
  const openingBrace = stylesheet.indexOf('{', ruleStart);
  let depth = 0;
  for (let index = openingBrace; index < stylesheet.length; index += 1) {
    if (stylesheet[index] === '{') depth += 1;
    if (stylesheet[index] === '}') {
      depth -= 1;
      if (depth === 0) return stylesheet.slice(openingBrace + 1, index);
    }
  }
  throw new Error(`Unclosed CSS rule for ${selector}`);
}

describe('workspace presets', () => {
  it('keeps the edit preset as the normal seeded layout', () => {
    expect(workspacePresetLayout('edit', 'vertical')).toBeDefined();
  });

  it('keeps a solid-black app canvas, obsidian panel tokens, and readable panel headers across presets', async () => {
    const stylesheet = await readFile(new URL('./app.css', import.meta.url), 'utf8');
    const appSource = await readFile(new URL('./App.tsx', import.meta.url), 'utf8');
    const workspaceDock = await readFile(new URL('./WorkspaceDock.tsx', import.meta.url), 'utf8');
    const tokens = cssRuleBody(stylesheet, ':root');

    expect(tokens).toMatch(/--joy-bg-app:\s*#000000;/);
    expect(tokens).toMatch(/--joy-bg-panel:\s*#262626;/);
    expect(tokens).toMatch(/--joy-bg-chrome:\s*#262626;/);
    expect(tokens).toMatch(/--joy-bg-inset:\s*#191919;/);
    expect(tokens).toMatch(/--space-1:\s*4px;/);
    expect(tokens).toMatch(/--space-2:\s*8px;/);
    expect(tokens).toMatch(/--space-3:\s*12px;/);
    expect(tokens).toMatch(/--space-4:\s*16px;/);
    expect(tokens).toMatch(/--space-5:\s*24px;/);
    expect(tokens).toMatch(/--space-6:\s*32px;/);
    expect(tokens).toMatch(/--joy-type-xs:\s*0\.75rem;/);
    expect(tokens).toMatch(/--joy-type-sm:\s*0\.8125rem;/);
    expect(tokens).toMatch(/--joy-type-md:\s*0\.875rem;/);
    expect(tokens).toMatch(/--joy-font-ui:[\s\S]*?Vazirmatn Variable[\s\S]*?Noto Sans Arabic/);

    expect(appSource).toMatch(/<WorkspaceDock\b/);
    expect(workspaceDock).toMatch(/className:\s*['"]workspace['"]/);
    const workspace = cssRuleBody(stylesheet, '.workspace');
    const presetTrigger = cssRuleBody(stylesheet, '.workspace-switcher-trigger');
    const presetMenu = cssRuleBody(stylesheet, '.workspace-switcher-menu');
    const presetMenuItem = cssRuleBody(stylesheet, '.workspace-switcher-menu > button');
    const panelRoot = cssRuleBody(stylesheet, '.joy-panel-root');
    const header = cssRuleBody(stylesheet, '.joy-panel-header');
    const title = cssRuleBody(stylesheet, '.joy-panel-title');
    expect(workspace).toMatch(/background:\s*var\(--joy-bg-app\);/);
    expect(presetTrigger).toMatch(/gap:\s*var\(--space-1\);/);
    expect(presetTrigger).toMatch(/padding:\s*0\s+var\(--space-2\);/);
    expect(presetTrigger).toMatch(/font-size:\s*var\(--joy-type-xs\);/);
    expect(presetMenu).toMatch(/background:\s*var\(--joy-bg-elevated\);/);
    expect(presetMenu).toMatch(/padding:\s*var\(--space-1\);/);
    expect(presetMenuItem).toMatch(/gap:\s*var\(--space-3\);/);
    expect(presetMenuItem).toMatch(/padding:\s*var\(--space-2\);/);
    expect(panelRoot).toMatch(/gap:\s*var\(--space-2\);/);
    expect(panelRoot).toMatch(/padding:\s*var\(--space-2\)\s+var\(--space-3\);/);
    expect(panelRoot).toMatch(/font-size:\s*var\(--joy-type-sm\);/);
    expect(header).toMatch(/display:\s*grid;/);
    expect(header).toMatch(
      /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(0,\s*auto\)\s+minmax\(0,\s*1fr\);/,
    );
    expect(header).toMatch(/min-width:\s*0;/);
    expect(header).toMatch(/overflow:\s*visible;/);
    expect(header).toMatch(/flex-shrink:\s*0;/);
    expect(title).toMatch(/max-width:\s*100%;/);
    expect(title).toMatch(/white-space:\s*normal;/);
    expect(title).toMatch(/overflow-wrap:\s*anywhere;/);
    expect(stylesheet).toMatch(
      /\.joy-panel-actions,\s*\.joy-panel-leading-actions\s*\{[^}]*flex-wrap:\s*wrap;/s,
    );

    const narrowQuery = stylesheet.indexOf('@container (max-width: 18rem)');
    expect(narrowQuery).toBeGreaterThanOrEqual(0);
    const narrowHeader = cssRuleBody(stylesheet, '.joy-panel-header', narrowQuery);
    const narrowTitle = cssRuleBody(stylesheet, '.joy-panel-header .joy-panel-title', narrowQuery);
    const narrowLeadingActions = cssRuleBody(
      stylesheet,
      '.joy-panel-header .joy-panel-leading-actions',
      narrowQuery,
    );
    const narrowActions = cssRuleBody(
      stylesheet,
      '.joy-panel-header .joy-panel-actions',
      narrowQuery,
    );
    expect(narrowHeader).toMatch(/grid-template-rows:\s*auto auto;/);
    expect(narrowTitle).toMatch(/grid-column:\s*1\s*\/\s*-1;/);
    expect(narrowLeadingActions).toMatch(/grid-row:\s*2;/);
    expect(narrowActions).toMatch(/grid-row:\s*2;/);
  });

  it('keeps Joy Code available in every preset and canvas mode', () => {
    expect(WORKSPACE_PRESETS.length).toBeGreaterThan(0);
    for (const preset of WORKSPACE_PRESETS) {
      for (const mode of ['vertical', 'widescreen'] as const) {
        expect(leafIds(workspacePresetLayout(preset.id, mode))).toContain('agent-col');
      }
    }
  });

  it('changes the active group to the task intent without changing panel IDs', () => {
    const editLayout = workspacePresetLayout('edit', 'vertical') as {
      readonly panels: Record<string, unknown>;
    };
    const layout = workspacePresetLayout('audio-captions', 'vertical') as {
      readonly panels: Record<string, unknown>;
    };
    expect(Object.keys(layout.panels).sort()).toEqual(Object.keys(editLayout.panels).sort());
  });

  it.each([
    ['audio-captions', 'audio'],
    ['automate', 'jobs'],
  ] as const)('keeps the %s context view reachable', (preset, requestedView) => {
    const layout = workspacePresetLayout(preset, 'vertical');
    expect(leafViews(layout, 'context')).toContain(requestedView);
    expect((layout as { grid: { root: unknown } }).grid.root).toBeDefined();
  });

  it('the Automate workspace shows Joy Code, Workflows and Jobs, with Workflows up front', () => {
    for (const mode of ['vertical', 'widescreen'] as const) {
      const layout = workspacePresetLayout('automate', mode);
      const views = leafViews(layout, 'context');
      expect(views).toContain('workflows');
      expect(views).toContain('jobs');
      expect(views.indexOf('workflows')).toBeLessThan(views.indexOf('jobs'));
      expect(leafActiveView(layout, 'context')).toBe('workflows');
      expect(leafIds(layout)).toContain('agent-col');
    }
    // The other presets keep Workflows out of the dock (it opens from the View menu).
    expect(leafViews(workspacePresetLayout('enhance', 'vertical'), 'context')).not.toContain(
      'workflows',
    );
  });

  it('opens the Animate tool in the Enhance hub with Inspector selected', () => {
    const layout = workspacePresetLayout('enhance', 'vertical');

    expect(leafViews(layout, 'browser')).toContain('effects');
    expect(leafViews(layout, 'context')).toContain('inspector');
    expect(leafActiveView(layout, 'context')).toBe('inspector');
    expect(JSON.stringify(layout)).not.toContain('"motion"');
  });
});

describe('first-run layout', () => {
  it('shows Joy Code on the very first run', () => {
    const cases = [
      ['vertical', 'monitor-col'],
      ['widescreen', 'monitor-row'],
    ] as const;
    for (const [mode, monitorGroup] of cases) {
      const layout = firstRunWorkspaceLayout('edit', mode);

      expect(leafIds(layout)).toContain('agent-col');
      // Every panel stays registered, so "Open Joy Code" can still bring it back.
      expect(Object.keys((layout as { panels: Record<string, unknown> }).panels).sort()).toEqual(
        [...PANEL_IDS].sort(),
      );
      expect(leafIds(layout)).toContain(monitorGroup);
    }
  });

  it('keeps Joy Code in the Automate workspace, which is about Joy Code', () => {
    expect(leafIds(firstRunWorkspaceLayout('automate', 'vertical'))).toContain('agent-col');
  });

  it('lets a saved layout win over the first-run collapse', () => {
    const saved = JSON.stringify(verticalDockLayout());
    const storage = memoryStorage({ [dockLayoutKey('vertical')]: saved });

    const plan = planWorkspaceLayout(storage, 'edit', 'vertical');

    expect(plan.restored).toBe(true);
    expect(plan.key).toBe(dockLayoutKey('vertical'));
    expect(leafIds(plan.layout)).toContain('agent-col');
    // The saved layout fixture is untouched.
    expect(storage.getItem(dockLayoutKey('vertical'))).toBe(saved);
  });

  it('uses the full-height first-run layout when nothing is saved', () => {
    const storage = memoryStorage();

    const plan = planWorkspaceLayout(storage, 'edit', 'vertical');

    expect(plan.restored).toBe(false);
    expect(plan.key).toBe(dockLayoutKey('vertical'));
    expect(leafIds(plan.layout)).toContain('agent-col');
  });

  it('drops a saved layout it cannot read and falls back to the first run', () => {
    const storage = memoryStorage({ [dockLayoutKey('vertical')]: '{not json' });

    const plan = planWorkspaceLayout(storage, 'edit', 'vertical');

    expect(plan.restored).toBe(false);
    expect(storage.getItem(dockLayoutKey('vertical'))).toBeNull();
    expect(storage.getItem(`${dockLayoutKey('vertical')}.unreadable`)).toBe('{not json');
    expect(leafIds(plan.layout)).toContain('agent-col');
  });

  it('keeps both unreadable layouts when the recovery slot contains different bytes', () => {
    const key = workspacePresetLayoutKey('vertical', 'edit');
    const initial = { [key]: '{new broken', [`${key}.unreadable`]: '{older broken' };
    const storage = memoryStorage(initial);
    expect(() => planWorkspaceLayout(storage, 'edit', 'vertical')).toThrow(
      /different saved bytes/u,
    );
    expect(Object.fromEntries(storage.entries())).toEqual(initial);
  });

  it('keeps unreadable layout bytes in place when quarantine cannot be read back', () => {
    const key = workspacePresetLayoutKey('vertical', 'edit');
    const storage = memoryStorage({ [key]: '{broken' });
    storage.setItem = () => undefined;
    expect(() => planWorkspaceLayout(storage, 'edit', 'vertical')).toThrow(/readback/u);
    expect(storage.getItem(key)).toBe('{broken');
  });

  it('gives a fresh profile the preview-first Edit layout (T-D12)', () => {
    const storage = memoryStorage();

    const plan = planWorkspaceLayout(storage, 'edit', DEFAULT_VIEW_MODE);

    expect(DEFAULT_VIEW_MODE).toBe('widescreen');
    expect(plan.restored).toBe(false);
    expect(plan.key).toBe(dockLayoutKey('widescreen'));
    // The widescreen seed puts the monitor in the top row, centre of the screen.
    expect(leafIds(plan.layout)).toContain('monitor-row');
    expect(leafIds(plan.layout)).toContain('agent-col');
  });

  it('restores a stored layout from the old default exactly as it was saved (T-D12)', () => {
    // A layout saved before this change: the old vertical default, Joy Code in its column.
    const oldLayout = JSON.stringify(verticalDockLayout());
    const storage = memoryStorage({ [dockLayoutKey('vertical')]: oldLayout });

    const plan = planWorkspaceLayout(storage, 'edit', 'vertical');

    expect(plan.restored).toBe(true);
    // The old vertical seed's monitor column is 500 wide, beside a 1000-wide tool area: kept as saved.
    const root = (plan.layout as { grid: { root: { data: { size: number; data: unknown }[] } } })
      .grid.root;
    expect(root.data[1]?.size).toBe(500);
    expect(leafIds(plan.layout)).toContain('monitor-col');
    expect(leafIds(plan.layout)).toContain('agent-col');
    // The stored bytes are not rewritten by the restore.
    expect(storage.getItem(dockLayoutKey('vertical'))).toBe(oldLayout);
  });

  it.each(['edit', 'enhance', 'audio-captions', 'automate', 'custom'] as const)(
    'places the rail at the full-height physical right in %s',
    (preset) => {
      for (const mode of ['vertical', 'widescreen'] as const) {
        const layout = firstRunWorkspaceLayout(preset, mode) as {
          grid: { orientation: string; root: { data: { type: string; data: { id?: string } }[] } };
        };
        expect(layout.grid.orientation).toBe('HORIZONTAL');
        const rail = layout.grid.root.data.at(-1);
        expect(rail?.type).toBe('leaf');
        expect(rail?.data.id).toBe('agent-col');
        expect(leafViews(layout, 'agent-col')).toEqual(['agent']);
        expect(leafIds(layout)).toContain('timeline-row');
      }
    },
  );

  it('a stored widescreen layout also loads unchanged (T-D12)', () => {
    const savedWidescreen = JSON.stringify(firstRunWorkspaceLayout('edit', 'widescreen'));
    const storage = memoryStorage({ [dockLayoutKey('widescreen')]: savedWidescreen });

    const plan = planWorkspaceLayout(storage, 'edit', 'widescreen');

    expect(plan.restored).toBe(true);
    expect(storage.getItem(dockLayoutKey('widescreen'))).toBe(savedWidescreen);
  });
});

describe('compact workspace recovery', () => {
  it.each(['vertical', 'widescreen'] as const)(
    'round trips the exact full %s layout across repeated compact operations',
    (mode) => {
      const key = workspacePresetLayoutKey(mode, 'edit');
      const other = workspacePresetLayoutKey(mode, 'automate');
      const storage = memoryStorage({ [other]: 'other-preset' });
      const layout = seedDockLayout(mode);
      enterCompactWorkspace(storage, 'edit', mode, layout, true);
      const { backup, saved } = compactWorkspaceKeys(mode, 'edit');
      const original = storage.getItem(backup);
      expect(original).toBe(serializeDockLayout(layout));
      enterCompactWorkspace(storage, 'edit', mode, { different: true }, true);
      expect(storage.getItem(backup)).toBe(original);
      const compact = planWorkspaceLayout(storage, 'edit', mode).layout;
      expect(leaveCompactWorkspace(storage, 'edit', mode, compact)).toBe(true);
      expect(storage.getItem(key)).toBe(original);
      expect(storage.getItem(saved)).toBe(serializeDockLayout(compact));
      expect(storage.getItem(other)).toBe('other-preset');
      expect(leaveCompactWorkspace(storage, 'edit', mode, compact)).toBe(false);
    },
  );

  it.each(['compact save', 'full restore', 'backup retirement'] as const)(
    'retains all recoverable bytes and allows a retry when compact exit loses its %s',
    (failure) => {
      const mode = 'vertical';
      const preset = 'edit';
      const key = workspacePresetLayoutKey(mode, preset);
      const { backup, saved } = compactWorkspaceKeys(mode, preset);
      const storedCompact = { ...(seedDockLayout(mode) as object), testResize: 99 };
      const storage = memoryStorage({
        [saved]: serializeDockLayout(storedCompact),
        unrelated: 'keep',
      });
      enterCompactWorkspace(storage, preset, mode, seedDockLayout(mode), true);
      const before = Object.fromEntries(storage.entries());
      const compact = { ...(seedDockLayout(mode) as object), testResize: 123 };
      const set = storage.setItem;
      const remove = storage.removeItem;
      storage.setItem = (name, value) => {
        if (failure === 'compact save' && name === saved) return;
        if (failure === 'full restore' && name === key) return;
        set(name, value);
      };
      storage.removeItem = (name) => {
        if (failure !== 'backup retirement' || name !== backup) remove(name);
      };

      expect(() => leaveCompactWorkspace(storage, preset, mode, compact)).toThrow(/readback/u);
      expect(Object.fromEntries(storage.entries())).toEqual(before);
      storage.setItem = set;
      storage.removeItem = remove;
      expect(leaveCompactWorkspace(storage, preset, mode, compact)).toBe(true);
      expect(storage.getItem(key)).toBe(before[backup]);
    },
  );

  it.each(['{broken', '{}', 'null'])(
    'does not consume an unusable full-layout backup %s',
    (raw) => {
      const mode = 'vertical';
      const key = workspacePresetLayoutKey(mode, 'edit');
      const { backup, saved } = compactWorkspaceKeys(mode, 'edit');
      const initial = {
        [key]: serializeDockLayout(seedDockLayout(mode)),
        [backup]: raw,
        [saved]: 'also retain these bytes',
        unrelated: 'keep',
      };
      const storage = memoryStorage(initial);
      expect(leaveCompactWorkspace(storage, 'edit', mode, seedDockLayout(mode))).toBe(false);
      expect(Object.fromEntries(storage.entries())).toEqual(initial);
    },
  );

  it.each([
    ['edit', 'media'],
    ['enhance', 'effects'],
    ['audio-captions', 'audio'],
    ['automate', 'workflows'],
    ['custom', 'media'],
  ] as const)(
    'keeps essential areas and grouped tools in %s across both modes',
    (preset, activeTool) => {
      for (const mode of ['vertical', 'widescreen'] as const) {
        const storage = memoryStorage();
        enterCompactWorkspace(storage, preset, mode, firstRunWorkspaceLayout(preset, mode), true);
        const layout = planWorkspaceLayout(storage, preset, mode).layout as {
          grid: { orientation: string; root: { data: { type: string; data: unknown }[] } };
        };
        expect(layout.grid.orientation).toBe('HORIZONTAL');
        const rail = layout.grid.root.data.at(-1);
        expect(rail?.type).toBe('leaf');
        expect(rail?.data).toMatchObject({ id: 'agent-col', views: ['agent'] });
        expect(leafIds(layout)).toContain('timeline-row');
        expect(leafViews(layout, 'context')).toEqual(
          expect.arrayContaining(['media', 'effects', 'inspector', 'scene3d', 'audio', 'jobs']),
        );
        expect(leafActiveView(layout, 'context')).toBe(activeTool);
        if (preset === 'automate') expect(leafViews(layout, 'context')).toContain('workflows');
        expect(leafIds(layout)).toContain(mode === 'vertical' ? 'monitor-col' : 'monitor-row');
      }
    },
  );

  it('restores a custom floating layout and keeps compact changes separately across restart', () => {
    const storage = memoryStorage();
    const custom = {
      grid: {
        width: 1332,
        height: 704,
        orientation: 'HORIZONTAL',
        root: {
          type: 'branch',
          size: 704,
          data: [
            {
              type: 'leaf',
              size: 719,
              data: { id: 'custom-main', views: ['media', 'flow'], activeView: 'flow' },
            },
            {
              type: 'leaf',
              size: 613,
              data: { id: 'custom-preview', views: ['monitor'], activeView: 'monitor' },
            },
          ],
        },
      },
      panels: {
        media: { id: 'media' },
        flow: { id: 'flow' },
        monitor: { id: 'monitor' },
        jobs: { id: 'jobs' },
        workflows: { id: 'workflows' },
      },
      activeGroup: 'custom-main',
      floatingGroups: [
        {
          data: { id: 'personal-float', views: ['jobs'], activeView: 'jobs' },
          position: { left: 71, top: 45, width: 400, height: 300 },
        },
      ],
      popoutGroups: [
        {
          data: { id: 'personal-popout', views: ['workflows'], activeView: 'workflows' },
          gridReferenceGroup: 'custom-main',
        },
      ],
      customMarker: 'retained',
    };
    enterCompactWorkspace(storage, 'custom', 'vertical', custom, true);
    expect(isCompactWorkspace(storage, 'custom', 'vertical')).toBe(true);
    const keys = compactWorkspaceKeys('vertical', 'custom');
    expect(storage.getItem(keys.backup)).not.toBeNull();
    const compact = planWorkspaceLayout(storage, 'custom', 'vertical').layout as Record<
      string,
      unknown
    >;
    compact.compactMarker = 'changed';
    expect(leaveCompactWorkspace(storage, 'custom', 'vertical', compact)).toBe(true);
    expect(isCompactWorkspace(storage, 'custom', 'vertical')).toBe(false);
    const restored = planWorkspaceLayout(storage, 'custom', 'vertical').layout as Record<
      string,
      unknown
    >;
    expect(restored).toMatchObject(custom);
    enterCompactWorkspace(storage, 'custom', 'vertical', restored, true);
    expect(
      (planWorkspaceLayout(storage, 'custom', 'vertical').layout as Record<string, unknown>)
        .compactMarker,
    ).toBe('changed');
  });

  it.each(['{broken compact', '{"grid":{}}'])(
    'recovers unreadable compact geometry independently of normal recovery: %s',
    (raw) => {
      const mode = 'vertical';
      const key = workspacePresetLayoutKey(mode, 'edit');
      const { backup, saved } = compactWorkspaceKeys(mode, 'edit');
      const full = seedDockLayout(mode);
      const previousFull = serializeDockLayout(full);
      const storage = memoryStorage({
        [key]: previousFull,
        [`${key}.unreadable`]: '{older normal recovery',
        [saved]: raw,
      });
      enterCompactWorkspace(storage, 'edit', mode, full, false);
      const plan = planWorkspaceLayout(storage, 'edit', mode);
      const expected = collapseJoyCodeGroup(compactDockLayout(mode, 'media', false));
      expect(serializeDockLayout(plan.layout)).toBe(serializeDockLayout(expected));
      expect(storage.getItem(backup)).toBe(previousFull);
      expect(storage.getItem(`${saved}.unreadable`)).toBe(raw);
      expect(leaveCompactWorkspace(storage, 'edit', mode, plan.layout)).toBe(true);
      expect(storage.getItem(`${key}.unreadable`)).toBe('{older normal recovery');
      expect(storage.getItem(`${saved}.unreadable`)).toBe(raw);
      expect(storage.getItem(key)).toBe(previousFull);
      expect(storage.getItem(backup)).toBeNull();
      expect(storage.getItem(saved)).toBe(serializeDockLayout(expected));
      enterCompactWorkspace(storage, 'edit', mode, full, false);
      expect(storage.getItem(key)).toBe(serializeDockLayout(expected));
    },
  );

  it('archives a damaged compact save on exit without blocking the full restore', () => {
    const mode = 'widescreen';
    const key = workspacePresetLayoutKey(mode, 'edit');
    const { backup, saved } = compactWorkspaceKeys(mode, 'edit');
    const storage = memoryStorage({ [`${key}.unreadable`]: '{older normal recovery' });
    const full = seedDockLayout(mode);
    enterCompactWorkspace(storage, 'edit', mode, full, true);
    const compact = planWorkspaceLayout(storage, 'edit', mode).layout;
    storage.setItem(saved, '{damaged compact');
    expect(leaveCompactWorkspace(storage, 'edit', mode, compact)).toBe(true);
    expect(storage.getItem(`${saved}.unreadable`)).toBe('{damaged compact');
    expect(storage.getItem(`${key}.unreadable`)).toBe('{older normal recovery');
    expect(storage.getItem(saved)).toBe(serializeDockLayout(compact));
    expect(storage.getItem(key)).toBe(serializeDockLayout(full));
    expect(storage.getItem(backup)).toBeNull();
  });

  it('retains the normal layout and compact source if the compact recovery copy is refused', () => {
    const mode = 'vertical';
    const key = workspacePresetLayoutKey(mode, 'edit');
    const { saved } = compactWorkspaceKeys(mode, 'edit');
    const full = seedDockLayout(mode);
    const initial = { [key]: serializeDockLayout(full), [saved]: '{broken compact' };
    const storage = memoryStorage(initial);
    const write = storage.setItem;
    storage.setItem = (name, value) => {
      if (name !== `${saved}.unreadable`) write(name, value);
    };
    expect(() => enterCompactWorkspace(storage, 'edit', mode, full, true)).toThrow(/readback/u);
    expect(Object.fromEntries(storage.entries())).toEqual(initial);
  });

  it('retains separate remembered widths for hidden full and compact rails', () => {
    const storage = memoryStorage();
    const fullWidth = joyCodeWidthKey('vertical', 'edit');
    const compactWidth = joyCodeWidthKey('vertical', 'edit', true);
    storage.setItem(fullWidth, '340');
    enterCompactWorkspace(
      storage,
      'edit',
      'vertical',
      collapseJoyCodeGroup(verticalDockLayout()),
      false,
    );
    storage.setItem(compactWidth, '200');
    expect(
      leaveCompactWorkspace(
        storage,
        'edit',
        'vertical',
        collapseJoyCodeGroup(verticalDockLayout()),
      ),
    ).toBe(true);
    expect(storage.getItem(fullWidth)).toBe('340');
    expect(storage.getItem(compactWidth)).toBe('200');
  });

  it('preserves an initially hidden Joy Code panel and keeps modes independent', () => {
    const storage = memoryStorage();
    const hidden = collapseJoyCodeGroup(verticalDockLayout());
    enterCompactWorkspace(storage, 'edit', 'vertical', hidden, false);
    expect(leafIds(planWorkspaceLayout(storage, 'edit', 'vertical').layout)).not.toContain(
      'agent-col',
    );
    expect(isCompactWorkspace(storage, 'edit', 'widescreen')).toBe(false);
    expect(leaveCompactWorkspace(storage, 'edit', 'vertical', hidden)).toBe(true);
    expect(leafIds(planWorkspaceLayout(storage, 'edit', 'vertical').layout)).not.toContain(
      'agent-col',
    );
  });
});

describe('installed HOST factory fixtures', () => {
  it('migrates recognized installed factory layouts and characterized resize histories, retaining exact raw bytes and visibility', async () => {
    const fixture = JSON.parse(
      await readFile(new URL('./__fixtures__/ui01-host-workspaces.json', import.meta.url), 'utf8'),
    ) as {
      captures: {
        preset: 'edit' | 'enhance' | 'audio-captions' | 'automate' | 'custom';
        mode: 'vertical' | 'widescreen';
        layout_key: string;
        layout_raw: string;
        capture_set?: string;
      }[];
    };
    expect(fixture.captures).toHaveLength(21);
    const ambiguous: string[] = [];
    for (const sample of fixture.captures) {
      const storage = memoryStorage({ [sample.layout_key]: sample.layout_raw });
      const plan = planWorkspaceLayout(storage, sample.preset, sample.mode);
      expect(plan.restored).toBe(true);
      if (sample.preset === 'custom') {
        expect(storage.getItem(`${sample.layout_key}.pre-ui01`)).toBeNull();
        expect(plan.layout).toEqual(JSON.parse(sample.layout_raw));
      } else if (storage.getItem(`${sample.layout_key}.pre-ui01`) === null) {
        expect(sample.capture_set).toBe('1360-final');
        ambiguous.push(`${sample.preset}/${sample.mode}`);
        expect(plan.layout).toEqual(JSON.parse(sample.layout_raw));
      } else {
        expect(storage.getItem(`${sample.layout_key}.pre-ui01`)).toBe(sample.layout_raw);
        expect(leafIds(plan.layout).includes('agent-col')).toBe(sample.preset === 'automate');
        expect((plan.layout as { grid: { orientation: string } }).grid.orientation).toBe(
          'HORIZONTAL',
        );
      }
      expect(storage.getItem(sample.layout_key)).toBe(sample.layout_raw);
    }
    expect(ambiguous.sort()).toEqual([]);
  });

  it('migrates the real 1518 x 774 Automate reopen and preserves a different manual sash', async () => {
    const fixture = JSON.parse(
      await readFile(new URL('./__fixtures__/ui01-host-workspaces.json', import.meta.url), 'utf8'),
    ) as {
      captures: { capture_set?: string; layout_key: string; layout_raw: string }[];
    };
    const captured = fixture.captures.find((row) => row.capture_set === 'reopen-1518')!;
    const storage = memoryStorage({ [captured.layout_key]: captured.layout_raw });
    const migrated = planWorkspaceLayout(storage, 'automate', 'widescreen');
    expect(storage.getItem(captured.layout_key + '.pre-ui01')).toBe(captured.layout_raw);
    expect(
      (migrated.layout as { grid: { root: { data: unknown[] } } }).grid.root.data.at(-1),
    ).toMatchObject({
      type: 'leaf',
      data: { id: 'agent-col', views: ['agent'] },
    });
    // Sol's exact unobserved-size collision: direct replay gives 420/343,
    // a 1px manual sash change gives 419/344, the other broad replay result.
    // No observed origin-to-target signature permits the latter migration.
    const collision = JSON.parse(captured.layout_raw);
    collision.grid.height = 763;
    collision.grid.root.data[0].size = 419;
    collision.grid.root.data[1].size = 344;
    const collisionRaw = JSON.stringify(collision);
    const collisionStorage = memoryStorage({ [captured.layout_key]: collisionRaw });
    const collisionPlan = planWorkspaceLayout(collisionStorage, 'automate', 'widescreen');
    expect(collisionStorage.getItem(captured.layout_key + '.pre-ui01')).toBeNull();
    expect(collisionPlan.layout).toEqual(collision);
    expect(collisionStorage.getItem(captured.layout_key)).toBe(collisionRaw);

    const manual = JSON.parse(captured.layout_raw);

    manual.grid.root.data[0].data[0].size += 17;
    manual.grid.root.data[0].data[1].size -= 17;
    const manualRaw = JSON.stringify(manual);
    const manualStorage = memoryStorage({ [captured.layout_key]: manualRaw });
    const preserved = planWorkspaceLayout(manualStorage, 'automate', 'widescreen');
    expect(manualStorage.getItem(captured.layout_key + '.pre-ui01')).toBeNull();
    expect(preserved.layout).toEqual(manual);
    expect(manualStorage.getItem(captured.layout_key)).toBe(manualRaw);
  });

  it('does not classify an exact minimum-size sash as an unconstrained factory layout', async () => {
    const fixture = JSON.parse(
      await readFile(new URL('./__fixtures__/ui01-host-workspaces.json', import.meta.url), 'utf8'),
    ) as {
      captures: { preset: string; mode: string; capture_set?: string; layout_raw: string }[];
    };
    const sample = fixture.captures.find(
      (row) => row.preset === 'edit' && row.mode === 'vertical' && !row.capture_set,
    )!;
    const seed = collapseJoyCodeGroup(legacySeedDockLayout('vertical'));
    const scaleWidth = (
      width: number,
      main: number,
      monitor: number,
      browser: number,
      context: number,
    ) => {
      const x = JSON.parse(sample.layout_raw);
      x.grid.width = width;
      x.grid.height = 1000;
      x.grid.root.size = 1000;
      const [left, right] = x.grid.root.data;
      left.size = main;
      right.size = monitor;
      left.data[0].size = 524;
      left.data[1].size = 476;
      left.data[0].data[0].size = browser;
      left.data[0].data[1].size = context;
      return x;
    };
    expect(
      matchesSerializedLegacyFactory(scaleWidth(282, 218, 64, 109, 109), seed, 'edit', 'vertical'),
    ).toBe(false);
    expect(
      matchesSerializedLegacyFactory(scaleWidth(284, 219, 65, 109, 110), seed, 'edit', 'vertical'),
    ).toBe(true);

    // Synthetic proportions exercise the otherwise unreachable 72px vertical
    // boundary at the minimum eligible overall grid height.
    const splitSeed = JSON.parse(JSON.stringify(seed));
    splitSeed.grid.root.data[0].data[0].size = 1;
    splitSeed.grid.root.data[0].data[1].size = 2;
    const scaleHeight = (height: number, top: number, bottom: number) => {
      const x = JSON.parse(sample.layout_raw);
      x.grid.height = height;
      x.grid.root.size = height;
      x.grid.root.data[0].data[0].size = top;
      x.grid.root.data[0].data[1].size = bottom;
      return x;
    };
    expect(
      matchesSerializedLegacyFactory(scaleHeight(216, 72, 144), splitSeed, 'edit', 'vertical'),
    ).toBe(false);
    expect(
      matchesSerializedLegacyFactory(scaleHeight(219, 73, 146), splitSeed, 'edit', 'vertical'),
    ).toBe(true);
  });

  it('retains modified sash, active tab, metadata, and floating layouts as user-owned', async () => {
    const fixture = JSON.parse(
      await readFile(new URL('./__fixtures__/ui01-host-workspaces.json', import.meta.url), 'utf8'),
    ) as {
      captures: { preset: string; mode: string; layout_key: string; layout_raw: string }[];
    };
    const sample = fixture.captures.find(
      (row) => row.preset === 'edit' && row.mode === 'widescreen',
    )!;
    const baseline = JSON.parse(sample.layout_raw);
    const variants: unknown[] = [];
    const sash = structuredClone(baseline);
    sash.grid.root.data[0].data[0].size += 1;
    sash.grid.root.data[0].data[1].size -= 1;
    variants.push(sash);
    const active = structuredClone(baseline);
    active.grid.root.data[0].data[0].data.activeView = 'effects';
    variants.push(active);
    const metadata = structuredClone(baseline);
    metadata.panels.media.title = 'My panel';
    variants.push(metadata);
    const floating = structuredClone(baseline);
    floating.floatingGroups = [];
    variants.push(floating);
    for (const variant of variants) {
      const raw = JSON.stringify(variant);
      const storage = memoryStorage({ [sample.layout_key]: raw });
      planWorkspaceLayout(storage, 'edit', 'widescreen');
      expect(storage.getItem(`${sample.layout_key}.pre-ui01`)).toBeNull();
      expect(storage.getItem(sample.layout_key)).toBe(raw);
    }
  });
});

describe('legacy factory migration', () => {
  it.each(['vertical', 'widescreen'] as const)(
    'preserves an unproven raw %s seed as user-owned',
    (mode) => {
      const old = JSON.stringify(collapseJoyCodeGroup(legacySeedDockLayout(mode)));
      const key = workspacePresetLayoutKey(mode, 'edit');
      const storage = memoryStorage({ [key]: old });
      const plan = planWorkspaceLayout(storage, 'edit', mode);
      expect(plan.restored).toBe(true);
      expect(storage.getItem(key)).toBe(old);
      expect(storage.getItem(`${key}.pre-ui01`)).toBeNull();
    },
  );

  it('does not remove the original when a migration backup is refused', async () => {
    const fixture = JSON.parse(
      await readFile(new URL('./__fixtures__/ui01-host-workspaces.json', import.meta.url), 'utf8'),
    ) as {
      captures: { preset: string; mode: string; layout_key: string; layout_raw: string }[];
    };
    const sample = fixture.captures.find(
      (row) => row.preset === 'edit' && row.mode === 'widescreen',
    )!;
    const storage = memoryStorage({ [sample.layout_key]: sample.layout_raw });
    const originalSet = storage.setItem;
    storage.setItem = (name, value) => {
      if (name.endsWith('.pre-ui01')) throw new Error('backup denied');
      originalSet(name, value);
    };
    expect(() => planWorkspaceLayout(storage, 'edit', 'widescreen')).toThrow('backup denied');
    expect(storage.getItem(sample.layout_key)).toBe(sample.layout_raw);
  });

  it('keeps a modified legacy layout byte-for-byte and does not call it factory', () => {
    const old = legacySeedDockLayout('vertical') as { activeGroup: string };
    old.activeGroup = 'browser';
    const raw = JSON.stringify(old);
    const key = workspacePresetLayoutKey('vertical', 'edit');
    const storage = memoryStorage({ [key]: raw });
    const plan = planWorkspaceLayout(storage, 'edit', 'vertical');
    expect(plan.restored).toBe(true);
    expect(storage.getItem(key)).toBe(raw);
    expect(storage.getItem(`${key}.pre-ui01`)).toBeNull();
    expect((plan.layout as { activeGroup: string }).activeGroup).toBe('browser');
  });
});

describe('workspace preset layout persistence', () => {
  it('loads a pre-panel-menu saved-layout fixture unchanged and restores the saved group state', () => {
    const key = workspacePresetLayoutKey('vertical', 'edit');
    const preMenuFixture = JSON.stringify(verticalDockLayout());
    const storage = memoryStorage({ [key]: preMenuFixture });

    const loadedBeforeMenu = planWorkspaceLayout(storage, 'edit', 'vertical');

    expect(loadedBeforeMenu.restored).toBe(true);
    expect(storage.getItem(key)).toBe(preMenuFixture);

    const movedGroupLayout = {
      ...(loadedBeforeMenu.layout as Record<string, unknown>),
      activeGroup: 'context',
    };
    persistWorkspacePresetLayout(storage, 'edit', 'vertical', movedGroupLayout);

    const afterRestart = planWorkspaceLayout(storage, 'edit', 'vertical');

    expect(afterRestart.restored).toBe(true);
    expect(afterRestart.layout).toMatchObject({
      activeGroup: 'context',
      joyLayoutVersion: 2,
    });
    expect(leafIds(afterRestart.layout)).toEqual(leafIds(loadedBeforeMenu.layout));
  });

  it('keeps a deliberately closed panel absent when its saved layout is restored', async () => {
    const layout = structuredClone(verticalDockLayout()) as {
      panels: Record<string, unknown>;
      grid: { root: Record<string, unknown> };
    };
    delete layout.panels.jobs;
    const removeClosedPanel = (node: unknown): void => {
      if (node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach(removeClosedPanel);
        return;
      }
      const record = node as Record<string, unknown>;
      if (record.data !== null && typeof record.data === 'object') {
        const data = record.data as Record<string, unknown>;
        const views = data.views;
        if (Array.isArray(views)) {
          const remainingViews = views.filter((id) => id !== 'jobs');
          data.views = remainingViews;
          if (data.activeView === 'jobs') data.activeView = remainingViews[0];
        }
      }
      Object.values(record).forEach(removeClosedPanel);
    };
    removeClosedPanel(layout.grid.root);

    const storage = memoryStorage();
    const key = persistWorkspacePresetLayout(storage, 'edit', 'vertical', layout);
    const afterRestart = planWorkspaceLayout(storage, 'edit', 'vertical');
    const appSource = await readFile(new URL('./App.tsx', import.meta.url), 'utf8');

    expect(afterRestart.restored).toBe(true);
    expect(key).toBe(workspacePresetLayoutKey('vertical', 'edit'));
    expect(leafViews(afterRestart.layout, 'context')).not.toContain('jobs');
    expect(
      Object.keys((afterRestart.layout as { panels: Record<string, unknown> }).panels),
    ).not.toContain('jobs');
    expect(appSource).toMatch(/if\s*\(!restoredSavedLayout\)\s*ensureDockPanels\(api\)/);
  });

  it('keeps each preset and view mode in its own storage slot', () => {
    const storage = memoryStorage();
    const editVertical = '{"layoutMarker":"saved edit vertical"}';
    const automateVertical = '{"layoutMarker":"saved automate vertical"}';
    const automateWidescreen = '{"layoutMarker":"saved automate widescreen"}';

    storage.setItem(workspacePresetLayoutKey('vertical', 'edit'), editVertical);
    storage.setItem(workspacePresetLayoutKey('vertical', 'automate'), automateVertical);
    storage.setItem(workspacePresetLayoutKey('widescreen', 'automate'), automateWidescreen);

    expect(workspacePresetLayoutKey('vertical', 'edit')).toBe('joy-media.dockview.vertical.v14');
    expect(storage.getItem('joy-media.dockview.vertical.v14')).toBe(editVertical);
    expect(storage.getItem('joy-media.workspace.automate.vertical.v2')).toBe(automateVertical);
    expect(storage.getItem('joy-media.workspace.automate.widescreen.v2')).toBe(automateWidescreen);
    expect(
      (planWorkspaceLayout(storage, 'edit', 'vertical').layout as { layoutMarker: string })
        .layoutMarker,
    ).toBe('saved edit vertical');
    expect(
      (planWorkspaceLayout(storage, 'automate', 'vertical').layout as { layoutMarker: string })
        .layoutMarker,
    ).toBe('saved automate vertical');
    expect(
      (planWorkspaceLayout(storage, 'automate', 'widescreen').layout as { layoutMarker: string })
        .layoutMarker,
    ).toBe('saved automate widescreen');
  });

  it('upgrades a disposable v12/v13 profile cleanly without losing raw bytes, overwriting v14, or reviving Flow', async () => {
    const fixture = JSON.parse(
      await readFile(new URL('./__fixtures__/ui01-host-workspaces.json', import.meta.url), 'utf8'),
    ) as {
      captures: { preset: string; mode: string; capture_set?: string; layout_raw: string }[];
    };
    const v12WideFactory = fixture.captures.find(
      (row) => row.preset === 'edit' && row.mode === 'widescreen' && !row.capture_set,
    )!;
    const v13VerticalManual = JSON.parse(
      fixture.captures.find(
        (row) => row.preset === 'edit' && row.mode === 'vertical' && !row.capture_set,
      )!.layout_raw,
    );
    v13VerticalManual.grid.root.data[0].data[0].size += 23;
    v13VerticalManual.grid.root.data[0].data[1].size -= 23;
    const v13VerticalManualRaw = JSON.stringify(v13VerticalManual);

    const compactFullRaw = serializeDockLayout(verticalDockLayout());
    const compactSavedRaw = serializeDockLayout(compactDockLayout('vertical', 'media', false));
    const compactKeys = compactWorkspaceKeys('vertical', 'edit');

    // Disposable old profile: v12 widescreen factory, v13 vertical manual sash, compact backup, and no readable prefs.
    const profile = memoryStorage({
      'joy-media.dockview.widescreen.v12': v12WideFactory.layout_raw,
      'joy-media.dockview.vertical.v13': v13VerticalManualRaw,
      [compactKeys.backup]: compactFullRaw,
      [compactKeys.saved]: compactSavedRaw,
    });

    // Startup upgrade copies legacy slots into v14 once while leaving original v12/v13 bytes intact.
    migrateLegacyDockLayout(profile);
    expect(profile.getItem('joy-media.dockview.widescreen.v14')).toBe(v12WideFactory.layout_raw);
    expect(profile.getItem('joy-media.dockview.vertical.v14')).toBe(v13VerticalManualRaw);
    expect(profile.getItem('joy-media.dockview.widescreen.v12')).toBe(v12WideFactory.layout_raw);
    expect(profile.getItem('joy-media.dockview.vertical.v13')).toBe(v13VerticalManualRaw);

    // Widescreen factory upgrades to v14 without reviving retired Flow tab, backing up exact bytes.
    const widePlan = planWorkspaceLayout(profile, 'edit', 'widescreen');
    expect(widePlan.restored).toBe(true);
    expect(leafViews(widePlan.layout, 'timeline-row')).toEqual(['timeline']);
    expect(profile.getItem('joy-media.dockview.widescreen.v14.pre-ui01')).toBe(
      v12WideFactory.layout_raw,
    );

    // Vertical manual sash is respected and NOT overwritten with factory seed.
    const verticalPlan = planWorkspaceLayout(profile, 'edit', 'vertical');
    expect(verticalPlan.restored).toBe(true);
    expect(verticalPlan.layout).toEqual(v13VerticalManual);
    expect(profile.getItem('joy-media.dockview.vertical.v14.pre-ui01')).toBeNull();

    // Compact backup remains intact and restorable into the v14 slot.
    expect(isCompactWorkspace(profile, 'edit', 'vertical')).toBe(true);
    expect(leaveCompactWorkspace(profile, 'edit', 'vertical', JSON.parse(compactSavedRaw))).toBe(
      true,
    );
    expect(profile.getItem('joy-media.dockview.vertical.v14')).toBe(compactFullRaw);

    // Repeat migration never overwrites an existing v14 layout.
    migrateLegacyDockLayout(profile);
    expect(profile.getItem('joy-media.dockview.vertical.v14')).toBe(compactFullRaw);

    // Vertical-only v13 profile with no readable prefs infers vertical mode.
    const verticalOnlyProfile = memoryStorage({
      'joy-media.dockview.vertical.v13': v13VerticalManualRaw,
    });
    expect(loadEditorUiPreferences(verticalOnlyProfile).viewMode).toBe('vertical');

    // Storage failure during upgrade leaves v12 bytes intact for recovery.
    const failingProfile = memoryStorage({
      'joy-media.dockview.widescreen.v12': v12WideFactory.layout_raw,
    });
    const origSet = failingProfile.setItem;
    failingProfile.setItem = (name, value) => {
      if (name === 'joy-media.dockview.widescreen.v14') throw new Error('disk full');
      origSet(name, value);
    };
    expect(() => migrateLegacyDockLayout(failingProfile)).toThrow('disk full');
    expect(failingProfile.getItem('joy-media.dockview.widescreen.v12')).toBe(
      v12WideFactory.layout_raw,
    );
  });

  it('keeps the first-run Edit layout after visiting Automate', () => {
    const storage = memoryStorage();
    const firstEdit = planWorkspaceLayout(storage, 'edit', 'vertical');
    expect(firstEdit.key).toBe(workspacePresetLayoutKey('vertical', 'edit'));
    storage.setItem(firstEdit.key, JSON.stringify(firstEdit.layout));

    const automate = planWorkspaceLayout(storage, 'automate', 'vertical');
    storage.setItem(
      workspacePresetLayoutKey('vertical', 'automate'),
      JSON.stringify(automate.layout),
    );

    const editAfterAutomate = planWorkspaceLayout(storage, 'edit', 'vertical');

    expect(editAfterAutomate.restored).toBe(true);
    expect(leafIds(editAfterAutomate.layout)).toContain('agent-col');
  });

  it('never changes a saved Edit layout while Automate is active', () => {
    const storage = memoryStorage();
    const savedEdit = JSON.stringify(verticalDockLayout());
    const editKey = workspacePresetLayoutKey('vertical', 'edit');
    storage.setItem(editKey, savedEdit);

    storage.setItem(
      workspacePresetLayoutKey('vertical', 'automate'),
      JSON.stringify(workspacePresetLayout('automate', 'vertical')),
    );

    expect(storage.getItem(editKey)).toBe(savedEdit);
    const edit = planWorkspaceLayout(storage, 'edit', 'vertical');
    expect(edit.key).toBe(editKey);
    expect(edit.restored).toBe(true);
    expect(leafIds(edit.layout)).toContain('agent-col');
  });

  it('keeps the saved Edit layout byte-for-byte intact while Automate persists its layout', () => {
    const storage = memoryStorage();
    const editKey = workspacePresetLayoutKey('vertical', 'edit');
    const automateKey = workspacePresetLayoutKey('vertical', 'automate');
    const savedEdit = JSON.stringify(firstRunWorkspaceLayout('edit', 'vertical'));
    storage.setItem(editKey, savedEdit);

    const changedAutomateLayout = {
      ...(workspacePresetLayout('automate', 'vertical') as Record<string, unknown>),
      layoutMarker: 'automate layout changed',
    };
    persistWorkspacePresetLayout(storage, 'automate', 'vertical', changedAutomateLayout);

    expect(storage.getItem(editKey)).toBe(savedEdit);
    expect(
      storage
        .entries()
        .map(([key]) => key)
        .sort(),
    ).toEqual([editKey, automateKey].sort());
    expect(JSON.parse(storage.getItem(automateKey) ?? 'null').layoutMarker).toBe(
      'automate layout changed',
    );

    const editAfterAutomate = planWorkspaceLayout(storage, 'edit', 'vertical');
    expect(editAfterAutomate.restored).toBe(true);
    expect(leafIds(editAfterAutomate.layout)).toContain('agent-col');
    expect(storage.getItem(editKey)).toBe(savedEdit);
  });

  it('routes App layout-change and view-mode saves through preset-aware persistence', async () => {
    const appSource = await readFile(new URL('./App.tsx', import.meta.url), 'utf8');
    const switchStart = appSource.indexOf('const switchEditorView = useCallback');
    const switchEnd = appSource.indexOf('const recordExportEntry = useCallback', switchStart);
    const layoutListenerStart = appSource.indexOf('const persistDockLayout = () =>');
    const layoutListenerEnd = appSource.indexOf(
      'event.api.onDidLayoutChange(persistDockLayout)',
      layoutListenerStart,
    );

    expect(switchStart).toBeGreaterThanOrEqual(0);
    expect(switchEnd).toBeGreaterThan(switchStart);
    expect(layoutListenerStart).toBeGreaterThanOrEqual(0);
    expect(layoutListenerEnd).toBeGreaterThan(layoutListenerStart);
    expect(appSource.slice(switchStart, switchEnd)).toMatch(
      /persistWorkspacePresetLayout\(\s*storage,\s*workspacePresetRef\.current,\s*current,\s*api\.toJSON\(\),?\s*\)/,
    );
    expect(appSource.slice(layoutListenerStart, layoutListenerEnd)).toMatch(
      /persistWorkspacePresetLayout\(\s*storage,\s*workspacePresetRef\.current,\s*viewModeRef\.current,\s*event\.api\.toJSON\(\),?\s*\)/,
    );
  });

  it.each(['throws', 'silently drops'] as const)(
    'rolls back Reset Workspace when a late removal %s',
    (failure) => {
      const later = compactWorkspaceKeys('widescreen', 'automate').backup;
      const storage = memoryStorage({
        [WORKSPACE_RESET_SNAPSHOT_KEY]: 'prior recovery',
        [EDITOR_UI_PREFERENCES_KEY]: JSON.stringify({
          ...DEFAULT_EDITOR_UI_PREFERENCES,
          viewMode: 'vertical',
        }),
        [workspacePresetLayoutKey('vertical', 'edit')]: 'current edit',
        [later]: 'full layout',
      });
      const before = storage.entries();
      const remove = storage.removeItem;
      storage.removeItem = (key) => {
        if (key !== later) return remove(key);
        if (failure === 'throws') throw new Error('removal failed');
      };
      expect(() => resetWorkspaceStorage(storage)).toThrow();
      expect(new Map(storage.entries())).toEqual(new Map(before));
    },
  );

  it('keeps the last successful reset snapshot when a later reset is refused', () => {
    const key = workspacePresetLayoutKey('vertical', 'edit');
    const storage = memoryStorage({
      [EDITOR_UI_PREFERENCES_KEY]: JSON.stringify(DEFAULT_EDITOR_UI_PREFERENCES),
      [key]: 'original geometry',
    });
    resetWorkspaceStorage(storage);
    const previousSnapshot = storage.getItem(WORKSPACE_RESET_SNAPSHOT_KEY);
    expect(previousSnapshot).not.toBeNull();
    storage.setItem(key, 'new geometry');
    const beforeRefusal = storage.entries();
    const originalSet = storage.setItem;
    let refuse = true;
    storage.setItem = (name, value) => {
      if (refuse && name === EDITOR_UI_PREFERENCES_KEY) throw new Error('stale');
      originalSet(name, value);
    };

    expect(() => resetWorkspaceStorage(storage)).toThrow('stale');
    expect(storage.getItem(WORKSPACE_RESET_SNAPSHOT_KEY)).toBe(previousSnapshot);
    expect(storage.entries()).toEqual(beforeRefusal);
    expect(storage.getItem(key)).toBe('new geometry');
    refuse = false;
    expect(restoreWorkspaceResetSnapshot(storage)).toBe(true);
    expect(storage.getItem(key)).toBe('original geometry');
  });

  it.each(['throws', 'silently drops'] as const)(
    'rolls back reset restoration when a later geometry write %s',
    (failure) => {
      const first = workspacePresetLayoutKey('vertical', 'edit');
      const later = compactWorkspaceKeys('widescreen', 'automate').backup;
      const storage = memoryStorage({
        [EDITOR_UI_PREFERENCES_KEY]: JSON.stringify({
          ...DEFAULT_EDITOR_UI_PREFERENCES,
          viewMode: 'vertical',
        }),
        [first]: 'old edit geometry',
        [later]: '{old unreadable backup',
        unrelated: 'keep',
      });
      resetWorkspaceStorage(storage);
      storage.setItem(first, 'new edit geometry');
      const before = Object.fromEntries(storage.entries());
      const set = storage.setItem;
      storage.setItem = (name, value) => {
        if (name === later) {
          if (failure === 'throws') throw new Error('injected write failure');
          return;
        }
        set(name, value);
      };
      expect(() => restoreWorkspaceResetSnapshot(storage)).toThrow(/write failure|readback/u);
      expect(Object.fromEntries(storage.entries())).toEqual(before);
      storage.setItem = set;
      expect(restoreWorkspaceResetSnapshot(storage)).toBe(true);
      expect(storage.getItem(later)).toBe('{old unreadable backup');
      expect(storage.getItem(first)).toBe('old edit geometry');
    },
  );

  it.each(['{broken', '{"other":"partial"}'])(
    'does not change current values while retaining unreadable or partial reset snapshots',
    (raw) => {
      const initial = {
        [WORKSPACE_RESET_SNAPSHOT_KEY]: raw,
        [workspacePresetLayoutKey('vertical', 'edit')]: 'current',
        unrelated: 'keep',
      };
      const storage = memoryStorage(initial);
      expect(restoreWorkspaceResetSnapshot(storage)).toBe(false);
      expect(Object.fromEntries(storage.entries())).toEqual(initial);
    },
  );

  it('round trips reset geometry and raw compact backups across both orientations', () => {
    const keys = (['vertical', 'widescreen'] as const).flatMap((mode) => [
      workspacePresetLayoutKey(mode, 'edit'),
      workspacePresetLayoutKey(mode, 'automate'),
      ...Object.values(compactWorkspaceKeys(mode, 'edit')),
    ]);
    const raw = Object.fromEntries(keys.map((key, index) => [key, `saved-${index}`]));
    const storage = memoryStorage(raw);
    resetWorkspaceStorage(storage);
    expect(keys.every((key) => storage.getItem(key) === null)).toBe(true);
    expect(restoreWorkspaceResetSnapshot(storage)).toBe(true);
    expect(restoreWorkspaceResetSnapshot(storage)).toBe(true);
    expect(Object.fromEntries(keys.map((key) => [key, storage.getItem(key)]))).toEqual(raw);
  });

  it('does not clear current geometry if the Reset Workspace snapshot cannot be read back', () => {
    const key = workspacePresetLayoutKey('vertical', 'edit');
    const storage = memoryStorage({ [key]: 'current', unrelated: 'keep' });
    const set = storage.setItem;
    storage.setItem = (name, value) => {
      if (name !== WORKSPACE_RESET_SNAPSHOT_KEY) set(name, value);
    };
    expect(() => resetWorkspaceStorage(storage)).toThrow(/readback/u);
    expect(Object.fromEntries(storage.entries())).toEqual({ [key]: 'current', unrelated: 'keep' });
  });

  it('persists real preference defaults and resets every saved workspace layout and legacy view key', () => {
    const modes = ['vertical', 'widescreen'] as const;
    const presets = ['edit', 'enhance', 'audio-captions', 'automate', 'custom'] as const;
    const initial: Record<string, string> = {
      [EDITOR_UI_PREFERENCES_KEY]: 'custom preferences',
      'joy-media.view-mode.v1': 'widescreen',
      'joy-media.unrelated.v1': 'preserve me',
    };
    for (const mode of modes) {
      for (const preset of presets) {
        initial[workspacePresetLayoutKey(mode, preset)] = `${mode}:${preset}`;
      }
    }
    const storage = memoryStorage(initial);

    const target = resetWorkspaceStorage(storage);

    expect(target).toEqual({
      mode: DEFAULT_EDITOR_UI_PREFERENCES.viewMode,
      preset: DEFAULT_EDITOR_UI_PREFERENCES.workspacePreset,
    });
    expect(storage.getItem(EDITOR_UI_PREFERENCES_KEY)).toBe(
      JSON.stringify(DEFAULT_EDITOR_UI_PREFERENCES),
    );
    expect(storage.getItem('joy-media.unrelated.v1')).toBe('preserve me');
    expect(storage.getItem(WORKSPACE_RESET_SNAPSHOT_KEY)).not.toBeNull();
    expect(restoreWorkspaceResetSnapshot(storage)).toBe(true);
    for (const [key, value] of Object.entries(initial)) {
      expect(storage.getItem(key)).toBe(value);
    }
  });
});
