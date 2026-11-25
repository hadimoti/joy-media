import { describe, expect, it } from 'vitest';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import {
  flattenRootTimelineVideoClips,
  rootTimelineVideoClipAt,
  timelineClipOccurrencesAt,
  withFlattenedRootTimeline,
} from './timeline-nested-playback.js';
import { playbackStartAtOrAfter, playbackTargetAfterClip } from './timeline-playback.js';

describe('nested timeline playback projection', () => {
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
