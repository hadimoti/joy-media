import { describe, expect, it } from 'vitest';
import { REFERENCE_PROJECT } from '@joy-media/test-fixtures';
import { exportVisibleObjectsAt } from './export-missing-media.js';
import { seedsForCatalogEntry } from './project-factory.js';
import { EditorSession } from './editor-session.js';
import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';
import { planSeedSceneClip } from './seed-scene-clip.js';

function seed() {
  return seedsForCatalogEntry({
    id: 'local-editor-project',
    title: 'Local editor project',
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
    timelineProjectId: REFERENCE_PROJECT.id,
    visualProjectId: 'local-editor-project',
  });
}

describe('make an attached sample title editable', () => {
  it('creates one editable clip without changing the scene, and Undo restores the exact project', () => {
    const { timeline, visual } = seed();
    const edited = {
      ...visual,
      visualObjects: {
        ...visual.visualObjects,
        'scene-title': {
          ...visual.visualObjects['scene-title']!,
          transform: { ...visual.visualObjects['scene-title']!.transform, x: 123 },
        },
      },
    };
    const memory = new Map<string, string>();
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
    };
    const session = new EditorSession(storage, timeline, edited);
    const beforeTimeline = structuredClone(session.timelineProject);
    const beforeVisual = structuredClone(session.visualProject);
    const before = exportVisibleObjectsAt(beforeVisual, beforeTimeline, 3_000_000, new Set()).map(
      (x) => x.id,
    );
    const plan = planSeedSceneClip(beforeVisual, beforeTimeline, 'intro');
    expect(plan).toBeDefined();
    session.dispatchCompound(plan!.label, { document: plan!.document, timeline: plan!.timeline });
    expect(session.visualProject.visualObjects['scene-title']).toEqual(
      edited.visualObjects['scene-title'],
    );
    const clips = Object.values(session.timelineProject.compositions).flatMap((c) =>
      c.tracks.flatMap((t) => t.clips),
    );
    const sceneClip = clips.find((clip) => clip.id === plan!.clipId)!;
    expect(sceneClip).toMatchObject({
      kind: 'video',
      assetId: 'html-scene:joy.firstparty.title',
      startUs: 0,
      durationUs: 10_000_000,
    });
    expect(session.visualProject.assets['html-scene:joy.firstparty.title']).toMatchObject({
      kind: 'other',
      displayName: 'Intro title',
    });
    expect(
      exportVisibleObjectsAt(
        session.visualProject,
        session.timelineProject,
        3_000_000,
        new Set(),
      ).map((x) => x.id),
    ).toEqual(before);
    session.undo();
    expect(session.timelineProject).toEqual(beforeTimeline);
    expect(session.visualProject).toEqual(beforeVisual);
  });
  it('moves and deletes the separated title without resurrecting its implicit binding', () => {
    const { timeline, visual } = seed();
    const storage = { getItem: () => null, setItem: () => {} };
    const session = new EditorSession(storage, timeline, visual);
    const plan = planSeedSceneClip(visual, timeline, 'intro')!;
    session.dispatchCompound(plan.label, { document: plan.document, timeline: plan.timeline });
    const root = session.timelineProject.compositions[session.timelineProject.rootCompositionId]!;
    const track = root.tracks.find((t) => t.clips.some((c) => c.id === plan.clipId))!;
    const move = {
      label: 'Move title',
      commands: [
        {
          type: 'timeline.moveClip' as const,
          payload: {
            compositionId: root.id,
            trackId: track.id,
            clipId: plan.clipId,
            newStartUs: 12_000_000,
          },
        },
      ],
    };
    const prepared = prepareTimelinePresentation(
      session.visualProject,
      audioStateFromProject(session.visualProject),
      session.timelineProject,
      move,
    );
    session.dispatchCompound(move.label, { document: prepared.project, timeline: move });
    const visible = (time: number) =>
      exportVisibleObjectsAt(session.visualProject, session.timelineProject, time, new Set()).map(
        (x) => x.id,
      );
    expect(visible(3_000_000)).not.toContain('scene-title');
    expect(visible(13_000_000)).toContain('scene-title');
    const remove = {
      label: 'Remove title',
      commands: [
        {
          type: 'timeline.removeClip' as const,
          payload: { compositionId: root.id, trackId: track.id, clipId: plan.clipId },
        },
      ],
    };
    const removed = prepareTimelinePresentation(
      session.visualProject,
      audioStateFromProject(session.visualProject),
      session.timelineProject,
      remove,
    );
    session.dispatchCompound(remove.label, { document: removed.project, timeline: remove });
    expect(visible(3_000_000)).not.toContain('scene-title');
    expect(visible(13_000_000)).not.toContain('scene-title');
    session.undo();
    expect(visible(13_000_000)).toContain('scene-title');
  });

  it('handles the product title while leaving its image on the parent clip', () => {
    const { timeline, visual } = seed();
    const storage = { getItem: () => null, setItem: () => {} };
    const session = new EditorSession(storage, timeline, visual);
    const before = exportVisibleObjectsAt(visual, timeline, 15_000_000, new Set()).map((x) => x.id);
    const plan = planSeedSceneClip(visual, timeline, 'product')!;
    session.dispatchCompound(plan.label, { document: plan.document, timeline: plan.timeline });
    expect(
      exportVisibleObjectsAt(
        session.visualProject,
        session.timelineProject,
        15_000_000,
        new Set(),
      ).map((x) => x.id),
    ).toEqual(before);
    expect(session.visualProject.visualObjects['scene-lower-third']).toEqual(
      visual.visualObjects['scene-lower-third'],
    );
  });
  it('refuses existing custom or shared bindings and non-local projects without mutation', () => {
    const { timeline, visual } = seed();
    for (const project of [
      { ...visual, id: 'other-project' },
      { ...visual, pluginData: { ...visual.pluginData, 'joy.clipObjects': { intro: 'custom' } } },
      {
        ...visual,
        pluginData: { ...visual.pluginData, 'joy.clipObjects': { other: 'scene-title' } },
      },
    ]) {
      const snapshot = structuredClone(project);
      expect(planSeedSceneClip(project, timeline, 'intro')).toBeUndefined();
      expect(project).toEqual(snapshot);
    }
  });
});
