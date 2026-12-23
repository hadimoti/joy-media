import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { installLegacyMigrationFence } from './legacy-migration-fence.js';
import { createPreMigrationSqliteBackup, verifyPreMigrationSqliteBackup } from './sqlite-backup.js';

const RELEASE = '2f8a793f6fc8e5b49c1b0a71c34aa61b4361665f';
const TARGET = 'fenced-project';
const OTHER = 'other-project';
const RELEASE_FILES = [
  'apps/desktop/src/jobs/job-dispatch.ts',
  'apps/desktop/src/store/asset-library-counts.ts',
  'apps/desktop/src/store/generation-job-store.ts',
  'apps/desktop/src/store/local-assets.ts',
  'apps/desktop/src/store/local-database.ts',
  'apps/desktop/src/store/migrations.ts',
  'apps/desktop/src/store/profile-binding.ts',
  'apps/desktop/src/store/project-documents.ts',
  'packages/project-persistence/src/persistence.ts',
  'packages/project-persistence/src/sqlite-store.ts',
];

interface ReleasedLocal {
  projectDocuments: {
    put(write: {
      projectId: string;
      baseRevisionId: string;
      revisionId: string;
      document: unknown;
    }): { kind: string };
    get(id: string): { revisionId: string } | undefined;
  };
  localAssets: {
    register(asset: {
      id: string;
      kind: string;
      displayName: string;
      sha256: string;
      bytes: number;
    }): { kind: string };
    markStored(id: string, path: string): boolean;
  };
  setSecretCiphertext(id: string, value: string): void;
  getSecretCiphertext(id: string): string | undefined;
  saveProviderProfile(profile: {
    id: string;
    provider: string;
    baseUrl: string;
    modelId: string;
    secretHandleId: string;
    createdAt: string;
    updatedAt: string;
  }): void;
  getProviderProfile(id: string): { id: string } | undefined;
  close(): void;
}
interface ReleasedProjects {
  writeTransaction(
    id: string,
    transaction: { revision: number; payload: unknown; checksum: string },
  ): void;
  writeSnapshot(
    id: string,
    snapshot: { revision: number; schemaVersion: number; payload: unknown; checksum: string },
  ): void;
  deleteProject(id: string): void;
  close(): void;
}

let releaseDir: string;
let LocalDatabase: new (options: { filePath: string }) => ReleasedLocal;
let ProjectStore: new (path: string) => ReleasedProjects;
const roots: string[] = [];

beforeAll(() => {
  releaseDir = mkdtempSync(join(tmpdir(), 'joy-fence-release-'));
  writeFileSync(join(releaseDir, 'package.json'), '{"type":"commonjs"}');
  for (const file of RELEASE_FILES) {
    const source = execFileSync('git', ['show', `${RELEASE}:${file}`], { encoding: 'utf8' });
    const destination = join(releaseDir, file.replace(/\.ts$/u, '.js'));
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(
      destination,
      ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
        fileName: file,
      }).outputText,
    );
  }
  const runtime = join(releaseDir, 'fence-runtime');
  mkdirSync(runtime);
  for (const name of [
    'legacy-migration-fence',
    'sqlite-backup',
    'joy-code-session-store',
    'joy-code-session-validation',
    'external-agent-slot-store',
  ]) {
    const source = readFileSync(fileURLToPath(new URL(`./${name}.ts`, import.meta.url)), 'utf8');
    writeFileSync(
      join(runtime, `${name}.js`),
      ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
        fileName: `${name}.ts`,
      }).outputText,
    );
  }
  const require = createRequire(import.meta.url);
  LocalDatabase = (
    require(join(releaseDir, 'apps/desktop/src/store/local-database.js')) as {
      LocalDatabase: typeof LocalDatabase;
    }
  ).LocalDatabase;
  ProjectStore = (
    require(join(releaseDir, 'packages/project-persistence/src/sqlite-store.js')) as {
      SqliteProjectStore: typeof ProjectStore;
    }
  ).SqliteProjectStore;
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  if (releaseDir !== undefined) rmSync(releaseDir, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'joy-fence-source-'));
  roots.push(root);
  const path = join(root, 'legacy.sqlite');
  const media = join(root, 'original.bin');
  writeFileSync(media, 'disposable original');
  const local = new LocalDatabase({ filePath: path });
  const projects = new ProjectStore(path);
  for (const projectId of [TARGET, OTHER]) {
    const assetId = projectId === TARGET ? 'shared-asset' : 'unrelated-asset';
    const { visual } = createEmptyEditorProject({
      projectId,
      title: projectId,
      now: '2026-01-01T00:00:00.000Z',
      width: 1280,
      height: 720,
      fps: 30,
    });
    const document = {
      ...visual,
      assets: {
        [assetId]: {
          id: assetId,
          kind: 'video',
          displayName: assetId,
          sha256: 'a'.repeat(64),
          bytes: 19,
        },
      },
    };
    expect(
      local.projectDocuments.put({ projectId, baseRevisionId: '', revisionId: 'r1', document })
        .kind,
    ).toBe('saved');
  }
  for (const id of ['shared-asset', 'unrelated-asset']) {
    expect(
      local.localAssets.register({
        id,
        kind: 'video',
        displayName: id,
        sha256: 'a'.repeat(64),
        bytes: 19,
      }).kind,
    ).toBe('registered');
    expect(local.localAssets.markStored(id, media)).toBe(true);
  }
  local.setSecretCiphertext('profile-secret', 'before');
  local.saveProviderProfile({
    id: 'profile',
    provider: 'synthetic',
    baseUrl: 'https://example.invalid',
    modelId: 'fixture',
    secretHandleId: 'profile-secret',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  });
  projects.writeTransaction(TARGET, { revision: 1, payload: { sequence: 1 }, checksum: 'one' });
  projects.writeTransaction(OTHER, { revision: 2, payload: { sequence: 2 }, checksum: 'two' });
  return {
    root,
    path,
    media,
    local,
    projects,
    close: () => {
      projects.close();
      local.close();
    },
  };
}

