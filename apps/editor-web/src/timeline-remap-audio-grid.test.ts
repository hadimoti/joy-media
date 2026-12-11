import { describe, expect, it } from 'vitest';
import { evaluateFrame } from '@joy-media/evaluator';
import type { TimeRemapV2 } from '@joy-media/project-schema';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import {
  flattenRootTimelineVideoClipsForFrameSampling,
  withFlattenedRootTimeline,
} from './timeline-nested-playback.js';
import { projectedRemapAudioGrid } from './timeline-remap-audio-grid.js';

function fixture(direction: 'forward' | 'reverse') {
  const sources =
    direction === 'forward' ? [100_000, 400_000, 700_000] : [700_000, 400_000, 100_000];
  const remap: TimeRemapV2 = {
    version: 2,
    direction,
    keyframes: [
      { timeUs: 0, sourceTimeUs: sources[0]!, interpolation: 'linear' },
      { timeUs: 400_000, sourceTimeUs: sources[1]!, interpolation: 'hold' },
      { timeUs: 800_000, sourceTimeUs: sources[2]!, interpolation: 'linear' },
    ],
  };
  const base = emptySpikeProject({ durationUs: 2_000_000 });
  const child = {
    ...base.compositions.root!,
    id: 'child',
    durationUs: 900_000,
    tracks: [
      {
        ...base.compositions.root!.tracks[0]!,
        clips: [makeVideoClip('leaf', 0, 1_000_000, { timeRemap: remap })],
      },
    ],
  };
  const middle = {
    ...child,
    id: 'middle',
    tracks: [
      { ...child.tracks[0]!, clips: [makeCompositionClip('inner', 0, 900_000, 'child')] },
    ],
  };
  const root = withClips(base, 'track-0', [
    makeCompositionClip('first', 100_001, 550_000, 'middle', 200_000),
    makeCompositionClip('second', 900_003, 600_000, 'middle', 500_000),
  ]);
  return { ...root, compositions: { ...root.compositions, middle, child } };
}

describe('projected remap audio sample grid prerequisite', () => {
  it.each(['forward', 'reverse'] as const)(
    'matches evaluated %s source times on the root sample grid for reused, clipped leaves',
    (direction) => {
      const project = fixture(direction);
      const before = JSON.stringify(project);
      expect(() => withFlattenedRootTimeline(project)).toThrow(/clipped time remap/i);
      const leaves = flattenRootTimelineVideoClipsForFrameSampling(project);
      expect(leaves.map((leaf) => leaf.compositionPath)).toEqual([
        ['first', 'inner', 'leaf'],
        ['second', 'inner', 'leaf'],
      ]);
      expect(leaves[1]!.durationUs).toBe(400_000);
      for (const rate of [4, 7, 44_100]) {
        for (const leaf of leaves) {
          const grid = projectedRemapAudioGrid(leaf, rate);
          const endUs = leaf.startUs + leaf.durationUs;
          expect(grid.firstFrame).toBe(Math.ceil((leaf.startUs * rate) / 1_000_000));
          expect(grid.endFrame).toBe(Math.ceil(endUs * rate / 1_000_000));
          for (let frame = grid.firstFrame; frame < grid.endFrame; frame++) {
            const timeUs = Math.floor(frame * 1_000_000 / rate);
            const evaluated = evaluateFrame(project, 'root', timeUs).frames.find(
              (entry) => entry.clipPath.join('/') === leaf.compositionPath.join('/'),
            );
            expect(grid.sourceTimeAtFrame(frame)).toBe(evaluated?.sourceTimeUs);
          }
          expect(() => grid.sourceTimeAtFrame(grid.firstFrame - 1)).toThrow(/outside/i);
          expect(() => grid.sourceTimeAtFrame(grid.endFrame)).toThrow(/outside/i);
        }
      }
      expect(JSON.stringify(project)).toBe(before);
    },
  );

  it('keeps root-grid phase for an off-grid start and permits an empty interval', () => {
    const [leaf] = flattenRootTimelineVideoClipsForFrameSampling(fixture('forward'));
    const grid = projectedRemapAudioGrid(leaf!, 4);
    expect([grid.firstFrame, grid.endFrame]).toEqual([1, 3]);
    expect(grid.sourceTimeAtFrame(1)).toBe(
      evaluateFrame(fixture('forward'), 'root', 250_000).frames[0]!.sourceTimeUs,
    );
    const empty = projectedRemapAudioGrid(leaf!, 1);
    expect([empty.firstFrame, empty.endFrame]).toEqual([1, 1]);
    expect(() => empty.sourceTimeAtFrame(1)).toThrow(/outside/i);
  });

  it('maps synthetic stereo PCM through the linear and hold portions of the original curve', () => {
    const [leaf] = flattenRootTimelineVideoClipsForFrameSampling(fixture('forward'));
    const grid = projectedRemapAudioGrid(leaf!, 4);
    const channels = [Float32Array.from([0, 1, 2, 3]), Float32Array.from([0, 10, 20, 30])];
    const output = channels.map((channel) => {
      const samples: number[] = [];
      for (let frame = grid.firstFrame; frame < grid.endFrame; frame++) {
        const position = (grid.sourceTimeAtFrame(frame) * 4) / 1_000_000;
        const before = Math.floor(position);
        const fraction = position - before;
        samples.push(channel[before]! * (1 - fraction) + channel[before + 1]! * fraction);
      }
      return Float32Array.from(samples);
    });
    expect([...output[0]!]).toEqual([...Float32Array.from([1.449996, 1.6])]);
    expect([...output[1]!]).toEqual([...Float32Array.from([14.49996, 16])]);
  });

  it('rejects missing origin metadata, invalid rates, unsafe frame ranges and invalid frame indices', () => {
    const [leaf] = flattenRootTimelineVideoClipsForFrameSampling(fixture('forward'));
    const serialized = JSON.parse(JSON.stringify(leaf));
    expect(() => projectedRemapAudioGrid(serialized, 48_000)).toThrow(/invalid/i);
    for (const rate of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(() => projectedRemapAudioGrid(leaf!, rate)).toThrow(/invalid/i);
    expect(() =>
      projectedRemapAudioGrid(
        { ...leaf!, startUs: Number.MAX_SAFE_INTEGER - 1, durationUs: 1 },
        2_000_000,
      ),
    ).toThrow(/safe frame/i);
    const grid = projectedRemapAudioGrid(leaf!, 4);
    expect(() => grid.sourceTimeAtFrame(NaN)).toThrow(/outside/i);
    expect(() => grid.sourceTimeAtFrame(1.5)).toThrow(/outside/i);
  });
});
