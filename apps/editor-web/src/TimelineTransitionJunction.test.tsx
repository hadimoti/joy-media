import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TimelineTransitionJunction } from './TimelineTransitionJunction.js';

describe('TimelineTransitionJunction', () => {
  it('renders a transition as a cut junction with durable identity', () => {
    const html = renderToStaticMarkup(
      <TimelineTransitionJunction
        transition={{
          id: 'transition-1',
          trackId: 'Video 1',
          leftClipId: 'a',
          rightClipId: 'b',
          type: 'dissolve',
          durationUs: 500_000,
        }}
        trackId="Video 1"
        leftClipId="a"
        rightClipId="b"
        boundaryUs={6_000_000}
        viewport={{ originUs: 0, pixelsPerSecond: 100 }}
        onSeek={() => undefined}
      />,
    );
    expect(html).toContain('data-transition-id="transition-1"');
    expect(html).toContain('Dissolve');
    expect(html).toContain('left:575px');
  });

  it('renders an accessible pointer drop target for a cut without a transition', () => {
    const html = renderToStaticMarkup(
      <TimelineTransitionJunction
        trackId="Video 1"
        leftClipId="a"
        rightClipId="b"
        boundaryUs={6_000_000}
        viewport={{ originUs: 0, pixelsPerSecond: 100 }}
        onSeek={() => undefined}
      />,
    );
    expect(html).toContain('data-editor-pointer-dnd-target="timeline-cut"');
    expect(html).toContain('data-left-clip-id="a"');
    expect(html).toContain('Drop transition between clips');
  });

  it('exposes data-handle-limited and tooltip cue when duration hits maxFeasibleDurationUs', () => {
    const atLimit = renderToStaticMarkup(
      <TimelineTransitionJunction
        transition={{
          id: 'tr-1',
          trackId: 'track-0',
          leftClipId: 'left',
          rightClipId: 'right',
          type: 'gl:fade',
          durationUs: 500_000,
        }}
        trackId="track-0"
        leftClipId="left"
        rightClipId="right"
        boundaryUs={2_000_000}
        viewport={{ originUs: 0, pixelsPerSecond: 100 }}
        maxFeasibleDurationUs={500_000}
        onSeek={() => undefined}
      />,
    );
    expect(atLimit).toContain('data-handle-limited="true"');
    expect(atLimit).toContain('Handle limit reached');

    const belowLimit = renderToStaticMarkup(
      <TimelineTransitionJunction
        transition={{
          id: 'tr-1',
          trackId: 'track-0',
          leftClipId: 'left',
          rightClipId: 'right',
          type: 'gl:fade',
          durationUs: 400_000,
        }}
        trackId="track-0"
        leftClipId="left"
        rightClipId="right"
        boundaryUs={2_000_000}
        viewport={{ originUs: 0, pixelsPerSecond: 100 }}
        maxFeasibleDurationUs={500_000}
        onSeek={() => undefined}
      />,
    );
    expect(belowLimit).not.toContain('data-handle-limited');
    expect(belowLimit).not.toContain('Handle limit reached');
  });
});
