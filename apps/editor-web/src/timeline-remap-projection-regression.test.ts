import { describe, expect, it } from 'vitest';
import { evaluateFrame } from '@joy-media/evaluator';
import {
  validateSpikeProject,
  type SpikeProject,
  type TimeRemapV2,
} from '@joy-media/project-schema';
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
import { sourceTimeForTransitionSample } from './transition-source-time.js';

function nestedProject(
  remap: TimeRemapV2,
  offset: number,
  duration: number,
  childEnd = 40,
): SpikeProject {
  const base = emptySpikeProject({ durationUs: 100 });
  const leaf = makeVideoClip('leaf', 5, 20, { timeRemap: remap });
  const child = {
    ...base.compositions.root!,
    id: 'child',
    durationUs: childEnd,
    tracks: [{ ...base.compositions.root!.tracks[0]!, clips: [leaf] }],
  };
  const middle = {
    ...child,
    id: 'middle',
    durationUs: 40,
    tracks: [
      {
        ...child.tracks[0]!,
        clips: [makeCompositionClip('inner', 10, 22, 'child', 3)],
      },
    ],
  };
  const root = withClips(base, 'track-0', [
    makeCompositionClip('outer', 20, duration, 'middle', offset),
  ]);
  return { ...root, compositions: { ...root.compositions, middle, child } };
}

describe('nested remap projection compatibility', () => {
  it('refuses a declared child bound in the legacy projection and keeps each reused placement exact', () => {
    const project = nestedProject(
      {
        version: 2,
        direction: 'forward',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 40, interpolation: 'linear' },
          { timeUs: 20, sourceTimeUs: 51, interpolation: 'linear' },
        ],
      },
      10,
      22,
      18,
    );
    expect(() => withFlattenedRootTimeline(project)).toThrow(/clipped time remap/i);
    const root = project.compositions.root!;
    const both = withClips(project, 'track-0', [
      ...root.tracks[0]!.clips,
      makeCompositionClip('other', 50, 10, 'middle', 17),
    ]);
    const leaves = flattenRootTimelineVideoClipsForFrameSampling(both);
    expect(leaves.map((leaf) => leaf.compositionPath)).toEqual([
      ['outer', 'inner', 'leaf'],
      ['other', 'inner', 'leaf'],
    ]);
    for (const leaf of leaves) {
      expect(sourceTimeForTransitionSample(leaf, leaf.startUs, undefined)).toBe(
        evaluateFrame(both, 'root', leaf.startUs).frames[0]!.sourceTimeUs,
      );
    }
    expect(leaves[0]!.sourceInUs).not.toBe(leaves[1]!.sourceInUs);
  });

  it.each(['forward', 'reverse'] as const)(
    'preserves every visible %s sample across trims',
    (direction) => {
      for (const firstInterpolation of ['linear', 'hold'] as const) {
        const sources = direction === 'forward' ? [10, 15, 15, 21] : [21, 16, 16, 10];
        const keyframes = [0, 8, 13, 17].map((timeUs, index) => ({
          timeUs,
          sourceTimeUs: sources[index]!,
          interpolation: index % 2 === 0 ? firstInterpolation : ('hold' as const),
        }));
        for (const curve of [keyframes, keyframes.slice(0, 1)]) {
          for (let offset = 10; offset <= 32; offset += 1) {
            for (let duration = 1; duration <= 23; duration += 1) {
              for (const childEnd of [18, 40]) {
                const project = nestedProject(
                  { version: 2, direction, keyframes: curve },
                  offset,
                  duration,
                  childEnd,
                );
                expect(validateSpikeProject(project)).toEqual([]);
                const original = JSON.stringify(project);
                const clips = flattenRootTimelineVideoClipsForFrameSampling(project);
                for (let timeUs = 19; timeUs <= 20 + duration; timeUs += 1) {
                  const expected = evaluateFrame(project, 'root', timeUs).frames.map((frame) => [
                    frame.clipPath,
                    frame.sourceTimeUs,
                  ]);
                  const actual = clips
                    .filter(
                      (clip) => timeUs >= clip.startUs && timeUs < clip.startUs + clip.durationUs,
                    )
                    .map((clip) => [
                      clip.compositionPath,
                      sourceTimeForTransitionSample(clip, timeUs, undefined),
                    ]);
                  expect(actual).toEqual(expected);
                }
                for (const clip of clips) {
                  const incoming = {
                    id: 'in',
                    trackId: 'track-0',
                    leftClipId: 'previous',
                    rightClipId: clip.id,
                    type: 'dissolve',
                    durationUs: 4,
                  } as const;
                  const outgoing = { ...incoming, leftClipId: clip.id, rightClipId: 'next' };
                  const lastUs = clip.startUs + clip.durationUs - 1;
                  expect(sourceTimeForTransitionSample(clip, clip.startUs - 1, incoming)).toBe(
                    evaluateFrame(project, 'root', clip.startUs).frames[0]!.sourceTimeUs,
                  );
                  expect(sourceTimeForTransitionSample(clip, lastUs + 1, outgoing)).toBe(
                    evaluateFrame(project, 'root', lastUs).frames[0]!.sourceTimeUs,
                  );
                }
                expect(JSON.stringify(project)).toBe(original);
              }
            }
          }
        }
      }
    },
  );

  it('keeps the transport projection fail-closed and preserves the legacy hold at a keyframe', () => {
    const project = nestedProject(
      {
        version: 2,
        direction: 'reverse',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 30, interpolation: 'hold' },
          { timeUs: 8, sourceTimeUs: 10, interpolation: 'linear' },
        ],
      },
      16,
      7,
    );
    expect(() => withFlattenedRootTimeline(project)).toThrow(/clipped time remap/i);
    const [clip] = flattenRootTimelineVideoClipsForFrameSampling(project);
    expect(clip?.sourceInUs).toBe(30);
    expect(
      [23, 24, 25].map((timeUs) => sourceTimeForTransitionSample(clip!, timeUs, undefined)),
    ).toEqual([30, 30, 10]);
  });
});
