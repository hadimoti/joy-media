import { describe, expect, it } from 'vitest';
import { applyTransaction } from '@joy-media/commands';
import { buildCaptionLayerInsertion } from './caption-layer.js';
import { resolveObjectIdForSelection } from './sticker-bindings.js';
import { readTimelineElementKindMap } from './timeline-element-kind.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';

describe('buildCaptionLayerInsertion', () => {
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
