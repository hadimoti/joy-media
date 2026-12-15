import { describe, expect, it, vi } from 'vitest';
import type { CommandTransaction } from '@joy-media/commands';
import {
  buildReferenceSpikeProject,
  emptySpikeProject,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { writeVideoMaskSource } from './masking.js';

describe('EditorSession replacement source boundaries', () => {
  it.each(['timeline', 'timeline-only compound', 'companion document'] as const)(
    'rejects a shorter replacement atomically through %s',
    (route) => {
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: vi.fn((key: string, value: string) => values.set(key, value)),
        removeItem: vi.fn((key: string) => values.delete(key)),
      };
      const initialTimeline = buildReferenceSpikeProject();
      const compositionId = initialTimeline.rootCompositionId;
      const track = initialTimeline.compositions[compositionId]!.tracks[0]!;
      const clip = track.clips.find((candidate) => candidate.id === 'product');
      if (clip?.kind !== 'video') throw new Error('Expected the product video fixture');
      const sourceEndUs = (clip.sourceInUs ?? 0) + clip.durationUs;
      const original = {
        id: clip.assetId,
        kind: 'video' as const,
        displayName: 'Product',
        descriptor: { mimeType: 'video/mp4', durationUs: sourceEndUs },
      };
      const shorter = {
        id: 'shorter-product-source',
        kind: 'video' as const,
        displayName: 'Short product replacement',
        descriptor: { mimeType: 'video/mp4', durationUs: sourceEndUs - 1_000_000 },
      };
      const initialDocument = {
        ...INITIAL_EDITOR_PROJECT,
        assets: {
          ...INITIAL_EDITOR_PROJECT.assets,
          [original.id]: original,
          ...(route === 'companion document' ? {} : { [shorter.id]: shorter }),
        },
      };
      const session = new EditorSession(storage, initialTimeline, initialDocument);
      session.dispatchTimeline({
        label: 'Lock track for later',
        commands: [
          {
            type: 'timeline.setTrackLocked',
            payload: { compositionId, trackId: track.id, locked: true },
          },
        ],
      });
      session.undo();
      expect(session.canRedo).toBe(true);

      const transaction: CommandTransaction = {
        label: 'Replace product media',
        commands: [
          {
            type: 'timeline.setClipAsset',
            payload: { compositionId, trackId: track.id, clipId: clip.id, assetId: shorter.id },
          },
        ],
      };
      const before = {
        revision: session.projectRevisionId,
        timeline: session.timelineProject,
        document: session.visualProject,
        history: session.historyEntries,
        cursor: session.historyCursorSequence,
        values: [...values],
      };
      storage.setItem.mockClear();
      storage.removeItem.mockClear();

      const replace = () => {
        if (route === 'timeline') {
          session.dispatchTimeline(transaction);
          return;
        }
        session.dispatchCompound(transaction.label, {
          timeline: transaction,
          ...(route === 'companion document'
            ? {
                document: {
                  ...before.document,
                  assets: { ...before.document.assets, [shorter.id]: shorter },
                },
              }
            : {}),
        });
      };

      expect(replace).toThrow(
        expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
      );
      expect(session.projectRevisionId).toBe(before.revision);
      expect(session.timelineProject).toStrictEqual(before.timeline);
      expect(session.visualProject).toStrictEqual(before.document);
      expect(session.historyEntries).toStrictEqual(before.history);
      expect(session.historyCursorSequence).toBe(before.cursor);
      expect(session.canRedo).toBe(true);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();
      expect([...values]).toStrictEqual(before.values);
    },
  );

  it('accepts a paired replacement whose newly added source exactly covers the clip and replays it', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
    const timeline = buildReferenceSpikeProject();
    const compositionId = timeline.rootCompositionId;
    const track = timeline.compositions[compositionId]!.tracks[0]!;
    const clip = track.clips.find((candidate) => candidate.id === 'product');
    if (clip?.kind !== 'video') throw new Error('Expected the product video fixture');
    const replacement = {
      id: 'exact-product-source',
      kind: 'video' as const,
      displayName: 'Exact replacement',
      descriptor: { mimeType: 'video/mp4', durationUs: clip.sourceInUs + clip.durationUs },
    };
    const session = new EditorSession(storage, timeline, INITIAL_EDITOR_PROJECT);
    const beforeTimeline = session.timelineProject;
    const beforeDocument = session.visualProject;
    expect(beforeDocument.assets[replacement.id]).toBeUndefined();
    const transaction: CommandTransaction = {
      label: 'Replace product media',
      commands: [
        {
          type: 'timeline.setClipAsset',
          payload: { compositionId, trackId: track.id, clipId: clip.id, assetId: replacement.id },
        },
      ],
    };
    session.dispatchCompound(transaction.label, {
      timeline: transaction,
      document: {
        ...beforeDocument,
        assets: { ...beforeDocument.assets, [replacement.id]: replacement },
      },
    });
    const afterTimeline = session.timelineProject;
    const afterDocument = session.visualProject;
    expect(
      afterTimeline.compositions[compositionId]!.tracks[0]!.clips.find(
        (item) => item.id === clip.id,
      ),
    ).toEqual({ ...clip, assetId: replacement.id });
    expect(afterDocument.assets[replacement.id]).toEqual(replacement);
    session.undo();
    expect(session.timelineProject).toStrictEqual(beforeTimeline);
    expect(session.visualProject).toStrictEqual(beforeDocument);
    session.redo();
    expect(session.timelineProject).toStrictEqual(afterTimeline);
    expect(session.visualProject).toStrictEqual(afterDocument);
  });
});

