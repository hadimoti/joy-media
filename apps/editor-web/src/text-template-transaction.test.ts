import { describe, expect, it } from 'vitest';
import { collectAssetUses } from './asset-uses.js';
import {
  audioStateFromProject,
  prepareTimelinePresentation,
  pruneOrphanedTextPresentations,
} from './timeline-presentation.js';
import { staticTrimCommands } from './timeline-static-trim.js';
import { buildReferenceSpikeProject, emptySpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { trimSourceAuthority } from './timeline-trim-authority.js';
import { TEXT_TEMPLATES } from './text-template-catalog.js';
import { insertTextTemplate, prepareTextTemplateInsertion } from './text-template-transaction.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

describe('text template insertion', () => {
  it('requires the saved object and exact occurrence to extend an authored title', () => {
    const session = new EditorSession(
      memoryStorage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const { clipId } = insertTextTemplate(session, TEXT_TEMPLATES[10]!, 2_000_000)!;
    const track = session.timelineProject.compositions.root!.tracks.find((t) =>
      t.clips.some((c) => c.id === clipId),
    )!;
    const clip = track.clips.find((c) => c.id === clipId);
    if (clip?.kind !== 'video') throw new Error('Expected inserted title');
    const visual = session.visualProject;
    const target = { compositionId: 'root', trackId: track.id, clipId };
    expect(trimSourceAuthority(visual)(target, clip)).toBe('authored');
    expect(trimSourceAuthority(visual)({ ...target, trackId: 'wrong' }, clip)).toBeUndefined();
    expect(trimSourceAuthority({ ...visual, visualObjects: {} })(target, clip)).toBeUndefined();
    expect(trimSourceAuthority({ ...visual, pluginData: {} })(target, clip)).toBeUndefined();
    const before = session.timelineProject;
    session.dispatchTimeline({
      label: 'Extend title',
      commands: [{ type: 'timeline.trimClipEnd', payload: { ...target, newEndUs: 8_000_000 } }],
    });
    expect(
      session.timelineProject.compositions
        .root!.tracks.find((t) => t.id === track.id)!
        .clips.find((c) => c.id === clipId)?.durationUs,
    ).toBe(6_000_000);
    session.undo();
    expect(session.timelineProject).toEqual(before);
  });

  it('inserts a canvas-scaled preset without modifying the catalog', () => {
    const session = new EditorSession(
      memoryStorage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const timeline = session.timelineProject;
    const visual = session.visualProject;
    const root = visual.rootCompositionId;
    const small = {
      ...visual,
      compositions: {
        ...visual.compositions,
        [root]: { ...visual.compositions[root]!, width: 640, height: 360 },
      },
    };
    const template = TEXT_TEMPLATES.find((entry) => entry.id === 'clean-title')!;
    expect(timeline.compositions[timeline.rootCompositionId]!.width).not.toBe(640);
    const result = prepareTextTemplateInsertion(timeline, small, template, 0, 'small');
    expect(result!.document.visualObjects[result!.inserted.objectId]).toMatchObject({
      textStyle: { fontSizePx: 34 },
      transform: { x: 320, y: 180, scaleX: 1, scaleY: 1 },
    });
    expect(template.style.fontSizePx).toBe(102);
  });

  it('creates a native object, clip binding, and timeline item as one compound edit', () => {
    const session = new EditorSession(
      memoryStorage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const inserted = insertTextTemplate(session, TEXT_TEMPLATES[10]!, 2_000_000);

    expect(inserted).toBeDefined();
    expect(session.visualProject.visualObjects[inserted!.objectId]).toMatchObject({
      kind: 'text',
      text: 'Make every FRAME count',
      textDocument: { version: 1 },
      textStyle: { fontSizePx: 49.5 },
    });
    expect(session.visualProject.pluginData['joy.clipObjects']).toMatchObject({
      [inserted!.clipId]: inserted!.objectId,
    });
    expect(session.visualProject.pluginData['joy.timelineElementKinds']).toMatchObject({
      [inserted!.clipId]: 'text',
    });
    const timelineClips = session.timelineProject.compositions.root!.tracks.flatMap(
      (track) => track.clips,
    );
    expect(timelineClips.find((clip) => clip.id === inserted!.clipId)).toMatchObject({
      startUs: 2_000_000,
      durationUs: 5_000_000,
    });
    expect(session.historyEntries.at(-1)?.label).toBe('Add text Highlight Word');
  });
  it('keeps an inserted title paired across static left and tail trims and exact undo/redo', () => {
    const session = new EditorSession(
      memoryStorage(),
      emptySpikeProject({ trackCount: 1, durationUs: 30_000_000 }),
      INITIAL_EDITOR_PROJECT,
    );
    const inserted = insertTextTemplate(session, TEXT_TEMPLATES[10]!, 2_000_000);
    expect(inserted).toBeDefined();
    const { clipId, objectId } = inserted!;
    const rootId = session.timelineProject.rootCompositionId;
    const trackId = session.timelineProject.compositions[rootId]!.tracks.find((track) =>
      track.clips.some((clip) => clip.id === clipId),
    )!.id;
    const read = () => {
      const spike = session.timelineProject.compositions[rootId]!.tracks.find(
        (track) => track.id === trackId,
      )!.clips.find((clip) => clip.id === clipId)!;
      const classic = session.visualProject.compositions[
        session.visualProject.rootCompositionId
      ]!.tracks.find((track) => track.id === trackId)!.clips.find((clip) => clip.id === clipId)!;
      const universal = session.visualProject.universalTimeline!.items.find(
        (item) => item.id === clipId,
      )!;
      return { spike, classic, universal };
    };
    const assertRanges = (startUs: number, durationUs: number) => {
      const { spike, classic, universal } = read();
      expect(spike).toMatchObject({ id: clipId, startUs, durationUs, sourceInUs: 0 });
      expect(classic).toMatchObject({ id: clipId, startUs, durationUs, sourceInUs: 0 });
      expect(universal).toMatchObject({
        id: clipId,
        startUs,
        durationUs,
        source: { kind: 'object', id: objectId },
      });
    };
    const snapshots = [{ timeline: session.timelineProject, visual: session.visualProject }];
    assertRanges(2_000_000, 5_000_000);
    for (const [edge, timeUs, expectedStart, expectedDuration] of [
      ['start', 1_000_000, 1_000_000, 6_000_000],
      ['start', 3_000_000, 3_000_000, 4_000_000],
      ['end', 8_000_000, 3_000_000, 5_000_000],
    ] as const) {
      const clip = read().spike;
      if (clip.kind !== 'video') throw new Error('Expected video-shaped title');
      const transaction = {
        label: 'Trim title',
        commands: staticTrimCommands(rootId, trackId, clip, edge, timeUs),
      };
      const prepared = prepareTimelinePresentation(
        session.visualProject,
        audioStateFromProject(session.visualProject),
        session.timelineProject,
        transaction,
      );
      session.dispatchCompound(transaction.label, {
        timeline: transaction,
        document: prepared.project,
      });
      assertRanges(expectedStart, expectedDuration);
      snapshots.push({ timeline: session.timelineProject, visual: session.visualProject });
    }
    for (let index = snapshots.length - 2; index >= 0; index--) {
      session.undo();
      expect(session.timelineProject).toEqual(snapshots[index]!.timeline);
      expect(session.visualProject).toEqual(snapshots[index]!.visual);
    }
    for (let index = 1; index < snapshots.length; index++) {
      session.redo();
      expect(session.timelineProject).toEqual(snapshots[index]!.timeline);
      expect(session.visualProject).toEqual(snapshots[index]!.visual);
    }
  });

  it('removes the bound text object, mirror clip, and bindings on timeline delete without leaving missing media', () => {
    const session = new EditorSession(
      memoryStorage(),
      emptySpikeProject({ trackCount: 1, durationUs: 30_000_000 }),
      INITIAL_EDITOR_PROJECT,
    );
    const template = TEXT_TEMPLATES.find((entry) => entry.id === 'clean-title')!;
    const inserted = insertTextTemplate(session, template, 0);
    expect(inserted).toBeDefined();
    const { clipId, objectId } = inserted!;
    const rootId = session.timelineProject.rootCompositionId;
    const trackId = session.timelineProject.compositions[rootId]!.tracks.find((track) =>
      track.clips.some((clip) => clip.id === clipId),
    )!.id;

    expect(session.visualProject.visualObjects[objectId]).toBeDefined();

    const removeTx = {
      label: 'Delete 1 timeline element',
      commands: [
        {
          type: 'timeline.removeClip' as const,
          payload: { compositionId: rootId, trackId, clipId },
        },
      ],
    };
    const prepared = prepareTimelinePresentation(
      session.visualProject,
      audioStateFromProject(session.visualProject),
      session.timelineProject,
      removeTx,
    );
    session.dispatchCompound(removeTx.label, {
      timeline: removeTx,
      document: prepared.project,
    });

    expect(session.visualProject.visualObjects[objectId]).toBeUndefined();
    expect(
      session.visualProject.compositions[session.visualProject.rootCompositionId]!.tracks.flatMap(
        (track) => track.clips,
      ).some((clip) => clip.id === clipId),
    ).toBe(false);
    expect(
      (session.visualProject.universalTimeline?.items ?? []).some((item) => item.id === clipId),
    ).toBe(false);
    expect(
      collectAssetUses(session.timelineProject, {}, session.visualProject).has(
        'joy.text:clean-title',
      ),
    ).toBe(false);

    session.undo();
    expect(session.visualProject.visualObjects[objectId]).toBeDefined();
    expect(
      session.timelineProject.compositions[rootId]!.tracks.flatMap((track) => track.clips),
    ).toHaveLength(1);
  });

  it('prunes previously orphaned built-in text presentations on open without touching live clips', () => {
    const emptyTimeline = emptySpikeProject({ trackCount: 1, durationUs: 30_000_000 });
    const session = new EditorSession(memoryStorage(), emptyTimeline, INITIAL_EDITOR_PROJECT);
    const template = TEXT_TEMPLATES.find((entry) => entry.id === 'clean-title')!;
    const inserted = insertTextTemplate(session, template, 0);
    expect(inserted).toBeDefined();
    const { clipId, objectId } = inserted!;

    // Simulate a project saved on an older build where the timeline clip was deleted
    // without cleaning up its visual mirror clip, object, or bindings.
    const pruned = pruneOrphanedTextPresentations(emptyTimeline, session.visualProject);
    expect(pruned).not.toBe(session.visualProject);
    expect(pruned.visualObjects[objectId]).toBeUndefined();
    expect(
      pruned.compositions[pruned.rootCompositionId]!.tracks.flatMap((track) => track.clips).some(
        (clip) => clip.id === clipId,
      ),
    ).toBe(false);
    expect(collectAssetUses(emptyTimeline, {}, pruned).has('joy.text:clean-title')).toBe(false);

    // Live text clips stay untouched.
    expect(pruneOrphanedTextPresentations(session.timelineProject, session.visualProject)).toBe(
      session.visualProject,
    );
  });
});
