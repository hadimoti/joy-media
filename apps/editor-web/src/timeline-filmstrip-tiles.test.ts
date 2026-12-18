import { it, expect } from 'vitest';
import {
  describeFilmstripTileGeometry,
  planClipFilmstripTiles,
} from './timeline-filmstrip-tiles.js';
const clip = {
  id: 'clip',
  kind: 'video' as const,
  assetId: 'a',
  startUs: 20000000,
  durationUs: 1000000,
  sourceInUs: 5000000,
  playbackRate: 2,
};
const identity = {
  sha256: 'ab'.repeat(32),
  bytes: 100,
  streamIndex: 0,
  width: 1920,
  height: 1080,
  rotation: 0 as const,
  crop: { x: 0, y: 0, width: 1920, height: 1080 },
  durationUs: 10000000,
};
it('uses clipped centers and verified variable PTS on a visible viewport', () => {
  const tiles = planClipFilmstripTiles(
    clip,
    identity,
    [0, 5000000, 5500000, 6000000, 6500000, 7000000],
    {
      clipWidthPx: 100,
      tileHeightPx: 20,
      viewportStartPx: 70,
      viewportEndPx: 100,
      overscan: 0,
    },
  );
  expect(tiles.map((x) => x.index)).toEqual([1, 2]);
  expect(tiles.at(-1)!.widthPx).toBeCloseTo(100 - 2 * ((20 * 1920) / 1080));
  expect(tiles.at(-1)!.localUs).toBeLessThan(1000000);
  expect(tiles.every((t) => t.ptsUs <= t.sourceUs && t.sourceUs < identity.durationUs)).toBe(true);
});
it('uses aspect and rotation, stable clip indices and distinct identity keys', () => {
  const opts = {
    clipWidthPx: 20000,
    tileHeightPx: 30,
    viewportStartPx: 10000,
    viewportEndPx: 10100,
    overscan: 1,
  };
  const a = planClipFilmstripTiles(clip, identity, [0, 5000000, 6000000, 7000000], opts);
  const b = planClipFilmstripTiles(
    clip,
    { ...identity, rotation: 90 },
    [0, 5000000, 6000000, 7000000],
    opts,
  );
  expect(a.length).toBeLessThan(10);
  expect(b[0]!.index).not.toBe(a[0]!.index);
  const c = planClipFilmstripTiles(
    clip,
    { ...identity, streamIndex: 1 },
    [0, 5000000, 6000000, 7000000],
    opts,
  );
  expect(c[0]!.cacheKey).not.toBe(a[0]!.cacheKey);
});
it('refuses out-of-bound source mapping or invalid PTS', () => {
  const opts = {
    clipWidthPx: 100,
    tileHeightPx: 20,
    viewportStartPx: 0,
    viewportEndPx: 20,
    overscan: 0,
  };
  expect(() =>
    planClipFilmstripTiles({ ...clip, sourceInUs: 9999999 }, identity, [0], opts),
  ).toThrow(/outside/);
  expect(() => planClipFilmstripTiles(clip, identity, [1, 1], opts)).toThrow(/timestamps/);
});
it('selects the preceding irregular PTS at both ends of a reverse clip and distinguishes crops', () => {
  const view = {
    clipWidthPx: 40,
    tileHeightPx: 20,
    viewportStartPx: 0,
    viewportEndPx: 40,
    overscan: 0,
  };
  const source = { ...identity, crop: { x: 0, y: 0, width: 900, height: 900 } };
  const pts = [0, 3400001, 4200000, 4500000, 4500001];
  const reverse = { ...clip, reversed: true };
  const tiles = planClipFilmstripTiles(reverse, source, pts, view);
  expect(tiles.map((t) => [t.localUs, t.sourceUs, t.ptsUs])).toEqual([
    [250000, 4500000, 4500000],
    [750000, 3500000, 3400001],
  ]);
  const moved = planClipFilmstripTiles(
    reverse,
    { ...source, crop: { ...source.crop, x: 1 } },
    pts,
    view,
  );
  expect(moved[0]!.cacheKey).not.toEqual(tiles[0]!.cacheKey);
  expect(
    planClipFilmstripTiles(reverse, source, pts, {
      ...view,
      viewportStartPx: 41,
      viewportEndPx: 50,
      overscan: 2,
    }),
  ).toEqual([]);
  expect(() => planClipFilmstripTiles(reverse, source, new Array<number>(3), view)).toThrow(
    /timestamps/,
  );
  expect(() =>
    planClipFilmstripTiles({ ...reverse, startUs: Number.MAX_SAFE_INTEGER }, source, pts, view),
  ).toThrow(/geometry/);
});

it('derives aspect-aware tile width and count without a 24-tile cap (5B-02)', () => {
  const landscape = describeFilmstripTileGeometry(10_000, 40, identity);
  expect(landscape.effectiveAspect).toBeCloseTo(16 / 9);
  expect(landscape.tileWidthPx).toBeCloseTo((40 * 16) / 9);
  expect(landscape.totalTileCount).toBe(Math.ceil(10_000 / ((40 * 16) / 9)));
  expect(landscape.totalTileCount).toBeGreaterThan(24);

  const portraitRotated = describeFilmstripTileGeometry(10_000, 40, {
    ...identity,
    rotation: 90,
  });
  expect(portraitRotated.effectiveAspect).toBeCloseTo(9 / 16);
  expect(portraitRotated.tileWidthPx).toBeCloseTo((40 * 9) / 16);
  expect(portraitRotated.totalTileCount).toBeGreaterThan(landscape.totalTileCount);
});
