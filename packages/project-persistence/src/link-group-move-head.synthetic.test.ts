import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { SpikeCommand } from '@joy-media/commands';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  makeVideoClip,
  SECOND_US,
  withClips,
} from '@joy-media/test-fixtures';
import { executeSqliteProjectCommand } from './command-head-writer.js';
import { SqliteProjectHeadStore } from './project-head-store.js';

describe('synthetic linked group shared head', () => {
  it('rejects matching caller-supplied identities without committing a new head', () => {
    const database = new DatabaseSync(':memory:');
    try {
      const store = new SqliteProjectHeadStore({ database });
      const video = { ...makeVideoClip('v', SECOND_US, SECOND_US), linkIdentity: 'v-incarnation' };
      const audio = {
        ...makeVideoClip('a', 2 * SECOND_US, SECOND_US),
        linkIdentity: 'a-incarnation',
      };
      const group = {
        id: 'g',
        compositionId: 'root',
        clipIds: ['v', 'a'],
        identityVersion: 1 as const,
        memberIdentities: [
          { clipId: 'v', identity: video.linkIdentity },
          { clipId: 'a', identity: audio.linkIdentity },
        ],
      };
      const timeline = {
        ...withClips(withClips(emptySpikeProject(), 'track-0', [video]), 'track-1', [audio]),
        linkGroups: [group],
      };
      const seed = store.commit({
        projectId: 'synthetic-project',
        expectedRevision: null,
        requestKey: 'seed',
        policyDigest: 'synthetic',
        operationDigest: 'seed',
        bundle: {
          timeline,
          visual: createLegacyAnimationFixture(),
          lookInstances: { id: 'looks', schemaVersion: 1, instances: {} },
        },
      });
      const metadata = {
        projectId: 'synthetic-project',
        actor: { type: 'human' as const, id: 'synthetic' },
      };
      const command: SpikeCommand = {
        type: 'timeline.moveLinkedGroup',
        payload: {
          compositionId: 'root',
          expectedGroup: group,
          deltaUs: SECOND_US,
          expectedMembers: [
            { trackId: 'track-0', clip: video },
            { trackId: 'track-1', clip: audio },
          ],
        },
      };
      for (const expectedRevision of [seed.resultingRevision, 'stale-revision']) {
        expect(() =>
          executeSqliteProjectCommand(store, {
            ...metadata,
            expectedRevision,
            requestId: `move-${expectedRevision}`,
            command: JSON.parse(JSON.stringify(command)),
          }),
        ).toThrowError(
          expect.objectContaining({ code: 'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE' }),
        );
      }
      const restore: SpikeCommand = {
        type: 'timeline.insertClip',
        payload: {
          compositionId: 'root',
          trackId: 'track-0',
          clip: { ...video, id: 'fabricated', startUs: 8 * SECOND_US },
          restoreLinkGroup: { index: 0, group: { ...group, clipIds: ['v', 'a', 'fabricated'] } },
        },
      };
      expect(() =>
        executeSqliteProjectCommand(store, {
          ...metadata,
          expectedRevision: seed.resultingRevision,
          requestId: 'restore',
          command: restore,
        }),
      ).toThrowError(
        expect.objectContaining({ code: 'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE' }),
      );
      const head = store.readHead(metadata.projectId)!;
      expect(head.revision).toBe(seed.resultingRevision);
      expect(head.bundle.timeline).toEqual(timeline);
    } finally {
      database.close();
    }
  });
});
