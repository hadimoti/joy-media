import { describe, expect, it } from 'vitest';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import {
  readVideoMaskSourceMap,
  VIDEO_MASK_SOURCE_PLUGIN_KEY,
  type SpikeProject,
} from '@joy-media/project-schema';
import { buildRenderFrameIR } from '@joy-media/visual-object-renderer';
import {
  exportOccurrenceKey,
  exportTransitionOccurrenceAt,
  indexExportOccurrences,
  assertLegacyExportOccurrencesUnambiguous,
  getExportOccurrenceValue,
  setExportOccurrenceValue,
} from './export-occurrences.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { renderFrameOptions, resolvePreviewTransition } from './preview-frame-helpers.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import { sourceTimeForTransitionSample } from './transition-source-time.js';

const transition = {
  id: 'transition',
  trackId: 'track-0',
  leftClipId: 'left',
  rightClipId: 'right',
  type: 'fade' as const,
  durationUs: 500_000,
};

function fixture(): SpikeProject {
  const base = emptySpikeProject({ durationUs: 30_000_000 });
  const child = withClips(
    {
      ...base,
      rootCompositionId: 'child',
      compositions: {
        child: {
          ...base.compositions.root!,
          id: 'child',
          durationUs: 10_000_000,
        },
      },
    },
    'track-0',
    [makeVideoClip('left', 0, 5_000_000), makeVideoClip('right', 5_000_000, 5_000_000)],
  ).compositions.child!;
  const middle = withClips(
    {
      ...base,
      rootCompositionId: 'middle',
      compositions: {
        middle: {
          ...base.compositions.root!,
          id: 'middle',
          durationUs: 10_000_000,
        },
      },
    },
    'track-0',
    [makeCompositionClip('inner', 0, 10_000_000, 'child')],
  ).compositions.middle!;
  const root = withClips(base, 'track-0', [
    makeCompositionClip('first', 0, 10_000_000, 'middle'),
    makeCompositionClip('second', 10_000_000, 10_000_000, 'middle'),
  ]);
  return { ...root, compositions: { ...root.compositions, middle, child } };
}

