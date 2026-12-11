// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, type Track } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import { EditorSession } from './editor-session.js';
import { EditorPanelContext, type EditorPanelContextValue } from './editor-panel-context.js';
import { TimelinePanel } from './TimelinePanel.js';
import { TimelineCanvas } from './TimelineCanvas.js';
import { clearTimelineMediaCaches } from './timeline-media-cache.js';

vi.mock('./timeline-media-cache.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  decodeTimelineFilmstripFrames: async (blob: Blob, times: readonly number[]) =>
    new Map(
      times.map(
        (time) =>
          [
            time,
            blob.type === 'video/x-synthetic-a'
              ? 'data:image/png;base64,QQ=='
              : 'data:image/png;base64,Qg==',
          ] as const,
      ),
    ),
  decodeTimelineWaveform: async (blob: Blob) =>
    blob.type === 'video/x-synthetic-a' ? [{ min: -1, max: 1 }] : undefined,
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

function syntheticSession(id: string) {
  const base = emptySpikeProject({
    trackCount: 0,
    durationUs: 5_000_000,
    frameRate: { num: 30, den: 1 },
  });
  const { visual } = createEmptyEditorProject({
    projectId: id,
    title: 'Synthetic project',
    now: '2026-01-01T00:00:00.000Z',
    width: 1080,
    height: 1920,
    fps: 30,
    durationUs: 5_000_000,
  });
  const track = (trackId: string, family: 'visual' | 'audio', clips: Track['clips']) =>
    ({
      id: trackId,
      kind: 'video',
      family,
      order: family === 'visual' ? 1 : 0,
      enabled: true,
      clips,
    }) as Track;
  const timeline = {
    ...base,
    id,
    compositions: {
      ...base.compositions,
      root: {
        ...base.compositions.root!,
        tracks: [
          track('v1', 'visual', [
            makeVideoClip('same-clip', 0, 4_000_000, { assetId: 'same-asset' }),
          ]),
          track('a1', 'audio', []),
        ],
      },
    },
  };
  const data = new Map<string, string>();
  return new EditorSession(
    { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) },
    timeline,
    visual,
  );
}

afterEach(() => {
  clearTimelineMediaCaches();
  vi.unstubAllGlobals();
});

it('changes previews and linked-audio state when an existing panel changes sessions', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe() {
        this.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      disconnect() {}
    },
  );
  const a = syntheticSession('synthetic-project-a');
  const b = syntheticSession('synthetic-project-b');
  let active: 'a' | 'b' = 'a';
  let finishB!: (blob: Blob) => void;
  const loadProjectAssetBlob = vi.fn(async () =>
    active === 'a'
      ? new Blob(['a'], { type: 'video/x-synthetic-a' })
      : new Promise<Blob>((resolve) => {
          finishB = resolve;
        }),
  );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const noop = () => {};
  const panel = (session: EditorSession) => (
    <EditorPanelContext.Provider
      value={{ session, loadProjectAssetBlob } as unknown as EditorPanelContextValue}
    >
      <div data-view="classic">
        <TimelinePanel
          project={session.timelineProject}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 40 }}
          onViewportChange={noop}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={noop}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
        />
      </div>
      <div data-view="dual">
        <TimelineCanvas
          durationUs={5_000_000}
          playheadUs={0}
          viewport={{ originUs: 0, pixelsPerSecond: 40 }}
          onViewportChange={noop}
          autoFit={false}
          tracks={[
            {
              id: 'v1',
              label: 'V1',
              items: [
                {
                  id: 'same-clip',
                  label: 'Synthetic',
                  startUs: 0,
                  endUs: 4_000_000,
                  clipId: 'same-clip',
                  elementKind: 'video',
                  media: { assetId: 'same-asset', sourceInUs: 5_000_000, durationUs: 4_000_000 },
                },
              ],
            },
          ]}
          selectedClipIds={new Set<string>()}
          onSeek={noop}
          onSelectClips={noop}
        />
      </div>
    </EditorPanelContext.Provider>
  );
  try {
    await act(async () => root.render(panel(a)));
    await vi.waitFor(() => {
      expect(container.querySelector('.timeline-linked-audio-strip')).not.toBeNull();
      expect(
        container.querySelector<HTMLElement>('[data-view="classic"] .timeline-clip-cell.has-frame')
          ?.style.backgroundImage,
      ).toContain('QQ==');
      expect(
        container.querySelector<HTMLElement>('[data-view="dual"] .timeline-clip-cell.has-frame')
          ?.style.backgroundImage,
      ).toContain('QQ==');
    });

    active = 'b';
    await act(async () => root.render(panel(b)));
    expect(container.querySelector('.timeline-linked-audio-strip')).toBeNull();
    expect(container.querySelector('.timeline-clip-cell.has-frame')).toBeNull();
    await act(async () => finishB(new Blob(['b'], { type: 'video/x-synthetic-b' })));
    await vi.waitFor(() => {
      expect(container.querySelector('.timeline-linked-audio-strip')).toBeNull();
      expect(
        container.querySelector<HTMLElement>('[data-view="classic"] .timeline-clip-cell.has-frame')
          ?.style.backgroundImage,
      ).toContain('Qg==');
      expect(
        container.querySelector<HTMLElement>('[data-view="dual"] .timeline-clip-cell.has-frame')
          ?.style.backgroundImage,
      ).toContain('Qg==');
    });
    expect(loadProjectAssetBlob).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
