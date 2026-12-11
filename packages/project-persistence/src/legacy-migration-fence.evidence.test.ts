import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { CommandTransaction } from '@joy-media/commands';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  validateSpikeProject,
  type SpikeProject,
} from '@joy-media/project-schema';
import { installLegacyMigrationFence } from './legacy-migration-fence.js';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import {
  migrateLegacyProjectToFolder,
  rollbackLegacyProjectMigration,
} from './project-folder-migration.js';
import {
  captureProjectFolderBinding,
  createProjectFolder,
  openProjectFolder,
  withProjectFolderOperation,
} from './project-folder-store.js';
import { readSavedProjectHeadFromDatabase, SqliteProjectHeadStore } from './project-head-store.js';
import { createPreMigrationSqliteBackup, verifyPreMigrationSqliteBackup } from './sqlite-backup.js';

const RELEASE = '2f8a793f6fc8e5b49c1b0a71c34aa61b4361665f';
const TARGET = 'project-migrating';
const OTHER = 'project-other';
const SOURCE_FILES = [
  'apps/desktop/src/jobs/job-dispatch.ts',
  'apps/desktop/src/store/asset-library-counts.ts',
  'apps/desktop/src/store/generation-job-store.ts',
  'apps/desktop/src/store/local-assets.ts',
  'apps/desktop/src/store/local-database.ts',
  'apps/desktop/src/store/migrations.ts',
  'apps/desktop/src/store/profile-binding.ts',
  'apps/desktop/src/store/project-documents.ts',
  'packages/commands/src/commands.ts',
  'packages/commands/src/history.ts',
  'packages/project-persistence/src/persistence.ts',
  'packages/project-persistence/src/browser-store.ts',
  'packages/project-persistence/src/sqlite-store.ts',
] as const;

interface ReleasedDocumentStore {
  put(write: {
    projectId: string;
    baseRevisionId: string;
    revisionId: string;
    document: unknown;
  }): { kind: string };
  get(projectId: string): { revisionId: string } | undefined;
}

interface ReleasedLocalDatabase {
  projectDocuments: ReleasedDocumentStore;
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

interface ReleasedProjectStore {
  writeTransaction(
    projectId: string,
    entry: { revision: number; payload: unknown; checksum: string },
  ): void;
  transactions(projectId: string): readonly { payload: unknown }[];
  close(): void;
}
interface ReleasedBrowserStore {
  transactions(projectId: string): readonly { payload: CommandTransaction }[];
}
interface ReleasedPersistence {
  initialize(project: SpikeProject): void;
  saveTransaction(
    project: SpikeProject,
    transaction: CommandTransaction,
    serverAvailable: boolean,
  ): SpikeProject;
  recover(projectId: string): { project: SpikeProject; revision: number };
}

let releaseDir: string;
let LocalDatabase: new (options: { filePath: string }) => ReleasedLocalDatabase;
let ProjectStore: new (path: string) => ReleasedProjectStore;
let BrowserStore: new (
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void },
  key: string,
) => ReleasedBrowserStore;
let BrowserPersistence: new (
  store: ReleasedBrowserStore,
  adapter: {
    projectId(project: SpikeProject): string;
    schemaVersion(project: SpikeProject): number;
    validate(project: SpikeProject): readonly { code: string; message: string }[];
    apply(project: SpikeProject, transaction: CommandTransaction): SpikeProject;
  },
) => ReleasedPersistence;
let releasedApplyTransaction: (
  project: SpikeProject,
  transaction: CommandTransaction,
) => { project: SpikeProject };
const fixtures: string[] = [];

beforeAll(() => {
  releaseDir = mkdtempSync(join(tmpdir(), 'joy-v112-release-'));
  writeFileSync(join(releaseDir, 'package.json'), '{"type":"commonjs"}');
  const schemaPath = createRequire(import.meta.url).resolve('@joy-media/project-schema');
  for (const file of SOURCE_FILES) {
    const source = execFileSync('git', ['show', `${RELEASE}:${file}`], { encoding: 'utf8' });
    let output = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: file,
    }).outputText;
    if (file === 'packages/commands/src/commands.ts') {
      const importText = 'require("@joy-media/project-schema")';
      if (!output.includes(importText))
        throw new Error('Released command schema import was not found.');
      output = output.replace(importText, `require(${JSON.stringify(schemaPath)})`);
    }
    const destination = join(releaseDir, file.replace(/\.ts$/u, '.js'));
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, output);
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
  BrowserStore = (
    require(join(releaseDir, 'packages/project-persistence/src/browser-store.js')) as {
      BrowserProjectStore: typeof BrowserStore;
    }
  ).BrowserProjectStore;
  BrowserPersistence = (
    require(join(releaseDir, 'packages/project-persistence/src/persistence.js')) as {
      LocalProjectPersistence: typeof BrowserPersistence;
    }
  ).LocalProjectPersistence;
  releasedApplyTransaction = (
    require(join(releaseDir, 'packages/commands/src/history.js')) as {
      applyTransaction: typeof releasedApplyTransaction;
    }
  ).applyTransaction;
});

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});
afterAll(() => {
  if (releaseDir !== undefined) rmSync(releaseDir, { recursive: true, force: true });
});

