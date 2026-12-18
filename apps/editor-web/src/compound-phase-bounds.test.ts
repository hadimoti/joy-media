import {
  frameStartUs,
  type AssetRecordV1,
  type Clip,
  type Composition,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';
import {
  dispatchTimelineEditGesture,
  nearestFramePhaseShift,
  type TimelineEditGesture,
} from './commands/timeline-commands.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';

const rate = { num: 30_000, den: 1_001 };
const frame = (index: number) => frameStartUs(index, rate);

function mediaClip(
  id: string,
  startFrame: number,
  endFrame: number,
  sourceInUs = 0,
  clock = frame,
): VideoClip {
  return makeVideoClip(id, clock(startFrame), clock(endFrame) - clock(startFrame), {
    assetId: `${id}-asset`,
    sourceInUs,
  });
}

function media(clip: VideoClip, durationUs: number): AssetRecordV1 {
  return {
    id: clip.assetId,
    kind: 'video',
    displayName: clip.id,
    descriptor: { mimeType: 'video/mp4', durationUs },
  };
}

function applyGesture(
  clips: readonly Clip[],
  sources: readonly AssetRecordV1[],
  gesture: TimelineEditGesture,
  expected: readonly Clip[],
  frameRate = rate,
  child?: Composition,
) {
  const project = withClips(
    emptySpikeProject({ trackCount: 1, durationUs: 12_000_000, frameRate }),
    'track-0',
    clips,
  );
  const timeline =
    child === undefined
      ? project
      : { ...project, compositions: { ...project.compositions, [child.id]: child } };
  const storage = new Map<string, string>();
  const session = new EditorSession(
    {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
    },
    timeline,
    {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        ...INITIAL_EDITOR_PROJECT.assets,
        ...Object.fromEntries(sources.map((source) => [source.id, source])),
      },
    },
  );
  const before = session.timelineProject;
  const after = dispatchTimelineEditGesture(session, 'root', gesture, session.projectRevisionId);
  expect(after.compositions.root!.tracks[0]!.clips).toEqual(expected);
  expect(session.historyEntries).toHaveLength(2);
  session.undo();
  expect(session.timelineProject).toEqual(before);
  session.redo();
  expect(session.timelineProject).toEqual(after);
}

