import type { CommandTransaction } from '@joy-media/commands';
import type { AssetRecordV1, VideoClip, VisualObjectV1 } from '@joy-media/project-schema';
import { emptySpikeProject } from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { buildTimelineElementDocument } from './place-timeline-element.js';
import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';
import { staticTrimCommands } from './timeline-static-trim.js';
import { trimSourceAuthority } from './timeline-trim-authority.js';

const scenePackageId = 'joy.firstparty.holo-badge';
const object: VisualObjectV1 = {
  id: 'authored-html-object',
  kind: 'html-scene',
  scenePackageId,
  transform: {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
};
const clip: VideoClip = {
  id: 'authored-html-clip',
  kind: 'video',
  assetId: `html-scene:${scenePackageId}`,
  startUs: 2_000_000,
  durationUs: 3_000_000,
  sourceInUs: 0,
};

function sceneFixture() {
  const storage = new Map<string, string>();
  const timeline = emptySpikeProject({ trackCount: 1, durationUs: 30_000_000 });
  const compositionId = timeline.rootCompositionId;
  const trackId = timeline.compositions[compositionId]!.tracks[0]!.id;
  const target = { compositionId, trackId, clipId: clip.id };
  const session = new EditorSession(
    {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
      removeItem: (key) => void storage.delete(key),
    },
    timeline,
    INITIAL_EDITOR_PROJECT,
  );
  const document = buildTimelineElementDocument({
    baseProject: session.visualProject,
    clipId: clip.id,
    planned: { compositionId, trackId, clip },
    elementKind: 'html-scene',
    source: { kind: 'object', id: object.id },
    visualObject: object,
  });
  const insertion: CommandTransaction = {
    label: 'Place HTML scene',
    commands: [{ type: 'timeline.insertClip', payload: { compositionId, trackId, clip } }],
  };
  session.dispatchCompound(insertion.label, { timeline: insertion, document });
  return { session, target };
}

describe('HTML scene trim authority', () => {
  it.each([
    { edge: 'start', requestedUs: 1_000_000, startUs: 1_000_000, durationUs: 4_000_000 },
    { edge: 'start', requestedUs: 3_000_000, startUs: 3_000_000, durationUs: 2_000_000 },
    { edge: 'end', requestedUs: 6_000_000, startUs: 2_000_000, durationUs: 4_000_000 },
  ] as const)(
    'keeps an authored scene paired when trimming $edge to $requestedUs',
    ({ edge, requestedUs, startUs, durationUs }) => {
      const { session, target } = sceneFixture();
      const beforeTimeline = session.timelineProject;
      const beforeProject = session.visualProject;
      expect(beforeProject.assets[clip.assetId]).toBeUndefined();
      expect(trimSourceAuthority(beforeProject)(target, clip)).toBe('authored');

      const transaction = {
        label: 'Trim HTML scene',
        commands: staticTrimCommands(target.compositionId, target.trackId, clip, edge, requestedUs),
      };
      const prepared = prepareTimelinePresentation(
        beforeProject,
        audioStateFromProject(beforeProject),
        beforeTimeline,
        transaction,
      );
      session.dispatchCompound(transaction.label, {
        timeline: transaction,
        document: prepared.project,
      });
      const afterTimeline = session.timelineProject;
      const afterProject = session.visualProject;
      const track = afterTimeline.compositions[target.compositionId]!.tracks[0]!;
      expect(track.clips[0]).toEqual({ ...clip, startUs, durationUs });
      expect(
        afterProject.universalTimeline!.items.find((item) => item.id === clip.id),
      ).toMatchObject({
        startUs,
        durationUs,
        trackId: target.trackId,
        source: { kind: 'object', id: object.id },
      });
      expect(afterProject.visualObjects[object.id]).toEqual(object);
      session.undo();
      expect(session.timelineProject).toEqual(beforeTimeline);
      expect(session.visualProject).toEqual(beforeProject);
      session.redo();
      expect(session.timelineProject).toEqual(afterTimeline);
      expect(session.visualProject).toEqual(afterProject);
    },
  );

  it('requires the exact occurrence, canonical object binding, and matching package', () => {
    const { session, target } = sceneFixture();
    const visual = session.visualProject;
    expect(
      trimSourceAuthority(visual)({ ...target, compositionId: 'other' }, clip),
    ).toBeUndefined();
    expect(trimSourceAuthority(visual)({ ...target, trackId: 'other' }, clip)).toBeUndefined();
    expect(trimSourceAuthority(visual)(target, { ...clip, id: 'foreign' })).toBeUndefined();
    expect(trimSourceAuthority({ ...visual, pluginData: {} })(target, clip)).toBeUndefined();
    const otherPackage = { ...object, scenePackageId: 'joy.firstparty.other' };
    const stale = {
      ...visual,
      visualObjects: { ...visual.visualObjects, [object.id]: otherPackage },
    };
    expect(trimSourceAuthority(stale)(target, clip)).toBeUndefined();
    const wrongKind = {
      ...visual,
      universalTimeline: {
        ...visual.universalTimeline!,
        items: visual.universalTimeline!.items.map((item) =>
          item.id === clip.id ? { ...item, elementKind: 'scene3d' as const } : item,
        ),
      },
    };
    expect(trimSourceAuthority(wrongKind)(target, clip)).toBeUndefined();
  });

  it('accepts a matching legacy non-file record and rejects incompatible authority', () => {
    const { session, target } = sceneFixture();
    const visual = session.visualProject;
    const record: AssetRecordV1 = { id: clip.assetId, kind: 'other', displayName: 'Holo Badge' };
    const withRecord = (value: AssetRecordV1) => ({
      ...visual,
      assets: { ...visual.assets, [clip.assetId]: value },
    });
    expect(trimSourceAuthority(withRecord(record))(target, clip)).toBe('authored');
    expect(
      trimSourceAuthority(withRecord({ ...record, id: 'other' }))(target, clip),
    ).toBe('unverified');
    expect(
      trimSourceAuthority(withRecord({ ...record, kind: 'video' }))(target, clip),
    ).toBeUndefined();
    const unresolved: AssetRecordV1 = {
      ...record,
      originalIdentity: { state: 'unresolved-import' },
    };
    expect(trimSourceAuthority(withRecord(unresolved))(target, clip)).toBe('unverified');
    expect(trimSourceAuthority(visual, new Set([clip.assetId]))(target, clip)).toBe('unverified');
  });
});
