import { DatabaseSync } from 'node:sqlite';
import {
  executeSqliteProjectCommand,
  redoSqliteProjectCommand,
  undoSqliteProjectCommand,
} from './command-head-writer.js';
import type { ProjectDocumentBundle } from './project-package.js';
import { SqliteProjectHeadStore } from './project-head-store.js';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';

const maskProjectId = 'mask-coverage';
const maskDurationUs = 3_000_000;
const maskTarget = { compositionId: 'root', trackId: 'track-0', clipId: 'clip' };

function maskBundle(durationUs: number, attached = false): ProjectDocumentBundle {
  const visual = createLegacyAnimationFixture();
  return {
    timeline: withClips(emptySpikeProject(), maskTarget.trackId, [
      makeVideoClip(maskTarget.clipId, 0, durationUs, { assetId: 'original', sourceInUs: 0 }),
    ]),
    visual: {
      ...visual,
      assets: {
        ...visual.assets,
        original: {
          id: 'original',
          kind: 'video',
          displayName: 'Original',
          sha256: 'a'.repeat(64),
          bytes: 20,
          descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
        },
        'short-mask': {
          id: 'short-mask',
          kind: 'video',
          displayName: 'Mask result',
          sha256: 'b'.repeat(64),
          bytes: 11,
          descriptor: { mimeType: 'video/webm', durationUs: maskDurationUs },
        },
      },
      pluginData: {
        ...visual.pluginData,
        // Exact serialized form written by the editor's writeVideoMaskSource.
        ...(attached ? { 'joy.videoMaskSource': { [maskTarget.clipId]: 'short-mask' } } : {}),
      },
    },
    lookInstances: { id: 'looks', schemaVersion: 1, instances: {} },
  };
}

function maskCommit(
  store: SqliteProjectHeadStore,
  bundle: ProjectDocumentBundle,
  expectedRevision: string | null,
  requestKey: string,
) {
  return store.commit({
    projectId: maskProjectId,
    expectedRevision,
    requestKey,
    operationDigest: requestKey,
    policyDigest: 'source-coverage-test',
    bundle,
  });
}

