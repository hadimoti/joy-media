import { describe, expect, it } from 'vitest';
import { applyTransaction } from '@joy-media/commands';
import { buildCaptionLayerInsertion } from './caption-layer.js';
import { resolveObjectIdForSelection } from './sticker-bindings.js';
import { readTimelineElementKindMap } from './timeline-element-kind.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import { normalizeUniversalTimeline } from '@joy-media/project-schema';

describe('buildCaptionLayerInsertion', () => {
  it.each([1, 2] as const)(
    'retains v%i universal metadata and existing items without mutating inputs',
    (version) => {
      const { timeline, visual } = buildTimelineElementsShowcase();
      const existing = {
        id: 'existing-item',
        compositionId: 'root',
        trackId: 'existing-track',
        elementKind: 'caption' as const,
        startUs: 10,
        durationUs: 20,
        source: { kind: 'caption' as const, id: 'existing-document' },
        withinTrackOrder: 0,
        futureItem: { keep: true },
      };
      const project = {
        ...visual,
        pluginData: {
          ...visual.pluginData,
          'joy.timelineElementKinds': { extra: { future: true } },
        },
        timelineTrackDeck: { schemaVersion: 1 as const, rows: [], futureDeck: { keep: true } },
        universalTimeline: {
          schemaVersion: version,
          items: [existing],
          futureDocument: { keep: true },
        },
      };
      const before = structuredClone({ timeline, project });
      const result = buildCaptionLayerInsertion({ timeline, project, token: 'test' });
      expect(result.project.universalTimeline).toEqual({
        schemaVersion: version,
        futureDocument: { keep: true },
        items: [existing, expect.objectContaining({ id: 'caption-test' })],
      });
      expect(result.project.captionDocuments).toMatchObject(project.captionDocuments);
      expect(
        result.project.compositions.root!.tracks.slice(0, project.compositions.root!.tracks.length),
      ).toEqual(project.compositions.root!.tracks);
      expect(result.project.timelineTrackDeck).toMatchObject({ futureDeck: { keep: true } });
      expect(result.project.pluginData['joy.timelineElementKinds']).toMatchObject({
        extra: { future: true },
      });
      expect({ timeline, project }).toEqual(before);
    },
  );

  it.each([
    'document',
    'visual track',
    'visual clip',
    'classic track',
    'classic clip',
    'controller',
    'deck',
    'universal item',
    'universal track',
    'kind map',
    'object map',
  ])('rejects a %s collision without changing either input', (collision) => {
    const { timeline, visual } = buildTimelineElementsShowcase();
    const project = structuredClone(visual);
    const classic = structuredClone(timeline);
    const visualTrack = project.compositions.root!.tracks[0]!;
    const classicTrack = classic.compositions.root!.tracks[0]!;
    if (collision === 'document')
      Object.assign(project.captionDocuments, {
        'captions-test': {
          id: 'captions-test',
          language: 'en-US',
          direction: 'auto',
          speakers: [],
          words: {},
          segments: [],
        },
      });
    if (collision === 'visual track') Object.assign(visualTrack, { id: 'caption-track-test' });
    if (collision === 'visual clip') Object.assign(visualTrack.clips[0]!, { id: 'caption-test' });
    if (collision === 'classic track') Object.assign(classicTrack, { id: 'Captions-test' });
    if (collision === 'classic clip') Object.assign(classicTrack.clips[0]!, { id: 'caption-test' });
    if (collision === 'controller')
      Object.assign(project.visualObjects, {
        'caption-controller-test': Object.values(project.visualObjects)[0],
      });
    if (collision === 'deck')
      Object.assign(project, {
        timelineTrackDeck: {
          schemaVersion: 1,
          rows: [
            {
              compositionId: 'root',
              trackId: 'Captions-test',
              family: 'visual',
              name: 'existing',
              order: 0,
              enabled: true,
              locked: false,
            },
          ],
        },
      });
    if (collision === 'universal item' || collision === 'universal track')
      Object.assign(project, {
        universalTimeline: {
          schemaVersion: 2,
          items: [
            {
              id: collision === 'universal item' ? 'caption-test' : 'other',
              compositionId: 'root',
              trackId: collision === 'universal track' ? 'Captions-test' : 'other',
              elementKind: 'caption',
              startUs: 0,
              durationUs: 1,
              source: { kind: 'caption', id: 'other' },
              withinTrackOrder: 0,
            },
          ],
        },
      });
    if (collision === 'kind map')
      Object.assign(project.pluginData, { 'joy.timelineElementKinds': { 'caption-test': 'text' } });
    if (collision === 'object map')
      Object.assign(project.pluginData, { 'joy.clipObjects': { 'caption-test': 'existing' } });
    const before = structuredClone({ timeline: classic, project });
    expect(() =>
      buildCaptionLayerInsertion({ timeline: classic, project, token: 'test' }),
    ).toThrow();
    expect({ timeline: classic, project }).toEqual(before);
  });
  it('creates the CC visual document and Classic timeline lane atomically', () => {
    const { timeline, visual } = buildTimelineElementsShowcase();
    const sceneKinds = visual.pluginData['joy.timelineElementKinds'];
    if (sceneKinds === null || typeof sceneKinds !== 'object')
      throw new Error('showcase element kinds are missing');
    const kindsWithoutScene = Object.fromEntries(
      Object.entries(sceneKinds).filter(([clipId]) => clipId !== 'showcase-scene3d'),
    );
    const insertion = buildCaptionLayerInsertion({
      timeline,
      project: {
        ...visual,
        pluginData: { ...visual.pluginData, 'joy.timelineElementKinds': kindsWithoutScene },
      },
      token: 'test',
    });
    const nextTimeline = applyTransaction(timeline, insertion.timeline).project;
    const track = nextTimeline.compositions.root!.tracks.find(
      (candidate) => candidate.id === 'Captions-test',
    );
    expect(track?.clips[0]).toEqual(
      expect.objectContaining({ id: 'caption-test', assetId: 'joy-caption-layer' }),
    );
    expect(readTimelineElementKindMap(insertion.project)['caption-test']).toBe('caption');
    expect(insertion.project.timelineTrackDeck?.rows).toContainEqual(
      expect.objectContaining({
        compositionId: 'root',
        trackId: 'Captions-test',
        family: 'visual',
        name: 'Captions',
        enabled: true,
        locked: false,
      }),
    );
    const normalized = normalizeUniversalTimeline(insertion.project);
    expect(normalized.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'UNIVERSAL_TIMELINE_DANGLING_TRACK' }),
    );
    expect(normalized.items.find((item) => item.id === 'caption-test')).toMatchObject({
      trackId: 'Captions-test',
      trackEnabled: true,
      trackLocked: false,
    });
    expect(readTimelineElementKindMap(insertion.project)['showcase-scene3d']).toBe('html-scene');
    expect(resolveObjectIdForSelection(insertion.project, ['caption-test'])).toBe(
      'caption-controller-test',
    );
    expect(insertion.project.visualObjects['caption-controller-test']).toMatchObject({
      kind: 'null',
      assetId: 'joy-caption-layer',
    });
    expect(insertion.project.captionDocuments['captions-test']).toMatchObject({
      language: 'en-US',
      segments: [],
    });
    expect(
      insertion.project.compositions
        .root!.tracks.flatMap((candidate) => candidate.clips)
        .find((clip) => clip.id === 'caption-test'),
    ).toMatchObject({ kind: 'caption', captionDocumentId: 'captions-test' });
    expect(insertion.project.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: 'caption-test',
        trackId: 'Captions-test',
        elementKind: 'caption',
        source: { kind: 'caption', id: 'captions-test' },
      }),
    );
  });
});
