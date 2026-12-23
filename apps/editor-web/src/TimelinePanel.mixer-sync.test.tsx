// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandTransaction } from '@joy-media/commands';
import { emptySpikeProject } from '@joy-media/test-fixtures';
import { TimelinePanel } from './TimelinePanel.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLElement | undefined;

beforeEach(() => {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(async () => {
  if (root !== undefined) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('BUG-04: TimelinePanel Audio Mixer track display parity & Mute/Solo command persistence', () => {
  it('orders mixer track strips identically to the Timeline gutter and dispatches setTrackMuted / setTrackSolo commands', async () => {
    const base = emptySpikeProject({ trackCount: 1, durationUs: 30_000_000 });
    const comp = base.compositions.root!;
    // Unsorted storage array: V-bottom (order 2), V-top (order 3), A-bottom (order 0), A-top (order 1)
    // Display order in Timeline gutter is: V-top (V2), V-bottom (V1), A-top (A1), A-bottom (A2)
    const project = {
      ...base,
      compositions: {
        root: {
          ...comp,
          tracks: [
            {
              id: 'v-low',
              kind: 'video' as const,
              family: 'visual' as const,
              order: 2,
              enabled: true,
              clips: [
                {
                  kind: 'video' as const,
                  id: 'clip-v-low',
                  assetId: 'asset-v-low',
                  startUs: 0,
                  durationUs: 5_000_000,
                  sourceInUs: 0,
                },
              ],
            },
            {
              id: 'v-high',
              kind: 'video' as const,
              family: 'visual' as const,
              order: 3,
              enabled: true,
              clips: [
                {
                  kind: 'video' as const,
                  id: 'clip-v-high',
                  assetId: 'asset-v-high',
                  startUs: 0,
                  durationUs: 5_000_000,
                  sourceInUs: 0,
                },
              ],
            },
            {
              id: 'v-empty',
              kind: 'video' as const,
              family: 'visual' as const,
              order: 4,
              enabled: true,
              clips: [],
            },
            {
              id: 'a-low',
              kind: 'video' as const,
              family: 'audio' as const,
              order: 0,
              enabled: true,
              clips: [],
            },
            {
              id: 'a-high',
              kind: 'video' as const,
              family: 'audio' as const,
              order: 1,
              enabled: true,
              clips: [],
            },
          ],
        },
      },
    };

    const dispatched: CommandTransaction[] = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TimelinePanel
          project={project}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 20 }}
          onViewportChange={() => undefined}
          trackFlags={[]}
          onTrackFlagsChange={() => undefined}
          autoFit={false}
          onAutoFitChange={() => undefined}
          snapping={false}
          onSnappingChange={() => undefined}
          onTogglePlayback={() => undefined}
          onSeek={() => undefined}
          onSelectClips={() => undefined}
          onToggleSelection={() => undefined}
          onClearSelection={() => undefined}
          onDispatch={(tx) => dispatched.push(tx)}
        />,
      );
    });

    const openMixerBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-meter-mixer"]',
    );
    expect(openMixerBtn).not.toBeNull();
    await act(async () => {
      openMixerBtn?.click();
    });

    const strips = Array.from(
      container.querySelectorAll<HTMLElement>('.timeline-mixer-track-strip'),
    );
    expect(strips.map((el) => el.dataset.trackId)).toEqual(['v-high', 'v-low', 'a-high', 'a-low']);
    expect(
      strips.map((el) => el.querySelector('.timeline-mixer-track-badge')?.textContent),
    ).toEqual(['V2', 'V1', 'A1', 'A2']);

    // Clicking Mute and Solo inside the Audio Mixer must dispatch durable timeline commands
    // so playback audibility, gutter toggles, Undo/Redo, and SQLite persistence stay synced.
    const muteA1 = container.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-mixer-track-mute-a-high"]',
    );
    const soloA1 = container.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-mixer-track-solo-a-high"]',
    );
    expect(muteA1).not.toBeNull();
    expect(soloA1).not.toBeNull();

    await act(async () => {
      muteA1?.click();
      soloA1?.click();
    });

    expect(dispatched.flatMap((tx) => tx.commands)).toEqual([
      {
        type: 'timeline.setTrackMuted',
        payload: { compositionId: 'root', trackId: 'a-high', muted: true },
      },
      {
        type: 'timeline.setTrackSolo',
        payload: { compositionId: 'root', trackId: 'a-high', solo: true },
      },
    ]);
  });
});
