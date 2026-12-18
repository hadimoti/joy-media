import { describe, expect, it } from 'vitest';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import { sourceTimeAtVideoClipTime, validateSpikeProject } from '@joy-media/project-schema';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import {
  flattenRootTimelineVideoClips,
  flattenRootTimelineVideoClipsForFrameSampling,
  rootTimelineVideoClipAt,
  timelineClipOccurrencesAt,
  withFlattenedRootTimeline,
} from './timeline-nested-playback.js';
import { sampleTimelineMediaSource } from './timeline-media.js';
import { mapRemappedWaveformPeaks } from './timeline-waveform.js';
import { playbackStartAtOrAfter, playbackTargetAfterClip } from './timeline-playback.js';
import { collectTimelineSnapAnchors, snapTimelineTimeUs } from './timeline-snapping.js';
import { applyRecordedTransaction } from '@joy-media/commands';
import { frameIndexAtUs, frameStartUs, type SpikeProject } from '@joy-media/project-schema';
import {
  applyMulticamAngleSwitch,
  applyRationalClipRate,
  applyRationalFreezeFrame,
  multicamAngleAt,
  validateMulticamGroup,
} from '@joy-media/timeline-engine';

describe('nested timeline playback projection', () => {
  it('refuses a remapped leaf trimmed at both parent boundaries', () => {
    const leaf = makeVideoClip('remapped', 0, 10_000_000, {
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 1_000_000, interpolation: 'linear' },
          { timeUs: 5_000_000, sourceTimeUs: 4_000_000, interpolation: 'hold' },
          { timeUs: 10_000_000, sourceTimeUs: 8_000_000, interpolation: 'linear' },
        ],
      },
    });
    const base = emptySpikeProject({ durationUs: 10_000_000 });
    const childProject = withClips(
      {
        ...base,
        rootCompositionId: 'child',
        compositions: {
          child: { ...base.compositions.root!, id: 'child' },
        },
      },
      'track-0',
      [leaf],
    );
    const root = withClips(emptySpikeProject({ durationUs: 10_000_000 }), 'track-0', [
      makeCompositionClip('compound', 3_000_000, 4_000_000, 'child', 2_000_000),
    ]);
    const project = {
      ...root,
      compositions: { ...root.compositions, ...childProject.compositions },
    };
    const projected = flattenRootTimelineVideoClipsForFrameSampling(project)[0]!;
    const media = {
      assetId: projected.assetId,
      sourceInUs: projected.sourceInUs,
      durationUs: projected.durationUs,
      timeRemap: projected.timeRemap!,
      mappingClip: projected,
    };
    for (const local of [0, 1_000_000, 3_000_000, 3_999_999])
      expect(sampleTimelineMediaSource(media, local)).toBe(
        sourceTimeAtVideoClipTime(leaf, 2_000_000 + local),
      );
    const peaks = Array.from({ length: 100 }, (_, i) => ({ min: -i / 100, max: i / 100 }));
    const full = mapRemappedWaveformPeaks(peaks, 10_000_000, leaf.timeRemap!, 10_000_000, 10)!;
    const clipped = mapRemappedWaveformPeaks(
      peaks,
      10_000_000,
      leaf.timeRemap!,
      4_000_000,
      4,
      media,
    )!;
    expect(clipped).toEqual(full.slice(2, 6));
    expect(validateSpikeProject(project)).toEqual([]);
    expect(sourceTimeAtVideoClipTime(leaf, 2_000_000)).toBe(2_200_000);
    expect(() => flattenRootTimelineVideoClips(project)).toThrow(/clipped time remap.*remapped/i);
    expect(() => withFlattenedRootTimeline(project)).toThrow(/clipped time remap.*remapped/i);
  });

  it('refuses an end-trimmed remap with keyframes beyond the projected duration', () => {
    const base = emptySpikeProject({ durationUs: 10_000_000 });
    const child = withClips(
      {
        ...base,
        rootCompositionId: 'child',
        compositions: {
          child: { ...base.compositions.root!, id: 'child' },
        },
      },
      'track-0',
      [
        makeVideoClip('end-trim', 0, 10_000_000, {
          timeRemap: {
            version: 2,
            direction: 'reverse',
            keyframes: [
              { timeUs: 0, sourceTimeUs: 10_000_000, interpolation: 'linear' },
              { timeUs: 10_000_000, sourceTimeUs: 1_000_000, interpolation: 'linear' },
            ],
          },
        }),
      ],
    ).compositions.child!;
    const root = withClips(emptySpikeProject({ durationUs: 10_000_000 }), 'track-0', [
      makeCompositionClip('compound', 0, 4_000_000, 'child'),
    ]);
    const project = { ...root, compositions: { ...root.compositions, child } };
    expect(validateSpikeProject(project)).toEqual([]);
    expect(() => withFlattenedRootTimeline(project)).toThrow(/clipped time remap.*end-trim/i);
  });

  it('refuses a start-only trim even when the original remap fits the remaining duration', () => {
    const base = emptySpikeProject({ durationUs: 10_000_000 });
    const child = withClips(
      {
        ...base,
        rootCompositionId: 'child',
        compositions: { child: { ...base.compositions.root!, id: 'child' } },
      },
      'track-0',
      [
        makeVideoClip('start-trim', 0, 10_000_000, {
          timeRemap: {
            version: 2,
            direction: 'forward',
            keyframes: [
              { timeUs: 0, sourceTimeUs: 1_000_000, interpolation: 'linear' },
              { timeUs: 1_000_000, sourceTimeUs: 2_000_000, interpolation: 'hold' },
            ],
          },
        }),
      ],
    ).compositions.child!;
    const root = withClips(base, 'track-0', [
      makeCompositionClip('compound', 0, 8_000_000, 'child', 2_000_000),
    ]);
    const project = { ...root, compositions: { ...root.compositions, child } };
    expect(validateSpikeProject(project)).toEqual([]);
    expect(() => withFlattenedRootTimeline(project)).toThrow(/clipped time remap.*start-trim/i);
  });

  it('refuses an end trim even when all remap keyframes fit inside the projected duration', () => {
    const base = emptySpikeProject({ durationUs: 10_000_000 });
    const child = withClips(
      {
        ...base,
        rootCompositionId: 'child',
        compositions: {
          child: { ...base.compositions.root!, id: 'child' },
        },
      },
      'track-0',
      [
        makeVideoClip('end-after-keys', 0, 10_000_000, {
          timeRemap: {
            version: 2,
            direction: 'forward',
            keyframes: [
              { timeUs: 0, sourceTimeUs: 0, interpolation: 'hold' },
              { timeUs: 1_000_000, sourceTimeUs: 1_000_000, interpolation: 'hold' },
            ],
          },
        }),
      ],
    ).compositions.child!;
    const root = withClips(base, 'track-0', [
      makeCompositionClip('compound', 0, 8_000_000, 'child'),
    ]);
    expect(() =>
      flattenRootTimelineVideoClips({ ...root, compositions: { ...root.compositions, child } }),
    ).toThrow(/clipped time remap.*end-after-keys/i);
  });

  it.each([
    { playbackRate: 2, reversed: false },
    { playbackRate: 1, reversed: true },
    { playbackRate: 0, reversed: false },
  ])(
    'preserves ordinary clipped playback with $playbackRate rate and reverse=$reversed',
    (mode) => {
      const base = emptySpikeProject({
        durationUs: 10_000_000,
        frameRate: { num: 24000, den: 1001 },
      });
      const leaf = makeVideoClip('ordinary', 0, 10_000_000, { sourceInUs: 8_000_000, ...mode });
      const child = withClips(
        {
          ...base,
          rootCompositionId: 'child',
          compositions: { child: { ...base.compositions.root!, id: 'child' } },
        },
        'track-0',
        [leaf],
      ).compositions.child!;
      const root = withClips(base, 'track-0', [
        makeCompositionClip('compound', 3_000_000, 4_000_000, 'child', 2_000_000),
      ]);
      const project = { ...root, compositions: { ...root.compositions, child } };
      expect(validateSpikeProject(project)).toEqual([]);
      const playback = withFlattenedRootTimeline(project);
      expect(playback.compositions.root!.frameRate).toEqual({ num: 24000, den: 1001 });
      const projected = playback.compositions.root!.tracks[0]!.clips[0]!;
      if (projected.kind !== 'video') throw new Error('expected video');
      expect([projected.startUs, projected.durationUs]).toEqual([3_000_000, 4_000_000]);
      for (const elapsed of [0, 1_000_000, 3_999_999]) {
        expect(sourceTimeAtVideoClipTime(projected, 3_000_000 + elapsed)).toBe(
          sourceTimeAtVideoClipTime(leaf, 2_000_000 + elapsed),
        );
      }
    },
  );

  it('retains untrimmed remap samples and terminates nested cycles', () => {
    const base = emptySpikeProject({ durationUs: 10_000_000 });
    const leaf = makeVideoClip('reverse-remap', 0, 4_000_000, {
      timeRemap: {
        version: 2,
        direction: 'reverse',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 9_000_000, interpolation: 'linear' },
          { timeUs: 2_000_000, sourceTimeUs: 6_000_000, interpolation: 'hold' },
          { timeUs: 4_000_000, sourceTimeUs: 3_000_000, interpolation: 'linear' },
        ],
      },
    });
    const child = withClips(
      {
        ...base,
        rootCompositionId: 'child',
        compositions: {
          child: { ...base.compositions.root!, id: 'child' },
        },
      },
      'track-0',
      [leaf, makeCompositionClip('cycle', 5_000_000, 2_000_000, 'root')],
    ).compositions.child!;
    const root = withClips(base, 'track-0', [
      makeCompositionClip('compound', 1_000_000, 8_000_000, 'child'),
    ]);
    const project = { ...root, compositions: { ...root.compositions, child } };
    expect(validateSpikeProject(project).map((diagnostic) => diagnostic.code)).toContain(
      'PROJECT_SCHEMA_COMPOSITION_CYCLE',
    );
    const playback = withFlattenedRootTimeline(project);
    const projected = playback.compositions.root!.tracks[0]!.clips[0]!;
    expect(projected.kind).toBe('video');
    if (projected.kind !== 'video') throw new Error('expected video');
    expect(playback.compositions.root!.tracks[0]!.clips).toHaveLength(1);
    for (const time of [0, 1_000_000, 2_000_000, 3_999_999]) {
      expect(sourceTimeAtVideoClipTime(projected, time + 1_000_000)).toBe(
        sourceTimeAtVideoClipTime(leaf, time),
      );
    }
  });
  it('resolves equidistant marker snaps to the earlier boundary regardless of input order', () => {
    const options = { rawTimeUs: 1_001_000, snapping: true, frameUs: 33_367, toleranceUs: 1_000 };
    const markers = [{ timeUs: 1_002_000 }, { timeUs: 1_000_000 }];
    expect(
      snapTimelineTimeUs({ ...options, anchorsUs: markers.map((marker) => marker.timeUs) }),
    ).toBe(1_000_000);
    expect(
      snapTimelineTimeUs({
        ...options,
        anchorsUs: markers.map((marker) => marker.timeUs).reverse(),
      }),
    ).toBe(1_000_000);
    expect(
      snapTimelineTimeUs({ ...options, anchorsUs: collectTimelineSnapAnchors({ markers }) }),
    ).toBe(1_000_000);
    expect(
      snapTimelineTimeUs({ ...options, toleranceUs: 999, anchorsUs: [1_000_000, 1_002_000] }),
    ).toBe(1_001_010);
  });
  it('does not hide picture when a Classic audio row has a family-less Creative shim', () => {
    const timeline = withClips(
      withClips(emptySpikeProject({ trackCount: 2 }), 'track-0', [
        makeVideoClip('visible-picture', 0, 1_000_000),
      ]),
      'track-1',
      [makeVideoClip('solo-audio', 0, 1_000_000)],
    );
    const root = timeline.compositions.root!;
    const project = {
      ...timeline,
      compositions: {
        ...timeline.compositions,
        root: {
          ...root,
          tracks: [root.tracks[0]!, { ...root.tracks[1]!, family: 'audio' as const }],
        },
      },
    };
    const authority = {
      compositions: { root: { tracks: [{ id: 'track-1', kind: 'video', solo: true }] } },
    } as unknown as JoyProjectV1;
    const [picture] = flattenRootTimelineVideoClips(project, 'visual', authority);
    expect(picture?.id).toBe('visible-picture');
    expect(picture?.isTrackHidden).toBeUndefined();
  });

  it('starts and advances to visible video despite an audio bed and earlier excluded picture', () => {
    const visual = withClips(
      withClips(emptySpikeProject({ trackCount: 3, durationUs: 4_000_000 }), 'track-0', [
        makeVideoClip('excluded-at-start', 0, 1_000_000),
        makeVideoClip('excluded-at-boundary', 2_000_000, 1_000_000),
      ]),
      'track-1',
      [
        makeVideoClip('first-visible', 1_000_000, 1_000_000),
        makeVideoClip('later-visible', 3_000_000, 1_000_000),
      ],
    );
    const project = withClips(visual, 'track-2', [
      makeVideoClip('audio-bed', 0, 4_000_000, { assetId: 'music.wav' }),
    ]);
    const authority = {
      assets: { 'music.wav': { kind: 'audio' } },
      pluginData: {},
      timelineTrackDeck: {
        rows: [
          { compositionId: 'root', trackId: 'track-1', family: 'visual', solo: true },
          { compositionId: 'root', trackId: 'track-2', family: 'audio' },
        ],
      },
    } as unknown as JoyProjectV1;
    const playback = withFlattenedRootTimeline(project, authority);
    expect(playbackStartAtOrAfter(playback, 0)).toBe(1_000_000);
    expect(playbackTargetAfterClip(playback, 2_000_000)).toBe(3_000_000);
  });

  it('projects a compound child video into root time without mutating the authoring child', () => {
    const childBase = emptySpikeProject({ durationUs: 4_000_000 });
    const child = withClips(
      {
        ...childBase,
        id: 'child-project',
        rootCompositionId: 'child',
        compositions: {
          child: { ...childBase.compositions.root!, id: 'child' },
        },
      },
      'track-0',
      [makeVideoClip('child-video', 0, 4_000_000, { assetId: 'child.mp4', sourceInUs: 1_000_000 })],
    ).compositions.child!;
    const rootBase = emptySpikeProject({ durationUs: 12_000_000 });
    const root = withClips(rootBase, 'track-0', [
      makeVideoClip('intro', 0, 5_000_000),
      makeCompositionClip('compound', 5_000_000, 4_000_000, 'child'),
    ]);
    const project = { ...root, compositions: { ...root.compositions, child } };

    const leaves = flattenRootTimelineVideoClips(project);
    expect(leaves.map((clip) => [clip.id, clip.startUs, clip.durationUs, clip.sourceInUs])).toEqual(
      [
        ['intro', 0, 5_000_000, 5_000_000],
        ['child-video', 5_000_000, 4_000_000, 1_000_000],
      ],
    );
    expect(rootTimelineVideoClipAt(project, 6_500_000)?.id).toBe('child-video');
    expect(project.compositions.child!.tracks[0]!.clips[0]!.startUs).toBe(0);

    const playback = withFlattenedRootTimeline(project);
    expect(playback.compositions.root!.tracks[0]!.clips.map((clip) => clip.id)).toEqual([
      'intro',
      'child-video',
    ]);
  });

  it('clips a child leaf to a composition clip window and preserves the correct source frame', () => {
    const childBase = emptySpikeProject({ durationUs: 10_000_000 });
    const child = withClips(
      {
        ...childBase,
        id: 'child-project',
        rootCompositionId: 'child',
        compositions: { child: { ...childBase.compositions.root!, id: 'child' } },
      },
      'track-0',
      [makeVideoClip('child-video', 0, 10_000_000, { sourceInUs: 2_000_000 })],
    ).compositions.child!;
    const root = withClips(emptySpikeProject({ durationUs: 10_000_000 }), 'track-0', [
      makeCompositionClip('compound', 3_000_000, 4_000_000, 'child', 2_000_000),
    ]);
    const project = { ...root, compositions: { ...root.compositions, child } };

    const leaf = flattenRootTimelineVideoClips(project)[0]!;
    expect([leaf.startUs, leaf.durationUs, leaf.sourceInUs]).toEqual([
      3_000_000, 4_000_000, 4_000_000,
    ]);
  });

  it('carries track mute state per nested leaf when different compositions reuse a clip ID', () => {
    const childBase = emptySpikeProject({ durationUs: 2_000_000 });
    const childProject = withClips(
      {
        ...childBase,
        id: 'muted-child-project',
        rootCompositionId: 'muted-child',
        compositions: {
          'muted-child': { ...childBase.compositions.root!, id: 'muted-child' },
        },
      },
      'track-0',
      [makeVideoClip('shared-leaf', 0, 2_000_000)],
    );
    const mutedChild = childProject.compositions['muted-child']!;
    const audibleChild = {
      ...mutedChild,
      id: 'audible-child',
      tracks: mutedChild.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) => ({ ...clip, id: 'shared-leaf' })),
      })),
    };
    const rootBase = emptySpikeProject({ durationUs: 4_000_000 });
    const rootWithMutedCompound = withClips(rootBase, 'track-0', [
      makeCompositionClip('muted-compound', 0, 2_000_000, 'muted-child'),
    ]);
    const rootWithBothCompounds = {
      ...rootWithMutedCompound,
      compositions: {
        ...rootWithMutedCompound.compositions,
        root: {
          ...rootWithMutedCompound.compositions.root!,
          tracks: [
            {
              ...rootWithMutedCompound.compositions.root!.tracks[0]!,
              muted: true,
            },
            {
              ...rootWithMutedCompound.compositions.root!.tracks[0]!,
              id: 'track-audible',
              order: 1,
              muted: false,
              clips: [makeCompositionClip('audible-compound', 0, 2_000_000, 'audible-child')],
            },
          ],
        },
      },
    };
    const project = {
      ...rootWithBothCompounds,
      compositions: {
        ...rootWithBothCompounds.compositions,
        'muted-child': mutedChild,
        'audible-child': audibleChild,
      },
    };

    expect(
      flattenRootTimelineVideoClips(project).map((clip) => [
        clip.compositionPath[0],
        clip.isTrackMuted === true,
        clip.isTrackHidden === true,
      ]),
    ).toEqual([
      ['audible-compound', false, false],
      ['muted-compound', true, false],
    ]);
  });

  it('handles creative-only caption tracks with absent optional solo flags', () => {
    const timeline = withClips(emptySpikeProject({ durationUs: 1_000_000 }), 'track-0', [
      makeVideoClip('ordinary-picture', 0, 1_000_000),
    ]);
    const authority = {
      compositions: {
        root: {
          tracks: [
            {
              id: 'caption-track',
              kind: 'caption',
              name: 'Captions',
              order: 0,
              enabled: true,
              locked: false,
              clips: [],
            },
          ],
        },
      },
    } as unknown as JoyProjectV1;
    expect(
      flattenRootTimelineVideoClips(timeline, undefined, authority).map((clip) => clip.id),
    ).toEqual(['ordinary-picture']);
  });

  it('omits disabled video rows instead of extending render duration', () => {
    const timeline = withClips(emptySpikeProject({ durationUs: 7_000_000 }), 'track-0', [
      makeVideoClip('disabled-tail', 5_000_000, 2_000_000),
    ]);
    const project = {
      ...timeline,
      compositions: {
        ...timeline.compositions,
        root: {
          ...timeline.compositions.root!,
          tracks: timeline.compositions.root!.tracks.map((track) => ({ ...track, enabled: false })),
        },
      },
    };
    expect(flattenRootTimelineVideoClips(project)).toEqual([]);
  });

  it('resolves visibility by root-time placement when a nested leaf ID is reused', () => {
    const childBase = emptySpikeProject({ durationUs: 1_000_000 });
    const childProject = withClips(
      {
        ...childBase,
        id: 'child-project',
        rootCompositionId: 'child',
        compositions: { child: { ...childBase.compositions.root!, id: 'child' } },
      },
      'track-0',
      [makeVideoClip('shared-leaf', 0, 1_000_000)],
    );
    const child = childProject.compositions.child!;
    const rootBase = emptySpikeProject({ durationUs: 2_000_000 });
    const rootWithFirst = withClips(rootBase, 'track-0', [
      makeCompositionClip('first-placement', 0, 1_000_000, 'child'),
    ]);
    const root = {
      ...rootWithFirst.compositions.root!,
      tracks: [
        {
          ...rootWithFirst.compositions.root!.tracks[0]!,
          id: 'hidden-parent',
          order: 0,
          solo: false,
        },
        {
          ...rootWithFirst.compositions.root!.tracks[0]!,
          id: 'visible-parent',
          order: 1,
          solo: true,
          clips: [makeCompositionClip('second-placement', 1_000_000, 1_000_000, 'child')],
        },
      ],
    };
    const project = {
      ...rootBase,
      compositions: { ...rootBase.compositions, root, child },
    };

    const authority = {
      compositions: {
        child: {
          tracks: [
            {
              id: 'creative-only',
              kind: 'object',
              enabled: true,
              clips: [{ id: 'child-title', startUs: 0, durationUs: 1_000_000 }],
            },
          ],
        },
      },
      timelineTrackDeck: {
        schemaVersion: 1,
        rows: [
          {
            compositionId: 'root',
            trackId: 'hidden-parent',
            family: 'visual',
            name: 'Hidden',
            order: 0,
            enabled: true,
            locked: false,
            solo: false,
          },
          {
            compositionId: 'root',
            trackId: 'visible-parent',
            family: 'visual',
            name: 'Visible',
            order: 1,
            enabled: true,
            locked: false,
            solo: true,
          },
        ],
      },
    } as unknown as JoyProjectV1;
    const leaves = flattenRootTimelineVideoClips(project, undefined, authority);
    expect(leaves.map((clip) => [clip.id, clip.startUs, clip.isTrackHidden === true])).toEqual([
      ['shared-leaf', 0, true],
      ['shared-leaf', 1_000_000, false],
    ]);
    expect(
      timelineClipOccurrencesAt(project, 500_000, authority).visibleClipIds.has('shared-leaf'),
    ).toBe(false);
    expect(
      timelineClipOccurrencesAt(project, 1_500_000, authority).visibleClipIds.has('shared-leaf'),
    ).toBe(true);
    const hidden = timelineClipOccurrencesAt(project, 500_000, authority);
    expect(hidden.knownClipIds.has('child-title')).toBe(true);
    expect(hidden.visibleClipIds.has('child-title')).toBe(false);
    const visible = timelineClipOccurrencesAt(project, 1_500_000, authority);
    expect(visible.visibleClipIds.has('child-title')).toBe(true);
  });
});

