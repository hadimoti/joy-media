// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExportPresetId } from '@joy-media/project-schema';
import { EditorSession } from './editor-session.js';
import { createBlankProjectDocuments } from './project-factory.js';
import { applyExportPresetSelection } from './export-format-actions.js';
import { useExportPresetSelection } from './use-export-preset-selection.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let mounted: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  mounted?.remove();
  root = undefined;
  mounted = undefined;
});

function fixture(width: number, height: number, preset?: ExportPresetId) {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  const documents = createBlankProjectDocuments(
    'retained-canvas',
    'Retained',
    '2026-10-01T08:00:00.000Z',
    { width, height },
  );
  const visual = { ...documents.visual };
  if (preset === undefined) delete visual.exportPreset;
  else visual.exportPreset = preset;
  const session = new EditorSession(storage, documents.timeline, visual);
  const snapshot = () => ({
    timeline: structuredClone(session.timelineProject),
    visual: structuredClone(session.visualProject),
    history: session.historyCursorSequence,
    storage: [...values.entries()],
  });
  return { session, snapshot };
}

function mountSelection(session: EditorSession) {
  const showToast = vi.fn<(message: string) => void>();
  let selected: ReturnType<typeof useExportPresetSelection> | undefined;
  function Controls() {
    selected = useExportPresetSelection(session, showToast);
    return <output>{selected.exportPreset}</output>;
  }
  mounted = document.createElement('div');
  document.body.append(mounted);
  root = createRoot(mounted);
  const render = () =>
    act(() =>
      root?.render(
        <StrictMode>
          <Controls />
        </StrictMode>,
      ),
    );
  render();
  return {
    showToast,
    render,
    read: () => {
      if (selected === undefined) throw new Error('Controls did not mount');
      return selected;
    },
  };
}

describe('loaded export controls preserve saved project state', () => {
  const cases: readonly (readonly [number, number, ExportPresetId | undefined, ExportPresetId])[] =
    [
      [1920, 1080, undefined, 'youtube-1080'],
      [1080, 1920, undefined, 'tiktok-1080'],
      [640, 360, undefined, 'custom'],
      [1080, 1920, 'youtube-1080', 'tiktok-1080'],
      [1080, 1920, 'reels-1080', 'reels-1080'],
      [640, 360, 'custom', 'custom'],
    ];
  it.each(cases)(
    '%sx%s stored %s selects %s without saving or changing history',
    (width, height, preset, expected) => {
      const f = fixture(width, height, preset);
      const before = f.snapshot();
      const controls = mountSelection(f.session);
      expect(controls.read().exportPreset).toBe(expected);
      expect(controls.read().exportCanvas).toEqual({ width, height });
      expect(f.snapshot()).toEqual(before);
      controls.render();
      expect(f.snapshot()).toEqual(before);
      if (preset === 'youtube-1080') {
        expect(controls.read().exportPresetMismatch).toMatchObject({
          storedPresetId: preset,
          selectedPresetId: expected,
        });
        expect(controls.showToast).toHaveBeenCalledOnce();
      } else {
        expect(controls.read().exportPresetMismatch).toBeUndefined();
        expect(controls.showToast).not.toHaveBeenCalled();
      }
    },
  );

  it('still saves an explicit format choice as one undoable action', () => {
    const f = fixture(640, 360);
    const before = f.snapshot();
    const controls = mountSelection(f.session);
    expect(applyExportPresetSelection(f.session, 'youtube-1080')).toBe(true);
    controls.render();
    expect(f.session.visualProject.exportPreset).toBe('youtube-1080');
    expect(f.session.visualProject.compositions.root).toMatchObject({ width: 1920, height: 1080 });
    expect(f.session.historyCursorSequence).toBe(before.history + 1);
    f.session.undo();
    controls.render();
    expect(f.session.visualProject).toEqual(before.visual);
    expect(f.session.timelineProject).toEqual(before.timeline);
    expect(controls.read().exportPreset).toBe('custom');
  });
});

describe('export warning follows explicit Undo and Redo', () => {
  it('clears a mismatch warning after Redo restores a valid preset at unchanged dimensions', () => {
    const f = fixture(1080, 1920, 'youtube-1080');
    const original = structuredClone(f.session.visualProject);
    const controls = mountSelection(f.session);
    expect(controls.read().exportPresetMismatch).toMatchObject({
      storedPresetId: 'youtube-1080',
      selectedPresetId: 'tiktok-1080',
    });
    expect(f.session.visualProject).toEqual(original);
    act(() => {
      expect(applyExportPresetSelection(f.session, 'reels-1080')).toBe(true);
      controls.read().setExportPresetMismatch(undefined);
    });
    controls.render();
    const chosen = structuredClone(f.session.visualProject);
    expect(controls.read().exportPreset).toBe('reels-1080');
    expect(controls.read().exportPresetMismatch).toBeUndefined();
    f.session.undo();
    controls.render();
    expect(f.session.visualProject).toEqual(original);
    expect(controls.read().exportPresetMismatch).toMatchObject({
      storedPresetId: 'youtube-1080',
      selectedPresetId: 'tiktok-1080',
    });
    f.session.redo();
    controls.render();
    expect(controls.read().exportPreset).toBe('reels-1080');
    expect(controls.read().exportPresetMismatch).toBeUndefined();
    expect(f.session.visualProject).toEqual(chosen);
    expect(controls.showToast).toHaveBeenCalledTimes(2);
  });
});
