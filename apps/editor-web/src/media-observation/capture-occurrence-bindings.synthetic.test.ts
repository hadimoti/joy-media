import { describe, expect, it } from 'vitest';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import {
  exportOccurrenceKey,
  exportTransitionOccurrenceAt,
  indexExportOccurrences,
} from '../export-occurrences.js';
import { flattenRootTimelineVideoClipsForFrameSampling } from '../timeline-nested-playback.js';
import { sourceTimeForTransitionSample } from '../transition-source-time.js';
import { createCaptureOccurrenceBindings } from './capture-occurrence-bindings.js';

function fixture() {
  const base = emptySpikeProject({ durationUs: 20_000_000 });
  const child = withClips(
    {
      ...base,
      rootCompositionId: 'child',
      compositions: {
        child: { ...base.compositions.root!, id: 'child', durationUs: 10_000_000 },
      },
    },
    'track-0',
    [
      makeVideoClip('leaf', 0, 10_000_000, {
        assetId: 'original-source',
        sourceInUs: 1_000_000,
      }),
    ],
  ).compositions.child!;
  const middle = withClips(
    {
      ...base,
      rootCompositionId: 'middle',
      compositions: {
        middle: { ...base.compositions.root!, id: 'middle', durationUs: 10_000_000 },
      },
    },
    'track-0',
    [makeCompositionClip('inner', 0, 10_000_000, 'child')],
  ).compositions.middle!;
  const root = withClips(base, 'track-0', [
    makeCompositionClip('first', 0, 5_000_000, 'middle', 2_000_000),
    makeCompositionClip('second', 10_000_000, 5_000_000, 'middle', 4_000_000),
    makeVideoClip('root-leaf', 16_000_000, 1_000_000, { assetId: 'root-source' }),
  ]);
  return { ...root, compositions: { ...root.compositions, middle, child } };
}

describe('capture occurrence resource bindings', () => {
  it('binds two nested leaves independently while retaining their inherited ranges and source', () => {
    const clips = flattenRootTimelineVideoClipsForFrameSampling(fixture());
    const binding = createCaptureOccurrenceBindings(clips, 'saved-a');
    const [first, second, root] = clips;
    expect(first).toMatchObject({
      compositionPath: ['first', 'inner', 'leaf'],
      startUs: 0,
      durationUs: 5_000_000,
      sourceInUs: 3_000_000,
      assetId: 'original-source',
    });
    expect(second).toMatchObject({
      compositionPath: ['second', 'inner', 'leaf'],
      startUs: 10_000_000,
      durationUs: 5_000_000,
      sourceInUs: 5_000_000,
      assetId: 'original-source',
    });
    expect(binding.keyFor(first!)).toBe(exportOccurrenceKey(['first', 'inner', 'leaf'], 'saved-a'));
    expect(binding.keyFor(second!)).toBe(
      exportOccurrenceKey(['second', 'inner', 'leaf'], 'saved-a'),
    );
    expect(binding.keyFor(root!)).toBe(exportOccurrenceKey(['root-leaf'], 'saved-a'));
    const prepared = new Map([
      [binding.keyFor(first!), 'first decoder'],
      [binding.keyFor(second!), 'second decoder'],
    ]);
    expect(prepared.get(exportOccurrenceKey(first!.compositionPath, 'saved-b'))).toBeUndefined();
    expect(root!.assetId).toBe('root-source');
  });

  it('rejects ambiguous paths and clips from a stale or foreign projection', () => {
    const clips = flattenRootTimelineVideoClipsForFrameSampling(fixture());
    const first = clips[0]!;
    expect(() =>
      createCaptureOccurrenceBindings([first, { ...first, assetId: 'other' }], 'saved-a'),
    ).toThrow(/ambiguous/i);
    const binding = createCaptureOccurrenceBindings(clips, 'saved-a');
    expect(() => binding.keyFor({ ...first, assetId: 'stale-source' })).toThrow(
      /stale|unavailable/i,
    );
    expect(() =>
      binding.keyFor(flattenRootTimelineVideoClipsForFrameSampling(fixture())[0]!),
    ).toThrow(/stale|unavailable/i);
    expect(() =>
      binding.keyFor({ ...first, compositionPath: ['first', 'inner', 'wrong'] }),
    ).toThrow(/stale|unavailable/i);
  });

  it('keeps ordinary root transition partners and their source times addressable', () => {
    const timeline = withClips(emptySpikeProject({ durationUs: 10_000_000 }), 'track-0', [
      makeVideoClip('left', 0, 5_000_000, { assetId: 'left-source' }),
      makeVideoClip('right', 5_000_000, 5_000_000, {
        assetId: 'right-source',
        sourceInUs: 1_000_000,
      }),
    ]);
    const clips = flattenRootTimelineVideoClipsForFrameSampling(timeline);
    const binding = createCaptureOccurrenceBindings(clips, undefined);
    const transition = {
      id: 'fade',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      type: 'fade' as const,
      durationUs: 500_000,
    };
    const pair = exportTransitionOccurrenceAt(
      timeline,
      transition,
      [],
      indexExportOccurrences(clips, undefined),
      undefined,
      4_750_000,
    )!;
    expect([binding.keyFor(pair.left), binding.keyFor(pair.right)]).toEqual([
      exportOccurrenceKey(['left'], undefined),
      exportOccurrenceKey(['right'], undefined),
    ]);
    expect([pair.left.assetId, pair.right.assetId]).toEqual(['left-source', 'right-source']);
    expect(sourceTimeForTransitionSample(pair.right, 4_750_000, transition)).toBe(750_000);
  });
});
