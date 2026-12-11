import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { emptyLookInstancesDocument } from '@joy-media/project-schema';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import { readSavedProjectHeadFromDatabase, SqliteProjectHeadStore } from './project-head-store.js';

describe('storyboard folder head serialization', () => {
  it('preserves edited cards, unknown fields and the committed revision on a fresh read', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = new SqliteProjectHeadStore({ database: db });
      const projectId = 'storyboard-memory-project';
      const card = { id: 'card-a', caption: 'Before', durationUs: 100, futureCard: { keep: 1 } };
      const visual = {
        ...createLegacyAnimationFixture(),
        futureProject: { keep: true },
        storyboard: { version: 1 as const, futureBoard: ['keep'], cards: [card] },
      };
      const bundle = {
        timeline: emptySpikeProject(),
        visual,
        lookInstances: emptyLookInstancesDocument(projectId),
      };
      const seed = store.commit({
        projectId,
        requestKey: 'seed',
        expectedRevision: null,
        policyDigest: 'policy',
        operationDigest: 'seed',
        bundle,
      });
      const edited = {
        ...visual,
        storyboard: {
          ...visual.storyboard,
          cards: [{ ...card, caption: 'After', durationUs: 250 }],
        },
      };
      const saved = store.commit({
        projectId,
        requestKey: 'edit',
        expectedRevision: seed.resultingRevision,
        policyDigest: 'policy',
        operationDigest: 'edit',
        bundle: { ...bundle, visual: edited },
      });
      store.close(); // Borrowed connection stays open, as in the folder worker.

      const reopened = readSavedProjectHeadFromDatabase(db, projectId);
      expect(saved.resultingRevision).not.toBe(seed.resultingRevision);
      expect(reopened?.revision).toBe(saved.resultingRevision);
      expect(reopened?.bundle.visual).toEqual(edited);
      expect(reopened?.bundle.visual).toMatchObject({
        futureProject: { keep: true },
        storyboard: {
          version: 1,
          futureBoard: ['keep'],
          cards: [{ ...card, caption: 'After', durationUs: 250 }],
        },
      });
      expect(reopened?.bundle.timeline).toEqual(bundle.timeline);
    } finally {
      db.close();
    }
  });
});
