import { mkdtempSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROFILE_EDITOR_PREFERENCES,
  PROFILE_PLUGIN_KEY,
  PROFILE_UI_KEY,
  type ProfileSettingsBridgeRequest,
} from '@joy-media/project-persistence';
import {
  applyDesktopProfileOperation,
  initializeDesktopProfileSettings,
  prepareDesktopProfileOperation,
  readDesktopProfileSettings,
  writeDesktopProfileSetting,
} from '@joy-media/project-persistence/desktop';
import { createDesktopProfileStorage } from './desktop-profile-storage.js';
import { guardBrowserStorage } from './app-storage-boundary.js';
import { acquireProjectWriter, type OriginWriterLockManager } from './project-writer.js';
import { DEMO_PANEL_PLUGIN_ID, createEditorPluginHost } from './plugin-host.js';
import {
  loadEditorUiPreferences,
  updateEditorUiPreferences,
  updateMonitorViewPreferences,
} from './ui-preferences.js';
import { commitUserGuideDrag, withMonitorSwitch } from './monitor/monitor-view-options.js';
import {
  planWorkspaceLayout,
  resetWorkspaceStorage,
  restoreWorkspaceResetSnapshot,
  workspacePresetLayoutKey,
} from './workspace-presets.js';
function fixture(seed: Readonly<Record<string, string | null>> = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'joy-profile-bridge-evidence-'));
  const file = join(profile, 'joy-media.sqlite3');
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
  );
  db.close();
  const originalUi = JSON.stringify({
    ...DEFAULT_PROFILE_EDITOR_PREFERENCES,
    timelineSnapping: true,
    retained: { value: 99 },
  });
  const originalPlugins = JSON.stringify({
    safeMode: false,
    enabledIds: [DEMO_PANEL_PLUGIN_ID],
    projectData: { [DEMO_PANEL_PLUGIN_ID]: { note: 'keep' } },
  });
  const chromium = new Map([
    [PROFILE_UI_KEY, originalUi],
    [PROFILE_PLUGIN_KEY, originalPlugins],
  ]);
  for (const [key, value] of Object.entries(seed)) {
    if (value === null) chromium.delete(key);
    else chromium.set(key, value);
  }
  const original = new Map(chromium);
  const raw = {
    getItem: (key: string) => chromium.get(key) ?? null,
    setItem: (key: string, value: string) => {
      chromium.set(key, value);
    },
    removeItem: (key: string) => {
      chromium.delete(key);
    },
  };
  const bridge = {
    profileSettings(request: ProfileSettingsBridgeRequest) {
      if (request.action === 'initialize')
        return initializeDesktopProfileSettings(profile, request.legacy);
      if (request.action === 'read') return readDesktopProfileSettings(profile);
      return writeDesktopProfileSetting(
        profile,
        request.key,
        request.value,
        request.expectedRevision,
      );
    },
  };
  const storage = createDesktopProfileStorage(raw, bridge);
  const apply = (operation: Parameters<typeof prepareDesktopProfileOperation>[1]) =>
    applyDesktopProfileOperation(profile, prepareDesktopProfileOperation(profile, operation));
  return {
    profile,
    file,
    chromium,
    original,
    storage,
    bridge,
    raw,
    apply,
    hash: () => createHash('sha256').update(readFileSync(file)).digest('hex'),
  };
}
describe('Desktop guarded profile storage interoperability', () => {
  it('reads CLI settings back through the real editor preference loader and writes them back through the same authority', () => {
    const f = fixture();
    f.apply({ kind: 'settings.set', key: 'timelineSnapping', value: false });
    f.apply({ kind: 'settings.set', key: 'monitorView.grid', value: true });
    const loaded = loadEditorUiPreferences(f.storage);
    expect(loaded.timelineSnapping).toBe(false);
    expect(loaded.monitorView?.grid).toBe(true);
    updateEditorUiPreferences(f.storage, (current) => ({
      ...current,
      monitorPreview: { quality: 'half' },
    }));
    expect(
      JSON.parse(readDesktopProfileSettings(f.profile).values[PROFILE_UI_KEY]!).monitorPreview
        .quality,
    ).toBe('half');
    expect(
      JSON.parse(readDesktopProfileSettings(f.profile).values[PROFILE_UI_KEY]!).retained,
    ).toEqual({ value: 99 });
    expect(f.chromium).toEqual(f.original);
  });
  it('restores the selected preset through the existing saved Dockview route without overwriting its geometry', () => {
    const f = fixture();
    const key = workspacePresetLayoutKey('widescreen', 'enhance');
    const initial = planWorkspaceLayout(f.storage, 'enhance', 'widescreen');
    f.storage.setItem(key, JSON.stringify(initial.layout));
    const geometry = f.chromium.get(key);
    f.apply({ kind: 'workspace.restore', preset: 'enhance' });
    const reloaded = createDesktopProfileStorage(f.raw, f.bridge);
    const preferences = loadEditorUiPreferences(reloaded);
    expect(preferences.workspacePreset).toBe('enhance');
    expect(
      planWorkspaceLayout(reloaded, preferences.workspacePreset, preferences.viewMode).restored,
    ).toBe(true);
    expect(f.chromium.get(key)).toBe(geometry);
    expect(f.chromium.get(PROFILE_UI_KEY)).toBe(f.original.get(PROFILE_UI_KEY));
  });
  it('shows actual authored guides through the same Monitor preference loader', () => {
    const f = fixture();
    f.apply({ kind: 'guide.add', axis: 'x', position: 123.5, extent: 1920 });
    f.apply({ kind: 'settings.set', key: 'monitorView.rulers', value: true });
    expect(loadEditorUiPreferences(f.storage).monitorView).toMatchObject({
      rulers: true,
      guides: [{ axis: 'x', position: 123.5 }],
    });
  });
  it('blocks a stale retained storage write after another process changes the profile', () => {
    const f = fixture();
    const old = f.storage.getItem(PROFILE_UI_KEY)!;
    f.apply({ kind: 'workspace.restore', preset: 'automate' });
    const bytes = f.hash();
    expect(() => f.storage.setItem(PROFILE_UI_KEY, old)).toThrow('stale');
    expect(f.hash()).toBe(bytes);
  });
  it('revokes a retained plugin callback after native CLI disable, preserving private data and Chromium originals', () => {
    const f = fixture();
    const host = createEditorPluginHost(f.storage);
    const retained = host.setProjectData;
    expect(host.canMountDemoPanel()).toBe(true);
    retained(DEMO_PANEL_PLUGIN_ID, { note: 'before-revocation' });
    f.apply({ kind: 'plugin.disable', pluginId: DEMO_PANEL_PLUGIN_ID });
    const bytes = f.hash();
    retained(DEMO_PANEL_PLUGIN_ID, { note: 'must-not-save' });
    expect(f.hash()).toBe(bytes);
    expect(host.getProjectData(DEMO_PANEL_PLUGIN_ID)).toEqual({ note: 'before-revocation' });
    expect(host.canMountDemoPanel()).toBe(false);
    expect(f.chromium).toEqual(f.original);
  });
  it('rejects direct plugin-data writes through the bridge when the current plugin is disabled', () => {
    const f = fixture();
    f.apply({ kind: 'plugin.disable', pluginId: DEMO_PANEL_PLUGIN_ID });
    const state = readDesktopProfileSettings(f.profile);
    const next = JSON.parse(state.values[PROFILE_PLUGIN_KEY]!);
    next.projectData[DEMO_PANEL_PLUGIN_ID] = { note: 'must-not-save' };
    const bytes = f.hash();
    expect(() =>
      f.bridge.profileSettings({
        action: 'write',
        key: PROFILE_PLUGIN_KEY,
        value: JSON.stringify(next),
        expectedRevision: state.revision,
      }),
    ).toThrow('no longer has permission');
    expect(f.hash()).toBe(bytes);
  });
  it('leaves browser-only profiles on their existing guarded storage contract', () => {
    const values = new Map<string, string>();
    const raw = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    };
    expect(createDesktopProfileStorage(raw)).toBe(raw);
  });
});