describe('EDIT-01-T2 rational nested, multicam, speed and marker snapping', () => {
  const target = { compositionId: 'root', trackId: 'track-0' };
  for (const rate of [
    { num: 24000, den: 1001 },
    { num: 30000, den: 1001 },
    { num: 25, den: 1 },
  ]) {
    const { num, den } = rate;
    const frame = (n: number) => frameStartUs(n, rate);
    const onGrid = (timeUs: number) => frame(frameIndexAtUs(timeUs, rate)) === timeUs;
    const composition = (
      id: string,
      durationUs: number,
      clips: SpikeProject['compositions'][string]['tracks'][number]['clips'],
      locked = false,
    ) => ({
      id,
      name: id,
      width: 1920,
      height: 1080,
      frameRate: rate,
      durationUs,
      tracks: [
        {
          id: 'track-0',
          kind: 'video' as const,
          family: 'visual' as const,
          order: 0,
          enabled: true,
          ...(locked ? { locked: true } : {}),
          clips,
        },
      ],
    });
    const project = (compositions: SpikeProject['compositions']): SpikeProject => ({
      schemaVersion: 0,
      id: 'synthetic-edit01-t2',
      rootCompositionId: 'root',
      compositions,
    });
    const rootClips = (value: SpikeProject) =>
      Object.fromEntries(value.compositions.root!.tracks[0]!.clips.map((clip) => [clip.id, clip]));
    const assertUndoRedo = (
      before: SpikeProject,
      result: { project: SpikeProject; record: Parameters<typeof applyRecordedTransaction>[1] },
    ) => {
      const undone = applyRecordedTransaction(result.project, result.record, 'undo');
      expect(undone).toEqual(before);
      expect(applyRecordedTransaction(undone, result.record, 'redo')).toEqual(result.project);
      expect(validateSpikeProject(result.project)).toEqual([]);
      for (const clip of result.project.compositions.root!.tracks[0]!.clips) {
        expect(onGrid(clip.startUs) && onGrid(clip.startUs + clip.durationUs), clip.id).toBe(true);
      }
    };

    const angle = (id: string, durationUs = frame(300)) =>
      composition(id, durationUs, [
        {
          kind: 'video',
          id: `${id}-take`,
          assetId: `${id}-asset`,
          startUs: 0,
          durationUs,
          sourceInUs: 0,
        },
      ]);
    const multicam = (locked = false) =>
      project({
        root: composition(
          'root',
          frame(400),
          [
            {
              kind: 'composition',
              id: 'mc',
              compositionId: 'camA',
              startUs: frame(10),
              durationUs: frame(130) - frame(10),
              childOffsetUs: frame(20),
            },
          ],
          locked,
        ),
        camA: angle('camA'),
        camB: angle('camB'),
        camC: angle('camC'),
        camShort: angle('camShort', frame(200)),
      });
    const group = { id: 'interview', angleCompositionIds: ['camA', 'camB', 'camC'] };

    it(`switches multicam angles in sync on the ${num}/${den} grid`, () => {
      const before = multicam();
      expect(validateSpikeProject(before)).toEqual([]);
      expect(validateMulticamGroup(before, group)).toEqual([]);
      const cut = applyMulticamAngleSwitch(before, target, group, 'mc', 50, 'camB', 'mc-b');
      expect(cut.record.commands.map(({ type }) => type)).toEqual([
        'timeline.splitClip',
        'timeline.removeClip',
        'timeline.insertClip',
      ]);
      expect(rootClips(cut.project)).toMatchObject({
        mc: {
          compositionId: 'camA',
          startUs: frame(10),
          durationUs: frame(50) - frame(10),
          childOffsetUs: frame(20),
        },
        'mc-b': {
          compositionId: 'camB',
          startUs: frame(50),
          durationUs: frame(130) - frame(50),
          childOffsetUs: frame(20) + frame(50) - frame(10),
        },
      });
      assertUndoRedo(before, cut);
      const lastA = multicamAngleAt(cut.project, target, group, frame(50) - 1)!;
      const firstB = multicamAngleAt(cut.project, target, group, frame(50))!;
      expect(lastA.angleCompositionId).toBe('camA');
      expect(firstB).toEqual({
        clipId: 'mc-b',
        angleCompositionId: 'camB',
        childTimeUs: frame(20) + frame(50) - frame(10),
      });
      expect(firstB.childTimeUs - lastA.childTimeUs).toBe(1);

      const leaves = flattenRootTimelineVideoClips(cut.project);
      expect(
        leaves.map(({ id, assetId, startUs, durationUs }) => ({
          id,
          assetId,
          startUs,
          durationUs,
        })),
      ).toEqual([
        {
          id: 'camA-take',
          assetId: 'camA-asset',
          startUs: frame(10),
          durationUs: frame(50) - frame(10),
        },
        {
          id: 'camB-take',
          assetId: 'camB-asset',
          startUs: frame(50),
          durationUs: frame(130) - frame(50),
        },
      ]);
      expect(sourceTimeAtVideoClipTime(leaves[1]!, frame(50))).toBe(
        sourceTimeAtVideoClipTime(leaves[0]!, frame(50)),
      );

      const whole = applyMulticamAngleSwitch(
        cut.project,
        target,
        group,
        'mc-b',
        50,
        'camC',
        'unused',
      );
      expect(whole.record.commands.map(({ type }) => type)).toEqual([
        'timeline.removeClip',
        'timeline.insertClip',
      ]);
      expect(rootClips(whole.project)['mc-b']).toMatchObject({
        compositionId: 'camC',
        childOffsetUs: frame(20) + frame(50) - frame(10),
      });
      assertUndoRedo(cut.project, whole);
    });

    it(`refuses invalid multicam switches without mutating at ${num}/${den}`, () => {
      const before = multicam();
      const snapshot = structuredClone(before);
      expect(() => applyMulticamAngleSwitch(before, target, group, 'mc', 50, 'camA', 'x')).toThrow(
        /already shows/,
      );
      expect(() =>
        applyMulticamAngleSwitch(before, target, group, 'mc', 50, 'camShort', 'x'),
      ).toThrow(/not an angle/);
      expect(() => applyMulticamAngleSwitch(before, target, group, 'mc', 130, 'camB', 'x')).toThrow(
        /inside the clip/,
      );
      expect(() => applyMulticamAngleSwitch(before, target, group, 'mc', 50, 'camB', 'mc')).toThrow(
        /already exists/,
      );
      const mixed = { id: 'mixed', angleCompositionIds: ['camA', 'camShort'] };
      expect(validateMulticamGroup(before, mixed)).toEqual([
        'multicam angle "camShort" has a different duration',
      ]);
      expect(() =>
        applyMulticamAngleSwitch(before, target, mixed, 'mc', 50, 'camShort', 'x'),
      ).toThrow(/different duration/);
      const locked = multicam(true);
      expect(() => applyMulticamAngleSwitch(locked, target, group, 'mc', 50, 'camB', 'x')).toThrow(
        /locked/,
      );
      expect(before).toEqual(snapshot);
    });

    const speedProject = () =>
      project({
        root: composition('root', frame(400), [
          {
            kind: 'video',
            id: 'v',
            assetId: 'clip',
            startUs: 0,
            durationUs: frame(48),
            sourceInUs: frame(100),
          },
          {
            kind: 'video',
            id: 'n',
            assetId: 'next',
            startUs: frame(100),
            durationUs: frame(130) - frame(100),
            sourceInUs: 0,
          },
        ]),
      });

    it(`changes speed and freezes frames without leaving the ${num}/${den} grid`, () => {
      const before = speedProject();
      const fast = applyRationalClipRate(before, target, 'v', 2);
      const fastClip = rootClips(fast.project).v!;
      expect(fastClip).toMatchObject({ playbackRate: 2, sourceInUs: frame(100) });
      expect(fastClip.durationUs).toBeLessThanOrEqual(frame(48) / 2);
      expect(fastClip.durationUs).toBeGreaterThan(frame(48) / 2 - (frame(2) - frame(1)) - 1);
      assertUndoRedo(before, fast);
      const slow = applyRationalClipRate(before, target, 'v', 0.5);
      expect(rootClips(slow.project).v!.durationUs).toBeLessThanOrEqual(frame(96));
      assertUndoRedo(before, slow);

      const hold = applyRationalFreezeFrame(before, target, 'v', 12, 5, {
        freezeClipId: 'hold',
        rightClipId: 'v-tail',
      });
      expect(rootClips(hold.project)).toMatchObject({
        v: { startUs: 0, durationUs: frame(12), sourceInUs: frame(100) },
        hold: {
          startUs: frame(12),
          durationUs: frame(17) - frame(12),
          sourceInUs: frame(100) + frame(12),
          playbackRate: 0,
        },
        'v-tail': {
          startUs: frame(17),
          durationUs: frame(53) - frame(17),
          sourceInUs: frame(100) + frame(12),
        },
        n: { startUs: frame(105), durationUs: frame(135) - frame(105) },
      });
      assertUndoRedo(before, hold);

      const fastHold = applyRationalFreezeFrame(fast.project, target, 'v', 6, 3, {
        freezeClipId: 'hold',
        rightClipId: 'v-tail',
      });
      expect(rootClips(fastHold.project).hold).toMatchObject({
        sourceInUs: frame(100) + Math.round(frame(6) * 2),
        playbackRate: 0,
      });
      assertUndoRedo(fast.project, fastHold);

      expect(() => applyRationalClipRate(hold.project, target, 'hold', 2)).toThrow(/freeze/);
      expect(() =>
        applyRationalFreezeFrame(before, target, 'v', 0, 5, {
          freezeClipId: 'h',
          rightClipId: 't',
        }),
      ).toThrow(/strictly inside/);
      expect(() =>
        applyRationalFreezeFrame(before, target, 'v', 12, 0, {
          freezeClipId: 'h',
          rightClipId: 't',
        }),
      ).toThrow(/positive whole frame/);
      expect(() =>
        applyRationalFreezeFrame(before, target, 'v', 12, 5, {
          freezeClipId: 'n',
          rightClipId: 't',
        }),
      ).toThrow(/already exists/);
      expect(before).toEqual(speedProject());
    });

    it(`projects speed, reverse and freeze leaves through a compound frame-exactly at ${num}/${den}`, () => {
      const hold = applyRationalFreezeFrame(
        applyRationalClipRate(speedProject(), target, 'v', 2).project,
        target,
        'v',
        6,
        3,
        {
          freezeClipId: 'hold',
          rightClipId: 'v-tail',
        },
      ).project;
      const child = hold.compositions.root!;
      const reversedChild = {
        ...child,
        id: 'child',
        tracks: [
          {
            ...child.tracks[0]!,
            clips: child.tracks[0]!.clips.map((clip) =>
              clip.id === 'n' ? { ...clip, reversed: true, sourceInUs: frame(60) } : clip,
            ),
          },
        ],
      };
      const nested = project({
        root: composition('root', frame(600), [
          {
            kind: 'composition',
            id: 'compound',
            compositionId: 'child',
            startUs: frame(40),
            durationUs: frame(200),
            childOffsetUs: 0,
          },
        ]),
        child: reversedChild,
      });
      expect(validateSpikeProject(nested)).toEqual([]);
      const leaves = flattenRootTimelineVideoClips(nested);
      expect(leaves.map(({ id }) => id)).toEqual(['v', 'hold', 'v-tail', 'n']);
      for (const leaf of leaves) {
        const authored = reversedChild.tracks[0]!.clips.find((clip) => clip.id === leaf.id)!;
        if (authored.kind !== 'video') throw new Error('expected video leaf');
        for (let index = 0; index < 400; index++) {
          const childUs = frame(index);
          if (childUs < authored.startUs || childUs >= authored.startUs + authored.durationUs)
            continue;
          expect(sourceTimeAtVideoClipTime(leaf, frame(40) + childUs)).toBe(
            sourceTimeAtVideoClipTime(authored, childUs),
          );
        }
      }
      const holdLeaf = leaves.find(({ id }) => id === 'hold')!;
      expect(sourceTimeAtVideoClipTime(holdLeaf, holdLeaf.startUs + holdLeaf.durationUs - 1)).toBe(
        holdLeaf.sourceInUs,
      );
    });

    it(`snaps markers and free drags onto the ${num}/${den} grid deterministically`, () => {
      const markers = [{ timeUs: frame(30) + 7 }, { timeUs: frame(10) - 3 }, { timeUs: frame(20) }];
      const anchors = collectTimelineSnapAnchors({ markers });
      const reversedAnchors = collectTimelineSnapAnchors({ markers: [...markers].reverse() });
      expect(reversedAnchors).toEqual(anchors);
      const frameUs = (1_000_000 * den) / num;
      const snap = (rawTimeUs: number, anchorsUs = anchors) =>
        snapTimelineTimeUs({
          rawTimeUs,
          snapping: true,
          anchorsUs,
          frameUs,
          toleranceUs: frameUs,
          frameRate: rate,
        });
      expect(snap(frame(30) + 100)).toBe(frame(30));
      expect(snap(frame(10) - 400)).toBe(frame(10));
      const tie = (frame(20) + frame(21)) / 2;
      expect(snap(tie, [frame(20), frame(21)])).toBe(frame(20));
      expect(snap(tie, [frame(21), frame(20)])).toBe(frame(20));
      for (let raw = 0; raw < frame(120); raw += 997) {
        const snapped = snap(raw, []);
        expect(onGrid(snapped), `${raw}`).toBe(true);
        expect(Math.abs(snapped - raw)).toBeLessThanOrEqual(frameUs / 2 + 1);
        expect(snap(raw, [])).toBe(snapped);
      }
      expect(
        snapTimelineTimeUs({ rawTimeUs: 12_345.6, snapping: false, frameUs, frameRate: rate }),
      ).toBe(12_346);
    });
  }
});
