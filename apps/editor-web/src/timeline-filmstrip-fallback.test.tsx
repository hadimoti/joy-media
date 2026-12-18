// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { resolveFilmstripTileFrame, TimelineElementMedia } from './TimelineElementVisual.js';

describe('full-bleed filmstrip tiles, distinct still bands & truthful fallbacks (5B-08)', () => {
  it('uses nearest same-generation fallback only while pending and refuses frames on offline/unsupported/wrong generation', () => {
    const frames = new Map<number, string>([
      [0, 'blob:frame-0'],
      [1_000_000, 'blob:frame-1s'],
    ]);
    // Exact ready tile.
    expect(
      resolveFilmstripTileFrame(1_000_000, frames, {
        sourceStatus: 'ready',
        generationMatches: true,
      }),
    ).toEqual({
      state: 'ready',
      frameUrl: 'blob:frame-1s',
      isFallback: false,
    });
    // Missing timestamp in same valid generation -> nearest valid cached frame fallback.
    expect(
      resolveFilmstripTileFrame(800_000, frames, {
        sourceStatus: 'pending',
        generationMatches: true,
      }),
    ).toEqual({
      state: 'pending-fallback',
      frameUrl: 'blob:frame-1s',
      isFallback: true,
    });
    // Wrong generation -> NEVER borrows stale frame!
    expect(
      resolveFilmstripTileFrame(1_000_000, frames, {
        sourceStatus: 'pending',
        generationMatches: false,
      }),
    ).toEqual({
      state: 'pending',
      frameUrl: undefined,
      isFallback: false,
    });
    // Offline / unsupported / error -> NEVER invents or borrows a frame!
    for (const status of ['offline', 'unsupported', 'error'] as const) {
      expect(
        resolveFilmstripTileFrame(1_000_000, frames, {
          sourceStatus: status,
          generationMatches: true,
        }),
      ).toEqual({
        state: status,
        frameUrl: undefined,
        isFallback: false,
      });
    }
  });

  it('distinguishes still-image bands from motion filmstrips and marks cover fit with truthful offline state', () => {
    const videoHtml = renderToStaticMarkup(
      <TimelineElementMedia
        kind="video"
        widthPx={400}
        pixelsPerSecond={100}
        media={{
          assetId: 'vid-1',
          sourceInUs: 0,
          durationUs: 4_000_000,
        }}
      />,
    );
    expect(videoHtml).toContain('data-media-band="motion-filmstrip"');
    expect(videoHtml).toContain('data-filmstrip-fit="cover"');
    expect(videoHtml).toContain('data-tile-state="offline"');

    const stillHtml = renderToStaticMarkup(
      <TimelineElementMedia
        kind="image"
        widthPx={400}
        pixelsPerSecond={100}
        media={{
          assetId: 'img-1',
          sourceInUs: 0,
          durationUs: 4_000_000,
        }}
      />,
    );
    expect(stillHtml).toContain('data-media-band="still-image"');
    expect(stillHtml).toContain('timeline-clip-still-band');
  });
});
