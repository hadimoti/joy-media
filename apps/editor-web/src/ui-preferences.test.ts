import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EDITOR_UI_PREFERENCES,
  EDITOR_UI_PREFERENCES_KEY,
  loadEditorUiPreferences,
  resetEditorUiPreferences,
  saveEditorUiPreferences,
  updateEditorUiPreferences,
} from './ui-preferences.js';

function storage(seed: Record<string, string> = {}) {
  const values = new Map(Object.entries(seed));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

describe('editor UI preferences', () => {
  it('round-trips a shell direction without changing other UI preferences or project bytes', () => {
    const key = 'joy-media.project-sentinel';
    const store = storage({ [key]: 'untouched' });
    const next = { ...DEFAULT_EDITOR_UI_PREFERENCES, shellDirection: 'rtl' as const };
    saveEditorUiPreferences(store, next);
    expect(loadEditorUiPreferences(store)).toEqual(next);
    expect(store.getItem(key)).toBe('untouched');
    expect(resetEditorUiPreferences(store)).toEqual(DEFAULT_EDITOR_UI_PREFERENCES);
  });

  it('migrates the existing view mode without touching project data', () => {
    const store = storage({ 'joy-media.view-mode.v1': 'widescreen' });
    expect(loadEditorUiPreferences(store)).toMatchObject({
      version: 2,
      workspacePreset: 'edit',
      viewMode: 'widescreen',
    });
    expect(store.getItem('joy-media.view-mode.v1')).toBe('widescreen');
  });

  it('remembers the timeline snapping switch, on unless it was saved as off', () => {
    expect(DEFAULT_EDITOR_UI_PREFERENCES.timelineSnapping).toBe(true);
    const off = storage();
    saveEditorUiPreferences(off, { ...DEFAULT_EDITOR_UI_PREFERENCES, timelineSnapping: false });
    expect(loadEditorUiPreferences(off).timelineSnapping).toBe(false);

    const missing = storage({ [EDITOR_UI_PREFERENCES_KEY]: '{"version":2}' });
    expect(loadEditorUiPreferences(missing).timelineSnapping).toBe(true);
  });

  it('rejects malformed preferences and falls back safely', () => {
    const store = storage({ [EDITOR_UI_PREFERENCES_KEY]: '{"version":2}' });
    expect(loadEditorUiPreferences(store)).toEqual(DEFAULT_EDITOR_UI_PREFERENCES);
  });

  it('round-trips and resets only UI preferences', () => {
    const store = storage();
    const next = { ...DEFAULT_EDITOR_UI_PREFERENCES, workspacePreset: 'enhance' as const };
    saveEditorUiPreferences(store, next);
    expect(loadEditorUiPreferences(store)).toEqual(next);
    expect(resetEditorUiPreferences(store)).toEqual(DEFAULT_EDITOR_UI_PREFERENCES);
  });

  it.each(['auto', 'full', 'half', 'quarter'] as const)(
    'retains an explicit %s preview choice across reload and an unrelated preference edit',
    (quality) => {
      const store = storage();
      saveEditorUiPreferences(store, {
        ...DEFAULT_EDITOR_UI_PREFERENCES,
        monitorPreview: { quality },
      });
      expect(loadEditorUiPreferences(store).monitorPreview?.quality).toBe(quality);
      updateEditorUiPreferences(store, (current) => ({ ...current, timelineSnapping: false }));
      expect(loadEditorUiPreferences(store).monitorPreview?.quality).toBe(quality);
    },
  );

  it('migrates the old default Quarter preview and drops the removed renderer setting', () => {
    const store = storage({
      [EDITOR_UI_PREFERENCES_KEY]: JSON.stringify({
        ...DEFAULT_EDITOR_UI_PREFERENCES,
        monitorPreview: { quality: 'quarter', renderer: 'auto' },
      }),
    });

    expect(DEFAULT_EDITOR_UI_PREFERENCES.monitorPreview).toEqual({ quality: 'auto' });
    expect(loadEditorUiPreferences(store).monitorPreview).toEqual({ quality: 'auto' });
  });

  it('persists monitorPreview.showAgentStage and rejects non-boolean values', () => {
    const store = storage();
    expect(loadEditorUiPreferences(store).monitorPreview?.showAgentStage).toBeUndefined();

    saveEditorUiPreferences(store, {
      ...DEFAULT_EDITOR_UI_PREFERENCES,
      monitorPreview: { quality: 'auto', showAgentStage: false },
    });
    expect(loadEditorUiPreferences(store).monitorPreview?.showAgentStage).toBe(false);

    updateEditorUiPreferences(store, (current) => ({ ...current, timelineSnapping: false }));
    expect(loadEditorUiPreferences(store).monitorPreview?.showAgentStage).toBe(false);

    const invalidStore = storage({
      [EDITOR_UI_PREFERENCES_KEY]: JSON.stringify({
        ...DEFAULT_EDITOR_UI_PREFERENCES,
        monitorPreview: { quality: 'auto', showAgentStage: 'yes' },
      }),
    });
    expect(loadEditorUiPreferences(invalidStore)).toEqual(DEFAULT_EDITOR_UI_PREFERENCES);
  });
});

describe('the default view mode is preview-first (T-D12)', () => {
  it('gives a fresh profile the widescreen view mode', () => {
    expect(loadEditorUiPreferences(storage()).viewMode).toBe('widescreen');
    expect(DEFAULT_EDITOR_UI_PREFERENCES.viewMode).toBe('widescreen');
  });

  it('keeps a legacy saved vertical choice', () => {
    expect(
      loadEditorUiPreferences(storage({ 'joy-media.view-mode.v1': 'vertical' })).viewMode,
    ).toBe('vertical');
  });
});

describe('the view mode from stored values (T-D12 round 2)', () => {
  const layoutKey = (mode: 'vertical' | 'widescreen') => `joy-media.dockview.${mode}.v12`;

  it('a saved preference blob with viewMode vertical restores as vertical', () => {
    const blob = { ...DEFAULT_EDITOR_UI_PREFERENCES, viewMode: 'vertical' };
    expect(
      loadEditorUiPreferences(storage({ [EDITOR_UI_PREFERENCES_KEY]: JSON.stringify(blob) }))
        .viewMode,
    ).toBe('vertical');
  });

  it('a malformed blob with no layouts saved falls back to widescreen', () => {
    expect(
      loadEditorUiPreferences(storage({ [EDITOR_UI_PREFERENCES_KEY]: '{not json' })).viewMode,
    ).toBe('widescreen');
  });

  it('a malformed viewMode makes the blob unreadable: the saved layouts decide the mode', () => {
    const blob = { ...DEFAULT_EDITOR_UI_PREFERENCES, viewMode: 'sideways' };
    expect(
      loadEditorUiPreferences(
        storage({
          [EDITOR_UI_PREFERENCES_KEY]: JSON.stringify(blob),
          [layoutKey('vertical')]: '{"grid":{}}',
        }),
      ).viewMode,
    ).toBe('vertical');
    expect(
      loadEditorUiPreferences(
        storage({
          [EDITOR_UI_PREFERENCES_KEY]: '{not json',
          [layoutKey('vertical')]: '{"grid":{}}',
        }),
      ).viewMode,
    ).toBe('vertical');
  });

  it('with no readable preferences, a saved vertical layout and no widescreen layout means vertical', () => {
    expect(
      loadEditorUiPreferences(storage({ [layoutKey('vertical')]: '{"grid":{}}' })).viewMode,
    ).toBe('vertical');
  });

  it('with both layouts saved and no readable preferences, the default widescreen applies', () => {
    expect(
      loadEditorUiPreferences(
        storage({
          [layoutKey('vertical')]: '{"grid":{}}',
          [layoutKey('widescreen')]: '{"grid":{}}',
        }),
      ).viewMode,
    ).toBe('widescreen');
  });

  it('infers vertical from v13 and v14 vertical-only layouts, and prefers widescreen when a newer widescreen layout exists', () => {
    expect(
      loadEditorUiPreferences(storage({ 'joy-media.dockview.vertical.v13': '{"grid":{}}' }))
        .viewMode,
    ).toBe('vertical');
    expect(
      loadEditorUiPreferences(storage({ 'joy-media.dockview.vertical.v14': '{"grid":{}}' }))
        .viewMode,
    ).toBe('vertical');
    expect(
      loadEditorUiPreferences(
        storage({
          'joy-media.dockview.vertical.v12': '{"grid":{}}',
          'joy-media.dockview.widescreen.v14': '{"grid":{}}',
        }),
      ).viewMode,
    ).toBe('widescreen');
  });
});
