import { describe, expect, it, vi } from 'vitest';
import {
  clearTimelineMediaCaches,
  getCachedFilmstripFrames,
  getCachedWaveformPeaks,
  TimelineMediaCacheScope,
} from './timeline-media-cache.js';
import {
  scheduleFilmstripFrameTimes,
  sliceWaveformPeaks,
  visibleFilmstripTiles,
} from './timeline-media.js';

describe('timeline media scheduling', () => {
  it('uses the rendered border at 175% display scale for both fit and center', () => {
    const border = 1 / 1.75;
    expect(visibleFilmstripTiles(61.5, border)).toBe(1);
    expect(visibleFilmstripTiles(61.5)).toBe(0);
    expect(
      scheduleFilmstripFrameTimes(
        { sourceInUs: 0, durationUs: 12_000_000, pixelsPerSecond: 25 },
        2,
        border,
      ),
    ).toEqual([1_742_857, 2_862_857]);
  });

  it('samples the centers of the whole visible tiles at the current zoom', () => {
    expect(
      scheduleFilmstripFrameTimes({
        sourceInUs: 1_000_000,
        durationUs: 2_000_000,
        pixelsPerSecond: 56,
      }),
    ).toEqual([1_785_714, 2_285_714]);
  });

  it('maps filmstrip samples through playback rate and reverse direction', () => {
    expect(
      scheduleFilmstripFrameTimes({
        sourceInUs: 5_000_000,
        durationUs: 2_000_000,
        pixelsPerSecond: 50,
        playbackRate: 2,
        reversed: true,
      }),
    ).toEqual([3_240_000, 2_120_000]);
  });

  it('reuses the held source frame for a freeze clip', () => {
    expect(
      scheduleFilmstripFrameTimes({
        sourceInUs: 750_000,
        durationUs: 10_000_000,
        pixelsPerSecond: 10,
        playbackRate: 0,
      }),
    ).toEqual([750_000, 750_000]);
  });

  it('samples a legacy hold at the right knot and the jump in the following tile', () => {
    const timeRemap = {
      version: 2 as const,
      direction: 'forward' as const,
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'hold' as const },
        {
          timeUs: 2_000_000,
          sourceTimeUs: 4_000_000,
          interpolation: 'linear' as const,
        },
        {
          timeUs: 4_000_000,
          sourceTimeUs: 6_000_000,
          interpolation: 'linear' as const,
        },
      ],
    };
    expect(
      scheduleFilmstripFrameTimes({
        sourceInUs: 500_000,
        durationUs: 4_000_000,
        pixelsPerSecond: 36,
        playbackRate: 2,
        timeRemap,
      }),
    ).toEqual([0, 0, 4_777_778]);
  });

  it('uses the displayed tile count and never samples the exclusive clip end', () => {
    const options = {
      sourceInUs: 2_000_000,
      durationUs: 2_000_000,
      pixelsPerSecond: 50,
    };
    expect(scheduleFilmstripFrameTimes(options, 1)).toEqual([2_880_000]);
    expect(scheduleFilmstripFrameTimes(options, 3)).toEqual([2_880_000, 3_440_000, 3_999_999]);
  });

  it('bounds frame count for very wide and narrow clips', () => {
    expect(
      scheduleFilmstripFrameTimes({
        sourceInUs: 0,
        durationUs: 1_000_000,
        pixelsPerSecond: 1,
      }),
    ).toHaveLength(0);
    expect(
      scheduleFilmstripFrameTimes({
        sourceInUs: 0,
        durationUs: 60_000_000,
        pixelsPerSecond: 1_000,
      }),
    ).toHaveLength(24);
  });

  it('reuses cached filmstrip frames for the same asset and source timestamps', async () => {
    clearTimelineMediaCaches();
    const scope = new TimelineMediaCacheScope();
    const decode = vi.fn(
      async (times: readonly number[]) => new Map(times.map((time) => [time, `frame-${time}`])),
    );

    const first = await getCachedFilmstripFrames(scope, 'asset-a', [0, 1_000_000], decode);
    const second = await getCachedFilmstripFrames(scope, 'asset-a', [1_000_000, 0], decode);

    expect(first.get(0)).toBe('frame-0');
    expect(second.get(1_000_000)).toBe('frame-1000000');
    expect(decode).toHaveBeenCalledOnce();
  });

  it('shares the waveform peak promise and cached peak data per asset', async () => {
    clearTimelineMediaCaches();
    const scope = new TimelineMediaCacheScope();
    const peaks = [{ min: -0.5, max: 0.75 }];
    const decode = vi.fn(async () => peaks);

    expect(await getCachedWaveformPeaks(scope, 'asset-a', decode)).toBe(peaks);
    expect(await getCachedWaveformPeaks(scope, 'asset-a', decode)).toBe(peaks);
    expect(decode).toHaveBeenCalledOnce();
  });
});

describe('filmstrip tiles', () => {
  it('shows only whole tiles and hides them all when the clip is too short', () => {
    expect(visibleFilmstripTiles(20)).toBe(0);
    expect(visibleFilmstripTiles(61)).toBe(0);
    expect(visibleFilmstripTiles(62)).toBe(1);
    expect(visibleFilmstripTiles(2 + 30 + 4 + 26 * 3 + 2 * 2)).toBe(3);
    expect(visibleFilmstripTiles(2 + 30 + 4 + 26 * 3 + 2 * 2 - 1)).toBe(2);
    expect(visibleFilmstripTiles(Number.NaN)).toBe(0);
  });
});

describe('waveform slice', () => {
  const peaks = Array.from({ length: 100 }, (_, index) => index);
  it('keeps only the part a trimmed clip plays', () => {
    const part = sliceWaveformPeaks(peaks, 60_000_000, {
      sourceInUs: 12_000_000,
      durationUs: 6_000_000,
    });
    expect(part[0]).toBe(20);
    expect(part.length).toBe(10);
  });
  it('flips a reversed clip and scales by speed', () => {
    const part = sliceWaveformPeaks(peaks, 60_000_000, {
      sourceInUs: 30_000_000,
      durationUs: 5_000_000,
      playbackRate: 2,
      reversed: true,
    });
    expect(part[0]).toBeGreaterThan(part[part.length - 1]!);
    expect(part.length).toBe(17);
  });
  it('returns the peaks unchanged when the source length is unknown', () => {
    expect(sliceWaveformPeaks(peaks, undefined, { sourceInUs: 1, durationUs: 1 })).toBe(peaks);
  });
});