function releasedWrite(path: string, projectId: string): string {
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      `
    const { DatabaseSync } = require('node:sqlite');
    const { SqliteProjectDocumentStore } = require(process.argv[2]);
    const db = new DatabaseSync(process.argv[1]);
    try {
      db.exec('PRAGMA busy_timeout = 0');
      const result = new SqliteProjectDocumentStore(db, () => 'now').put({ projectId: process.argv[3], baseRevisionId: 'r1', revisionId: 'r2', document: {} });
      process.stdout.write(result.kind);
    } catch (error) {
      process.stdout.write(String(error.message).includes('database is locked') ? 'busy' : String(error.message).includes('JOY_LEGACY_PROJECT_FENCED') ? 'fenced' : 'error');
    } finally { db.close(); }
  `,
      path,
      join(releaseDir, 'apps/desktop/src/store/project-documents.js'),
      projectId,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(0);
  return child.stdout;
}

const FENCE_CHILD_NODE_PATH = [
  resolve(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules'),
  resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'node_modules'),
];

async function crashFenceWorker(
  path: string,
  backupDir: string,
  digest: string,
  commit: boolean,
): Promise<void> {
  const childNodePath = [...FENCE_CHILD_NODE_PATH, process.env.NODE_PATH]
    .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    .join(delimiter);
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    const { DatabaseSync } = require('node:sqlite');
    const { installLegacyMigrationFence } = require(process.argv[2]);
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    installLegacyMigrationFence(db, { projectId: process.argv[5], ownerToken: 'owner-a', backupDir: process.argv[3],
      expectedManifestSha256: process.argv[4], assetIds: ['shared-asset'] });
    if (process.argv[6] === 'commit') db.exec('COMMIT');
    process.stdout.write('ready\\n');
    setInterval(() => {}, 1000);
  `,
      path,
      join(releaseDir, 'fence-runtime/legacy-migration-fence.js'),
      backupDir,
      digest,
      TARGET,
      commit ? 'commit' : 'before-commit',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_PATH: childNodePath },
    },
  );
  const stderrChunks: string[] = [];
  child.stderr.on('data', (chunk: Buffer | string) => {
    stderrChunks.push(String(chunk));
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = once(child, 'exit');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ready = await Promise.race([
      lines.next(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Fence worker timed out.${stderrChunks.length > 0 ? ` stderr: ${stderrChunks.join('').trim()}` : ''}`,
              ),
            ),
          10_000,
        );
      }),
    ]);
    expect(
      ready.value,
      stderrChunks.length > 0 ? `Fence worker stderr: ${stderrChunks.join('').trim()}` : undefined,
    ).toBe('ready');
    expect(child.kill('SIGKILL')).toBe(true);
    await exited;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