describe('export transition occurrences', () => {
  it('selects prepared transition partners from the resolved parent and saved revision', () => {
    const timeline = fixture();
    const clips = flattenRootTimelineVideoClips(timeline);
    const index = indexExportOccurrences(clips, 'rev-a');
    const prepared = new Map<string, string>();
    for (const clip of clips) {
      setExportOccurrenceValue(prepared, clip, 'rev-a', `${clip.compositionPath[0]}:${clip.id}`);
    }
    const first = exportTransitionOccurrenceAt(
      timeline,
      transition,
      ['first', 'inner'],
      index,
      'rev-a',
      4_750_000,
    )!;
    const second = exportTransitionOccurrenceAt(
      timeline,
      transition,
      ['second', 'inner'],
      index,
      'rev-a',
      14_750_000,
    )!;
    expect([
      getExportOccurrenceValue(prepared, first.left, 'rev-a'),
      getExportOccurrenceValue(prepared, first.right, 'rev-a'),
    ]).toEqual(['first:left', 'first:right']);
    expect([
      getExportOccurrenceValue(prepared, second.left, 'rev-a'),
      getExportOccurrenceValue(prepared, second.right, 'rev-a'),
    ]).toEqual(['second:left', 'second:right']);
    expect(getExportOccurrenceValue(prepared, first.right, 'rev-b')).toBeUndefined();
  });

  it('selects each reused pair at its own root time and revision', () => {
    const timeline = fixture();
    const clips = flattenRootTimelineVideoClips(timeline);
    const index = indexExportOccurrences(clips, 'rev-a');
    const first = exportTransitionOccurrenceAt(
      timeline,
      transition,
      ['first', 'inner'],
      index,
      'rev-a',
      4_750_000,
    );
    const second = exportTransitionOccurrenceAt(
      timeline,
      transition,
      ['second', 'inner'],
      index,
      'rev-a',
      14_750_000,
    );
    expect(first).toMatchObject({
      parentPath: ['first', 'inner'],
      rightStartUs: 5_000_000,
      left: { startUs: 0 },
      right: { startUs: 5_000_000 },
    });
    expect(second).toMatchObject({
      parentPath: ['second', 'inner'],
      rightStartUs: 15_000_000,
      left: { startUs: 10_000_000 },
      right: { startUs: 15_000_000 },
    });
    expect(
      exportTransitionOccurrenceAt(
        timeline,
        transition,
        ['first', 'inner'],
        index,
        'rev-a',
        14_750_000,
      ),
    ).toBeUndefined();
    expect(
      exportTransitionOccurrenceAt(
        timeline,
        transition,
        ['first', 'inner'],
        index,
        'rev-b',
        4_750_000,
      ),
    ).toBeUndefined();
    expect(
      exportTransitionOccurrenceAt(
        timeline,
        transition,
        ['first', 'inner'],
        index,
        'rev-a',
        4_500_000,
      ),
    ).toBeDefined();
    expect(
      exportTransitionOccurrenceAt(
        timeline,
        transition,
        ['first', 'inner'],
        index,
        'rev-a',
        5_000_000,
      ),
    ).toBeUndefined();
    expect(() => assertLegacyExportOccurrencesUnambiguous(index)).toThrow(/ambiguous/i);
    expect(() => indexExportOccurrences([clips[0]!, clips[0]!], 'rev-a')).toThrow(/ambiguous/i);
  });

  it('does not borrow a missing partner from another parent or revision', () => {
    const timeline = fixture();
    const clips = flattenRootTimelineVideoClips(timeline);
    const index = indexExportOccurrences(
      clips.filter(
        (clip) =>
          exportOccurrenceKey(clip.compositionPath, 'rev') !==
          exportOccurrenceKey(['first', 'inner', 'right'], 'rev'),
      ),
      'rev',
    );
    expect(
      exportTransitionOccurrenceAt(
        timeline,
        transition,
        ['first', 'inner'],
        index,
        'rev',
        4_750_000,
      ),
    ).toBeUndefined();
    expect(
      exportTransitionOccurrenceAt(
        timeline,
        transition,
        ['second', 'inner'],
        index,
        'rev',
        14_750_000,
      ),
    ).toBeDefined();
  });

  it('rejects duplicate authored clips and hidden partners within an instance', () => {
    const base = fixture();
    const child = base.compositions.child!;
    const track = child.tracks.find((item) => item.id === 'track-0')!;
    const duplicate = {
      ...base,
      compositions: {
        ...base.compositions,
        child: {
          ...child,
          tracks: child.tracks.map((item) =>
            item.id === track.id
              ? {
                  ...item,
                  clips: [...item.clips, makeVideoClip('right', 6_000_000, 1_000_000)],
                }
              : item,
          ),
        },
      },
    };
    const clips = flattenRootTimelineVideoClips(base);
    const index = indexExportOccurrences(clips, 'rev');
    expect(
      exportTransitionOccurrenceAt(
        duplicate,
        transition,
        ['first', 'inner'],
        index,
        'rev',
        4_750_000,
      ),
    ).toBeUndefined();
    const hidden = indexExportOccurrences(
      clips.map((clip) =>
        clip.id === 'right' && clip.compositionPath[0] === 'first'
          ? { ...clip, isTrackHidden: true as const }
          : clip,
      ),
      'rev',
    );
    expect(
      exportTransitionOccurrenceAt(base, transition, ['first', 'inner'], hidden, 'rev', 4_750_000),
    ).toBeUndefined();
  });

  it('does not confuse paths with the same slash-joined representation', () => {
    const timeline = fixture();
    const clips = flattenRootTimelineVideoClips(timeline);
    const first = clips.find((clip) => clip.id === 'left')!;
    const right = clips.find((clip) => clip.id === 'right')!;
    const index = indexExportOccurrences(
      [
        { ...first, compositionPath: ['first/inner', 'left'] },
        { ...right, compositionPath: ['first', 'inner', 'right'] },
      ],
      'rev',
    );
    expect(
      exportTransitionOccurrenceAt(
        timeline,
        transition,
        ['first', 'inner'],
        index,
        'rev',
        4_750_000,
      ),
    ).toBeUndefined();
  });

  it('honors an inherited trim and the authored junction rather than the projected start', () => {
    const base = fixture();
    const root = withClips(base, 'track-0', [
      makeCompositionClip('trimmed', 4_000_000, 1_000_000, 'child', 4_750_000),
    ]);
    const index = indexExportOccurrences(flattenRootTimelineVideoClips(root), 'rev');
    expect(
      exportTransitionOccurrenceAt(root, transition, ['trimmed'], index, 'rev', 3_999_999),
    ).toBeUndefined();
    expect(
      exportTransitionOccurrenceAt(root, transition, ['trimmed'], index, 'rev', 4_000_000),
    ).toMatchObject({
      rightStartUs: 4_250_000,
      left: { startUs: 4_000_000, durationUs: 250_000 },
      right: { startUs: 4_250_000, durationUs: 750_000 },
    });
    expect(
      exportTransitionOccurrenceAt(root, transition, ['trimmed'], index, 'rev', 4_250_000),
    ).toBeUndefined();
    const cutOff = withClips(base, 'track-0', [
      makeCompositionClip('trimmed', 4_000_000, 200_000, 'child', 4_750_000),
    ]);
    expect(
      exportTransitionOccurrenceAt(
        cutOff,
        transition,
        ['trimmed'],
        indexExportOccurrences(flattenRootTimelineVideoClips(cutOff), 'rev'),
        'rev',
        4_100_000,
      ),
    ).toBeUndefined();
  });

  it('resolves ordinary root transitions with their original timing', () => {
    const root = withClips(emptySpikeProject(), 'track-0', [
      makeVideoClip('left', 0, 5_000_000),
      makeVideoClip('right', 5_000_000, 5_000_000),
    ]);
    const index = indexExportOccurrences(flattenRootTimelineVideoClips(root), undefined);
    expect(
      exportTransitionOccurrenceAt(root, transition, [], index, undefined, 4_750_000),
    ).toMatchObject({ parentPath: [], rightStartUs: 5_000_000 });
    expect(
      exportTransitionOccurrenceAt(root, transition, [], index, undefined, 4_499_999),
    ).toBeUndefined();
  });
});

