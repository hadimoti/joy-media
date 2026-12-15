import { describe, expect, it, vi } from 'vitest';
import type { CommandTransaction } from '@joy-media/commands';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';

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
});