describe('transactional legacy source fence', () => {
  it('blocks released WAL writers during and after the source transaction', async () => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
      const { DatabaseSync } = require('node:sqlite');
      const readline = require('node:readline');
      const db = new DatabaseSync(process.argv[1]);
      const update = db.prepare('UPDATE project_documents SET revision_id = ? WHERE project_id = ?');
      process.stdout.write('ready\\n');
      readline.createInterface({ input: process.stdin }).on('line', () => {
        try { update.run('late', process.argv[2]); process.stdout.write('saved\\n'); }
        catch (error) { process.stdout.write(String(error.message).includes('JOY_LEGACY_PROJECT_FENCED') ? 'fenced\\n' : 'error\\n'); }
      }).on('close', () => db.close());
    `,
        f.path,
        TARGET,
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    try {
      expect((await lines.next()).value).toBe('ready');
      db.exec('BEGIN IMMEDIATE');
      expect(releasedWrite(f.path, TARGET)).toBe('busy');
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      installLegacyMigrationFence(db, {
        projectId: TARGET,
        ownerToken: 'owner-a',
        backupDir,
        expectedManifestSha256: backup.manifestSha256,
        assetIds: ['shared-asset'],
      });
      db.exec('COMMIT');
      child.stdin.write('write\n');
      expect((await lines.next()).value).toBe('fenced');
      expect(releasedWrite(f.path, TARGET)).toBe('fenced');
      expect(() =>
        f.projects.writeTransaction(TARGET, {
          revision: 1,
          payload: { sequence: 2 },
          checksum: 'two',
        }),
      ).toThrow('JOY_LEGACY_PROJECT_FENCED');
      expect(() =>
        f.projects.writeSnapshot(TARGET, {
          revision: 1,
          schemaVersion: 1,
          payload: {},
          checksum: 'one',
        }),
      ).toThrow('JOY_LEGACY_PROJECT_FENCED');
      expect(() => f.projects.deleteProject(TARGET)).toThrow('JOY_LEGACY_PROJECT_FENCED');
      expect(() =>
        db
          .prepare('UPDATE transactions SET project_id = ? WHERE project_id = ?')
          .run(TARGET, OTHER),
      ).toThrow('JOY_LEGACY_PROJECT_FENCED');
      expect(() =>
        f.local.localAssets.markStored('shared-asset', join(f.root, 'different')),
      ).toThrow('JOY_LEGACY_PROJECT_FENCED');
      expect(f.local.localAssets.markStored('unrelated-asset', join(f.root, 'different'))).toBe(
        true,
      );
      expect(
        f.local.projectDocuments.put({
          projectId: OTHER,
          baseRevisionId: 'r1',
          revisionId: 'r2',
          document: {},
        }).kind,
      ).toBe('saved');
      f.local.setSecretCiphertext('profile-secret', 'after');
      expect(f.local.getSecretCiphertext('profile-secret')).toBe('after');
      expect(f.local.getProviderProfile('profile')?.id).toBe('profile');
      expect(readFileSync(f.media, 'utf8')).toBe('disposable original');
      expect(
        verifyPreMigrationSqliteBackup(backupDir, { expectedManifestSha256: backup.manifestSha256 })
          .manifestSha256,
      ).toBe(backup.manifestSha256);
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
      const exited = child.exitCode === null ? once(child, 'exit') : Promise.resolve();
      child.stdin.end();
      await exited;
      f.close();
    }
    expect(releasedWrite(f.path, TARGET)).toBe('fenced');
  });

  it('blocks the released document writer in DELETE journal mode', async () => {
    const f = fixture();
    f.close();
    const db = new DatabaseSync(f.path);
    try {
      db.exec('PRAGMA journal_mode = DELETE');
      db.exec('BEGIN IMMEDIATE');
      expect(releasedWrite(f.path, TARGET)).toBe('busy');
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      installLegacyMigrationFence(db, {
        projectId: TARGET,
        ownerToken: 'owner-a',
        backupDir,
        expectedManifestSha256: backup.manifestSha256,
        assetIds: ['shared-asset'],
      });
      db.exec('COMMIT');
      expect(releasedWrite(f.path, TARGET)).toBe('fenced');
      expect(releasedWrite(f.path, OTHER)).toBe('saved');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
    }
    expect(releasedWrite(f.path, TARGET)).toBe('fenced');
  });

  it('refuses a stale backup without fencing or losing a later project edit', async () => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    try {
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      expect(releasedWrite(f.path, TARGET)).toBe('saved');
      db.exec('BEGIN IMMEDIATE');
      expect(() =>
        installLegacyMigrationFence(db, {
          projectId: TARGET,
          ownerToken: 'owner-a',
          backupDir,
          expectedManifestSha256: backup.manifestSha256,
          assetIds: ['shared-asset'],
        }),
      ).toThrow(/backup|snapshot/iu);
      db.exec('ROLLBACK');
      expect(f.local.projectDocuments.get(TARGET)?.revisionId).toBe('r2');
    } finally {
      db.close();
      f.close();
    }
  });

  it('requires the initial backup to match the whole source, including unrelated later edits', async () => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    try {
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      f.local.setSecretCiphertext('profile-secret', 'later');
      db.exec('BEGIN IMMEDIATE');
      expect(() =>
        installLegacyMigrationFence(db, {
          projectId: TARGET,
          ownerToken: 'owner-a',
          backupDir,
          expectedManifestSha256: backup.manifestSha256,
          assetIds: ['shared-asset'],
        }),
      ).toThrow(/backup|snapshot/iu);
      db.exec('COMMIT');
      expect(releasedWrite(f.path, TARGET)).toBe('saved');
      expect(f.local.getSecretCiphertext('profile-secret')).toBe('later');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
      f.close();
    }
  });

  it('refuses an unsafe synchronous setting before creating a fence', async () => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    try {
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      db.exec('PRAGMA synchronous = OFF');
      db.exec('BEGIN IMMEDIATE');
      expect(() =>
        installLegacyMigrationFence(db, {
          projectId: TARGET,
          ownerToken: 'owner-a',
          backupDir,
          expectedManifestSha256: backup.manifestSha256,
          assetIds: ['shared-asset'],
        }),
      ).toThrow(/synchronous|durab/iu);
      db.exec('COMMIT');
      expect(releasedWrite(f.path, TARGET)).toBe('saved');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
      f.close();
    }
  });

  it('refuses a fence that omits an asset referenced by the released project document', async () => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    try {
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      db.exec('BEGIN IMMEDIATE');
      expect(() =>
        installLegacyMigrationFence(db, {
          projectId: TARGET,
          ownerToken: 'owner-a',
          backupDir,
          expectedManifestSha256: backup.manifestSha256,
          assetIds: [],
        }),
      ).toThrow(/asset/iu);
      db.exec('COMMIT');
      expect(releasedWrite(f.path, TARGET)).toBe('saved');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
      f.close();
    }
  });

  it('upgrades a deferred transaction to a writer before installing the fence', async () => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    try {
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      db.exec('BEGIN DEFERRED');
      installLegacyMigrationFence(db, {
        projectId: TARGET,
        ownerToken: 'owner-a',
        backupDir,
        expectedManifestSha256: backup.manifestSha256,
        assetIds: ['shared-asset'],
      });
      expect(releasedWrite(f.path, TARGET)).toBe('busy');
      db.exec('COMMIT');
      expect(releasedWrite(f.path, TARGET)).toBe('fenced');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
      f.close();
    }
  });

  it('keeps separate owners fenced without removing the earlier project fence', async () => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    try {
      db.exec('BEGIN IMMEDIATE');
      const firstDir = join(f.root, 'first-backup');
      const first = await createPreMigrationSqliteBackup({
        sourceDbPath: f.path,
        backupDir: firstDir,
      });
      installLegacyMigrationFence(db, {
        projectId: TARGET,
        ownerToken: 'owner-a',
        backupDir: firstDir,
        expectedManifestSha256: first.manifestSha256,
        assetIds: ['shared-asset'],
      });
      db.exec('COMMIT');
      db.exec('BEGIN IMMEDIATE');
      const secondDir = join(f.root, 'second-backup');
      const second = await createPreMigrationSqliteBackup({
        sourceDbPath: f.path,
        backupDir: secondDir,
      });
      installLegacyMigrationFence(db, {
        projectId: OTHER,
        ownerToken: 'owner-b',
        backupDir: secondDir,
        expectedManifestSha256: second.manifestSha256,
        assetIds: ['unrelated-asset'],
      });
      db.exec('COMMIT');
      db.exec('BEGIN IMMEDIATE');
      expect(() =>
        installLegacyMigrationFence(db, {
          projectId: TARGET,
          ownerToken: 'owner-b',
          backupDir: firstDir,
          expectedManifestSha256: first.manifestSha256,
          assetIds: ['shared-asset'],
        }),
      ).toThrow(/owner|fence/iu);
      db.exec('COMMIT');
      expect(releasedWrite(f.path, TARGET)).toBe('fenced');
      expect(releasedWrite(f.path, OTHER)).toBe('fenced');
      expect(() => f.local.localAssets.markStored('shared-asset', f.media)).toThrow(
        'JOY_LEGACY_PROJECT_FENCED',
      );
      expect(() => f.local.localAssets.markStored('unrelated-asset', f.media)).toThrow(
        'JOY_LEGACY_PROJECT_FENCED',
      );
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
      f.close();
    }
  });

  it('replays ownership for Unicode asset IDs independent of SQLite sort order', async () => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    try {
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      const input = {
        projectId: TARGET,
        ownerToken: 'owner-a',
        backupDir,
        expectedManifestSha256: backup.manifestSha256,
        assetIds: ['shared-asset', '\uE000', '😀'],
      };
      db.exec('BEGIN IMMEDIATE');
      expect(installLegacyMigrationFence(db, input)).toEqual({ replayed: false });
      db.exec('COMMIT');
      db.exec('BEGIN IMMEDIATE');
      expect(installLegacyMigrationFence(db, input)).toEqual({ replayed: true });
      db.exec('COMMIT');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
      f.close();
    }
  });

  it('leaves no partial fence if the installer process exits before commit', async () => {
    const f = fixture();
    try {
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      await crashFenceWorker(f.path, backupDir, backup.manifestSha256, false);
      const check = new DatabaseSync(f.path, { readOnly: true });
      try {
        expect(
          check.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'joy_legacy_%'").all(),
        ).toEqual([]);
      } finally {
        check.close();
      }
      expect(releasedWrite(f.path, TARGET)).toBe('saved');
      expect(f.local.getSecretCiphertext('profile-secret')).toBe('before');
      expect(
        verifyPreMigrationSqliteBackup(backupDir, { expectedManifestSha256: backup.manifestSha256 })
          .manifestSha256,
      ).toBe(backup.manifestSha256);
    } finally {
      f.close();
    }
  });

  it('keeps a committed fence after the installer process exits and refuses another owner', async () => {
    const f = fixture();
    try {
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      await crashFenceWorker(f.path, backupDir, backup.manifestSha256, true);
      expect(releasedWrite(f.path, TARGET)).toBe('fenced');
      expect(releasedWrite(f.path, OTHER)).toBe('saved');
      f.local.setSecretCiphertext('profile-secret', 'later');
      const db = new DatabaseSync(f.path);
      try {
        db.exec('BEGIN IMMEDIATE');
        expect(
          installLegacyMigrationFence(db, {
            projectId: TARGET,
            ownerToken: 'owner-a',
            backupDir,
            expectedManifestSha256: backup.manifestSha256,
            assetIds: ['shared-asset'],
          }),
        ).toEqual({ replayed: true });
        db.exec('COMMIT');
        db.exec('BEGIN IMMEDIATE');
        expect(() =>
          installLegacyMigrationFence(db, {
            projectId: TARGET,
            ownerToken: 'owner-b',
            backupDir,
            expectedManifestSha256: backup.manifestSha256,
            assetIds: ['shared-asset'],
          }),
        ).toThrow(/owner|fence/iu);
        db.exec('COMMIT');
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
        db.close();
      }
      expect(releasedWrite(f.path, TARGET)).toBe('fenced');
      expect(f.local.projectDocuments.get(OTHER)?.revisionId).toBe('r2');
      expect(f.local.getSecretCiphertext('profile-secret')).toBe('later');
    } finally {
      f.close();
    }
  });

  it('refuses an unsupported unique index without changing the source', async () => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    try {
      db.exec(
        'CREATE UNIQUE INDEX unsupported_revision ON project_documents(revision_id, project_id)',
      );
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      db.exec('BEGIN IMMEDIATE');
      expect(() =>
        installLegacyMigrationFence(db, {
          projectId: TARGET,
          ownerToken: 'owner-a',
          backupDir,
          expectedManifestSha256: backup.manifestSha256,
          assetIds: ['shared-asset'],
        }),
      ).toThrow(/unsupported|unique/iu);
      db.exec('ROLLBACK');
      expect(releasedWrite(f.path, TARGET)).toBe('saved');
    } finally {
      db.close();
      f.close();
    }
  });

  it.each([
    'CREATE TABLE unknown_project_data (project_id TEXT NOT NULL, payload TEXT)',
    'CREATE TRIGGER unknown_provider_trigger AFTER UPDATE ON provider_profiles BEGIN SELECT 1; END',
  ])('refuses an unqualified source schema: %s', async (schema) => {
    const f = fixture();
    const db = new DatabaseSync(f.path);
    try {
      db.exec(schema);
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({ sourceDbPath: f.path, backupDir });
      db.exec('BEGIN IMMEDIATE');
      expect(() =>
        installLegacyMigrationFence(db, {
          projectId: TARGET,
          ownerToken: 'owner-a',
          backupDir,
          expectedManifestSha256: backup.manifestSha256,
          assetIds: ['shared-asset'],
        }),
      ).toThrow(/unsupported/iu);
      db.exec('COMMIT');
      expect(releasedWrite(f.path, TARGET)).toBe('saved');
      expect(f.local.getProviderProfile('profile')?.id).toBe('profile');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
      f.close();
    }
  });
});
