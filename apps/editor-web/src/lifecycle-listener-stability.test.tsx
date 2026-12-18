// @vitest-environment jsdom
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { act, memo, useContext, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PlaybackDiagnosticsSession } from '@joy-media/playback-engine';
import { describe, expect, it, vi } from 'vitest';
import {
  EditorPanelContext,
  retainCodecVerifierAvailability,
  retainPlaybackSnapshot,
} from './App.js';
import type { EditorPanelContextValue } from './editor-panel-context.js';

describe('0A-03 lifecycle and listener stability', () => {
  it('retains codec verifier availability identity when flags are unchanged', () => {
    const initial = { hevc: false, vp9: false };
    expect(retainCodecVerifierAvailability(initial, { hevc: false, vp9: false })).toBe(initial);

    const updated = retainCodecVerifierAvailability(initial, { hevc: true, vp9: false });
    expect(updated).not.toBe(initial);
    expect(updated).toEqual({ hevc: true, vp9: false });
    expect(retainCodecVerifierAvailability(updated, { hevc: true, vp9: false })).toBe(updated);
  });

  it('retains playback diagnostics snapshot identity when metrics are unchanged', () => {
    const session = new PlaybackDiagnosticsSession();
    const first = retainPlaybackSnapshot(undefined, session.snapshot());
    const second = retainPlaybackSnapshot(first, session.snapshot());
    expect(second).toBe(first);

    session.start('clip-1', 'full');
    const started = retainPlaybackSnapshot(second, session.snapshot());
    expect(started).not.toBe(second);
    expect(started.clipId).toBe('clip-1');
    expect(retainPlaybackSnapshot(started, session.snapshot())).toBe(started);

    session.recordDecodeMiss();
    const afterMiss = retainPlaybackSnapshot(started, session.snapshot());
    expect(afterMiss).not.toBe(started);
    expect(afterMiss.decodeMisses).toBe(1);
    expect(retainPlaybackSnapshot(afterMiss, session.snapshot())).toBe(afterMiss);
  });

  it('prevents redundant panel re-renders and onclick rewrites when unrelated shell state updates', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    let panelRenders = 0;
    const PanelConsumer = memo(function PanelConsumer() {
      panelRenders += 1;
      const context = useContext(EditorPanelContext);
      return (
        <button type="button" data-panel-btn="" onClick={() => context?.clearSelection()}>
          {context?.state.selectedIds.length ?? 0}
        </button>
      );
    });

    let triggerUnrelatedUpdate!: () => void;
    let triggerSelectionUpdate!: () => void;
    function Harness() {
      const [unrelatedCount, setUnrelatedCount] = useState(0);
      const [selectedIds, setSelectedIds] = useState<readonly string[]>([]);
      triggerUnrelatedUpdate = () => setUnrelatedCount((n) => n + 1);
      triggerSelectionUpdate = () => setSelectedIds(['clip-1']);
      const value = useMemo(
        () =>
          ({
            state: { selectedIds, playheadUs: 0, playing: false },
            clearSelection: () => setSelectedIds([]),
          }) as unknown as EditorPanelContextValue,
        [selectedIds],
      );
      return (
        <div data-unrelated={unrelatedCount}>
          <EditorPanelContext.Provider value={value}>
            <PanelConsumer />
          </EditorPanelContext.Provider>
        </div>
      );
    }

    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'onclick')!;
    let onclickWrites = 0;
    Object.defineProperty(HTMLElement.prototype, 'onclick', {
      ...descriptor,
      set(value) {
        if (this instanceof HTMLButtonElement && this.hasAttribute('data-panel-btn')) {
          onclickWrites += 1;
        }
        descriptor.set!.call(this, value);
      },
    });

    try {
      await act(async () => {
        root.render(<Harness />);
      });
      expect(panelRenders).toBe(1);
      const writesAfterMount = onclickWrites;

      // Six unrelated shell state updates (e.g. audioHydrated, previewAudioGraphReady,
      // codecVerifierAvailable) must not re-render memoized context consumers or rewrite onclick.
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          triggerUnrelatedUpdate();
        });
      }
      expect(panelRenders).toBe(1);
      expect(onclickWrites).toBe(writesAfterMount);

      // A genuine context update still propagates immediately.
      await act(async () => {
        triggerSelectionUpdate();
      });
      expect(panelRenders).toBe(2);
      expect(container.querySelector('[data-panel-btn]')?.textContent).toBe('1');
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'onclick', descriptor);
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it('memoizes EditorPanelContext value and disposes Dockview listeners on EditorWorkspace unmount', async () => {
    const appSource = await readFile(resolve(import.meta.dirname, 'App.tsx'), 'utf8');
    expect(appSource).toContain('<EditorPanelContext.Provider value={editorPanelContextValue}>');
    expect(appSource).toContain(
      'const editorPanelContextValue = useMemo<EditorPanelContextValue>(',
    );
    expect(appSource).toContain('dockviewDisposablesRef.current.push(');
    expect(appSource).toContain(
      'for (const disposable of dockviewDisposablesRef.current.splice(0)) disposable.dispose();',
    );
    expect(appSource).toContain('dockviewApiRef.current = null;');
    expect(appSource).toContain('retainCodecVerifierAvailability(previous,');
    expect(appSource).toContain('retainPlaybackSnapshot(');
  });
});
