import { describe, expect, it } from 'vitest';
import { EditorSession } from './editor-session.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';
import { staticTrimCommands } from './timeline-static-trim.js';
import { trimSourceAuthority } from './timeline-trim-authority.js';

function fixture(clipId = 'showcase-motion') {
  const { timeline, visual } = buildTimelineElementsShowcase();
  const compositionId = timeline.rootCompositionId;
  const track = timeline.compositions[compositionId]!.tracks.find((row) =>
    row.clips.some((item) => item.id === clipId),
  )!;
  const clip = track.clips.find((item) => item.id === clipId)!;
  if (clip.kind !== 'video') throw new Error('Expected Classic motion clip');
  return { timeline, visual, clip, target: { compositionId, trackId: track.id, clipId } };
}

describe('Classic Showcase object trim authority', () => {
  it.each(['showcase-motion', 'showcase-text', 'showcase-scene3d'])(
    'preserves the %s object and source offset across left extension and history',
    (id) => {
      const { timeline, visual, clip, target } = fixture(id);
      const objectId = id + '-object';
      expect(visual.pluginData['joy.clipObjects']).toMatchObject({ [id]: objectId });
      const startUs = clip.startUs - 500_000;
      expect(trimSourceAuthority(visual, undefined, timeline)(target, clip)).toBe('authored');
      const storage = new Map<string, string>();
      const session = new EditorSession(
        {
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, value) => void storage.set(key, value),
        },
        timeline,
        visual,
      );
      const before = session.timelineProject;
      const creative = session.visualProject;
      const transaction = {
        label: 'Extend authored layer',
        commands: staticTrimCommands(target.compositionId, target.trackId, clip, 'start', startUs),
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
      const track = after.compositions[target.compositionId]!.tracks.find(
        (row) => row.id === target.trackId,
      )!;
      expect(track.clips[0]).toEqual({ ...clip, startUs, durationUs: clip.durationUs + 500_000 });
      expect(afterVisual.visualObjects[objectId]).toEqual(creative.visualObjects[objectId]);
      expect(afterVisual.pluginData['joy.clipObjects']).toMatchObject({ [id]: objectId });
      session.undo();
      expect(session.timelineProject).toEqual(before);
      expect(session.visualProject).toEqual(creative);
      session.redo();
      expect(session.timelineProject).toEqual(after);
      expect(session.visualProject).toEqual(afterVisual);
    },
  );

  it('rejects motion tags without the actual exclusive animated shape binding', () => {
    const { timeline, visual, clip, target } = fixture();
    const objectId = 'showcase-motion-object';
    const removed = {
      ...visual,
      pluginData: { 'joy.timelineElementKinds': { [clip.id]: 'motion' } },
    };
    const { animations: _, ...staticShape } = visual.visualObjects[objectId]!;
    const staticOnly = {
      ...visual,
      visualObjects: { ...visual.visualObjects, [objectId]: staticShape },
    };
    const currentBindings = visual.pluginData['joy.clipObjects'] as Readonly<
      Record<string, string>
    >;
    const shared = {
      ...visual,
      pluginData: {
        ...visual.pluginData,
        'joy.clipObjects': { ...currentBindings, another: objectId },
      },
    };
    const conflictingPlacement = {
      ...visual,
      universalTimeline: {
        schemaVersion: 1 as const,
        items: [
          {
            id: clip.id,
            compositionId: target.compositionId,
            trackId: target.trackId,
            elementKind: 'motion' as const,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            source: { kind: 'asset' as const, id: clip.assetId },
            withinTrackOrder: 0,
          },
        ],
      },
    };
    for (const next of [removed, staticOnly, shared, conflictingPlacement]) {
      expect(trimSourceAuthority(next, undefined, timeline)(target, clip)).toBe('unverified');
    }
    expect(
      trimSourceAuthority(visual, undefined, timeline)({ ...target, trackId: 'other' }, clip),
    ).toBe('unverified');
  });
});
