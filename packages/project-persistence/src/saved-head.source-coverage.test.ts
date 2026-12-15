import { DatabaseSync } from 'node:sqlite';
import { executeSqliteProjectCommand } from './command-head-writer.js';
import { SqliteProjectHeadStore } from './project-head-store.js';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';

describe('5A-07 SQLite saved-head source coverage', () => {
  it('cannot publish a timed relink without verified coverage or write receipts and Undo', () => {
    const projectId = 'coverage-probe';
    const database = new DatabaseSync(':memory:');
    try {
      const store = new SqliteProjectHeadStore({ database });
      const visual = createLegacyAnimationFixture();
      const timeline = withClips(emptySpikeProject(), 'track-0', [
        makeVideoClip('clip', 0, 4_000_000, { assetId: 'original', sourceInUs: 0 }),
      ]);
      const seed = store.commit({
        projectId,
        requestKey: 'seed',
        expectedRevision: null,
        policyDigest: 'source-coverage-test',
        operationDigest: 'seed',
        bundle: {
          timeline,
          visual: {
            ...visual,
            assets: {
              ...visual.assets,
              original: {
                id: 'original',
                kind: 'video',
                displayName: 'Original',
                descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
              },
              short: {
                id: 'short',
                kind: 'video',
                displayName: 'Unmeasured replacement',
                descriptor: { mimeType: 'video/mp4' },
              },
            },
          },
          lookInstances: { id: 'looks', schemaVersion: 1, instances: {} },
        },
      });
      const head = store.readHead(projectId);
      expect(() =>
        executeSqliteProjectCommand(store, {
          projectId,
          requestId: 'relink-unmeasured',
          expectedRevision: seed.resultingRevision,
          actor: { type: 'human', id: 'coverage-test' },
          command: {
            type: 'timeline.setClipAsset',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: 'clip',
              assetId: 'short',
            },
          },
        }),
      ).toThrow(/source|coverage|duration/i);
      expect(store.readHead(projectId)).toEqual(head);
      expect(store.readReceipt(projectId, 'relink-unmeasured')).toBeUndefined();
      expect(database.prepare('SELECT COUNT(*) AS count FROM project_head_undo').get()).toEqual({
        count: 0,
      });
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM project_head_command_history').get(),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });
});