function trimFixture(masked: boolean) {
  const assetId = 'shared-original';
  const maskId = 'short-mask';
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
    removeItem: vi.fn((key: string) => values.delete(key)),
  };
  const initialTimeline = withClips(
    emptySpikeProject({ trackCount: 1, durationUs: 15_000_000 }),
    'track-0',
    [
      makeVideoClip('subject', 1_000_000, 3_000_000, { assetId, sourceInUs: 1_000_000 }),
      makeVideoClip('plain-sibling', 8_000_000, 3_000_000, { assetId, sourceInUs: 1_000_000 }),
    ],
  );
  const document = {
    ...INITIAL_EDITOR_PROJECT,
    assets: {
      ...INITIAL_EDITOR_PROJECT.assets,
      [assetId]: {
        id: assetId,
        kind: 'video' as const,
        displayName: 'Shared original',
        descriptor: { mimeType: 'video/mp4', durationUs: 12_000_000 },
      },
      [maskId]: {
        id: maskId,
        kind: 'video' as const,
        displayName: 'Short mask',
        descriptor: { mimeType: 'video/webm', durationUs: 4_000_000 },
      },
    },
  };
  const initialDocument = masked ? writeVideoMaskSource(document, 'subject', maskId) : document;
  const open = () => new EditorSession(storage, initialTimeline, initialDocument);
  const compositionId = initialTimeline.rootCompositionId;
  const trim = (clipId: string, newEndUs: number): CommandTransaction => ({
    label: `Trim ${clipId}`,
    commands: [
      {
        type: 'timeline.trimClipEnd',
        payload: { compositionId, trackId: 'track-0', clipId, newEndUs },
      },
    ],
  });
  const snapshot = (session: EditorSession) => ({
    revision: session.projectRevisionId,
    timeline: session.timelineProject,
    document: session.visualProject,
    history: session.historyEntries,
    cursor: session.historyCursorSequence,
    canRedo: session.canRedo,
    storage: [...values],
  });
  const durations = (session: EditorSession) =>
    session.timelineProject.compositions[compositionId]!.tracks[0]!.clips.map(
      (clip) => clip.durationUs,
    );
  return { assetId, storage, open, trim, snapshot, durations };
}

describe('EditorSession ordinary trim source boundaries', () => {
  it.each(['timeline', 'timeline-only compound', 'companion document'] as const)(
    'refuses a masked outward trim through %s and replays the plain sibling edit',
    (route) => {
      const { storage, open, trim, snapshot, durations } = trimFixture(true);
      const session = open();
      session.dispatchTimeline(trim('plain-sibling', 12_000_000));
      expect(durations(session)).toEqual([3_000_000, 4_000_000]);
      session.undo();
      expect(session.canRedo).toBe(true);

      const before = snapshot(session);
      storage.setItem.mockClear();
      storage.removeItem.mockClear();
      const transaction = trim('subject', 5_000_000);
      const extend = () =>
        route === 'timeline'
          ? session.dispatchTimeline(transaction)
          : session.dispatchCompound(transaction.label, {
              timeline: transaction,
              ...(route === 'companion document'
                ? { document: { ...session.visualProject, title: 'Uncommitted title' } }
                : {}),
            });
      expect(extend).toThrow(
        expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
      );
      expect(snapshot(session)).toStrictEqual(before);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();

      session.redo();
      expect(durations(session)).toEqual([3_000_000, 4_000_000]);
      const reopened = open();
      expect(reopened.projectRevisionId).toBe(session.projectRevisionId);
      expect(reopened.timelineProject).toStrictEqual(session.timelineProject);
      expect(reopened.visualProject).toStrictEqual(before.document);
    },
  );

  it('refuses an offline extension and persists and replays an inward trim', () => {
    const { assetId, storage, open, trim, snapshot, durations } = trimFixture(false);
    const session = open();
    session.setTrimMissingAssets(new Set([assetId]));
    const before = snapshot(session);
    storage.setItem.mockClear();
    storage.removeItem.mockClear();
    expect(() => session.dispatchTimeline(trim('subject', 5_000_000))).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
    );
    expect(snapshot(session)).toStrictEqual(before);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();

    session.dispatchTimeline(trim('subject', 3_000_000));
    expect(durations(session)).toEqual([2_000_000, 3_000_000]);
    session.undo();
    expect(session.timelineProject).toStrictEqual(before.timeline);
    session.redo();
    const reopened = open();
    expect(durations(reopened)).toEqual([2_000_000, 3_000_000]);
    expect(reopened.timelineProject).toStrictEqual(session.timelineProject);
    expect(reopened.projectRevisionId).toBe(session.projectRevisionId);
  });
});
