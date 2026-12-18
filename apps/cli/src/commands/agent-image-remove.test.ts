import { expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { compileAgentTimelineEdit } from './edit-cmd.js';
it('removes an exact image binding previously inserted by the CLI agent', () => {
  const id = 'image-test';
  const pair = createEmptyEditorProject({
    projectId: id,
    title: 'Image',
    now: '2026-01-01T00:00:00Z',
    width: 320,
    height: 180,
    fps: 30,
  });
  const head = {
    projectId: id,
    revision: 'r',
    bundle: {
      timeline: pair.timeline,
      visual: {
        ...pair.visual,
        assets: {
          ...pair.visual.assets,
          picture: { id: 'picture', kind: 'image' as const, displayName: 'Picture' },
        },
      },
      lookInstances: emptyLookInstancesDocument(id),
    },
  };
  const inserted = compileAgentTimelineEdit(
    head,
    {
      kind: 'insert',
      dependsOn: [],
      id: 'inserted',
      assetId: 'picture',
      trackId: 'track-0',
      startUs: 0,
      durationUs: 1000000,
    },
    'insert',
  );
  const locked = {
    ...inserted,
    timeline: {
      ...inserted.timeline,
      compositions: {
        ...inserted.timeline.compositions,
        root: {
          ...inserted.timeline.compositions.root!,
          tracks: inserted.timeline.compositions.root!.tracks.map((track) =>
            track.id === 'track-0' ? { ...track, locked: true } : track,
          ),
        },
      },
    },
  };
  expect(() =>
    compileAgentTimelineEdit(
      { ...head, bundle: locked },
      { kind: 'remove', id: 'remove', clipId: 'inserted', dependsOn: [] },
      'locked',
    ),
  ).toThrow('Unlock track');
  const removed = compileAgentTimelineEdit(
    { ...head, bundle: inserted },
    { kind: 'remove', id: 'remove', clipId: 'inserted', dependsOn: [] },
    'remove',
  );
  expect(
    removed.timeline.compositions
      .root!.tracks.flatMap((t) => t.clips)
      .some((c) => c.id === 'inserted'),
  ).toBe(false);
});
