import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TimelineCanvas } from './TimelineCanvas.js';

describe('TimelineCanvas track visibility controls', () => {
  it('renders accessible eye controls with honest show/hide semantics', () => {
    const markup = renderToStaticMarkup(
      <TimelineCanvas
        durationUs={10_000_000}
        playheadUs={0}
        viewport={{ originUs: 0, pixelsPerSecond: 20 }}
        onViewportChange={() => undefined}
        autoFit={false}
        tracks={[
          {
            id: 'visible-track',
            label: 'Visible track',
            items: [],
            controls: {
              trackId: 'visible-track',
              locked: false,
              visible: true,
              solo: false,
              onToggle: () => undefined,
            },
          },
          {
            id: 'hidden-track',
            label: 'Hidden track',
            items: [],
            controls: {
              trackId: 'hidden-track',
              locked: false,
              visible: false,
              solo: false,
              onToggle: () => undefined,
            },
          },
        ]}
        selectedClipIds={new Set()}
        onSeek={() => undefined}
        onSelectClips={() => undefined}
      />,
    );

    // Names come from the track label, never from the track id.
    expect(markup).toContain('aria-label="Hide Visible track"');
    expect(markup).toContain('aria-pressed="false"');
    expect(markup).toContain('title="Hide track"');
    expect(markup).toContain('aria-label="Show Hidden track"');
    expect(markup).toContain('aria-pressed="true"');
    expect(markup).not.toContain('visible-track');
    expect(markup).not.toContain('hidden-track');
    expect(markup).toContain('title="Show track"');
    expect(markup).toContain('timeline-track-controls');
    expect(markup).toContain('timeline-track-label');
    expect(markup).toContain('d="M1.5 8s2.5-4.5');
    expect(markup).toContain('d="M2.5 2.5 13.5 13.5');
    expect(markup).not.toContain('Mute');
    expect(markup).not.toContain('Speaker');
  });

  it('uses the shared authored-element visual language in Dual Lens Time items', () => {
    const kinds = [
      'video',
      'text',
      'effect',
      'filter',
      'adjust',
      'overlay',
      'scene3d',
      'audio',
    ] as const;
    const markup = renderToStaticMarkup(
      <TimelineCanvas
        durationUs={10_000_000}
        playheadUs={0}
        viewport={{ originUs: 0, pixelsPerSecond: 20 }}
        onViewportChange={() => undefined}
        autoFit={false}
        tracks={kinds.map((kind, index) => ({
          id: kind,
          label: kind,
          header: { kind, code: String(index + 1), name: kind },
          items: [
            {
              id: `${kind}-item`,
              label: kind,
              startUs: index * 100_000,
              endUs: index * 100_000 + 2_000_000,
              elementKind: kind,
              icon: kind,
            },
          ],
        }))}
        selectedClipIds={new Set(['adjust-item'])}
        onSeek={() => undefined}
        onSelectClips={() => undefined}
      />,
    );

    for (const kind of kinds) expect(markup).toContain(`data-element-kind="${kind}"`);
    expect(markup).toContain('timeline-clip--adjust');
    expect(markup).not.toContain('data-element-kind="sticker"');
  });

  it('adds trailing transition clearance when a transition starts at the clip right edge', () => {
    const markup = renderToStaticMarkup(
      <TimelineCanvas
        durationUs={10_000_000}
        playheadUs={0}
        viewport={{ originUs: 0, pixelsPerSecond: 40 }}
        onViewportChange={() => undefined}
        autoFit={false}
        tracks={[
          {
            id: 'v1',
            label: 'V1 Main Video',
            controls: {
              trackId: 'track-v1',
              locked: false,
              visible: true,
              solo: false,
              onToggle: () => undefined,
            },
            items: [
              {
                id: 'left',
                clipId: 'clip-left',
                label: 'Left',
                startUs: 0,
                endUs: 4_000_000,
                elementKind: 'video',
              },
              {
                id: 'right',
                clipId: 'clip-right',
                label: 'Right',
                startUs: 4_000_000,
                endUs: 8_000_000,
                elementKind: 'video',
              },
            ],
          },
        ]}
        transitions={[
          {
            id: 'tr-1',
            type: 'crossfade',
            trackId: 'track-v1',
            leftClipId: 'clip-left',
            rightClipId: 'clip-right',
            durationUs: 500_000,
          },
        ]}
        selectedClipIds={new Set()}
        onSeek={() => undefined}
        onSelectClips={() => undefined}
      />,
    );
    expect(markup).toContain('has-trailing-transition');
  });
});
