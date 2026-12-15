import { expect, it } from 'vitest';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import { timelineCompositionView } from './timeline-composition-view.js';
import { savedWaveformSourceTime } from './saved-waveform-progress.js';

it('maps only the active occurrence, including trims, reverse and holds', () => {
  const project = emptySpikeProject({ durationUs: 10_000_000 });
  const view = timelineCompositionView(project, 'root')!;
  const clip = makeVideoClip('clip', 2_000_000, 4_000_000, { sourceInUs: 3_000_000 });
  const sample = (time: number, playing = true) =>
    savedWaveformSourceTime(clip, 'root', view, time, playing);
  expect(sample(2_500_000)).toBe(3_500_000);
  expect(sample(2_500_000, false)).toBeUndefined();
  expect(sample(1_999_999)).toBeUndefined();
  expect(sample(6_000_000)).toBeUndefined();
  expect(savedWaveformSourceTime(clip, 'other', view, 2_500_000, true)).toBeUndefined();
  expect(savedWaveformSourceTime({ ...clip, reversed: true }, 'root', view, 2_500_000, true)).toBe(
    2_500_000,
  );
  const held = {
    ...clip,
    timeRemap: {
      version: 2 as const,
      direction: 'forward' as const,
      keyframes: [
        { timeUs: 0, sourceTimeUs: 1_000_000, interpolation: 'hold' as const },
        { timeUs: 4_000_000, sourceTimeUs: 3_000_000, interpolation: 'linear' as const },
      ],
    },
  };
  expect(savedWaveformSourceTime(held, 'root', view, 4_000_000, true)).toBe(1_000_000);
  const nested = {
    ...view,
    composition: { ...view.composition, id: 'child' },
    rootOffsetUs: 5_000_000,
    playableRootStartUs: 7_000_000,
    playableRootEndUs: 9_000_000,
    instancePath: ['instance'],
  };
  expect(savedWaveformSourceTime(clip, 'child', nested, 7_500_000, true)).toBe(3_500_000);
  expect(savedWaveformSourceTime(clip, 'child', nested, 9_000_000, true)).toBeUndefined();
});
