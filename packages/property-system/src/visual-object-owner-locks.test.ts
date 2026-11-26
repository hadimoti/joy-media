import {
  createEmptyEditorProject,
  normalizeUniversalTimeline,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import { describe, expect, it } from 'vitest';
import {
  assertVisualObjectOwnerLocks,
  visualObjectOwnerTracks,
  VisualObjectOwnerLockError,
  type VisualObjectOwnerDocuments,
} from './visual-object-owner-locks.js';

const objectId = 'shared-object';
const transform = {
  x: 0,
  y: 0,
  scaleX: 1,
  scaleY: 1,
  rotationDeg: 0,
  opacity: 1,
  crop: { left: 0, top: 0, right: 0, bottom: 0 },
};
function fixture(route: 'universal' | 'mapped' = 'universal'): {
  visual: JoyProjectV1;
  timeline: SpikeProject;
} {
  const base = createEmptyEditorProject({
    projectId: 'all-owner-locks',
    title: 'All owner locks',
    width: 320,
    height: 240,
    fps: 30,
    now: '2026-11-26T00:00:00.000Z',
  });
  const clip = {
    id: 'mapped-clip',
    kind: 'video' as const,
    assetId: 'image',
    startUs: 0,
    durationUs: 1_000_000,
    sourceInUs: 0,
  };
  const tracks = ['selected', 'other-owner', 'unrelated'].map((id, order) => ({
    id,
    kind: 'video' as const,
    family: 'visual' as const,
    name: id,
    order,
    enabled: true,
    locked: id === 'unrelated',
    clips: route === 'mapped' && id === 'other-owner' ? [clip] : [],
  }));
  const items = ['selected', ...(route === 'universal' ? ['other-owner'] : [])].map((trackId) => ({
    id: `use-${trackId}`,
    compositionId: 'root',
    trackId,
    elementKind: 'text' as const,
    startUs: 0,
    durationUs: 1_000_000,
    source: { kind: 'object' as const, id: objectId },
    withinTrackOrder: 0,
  }));
  return {
    timeline: {
      ...base.timeline,
      compositions: {
        ...base.timeline.compositions,
        root: {
          ...base.timeline.compositions.root!,
          tracks,
        },
      },
    },
    visual: {
      ...base.visual,
      assets: { image: { id: 'image', kind: 'image', displayName: 'image' } },
      visualObjects: {
        [objectId]: { id: objectId, kind: 'text', text: 'Shared', transform },
        unrelated: { id: 'unrelated', kind: 'text', text: 'Other', transform },
      },
      compositions: {
        ...base.visual.compositions,
        root: { ...base.visual.compositions.root!, tracks },
      },
      universalTimeline: { schemaVersion: 1, items },
      pluginData: {
        ...base.visual.pluginData,
        ...(route === 'mapped' ? { 'joy.clipObjects': { 'mapped-clip': objectId } } : {}),
      },
    },
  };
}
function lock(
  documents: ReturnType<typeof fixture>,
  surface: 'classic' | 'creative' | 'deck',
  trackId: string,
): ReturnType<typeof fixture> {
  if (surface === 'classic')
    return {
      ...documents,
      timeline: {
        ...documents.timeline,
        compositions: {
          ...documents.timeline.compositions,
          root: {
            ...documents.timeline.compositions.root!,
            tracks: documents.timeline.compositions.root!.tracks.map((track) =>
              track.id === trackId ? { ...track, locked: true } : track,
            ),
          },
        },
      },
    };
  if (surface === 'creative')
    return {
      ...documents,
      visual: {
        ...documents.visual,
        compositions: {
          ...documents.visual.compositions,
          root: {
            ...documents.visual.compositions.root!,
            tracks: documents.visual.compositions.root!.tracks.map((track) =>
              track.id === trackId ? { ...track, locked: true } : track,
            ),
          },
        },
      },
    };
  return {
    ...documents,
    visual: {
      ...documents.visual,
      timelineTrackDeck: {
        schemaVersion: 1,
        rows: [
          {
            compositionId: 'root',
            trackId,
            family: 'visual',
            name: trackId,
            order: 0,
            enabled: true,
            locked: true,
          },
        ],
      },
    },
  };
}
function refused(documents: VisualObjectOwnerDocuments, target = objectId, code = 'locked') {
  const before = JSON.stringify(documents);
  expect(() => assertVisualObjectOwnerLocks(documents, target)).toThrowError(
    VisualObjectOwnerLockError,
  );
  try {
    assertVisualObjectOwnerLocks(documents, target);
  } catch (error) {
    expect(error).toMatchObject({ code });
  }
  expect(JSON.stringify(documents)).toBe(before);
}

describe('live locks on every visual object owner', () => {
  it.each(['universal', 'mapped'] as const)(
    'collects all %s owners once and ignores unrelated locked rows',
    (route) => {
      const documents = fixture(route);
      const before = JSON.stringify(documents);
      expect(visualObjectOwnerTracks(documents, objectId)).toEqual([
        { compositionId: 'root', trackId: 'selected' },
        { compositionId: 'root', trackId: 'other-owner' },
      ]);
      expect(() => assertVisualObjectOwnerLocks(documents, objectId)).not.toThrow();
      expect(JSON.stringify(documents)).toBe(before);
    },
  );

  it.each(
    (['universal', 'mapped'] as const).flatMap((route) =>
      (['classic', 'creative', 'deck'] as const).flatMap((surface) =>
        (['selected', 'other-owner'] as const).map((trackId) => ({ route, surface, trackId })),
      ),
    ),
  )('refuses $route ownership locked in $surface on $trackId', ({ route, surface, trackId }) => {
    const documents = fixture(route);
    expect(() => assertVisualObjectOwnerLocks(documents, objectId)).not.toThrow();
    refused(lock(documents, surface, trackId));
    expect(() => assertVisualObjectOwnerLocks(documents, objectId)).not.toThrow();
  });

  it.each(['creative', 'deck'] as const)(
    'keeps %s lock enforcement in project-only embeddings',
    (surface) => {
      const documents = lock(fixture('mapped'), surface, 'other-owner');
      refused({ visual: documents.visual });
    },
  );

  it('checks every duplicate mapped clip use instead of trusting only the first unlocked match', () => {
    const documents = fixture('mapped');
    const root = documents.timeline.compositions.root!;
    const mapped = root.tracks.find((track) => track.id === 'other-owner')!.clips[0]!;
    const duplicate: VisualObjectOwnerDocuments = {
      ...documents,
      timeline: {
        ...documents.timeline,
        compositions: {
          ...documents.timeline.compositions,
          root: {
            ...root,
            tracks: [
              ...root.tracks,
              {
                id: 'last-owner',
                kind: 'video',
                family: 'visual',
                name: 'Last owner',
                order: 3,
                enabled: true,
                locked: true,
                clips: [mapped],
              },
            ],
          },
        },
      },
    };
    expect(visualObjectOwnerTracks(duplicate, objectId)).toContainEqual({
      compositionId: 'root',
      trackId: 'last-owner',
    });
    refused(duplicate);
  });

  it('retains valid nested and parented Desktop authoring while checking that nested owner lock', () => {
    const documents = fixture();
    const root = documents.visual.compositions.root!;
    const timelineRoot = documents.timeline.compositions.root!;
    const nested = {
      ...documents,
      visual: {
        ...documents.visual,
        visualObjects: {
          ...documents.visual.visualObjects,
          parent: { id: 'parent', kind: 'null' as const, transform },
          [objectId]: { ...documents.visual.visualObjects[objectId]!, parentId: 'parent' },
        },
        compositions: { ...documents.visual.compositions, nested: { ...root, id: 'nested' } },
        universalTimeline: {
          ...normalizeUniversalTimeline(documents.visual).document,
          items: normalizeUniversalTimeline(documents.visual).document.items.map((item) => ({
            ...item,
            compositionId: 'nested',
          })),
        },
      },
      timeline: {
        ...documents.timeline,
        compositions: {
          ...documents.timeline.compositions,
          nested: { ...timelineRoot, id: 'nested' },
        },
      },
    };
    expect(() => assertVisualObjectOwnerLocks(nested, objectId)).not.toThrow();
    refused({
      ...nested,
      visual: {
        ...nested.visual,
        timelineTrackDeck: {
          schemaVersion: 1,
          rows: [
            {
              compositionId: 'nested',
              trackId: 'other-owner',
              family: 'visual',
              name: 'Nested',
              order: 1,
              enabled: true,
              locked: true,
            },
          ],
        },
      },
    });
  });

  it('checks universal controller uses without imposing the CLI rendered-kind policy', () => {
    const documents = fixture();
    const controller = {
      ...documents,
      visual: {
        ...documents.visual,
        visualObjects: {
          ...documents.visual.visualObjects,
          [objectId]: {
            id: objectId,
            kind: 'null' as const,
            transform,
          },
        },
        universalTimeline: {
          ...normalizeUniversalTimeline(documents.visual).document,
          items: normalizeUniversalTimeline(documents.visual).document.items.map((item) => ({
            ...item,
            source: { kind: 'controller' as const, id: objectId },
          })),
        },
      },
    };
    expect(() => assertVisualObjectOwnerLocks(controller, objectId)).not.toThrow();
    refused(lock(controller, 'classic', 'other-owner'));
  });

  it('allows a valid unowned Desktop object, but refuses an explicit object lock or a missing target', () => {
    const documents = fixture();
    expect(() => assertVisualObjectOwnerLocks(documents, 'unrelated')).not.toThrow();
    const object = documents.visual.visualObjects[objectId]!;
    const lockedObject = { ...object, locked: true };
    refused({
      ...documents,
      visual: {
        ...documents.visual,
        visualObjects: {
          ...documents.visual.visualObjects,
          [objectId]: lockedObject,
        },
      },
    });
    refused(documents, 'missing', 'target-missing');
    refused(
      {
        ...documents,
        visual: {
          ...documents.visual,
          visualObjects: {
            ...documents.visual.visualObjects,
            [objectId]: { ...object, id: 'different' },
          },
        },
      },
      objectId,
      'target-missing',
    );
  });
});
