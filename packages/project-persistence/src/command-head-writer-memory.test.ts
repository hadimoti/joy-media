import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { CommandEnvelope, SpikeCommand } from '@joy-media/commands';
import { applyCommand } from '@joy-media/commands';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  makeVideoClip,
  SECOND_US,
  withClips,
} from '@joy-media/test-fixtures';
import {
  executeSqliteProjectCommand,
  redoSqliteProjectCommand,
  undoSqliteProjectCommand,
} from './command-head-writer.js';
import { SqliteProjectHeadStore } from './project-head-store.js';
import type { ProjectHeadReceipt } from './project-head-store.js';

const PROJECT_ID = 'synthetic-project';
const TARGET = { compositionId: 'root', trackId: 'track-0' } as const;

function withMemoryStore(
  run: (store: SqliteProjectHeadStore, database: DatabaseSync, revision: string) => void,
  timeline = emptySpikeProject(),
): void {
  const database = new DatabaseSync(':memory:');
  try {
    const store = new SqliteProjectHeadStore({ database });
    const seed = store.commit({
      projectId: PROJECT_ID,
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
    run(store, database, seed.resultingRevision);
  } finally {
    database.close();
  }
}

describe('SQLite command envelopes with an in-memory head', () => {
  it.each([
    { type: 'timeline.setTrackMuted', payload: { ...TARGET, muted: 'false' } },
    { type: 'timeline.setTrackSolo', payload: { ...TARGET, solo: 'false' } },
    { type: 'timeline.setTrackLocked', payload: { ...TARGET, locked: 'true' } },
    { type: 'property.setTrackEnabled', payload: { ...TARGET, enabled: 'false' } },
    { type: 'timeline.trimClipEnd', payload: { ...TARGET, clipId: 'clip', newEndUs: '1000000' } },
    { type: 'timeline.insertClip', payload: { ...TARGET, clip: null, requireUnlocked: 'true' } },
    { type: 'timeline.moveElements', payload: { compositionId: 'root', moves: [null] } },
    {
      type: 'timeline.setTrackSolo',
      payload: { ...TARGET, solo: true, restoreExplicitFalse: true },
    },
  ])('leaves the head and receipts unchanged for malformed payloads', (command) => {
    withMemoryStore((store, database, revision) => {
      const before = store.readHead(PROJECT_ID);
      const invalid: CommandEnvelope = {
        projectId: PROJECT_ID,
        expectedRevision: revision,
        requestId: 'invalid-agent-request',
        actor: { type: 'agent', id: 'synthetic-agent' },
        command: command as unknown as SpikeCommand,
      };
      expect(() => executeSqliteProjectCommand(store, invalid)).toThrowError(
        expect.objectContaining({ code: 'COMMAND_VALIDATION_INVALID_ENVELOPE' }),
      );
      expect(store.readHead(PROJECT_ID)).toEqual(before);
      expect(store.readReceipt(PROJECT_ID, invalid.requestId)).toBeUndefined();
      expect(database.prepare('SELECT COUNT(*) AS count FROM project_head_receipts').get()).toEqual(
        {
          count: 1,
        },
      );
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM project_head_command_history').get(),
      ).toEqual({ count: 0 });
      expect(database.prepare('SELECT COUNT(*) AS count FROM project_head_undo').get()).toEqual({
        count: 0,
      });
    });
  });

  it.each([
    {
      type: 'timeline.insertClip',
      payload: {
        ...TARGET,
        clip: makeVideoClip('new', 2 * SECOND_US, SECOND_US),
        requireUnlocked: 'true',
      },
    },
    {
      type: 'timeline.trimClipEnd',
      payload: { ...TARGET, clipId: 'clip-a', newEndUs: '1000000' },
    },
  ])('does not change a populated locked head for a malformed edit', (command) => {
    const initial = withClips(emptySpikeProject(), 'track-0', [
      makeVideoClip('clip-a', 0, 2 * SECOND_US),
    ]);
    const locked = applyCommand(initial, {
      type: 'timeline.setTrackLocked',
      payload: { ...TARGET, locked: true },
    }).project;
    withMemoryStore((store, database, revision) => {
      const before = store.readHead(PROJECT_ID);
      expect(() =>
        executeSqliteProjectCommand(store, {
          projectId: PROJECT_ID,
          expectedRevision: revision,
          requestId: 'malformed-locked-edit',
          actor: { type: 'agent', id: 'synthetic-agent' },
          command: command as unknown as SpikeCommand,
        }),
      ).toThrowError(expect.objectContaining({ code: 'COMMAND_VALIDATION_INVALID_ENVELOPE' }));
      expect(store.readHead(PROJECT_ID)).toEqual(before);
      expect(store.readReceipt(PROJECT_ID, 'malformed-locked-edit')).toBeUndefined();
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM project_head_command_history').get(),
      ).toEqual({ count: 0 });
    }, locked);
  });

  it('continues to undo and redo valid commands with metadata-only history requests', () => {
    withMemoryStore((store, _database, revision) => {
      const metadata = {
        projectId: PROJECT_ID,
        actor: { type: 'human' as const, id: 'synthetic-human' },
      };
      const applied = executeSqliteProjectCommand(store, {
        ...metadata,
        expectedRevision: revision,
        requestId: 'apply-valid',
        command: { type: 'timeline.setTrackMuted', payload: { ...TARGET, muted: true } },
      });
      const undone = undoSqliteProjectCommand(store, {
        ...metadata,
        expectedRevision: applied.resultingRevision,
        requestId: 'undo-valid',
      });
      expect(
        store.readHead(PROJECT_ID)?.bundle.timeline.compositions.root!.tracks[0]!.muted,
      ).toBeUndefined();
      redoSqliteProjectCommand(store, {
        ...metadata,
        expectedRevision: undone.resultingRevision,
        requestId: 'redo-valid',
      });
      expect(store.readHead(PROJECT_ID)?.bundle.timeline.compositions.root!.tracks[0]!.muted).toBe(
        true,
      );
    });
  });

  it('refuses an agent command if a human wins after its head read', () => {
    withMemoryStore((store, database, revision) => {
      const before = store.readHead(PROJECT_ID);
      const human: CommandEnvelope = {
        projectId: PROJECT_ID,
        expectedRevision: revision,
        requestId: 'human-request',
        actor: { type: 'human', id: 'synthetic-human' },
        command: { type: 'timeline.setTrackMuted', payload: { ...TARGET, muted: true } },
      };
      const agent: CommandEnvelope = {
        projectId: PROJECT_ID,
        expectedRevision: revision,
        requestId: 'agent-request',
        actor: { type: 'agent', id: 'synthetic-agent' },
        command: { type: 'timeline.setTrackSolo', payload: { ...TARGET, solo: true } },
      };
      const race: { receipt?: ProjectHeadReceipt } = {};
      const racingStore = {
        readHead(projectId: string) {
          const captured = store.readHead(projectId);
          race.receipt = executeSqliteProjectCommand(store, human);
          return captured;
        },
        readUndoHead: store.readUndoHead.bind(store),
        commitWithUndo: store.commitWithUndo.bind(store),
        readGuardedOperationReceipt: store.readGuardedOperationReceipt.bind(store),
        readCommandHistory: store.readCommandHistory.bind(store),
        adoptLegacyCommandHistory: store.adoptLegacyCommandHistory.bind(store),
      };

      let failure: unknown;
      try {
        executeSqliteProjectCommand(racingStore, agent);
      } catch (error) {
        failure = error;
      }
      expect(race.receipt).toBeDefined();
      expect(failure).toMatchObject({
        code: 'PROJECT_HEAD_STALE',
        currentRevision: race.receipt?.resultingRevision,
      });
      expect(store.readHead(PROJECT_ID)).toMatchObject({
        revision: race.receipt?.resultingRevision,
        bundle: { timeline: { compositions: { root: { tracks: [{ muted: true }, {}] } } } },
      });
      expect(store.readUndoHead(PROJECT_ID, race.receipt!.resultingRevision)?.bundle).toEqual(
        before?.bundle,
      );
      expect(store.readReceipt(PROJECT_ID, agent.requestId)).toBeUndefined();
      expect(database.prepare('SELECT COUNT(*) AS count FROM project_head_receipts').get()).toEqual(
        {
          count: 2,
        },
      );
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM project_head_command_history').get(),
      ).toEqual({ count: 1 });
      expect(executeSqliteProjectCommand(store, human)).toEqual(race.receipt);
      expect(() =>
        executeSqliteProjectCommand(store, {
          ...human,
          actor: { type: 'agent', id: human.actor.id },
        }),
      ).toThrowError(expect.objectContaining({ code: 'PROJECT_HEAD_REQUEST_CONFLICT' }));
      expect(store.readHead(PROJECT_ID)?.revision).toBe(race.receipt?.resultingRevision);
    });
  });
});
