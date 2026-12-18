import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CommandEnvelope } from '@joy-media/commands';
import { applyCommand } from '@joy-media/commands';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  makeVideoClip,
  SECOND_US,
  withClips,
} from '@joy-media/test-fixtures';
import type { ProjectDocumentBundle } from './project-package.js';
import {
  executeSqliteProjectCommand,
  readExactSqliteProjectCommandReceipt,
  redoSqliteProjectCommand,
  undoSqliteProjectCommand,
} from './command-head-writer.js';
import { ProjectFolderLegacyAdmissionError } from './project-folder-admission.js';
import {
  ProjectHeadRequestConflictError,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
} from './project-head-store.js';

const PROJECT_ID = 'catalog-project';

function bundle(): ProjectDocumentBundle {
  const result = {
    timeline: { ...emptySpikeProject(), futureTimelineField: { keep: true } },
    visual: createLegacyAnimationFixture(),
    lookInstances: { id: 'looks', schemaVersion: 1 as const, instances: {} },
    graph: { schemaVersion: 1 as const, nodes: [], edges: [] },
    artifacts: { artifacts: {}, versions: {} },
    futureBundleField: { keep: 'unchanged' },
  };
  return result;
}

function envelope(expectedRevision: string, actor: CommandEnvelope['actor']): CommandEnvelope {
  return {
    projectId: PROJECT_ID,
    expectedRevision,
    requestId: `${actor.type}-request`,
    actor,
    command: {
      type: 'timeline.renameTrack',
      payload: { compositionId: 'root', trackId: 'track-0', newName: actor.id },
    },
  };
}

function withStores(
  run: (first: SqliteProjectHeadStore, second: SqliteProjectHeadStore, filePath: string) => void,
): void {
  const directory = mkdtempSync(join(tmpdir(), 'joy-ops01-t1-'));
  const filePath = join(directory, 'head.sqlite3');
  verifiedEmptyFixtureBackup(filePath);
  const first = new SqliteProjectHeadStore(filePath);
  const second = new SqliteProjectHeadStore(filePath);
  try {
    run(first, second, filePath);
  } finally {
    first.close();
    second.close();
    for (const suffix of ['', '-wal', '-shm', '.initial-backup', '.verified-backup']) {
      const fixtureFile = `${filePath}${suffix}`;
      if (existsSync(fixtureFile)) rmSync(fixtureFile);
    }
    rmdirSync(directory);
  }
}

async function withProcessStores(
  run: (
    first: SqliteProjectHeadStore,
    second: SqliteProjectHeadStore,
    filePath: string,
  ) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'joy-ops01-t2-process-'));
  const filePath = join(directory, 'head.sqlite3');
  verifiedEmptyFixtureBackup(filePath);
  const first = new SqliteProjectHeadStore(filePath);
  const second = new SqliteProjectHeadStore(filePath);
  try {
    await buildProcessFixture(filePath);
    await run(first, second, filePath);
  } finally {
    first.close();
    second.close();
    for (const suffix of [
      '',
      '-wal',
      '-shm',
      '.initial-backup',
      '.verified-backup',
      '.runner.mjs',
      '.apply-a',
      '.apply-b',
      '.undo-a',
      '.undo-b',
    ]) {
      const file = `${filePath}${suffix}`;
      if (existsSync(file)) rmSync(file);
    }
    rmdirSync(directory);
  }
}

function verifiedEmptyFixtureBackup(filePath: string): void {
  const backupPath = `${filePath}.initial-backup`;
  const source = new DatabaseSync(filePath);
  try {
    source.prepare('VACUUM INTO ?').run(backupPath);
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    try {
      expect(backup.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      expect(
        backup.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'").get(),
      ).toEqual({ count: 0 });
      const digest = createHash('sha256').update(readFileSync(backupPath)).digest('hex');
      expect(createHash('sha256').update(readFileSync(backupPath)).digest('hex')).toBe(digest);
    } finally {
      backup.close();
    }
  } finally {
    source.close();
  }
}

function verifiedFixtureBackup(filePath: string): void {
  const backupPath = `${filePath}.verified-backup`;
  const source = new DatabaseSync(filePath);
  try {
    source.prepare('VACUUM INTO ?').run(backupPath);
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    try {
      expect(backup.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      for (const table of [
        'project_heads',
        'project_head_undo',
        'project_head_command_history',
        'project_head_receipts',
      ]) {
        expect(backup.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()).toEqual(
          source.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all(),
        );
      }
      const digest = createHash('sha256').update(readFileSync(backupPath)).digest('hex');
      expect(createHash('sha256').update(readFileSync(backupPath)).digest('hex')).toBe(digest);
    } finally {
      backup.close();
    }
  } finally {
    source.close();
  }
}

async function buildProcessFixture(filePath: string): Promise<void> {
  const require = createRequire(import.meta.url);
  const esbuildPath = require.resolve('esbuild', {
    paths: [dirname(require.resolve('vitest/node'))],
  });
  const esbuild = require(esbuildPath) as { build(options: object): Promise<unknown> };
  const sourceDirectory = dirname(fileURLToPath(import.meta.url));
  const root = resolve(sourceDirectory, '../../..');
  await esbuild.build({
    entryPoints: [join(sourceDirectory, 'command-head-writer-process.fixture.ts')],
    outfile: `${filePath}.runner.mjs`,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    logLevel: 'silent',
    alias: {
      '@joy-media/commands': join(root, 'packages/commands/src/index.ts'),
      '@joy-media/project-schema': join(root, 'packages/project-schema/src/index.ts'),
      '@joy-media/audio-core': join(root, 'packages/audio-core/src/index.ts'),
    },
  });
}

async function processFixture(
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [`${args[1]}.runner.mjs`, ...args], {
    windowsHide: true,
    env: {
      SystemRoot: process.env['SystemRoot'],
      PATH: process.env['PATH'],
      TEMP: process.env['TEMP'],
      TMP: process.env['TMP'],
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Fixture process timed out'));
    }, 25_000);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      resolve({ code, stdout, stderr });
    });
  });
}

function seed(store: SqliteProjectHeadStore): string {
  return store.commit({
    projectId: PROJECT_ID,
    expectedRevision: null,
    requestKey: 'seed',
    policyDigest: 'fixture',
    operationDigest: 'fixture',
    bundle: bundle(),
  }).resultingRevision;
}