function fingerprint(path: string): string | null {
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'joy-v112-fence-'));
  fixtures.push(root);
  const sourceDbPath = join(root, 'legacy.sqlite');
  const mediaPath = join(root, 'original.bin');
  writeFileSync(mediaPath, 'disposable original');
  const local = new LocalDatabase({ filePath: sourceDbPath });
  const projects = new ProjectStore(sourceDbPath);
  for (const projectId of [TARGET, OTHER]) {
    const result = local.projectDocuments.put({
      projectId,
      baseRevisionId: '',
      revisionId: 'r1',
      document: { projectId },
    });
    if (result.kind !== 'saved') throw new Error('Could not seed the released project document.');
  }
  local.localAssets.register({
    id: 'shared-asset',
    kind: 'video',
    displayName: 'asset',
    sha256: 'a'.repeat(64),
    bytes: 19,
  });
  local.localAssets.markStored('shared-asset', mediaPath);
  local.setSecretCiphertext('profile-secret', 'disposable-ciphertext');
  local.saveProviderProfile({
    id: 'other-profile',
    provider: 'synthetic',
    baseUrl: 'https://example.invalid',
    modelId: 'synthetic',
    secretHandleId: 'profile-secret',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  });
  return {
    root,
    sourceDbPath,
    mediaPath,
    local,
    projects,
    close: () => {
      projects.close();
      local.close();
    },
  };
}

