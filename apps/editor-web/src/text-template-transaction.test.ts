import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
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
});
