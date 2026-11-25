// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DualLensPanel } from './DualLensPanel.js';
import type { DualLensProjection } from './dual-lens-model.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('Dual Lens Time View track controls', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('dispatches durable solo and does not change ephemeral track flags', () => {
    const onDispatch = vi.fn();
    const onTrackFlagsChange = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const projection = {
      lanes: [{ id: 'lane-v1', label: 'V1', sourceTrackId: 'V1', items: [] }],
      nodes: [],
      edges: [],
      traceNodeIds: new Set(),
      traceEdgeIds: new Set(),
      traceSummary: '',
      durationUs: 1_000_000,
    } as unknown as DualLensProjection;
    act(() => {
      root!.render(
        <DualLensPanel
          projection={projection}
          playheadUs={0}
          playing={false}
          selectedClipIds={[]}
          onSeek={() => undefined}
          onTogglePlayback={() => undefined}
          onSelectClips={() => undefined}
          onRevealOnTimeline={() => undefined}
          timelineViewport={{ originUs: 0, pixelsPerSecond: 20 }}
          onTimelineViewportChange={() => undefined}
          trackFlags={[]}
          onTrackFlagsChange={onTrackFlagsChange}
          compositionId="root"
          onDispatch={onDispatch}
        />,
      );
    });

    const solo = container.querySelector<HTMLButtonElement>('button[aria-label="Solo V1"]');
    expect(solo).not.toBeNull();
    act(() => solo!.click());

    expect(onDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        commands: [
          {
            type: 'timeline.setTrackSolo',
            payload: { compositionId: 'root', trackId: 'V1', solo: true },
          },
        ],
      }),
    );
    expect(onTrackFlagsChange).not.toHaveBeenCalled();
  });
});
