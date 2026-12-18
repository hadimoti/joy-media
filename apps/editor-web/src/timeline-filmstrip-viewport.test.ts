import { expect, it } from 'vitest';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { sourceTimeAtVideoClipTime } from '@joy-media/project-schema';
import { flattenRootTimelineVideoClipsForFrameSampling } from './timeline-nested-playback.js';
import { scheduleVisibleFilmstripTiles } from './timeline-media.js';

it('bounds requests while placing later visible tile centers on the original clip grid', () => {
  const media = { sourceInUs: 1_000_000, durationUs: 600_000_000, pixelsPerSecond: 60 };
  const tiles = scheduleVisibleFilmstripTiles(media, 36_000, 20_000, 20_800);
  expect(tiles.length).toBeGreaterThan(25);
  expect(tiles.length).toBeLessThan(40);
  expect(tiles[0]!.index).toBeGreaterThan(700);
  for (const tile of tiles) {
    const local = Math.round(((1 + 30 + 13 + tile.index * 28) / 60) * 1_000_000);
    expect(tile.sourceTimeUs).toBe(1_000_000 + local);
  }
  expect(scheduleVisibleFilmstripTiles(media, 36_000, 0, 20_000).length).toBeLessThanOrEqual(192);
  expect(scheduleVisibleFilmstripTiles(media, 36_000, 20_000, 20_000)).toEqual([]);
});
it('samples reverse and a clipped nested remap from the original occurrence', () => {
  const leaf = makeVideoClip('leaf', 0, 10_000_000, {
    sourceInUs: 8_000_000,
    timeRemap: {
      version: 2,
      direction: 'reverse',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 8_000_000, interpolation: 'linear' },
        { timeUs: 10_000_000, sourceTimeUs: 0, interpolation: 'linear' },
      ],
    },
  });
  const base = emptySpikeProject({ durationUs: 10_000_000 });
  const child = withClips(
    {
      ...base,
      rootCompositionId: 'child',
      compositions: { child: { ...base.compositions.root!, id: 'child' } },
    },
    'track-0',
    [leaf],
  );
  const project = withClips(base, 'track-0', [
    makeCompositionClip('nested', 3_000_000, 4_000_000, 'child', 2_000_000),
  ]);
  const projected = flattenRootTimelineVideoClipsForFrameSampling({
    ...project,
    compositions: { ...project.compositions, ...child.compositions },
  })[0]!;
  const media = {
    sourceInUs: projected.sourceInUs,
    durationUs: projected.durationUs,
    pixelsPerSecond: 100,
    mappingClip: projected,
    timeRemap: projected.timeRemap!,
  };
  const tiles = scheduleVisibleFilmstripTiles(media, 400, 0, 400, 1 / 1.75);
  expect(tiles.length).toBeGreaterThan(3);
  for (const tile of tiles) {
    const local = Math.round(((1 / 1.75 + 30 + 13 + tile.index * 28) / 100) * 1_000_000);
    expect(tile.sourceTimeUs).toBe(sourceTimeAtVideoClipTime(leaf, 2_000_000 + local));
  }
});

it('excludes out-of-bounds filmstrip tiles when sourceDurationUs bounds are known', () => {
  const forward = scheduleVisibleFilmstripTiles(
    {
      sourceInUs: 0,
      durationUs: 10_000_000,
      pixelsPerSecond: 40,
      sourceDurationUs: 3_000_000,
    },
    400,
    0,
    400,
  );
  expect(forward.length).toBeGreaterThan(0);
  expect(forward.every((tile) => tile.sourceTimeUs >= 0 && tile.sourceTimeUs < 3_000_000)).toBe(
    true,
  );

  // Reversed clip whose tail runs past source time 0 omits negative out-of-bounds tiles instead of clamping to 0.
  const reversed = scheduleVisibleFilmstripTiles(
    {
      sourceInUs: 2_500_000,
      durationUs: 10_000_000,
      pixelsPerSecond: 40,
      reversed: true,
      sourceDurationUs: 5_000_000,
    },
    400,
    0,
    400,
  );
  expect(reversed.length).toBeGreaterThan(0);
  expect(reversed.every((tile) => tile.sourceTimeUs >= 0 && tile.sourceTimeUs < 5_000_000)).toBe(
    true,
  );
  expect(reversed.length).toBeLessThan(
    scheduleVisibleFilmstripTiles(
      { sourceInUs: 2_500_000, durationUs: 10_000_000, pixelsPerSecond: 40, reversed: true },
      400,
      0,
      400,
    ).length,
  );
});
