import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  type JoyProjectV1,
} from '@joy-media/project-schema';
import {
  createProjectFolder,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { parseSrt } from '@joy-media/captions-core';
import { runCli } from '../cli.js';
import { createDefaultProject, saveProject } from '../utils/project-loader.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('project show native/legacy precedence', () => {
  it('reads an active native saved head without rewriting the database or its revision', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-cli-native-show-'));
    roots.push(root);
    const database = join(root, 'native profile.sqlite3');
    const id = 'native-package-import';
    const { timeline, visual } = createEmptyEditorProject({
      projectId: id,
      title: 'Imported editable package',
      now: '2026-01-01T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
      exportPreset: 'custom',
    });
    const store = new SqliteProjectHeadStore(database);
    const saved = store.commit({
      projectId: id,
      requestKey: 'initial-native',
      expectedRevision: null,
      policyDigest: 'test',
      operationDigest: 'test-native-show',
      bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(id) },
    });
    store.close();
    const before = readFileSync(database);
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await runCli(['project', 'show', id, '--sqlite-path', database, '--json'])).toBe(0);
    expect(output).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      id,
      title: 'Imported editable package',
      revision: saved.resultingRevision,
      source: 'native',
      width: 640,
      height: 360,
      assetCount: 0,
      tracks: [
        { id: 'track-0', family: 'visual' },
        { id: 'track-1', family: 'audio' },
      ],
    });
    expect(readFileSync(database)).toEqual(before);
  });

  it('retains legacy SQLite and standalone JSON compatibility', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-cli-native-show-legacy-'));
    roots.push(root);
    const database = join(root, 'profile.sqlite3');
    const legacy = createDefaultProject('Legacy supported');
    saveProject(legacy, { source: 'sqlite', path: database, revision: 0 });
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await runCli(['project', 'show', legacy.id, '--sqlite-path', database, '--json'])).toBe(
      0,
    );
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
      id: legacy.id,
      title: 'Legacy supported',
      source: 'sqlite',
    });
    const cwd = process.cwd();
    try {
      process.chdir(root);
      expect(
        await runCli(['project', 'show', legacy.id, '--sqlite-path', 'profile.sqlite3', '--json']),
      ).toBe(0);
      expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
        id: legacy.id,
        source: 'sqlite',
        path: 'profile.sqlite3',
      });
    } finally {
      process.chdir(cwd);
    }
    const file = join(root, 'standalone.json');
    writeFileSync(file, JSON.stringify(legacy));
    expect(await runCli(['project', 'show', file, '--sqlite-path', database, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
      id: legacy.id,
      source: 'file',
    });
  });

  it('honors relative JSON and extensionless files even when native IDs collide', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-cli-native-show-file-first-'));
    roots.push(root);
    const database = join(root, 'native.sqlite3');
    const files = ['relative.json', 'extensionless'];
    const store = new SqliteProjectHeadStore(database);
    try {
      for (const id of [...files, 'missing.json']) {
        const { timeline, visual } = createEmptyEditorProject({
          projectId: id,
          title: 'Native collision',
          now: '2026-01-01T00:00:00.000Z',
          width: 640,
          height: 360,
          fps: 30,
          exportPreset: 'custom',
        });
        store.commit({
          projectId: id,
          requestKey: 'seed-' + id,
          expectedRevision: null,
          policyDigest: 'test',
          operationDigest: 'seed',
          bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(id) },
        });
      }
    } finally {
      store.close();
    }
    const standalone = createDefaultProject('Explicit file wins');
    for (const file of files) writeFileSync(join(root, file), JSON.stringify(standalone));
    const before = readFileSync(database);
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const cwd = process.cwd();
    try {
      process.chdir(root);
      for (const file of files) {
        expect(await runCli(['project', 'show', file, '--sqlite-path', database, '--json'])).toBe(
          0,
        );
        expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
          id: standalone.id,
          title: 'Explicit file wins',
          source: 'file',
        });
      }
      expect(
        await runCli(['project', 'show', 'missing.json', '--sqlite-path', database, '--json']),
      ).toBe(1);
      expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
        code: 'PROJECT_NOT_FOUND',
      });
    } finally {
      process.chdir(cwd);
    }
    expect(readFileSync(database)).toEqual(before);
  });

  it.each(['native', 'folder'] as const)(
    'keeps populated visual-only content without duplicating editable clips (%s)',
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'joy-cli-show-paired-'));
      roots.push(root);
      const database = join(root, 'profile.sqlite3');
      const id = 'paired-show-project';
      const { timeline, visual } = createEmptyEditorProject({
        projectId: id,
        title: 'Paired documents',
        now: '2026-01-01T00:00:00.000Z',
        width: 640,
        height: 360,
        fps: 30,
        exportPreset: 'custom',
      });
      const mirrored = {
        id: 'editable-clip',
        kind: 'video' as const,
        assetId: 'test-media',
        startUs: 100_000,
        durationUs: 500_000,
        sourceInUs: 0,
      };
      // IDs are unique inside each document, but can name distinct clips
      // across the independently validated editable and visual documents.
      const captionCollision = { ...mirrored, id: 'caption-only-clip', startUs: 4_000_000 };
      const crossTrackCollision = { ...mirrored, id: 'visual-only-clip', startUs: 5_000_000 };
      const sourceCollision = { ...mirrored, id: 'source-collision', startUs: 6_000_000 };
      const differentSource = { ...sourceCollision, assetId: 'other-media', startUs: 7_000_000 };
      const editable = {
        ...timeline,
        compositions: {
          ...timeline.compositions,
          root: {
            ...timeline.compositions.root!,
            tracks: timeline.compositions.root!.tracks.map((track) =>
              track.id === 'track-0'
                ? {
                    ...track,
                    clips: [mirrored, captionCollision, crossTrackCollision, sourceCollision],
                  }
                : track,
            ),
          },
        },
      };
      const caption = parseSrt('1\n00:00:00,000 --> 00:00:00,500\nCaption fixture\n', {
        documentId: 'caption-doc',
        language: 'en',
      }).document;
      const visualRoot = visual.compositions.root!;
      const extra = { ...mirrored, id: 'visual-only-clip', startUs: 2_000_000 };
      const onSharedTrack = { ...mirrored, id: 'visual-shared-track-clip', startUs: 3_000_000 };
      const visualDocument: JoyProjectV1 = {
        ...visual,
        assets: {
          'test-media': { id: 'test-media', kind: 'video', displayName: 'Summary-only test asset' },
          'other-media': { id: 'other-media', kind: 'video', displayName: 'Distinct source' },
        },
        captionDocuments: { [caption.id]: caption },
        compositions: {
          ...visual.compositions,
          root: {
            ...visualRoot,
            tracks: [
              ...visualRoot.tracks.map((track) => ({
                ...track,
                clips: [
                  {
                    id: 'caption-only-clip',
                    kind: 'caption' as const,
                    captionDocumentId: caption.id,
                    startUs: 1_000_000,
                    durationUs: 500_000,
                  },
                ],
              })),
              {
                id: 'track-0',
                kind: 'video',
                name: 'Visual mirror',
                order: 1,
                enabled: true,
                locked: false,
                clips: [{ ...mirrored, startUs: 900_000 }, onSharedTrack, differentSource],
              },
              {
                id: 'visual-only-track',
                kind: 'video',
                name: 'Visual-only',
                order: 5,
                enabled: true,
                locked: false,
                clips: [extra],
              },
              {
                id: 'empty-placeholder',
                kind: 'video',
                name: 'Empty',
                order: 6,
                enabled: true,
                locked: false,
                clips: [],
              },
            ],
          },
        },
      };
      const commit = (store: SqliteProjectHeadStore) =>
        store.commit({
          projectId: id,
          requestKey: 'paired',
          expectedRevision: null,
          policyDigest: 'test',
          operationDigest: 'seed',
          bundle: {
            timeline: editable,
            visual: visualDocument,
            lookInstances: emptyLookInstancesDocument(id),
          },
        });
      let folderPath: string | undefined;
      let revision: string;
      if (mode === 'folder') {
        const created = await createProjectFolder(root, 'Paired summary', id);
        expect(created.ok).toBe(true);
        if (!created.ok) throw new Error(created.message);
        folderPath = created.value.root;
        try {
          const result = await withProjectFolderOperation(created.value, id, true, (db) => {
            const store = new SqliteProjectHeadStore({ database: db });
            try {
              return commit(store);
            } finally {
              store.close();
            }
          });
          expect(result.ok).toBe(true);
          if (!result.ok) throw new Error(result.message);
          revision = result.value.resultingRevision;
        } finally {
          await created.value.close();
        }
      } else {
        const store = new SqliteProjectHeadStore(database);
        try {
          revision = commit(store).resultingRevision;
        } finally {
          store.close();
        }
      }
      const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      const args = [
        'project',
        'show',
        id,
        '--sqlite-path',
        database,
        '--json',
        ...(folderPath ? ['--project-folder', folderPath] : []),
      ];
      expect(await runCli(args)).toBe(0);
      const summary = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
      expect(summary).toMatchObject({ id, revision, source: mode, assetCount: 2 });
      expect(summary.tracks.map((track: { id: string }) => track.id)).toEqual([
        'track-0',
        'track-1',
        'caption-track',
        'visual-only-track',
      ]);
      expect(summary.tracks[0].clips).toMatchObject([
        { id: mirrored.id, startUs: mirrored.startUs, durationUs: mirrored.durationUs },
        { id: captionCollision.id, assetId: 'test-media', startUs: captionCollision.startUs },
        { id: crossTrackCollision.id, assetId: 'test-media', startUs: crossTrackCollision.startUs },
        { id: sourceCollision.id, assetId: 'test-media', startUs: sourceCollision.startUs },
        { id: onSharedTrack.id, startUs: onSharedTrack.startUs },
        { id: differentSource.id, assetId: 'other-media', startUs: differentSource.startUs },
      ]);
      expect(summary.tracks[2].clips).toMatchObject([
        { id: 'caption-only-clip', assetId: null, startUs: 1_000_000 },
      ]);
      expect(summary.tracks[3].clips).toMatchObject([
        { id: extra.id, assetId: 'test-media', startUs: extra.startUs },
      ]);
      if (mode === 'folder') expect(existsSync(database)).toBe(false);
    },
  );

  it('refuses a trashed native head and a future lifecycle schema without legacy fallback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-cli-native-show-lifecycle-'));
    roots.push(root);
    const database = join(root, 'native.sqlite3');
    const id = 'native-lifecycle';
    const { timeline, visual } = createEmptyEditorProject({
      projectId: id,
      title: 'Lifecycle project',
      now: '2026-01-01T00:00:00.000Z',
      width: 800,
      height: 600,
      fps: 30,
      exportPreset: 'custom',
    });
    const store = new SqliteProjectHeadStore(database);
    const saved = store.commit({
      projectId: id,
      requestKey: 'initial',
      expectedRevision: null,
      policyDigest: 'test',
      operationDigest: 'seed',
      bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(id) },
    });
    store.transitionProjectLifecycle({
      action: 'trash',
      projectId: id,
      requestKey: 'trash',
      expectedRevision: saved.resultingRevision,
      expectedGeneration: 0,
      policyDigest: 'test',
      operationDigest: 'trash',
    });
    store.close();
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runCli(['project', 'show', id, '--sqlite-path', database, '--json'])).toBe(1);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
      type: 'error',
      code: 'PROJECT_TRASHED',
    });
    const db = new DatabaseSync(database);
    try {
      db.prepare('UPDATE project_lifecycle_v1 SET schema_version = 2 WHERE project_id = ?').run(id);
    } finally {
      db.close();
    }
    expect(await runCli(['project', 'show', id, '--sqlite-path', database, '--json'])).toBe(1);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
      type: 'error',
      code: 'PROJECT_LIFECYCLE_UNSUPPORTED',
    });
  });

  it('does not create a missing profile during a failed read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-cli-native-show-missing-'));
    roots.push(root);
    const database = join(root, 'missing', 'profile.sqlite3');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(
      await runCli(['project', 'show', 'unknown-native', '--sqlite-path', database, '--json']),
    ).toBe(1);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      type: 'error',
      code: 'PROJECT_NOT_FOUND',
    });
    expect(existsSync(database)).toBe(false);
  });
});