describe('5A-05 rational compound phase bounds', () => {
  const slowPhaseRate = { num: 101, den: 4 };
  const slowFrame = (index: number) => frameStartUs(index, slowPhaseRate);

  it.each(['measured video', 'child composition'] as const)(
    'jumps twenty invalid fractional ripple phases for a tight %s',
    (kind) => {
      const ripple = mediaClip('ripple', 0, 25, 0, slowFrame);
      const adjacent = mediaClip('adjacent', 25, 26, 0, slowFrame);
      const child: Composition = {
        ...emptySpikeProject().compositions.root!,
        id: 'child',
        durationUs: adjacent.durationUs,
      };
      const isChild = kind === 'child composition';
      const neighbour = isChild
        ? makeCompositionClip('nested', adjacent.startUs, adjacent.durationUs, child.id)
        : adjacent;
      applyGesture(
        [ripple, neighbour],
        [media(ripple, 5_000_000), ...(isChild ? [] : [media(adjacent, adjacent.durationUs)])],
        { kind: 'rippleTrim', trackId: 'track-0', clipId: ripple.id, edge: 'end', frameIndex: 70 },
        [
          { ...ripple, durationUs: slowFrame(50) },
          { ...neighbour, startUs: slowFrame(50) },
        ],
        slowPhaseRate,
        isChild ? child : undefined,
      );
    },
  );

  it('jumps to the closest legal ripple head when its moved tail is forty-nine phases away', () => {
    const clip = mediaClip('head', 0, 202, 0, slowFrame);
    applyGesture(
      [clip],
      [media(clip, 8_000_000)],
      { kind: 'rippleTrim', trackId: 'track-0', clipId: clip.id, edge: 'start', frameIndex: 150 },
      [{ ...clip, sourceInUs: 4_000_000, durationUs: 4_000_000 }],
      slowPhaseRate,
    );
  });

  it('jumps to the closest legal slide phase without changing the middle source window', () => {
    const left = mediaClip('left', 0, 25, 0, slowFrame);
    const middle = mediaClip('middle', 25, 26, 0, slowFrame);
    const right = mediaClip('right', 26, 115, 0, slowFrame);
    applyGesture(
      [left, middle, right],
      [media(left, 12_000_000), media(middle, middle.durationUs), media(right, 12_000_000)],
      { kind: 'slide', trackId: 'track-0', clipId: middle.id, deltaFrames: 45 },
      [
        { ...left, durationUs: slowFrame(50) },
        { ...middle, startUs: slowFrame(50) },
        {
          ...right,
          startUs: slowFrame(51),
          durationUs: slowFrame(115) - slowFrame(51),
          sourceInUs: slowFrame(51) - slowFrame(26),
        },
      ],
      slowPhaseRate,
    );
  });

  it('matches an exhaustive signed small-grid oracle with intersecting phase constraints', () => {
    let seed = 13471;
    const random = (bound: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 12) % bound;
    };
    for (let trial = 0; trial < 500; trial += 1) {
      const fps = { num: 1 + random(500), den: 1 + random(20) };
      const testFrame = (index: number) => frameStartUs(index, fps);
      const delta = (1 + random(70)) * (random(2) === 0 ? -1 : 1);
      const constraints = Array.from({ length: 1 + random(4) }, () => {
        const startFrame = 100 + random(50);
        return {
          kind: random(2) === 0 ? ('shift' as const) : ('ripple-head' as const),
          startFrame,
          endFrame: startFrame + 1 + random(30),
        };
      });
      let expected: number | undefined;
      for (let candidate = delta; candidate !== 0; candidate -= Math.sign(delta)) {
        if (
          constraints.every(({ kind, startFrame, endFrame }) =>
            kind === 'shift'
              ? testFrame(endFrame + candidate) - testFrame(startFrame + candidate) ===
                Math.floor(((endFrame - startFrame) * 1_000_000 * fps.den) / fps.num)
              : testFrame(startFrame - candidate) + testFrame(endFrame + candidate) ===
                Math.ceil(((startFrame + endFrame) * 1_000_000 * fps.den) / fps.num),
          )
        ) {
          expected = candidate;
          break;
        }
      }
      expect(nearestFramePhaseShift(fps, delta, constraints), `trial ${trial}`).toBe(expected);
    }
  });

  it('jumps more than five million illegal frames in either direction', () => {
    // The reduced frame step is 40001 − 1/10960001 microseconds, so the
    // constrained one-frame span is short only once per phase period.
    const fps = { num: 10_960_001, den: 438_411 };
    const bounds = [{ kind: 'shift' as const, startFrame: fps.num - 1, endFrame: fps.num }];
    expect(nearestFramePhaseShift(fps, 115_080_010, bounds)).toBe(109_600_010);
    expect(nearestFramePhaseShift(fps, -115_080_010, bounds)).toBe(-109_600_010);
  });

  it('resolves a ripple head using the final shifted tail rather than the ordinary trim window', () => {
    const clip = mediaClip('head', 0, 4);
    expect(frame(2) + frame(2)).toBe(frame(4) + 1);
    expect(frame(1) + frame(3)).toBe(frame(4));
    applyGesture(
      [clip],
      [media(clip, frame(4))],
      { kind: 'rippleTrim', trackId: 'track-0', clipId: clip.id, edge: 'start', frameIndex: 2 },
      [{ ...clip, sourceInUs: frame(1), durationUs: frame(3) }],
    );
  });

  it('backs a ripple tail off one frame when the shifted adjacent clip would add a source sample', () => {
    const clip = mediaClip('ripple', 0, 2);
    const adjacent = mediaClip('adjacent', 2, 3);
    expect(frame(7) - frame(6)).toBe(adjacent.durationUs + 1);
    expect(frame(6) - frame(5)).toBe(adjacent.durationUs);
    applyGesture(
      [clip, adjacent],
      [media(clip, 3_000_000), media(adjacent, adjacent.durationUs)],
      { kind: 'rippleTrim', trackId: 'track-0', clipId: clip.id, edge: 'end', frameIndex: 6 },
      [
        { ...clip, durationUs: frame(5) },
        { ...adjacent, startUs: frame(5) },
      ],
    );
  });

  it('backs a slide off one frame when the moved middle clip would add a source sample', () => {
    const left = mediaClip('left', 0, 2);
    const middle = mediaClip('middle', 2, 3);
    const right = mediaClip('right', 3, 12, 1_000_000);
    expect(frame(7) - frame(6)).toBe(middle.durationUs + 1);
    expect(frame(6) - frame(5)).toBe(middle.durationUs);
    applyGesture(
      [left, middle, right],
      [media(left, 3_000_000), media(middle, middle.durationUs), media(right, 3_000_000)],
      { kind: 'slide', trackId: 'track-0', clipId: middle.id, deltaFrames: 4 },
      [
        { ...left, durationUs: frame(5) },
        { ...middle, startUs: frame(5) },
        {
          ...right,
          startUs: frame(6),
          durationUs: frame(12) - frame(6),
          sourceInUs: right.sourceInUs + frame(6) - frame(3),
        },
      ],
    );
  });
});
