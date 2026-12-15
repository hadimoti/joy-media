import type { TimeRemapV2 } from '@joy-media/project-schema';
import { describe, expect, it } from 'vitest';
import {
  aggregateTimelineWaveform,
  fineWaveformIntervals,
  mapRemappedWaveformPeaks,
  MAX_TIMELINE_WAVEFORM_BARS,
} from './timeline-waveform.js';

const peak = (value: number) => ({ min: -value, max: value });
const keyframes = [
  { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
  { timeUs: 2, sourceTimeUs: 2, interpolation: 'hold' },
  { timeUs: 4, sourceTimeUs: 6, interpolation: 'linear' },
  { timeUs: 8, sourceTimeUs: 10, interpolation: 'linear' },
] as const;
const remap: TimeRemapV2 = { version: 2, direction: 'forward', keyframes };

describe('remapped waveform source peaks', () => {
  it('requests separate forward and reverse PCM intervals around a skipped source range', () => {
    expect(fineWaveformIntervals(remap, 0, 8)).toEqual([
      { startUs: 0, endUs: 3, outputStartUs: 0, outputEndUs: 3, reverse: false },
      { startUs: 7, endUs: 10, outputStartUs: 5, outputEndUs: 8, reverse: false },
    ]);
    expect(fineWaveformIntervals(remap, 3, 5)).toEqual([]);
    expect(
      fineWaveformIntervals(
        {
          ...remap,
          direction: 'reverse',
          keyframes: keyframes.map((k) => ({ ...k, sourceTimeUs: 11 - k.sourceTimeUs })),
        },
        1,
        7,
      ),
    ).toEqual([
      { startUs: 9, endUs: 11, outputStartUs: 1, outputEndUs: 3, reverse: true },
      { startUs: 3, endUs: 5, outputStartUs: 5, outputEndUs: 7, reverse: true },
    ]);
  });
  it('keeps the incoming linear endpoint and starts after the exact right knot of a legacy hold', () => {
    const values = [0.1, 0.2, 0.3, 1, 1, 1, 1, 0.4, 0.5, 0.6, 1, 1];
    const peaks = values.map(peak);
    const expected = [0.1, 0.2, 0.3, undefined, undefined, 0.4, 0.5, 0.6];
    expect(mapRemappedWaveformPeaks(peaks, 12, remap, 8, 8)).toEqual(
      expected.map((value) => (value === undefined ? undefined : peak(value))),
    );
    // The full output bar covers both played spans, with no extremum from the gap.
    expect(mapRemappedWaveformPeaks(peaks, 12, remap, 8, 1)).toEqual([peak(0.6)]);
  });

  it('retains output order when the curve walks the source backwards', () => {
    const reverse = {
      ...remap,
      direction: 'reverse' as const,
      keyframes: keyframes.map((key) => ({ ...key, sourceTimeUs: 11 - key.sourceTimeUs })),
    };
    const peaks = [1, 1, 0.6, 0.5, 0.4, 1, 1, 1, 1, 0.3, 0.2, 0.1].map(peak);
    expect(mapRemappedWaveformPeaks(peaks, 12, reverse, 8, 8)).toEqual([
      peak(0.1),
      peak(0.2),
      peak(0.3),
      undefined,
      undefined,
      peak(0.4),
      peak(0.5),
      peak(0.6),
    ]);
  });

  it('omits boundary bins that might contain a skipped peak, even in a bar crossing the jump', () => {
    const remap: TimeRemapV2 = {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
        { timeUs: 2, sourceTimeUs: 2, interpolation: 'hold' },
        { timeUs: 4, sourceTimeUs: 7, interpolation: 'linear' },
        { timeUs: 10, sourceTimeUs: 13, interpolation: 'linear' },
      ],
    };
    expect(mapRemappedWaveformPeaks([0.9, 1, 0.3, 0.8].map(peak), 16, remap, 10, 1)).toEqual([
      peak(0.3),
    ]);
  });

  it('leaves time after a final hold unmeasured and excludes a terminal sample at clip end', () => {
    const remap: TimeRemapV2 = {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'hold' },
        { timeUs: 4, sourceTimeUs: 4, interpolation: 'linear' },
      ],
    };
    expect(mapRemappedWaveformPeaks([1, 1, 1, 1, 1, 1].map(peak), 6, remap, 6, 2)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('omits legacy linear slopes that can skip complete source bins between adjacent times', () => {
    const steep: TimeRemapV2 = {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
        { timeUs: 2, sourceTimeUs: 8, interpolation: 'linear' },
      ],
    };
    expect(mapRemappedWaveformPeaks(Array(8).fill(peak(1)), 8, steep, 2, 2)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('bounds displayed bars independently of duration and requires known source coverage', () => {
    const longRemap = {
      ...remap,
      keyframes: remap.keyframes.map(({ timeUs, sourceTimeUs, interpolation }) => ({
        timeUs: timeUs * 1_000_000_000,
        sourceTimeUs: sourceTimeUs * 1_000_000_000,
        interpolation,
      })),
    };
    const peaks = [0.1, 1, 0.5].map(peak);
    expect(
      mapRemappedWaveformPeaks(peaks, 12e9, longRemap, 8e9, MAX_TIMELINE_WAVEFORM_BARS),
    ).toHaveLength(MAX_TIMELINE_WAVEFORM_BARS);
    expect(mapRemappedWaveformPeaks(peaks, undefined, remap, 8, 8)).toBeUndefined();
    expect(
      mapRemappedWaveformPeaks(peaks, 12, remap, 8, MAX_TIMELINE_WAVEFORM_BARS + 1),
    ).toBeUndefined();
  });
});

describe('ordinary waveform interval aggregation', () => {
  it('refuses to map a media placement when the source duration is missing or invalid', () => {
    const peaks = [peak(0.1), peak(0.9)];
    for (const duration of [undefined, 0, -1, NaN, Infinity]) {
      expect(
        aggregateTimelineWaveform(
          peaks,
          duration,
          { sourceInUs: 1_000_000, durationUs: 500_000, playbackRate: 2, reversed: true },
          2,
        ),
      ).toBeUndefined();
    }
    expect(aggregateTimelineWaveform(peaks, undefined, undefined, 2)).toEqual(peaks);
    expect(
      aggregateTimelineWaveform(
        peaks,
        2_000_000,
        { sourceInUs: 1_000_000, durationUs: 500_000 },
        1,
      ),
    ).toEqual([peak(0.9)]);
  });

  it('retains a short impulse between sample points when downsampling', () => {
    const peaks = Array.from({ length: 16 }, (_, i) => peak(i === 3 ? 1 : 0));
    expect(aggregateTimelineWaveform(peaks, 16, { sourceInUs: 0, durationUs: 16 }, 4)).toEqual([
      peak(1),
      peak(0),
      peak(0),
      peak(0),
    ]);
  });
  it('respects trim, speed, reverse and source bounds', () => {
    const peaks = Array.from({ length: 8 }, (_, i) => peak(i / 10));
    expect(
      aggregateTimelineWaveform(peaks, 8, { sourceInUs: 2, durationUs: 2, playbackRate: 2 }, 2),
    ).toEqual([peak(0.3), peak(0.5)]);
    expect(
      aggregateTimelineWaveform(
        peaks,
        8,
        { sourceInUs: 6, durationUs: 2, playbackRate: 2, reversed: true },
        2,
      ),
    ).toEqual([peak(0.5), peak(0.3)]);
    expect(aggregateTimelineWaveform(peaks, 8, { sourceInUs: 7, durationUs: 3 }, 3)).toEqual([
      peak(0.7),
      undefined,
      undefined,
    ]);
  });
  it('preserves silence and handles bars narrower than source buckets', () => {
    expect(
      aggregateTimelineWaveform([peak(0), peak(1)], 2, { sourceInUs: 0, durationUs: 2 }, 4),
    ).toEqual([peak(0), peak(0), peak(1), peak(1)]);
  });
});
