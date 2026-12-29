import { describe, expect, it } from 'vitest';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import {
  buildActiveTimelineRenderPlan,
  createActiveTimelineRenderPlanIndex,
  queryActiveTimelineRenderPlan,
} from './active-timeline-render-plan.js';

function makeMultiTrackV1Project(
  clipCount: number,
  trackCount: number,
  soloTrackIndex?: number,
): JoyProjectV1 {
  const tracks = [];
  const deckRows = [];
  const clipsPerTrack = Math.ceil(clipCount / trackCount);
  let clipIdNum = 0;

  for (let t = 0; t < trackCount; t += 1) {
    const trackId = `track-${t}`;
    const isAudio = t === trackCount - 1;
    const isDisabled = t === trackCount - 2;
    const clips = [];
    for (let c = 0; c < clipsPerTrack && clipIdNum < clipCount; c += 1) {
      const startUs = c * 1_000_000 + t * 100_000;
      const durationUs = c % 4 === 0 ? 2_500_000 : 800_000;
      clips.push({
        id: `clip-${clipIdNum}`,
        kind: 'video' as const,
        assetId: `asset-${clipIdNum % 12}`,
        startUs,
        durationUs,
        sourceInUs: 0,
      });
      clipIdNum += 1;
    }
    tracks.push({
      id: trackId,
      name: `Track ${t}`,
      kind: isAudio ? ('audio' as const) : ('video' as const),
      family: isAudio ? ('audio' as const) : ('visual' as const),
      order: trackCount - 1 - t, // non-monotonic order to test zIndex sorting
      enabled: !isDisabled,
      solo: false,
      clips,
    });
    deckRows.push({
      compositionId: 'comp-main',
      trackId,
      family: isAudio ? ('audio' as const) : ('visual' as const),
      solo: soloTrackIndex === t,
      muted: false,
      locked: false,
    });
  }

  return {
    schemaVersion: 1,
    projectId: 'proj-parity',
    name: 'Parity',
    rootCompositionId: 'comp-main',
    assets: {},
    visualObjects: {},
    pluginData: {},
    timelineTrackDeck: { rows: deckRows },
    compositions: {
      'comp-main': {
        id: 'comp-main',
        name: 'Main',
        width: 1920,
        height: 1080,
        frameRate: { num: 30, den: 1 },
        durationUs: 60_000_000,
        tracks,
      },
      'comp-child': {
        id: 'comp-child',
        name: 'Child',
        width: 1920,
        height: 1080,
        frameRate: { num: 30, den: 1 },
        durationUs: 10_000_000,
        tracks: [
          {
            id: 'child-track',
            name: 'Child Track',
            kind: 'video',
            family: 'visual',
            order: 0,
            enabled: true,
            clips: [
              {
                id: 'child-clip',
                kind: 'video',
                assetId: 'asset-child',
                startUs: 0,
                durationUs: 10_000_000,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
  } as unknown as JoyProjectV1;
}

describe('createActiveTimelineRenderPlanIndex & queryActiveTimelineRenderPlan parity (H-R6)', () => {
  it('matches buildActiveTimelineRenderPlan identically across 300+ clips, 12 tracks, overlaps, boundaries, and solo overrides', () => {
    for (const soloTrack of [undefined, 2]) {
      const project = makeMultiTrackV1Project(320, 12, soloTrack);
      const index = createActiveTimelineRenderPlanIndex(project);
      expect(index.project).toBe(project);

      const sampleTimes = [
        -100, 0, 100_000, 799_999, 800_000, 1_000_000, 2_500_000, 5_123_456, 12_345_678, 24_000_000,
        99_000_000,
      ];
      for (const timeUs of sampleTimes) {
        const expected = buildActiveTimelineRenderPlan(project, timeUs);
        const actual = queryActiveTimelineRenderPlan(index, timeUs);
        expect(actual).toEqual(expected);
      }
    }
  });

  it('matches buildActiveTimelineRenderPlan identically for legacy schema-0 projects', () => {
    const project = {
      schemaVersion: 0,
      projectId: 'legacy-proj',
      name: 'Legacy',
      rootCompositionId: 'main',
      assets: {},
      compositions: {
        main: {
          id: 'main',
          name: 'Main',
          width: 1920,
          height: 1080,
          frameRate: { num: 30, den: 1 },
          durationUs: 10_000_000,
          tracks: [
            {
              id: 't1',
              name: 'T1',
              kind: 'video',
              order: 1,
              enabled: true,
              clips: [
                {
                  id: 'c1',
                  kind: 'video',
                  assetId: 'a1',
                  startUs: 0,
                  durationUs: 3_000_000,
                  sourceInUs: 0,
                },
                {
                  id: 'c2',
                  kind: 'video',
                  assetId: 'a2',
                  startUs: 2_000_000,
                  durationUs: 4_000_000,
                  sourceInUs: 0,
                },
              ],
            },
            {
              id: 't0',
              name: 'T0',
              kind: 'video',
              order: 0,
              enabled: true,
              clips: [
                {
                  id: 'c0',
                  kind: 'video',
                  assetId: 'a0',
                  startUs: 1_000_000,
                  durationUs: 5_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    } as unknown as SpikeProject;

    const options = { objectIdByClipId: { c1: 'obj-1', c2: 'obj-2' } };
    const index = createActiveTimelineRenderPlanIndex(project, options);
    for (const timeUs of [0, 1_000_000, 2_500_000, 3_000_000, 5_999_999, 6_000_000]) {
      expect(queryActiveTimelineRenderPlan(index, timeUs)).toEqual(
        buildActiveTimelineRenderPlan(project, timeUs, options),
      );
    }
  });

  it('preserves deterministic source order when multiple tracks share the same order and withinTrackOrder', () => {
    const project = {
      schemaVersion: 1,
      projectId: 'tie-break-proj',
      name: 'Tie Break',
      rootCompositionId: 'comp-main',
      assets: {},
      visualObjects: {},
      pluginData: {},
      compositions: {
        'comp-main': {
          id: 'comp-main',
          name: 'Main',
          width: 1920,
          height: 1080,
          frameRate: { num: 30, den: 1 },
          durationUs: 5_000_000,
          tracks: [
            {
              id: 'track-a',
              name: 'Track A',
              kind: 'video',
              family: 'visual',
              order: 0,
              enabled: true,
              clips: [
                {
                  id: 'clip-a',
                  kind: 'video',
                  assetId: 'asset-a',
                  startUs: 0,
                  durationUs: 5_000_000,
                  sourceInUs: 0,
                },
              ],
            },
            {
              id: 'track-b',
              name: 'Track B',
              kind: 'video',
              family: 'visual',
              order: 0,
              enabled: true,
              clips: [
                {
                  id: 'clip-b',
                  kind: 'video',
                  assetId: 'asset-b',
                  startUs: 0,
                  durationUs: 5_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    } as unknown as JoyProjectV1;

    const expected = buildActiveTimelineRenderPlan(project, 1_000_000);
    const index = createActiveTimelineRenderPlanIndex(project);
    const actual = queryActiveTimelineRenderPlan(index, 1_000_000);
    expect(actual).toEqual(expected);
    expect(actual.items.map((item) => item.id)).toEqual(['clip-a', 'clip-b']);
  });
});