function externalDocumentWrite(path: string, baseRevisionId: string, revisionId: string): string {
  const modulePath = join(releaseDir, 'apps/desktop/src/store/project-documents.js');
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const { SqliteProjectDocumentStore } = require(process.argv[2]);
    const db = new DatabaseSync(process.argv[1]);
    try {
      db.exec('PRAGMA busy_timeout = 0');
      const store = new SqliteProjectDocumentStore(db, () => 'now');
      const result = store.put({ projectId: process.argv[3], baseRevisionId: process.argv[4], revisionId: process.argv[5], document: { revision: process.argv[5] } });
      process.stdout.write(result.kind);
    } catch (error) {
      if (String(error.message).includes('database is locked')) process.stdout.write('busy');
      else if (String(error.message).includes('disposable fence') || String(error.message).includes('JOY_LEGACY_PROJECT_FENCED')) process.stdout.write('fenced');
      else process.stdout.write('unexpected-error');
    } finally { db.close(); }
  `;
  const child = spawnSync(
    process.execPath,
    ['-e', script, path, modulePath, TARGET, baseRevisionId, revisionId],
    {
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(0);
  return child.stdout;
}

describe('released v1.1.2 migration fence evidence', () => {
  it('migrates a valid released project, installs durable post-backup fence, and leaves unrelated shared assets/profiles untouched', async () => {
    const f = fixture();
    const projectsRoot = join(f.root, 'projects');
    mkdirSync(projectsRoot);
    const bytes = readFileSync(f.mediaPath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const { visual } = createEmptyEditorProject({
      projectId: TARGET,
      title: 'Released project',
      now: '2026-01-01T00:00:00.000Z',
      width: 1280,
      height: 720,
      fps: 30,
    });
    const document = {
      ...visual,
      assets: {
        'actual-asset': {
          id: 'actual-asset',
          kind: 'video',
          displayName: 'original',
          sha256,
          bytes: bytes.length,
        },
      },
      legacyExtension: { preserved: true },
    };
    try {
      expect(
        f.local.projectDocuments.put({
          projectId: TARGET,
          baseRevisionId: 'r1',
          revisionId: 'r2',
          document,
        }).kind,
      ).toBe('saved');
      expect(
        f.local.localAssets.register({
          id: 'actual-asset',
          kind: 'video',
          displayName: 'original',
          sha256,
          bytes: bytes.length,
        }).kind,
      ).toBe('registered');
      expect(f.local.localAssets.markStored('actual-asset', f.mediaPath)).toBe(true);
      const options = {
        sourceDbPath: f.sourceDbPath,
        projectId: TARGET,
        backupDir: join(f.root, 'backup'),
        projectsRoot,
        catalogPath: join(f.root, 'catalog.sqlite'),
      };
      const result = await migrateLegacyProjectToFolder(options);
      expect(result.ok, result.ok ? '' : result.message).toBe(true);
      expect(existsSync(options.backupDir)).toBe(true);
      expect(existsSync(options.catalogPath)).toBe(true);
      expect(externalDocumentWrite(f.sourceDbPath, 'r2', 'r3')).toBe('fenced');
      expect(f.local.localAssets.markStored('shared-asset', f.mediaPath)).toBe(true);
      expect(readFileSync(f.mediaPath)).toEqual(bytes);
      f.local.setSecretCiphertext('profile-secret', 'later');
      expect(f.local.getProviderProfile('other-profile')?.id).toBe('other-profile');
      expect(f.local.getSecretCiphertext('profile-secret')).toBe('later');
      const replay = await migrateLegacyProjectToFolder(options);
      expect(replay).toMatchObject({ ok: false, code: 'exists' });
    } finally {
      f.close();
    }
  });

  it('shows the released browser timeline writer can commit after the SQLite fence', async () => {
    const f = fixture();
    const { timeline, visual } = createEmptyEditorProject({
      projectId: TARGET,
      title: 'Released project',
      now: '2026-01-01T00:00:00.000Z',
      width: 1280,
      height: 720,
      fps: 30,
    });
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const browser = new BrowserStore(storage, 'joy-media.timeline-project-log.v1');
    const persistence = new BrowserPersistence(browser, {
      projectId: (project) => project.id,
      schemaVersion: (project) => project.schemaVersion,
      validate: validateSpikeProject,
      apply: (project, transaction) => releasedApplyTransaction(project, transaction).project,
    });
    const db = new DatabaseSync(f.sourceDbPath);
    try {
      expect(
        f.local.projectDocuments.put({
          projectId: TARGET,
          baseRevisionId: 'r1',
          revisionId: 'r2',
          document: visual,
        }).kind,
      ).toBe('saved');
      persistence.initialize(timeline);
      const backupDir = join(f.root, 'browser-gap-backup');
      const backup = await createPreMigrationSqliteBackup({
        sourceDbPath: f.sourceDbPath,
        backupDir,
      });
      db.exec('BEGIN IMMEDIATE');
      installLegacyMigrationFence(db, {
        projectId: TARGET,
        ownerToken: 'browser-gap-owner',
        backupDir,
        expectedManifestSha256: backup.manifestSha256,
        assetIds: [],
      });
      db.exec('COMMIT');
      expect(externalDocumentWrite(f.sourceDbPath, 'r2', 'r3')).toBe('fenced');
      const transaction: CommandTransaction = {
        label: 'Edit browser-only timeline',
        commands: [
          {
            type: 'timeline.insertClip',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clip: {
                id: 'browser-only-clip',
                kind: 'video',
                assetId: 'browser-only-asset',
                startUs: 0,
                durationUs: 1_000_000,
                sourceInUs: 0,
              },
            },
          },
          {
            type: 'property.setTrackEnabled',
            payload: { compositionId: 'root', trackId: 'track-0', enabled: false },
          },
        ],
      };
      const edited = persistence.saveTransaction(timeline, transaction, false);
      expect(edited.compositions['root']?.tracks[0]?.enabled).toBe(false);
      expect(edited.compositions['root']?.tracks[0]?.clips[0]).toMatchObject({
        assetId: 'browser-only-asset',
      });
      expect(visual.assets['browser-only-asset']).toBeUndefined();
      expect(browser.transactions(TARGET)).toHaveLength(1);
      const recovered = persistence.recover(TARGET);
      expect(recovered.revision).toBe(1);
      expect(recovered.project.compositions['root']?.tracks[0]?.enabled).toBe(false);
      expect(recovered.project.compositions['root']?.tracks[0]?.clips[0]).toMatchObject({
        assetId: 'browser-only-asset',
      });
      expect(f.local.projectDocuments.get(TARGET)?.revisionId).toBe('r2');
      expect(f.local.getProviderProfile('other-profile')?.id).toBe('other-profile');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
      f.close();
    }
  });

  it('refuses migration without changing a released WAL database, shared profile, secret, or media', async () => {
    const f = fixture();
    try {
      const paths = [f.sourceDbPath, `${f.sourceDbPath}-wal`, f.mediaPath];
      expect(existsSync(paths[1]!)).toBe(true);
      const before = paths.map(fingerprint);
      const result = await migrateLegacyProjectToFolder({
        sourceDbPath: f.sourceDbPath,
        projectId: TARGET,
        backupDir: join(f.root, 'backup'),
        projectsRoot: join(f.root, 'projects'),
        catalogPath: join(f.root, 'catalog.sqlite'),
      });
      expect(result).toMatchObject({ ok: false, code: 'damaged' });
      expect(paths.map(fingerprint)).toEqual(before);
      expect(existsSync(join(f.root, 'catalog.sqlite'))).toBe(false);
      expect(f.local.getProviderProfile('other-profile')?.id === 'other-profile').toBe(true);
      expect(f.local.getSecretCiphertext('profile-secret') === 'disposable-ciphertext').toBe(true);
      expect(f.local.projectDocuments.get(OTHER)?.revisionId).toBe('r1');
      expect(externalDocumentWrite(f.sourceDbPath, 'r1', 'r2')).toBe('saved');
    } finally {
      f.close();
    }
  });

  it('shows a live released writer can save after a temporary lock, but its preprepared update sees a committed trigger', async () => {
    const f = fixture();
    const lock = new DatabaseSync(f.sourceDbPath);
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
      const { DatabaseSync } = require('node:sqlite');
      const readline = require('node:readline');
      const { SqliteProjectDocumentStore } = require(process.argv[2]);
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA busy_timeout = 0');
      const store = new SqliteProjectDocumentStore(db, () => 'now');
      const prepared = db.prepare('UPDATE project_documents SET revision_id = ?, document_json = ?, updated_at = ? WHERE project_id = ?');
      const input = readline.createInterface({ input: process.stdin });
      input.on('line', line => {
        const command = JSON.parse(line);
        try {
          if (command.kind === 'prepared') {
            prepared.run('r4', '{}', 'now', process.argv[3]);
            process.stdout.write('saved\\n');
          } else {
            const result = store.put({ projectId: process.argv[3], baseRevisionId: command.base, revisionId: command.revision, document: { revision: command.revision } });
            process.stdout.write(result.kind + '\\n');
          }
        } catch (error) {
          if (String(error.message).includes('database is locked')) process.stdout.write('busy\\n');
          else if (String(error.message).includes('disposable fence')) process.stdout.write('fenced\\n');
          else process.stdout.write('unexpected-error\\n');
        }
      });
      input.on('close', () => db.close());
      process.stdout.write('ready\\n');
    `,
        f.sourceDbPath,
        join(releaseDir, 'apps/desktop/src/store/project-documents.js'),
        TARGET,
      ],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async (): Promise<string> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          lines.next(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Legacy writer timed out.')), 10_000);
          }),
        ]);
        if (result.done) throw new Error('Legacy writer exited early.');
        return result.value;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    const command = async (value: object): Promise<string> => {
      child.stdin.write(`${JSON.stringify(value)}\n`);
      return next();
    };
    try {
      expect(await next()).toBe('ready');
      expect(await command({ base: 'r1', revision: 'r2' })).toBe('saved');
      lock.exec('BEGIN IMMEDIATE');
      expect(await command({ base: 'r2', revision: 'r3' })).toBe('busy');
      lock.exec('ROLLBACK');
      expect(await command({ base: 'r2', revision: 'r3' })).toBe('saved');
      expect(f.local.projectDocuments.get(TARGET)?.revisionId).toBe('r3');
      const backupDir = join(f.root, 'prepared-trigger-backup');
      const backup = await createPreMigrationSqliteBackup({
        sourceDbPath: f.sourceDbPath,
        backupDir,
      });
      verifyPreMigrationSqliteBackup(backupDir, { expectedManifestSha256: backup.manifestSha256 });
      lock.exec(
        "CREATE TRIGGER disposable_fence BEFORE UPDATE ON project_documents WHEN OLD.project_id = 'project-migrating' BEGIN SELECT RAISE(ABORT, 'disposable fence'); END",
      );
      expect(await command({ kind: 'prepared' })).toBe('fenced');
      expect(await command({ base: 'r3', revision: 'r4' })).toBe('fenced');
      expect(f.local.projectDocuments.get(TARGET)?.revisionId).toBe('r3');
    } finally {
      lock.close();
      const exited = child.exitCode === null ? once(child, 'exit') : Promise.resolve();
      child.stdin.end();
      await exited;
      f.close();
    }
  });

  it('retains an abandoned trigger across refused retries and shows the shared asset is not fenced', async () => {
    const f = fixture();
    try {
      const backupDir = join(f.root, 'abandoned-trigger-backup');
      const backup = await createPreMigrationSqliteBackup({
        sourceDbPath: f.sourceDbPath,
        backupDir,
      });
      verifyPreMigrationSqliteBackup(backupDir, { expectedManifestSha256: backup.manifestSha256 });
      const paths = [f.sourceDbPath, `${f.sourceDbPath}-wal`];
      const before = paths.map(fingerprint);
      const child = spawnSync(
        process.execPath,
        [
          '-e',
          `
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(process.argv[1]);
        db.exec("CREATE TRIGGER disposable_fence BEFORE UPDATE ON project_documents WHEN OLD.project_id = 'project-migrating' BEGIN SELECT RAISE(ABORT, 'disposable fence'); END");
        process.exit(23);
      `,
          f.sourceDbPath,
        ],
        { timeout: 10_000 },
      );
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(23);
      expect(paths.map(fingerprint).some((digest, index) => digest !== before[index])).toBe(true);
      expect(externalDocumentWrite(f.sourceDbPath, 'r1', 'r2')).toBe('fenced');
      const afterCrash = paths.map(fingerprint);
      const options = {
        sourceDbPath: f.sourceDbPath,
        projectId: TARGET,
        backupDir: join(f.root, 'backup'),
        projectsRoot: join(f.root, 'projects'),
        catalogPath: join(f.root, 'catalog.sqlite'),
      };
      expect(await migrateLegacyProjectToFolder(options)).toMatchObject({
        ok: false,
        code: 'damaged',
      });
      expect(
        await migrateLegacyProjectToFolder({ ...options, backupDir: join(f.root, 'backup-retry') }),
      ).toMatchObject({ ok: false, code: 'damaged' });
      expect(paths.map(fingerprint)).toEqual(afterCrash);
      expect(externalDocumentWrite(f.sourceDbPath, 'r1', 'r2')).toBe('fenced');
      const changedPath = join(f.root, 'other-original.bin');
      writeFileSync(changedPath, 'other disposable original');
      expect(f.local.localAssets.markStored('shared-asset', changedPath)).toBe(true);
    } finally {
      f.close();
    }
  });

  it('shows why the released INSERT OR REPLACE writer also needs an INSERT fence', async () => {
    const f = fixture();
    const guard = new DatabaseSync(f.sourceDbPath);
    try {
      f.projects.writeTransaction(TARGET, {
        revision: 1,
        payload: { sequence: 1 },
        checksum: 'first',
      });
      const deleteBackupDir = join(f.root, 'delete-trigger-backup');
      const deleteBackup = await createPreMigrationSqliteBackup({
        sourceDbPath: f.sourceDbPath,
        backupDir: deleteBackupDir,
      });
      verifyPreMigrationSqliteBackup(deleteBackupDir, {
        expectedManifestSha256: deleteBackup.manifestSha256,
      });
      guard.exec(
        "CREATE TRIGGER disposable_delete_fence BEFORE DELETE ON transactions WHEN OLD.project_id = 'project-migrating' BEGIN SELECT RAISE(ABORT, 'disposable fence'); END",
      );
      f.projects.writeTransaction(TARGET, {
        revision: 1,
        payload: { sequence: 2 },
        checksum: 'second',
      });
      expect((f.projects.transactions(TARGET)[0]?.payload as { sequence: number }).sequence).toBe(
        2,
      );
      const insertBackupDir = join(f.root, 'insert-trigger-backup');
      const insertBackup = await createPreMigrationSqliteBackup({
        sourceDbPath: f.sourceDbPath,
        backupDir: insertBackupDir,
      });
      verifyPreMigrationSqliteBackup(insertBackupDir, {
        expectedManifestSha256: insertBackup.manifestSha256,
      });
      guard.exec(
        "CREATE TRIGGER disposable_insert_fence BEFORE INSERT ON transactions WHEN NEW.project_id = 'project-migrating' BEGIN SELECT RAISE(ABORT, 'disposable fence'); END",
      );
      expect(() =>
        f.projects.writeTransaction(TARGET, {
          revision: 1,
          payload: { sequence: 3 },
          checksum: 'third',
        }),
      ).toThrow('disposable fence');
    } finally {
      guard.close();
      f.close();
    }
  });

  it('shows that restoring the old verified snapshot would discard later acknowledged unrelated edits', async () => {
    const f = fixture();
    try {
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({
        sourceDbPath: f.sourceDbPath,
        backupDir,
      });
      const verified = verifyPreMigrationSqliteBackup(backupDir, {
        expectedManifestSha256: backup.manifestSha256,
      });
      expect(
        f.local.projectDocuments.put({
          projectId: OTHER,
          baseRevisionId: 'r1',
          revisionId: 'r2',
          document: { projectId: OTHER },
        }).kind,
      ).toBe('saved');
      f.local.setSecretCiphertext('profile-secret', 'later-disposable-ciphertext');
      const snapshot = new DatabaseSync(verified.snapshotDbPath, { readOnly: true });
      try {
        const document = snapshot
          .prepare('SELECT revision_id FROM project_documents WHERE project_id = ?')
          .get(OTHER) as { revision_id: string };
        const secret = snapshot
          .prepare('SELECT ciphertext_base64 FROM secrets WHERE handle_id = ?')
          .get('profile-secret') as { ciphertext_base64: string };
        expect(document.revision_id).toBe('r1');
        expect(secret.ciphertext_base64 === 'later-disposable-ciphertext').toBe(false);
        expect(f.local.projectDocuments.get(OTHER)?.revisionId).toBe('r2');
        expect(
          f.local.getSecretCiphertext('profile-secret') === 'later-disposable-ciphertext',
        ).toBe(true);
      } finally {
        snapshot.close();
      }
    } finally {
      f.close();
    }
  });

  it('refuses an edited folder rollback against a backup from the released project-document store', async () => {
    const f = fixture();
    try {
      const { timeline, visual } = createEmptyEditorProject({
        projectId: TARGET,
        title: 'Disposable project',
        now: '2026-01-01T00:00:00.000Z',
        width: 1280,
        height: 720,
        fps: 30,
      });
      expect(
        f.local.projectDocuments.put({
          projectId: TARGET,
          baseRevisionId: 'r1',
          revisionId: 'r2',
          document: visual,
        }).kind,
      ).toBe('saved');
      const backupDir = join(f.root, 'backup');
      const backup = await createPreMigrationSqliteBackup({
        sourceDbPath: f.sourceDbPath,
        backupDir,
      });
      const verified = verifyPreMigrationSqliteBackup(backupDir, {
        expectedManifestSha256: backup.manifestSha256,
      });
      const snapshotSha256 = verified.manifest.artifacts.find(
        (artifact) => artifact.role === 'sqlite-database',
      )?.sha256;
      if (snapshotSha256 === undefined) throw new Error('Fixture backup has no database.');
      const sourceSha256 = fingerprint(f.sourceDbPath);
      if (sourceSha256 === null) throw new Error('Fixture source is missing.');
      const migrationDigest = createHash('sha256')
        .update(
          JSON.stringify({
            version: 1,
            projectId: TARGET,
            sourceFormat: 'project_documents',
            sourceSha256,
            backupManifestSha256: backup.manifestSha256,
            snapshotSha256,
          }),
        )
        .digest('hex');
      const projectsRoot = join(f.root, 'projects');
      mkdirSync(projectsRoot);
      const created = await createProjectFolder(projectsRoot, 'Disposable project', TARGET);
      if (!created.ok) throw new Error(created.message);
      const folderRoot = created.value.root;
      let binding;
      try {
        const setup = await withProjectFolderOperation(created.value, TARGET, true, (db) => {
          const store = new SqliteProjectHeadStore({ database: db });
          try {
            const bundle = { timeline, visual, lookInstances: emptyLookInstancesDocument(TARGET) };
            store.commit({
              projectId: TARGET,
              requestKey: `legacy-migration-${migrationDigest}`,
              expectedRevision: null,
              bundle,
              policyDigest: 'legacy-project-folder-migration-v1',
              operationDigest: migrationDigest,
            });
          } finally {
            store.close();
          }
          db.exec(`CREATE TABLE project_documents (
            project_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, document_json TEXT NOT NULL,
            look_instances_json TEXT, updated_at TEXT NOT NULL
          )`);
          db.prepare('INSERT INTO project_documents VALUES (?, ?, ?, NULL, ?)').run(
            TARGET,
            'r2',
            JSON.stringify(visual),
            '2026-01-01',
          );
          db.exec(`CREATE TABLE joy_folder_migration (
            project_id TEXT PRIMARY KEY NOT NULL, source_format TEXT NOT NULL, source_file_name TEXT NOT NULL,
            source_sha256 TEXT NOT NULL, backup_manifest_sha256 TEXT NOT NULL, snapshot_sha256 TEXT NOT NULL, migrated_at TEXT NOT NULL
          )`);
          db.prepare('INSERT INTO joy_folder_migration VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            TARGET,
            'project_documents',
            'legacy.sqlite',
            sourceSha256,
            backup.manifestSha256,
            snapshotSha256,
            '2026-01-01',
          );
        });
        if (!setup.ok) throw new Error(setup.message);
        const captured = captureProjectFolderBinding(created.value);
        if (!captured.ok) throw new Error(captured.message);
        binding = captured.value;
      } finally {
        await created.value.close();
      }
      const catalogPath = join(f.root, 'catalog.sqlite');
      const catalog = new SqliteProjectFolderCatalog(catalogPath);
      try {
        expect(catalog.register({ projectId: TARGET, root: folderRoot, binding }).kind).toBe(
          'registered',
        );
      } finally {
        catalog.close();
      }
      const rollbackOptions = {
        projectId: TARGET,
        backupDir,
        expectedBackupManifestSha256: backup.manifestSha256,
        catalogPath,
        restoreDbPath: join(f.root, 'restore', 'legacy.sqlite'),
      };
      const beforeEditVerify = await rollbackLegacyProjectMigration({
        projectId: TARGET,
        backupDir,
        expectedBackupManifestSha256: backup.manifestSha256,
      });
      expect(beforeEditVerify).toMatchObject({ ok: true, value: { catalogUnregistered: false } });
      const editable = await openProjectFolder(folderRoot, TARGET, 'write');
      if (!editable.ok) throw new Error(editable.message);
      let editedRevision = '';
      try {
        const edited = await withProjectFolderOperation(editable.value, TARGET, true, (db) => {
          const store = new SqliteProjectHeadStore({ database: db });
          try {
            const head = store.readHead(TARGET);
            if (head === undefined) throw new Error('Fixture project head is missing.');
            return store.commit({
              projectId: TARGET,
              requestKey: 'later-edit',
              expectedRevision: head.revision,
              bundle: {
                ...head.bundle,
                visual: { ...head.bundle.visual, title: 'Edited project' },
              },
              policyDigest: 'fixture',
              operationDigest: 'edited',
            });
          } finally {
            store.close();
          }
        });
        if (!edited.ok) throw new Error(edited.message);
        editedRevision = edited.value.resultingRevision;
      } finally {
        await editable.value.close();
      }
      const protectedPaths = [
        f.sourceDbPath,
        `${f.sourceDbPath}-wal`,
        f.mediaPath,
        verified.snapshotDbPath,
        verified.manifestPath,
      ];
      const before = protectedPaths.map(fingerprint);
      const rollback = await rollbackLegacyProjectMigration(rollbackOptions);
      expect(rollback).toMatchObject({ ok: false, code: 'changed' });
      if (!rollback.ok) expect(rollback.message).toContain('post-migration operations');
      expect(protectedPaths.map(fingerprint)).toEqual(before);
      expect(existsSync(join(f.root, 'restore', 'legacy.sqlite'))).toBe(false);
      const unchangedCatalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
      try {
        expect(unchangedCatalog.get(TARGET)?.root).toBe(folderRoot);
      } finally {
        unchangedCatalog.close();
      }
      const reopened = await openProjectFolder(folderRoot, TARGET, 'read-only');
      if (!reopened.ok) throw new Error(reopened.message);
      try {
        const head = await withProjectFolderOperation(reopened.value, TARGET, false, (db) =>
          readSavedProjectHeadFromDatabase(db, TARGET),
        );
        if (!head.ok) throw new Error(head.message);
        expect(head.value?.revision).toBe(editedRevision);
      } finally {
        await reopened.value.close();
      }
    } finally {
      f.close();
    }
  });
});