describe('settings review regressions through the Desktop storage adapter', () => {
  it('merges a mounted Monitor switch into fresh CLI guides and retains opaque Monitor/guide metadata', () => {
    const f = fixture({
      [PROFILE_UI_KEY]: JSON.stringify({
        ...DEFAULT_PROFILE_EDITOR_PREFERENCES,
        monitorView: {
          ...DEFAULT_PROFILE_EDITOR_PREFERENCES.monitorView,
          retainedMonitor: { version: 7 },
          guides: [{ axis: 'x', position: 25, retainedGuide: { label: 'original' } }],
        },
      }),
    });
    const mounted = loadEditorUiPreferences(f.storage).monitorView!;
    f.apply({ kind: 'guide.move', index: 0, position: 100, extent: 1920 });
    f.apply({ kind: 'guide.add', axis: 'y', position: 300, extent: 1080 });
    const saved = updateMonitorViewPreferences(
      f.storage,
      mounted,
      withMonitorSwitch(mounted, 'grid', true),
    ).options;
    expect(saved.grid).toBe(true);
    expect(saved.guides).toEqual([
      { axis: 'x', position: 100, retainedGuide: { label: 'original' } },
      { axis: 'y', position: 300 },
    ]);
    const raw = JSON.parse(readDesktopProfileSettings(f.profile).values[PROFILE_UI_KEY]!);
    expect(raw.monitorView).toMatchObject({
      retainedMonitor: { version: 7 },
      guides: saved.guides,
    });
    const bytes = f.hash();
    expect(() =>
      updateMonitorViewPreferences(f.storage, mounted, { ...mounted, guides: [] }),
    ).toThrow('guide list changed');
    expect(f.hash()).toBe(bytes);
    const current = loadEditorUiPreferences(f.storage).monitorView!;
    const moved = updateMonitorViewPreferences(f.storage, current, {
      ...current,
      guides: commitUserGuideDrag(current.guides, 0, 'x', 200, { width: 1920, height: 1080 }),
    }).options;
    expect(moved.guides[0]).toEqual({
      axis: 'x',
      position: 200,
      retainedGuide: { label: 'original' },
    });
    expect(f.chromium).toEqual(f.original);
  });

  it('keeps an unreadable plugin record intact while ordinary UI preferences save and plugin actions safely refuse', () => {
    const malformed = '{unreadable original plugins';
    const f = fixture({ [PROFILE_PLUGIN_KEY]: malformed });
    expect(() =>
      updateEditorUiPreferences(f.storage, (current) => ({
        ...current,
        timelineSnapping: false,
      })),
    ).not.toThrow();
    expect(loadEditorUiPreferences(f.storage).timelineSnapping).toBe(false);
    expect(readDesktopProfileSettings(f.profile).values[PROFILE_PLUGIN_KEY]).toBe(malformed);
    const bytes = f.hash();
    const host = createEditorPluginHost(f.storage);
    expect(host.isSafeMode()).toBe(true);
    expect(() => host.setSafeMode(false)).not.toThrow();
    expect(host.enable(DEMO_PANEL_PLUGIN_ID)).toEqual({
      ok: false,
      issues: ['plugin/state-unreadable'],
    });
    expect(host.disable(DEMO_PANEL_PLUGIN_ID)).toBe(false);
    expect(() => host.setProjectData(DEMO_PANEL_PLUGIN_ID, { mustNotPersist: true })).not.toThrow();
    expect(() =>
      prepareDesktopProfileOperation(f.profile, {
        kind: 'settings.set',
        key: 'timelineSnapping',
        value: true,
      }),
    ).toThrow('malformed');
    expect(f.hash()).toBe(bytes);
    expect(f.chromium).toEqual(f.original);
  });

  it('keeps unreadable UI preferences in authority while Desktop fallback saves remain usable and CLI refuses', () => {
    const malformed = '{unreadable original UI';
    const f = fixture({ [PROFILE_UI_KEY]: malformed });
    // Exercise the message-only Error shape transported by Electron, not just
    // an in-process ProfileSettingsError instance.
    const transported = createDesktopProfileStorage(f.raw, {
      profileSettings(request) {
        try {
          return f.bridge.profileSettings(request);
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'PROFILE_INVALID')
            throw new Error('PROFILE_INVALID: Malformed profile bytes were preserved.');
          throw error;
        }
      },
    });
    const bytes = f.hash();
    expect(loadEditorUiPreferences(transported).viewMode).toBe('widescreen');
    expect(() =>
      updateEditorUiPreferences(transported, (current) => ({
        ...current,
        projectLibrary: { ...current.projectLibrary, view: 'list' },
      })),
    ).not.toThrow();
    expect(readDesktopProfileSettings(f.profile).values[PROFILE_UI_KEY]).toBe(malformed);
    expect(() =>
      prepareDesktopProfileOperation(f.profile, { kind: 'workspace.restore', preset: 'edit' }),
    ).toThrow('malformed');
    expect(f.hash()).toBe(bytes);
    expect(f.chromium).toEqual(f.original);
    const host = createEditorPluginHost(transported);
    expect(host.disable(DEMO_PANEL_PLUGIN_ID)).toBe(true);
    expect(readDesktopProfileSettings(f.profile).values[PROFILE_UI_KEY]).toBe(malformed);
  });

  it('keeps cumulative Monitor changes session-only over a preserved malformed native UI record', () => {
    const malformed = '{preserve malformed native UI';
    const f = fixture({ [PROFILE_UI_KEY]: malformed });
    const bytes = f.hash();
    const initial = loadEditorUiPreferences(f.storage).monitorView!;
    const rulers = updateMonitorViewPreferences(f.storage, initial, {
      ...initial,
      rulers: true,
    });
    const grid = updateMonitorViewPreferences(f.storage, rulers.baseline, {
      ...rulers.options,
      grid: true,
    });
    const firstGuide = updateMonitorViewPreferences(f.storage, grid.baseline, {
      ...grid.options,
      guides: [{ axis: 'x', position: 10 }],
    });
    const secondGuide = updateMonitorViewPreferences(f.storage, firstGuide.baseline, {
      ...firstGuide.options,
      guides: [...firstGuide.options.guides, { axis: 'y', position: 20 }],
    });
    expect(secondGuide.options).toMatchObject({
      rulers: true,
      grid: true,
      guides: [
        { axis: 'x', position: 10 },
        { axis: 'y', position: 20 },
      ],
    });
    expect([rulers, grid, firstGuide, secondGuide].every((result) => !result.persisted)).toBe(true);
    expect(secondGuide.baseline).toEqual(initial);
    expect(readDesktopProfileSettings(f.profile).values[PROFILE_UI_KEY]).toBe(malformed);
    expect(f.hash()).toBe(bytes);
    expect(f.chromium).toEqual(f.original);
  });

  it('preserves the earlier reset recovery through the actual App and writer guards when the profile becomes stale', async () => {
    const f = fixture();
    const lockManager: OriginWriterLockManager = {
      async request(name, _options, callback) {
        return callback({ name, mode: 'exclusive' });
      },
    };
    const acquired = await acquireProjectWriter({ storage: f.raw, lockManager });
    expect(acquired.kind).toBe('owned');
    if (acquired.kind !== 'owned') return;
    const storage = guardBrowserStorage(acquired.writer, { current: undefined }, f.storage);
    try {
      const key = workspacePresetLayoutKey('vertical', 'edit');
      storage.setItem(key, 'original geometry');
      loadEditorUiPreferences(storage);
      resetWorkspaceStorage(storage);
      const recovery = f.chromium.get('joy-media.workspace.reset-snapshot.v1');
      expect(recovery).toBeDefined();
      storage.setItem(key, 'current geometry');
      loadEditorUiPreferences(storage);
      f.apply({ kind: 'guide.add', axis: 'x', position: 44, extent: 1920 });
      const before = new Map(f.chromium);
      const bytes = f.hash();
      expect(() => resetWorkspaceStorage(storage)).toThrow('stale');
      expect(f.hash()).toBe(bytes);
      expect(f.chromium).toEqual(before);
      expect(f.chromium.get('joy-media.workspace.reset-snapshot.v1')).toBe(recovery);
      expect(storage.getItem(key)).toBe('current geometry');
      loadEditorUiPreferences(storage);
      expect(restoreWorkspaceResetSnapshot(storage)).toBe(true);
      expect(storage.getItem(key)).toBe('original geometry');
    } finally {
      await acquired.writer.release();
    }
    const cached = storage as typeof storage & { peekItem: (key: string) => string | null };
    expect(() => cached.peekItem(PROFILE_UI_KEY)).toThrow('no longer active');
  });

  it('refuses stale Reset Workspace before removing any saved geometry', () => {
    const f = fixture();
    const key = workspacePresetLayoutKey('vertical', 'enhance');
    f.storage.setItem(key, 'retained geometry');
    f.storage.setItem('joy-media.view-mode.v1', 'vertical');
    loadEditorUiPreferences(f.storage);
    f.apply({ kind: 'guide.add', axis: 'x', position: 44, extent: 1920 });
    const bytes = f.hash();
    const chromium = new Map(f.chromium);
    expect(() => resetWorkspaceStorage(f.storage)).toThrow('stale');
    expect(f.hash()).toBe(bytes);
    expect(f.chromium).toEqual(chromium);
  });

  it('refuses Reset Workspace on preserved malformed UI before removing saved geometry', () => {
    const f = fixture({ [PROFILE_UI_KEY]: '{preserve malformed UI' });
    const key = workspacePresetLayoutKey('vertical', 'edit');
    f.storage.setItem(key, 'retained geometry');
    const chromium = new Map(f.chromium);
    const bytes = f.hash();
    expect(() => resetWorkspaceStorage(f.storage)).toThrow('malformed');
    expect(f.hash()).toBe(bytes);
    expect(f.chromium).toEqual(chromium);
  });

  it('persists real reset defaults instead of reopening the imported legacy vertical default', () => {
    const key = workspacePresetLayoutKey('vertical', 'edit');
    const f = fixture({
      [PROFILE_UI_KEY]: null,
      'joy-media.view-mode.v1': 'vertical',
      [key]: 'retained geometry until successful reset',
    });
    expect(loadEditorUiPreferences(f.storage).viewMode).toBe('vertical');
    expect(resetWorkspaceStorage(f.storage)).toEqual({ mode: 'widescreen', preset: 'edit' });
    expect(f.chromium.has(key)).toBe(false);
    expect(f.chromium.has('joy-media.view-mode.v1')).toBe(false);
    const reopened = createDesktopProfileStorage(f.raw, f.bridge);
    expect(loadEditorUiPreferences(reopened)).toEqual(DEFAULT_PROFILE_EDITOR_PREFERENCES);
    expect(JSON.parse(readDesktopProfileSettings(f.profile).values[PROFILE_UI_KEY]!)).toEqual(
      DEFAULT_PROFILE_EDITOR_PREFERENCES,
    );
  });
});