describe('SQLite command head writer', () => {
  it.each(['explicit zero', 'implicit zero', 'no document'] as const)(
    'projects a revision-bound large Slip through exact saved Undo and Redo with %s',
    (binding) => {
      const database = new DatabaseSync(':memory:');
      try {
        const store = new SqliteProjectHeadStore({ database });
        const base = bundle();
        const clip = makeVideoClip('slipped', 1_000_000, 1_000_000, {
          assetId: 'original',
          sourceInUs: 0,
        });
        const actor = { type: 'human', id: 'slip-test' } as const;
        const source = {
          kind: 'video' as const,
          sha256: 'a'.repeat(64),
          bytes: 42,
          durationUs: 6_000_000,
        };
        const timeline = withClips(base.timeline, 'track-0', [clip]);
        const input = {
          ...base,
          timeline,
          visual: {
            ...base.visual,
            assets: {
              ...base.visual.assets,
              original: {
                id: clip.assetId,
                kind: source.kind,
                sha256: source.sha256,
                bytes: source.bytes,
                displayName: 'Original',
                descriptor: { mimeType: 'video/mp4', durationUs: source.durationUs },
              },
            },
            ...(binding === 'no document'
              ? {}
              : {
                  universalTimeline: {
                    schemaVersion: 1 as const,
                    items: [
                      {
                        id: clip.id,
                        compositionId: 'root',
                        trackId: 'track-0',
                        elementKind: 'video' as const,
                        source: { kind: 'asset' as const, id: clip.assetId },
                        ...(binding === 'explicit zero' ? { sourceInUs: clip.sourceInUs } : {}),
                        startUs: clip.startUs,
                        durationUs: clip.durationUs,
                        withinTrackOrder: 0,
                      },
                    ],
                  },
                }),
          },
        };
        const seeded = store.commit({
          projectId: PROJECT_ID,
          expectedRevision: null,
          requestKey: 'seed',
          policyDigest: 'fixture',
          operationDigest: 'fixture',
          bundle: input,
        });
        const command: Extract<CommandEnvelope['command'], { type: 'timeline.slipClip' }> = {
          type: 'timeline.slipClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: clip.id,
            before: clip,
            newSourceInUs: 4_000_000,
            source,
          },
        };
        const request = {
          projectId: PROJECT_ID,
          expectedRevision: seeded.resultingRevision,
          requestId: 'slip',
          actor,
          command,
        };
        expect(() =>
          executeSqliteProjectCommand(store, {
            ...request,
            requestId: 'wrong-source',
            command: {
              ...command,
              payload: { ...command.payload, source: { ...source, bytes: 43 } },
            },
          }),
        ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }));
        expect(store.readReceipt(PROJECT_ID, 'wrong-source')).toBeUndefined();
        const applied = executeSqliteProjectCommand(store, request);
        expect(executeSqliteProjectCommand(store, request)).toEqual(applied);
        const after = store.readHead(PROJECT_ID)!.bundle;
        expect(after.timeline.compositions.root!.tracks[0]!.clips[0]).toEqual({
          ...clip,
          sourceInUs: 4_000_000,
        });
        if (binding === 'no document') {
          expect(after.visual.universalTimeline).toBeUndefined();
        } else {
          expect(after.visual.universalTimeline?.items[0]).toMatchObject({
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            sourceInUs: 4_000_000,
          });
        }
        const undone = undoSqliteProjectCommand(store, {
          projectId: PROJECT_ID,
          expectedRevision: applied.resultingRevision,
          requestId: 'undo',
          actor,
        });
        expect(store.readHead(PROJECT_ID)!.bundle).toEqual(input);
        redoSqliteProjectCommand(store, {
          projectId: PROJECT_ID,
          expectedRevision: undone.resultingRevision,
          requestId: 'redo',
          actor,
        });
        expect(store.readHead(PROJECT_ID)!.bundle).toEqual(after);
      } finally {
        database.close();
      }
    },
  );

  it.each(['unbound', 'tag-only', 'bound-text'] as const)(
    'limits other media in paired commands and preserves exact history with %s authority',
    (kind) => {
      const database = new DatabaseSync(':memory:');
      try {
        const store = new SqliteProjectHeadStore({ database });
        const base = bundle();
        const clip = makeVideoClip('range-clip', 2_000_000, 3_000_000, {
          assetId: 'other-original',
          sourceInUs: 0,
        });
        const input = {
          ...base,
          timeline: withClips(base.timeline, 'track-0', [clip]),
          visual: {
            ...base.visual,
            assets: {
              ...base.visual.assets,
              [clip.assetId]: { id: clip.assetId, kind: 'other' as const, displayName: 'Non-file' },
            },
            pluginData: {
              ...base.visual.pluginData,
              ...(kind === 'unbound' ? {} : { 'joy.timelineElementKinds': { [clip.id]: 'text' } }),
              ...(kind === 'bound-text'
                ? { 'joy.clipObjects': { [clip.id]: 'legacy-title' } }
                : {}),
            },
          },
        };
        const saved = store.commit({
          projectId: PROJECT_ID,
          expectedRevision: null,
          requestKey: 'seed',
          policyDigest: 'fixture',
          operationDigest: 'fixture',
          bundle: input,
        });
        const actor = { type: 'human', id: 'trim-test' } as const;
        const baseHead = store.readHead(PROJECT_ID)!;
        if (kind === 'bound-text') {
          const before = database.prepare('SELECT total_changes() AS n').get();
          expect(() =>
            store.commit({
              projectId: PROJECT_ID,
              expectedRevision: saved.resultingRevision,
              requestKey: 'detach-and-extend',
              policyDigest: 'fixture',
              operationDigest: 'detach-and-extend',
              bundle: {
                ...input,
                timeline: withClips(input.timeline, 'track-0', [
                  { ...clip, durationUs: 4_000_000 },
                ]),
                visual: {
                  ...input.visual,
                  pluginData: { ...input.visual.pluginData, 'joy.clipObjects': {} },
                },
              },
            }),
          ).toThrow();
          expect(store.readHead(PROJECT_ID)).toEqual(baseHead);
          expect(database.prepare('SELECT total_changes() AS n').get()).toEqual(before);
        }
        const extend = {
          ...envelope(saved.resultingRevision, actor),
          requestId: 'extend',
          command: {
            type: 'timeline.trimClipEnd' as const,
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: clip.id,
              newEndUs: 6_000_000,
            },
          },
        };
        if (kind !== 'bound-text') {
          expect(() => executeSqliteProjectCommand(store, extend)).toThrow(
            expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
          );
          expect(store.readHead(PROJECT_ID)).toEqual(baseHead);
          expect(store.readReceipt(PROJECT_ID, extend.requestId)).toBeUndefined();
          for (const table of ['project_head_undo', 'project_head_command_history'])
            expect(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
              count: 0,
            });
        }
        const endUs = kind === 'bound-text' ? 6_000_000 : 4_000_000;
        const applied = executeSqliteProjectCommand(store, {
          ...extend,
          requestId: 'edit',
          command: { ...extend.command, payload: { ...extend.command.payload, newEndUs: endUs } },
        });
        const after = store.readHead(PROJECT_ID)!;
        expect(after.bundle.timeline.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
          durationUs: endUs - clip.startUs,
          sourceInUs: 0,
        });
        const undone = undoSqliteProjectCommand(store, {
          projectId: PROJECT_ID,
          expectedRevision: applied.resultingRevision,
          requestId: 'undo',
          actor,
        });
        expect(store.readHead(PROJECT_ID)!.bundle).toEqual(baseHead.bundle);
        redoSqliteProjectCommand(store, {
          projectId: PROJECT_ID,
          expectedRevision: undone.resultingRevision,
          requestId: 'redo',
          actor,
        });
        expect(store.readHead(PROJECT_ID)!.bundle).toEqual(after.bundle);
      } finally {
        database.close();
      }
    },
  );

  it('R4-04 clears reused attribution on failure and an ignoring fake commit', () => {
    withStores((first) => {
      const command = envelope(seed(first), { type: 'agent', id: 'Agent' });
      const firstAttribution: { disposition?: 'new' | 'replay' } = {};
      const receipt = executeSqliteProjectCommand(first, command, firstAttribution);
      expect(firstAttribution.disposition).toBe('new');
      expect(() =>
        executeSqliteProjectCommand(first, { ...command, requestId: 'r4-stale' }, firstAttribution),
      ).toThrow();
      expect(firstAttribution.disposition).toBeUndefined();
      const replayAttribution: { disposition?: 'new' | 'replay' } = {};
      expect(executeSqliteProjectCommand(first, command, replayAttribution)).toEqual(receipt);
      expect(replayAttribution.disposition).toBe('replay');
      const next = {
        ...envelope(receipt.resultingRevision, { type: 'agent', id: 'Other' }),
        requestId: 'attr-unattributed-request',
      };
      const fake = {
        readHead: first.readHead.bind(first),
        readUndoHead: first.readUndoHead.bind(first),
        readGuardedOperationReceipt: first.readGuardedOperationReceipt.bind(first),
        readCommandHistory: first.readCommandHistory.bind(first),
        adoptLegacyCommandHistory: first.adoptLegacyCommandHistory.bind(first),
        commitWithUndo: (
          request: Parameters<typeof first.commitWithUndo>[0],
          history?: Parameters<typeof first.commitWithUndo>[1],
        ) => first.commitWithUndo(request, history),
      };
      const unknown: { disposition?: 'new' | 'replay' } = { disposition: 'new' };
      executeSqliteProjectCommand(fake, next, unknown);
      expect(first.readHead(PROJECT_ID)!.revision).not.toBe(receipt.resultingRevision);
      expect(unknown.disposition).toBeUndefined();
    });
  });

  it('retains a CLI color Undo and Redo across a disjoint Desktop snapshot and reopen', () => {
    withStores((first, _second, filePath) => {
      const base = seed(first);
      const command: CommandEnvelope = {
        projectId: PROJECT_ID,
        expectedRevision: base,
        requestId: 'cli-color',
        actor: { type: 'agent', id: 'joy-cli' },
        command: {
          type: 'timeline.setTrackLabelColor',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            labelColor: 'forest',
          },
        },
      };
      const applied = executeSqliteProjectCommand(first, command);
      const current = first.readHead(PROJECT_ID)!.bundle;
      const root = current.timeline.compositions.root!;
      const snapshot: ProjectDocumentBundle = {
        ...current,
        timeline: {
          ...current.timeline,
          compositions: {
            ...current.timeline.compositions,
            root: {
              ...root,
              tracks: root.tracks.map((track) =>
                track.id === 'track-1' ? { ...track, labelColor: 'rose' as const } : track,
              ),
            },
          },
        },
        visual: {
          ...current.visual,
          timelineTrackDeck: {
            schemaVersion: 1,
            rows: [
              {
                compositionId: 'root',
                trackId: 'track-1',
                family: 'visual',
                name: 'Track 1',
                order: 1,
                enabled: true,
                locked: false,
                labelColor: 'rose',
              },
            ],
          },
        },
      };
      const saveRequest = {
        projectId: PROJECT_ID,
        expectedRevision: applied.resultingRevision,
        requestKey: 'desktop-save',
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        bundle: snapshot,
      };
      const saved = first.commit(saveRequest);
      expect(first.commit(saveRequest)).toEqual(saved);
      const reopened = new SqliteProjectHeadStore(filePath);
      try {
        const undoRequest = {
          projectId: PROJECT_ID,
          expectedRevision: saved.resultingRevision,
          requestId: 'undo-color',
          actor: command.actor,
        };
        const undone = undoSqliteProjectCommand(reopened, undoRequest);
        expect(
          reopened
            .readHead(PROJECT_ID)!
            .bundle.timeline.compositions.root!.tracks.map((track) => track.labelColor),
        ).toEqual([undefined, 'rose']);
        expect(
          reopened.readHead(PROJECT_ID)!.bundle.visual.timelineTrackDeck!.rows[0]!.labelColor,
        ).toBe('rose');
        expect(undoSqliteProjectCommand(reopened, undoRequest)).toEqual(undone);
        const redone = redoSqliteProjectCommand(reopened, {
          ...undoRequest,
          expectedRevision: undone.resultingRevision,
          requestId: 'redo-color',
        });
        expect(reopened.readHead(PROJECT_ID)).toMatchObject({
          revision: redone.resultingRevision,
          bundle: snapshot,
        });
        expect(executeSqliteProjectCommand(reopened, command)).toEqual(applied);
      } finally {
        reopened.close();
      }
    });
  });

  it('carries both applied and redo branches across a disjoint Desktop snapshot', () => {
    withStores((store) => {
      const base = seed(store);
      const actor = { type: 'agent', id: 'joy-cli' } as const;
      const apply = (revision: string, trackId: string, requestId: string) =>
        executeSqliteProjectCommand(store, {
          projectId: PROJECT_ID,
          expectedRevision: revision,
          requestId,
          actor,
          command: {
            type: 'timeline.setTrackLabelColor',
            payload: {
              compositionId: 'root',
              trackId,
              labelColor: 'forest',
            },
          },
        });
      const first = apply(base, 'track-0', 'first-color');
      const second = apply(first.resultingRevision, 'track-1', 'second-color');
      const undoneSecond = undoSqliteProjectCommand(store, {
        projectId: PROJECT_ID,
        expectedRevision: second.resultingRevision,
        requestId: 'undo-second',
        actor,
      });
      const old = store.readHead(PROJECT_ID)!.bundle;
      const saved = store.commit({
        projectId: PROJECT_ID,
        expectedRevision: undoneSecond.resultingRevision,
        requestKey: 'desktop-branch-save',
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        bundle: { ...old, visual: { ...old.visual, title: 'Human title' } },
      });
      const redo = redoSqliteProjectCommand(store, {
        projectId: PROJECT_ID,
        expectedRevision: saved.resultingRevision,
        requestId: 'redo-second',
        actor,
      });
      expect(
        store
          .readHead(PROJECT_ID)!
          .bundle.timeline.compositions.root!.tracks.map((track) => track.labelColor),
      ).toEqual(['forest', 'forest']);
      const undoAgain = undoSqliteProjectCommand(store, {
        projectId: PROJECT_ID,
        expectedRevision: redo.resultingRevision,
        requestId: 'undo-second-again',
        actor,
      });
      const undoFirst = undoSqliteProjectCommand(store, {
        projectId: PROJECT_ID,
        expectedRevision: undoAgain.resultingRevision,
        requestId: 'undo-first',
        actor,
      });
      const head = store.readHead(PROJECT_ID)!;
      expect(head.revision).toBe(undoFirst.resultingRevision);
      expect(head.bundle.visual.title).toBe('Human title');
      expect(
        head.bundle.timeline.compositions.root!.tracks.map((track) => track.labelColor),
      ).toEqual([undefined, undefined]);
    });
  });

  it('saves a same-target human change but fences the older CLI Undo', () => {
    withStores((store, _second, filePath) => {
      const base = seed(store);
      const actor = { type: 'agent', id: 'joy-cli' } as const;
      const original: CommandEnvelope = {
        projectId: PROJECT_ID,
        expectedRevision: base,
        requestId: 'cli-overlap',
        actor,
        command: {
          type: 'timeline.setTrackLabelColor',
          payload: { compositionId: 'root', trackId: 'track-0', labelColor: 'forest' },
        },
      };
      const applied = executeSqliteProjectCommand(store, original);
      const current = store.readHead(PROJECT_ID)!.bundle;
      const root = current.timeline.compositions.root!;
      const saved = store.commit({
        projectId: PROJECT_ID,
        expectedRevision: applied.resultingRevision,
        requestKey: 'desktop-overlap',
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        bundle: {
          ...current,
          timeline: {
            ...current.timeline,
            compositions: {
              ...current.timeline.compositions,
              root: {
                ...root,
                tracks: root.tracks.map((track) =>
                  track.id === 'track-0' ? { ...track, labelColor: 'rose' as const } : track,
                ),
              },
            },
          },
        },
      });
      const before = store.readHead(PROJECT_ID);
      expect(() =>
        undoSqliteProjectCommand(store, {
          projectId: PROJECT_ID,
          expectedRevision: saved.resultingRevision,
          requestId: 'undo-overlap',
          actor,
        }),
      ).toThrowError(expect.objectContaining({ code: 'COMMAND_HISTORY_EMPTY' }));
      expect(store.readHead(PROJECT_ID)).toEqual(before);
      expect(executeSqliteProjectCommand(store, original)).toEqual(applied);
      expect(() =>
        undoSqliteProjectCommand(store, {
          projectId: PROJECT_ID,
          expectedRevision: applied.resultingRevision,
          requestId: 'undo-stale',
          actor,
        }),
      ).toThrowError(expect.objectContaining({ code: 'PROJECT_HEAD_STALE' }));
      expect(
        store.readHead(PROJECT_ID)!.bundle.timeline.compositions.root!.tracks[0]!.labelColor,
      ).toBe('rose');
      const reader = new DatabaseSync(filePath, { readOnly: true });
      try {
        expect(
          reader
            .prepare(
              'SELECT COUNT(*) AS count FROM project_head_command_history WHERE project_id = ?',
            )
            .get(PROJECT_ID)?.['count'],
        ).toBe(1);
      } finally {
        reader.close();
      }
      expect(
        store.readCommandHistory(PROJECT_ID, applied.resultingRevision, 'undo'),
      ).toBeUndefined();
      const reverted = store.commit({
        projectId: PROJECT_ID,
        expectedRevision: saved.resultingRevision,
        requestKey: 'desktop-revert',
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        bundle: current,
      });
      expect(
        store.readCommandHistory(PROJECT_ID, reverted.resultingRevision, 'undo'),
      ).toBeUndefined();
      expect(
        store.readCommandHistory(PROJECT_ID, applied.resultingRevision, 'undo'),
      ).toBeUndefined();
    });
  });

  it('does not carry history across reordered track identities or malformed stored commands', () => {
    for (const mode of ['reordered', 'malformed'] as const)
      withStores((store, _second, filePath) => {
        const base = seed(store);
        const actor = { type: 'agent', id: 'joy-cli' } as const;
        const applied = executeSqliteProjectCommand(store, {
          projectId: PROJECT_ID,
          expectedRevision: base,
          requestId: 'color',
          actor,
          command: {
            type: 'timeline.setTrackLabelColor',
            payload: { compositionId: 'root', trackId: 'track-0', labelColor: 'forest' },
          },
        });
        if (mode === 'malformed') {
          const database = new DatabaseSync(filePath);
          try {
            database
              .prepare(
                'UPDATE project_head_command_history SET inverse_json = ? WHERE project_id = ?',
              )
              .run('{bad-json', PROJECT_ID);
          } finally {
            database.close();
          }
        }
        const current = store.readHead(PROJECT_ID)!.bundle;
        const root = current.timeline.compositions.root!;
        const snapshot =
          mode === 'reordered'
            ? {
                ...current,
                timeline: {
                  ...current.timeline,
                  compositions: {
                    ...current.timeline.compositions,
                    root: { ...root, tracks: [...root.tracks].reverse() },
                  },
                },
              }
            : { ...current, visual: { ...current.visual, title: 'Human title' } };
        const saved = store.commit({
          projectId: PROJECT_ID,
          expectedRevision: applied.resultingRevision,
          requestKey: 'desktop-fenced',
          policyDigest: 'desktop-editor-authority-v1',
          operationDigest: 'desktop-editor-snapshot-v1',
          bundle: snapshot,
        });
        expect(() =>
          undoSqliteProjectCommand(store, {
            projectId: PROJECT_ID,
            expectedRevision: saved.resultingRevision,
            requestId: 'undo-fenced',
            actor,
          }),
        ).toThrowError(expect.objectContaining({ code: 'COMMAND_HISTORY_EMPTY' }));
        expect(store.readHead(PROJECT_ID)!.bundle).toEqual(snapshot);
      });
  });

  it('resolves a fresh retained snapshot lineage despite many older receipts and rejects ambiguity', () => {
    withStores((store, _second, filePath) => {
      const base = seed(store);
      const database = new DatabaseSync(filePath);
      try {
        const insert = database.prepare(`INSERT INTO project_head_receipts
          (project_id, request_key_digest, base_revision, input_digest, policy_digest_hash,
           operation_digest_hash, resulting_revision) VALUES (?, ?, ?, ?, ?, ?, ?)`);
        for (let index = 0; index < 260; index += 1)
          insert.run(
            PROJECT_ID,
            `fixture-key-${index}`,
            'unrelated-base',
            'input',
            'policy',
            'operation',
            `unrelated-${index}`,
          );
        const actor = { type: 'agent', id: 'joy-cli' } as const;
        const applied = executeSqliteProjectCommand(store, {
          projectId: PROJECT_ID,
          expectedRevision: base,
          requestId: 'cli-lineage',
          actor,
          command: {
            type: 'timeline.setTrackLabelColor',
            payload: { compositionId: 'root', trackId: 'track-0', labelColor: 'forest' },
          },
        });
        const current = store.readHead(PROJECT_ID)!.bundle;
        const saved = store.commit({
          projectId: PROJECT_ID,
          expectedRevision: applied.resultingRevision,
          requestKey: 'desktop-lineage',
          policyDigest: 'desktop-editor-authority-v1',
          operationDigest: 'desktop-editor-snapshot-v1',
          bundle: { ...current, visual: { ...current.visual, title: 'Human title' } },
        });
        expect(
          store.hasRetainedDesktopSnapshotLineage(
            PROJECT_ID,
            applied.resultingRevision,
            saved.resultingRevision,
          ),
        ).toBe(true);
        insert.run(
          PROJECT_ID,
          'fixture-duplicate',
          applied.resultingRevision,
          'input',
          'policy',
          'operation',
          saved.resultingRevision,
        );
        expect(
          store.hasRetainedDesktopSnapshotLineage(
            PROJECT_ID,
            applied.resultingRevision,
            saved.resultingRevision,
          ),
        ).toBe(false);
      } finally {
        database.close();
      }
    });
  });

  it('recovers only the committed receipt after a writer dies without sending its reply', async () => {
    await withProcessStores(async (first, _second, filePath) => {
      const revision = seed(first);
      const command = envelope(revision, { type: 'human', id: 'desktop' });
      const lost = await processFixture(['commit-drop-reply', filePath, JSON.stringify(command)]);
      expect(lost).toMatchObject({ code: 74, stdout: '' });
      const saved = first.readHead(PROJECT_ID)!;
      expect(saved.revision).not.toBe(revision);
      const recovered = await processFixture([
        'recover-readonly',
        filePath,
        JSON.stringify(command),
      ]);
      expect(recovered.code).toBe(0);
      expect(JSON.parse(recovered.stdout)).toEqual({
        projectId: PROJECT_ID,
        baseRevision: revision,
        resultingRevision: saved.revision,
      });
      const absent = await processFixture([
        'recover-readonly',
        filePath,
        JSON.stringify({ ...command, requestId: 'missing' }),
      ]);
      expect(absent.code).toBe(0);
      expect(absent.stdout.trim()).toBe('undefined');
      expect(first.readHead(PROJECT_ID)).toEqual(saved);
    });
  });

  it('finds only an exact committed receipt on a read-only connection after a lost reply', () => {
    withStores((first, _second, filePath) => {
      const revision = seed(first);
      const command = envelope(revision, { type: 'human', id: 'desktop' });
      const absent = { ...command, requestId: 'never-dispatched' };
      const receipt = executeSqliteProjectCommand(first, command);
      const after = first.readHead(PROJECT_ID);
      // Simulate process restart and a lost reply by discarding the application return value
      // and using a new read-only SQLite connection for recovery.
      const reader = new DatabaseSync(filePath, { readOnly: true });
      try {
        expect(readExactSqliteProjectCommandReceipt(reader, command)).toEqual(receipt);
        expect(readExactSqliteProjectCommandReceipt(reader, absent)).toBeUndefined();
        expect(() =>
          readExactSqliteProjectCommandReceipt(reader, {
            ...command,
            command: {
              type: 'timeline.renameTrack',
              payload: { compositionId: 'root', trackId: 'track-0', newName: 'changed' },
            },
          }),
        ).toThrow(ProjectHeadRequestConflictError);
        expect(() =>
          readExactSqliteProjectCommandReceipt(reader, {
            ...command,
            expectedRevision: 'different',
          }),
        ).toThrow(ProjectHeadRequestConflictError);
      } finally {
        reader.close();
      }
      expect(first.readHead(PROJECT_ID)).toEqual(after);
    });
  });

  it('keeps the saved track deck reversible across replay, undo, redo, and reopen', () => {
    withStores((first, _second, filePath) => {
      const original = bundle();
      const deck = {
        schemaVersion: 1 as const,
        rows: [
          {
            compositionId: 'root',
            trackId: 'track-0',
            family: 'visual' as const,
            name: 'Track',
            order: 0,
            enabled: true,
            locked: false,
          },
        ],
      };
      const initial = { ...original, visual: { ...original.visual, timelineTrackDeck: deck } };
      const revision = first.commit({
        projectId: PROJECT_ID,
        expectedRevision: null,
        requestKey: 'seed',
        policyDigest: 'fixture',
        operationDigest: 'fixture',
        bundle: initial,
      }).resultingRevision;
      const command: CommandEnvelope = {
        projectId: PROJECT_ID,
        expectedRevision: revision,
        requestId: 'color',
        actor: { type: 'human', id: 'desktop' },
        command: {
          type: 'timeline.setTrackLabelColor',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            labelColor: 'forest',
          },
        },
      };
      const applied = executeSqliteProjectCommand(first, command);
      expect(first.readHead(PROJECT_ID)!.bundle.visual.timelineTrackDeck!.rows[0]!.labelColor).toBe(
        'forest',
      );
      expect(executeSqliteProjectCommand(first, command)).toEqual(applied);
      const undo = {
        projectId: PROJECT_ID,
        expectedRevision: applied.resultingRevision,
        requestId: 'undo-color',
        actor: command.actor,
      };
      const undone = undoSqliteProjectCommand(first, undo);
      expect(first.readHead(PROJECT_ID)!.bundle).toEqual(initial);
      const redo = { ...undo, expectedRevision: undone.resultingRevision, requestId: 'redo-color' };
      const redone = redoSqliteProjectCommand(first, redo);
      const reopened = new SqliteProjectHeadStore(filePath);
      try {
        expect(
          reopened.readHead(PROJECT_ID)!.bundle.visual.timelineTrackDeck!.rows[0]!.labelColor,
        ).toBe('forest');
        expect(executeSqliteProjectCommand(reopened, command)).toEqual(applied);
        expect(redoSqliteProjectCommand(reopened, redo)).toEqual(redone);
      } finally {
        reopened.close();
      }
    });
  });

  it('refuses a color change when the visual deck disagrees with the saved timeline', () => {
    withStores((first) => {
      const initial = bundle();
      const visual = {
        ...initial.visual,
        timelineTrackDeck: {
          schemaVersion: 1 as const,
          rows: [
            {
              compositionId: 'root',
              trackId: 'track-0',
              family: 'visual' as const,
              name: 'Track',
              order: 0,
              enabled: true,
              locked: false,
              labelColor: 'rose' as const,
            },
          ],
        },
      };
      const base = first.commit({
        projectId: PROJECT_ID,
        expectedRevision: null,
        requestKey: 'seed',
        policyDigest: 'fixture',
        operationDigest: 'fixture',
        bundle: { ...initial, visual },
      }).resultingRevision;
      expect(() =>
        executeSqliteProjectCommand(first, {
          projectId: PROJECT_ID,
          expectedRevision: base,
          requestId: 'color-conflict',
          actor: { type: 'human', id: 'desktop' },
          command: {
            type: 'timeline.setTrackLabelColor',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              labelColor: 'forest',
            },
          },
        }),
      ).toThrow(/representations do not agree/);
      expect(first.readHead(PROJECT_ID)!.revision).toBe(base);
    });
  });

  it('reconciles a T1 receipt and retains its one undo when the T1 head is still current', () => {
    withStores((first) => {
      const revision = seed(first);
      const before = first.readHead(PROJECT_ID)!;
      const command = envelope(revision, { type: 'human', id: 'Editor' });
      const operationDigest = createHash('sha256')
        .update(
          JSON.stringify({
            version: 1,
            actor: { type: command.actor.type, id: command.actor.id },
            command: command.command,
          }),
        )
        .digest('hex');
      const t1Receipt = first.commitWithUndo({
        projectId: PROJECT_ID,
        expectedRevision: revision,
        requestKey: command.requestId,
        policyDigest: 'project-command-v1',
        operationDigest,
        bundle: {
          ...before.bundle,
          timeline: applyCommand(before.bundle.timeline, command.command).project,
        },
      });
      expect(() =>
        executeSqliteProjectCommand(first, { ...command, actor: { type: 'agent', id: 'Editor' } }),
      ).toThrow(ProjectHeadRequestConflictError);
      expect(() =>
        executeSqliteProjectCommand(first, {
          ...command,
          expectedRevision: t1Receipt.resultingRevision,
        }),
      ).toThrow(ProjectHeadRequestConflictError);
      expect(() =>
        executeSqliteProjectCommand(first, {
          ...command,
          command: {
            type: 'timeline.renameTrack',
            payload: { compositionId: 'root', trackId: 'track-0', newName: 'Different' },
          },
        }),
      ).toThrow(ProjectHeadRequestConflictError);
      expect(executeSqliteProjectCommand(first, command)).toEqual(t1Receipt);
      undoSqliteProjectCommand(first, {
        ...command,
        requestId: 'undo-t1',
        expectedRevision: t1Receipt.resultingRevision,
      });
      expect(first.readHead(PROJECT_ID)!.bundle).toEqual(before.bundle);
    });
  });

  it.each([false, true])(
    'reconciles a T1 commit racing a T2 retry (observe new head: %s)',
    (observeNewHead) => {
      withStores((first, second) => {
        const revision = seed(first);
        const before = first.readHead(PROJECT_ID)!;
        const command = envelope(revision, { type: 'human', id: 'Editor' });
        const operationDigest = createHash('sha256')
          .update(
            JSON.stringify({
              version: 1,
              actor: { type: command.actor.type, id: command.actor.id },
              command: command.command,
            }),
          )
          .digest('hex');
        let winner: ReturnType<typeof first.commitWithUndo> | undefined;
        const racingStore = {
          readHead(projectId: string) {
            const head = first.readHead(projectId);
            if (winner === undefined) {
              winner = second.commitWithUndo({
                projectId,
                expectedRevision: revision,
                requestKey: command.requestId,
                policyDigest: 'project-command-v1',
                operationDigest,
                bundle: {
                  ...before.bundle,
                  timeline: applyCommand(before.bundle.timeline, command.command).project,
                },
              });
              return observeNewHead ? first.readHead(projectId) : head;
            }
            return head;
          },
          commitWithUndo: first.commitWithUndo.bind(first),
          readGuardedOperationReceipt: first.readGuardedOperationReceipt.bind(first),
          readCommandHistory: first.readCommandHistory.bind(first),
          readUndoHead: first.readUndoHead.bind(first),
          adoptLegacyCommandHistory: first.adoptLegacyCommandHistory.bind(first),
        };
        expect(executeSqliteProjectCommand(racingStore, command)).toEqual(winner);
        undoSqliteProjectCommand(first, {
          ...command,
          requestId: 'undo-racing-t1',
          expectedRevision: winner!.resultingRevision,
        });
        expect(first.readHead(PROJECT_ID)!.bundle).toEqual(before.bundle);
      });
    },
  );

  it('returns the T1 receipt if another retry adopts and undoes while it is being reconciled', () => {
    withStores((first, second) => {
      const revision = seed(first);
      const before = first.readHead(PROJECT_ID)!;
      const command = envelope(revision, { type: 'human', id: 'Editor' });
      const operationDigest = createHash('sha256')
        .update(
          JSON.stringify({
            version: 1,
            actor: { type: command.actor.type, id: command.actor.id },
            command: command.command,
          }),
        )
        .digest('hex');
      const receipt = first.commitWithUndo({
        projectId: PROJECT_ID,
        expectedRevision: revision,
        requestKey: command.requestId,
        policyDigest: 'project-command-v1',
        operationDigest,
        bundle: {
          ...before.bundle,
          timeline: applyCommand(before.bundle.timeline, command.command).project,
        },
      });
      let interrupted = false;
      const racingStore = {
        readHead: first.readHead.bind(first),
        readUndoHead(projectId: string, appliedRevision: string) {
          if (!interrupted) {
            interrupted = true;
            expect(executeSqliteProjectCommand(second, command)).toEqual(receipt);
            undoSqliteProjectCommand(second, {
              ...command,
              requestId: 'concurrent-undo',
              expectedRevision: receipt.resultingRevision,
            });
          }
          return first.readUndoHead(projectId, appliedRevision);
        },
        commitWithUndo: first.commitWithUndo.bind(first),
        readGuardedOperationReceipt: first.readGuardedOperationReceipt.bind(first),
        readCommandHistory: first.readCommandHistory.bind(first),
        adoptLegacyCommandHistory: first.adoptLegacyCommandHistory.bind(first),
      };
      expect(executeSqliteProjectCommand(racingStore, command)).toEqual(receipt);
      expect(first.readHead(PROJECT_ID)!.bundle).toEqual(before.bundle);
    });
  });

  it('refuses a misleading T1 serialization hook whose claimed command differs from the saved effect', () => {
    withStores((first) => {
      const revision = seed(first);
      const before = first.readHead(PROJECT_ID)!;
      const original = envelope(revision, { type: 'human', id: 'Editor' });
      const masked: CommandEnvelope = {
        ...original,
        command: {
          type: 'timeline.renameTrack',
          payload: { compositionId: 'root', trackId: 'track-0', newName: 'Claimed' },
        },
      };
      const t1Command = {
        ...original.command,
        toJSON: () => masked.command,
      };
      const operationDigest = createHash('sha256')
        .update(
          JSON.stringify({
            version: 1,
            actor: { type: original.actor.type, id: original.actor.id },
            command: t1Command,
          }),
        )
        .digest('hex');
      first.commitWithUndo({
        projectId: PROJECT_ID,
        expectedRevision: revision,
        requestKey: original.requestId,
        policyDigest: 'project-command-v1',
        operationDigest,
        bundle: {
          ...before.bundle,
          timeline: applyCommand(before.bundle.timeline, t1Command).project,
        },
      });
      const saved = first.readHead(PROJECT_ID);
      expect(() => executeSqliteProjectCommand(first, masked)).toThrow(
        ProjectHeadRequestConflictError,
      );
      expect(first.readHead(PROJECT_ID)).toEqual(saved);
    });
  });

  it('refuses to reconstruct a T1 inverse after its original snapshot was superseded', () => {
    withStores((first) => {
      const revision = seed(first);
      const before = first.readHead(PROJECT_ID)!;
      const command = envelope(revision, { type: 'human', id: 'Editor' });
      const operationDigest = createHash('sha256')
        .update(
          JSON.stringify({
            version: 1,
            actor: { type: command.actor.type, id: command.actor.id },
            command: command.command,
          }),
        )
        .digest('hex');
      const prior = first.commitWithUndo({
        projectId: PROJECT_ID,
        expectedRevision: revision,
        requestKey: command.requestId,
        policyDigest: 'project-command-v1',
        operationDigest,
        bundle: {
          ...before.bundle,
          timeline: applyCommand(before.bundle.timeline, command.command).project,
        },
      });
      const next = first.readHead(PROJECT_ID)!;
      first.commitWithUndo({
        projectId: PROJECT_ID,
        expectedRevision: prior.resultingRevision,
        requestKey: 'newer',
        policyDigest: 'fixture',
        operationDigest: 'fixture',
        bundle: { ...next.bundle, visual: { ...next.bundle.visual, title: 'Newer' } },
      });
      const saved = first.readHead(PROJECT_ID);
      expect(() => executeSqliteProjectCommand(first, command)).toThrow(
        ProjectHeadRequestConflictError,
      );
      expect(first.readHead(PROJECT_ID)).toEqual(saved);
    });
  });

  it('rolls back T1 receipt adoption if its history metadata cannot commit', () => {
    withStores((first, _second, filePath) => {
      const revision = seed(first);
      const before = first.readHead(PROJECT_ID)!;
      const command = envelope(revision, { type: 'human', id: 'Editor' });
      const operationDigest = createHash('sha256')
        .update(
          JSON.stringify({
            version: 1,
            actor: { type: command.actor.type, id: command.actor.id },
            command: command.command,
          }),
        )
        .digest('hex');
      const receipt = first.commitWithUndo({
        projectId: PROJECT_ID,
        expectedRevision: revision,
        requestKey: command.requestId,
        policyDigest: 'project-command-v1',
        operationDigest,
        bundle: {
          ...before.bundle,
          timeline: applyCommand(before.bundle.timeline, command.command).project,
        },
      });
      verifiedFixtureBackup(filePath);
      const fault = new DatabaseSync(filePath);
      try {
        fault.exec(
          "CREATE TRIGGER fail_adoption BEFORE UPDATE ON project_head_receipts BEGIN SELECT RAISE(ABORT, 'fixture adoption failure'); END",
        );
        const rows = () => ({
          history: fault.prepare('SELECT * FROM project_head_command_history').all(),
          receipts: fault
            .prepare('SELECT * FROM project_head_receipts ORDER BY request_key_digest')
            .all(),
        });
        const saved = rows();
        expect(() => executeSqliteProjectCommand(first, command)).toThrow(
          'fixture adoption failure',
        );
        expect(rows()).toEqual(saved);
        expect(first.readHead(PROJECT_ID)!.revision).toBe(receipt.resultingRevision);
        fault.exec('DROP TRIGGER fail_adoption');
        expect(executeSqliteProjectCommand(first, command)).toEqual(receipt);
      } finally {
        fault.close();
      }
    });
  });

  it('replays a committed request and its undo exactly once, including after reopening', () => {
    withStores((first, second, filePath) => {
      const revision = seed(first);
      const before = first.readHead(PROJECT_ID)!;
      const command = envelope(revision, { type: 'human', id: 'Editor' });
      const applied = executeSqliteProjectCommand(first, command);
      expect(executeSqliteProjectCommand(second, command)).toEqual(applied);
      const changed = first.readHead(PROJECT_ID)!;
      expect(changed.bundle.timeline.compositions.root!.tracks[0]!.name).toBe('Editor');
      const undo = { ...command, expectedRevision: applied.resultingRevision, requestId: 'undo-1' };
      const undone = undoSqliteProjectCommand(second, undo);
      expect(first.readHead(PROJECT_ID)!.bundle).toEqual(before.bundle);
      expect(undoSqliteProjectCommand(first, undo)).toEqual(undone);
      expect(() =>
        undoSqliteProjectCommand(first, {
          ...undo,
          expectedRevision: undone.resultingRevision,
          requestId: 'undo-2',
        }),
      ).toThrow();
      const reopened = new SqliteProjectHeadStore(filePath);
      try {
        expect(executeSqliteProjectCommand(reopened, command)).toEqual(applied);
        expect(undoSqliteProjectCommand(reopened, undo)).toEqual(undone);
        const redone = redoSqliteProjectCommand(reopened, {
          ...undo,
          expectedRevision: undone.resultingRevision,
          requestId: 'redo-1',
        });
        expect(first.readHead(PROJECT_ID)).toEqual({
          ...changed,
          revision: redone.resultingRevision,
        });
      } finally {
        reopened.close();
      }
    });
  });

  it.each(['actor type', 'actor id', 'command', 'revision'] as const)(
    'rejects reuse of a request ID with a changed %s even after the head advanced',
    (changed) => {
      withStores((first, second) => {
        const revision = seed(first);
        const original = envelope(revision, { type: 'human', id: 'Editor' });
        executeSqliteProjectCommand(first, original);
        const before = first.readHead(PROJECT_ID);
        const replacement: CommandEnvelope = {
          ...original,
          expectedRevision: changed === 'revision' ? before!.revision : revision,
          actor:
            changed === 'actor type'
              ? { type: 'agent', id: 'Editor' }
              : changed === 'actor id'
                ? { type: 'human', id: 'Other' }
                : original.actor,
          command:
            changed === 'command'
              ? {
                  type: 'timeline.renameTrack',
                  payload: { compositionId: 'root', trackId: 'track-0', newName: 'Other' },
                }
              : original.command,
        };
        expect(() => executeSqliteProjectCommand(second, replacement)).toThrow(
          ProjectHeadRequestConflictError,
        );
        expect(first.readHead(PROJECT_ID)).toEqual(before);
      });
    },
  );

  it('keeps multiple inverses, replays old receipts and discards redo only after a new edit', () => {
    withStores((first) => {
      const initialRevision = seed(first);
      const initial = first.readHead(PROJECT_ID)!;
      const actor = { type: 'human', id: 'Editor' } as const;
      const firstCommand = envelope(initialRevision, actor);
      const a = executeSqliteProjectCommand(first, firstCommand);
      const afterA = first.readHead(PROJECT_ID)!;
      const secondCommand = {
        ...envelope(a.resultingRevision, { type: 'agent', id: 'Agent' }),
        requestId: 'second',
      };
      const b = executeSqliteProjectCommand(first, secondCommand);
      const undoB = undoSqliteProjectCommand(first, {
        ...secondCommand,
        requestId: 'undo-b',
        expectedRevision: b.resultingRevision,
      });
      expect(first.readHead(PROJECT_ID)!.bundle).toEqual(afterA.bundle);
      expect(executeSqliteProjectCommand(first, secondCommand)).toEqual(b);
      const undoA = undoSqliteProjectCommand(first, {
        ...firstCommand,
        requestId: 'undo-a',
        expectedRevision: undoB.resultingRevision,
      });
      expect(first.readHead(PROJECT_ID)!.bundle).toEqual(initial.bundle);
      const redoA = redoSqliteProjectCommand(first, {
        ...firstCommand,
        requestId: 'redo-a',
        expectedRevision: undoA.resultingRevision,
      });
      expect(first.readHead(PROJECT_ID)!.bundle).toEqual(afterA.bundle);
      const replacement = executeSqliteProjectCommand(first, {
        ...envelope(redoA.resultingRevision, actor),
        requestId: 'replacement',
        command: {
          type: 'timeline.renameTrack',
          payload: { compositionId: 'root', trackId: 'track-0', newName: 'Replacement' },
        },
      });
      expect(() =>
        redoSqliteProjectCommand(first, {
          ...firstCommand,
          requestId: 'redo-b',
          expectedRevision: replacement.resultingRevision,
        }),
      ).toThrowError(expect.objectContaining({ code: 'COMMAND_HISTORY_EMPTY' }));
      expect(
        undoSqliteProjectCommand(first, {
          ...firstCommand,
          requestId: 'undo-replacement',
          expectedRevision: replacement.resultingRevision,
        }),
      ).toMatchObject({
        baseRevision: replacement.resultingRevision,
      });
      expect(first.readHead(PROJECT_ID)!.bundle).toEqual(afterA.bundle);
    });
  });

  it('does not apply an old inverse after a legacy head write', () => {
    withStores((first) => {
      const revision = seed(first);
      const original = envelope(revision, { type: 'human', id: 'Editor' });
      const applied = executeSqliteProjectCommand(first, original);
      const current = first.readHead(PROJECT_ID)!;
      const legacy = first.commitWithUndo({
        projectId: PROJECT_ID,
        expectedRevision: applied.resultingRevision,
        requestKey: 'legacy',
        policyDigest: 'legacy',
        operationDigest: 'legacy',
        bundle: { ...current.bundle, visual: { ...current.bundle.visual, title: 'Legacy edit' } },
      });
      const afterLegacy = first.readHead(PROJECT_ID);
      expect(() =>
        undoSqliteProjectCommand(first, {
          ...original,
          requestId: 'undo-after-legacy',
          expectedRevision: legacy.resultingRevision,
        }),
      ).toThrowError(expect.objectContaining({ code: 'COMMAND_HISTORY_EMPTY' }));
      expect(first.readHead(PROJECT_ID)).toEqual(afterLegacy);
      expect(first.readUndoHead(PROJECT_ID, legacy.resultingRevision)?.bundle).toEqual(
        current.bundle,
      );
    });
  });

  it('refuses an inverse after a different SQLite writer advances the head', () => {
    withStores((first, _second, filePath) => {
      const revision = seed(first);
      const command = envelope(revision, { type: 'human', id: 'Editor' });
      const applied = executeSqliteProjectCommand(first, command);
      const writer = new DatabaseSync(filePath);
      try {
        writer
          .prepare('UPDATE project_heads SET revision = ? WHERE project_id = ?')
          .run('external-revision', PROJECT_ID);
        expect(() =>
          undoSqliteProjectCommand(first, {
            ...command,
            requestId: 'undo-old',
            expectedRevision: applied.resultingRevision,
          }),
        ).toThrowError(
          expect.objectContaining({
            code: 'PROJECT_HEAD_STALE',
            currentRevision: 'external-revision',
          }),
        );
        expect(() =>
          undoSqliteProjectCommand(first, {
            ...command,
            requestId: 'undo-new',
            expectedRevision: 'external-revision',
          }),
        ).toThrowError(expect.objectContaining({ code: 'COMMAND_HISTORY_EMPTY' }));
        expect(first.readHead(PROJECT_ID)!.revision).toBe('external-revision');
      } finally {
        writer.close();
      }
    });
  });

  it('does not allow a request ID used for undo to be reused for redo', () => {
    withStores((first) => {
      const revision = seed(first);
      const command = envelope(revision, { type: 'human', id: 'Editor' });
      const applied = executeSqliteProjectCommand(first, command);
      const undo = {
        ...command,
        requestId: 'history-request',
        expectedRevision: applied.resultingRevision,
      };
      const undone = undoSqliteProjectCommand(first, undo);
      const current = first.readHead(PROJECT_ID);
      expect(() =>
        redoSqliteProjectCommand(first, { ...undo, expectedRevision: undone.resultingRevision }),
      ).toThrow(ProjectHeadRequestConflictError);
      expect(first.readHead(PROJECT_ID)).toEqual(current);
    });
  });

  it('keeps identical request IDs and undo history scoped to their project', () => {
    withStores((first) => {
      const firstRevision = seed(first);
      const otherProject = 'other-project';
      const otherRevision = first.commit({
        projectId: otherProject,
        expectedRevision: null,
        requestKey: 'seed',
        policyDigest: 'fixture',
        operationDigest: 'fixture',
        bundle: bundle(),
      }).resultingRevision;
      const original = envelope(firstRevision, { type: 'human', id: 'Editor' });
      const other = { ...original, projectId: otherProject, expectedRevision: otherRevision };
      const firstReceipt = executeSqliteProjectCommand(first, original);
      const otherReceipt = executeSqliteProjectCommand(first, other);
      undoSqliteProjectCommand(first, {
        ...original,
        requestId: 'undo',
        expectedRevision: firstReceipt.resultingRevision,
      });
      expect(first.readHead(PROJECT_ID)!.bundle).toEqual(bundle());
      expect(first.readHead(otherProject)!.revision).toBe(otherReceipt.resultingRevision);
      undoSqliteProjectCommand(first, {
        ...other,
        requestId: 'undo',
        expectedRevision: otherReceipt.resultingRevision,
      });
      expect(first.readHead(otherProject)!.bundle).toEqual(bundle());
    });
  });

  it('keeps the migration admission guard effective for both replay and undo', () => {
    withStores((first, _second, filePath) => {
      const revision = seed(first);
      const command = envelope(revision, { type: 'human', id: 'Editor' });
      const applied = executeSqliteProjectCommand(first, command);
      const before = first.readHead(PROJECT_ID);
      verifiedFixtureBackup(filePath);
      const database = new DatabaseSync(filePath);
      try {
        database.exec('CREATE TABLE project_folder_migration_intents (project_id TEXT NOT NULL)');
        database.prepare('INSERT INTO project_folder_migration_intents VALUES (?)').run(PROJECT_ID);
        expect(() => executeSqliteProjectCommand(first, command)).toThrow(
          ProjectFolderLegacyAdmissionError,
        );
        expect(() =>
          undoSqliteProjectCommand(first, {
            ...command,
            requestId: 'guarded-undo',
            expectedRevision: applied.resultingRevision,
          }),
        ).toThrow(ProjectFolderLegacyAdmissionError);
        expect(first.readHead(PROJECT_ID)).toEqual(before);
      } finally {
        database.close();
      }
    });
  });

  it('ATTR- reconciles identical requests racing between head read and commit', () => {
    withStores((first, second, filePath) => {
      const revision = seed(first);
      const command = envelope(revision, { type: 'agent', id: 'Agent' });
      let winner: ReturnType<typeof executeSqliteProjectCommand> | undefined;
      const racingStore = {
        readHead(projectId: string) {
          const original = first.readHead(projectId);
          winner = executeSqliteProjectCommand(second, command);
          return original;
        },
        commitWithUndo: first.commitWithUndo.bind(first),
        readGuardedOperationReceipt: first.readGuardedOperationReceipt.bind(first),
        readCommandHistory: first.readCommandHistory.bind(first),
        readUndoHead: first.readUndoHead.bind(first),
        adoptLegacyCommandHistory: first.adoptLegacyCommandHistory.bind(first),
      };
      const attribution: { disposition?: 'new' | 'replay' } = {};
      expect(executeSqliteProjectCommand(racingStore, command, attribution)).toEqual(winner);
      expect(attribution.disposition).toBe('replay');
      const reader = new DatabaseSync(filePath, { readOnly: true });
      try {
        expect(reader.prepare('SELECT COUNT(*) AS count FROM project_head_receipts').get()).toEqual(
          { count: 2 },
        );
      } finally {
        reader.close();
      }
      const undo = undoSqliteProjectCommand(first, {
        ...command,
        requestId: 'undo-race',
        expectedRevision: winner!.resultingRevision,
      });
      expect(first.readHead(PROJECT_ID)!.bundle).toEqual(bundle());
      expect(() =>
        undoSqliteProjectCommand(first, {
          ...command,
          requestId: 'undo-again',
          expectedRevision: undo.resultingRevision,
        }),
      ).toThrowError(expect.objectContaining({ code: 'COMMAND_HISTORY_EMPTY' }));
    });
  });

  it('serializes identical simultaneous apply and undo requests from separate processes', async () => {
    await withProcessStores(async (first, second, filePath) => {
      const revision = seed(first);
      const initial = first.readHead(PROJECT_ID)!;
      const command: CommandEnvelope = {
        ...envelope(revision, { type: 'human', id: 'Editor' }),
        command: {
          type: 'timeline.insertClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clip: makeVideoClip('only-once', 0, SECOND_US),
          },
        },
      };
      const pair = async (mode: string, request: CommandEnvelope, prefix: string) => {
        const a = `${filePath}.${prefix}-a`;
        const b = `${filePath}.${prefix}-b`;
        const results = await Promise.all([
          processFixture([mode, filePath, JSON.stringify(request), a, b]),
          processFixture([mode, filePath, JSON.stringify(request), b, a]),
        ]);
        for (const result of results) expect(result, result.stderr).toMatchObject({ code: 0 });
        return results.map((result) => JSON.parse(result.stdout.trim()));
      };
      const applies = await pair('apply', command, 'apply');
      expect(applies[0]).toEqual(applies[1]);
      expect(
        first
          .readHead(PROJECT_ID)!
          .bundle.timeline.compositions.root!.tracks[0]!.clips.map((clip) => clip.id),
      ).toEqual(['only-once']);
      const undos = await pair(
        'undo',
        {
          ...command,
          requestId: 'undo-concurrent',
          expectedRevision: applies[0].resultingRevision,
        },
        'undo',
      );
      expect(undos[0]).toEqual(undos[1]);
      expect(second.readHead(PROJECT_ID)!.bundle).toEqual(initial.bundle);
      expect(() =>
        undoSqliteProjectCommand(first, {
          ...command,
          requestId: 'undo-next',
          expectedRevision: undos[0].resultingRevision,
        }),
      ).toThrowError(expect.objectContaining({ code: 'COMMAND_HISTORY_EMPTY' }));
      const reader = new DatabaseSync(filePath, { readOnly: true });
      try {
        expect(
          reader.prepare('SELECT COUNT(*) AS count FROM project_head_command_history').get(),
        ).toEqual({ count: 1 });
        expect(reader.prepare('SELECT COUNT(*) AS count FROM project_head_receipts').get()).toEqual(
          { count: 3 },
        );
      } finally {
        reader.close();
      }
    });
  });

  it.each(['apply', 'undo'] as const)(
    'recovers the previous head and history when a process exits during %s',
    async (action) => {
      await withProcessStores(async (first, _second, filePath) => {
        const revision = seed(first);
        const command = envelope(revision, { type: 'human', id: 'Editor' });
        const applied = action === 'undo' ? executeSqliteProjectCommand(first, command) : undefined;
        const request =
          applied === undefined
            ? command
            : {
                ...command,
                requestId: 'crash-undo',
                expectedRevision: applied.resultingRevision,
              };
        const before = first.readHead(PROJECT_ID);
        verifiedFixtureBackup(filePath);
        const fault = new DatabaseSync(filePath);
        try {
          fault.exec(
            'CREATE TRIGGER terminate_ops_receipt BEFORE INSERT ON project_head_receipts BEGIN SELECT fixture_crash(); END',
          );
          const rows = () => ({
            history: fault.prepare('SELECT * FROM project_head_command_history').all(),
            undo: fault.prepare('SELECT * FROM project_head_undo').all(),
            receipts: fault
              .prepare('SELECT * FROM project_head_receipts ORDER BY request_key_digest')
              .all(),
          });
          const beforeRows = rows();
          const child = await processFixture([
            `crash-${action}`,
            filePath,
            JSON.stringify(request),
          ]);
          expect(child.code, child.stderr).toBe(73);
          const reopened = new SqliteProjectHeadStore(filePath);
          try {
            expect(reopened.readHead(PROJECT_ID)).toEqual(before);
            expect(reopened.readReceipt(PROJECT_ID, request.requestId)).toBeUndefined();
            expect(rows()).toEqual(beforeRows);
            fault.exec('DROP TRIGGER terminate_ops_receipt');
            const retried =
              action === 'undo'
                ? undoSqliteProjectCommand(reopened, request)
                : executeSqliteProjectCommand(reopened, request);
            expect(
              action === 'undo'
                ? undoSqliteProjectCommand(first, request)
                : executeSqliteProjectCommand(first, request),
            ).toEqual(retried);
            if (action === 'apply') {
              undoSqliteProjectCommand(first, {
                ...command,
                requestId: 'undo-retry',
                expectedRevision: retried.resultingRevision,
              });
              expect(first.readHead(PROJECT_ID)!.bundle).toEqual(before!.bundle);
            } else {
              expect(first.readHead(PROJECT_ID)!.bundle).toEqual(bundle());
            }
          } finally {
            reopened.close();
          }
        } finally {
          fault.close();
        }
      });
    },
  );

  it.each(['apply', 'undo'] as const)(
    'rolls back %s, inverse history and receipt together after a SQLite failure',
    (action) => {
      withStores((first, _second, filePath) => {
        const revision = seed(first);
        const command = envelope(revision, { type: 'human', id: 'Editor' });
        const applied = action === 'undo' ? executeSqliteProjectCommand(first, command) : undefined;
        verifiedFixtureBackup(filePath);
        const fault = new DatabaseSync(filePath);
        try {
          fault.exec(
            "CREATE TRIGGER fail_ops_receipt BEFORE INSERT ON project_head_receipts BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END",
          );
          const rows = () => ({
            head: fault.prepare('SELECT * FROM project_heads').all(),
            undo: fault.prepare('SELECT * FROM project_head_undo').all(),
            history: fault.prepare('SELECT * FROM project_head_command_history').all(),
            receipts: fault
              .prepare('SELECT * FROM project_head_receipts ORDER BY request_key_digest')
              .all(),
          });
          const before = rows();
          expect(() =>
            action === 'apply'
              ? executeSqliteProjectCommand(first, command)
              : undoSqliteProjectCommand(first, {
                  ...command,
                  requestId: 'undo-fault',
                  expectedRevision: applied!.resultingRevision,
                }),
          ).toThrow('fixture receipt failure');
          expect(rows()).toEqual(before);
          const reopened = new SqliteProjectHeadStore(filePath);
          try {
            expect(reopened.readHead(PROJECT_ID)).toEqual(first.readHead(PROJECT_ID));
          } finally {
            reopened.close();
          }
        } finally {
          fault.close();
        }
      });
    },
  );

  it('commits one command through the existing head and rejects a stale second actor', () => {
    withStores((first, second, filePath) => {
      const baseRevision = seed(first);
      const before = first.readHead(PROJECT_ID)!;
      const receipt = executeSqliteProjectCommand(
        first,
        envelope(baseRevision, { type: 'human', id: 'Human edit' }),
      );
      const after = second.readHead(PROJECT_ID)!;

      expect(receipt).toMatchObject({ projectId: PROJECT_ID, baseRevision });
      expect(after.revision).toBe(receipt.resultingRevision);
      expect(after.bundle.timeline.compositions.root!.tracks[0]!.name).toBe('Human edit');
      expect(after.bundle).toMatchObject({
        futureBundleField: { keep: 'unchanged' },
        timeline: { futureTimelineField: { keep: true } },
        visual: before.bundle.visual,
        graph: before.bundle.graph,
        artifacts: before.bundle.artifacts,
        lookInstances: before.bundle.lookInstances,
      });
      expect(first.readUndoHead(PROJECT_ID, receipt.resultingRevision)?.bundle).toEqual(
        before.bundle,
      );

      expect(() =>
        executeSqliteProjectCommand(
          second,
          envelope(baseRevision, { type: 'agent', id: 'Agent edit' }),
        ),
      ).toThrowError(
        expect.objectContaining({ code: 'PROJECT_HEAD_STALE', currentRevision: after.revision }),
      );
      expect(first.readHead(PROJECT_ID)).toEqual(after);
      expect(first.readUndoHead(PROJECT_ID, receipt.resultingRevision)?.bundle).toEqual(
        before.bundle,
      );
      const database = new DatabaseSync(filePath, { readOnly: true });
      try {
        expect(
          database.prepare('SELECT COUNT(*) AS count FROM project_head_receipts').get(),
        ).toEqual({
          count: 2,
        });
      } finally {
        database.close();
      }
    });
  });

  it.each([false, true])(
    'binds the request identity to actor metadata even with a serialization hook: %s',
    (withSerializationHook) => {
      withStores((first) => {
        const baseRevision = seed(first);
        const baseHead = first.readHead(PROJECT_ID)!;
        const actor = (type: 'human' | 'agent') => ({
          type,
          id: 'same-actor-id',
          ...(withSerializationHook ? { toJSON: () => 'masked' } : {}),
        });
        const human = {
          ...envelope(baseRevision, actor('human')),
          requestId: 'shared-request',
        };
        executeSqliteProjectCommand(first, human);
        const after = first.readHead(PROJECT_ID);
        const cachedRead = {
          readHead: () => baseHead,
          commitWithUndo: first.commitWithUndo.bind(first),
          readGuardedOperationReceipt: first.readGuardedOperationReceipt.bind(first),
          readCommandHistory: first.readCommandHistory.bind(first),
          readUndoHead: first.readUndoHead.bind(first),
          adoptLegacyCommandHistory: first.adoptLegacyCommandHistory.bind(first),
        };
        expect(() =>
          executeSqliteProjectCommand(cachedRead, {
            ...human,
            actor: actor('agent'),
          }),
        ).toThrow(ProjectHeadRequestConflictError);
        expect(first.readHead(PROJECT_ID)).toEqual(after);
      });
    },
  );

  it('checks CAS in SQLite when another handle changes the head after the read', () => {
    withStores((first, second, filePath) => {
      const baseRevision = seed(first);
      let winningRevision = '';
      const racingStore = {
        readHead(projectId: string) {
          const original = first.readHead(projectId)!;
          winningRevision = second.commitWithUndo({
            projectId,
            expectedRevision: original.revision,
            requestKey: 'concurrent-winner',
            policyDigest: 'fixture',
            operationDigest: 'fixture-winner',
            bundle: { ...original.bundle, visual: { ...original.bundle.visual, title: 'Winner' } },
          }).resultingRevision;
          return original;
        },
        commitWithUndo: first.commitWithUndo.bind(first),
        readGuardedOperationReceipt: first.readGuardedOperationReceipt.bind(first),
        readCommandHistory: first.readCommandHistory.bind(first),
        readUndoHead: first.readUndoHead.bind(first),
        adoptLegacyCommandHistory: first.adoptLegacyCommandHistory.bind(first),
      };
      expect(() =>
        executeSqliteProjectCommand(
          racingStore,
          envelope(baseRevision, { type: 'agent', id: 'Late edit' }),
        ),
      ).toThrow(StaleProjectHeadError);
      expect(first.readHead(PROJECT_ID)).toMatchObject({
        revision: winningRevision,
        bundle: { visual: { title: 'Winner' } },
      });
      expect(first.readUndoHead(PROJECT_ID, winningRevision)?.bundle).toEqual(bundle());
      const database = new DatabaseSync(filePath, { readOnly: true });
      try {
        expect(
          database.prepare('SELECT COUNT(*) AS count FROM project_head_receipts').get(),
        ).toEqual({
          count: 2,
        });
      } finally {
        database.close();
      }
    });
  });

  it('does not create a missing head or write an invalid command', () => {
    withStores((first) => {
      expect(() =>
        executeSqliteProjectCommand(
          first,
          envelope('missing-revision', { type: 'agent', id: 'Agent' }),
        ),
      ).toThrowError(
        expect.objectContaining({ code: 'PROJECT_HEAD_STALE', currentRevision: null }),
      );
      expect(first.readHead(PROJECT_ID)).toBeUndefined();

      const revision = seed(first);
      const before = first.readHead(PROJECT_ID);
      const invalid = envelope(revision, { type: 'agent', id: 'Agent' });
      expect(() =>
        executeSqliteProjectCommand(first, {
          ...invalid,
          command: {
            type: 'timeline.removeClip',
            payload: { compositionId: 'root', trackId: 'missing', clipId: 'x' },
          },
        }),
      ).toThrow();
      expect(first.readHead(PROJECT_ID)).toEqual(before);
    });
  });

  it('respects the existing migration admission guard inside the write transaction', () => {
    withStores((first, _second, filePath) => {
      const revision = seed(first);
      const before = first.readHead(PROJECT_ID);
      verifiedFixtureBackup(filePath);
      const database = new DatabaseSync(filePath);
      try {
        database.exec('CREATE TABLE project_folder_migration_intents (project_id TEXT NOT NULL)');
        database.prepare('INSERT INTO project_folder_migration_intents VALUES (?)').run(PROJECT_ID);
      } finally {
        database.close();
      }
      expect(() =>
        executeSqliteProjectCommand(first, envelope(revision, { type: 'human', id: 'Editor' })),
      ).toThrow(ProjectFolderLegacyAdmissionError);
      expect(first.readHead(PROJECT_ID)).toEqual(before);
    });
  });
});
