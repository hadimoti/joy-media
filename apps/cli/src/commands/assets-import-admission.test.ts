import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ProjectFolderLegacyAdmissionError,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';
import { createDefaultProject } from '../utils/project-loader.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('reports a late folder admission refusal from the asset commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-cli-admission-import-'));
  roots.push(root);
  vi.stubEnv('JOY_MEDIA_HOME', root);
  const database = join(root, 'profile.sqlite');
  const library = join(root, 'library');
  const wavPath = join(root, 'synthetic.wav');
  const wav = Buffer.alloc(44 + 16000);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(16000, 40);
  writeFileSync(wavPath, wav);
  const store = new SqliteProjectHeadStore(database);
  const seeded = store.commit({
    projectId: 'synthetic',
    requestKey: 'seed',
    expectedRevision: null,
    policyDigest: 'fixture',
    operationDigest: 'seed',
    bundle: {
      timeline: {
        schemaVersion: 0,
        id: 'timeline',
        rootCompositionId: 'root',
        compositions: {
          root: {
            id: 'root',
            name: 'Root',
            width: 1920,
            height: 1080,
            frameRate: { num: 30, den: 1 },
            durationUs: 1000000,
            tracks: [],
          },
        },
      },
      visual: { ...createDefaultProject('Synthetic'), id: 'visual' },
      lookInstances: { id: 'looks', schemaVersion: 1, instances: {} },
    },
  });
  store.close();
  const db = new DatabaseSync(database);
  db.exec(
    'CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
  );
  db.prepare('INSERT INTO app_settings VALUES (?, ?, ?)').run(
    'asset_library_directory',
    library,
    '2026-01-01',
  );
  db.close();
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const refuse = vi
    .spyOn(SqliteProjectHeadStore.prototype, 'commitWithUndo')
    .mockImplementation(() => {
      throw new ProjectFolderLegacyAdmissionError();
    });
  const code = await runCli([
    'assets',
    'import',
    wavPath,
    '--project',
    'synthetic',
    '--sqlite-path',
    database,
    '--json',
  ]);
  expect(code).toBe(1);
  expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
    code: 'PROJECT_FOLDER_RECOVERY',
  });
  expect(refuse).toHaveBeenCalledOnce();
  const readback = new SqliteProjectHeadStore(database);
  try {
    expect(readback.readHead('synthetic')?.revision).toBe(seeded.resultingRevision);
  } finally {
    readback.close();
  }
});
