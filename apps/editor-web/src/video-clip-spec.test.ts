import { describe, expect, it } from 'vitest';
import type { JoyProjectV1, SpikeProject, VideoClip } from '@joy-media/project-schema';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { compareVideoClipTrackOrder, videoClipSpecAt } from './video-clip-spec.js';

function makeProjectAndTimeline(
  tracks: SpikeProject['compositions'][string]['tracks'],
  extraCompositions: SpikeProject['compositions'] = {},
): { project: JoyProjectV1; timeline: SpikeProject } {
  const timeline: SpikeProject = {
    schemaVersion: 0,
    id: 'test-timeline',
    rootCompositionId: 'root',
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width: 1920,
        height: 1080,
        frameRate: { num: 30, den: 1 },
        durationUs: 10_000_000,
        tracks,
      },
      ...extraCompositions,
    },
  };
  const project: JoyProjectV1 = {
    ...INITIAL_EDITOR_PROJECT,
    id: 'test-project',
    rootCompositionId: 'root',
  };
  return { project, timeline };
}

describe('videoClipSpecAt track zIndex ordering', () => {
  it('assigns strictly higher zIndex to higher visual tracks regardless of clip UUID sort order', () => {
    const clipOnV1: VideoClip = {
      id: 'clip-z-lower-track',
      kind: 'video',
      assetId: 'asset-a',
      startUs: 0,
      durationUs: 6_000_000,
      sourceInUs: 0,
    };
    const clipOnV2: VideoClip = {
      id: 'clip-a-upper-track',
      kind: 'video',
      assetId: 'asset-b',
      startUs: 0,
      durationUs: 4_000_000,
      sourceInUs: 0,
    };
    const { project, timeline } = makeProjectAndTimeline([
      {
        id: 'track-0',
        kind: 'video',
        family: 'visual',
        name: 'Visual 1',
        order: 1,
        enabled: true,
        clips: [clipOnV1],
      },
      {
        id: 'track-1',
        kind: 'video',
        family: 'audio',
        name: 'Audio 1',
        order: 0,
        enabled: true,
        clips: [],
      },
      {
        id: 'V1',
        kind: 'video',
        family: 'visual',
        name: 'Visual 2',
        order: 2,
        enabled: true,
        clips: [clipOnV2],
      },
    ]);

    const specV1 = videoClipSpecAt(project, timeline, clipOnV1, 1_000_000, 1080);
    const specV2 = videoClipSpecAt(project, timeline, clipOnV2, 1_000_000, 1080);

    expect(specV2.zIndex).toBeGreaterThan(specV1.zIndex);
    expect(specV1.zIndex).toBeGreaterThan(-1);
    expect(specV2.zIndex).toBeLessThanOrEqual(0);
    // Program Monitor descending sort places V2 before V1 regardless of UUID order.
    expect(
      [clipOnV1, clipOnV2].sort((l, r) => compareVideoClipTrackOrder(timeline, r, l))[0]?.id,
    ).toBe(clipOnV2.id);
  });

  it('orders overlapping child tracks inside a nested compound and supports negative track orders', () => {
    const childLower: VideoClip = {
      id: 'child-z-lower',
      kind: 'video',
      assetId: 'asset-a',
      startUs: 0,
      durationUs: 5_000_000,
      sourceInUs: 0,
    };
    const childUpper: VideoClip = {
      id: 'child-a-upper',
      kind: 'video',
      assetId: 'asset-b',
      startUs: 0,
      durationUs: 5_000_000,
      sourceInUs: 0,
    };
    const rootTop: VideoClip = {
      id: 'root-top-video',
      kind: 'video',
      assetId: 'asset-c',
      startUs: 0,
      durationUs: 5_000_000,
      sourceInUs: 0,
    };
    const { project, timeline } = makeProjectAndTimeline(
      [
        {
          id: 'root-v1',
          kind: 'video',
          family: 'visual',
          name: 'Visual 1',
          order: -5,
          enabled: true,
          clips: [
            {
              id: 'compound-clip-1',
              kind: 'composition',
              compositionId: 'child-comp',
              startUs: 0,
              durationUs: 5_000_000,
              childOffsetUs: 0,
            },
          ],
        },
        {
          id: 'root-v2',
          kind: 'video',
          family: 'visual',
          name: 'Visual 2',
          order: -2,
          enabled: true,
          clips: [rootTop],
        },
      ],
      {
        'child-comp': {
          id: 'child-comp',
          name: 'Child Compound',
          width: 1920,
          height: 1080,
          frameRate: { num: 30, den: 1 },
          durationUs: 5_000_000,
          tracks: [
            {
              id: 'child-v1',
              kind: 'video',
              family: 'visual',
              name: 'Child V1',
              order: 1,
              enabled: true,
              clips: [childLower],
            },
            {
              id: 'child-v2',
              kind: 'video',
              family: 'visual',
              name: 'Child V2',
              order: 2,
              enabled: true,
              clips: [childUpper],
            },
          ],
        },
      },
    );

    const projectedLower = {
      ...childLower,
      compositionPath: ['compound-clip-1', childLower.id],
      sourceTrack: { compositionId: 'child-comp', trackId: 'child-v1' },
    };
    const projectedUpper = {
      ...childUpper,
      compositionPath: ['compound-clip-1', childUpper.id],
      sourceTrack: { compositionId: 'child-comp', trackId: 'child-v2' },
    };
    const projectedRootTop = {
      ...rootTop,
      compositionPath: [rootTop.id],
      sourceTrack: { compositionId: 'root', trackId: 'root-v2' },
    };

    const specLower = videoClipSpecAt(project, timeline, projectedLower, 1_000_000, 1080);
    const specUpper = videoClipSpecAt(project, timeline, projectedUpper, 1_000_000, 1080);
    const specRootTop = videoClipSpecAt(project, timeline, projectedRootTop, 1_000_000, 1080);

    expect(specLower.zIndex).toBeGreaterThan(-1);
    expect(specUpper.zIndex).toBeGreaterThan(specLower.zIndex);
    expect(specRootTop.zIndex).toBeGreaterThan(specUpper.zIndex);
    expect(specRootTop.zIndex).toBeLessThanOrEqual(0);
    expect(compareVideoClipTrackOrder(timeline, projectedUpper, projectedLower)).toBeGreaterThan(0);
    expect(compareVideoClipTrackOrder(timeline, projectedRootTop, projectedUpper)).toBeGreaterThan(
      0,
    );
  });

  it('keeps single-visual-track video clips at zIndex 0', () => {
    const onlyClip: VideoClip = {
      id: 'clip-only',
      kind: 'video',
      assetId: 'asset-a',
      startUs: 0,
      durationUs: 5_000_000,
      sourceInUs: 0,
    };
    const { project, timeline } = makeProjectAndTimeline([
      {
        id: 'track-0',
        kind: 'video',
        family: 'visual',
        name: 'Visual 1',
        order: 1,
        enabled: true,
        clips: [onlyClip],
      },
    ]);

    const spec = videoClipSpecAt(project, timeline, onlyClip, 1_000_000, 1080);
    expect(spec.zIndex).toBe(0);
  });
});
