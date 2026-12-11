import { describe, expect, it } from 'vitest';
import type { ProjectHead } from '@joy-media/project-persistence/desktop';
import { createDefaultProject } from '../utils/project-loader.js';
import { compileTimelineRemove } from './edit-cmd.js';

const operation = {
  kind: 'timeline.removeClip' as const,
  compositionId: 'root',
  trackId: 'track-v1',
  clipId: 'first',
  ripple: true,
};

function fixture(): ProjectHead {
  const visual = createDefaultProject('Fixture', { id: 'fixture' });
  const first = {
    id: 'first',
    kind: 'video' as const,
    assetId: 'asset',
    startUs: 0,
    durationUs: 2_000_000,
    sourceInUs: 0,
  };
  const later = { ...first, id: 'later', startUs: 2_000_000 };
  const tracks = visual.compositions.root!.tracks.map((track) =>
    track.id === 'track-v1' ? { ...track, clips: [first, later] } : track,
  );
  const composition = { ...visual.compositions.root!, tracks };
  const timelineTracks = tracks.map((track) => ({
    id: track.id,
    kind: 'video' as const,
    ...(track.family === undefined ? {} : { family: track.family }),
    name: track.name,
    order: track.order,
    enabled: track.enabled,
    locked: track.locked,
    clips: track.id === 'track-v1' ? [first, later] : [],
  }));
  return {
    projectId: 'fixture',
    revision: 'revision',
    bundle: {
      timeline: {
        schemaVersion: 0,
        id: 'fixture',
        rootCompositionId: 'root',
        compositions: { root: { ...composition, tracks: timelineTracks } },
      },
      visual: {
        ...visual,
        compositions: { root: composition },
        assets: {
          asset: {
            id: 'asset',
            kind: 'video',
            displayName: 'Asset',
            descriptor: { mimeType: 'video/mp4', durationUs: 10_000_000 },
          },
        },
        universalTimeline: {
          schemaVersion: 1,
          items: [first, later].map((clip, index) => ({
            id: clip.id,
            compositionId: 'root',
            trackId: 'track-v1',
            elementKind: 'video' as const,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            source: { kind: 'asset' as const, id: 'asset' },
            sourceInUs: clip.sourceInUs,
            withinTrackOrder: index,
          })),
        },
      },
      lookInstances: { id: 'fixture', schemaVersion: 1, instances: {} },
      graph: { schemaVersion: 1, nodes: [], edges: [] },
      artifacts: { artifacts: {}, versions: {} },
    },
  };
}

describe('CLI ripple removal safety on saved project data', () => {
  it.each([
    'timeline locked',
    'visual locked',
    'deck locked',
    'timeline populated',
    'visual populated',
    'universal populated',
  ])('refuses %s without changing the head', (condition) => {
    const head = fixture();
    const timelineRoot = head.bundle.timeline.compositions.root!;
    const visualRoot = head.bundle.visual.compositions.root!;
    const extra = {
      id: 'other',
      kind: 'video' as const,
      assetId: 'asset',
      startUs: 0,
      durationUs: 1_000_000,
      sourceInUs: 0,
    };
    const modified: ProjectHead = {
      ...head,
      bundle: {
        ...head.bundle,
        timeline: {
          ...head.bundle.timeline,
          compositions: {
            root: {
              ...timelineRoot,
              tracks: timelineRoot.tracks.map((track) =>
                track.id === 'track-a1'
                  ? {
                      ...track,
                      locked: condition === 'timeline locked',
                      clips: condition === 'timeline populated' ? [extra] : [],
                    }
                  : track,
              ),
            },
          },
        },
        visual: {
          ...head.bundle.visual,
          compositions: {
            root: {
              ...visualRoot,
              tracks: visualRoot.tracks.map((track) =>
                track.id === 'track-a1'
                  ? {
                      ...track,
                      locked: condition === 'visual locked',
                      clips: condition === 'visual populated' ? [extra] : [],
                    }
                  : track,
              ),
            },
          },
          ...(condition === 'deck locked'
            ? {
                timelineTrackDeck: {
                  schemaVersion: 1 as const,
                  rows: [
                    {
                      compositionId: 'root',
                      trackId: 'track-a1',
                      family: 'audio' as const,
                      name: 'Audio',
                      order: 2,
                      enabled: true,
                      locked: true,
                    },
                  ],
                },
              }
            : {}),
          ...(condition === 'universal populated'
            ? {
                universalTimeline: {
                  ...head.bundle.visual.universalTimeline!,
                  items: [
                    ...head.bundle.visual.universalTimeline!.items,
                    {
                      id: 'other',
                      compositionId: 'root',
                      trackId: 'track-a1',
                      elementKind: 'audio' as const,
                      startUs: 0,
                      durationUs: 1_000_000,
                      source: { kind: 'asset' as const, id: 'asset' },
                      sourceInUs: 0,
                      withinTrackOrder: 0,
                    },
                  ],
                },
              }
            : {}),
        },
      },
    };
    const before = structuredClone(modified);
    expect(() => compileTimelineRemove(modified, operation)).toThrow(
      expect.objectContaining({ code: 'EDIT_RIPPLE_UNSAFE', exitCode: 2 }),
    );
    expect(modified).toEqual(before);
  });

  it('retains single-track ripple behavior with empty unlocked tracks', () => {
    const head = fixture();
    const before = structuredClone(head);
    const result = compileTimelineRemove(head, operation);
    expect(result.timeline.compositions.root!.tracks[0]!.clips).toEqual([
      expect.objectContaining({ id: 'later', startUs: 0 }),
    ]);
    expect(result.visual.compositions.root!.tracks[0]!.clips).toEqual([
      expect.objectContaining({ id: 'later', startUs: 0 }),
    ]);
    expect(head).toEqual(before);
  });

  it('keeps non-ripple removal available with a populated other track', () => {
    const head = fixture();
    const root = head.bundle.timeline.compositions.root!;
    const other = {
      id: 'other',
      kind: 'video' as const,
      assetId: 'asset',
      startUs: 0,
      durationUs: 1_000_000,
      sourceInUs: 0,
    };
    const modified: ProjectHead = {
      ...head,
      bundle: {
        ...head.bundle,
        timeline: {
          ...head.bundle.timeline,
          compositions: {
            root: {
              ...root,
              tracks: root.tracks.map((track) =>
                track.id === 'track-a1' ? { ...track, clips: [other] } : track,
              ),
            },
          },
        },
      },
    };
    const result = compileTimelineRemove(modified, { ...operation, ripple: false });
    expect(result.timeline.compositions.root!.tracks[0]!.clips).toEqual([
      expect.objectContaining({ id: 'later', startUs: 2_000_000 }),
    ]);
  });
});
