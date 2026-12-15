import { describe, expect, it } from 'vitest';
import { EditorSession } from './editor-session.js';
import { buildTreatmentLayerInsertion } from './adjustment-layer.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';
import { staticTrimCommands } from './timeline-static-trim.js';
import { trimSourceAuthority } from './timeline-trim-authority.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

describe('treatment layer session history', () => {
  it('adds and removes timeline + controller state as one Undo step', () => {
    const seed = buildTimelineElementsShowcase();
    const session = new EditorSession(memoryStorage(), seed.timeline, seed.visual);
    const beforeTrackCount = session.timelineProject.compositions.root!.tracks.length;
    const insertion = buildTreatmentLayerInsertion({
      timeline: session.timelineProject,
      project: session.visualProject,
      targetClipId: 'showcase-intro',
      token: 'history',
      kind: 'adjust',
    });
    session.dispatchCompound(insertion.label, {
      timeline: insertion.timeline,
      document: insertion.project,
    });
    expect(session.timelineProject.compositions.root!.tracks).toHaveLength(beforeTrackCount + 1);
    expect(session.visualProject.visualObjects['adjust-controller-history']).toBeDefined();

    session.undo();
    expect(session.timelineProject.compositions.root!.tracks).toHaveLength(beforeTrackCount);
    expect(session.visualProject.visualObjects['adjust-controller-history']).toBeUndefined();

    session.redo();
    expect(session.timelineProject.compositions.root!.tracks).toHaveLength(beforeTrackCount + 1);
    expect(session.visualProject.visualObjects['adjust-controller-history']).toBeDefined();
  });

  it.each(['adjust', 'effect', 'filter'] as const)(
    'extends real %s placements with exact history and no source shift',
    (kind) => {
      const seed = buildTimelineElementsShowcase();
      const session = new EditorSession(memoryStorage(), seed.timeline, seed.visual);
      const insertion = buildTreatmentLayerInsertion({
        timeline: session.timelineProject,
        project: session.visualProject,
        targetClipId: 'showcase-product',
        token: 'trim',
        kind,
      });
      session.dispatchCompound(insertion.label, {
        timeline: insertion.timeline,
        document: insertion.project,
      });
      const before = session.timelineProject;
      const creative = session.visualProject;
      const compositionId = before.rootCompositionId;
      const track = before.compositions[compositionId]!.tracks.find((row) =>
        row.clips.some((item) => item.id === insertion.clipId),
      )!;
      const clip = track.clips[0]!;
      if (clip.kind !== 'video') throw new Error('Expected Classic treatment clip');
      const target = { compositionId, trackId: track.id, clipId: clip.id };
      expect(trimSourceAuthority(creative, undefined, before)(target, clip)).toBe('authored');

      const transaction = {
        label: 'Extend treatment',
        commands: staticTrimCommands(compositionId, track.id, clip, 'start', 5_000_000),
      };
      const prepared = prepareTimelinePresentation(
        creative,
        audioStateFromProject(creative),
        before,
        transaction,
      );
      session.dispatchCompound(transaction.label, {
        timeline: transaction,
        document: prepared.project,
      });
      const after = session.timelineProject;
      const afterVisual = session.visualProject;
      expect(
        after.compositions[compositionId]!.tracks.find((row) => row.id === track.id)!.clips[0],
      ).toEqual({
        ...clip,
        startUs: 5_000_000,
        durationUs: clip.durationUs + 1_000_000,
      });
      expect(afterVisual.visualObjects[insertion.objectId]).toEqual(
        creative.visualObjects[insertion.objectId],
      );
      expect(afterVisual.pluginData['joy.effectLayerTargets']).toEqual(
        creative.pluginData['joy.effectLayerTargets'],
      );
      session.undo();
      expect(session.timelineProject).toEqual(before);
      expect(session.visualProject).toEqual(creative);
      session.redo();
      expect(session.timelineProject).toEqual(after);
      expect(session.visualProject).toEqual(afterVisual);
    },
  );

  it('recognizes actual Showcase treatment layers and refuses spoofed or stale bindings', () => {
    const { timeline, visual } = buildTimelineElementsShowcase();
    const compositionId = timeline.rootCompositionId;
    for (const kind of ['adjust', 'effect', 'filter']) {
      const clipId = `showcase-${kind}`;
      const track = timeline.compositions[compositionId]!.tracks.find((row) =>
        row.clips.some((item) => item.id === clipId),
      )!;
      const clip = track.clips.find((item) => item.id === clipId)!;
      if (clip.kind !== 'video') throw new Error('Expected Classic treatment clip');
      const target = { compositionId, trackId: track.id, clipId };
      const read = trimSourceAuthority(visual, undefined, timeline);
      expect(read(target, clip)).toBe('authored');
      expect(read({ ...target, trackId: 'other' }, clip)).toBe('unverified');
      expect(trimSourceAuthority(visual)(target, clip)).toBe('unverified');
      const spoof = { ...visual, pluginData: { 'joy.timelineElementKinds': { [clipId]: kind } } };
      expect(trimSourceAuthority(spoof, undefined, timeline)(target, clip)).toBe('unverified');
      const objectId = `showcase-${kind}-controller`;
      const withTarget = (id: string) => ({
        ...visual,
        pluginData: { ...visual.pluginData, 'joy.effectLayerTargets': { [objectId]: id } },
      });
      for (const id of ['absent', 'showcase-audio', clipId]) {
        expect(trimSourceAuthority(withTarget(id), undefined, timeline)(target, clip)).toBe(
          'unverified',
        );
      }
      const stale = {
        ...visual,
        visualObjects: {
          ...visual.visualObjects,
          [objectId]: { ...visual.visualObjects[objectId]!, assetId: 'unrelated' },
        },
      };
      expect(trimSourceAuthority(stale, undefined, timeline)(target, clip)).toBe('unverified');
    }
  });
});