describe('reverse transition into a masked child', () => {
  const childDurationUs = 6_000_000;
  const maskDurationUs = 3_000_000;
  const maskId = 'short-mask';
  const base = emptySpikeProject({
    durationUs: 12_000_000,
    frameRate: { num: 30, den: 1 },
  });
  const child = {
    ...withClips(base, 'track-0', [
      makeVideoClip('left', 0, 4_000_000, { sourceInUs: 0 }),
      makeVideoClip('right', 4_000_000, 2_000_000, {
        sourceInUs: 2_499_999,
        reversed: true,
      }),
    ]).compositions.root!,
    id: 'transition-child',
    durationUs: childDurationUs,
  };
  const root = withClips(base, 'track-0', [
    makeCompositionClip('clipped-first', 0, 2_250_000, child.id, 3_750_000),
    makeCompositionClip('full-second', 6_000_000, childDurationUs, child.id),
  ]);
  const timeline = {
    ...root,
    compositions: { ...root.compositions, [child.id]: child },
  };
  const occurrences = indexExportOccurrences(flattenRootTimelineVideoClips(timeline), 'saved-a');
  const project = {
    ...INITIAL_EDITOR_PROJECT,
    transitions: [transition],
    pluginData: { [VIDEO_MASK_SOURCE_PLUGIN_KEY]: { right: maskId } },
  };
  const maskSource = readVideoMaskSourceMap(project);
  const pairAt = (parent: string, timeUs: number) =>
    exportTransitionOccurrenceAt(timeline, transition, [parent], occurrences, 'saved-a', timeUs);

  const windows = [
    {
      parent: 'clipped-first',
      first: 0,
      cut: 250_000,
      firstRight: 2_749_999,
      progress: 0.5,
    },
    {
      parent: 'full-second',
      first: 9_500_000,
      cut: 10_000_000,
      firstRight: 2_999_999,
      progress: 0,
    },
  ];
  it.each(windows)(
    'requests the correct mask sample and blend phase in $parent',
    ({ parent, first, cut, firstRight, progress }) => {
      expect(pairAt(parent, first - 1)).toBeUndefined();
      const pair = pairAt(parent, first)!;
      expect(pair.right.compositionPath).toEqual([parent, 'right']);
      expect(pair.left.compositionPath).toEqual([parent, 'left']);
      expect(pair.rightStartUs).toBe(cut);
      expect(maskSource[pair.right.id]).toBe(maskId);
      expect(sourceTimeForTransitionSample(pair.right, first, pair.transition)).toBe(firstRight);
      expect(sourceTimeForTransitionSample(pair.right, cut - 1, pair.transition)).toBe(2_500_000);
      expect(sourceTimeForTransitionSample(pair.right, cut, undefined)).toBe(2_499_999);
      expect(sourceTimeForTransitionSample(pair.left, cut - 1, pair.transition)).toBe(3_999_999);
      expect(firstRight).toBeLessThan(maskDurationUs);
      expect(pairAt(parent, cut)).toBeUndefined();

      const frame = buildRenderFrameIR(timeline.rootCompositionId, first, 1080, 1920, [], {
        transitions: [pair.transition],
        clipTimes: new Map([[pair.right.id, { startUs: pair.rightStartUs }]]),
      });
      expect(frame.nodes).toMatchObject([
        {
          kind: 'transition',
          leftClipId: 'left',
          rightClipId: 'right',
          progress,
        },
      ]);
    },
  );

  it.each(windows)(
    'uses the same occurrence, samples and render timing in preview for $parent',
    ({ parent, first, cut, firstRight, progress }) => {
      expect(resolvePreviewTransition(project, timeline, first - 1)).toBeUndefined();
      const resolved = resolvePreviewTransition(project, timeline, first);
      expect(resolved).toMatchObject({
        transition,
        rightStartUs: cut,
        left: { compositionPath: [parent, 'left'] },
        right: { compositionPath: [parent, 'right'] },
      });
      if (resolved === undefined) throw new Error('Expected the projected preview transition');
      expect(maskSource[resolved.right.id]).toBe(maskId);
      expect(sourceTimeForTransitionSample(resolved.right, first, resolved.transition)).toBe(
        firstRight,
      );
      const last = resolvePreviewTransition(project, timeline, cut - 1);
      expect(last).toMatchObject({
        rightStartUs: cut,
        left: { compositionPath: [parent, 'left'] },
        right: { compositionPath: [parent, 'right'] },
      });
      if (last === undefined) throw new Error('Expected the last pre-cut transition sample');
      expect(sourceTimeForTransitionSample(last.right, cut - 1, last.transition)).toBe(2_500_000);
      expect(sourceTimeForTransitionSample(last.left, cut - 1, last.transition)).toBe(3_999_999);
      expect(sourceTimeForTransitionSample(last.right, cut, undefined)).toBe(2_499_999);

      const options = renderFrameOptions(project, timeline, first);
      expect(options.clipTimes?.get(transition.rightClipId)).toEqual({
        startUs: cut,
      });
      const frame = buildRenderFrameIR(timeline.rootCompositionId, first, 1080, 1920, [], options);
      expect(frame.nodes).toContainEqual(
        expect.objectContaining({
          kind: 'transition',
          leftClipId: 'left',
          rightClipId: 'right',
          progress,
        }),
      );

      expect(resolvePreviewTransition(project, timeline, cut)).toBeUndefined();
      const postCut = buildRenderFrameIR(
        timeline.rootCompositionId,
        cut,
        1080,
        1920,
        [],
        renderFrameOptions(project, timeline, cut),
      );
      expect(postCut.nodes.some((node) => node.kind === 'transition')).toBe(false);
    },
  );

  it('never pairs a clipped outgoing leaf with a partner in another parent occurrence', () => {
    const [clipped, full] = timeline.compositions.root!.tracks[0]!.clips;
    if (clipped?.kind !== 'composition' || full?.kind !== 'composition') {
      throw new Error('Expected two placements of the child');
    }
    const cutOff = withClips(timeline, 'track-0', [{ ...clipped, durationUs: 200_000 }, full]);
    expect(resolvePreviewTransition(project, cutOff, 0)).toBeUndefined();
    expect(resolvePreviewTransition(project, cutOff, 9_500_000)?.right.compositionPath).toEqual([
      'full-second',
      'right',
    ]);
    const wrongTrack = {
      ...project,
      transitions: [{ ...transition, trackId: 'track-1' }],
    };
    expect(resolvePreviewTransition(wrongTrack, timeline, 9_500_000)).toBeUndefined();
  });

  it('suppresses missing partners, hidden occurrences and the gap between placements', () => {
    expect(resolvePreviewTransition(project, timeline, 0, new Set(['left']))).toBeUndefined();
    expect(
      resolvePreviewTransition(project, timeline, 9_500_000, new Set(['right'])),
    ).toBeUndefined();
    expect(resolvePreviewTransition(project, timeline, 3_000_000)).toBeUndefined();

    const [clipped, full] = timeline.compositions.root!.tracks[0]!.clips;
    if (clipped === undefined || full === undefined) throw new Error('Expected two placements');
    const splitTracks = withClips(withClips(timeline, 'track-0', [full]), 'track-1', [clipped]);
    const splitRoot = splitTracks.compositions.root!;
    const hidden = {
      ...splitTracks,
      compositions: {
        ...splitTracks.compositions,
        root: {
          ...splitRoot,
          tracks: splitRoot.tracks.map((track) =>
            track.id === 'track-1' ? { ...track, enabled: false } : track,
          ),
        },
      },
    };
    expect(resolvePreviewTransition(project, hidden, 0)).toBeUndefined();
    expect(resolvePreviewTransition(project, hidden, 9_500_000)?.left.compositionPath).toEqual([
      'full-second',
      'left',
    ]);
  });

  it('refuses this simultaneous saved graph at the legacy editor export admission check', () => {
    expect(() => assertLegacyExportOccurrencesUnambiguous(occurrences)).toThrow(
      /Reused nested clips cannot yet be exported/u,
    );
  });
});