function expectNoRecordedCommand(database: DatabaseSync) {
  for (const table of ['project_head_undo', 'project_head_command_history']) {
    expect(database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
  }
}

describe('5A-07 SQLite saved-head source coverage', () => {
  it.each([maskDurationUs - 1, maskDurationUs])(
    'checks native remap holding source time %i us with exact history at a valid sample',
    (sourceTimeUs) => {
      const database = new DatabaseSync(':memory:');
      try {
        const store = new SqliteProjectHeadStore({ database });
        const bundle = maskBundle(maskDurationUs, true);
        const seed = maskCommit(store, bundle, null, 'seed');
        const head = store.readHead(maskProjectId);
        const request = {
          projectId: maskProjectId,
          expectedRevision: seed.resultingRevision,
          actor: { type: 'human' as const, id: 'coverage-test' },
        };
        const hold = (requestId: string) =>
          executeSqliteProjectCommand(store, {
            ...request,
            requestId,
            command: {
              type: 'timeline.setTimeRemap',
              payload: {
                ...maskTarget,
                timeRemap: {
                  version: 2,
                  direction: 'forward',
                  keyframes: [{ timeUs: 0, sourceTimeUs, interpolation: 'hold' }],
                },
              },
            },
          });
        if (sourceTimeUs === maskDurationUs) {
          expect(() => hold('at-eof')).toThrow(/source|coverage|duration/i);
          expect(store.readHead(maskProjectId)).toEqual(head);
          expect(store.readReceipt(maskProjectId, 'at-eof')).toBeUndefined();
          expectNoRecordedCommand(database);
          return;
        }

        const valid = hold('last-sample');
        const changed = store.readHead(maskProjectId)!.bundle;
        const undone = undoSqliteProjectCommand(store, {
          ...request,
          expectedRevision: valid.resultingRevision,
          requestId: 'undo-sample',
        });
        expect(store.readHead(maskProjectId)!.bundle).toEqual(head!.bundle);
        redoSqliteProjectCommand(store, {
          ...request,
          expectedRevision: undone.resultingRevision,
          requestId: 'redo-sample',
        });
        expect(store.readHead(maskProjectId)!.bundle).toEqual(changed);
      } finally {
        database.close();
      }
    },
  );

  it.each(['root', 'nested'] as const)(
    'refuses a transition-only save past a reversed mask in %s, without consuming its receipt',
    (location) => {
      const database = new DatabaseSync(':memory:');
      try {
        const store = new SqliteProjectHeadStore({ database });
        const clipTimeline = withClips(emptySpikeProject(), maskTarget.trackId, [
          makeVideoClip('left', 0, 2_000_000, { assetId: 'original', sourceInUs: 0 }),
          {
            ...makeVideoClip('clip', 2_000_000, 1_000_000, {
              assetId: 'original',
              sourceInUs: 2_499_999,
            }),
            reversed: true,
          },
        ]);
        const child = { ...clipTimeline.compositions.root!, id: 'child', durationUs: 3_000_000 };
        const parent = withClips(emptySpikeProject(), maskTarget.trackId, [
          {
            id: 'instance-a',
            kind: 'composition',
            compositionId: 'child',
            startUs: 0,
            durationUs: 3_000_000,
            childOffsetUs: 0,
          },
          {
            id: 'instance-b',
            kind: 'composition',
            compositionId: 'child',
            startUs: 3_000_000,
            durationUs: 3_000_000,
            childOffsetUs: 0,
          },
        ]);
        const timeline =
          location === 'root'
            ? clipTimeline
            : {
                ...parent,
                compositions: { ...parent.compositions, child },
              };
        const bundle = { ...maskBundle(1_000_000, true), timeline };
        const seed = maskCommit(store, bundle, null, 'seed');
        const head = store.readHead(maskProjectId);
        const save = (durationUs: number) =>
          maskCommit(
            store,
            {
              ...bundle,
              visual: {
                ...bundle.visual,
                transitions: [
                  {
                    id: 'fade',
                    trackId: maskTarget.trackId,
                    leftClipId: 'left',
                    rightClipId: 'clip',
                    durationUs,
                    type: 'dissolve',
                  },
                ],
              },
            },
            seed.resultingRevision,
            'dissolve',
          );
        expect(() => save(500_001)).toThrow(/source|coverage|duration/i);
        expect(store.readHead(maskProjectId)).toEqual(head);
        expect(store.readReceipt(maskProjectId, 'dissolve')).toBeUndefined();
        expectNoRecordedCommand(database);
        expect(save(500_000).resultingRevision).not.toBe(seed.resultingRevision);
      } finally {
        database.close();
      }
    },
  );

  it.each([3_000_000, 3_000_001])(
    'checks map-only save of an existing video mask against a %i us clip',
    (durationUs) => {
      const database = new DatabaseSync(':memory:');
      try {
        const store = new SqliteProjectHeadStore({ database });
        const bundle = maskBundle(durationUs);
        const seed = maskCommit(store, bundle, null, 'seed');
        const head = store.readHead(maskProjectId);
        const bound = {
          ...bundle,
          visual: {
            ...bundle.visual,
            pluginData: {
              ...bundle.visual.pluginData,
              'joy.videoMaskSource': { clip: 'short-mask' },
            },
          },
        };
        const commit = () => maskCommit(store, bound, seed.resultingRevision, 'attach-mask');
        if (durationUs === maskDurationUs) {
          expect(commit().resultingRevision).not.toBe(seed.resultingRevision);
          expect(store.readHead(maskProjectId)?.bundle.visual.pluginData).toEqual(
            bound.visual.pluginData,
          );
        } else {
          expect(commit).toThrow(/source|coverage|duration/i);
          expect(store.readHead(maskProjectId)).toEqual(head);
          expect(store.readReceipt(maskProjectId, 'attach-mask')).toBeUndefined();
          expectNoRecordedCommand(database);
        }
      } finally {
        database.close();
      }
    },
  );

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

describe('5A-07 SQLite neutral legacy split', () => {
  it('commits and replays a neutral split of an existing overrun', () => {
    const projectId = 'coverage-split';
    const database = new DatabaseSync(':memory:');
    try {
      const store = new SqliteProjectHeadStore({ database });
      const visual = createLegacyAnimationFixture();
      const clip = makeVideoClip('clip', 0, 6_000_000, { assetId: 'original', sourceInUs: 0 });
      const timeline = withClips(emptySpikeProject(), 'track-0', [clip]);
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
            },
          },
          lookInstances: { id: 'looks', schemaVersion: 1, instances: {} },
        },
      });
      const before = store.readHead(projectId)!;
      expect(before.revision).toBe(seed.resultingRevision);
      const actor = { type: 'human' as const, id: 'coverage-test' };
      const applied = executeSqliteProjectCommand(store, {
        projectId,
        requestId: 'split',
        expectedRevision: seed.resultingRevision,
        actor,
        command: {
          type: 'timeline.splitClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: 'clip',
            atUs: 3_000_000,
            newClipId: 'right',
          },
        },
      });
      const after = store.readHead(projectId)!;
      expect(after.revision).toBe(applied.resultingRevision);
      expect(after.bundle.timeline.compositions.root!.tracks[0]!.clips).toEqual([
        { ...clip, durationUs: 3_000_000 },
        { ...clip, id: 'right', startUs: 3_000_000, durationUs: 3_000_000, sourceInUs: 3_000_000 },
      ]);
      const undone = undoSqliteProjectCommand(store, {
        projectId,
        requestId: 'undo-split',
        expectedRevision: applied.resultingRevision,
        actor,
      });
      expect(store.readHead(projectId)).toMatchObject({
        revision: undone.resultingRevision,
        bundle: before.bundle,
      });
      const redone = redoSqliteProjectCommand(store, {
        projectId,
        requestId: 'redo-split',
        expectedRevision: undone.resultingRevision,
        actor,
      });
      expect(store.readHead(projectId)).toMatchObject({
        revision: redone.resultingRevision,
        bundle: after.bundle,
      });
    } finally {
      database.close();
    }
  });
});
