import { qualifiedTestRoot } from '../../../tooling/qa/qualified-test-root.mjs';
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyTransaction } from '@joy-media/commands';
import type { CommandTransaction } from '@joy-media/commands';
import {
  canonicalBindingKey,
  colorPropertyBinding,
  createIdentityColorGrade,
  migrateV0ToV1,
  validateJoyProjectV1,
  validateSpikeProject,
} from '@joy-media/project-schema';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import {
  InMemoryProjectStore,
  LocalProjectPersistence,
  PersistenceError,
  ProjectLockManager,
} from './persistence.js';
import type { PersistenceAdapter } from './persistence.js';
import { JsonFileProjectStore } from './desktop-store.js';
import { BrowserProjectStore } from './browser-store.js';
import { SqliteProjectStore } from './sqlite-store.js';
import {
  PRE_MIGRATION_BACKUP_DB_FILENAME,
  PRE_MIGRATION_BACKUP_FORMAT,
  PRE_MIGRATION_BACKUP_MANIFEST_FILENAME,
  SqliteBackupError,
  createPreMigrationSqliteBackup,
  verifyPreMigrationSqliteBackup,
} from './desktop.js';
import {
  isBackupWriteCapacityOrIoError,
  requireQualifiedWindowsNtfsVolume,
  syncVerifiedPreMigrationBackupForFence,
} from './sqlite-backup.js';

const adapter: PersistenceAdapter<SpikeProject, CommandTransaction> = {
  projectId: (project) => project.id,
  schemaVersion: (project) => project.schemaVersion,
  validate: validateSpikeProject,
  apply: (project, transaction) => applyTransaction(project, transaction).project,
};

const joyProjectAdapter: PersistenceAdapter<JoyProjectV1, CommandTransaction> = {
  projectId: (project) => project.id,
  schemaVersion: (project) => project.schemaVersion,
  validate: validateJoyProjectV1,
  apply: (project) => project,
};

function insert(id: string): CommandTransaction {
  return {
    label: `Insert ${id}`,
    commands: [
      {
        type: 'timeline.insertClip',
        payload: {
          compositionId: 'root',
          trackId: 'track-0',
          clip: makeVideoClip(id, 0, 1_000_000),
        },
      },
    ],
  };
}

/** Distinct start times so a run of inserts does not overlap itself. */
function insertAt(id: string, startUs: number): CommandTransaction {
  return {
    label: `Insert ${id}`,
    commands: [
      {
        type: 'timeline.insertClip',
        payload: {
          compositionId: 'root',
          trackId: 'track-0',
          clip: makeVideoClip(id, startUs, 1_000_000),
        },
      },
    ],
  };
}

describe('local project persistence', () => {
  it('reopens a verified snapshot plus command log', () => {
    const store = new InMemoryProjectStore<SpikeProject, CommandTransaction>();
    const persistence = new LocalProjectPersistence(store, adapter);
    const initial = emptySpikeProject();
    persistence.initialize(initial);
    const next = persistence.saveTransaction(initial, insert('clip-1'), true);
    expect(persistence.recover(initial.id)).toMatchObject({
      project: next,
      revision: 1,
      recoveredWithWarnings: false,
    });
    expect(persistence.autosaveState).toBe('saved-locally');
  });

  it('stops recovery at a truncated log entry and retains the last valid revision', () => {
    const store = new InMemoryProjectStore<SpikeProject, CommandTransaction>();
    const persistence = new LocalProjectPersistence(store, adapter);
    const initial = emptySpikeProject();
    persistence.initialize(initial);
    persistence.saveTransaction(initial, insert('clip-1'), false);
    store.corruptLastTransaction(initial.id);
    const recovered = persistence.recover(initial.id);
    expect(recovered).toMatchObject({ project: initial, revision: 0, recoveredWithWarnings: true });
    expect(recovered.warnings[0]).toMatch(/checksum/);
    expect(persistence.autosaveState).toBe('saved-locally-server-unavailable');
  });

  it('persists a desktop snapshot plus log across a fresh store instance', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-persistence-'));
    const filePath = join(directory, 'project-store.json');
    const initial = emptySpikeProject();
    const first = new LocalProjectPersistence(
      new JsonFileProjectStore<SpikeProject, CommandTransaction>(filePath),
      adapter,
    );
    first.initialize(initial);
    const expected = first.saveTransaction(initial, insert('clip-1'), true);

    expect(existsSync(filePath)).toBe(true);
    const reopened = new LocalProjectPersistence(
      new JsonFileProjectStore<SpikeProject, CommandTransaction>(filePath),
      adapter,
    );
    expect(reopened.recover(initial.id)).toMatchObject({ project: expected, revision: 1 });
  });

  it('reopens the saved output color grade from a desktop project snapshot', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-color-persistence-'));
    const filePath = join(directory, 'project-store.json');
    const identity = createIdentityColorGrade();
    const grade = {
      ...identity,
      adjust: {
        ...identity.adjust!,
        temperature: 0.4,
        tint: -0.2,
        exposure: 1,
        contrast: 0.3,
        pivot: 0.65,
        highlights: 0.35,
        shadows: -0.25,
        whites: 0.45,
        blacks: -0.4,
        saturation: 1.4,
        vibrance: 0.5,
        hue: 45,
      },
      lut: { builtIn: 'warm-cinema' as const, intensity: 0.6 },
    };
    const project: JoyProjectV1 = {
      ...migrateV0ToV1(emptySpikeProject()).project,
      colorGrade: grade,
    };

    new LocalProjectPersistence(
      new JsonFileProjectStore<JoyProjectV1, CommandTransaction>(filePath),
      joyProjectAdapter,
    ).initialize(project);

    const reopened = new LocalProjectPersistence(
      new JsonFileProjectStore<JoyProjectV1, CommandTransaction>(filePath),
      joyProjectAdapter,
    ).recover(project.id);
    expect(reopened.project.colorGrade).toEqual(grade);
  });

  /** Saves a project to a desktop snapshot file and reads it back through a fresh store. */
  function reopenDesktopProject(project: JoyProjectV1): JoyProjectV1 {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-media-color-reopen-')),
      'project-store.json',
    );
    new LocalProjectPersistence(
      new JsonFileProjectStore<JoyProjectV1, CommandTransaction>(filePath),
      joyProjectAdapter,
    ).initialize(project);
    return new LocalProjectPersistence(
      new JsonFileProjectStore<JoyProjectV1, CommandTransaction>(filePath),
      joyProjectAdapter,
    ).recover(project.id).project;
  }

  it.each(['none', 'clean-contrast', 'soft-film', 'cool-fade', 'monochrome'] as const)(
    'reopens the %s look of the output grade with the same LUT intensity',
    (look) => {
      const grade = {
        ...createIdentityColorGrade(),
        lut: { builtIn: look, intensity: 0.7 },
      };
      const project: JoyProjectV1 = {
        ...migrateV0ToV1(emptySpikeProject()).project,
        colorGrade: grade,
      };
      expect(reopenDesktopProject(project).colorGrade).toEqual(grade);
    },
  );

  it('reopens clip grades, the saved keyframes and the output grade together', () => {
    const identity = createIdentityColorGrade();
    const outputGrade = {
      ...identity,
      adjust: { ...identity.adjust!, temperature: 0.4, exposure: -0.5, hue: 30 },
      lut: { builtIn: 'soft-film' as const, intensity: 0.8 },
    };
    const clipGrade = {
      ...identity,
      adjust: { ...identity.adjust!, tint: -0.2, saturation: 0.6 },
      lut: { builtIn: 'monochrome' as const, intensity: 0.4 },
    };
    const spike = emptySpikeProject();
    const root = spike.compositions[spike.rootCompositionId]!;
    const [firstTrack, ...otherTracks] = root.tracks;
    const withClip = {
      ...spike,
      compositions: {
        [root.id]: {
          ...root,
          tracks: [
            {
              ...firstTrack!,
              clips: [...firstTrack!.clips, makeVideoClip('clip-1', 0, 2_000_000)],
            },
            ...otherTracks,
          ],
        },
      },
    };

    // Keyframes are stored under their canonical binding keys, one per kind the panel writes.
    const outputTemperature = colorPropertyBinding('output', 'adjust.temperature');
    const outputHue = colorPropertyBinding('output', 'adjust.hue');
    const outputLook = colorPropertyBinding('output', 'lut.reference');
    const clipTint = colorPropertyBinding('clip', 'adjust.tint', 'clip-1');
    const propertyAnimations: NonNullable<JoyProjectV1['propertyAnimations']> = {
      [canonicalBindingKey(outputTemperature)]: {
        binding: outputTemperature,
        value: {
          kind: 'scalar',
          curve: { keyframes: [{ timeUs: 500_000, value: 0.4, interpolation: 'linear' }] },
        },
      },
      [canonicalBindingKey(outputHue)]: {
        binding: outputHue,
        value: {
          kind: 'hue',
          curve: { keyframes: [{ timeUs: 500_000, value: 30, interpolation: 'linear' }] },
        },
      },
      [canonicalBindingKey(outputLook)]: {
        binding: outputLook,
        value: {
          kind: 'string',
          keys: [
            { timeUs: 0, value: 'builtin:none' },
            { timeUs: 1_000_000, value: 'builtin:soft-film' },
          ],
        },
      },
      [canonicalBindingKey(clipTint)]: {
        binding: clipTint,
        value: {
          kind: 'scalar',
          curve: { keyframes: [{ timeUs: 250_000, value: -0.2, interpolation: 'linear' }] },
        },
      },
    };
    const project: JoyProjectV1 = {
      ...migrateV0ToV1(withClip).project,
      colorGrade: outputGrade,
      clipColorGrades: { 'clip-1': clipGrade },
      propertyAnimations,
    };

    const reopened = reopenDesktopProject(project);
    expect(reopened.colorGrade).toEqual(outputGrade);
    expect(reopened.clipColorGrades).toEqual({ 'clip-1': clipGrade });
    expect(reopened.propertyAnimations).toEqual(propertyAnimations);
  });

  it('persists a browser-local snapshot plus log across a fresh store instance', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    const initial = emptySpikeProject();
    const first = new LocalProjectPersistence(
      new BrowserProjectStore<SpikeProject, CommandTransaction>(storage, 'timeline'),
      adapter,
    );
    first.initialize(initial);
    const expected = first.saveTransaction(initial, insert('clip-1'), false);
    const reopened = new LocalProjectPersistence(
      new BrowserProjectStore<SpikeProject, CommandTransaction>(storage, 'timeline'),
      adapter,
    );
    expect(reopened.recover(initial.id)).toMatchObject({ project: expected, revision: 1 });
  });

  it('exposes the transient syncing and unavailable-server autosave states', () => {
    const persistence = new LocalProjectPersistence(
      new InMemoryProjectStore<SpikeProject, CommandTransaction>(),
      adapter,
    );
    persistence.beginSync();
    expect(persistence.autosaveState).toBe('syncing');
    persistence.completeSync(false);
    expect(persistence.autosaveState).toBe('saved-locally-server-unavailable');
    expect(() => persistence.completeSync(true)).toThrow(
      expect.objectContaining({ code: 'PERSISTENCE_SYNC_NOT_ACTIVE' }),
    );
  });

  it('keeps a write-ahead recovery copy when durable storage fails', () => {
    const store = new InMemoryProjectStore<SpikeProject, CommandTransaction>();
    const persistence = new LocalProjectPersistence(store, adapter);
    const initial = emptySpikeProject();
    persistence.initialize(initial);
    store.failNextWrite = true;
    expect(() => persistence.saveTransaction(initial, insert('clip-1'), true)).toThrow(
      PersistenceError,
    );
    expect(persistence.autosaveState).toBe('save-error-recovery-available');
    expect(persistence.recoveryCopy(initial.id)).toEqual(initial);
  });

  it('prevents two clients from editing the same local project', () => {
    const locks = new ProjectLockManager();
    locks.acquire('project-1', 'tab-a');
    expect(() => locks.acquire('project-1', 'tab-b')).toThrow(
      expect.objectContaining({ code: 'PERSISTENCE_PROJECT_LOCKED' }),
    );
    locks.release('project-1', 'tab-a');
    expect(() => locks.acquire('project-1', 'tab-b')).not.toThrow();
  });

  it('reloads the second of two consecutive replacements', () => {
    // Snapshot revisions used to be derived from the transaction log alone, so
    // two replacements shared a revision and recovery picked the first.
    const store = new InMemoryProjectStore<SpikeProject, CommandTransaction>();
    const persistence = new LocalProjectPersistence(store, adapter);
    const initial = emptySpikeProject();
    persistence.initialize(initial);
    const once = applyTransaction(initial, insertAt('clip-1', 0)).project;
    const twice = applyTransaction(once, insertAt('clip-2', 1_000_000)).project;
    persistence.saveSnapshot(once, false);
    persistence.saveSnapshot(twice, false);
    expect(persistence.recover(initial.id).project).toEqual(twice);
  });

  it('replays a transaction written after a replacement', () => {
    const store = new InMemoryProjectStore<SpikeProject, CommandTransaction>();
    const persistence = new LocalProjectPersistence(store, adapter);
    const initial = emptySpikeProject();
    persistence.initialize(initial);
    const replaced = persistence.saveSnapshot(
      applyTransaction(initial, insertAt('clip-1', 0)).project,
      false,
    );
    const expected = persistence.saveTransaction(replaced, insertAt('clip-2', 1_000_000), false);
    expect(persistence.recover(initial.id).project).toEqual(expected);
  });

  it('keeps the snapshot log bounded and still recovers the newest', () => {
    const store = new InMemoryProjectStore<SpikeProject, CommandTransaction>();
    const persistence = new LocalProjectPersistence(store, adapter, 20, 3);
    const initial = emptySpikeProject();
    persistence.initialize(initial);
    let project = initial;
    for (let index = 0; index < 10; index++) {
      project = persistence.saveSnapshot(
        applyTransaction(project, insertAt(`clip-${index}`, index * 1_000_000)).project,
        false,
      );
    }
    expect(store.snapshots(initial.id)).toHaveLength(3);
    expect(persistence.recover(initial.id).project).toEqual(project);
  });

  it('lists project ids that have snapshots or transactions', () => {
    const store = new InMemoryProjectStore<SpikeProject, CommandTransaction>();
    const persistence = new LocalProjectPersistence(store, adapter);
    persistence.initialize(emptySpikeProject());
    expect(store.listProjectIds()).toEqual(['spike-project']);
  });

  it('BrowserProjectStore caches parsed state and prunes transactions older than the oldest retained snapshot', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    const store = new BrowserProjectStore<SpikeProject, CommandTransaction>(storage, 'timeline');
    const persistence = new LocalProjectPersistence(store, adapter, 2, 2);
    const initial = emptySpikeProject();
    persistence.initialize(initial);

    let project = initial;
    for (let index = 0; index < 6; index++) {
      project = persistence.saveTransaction(
        project,
        insertAt(`clip-${index}`, index * 1_000_000),
        true,
      );
    }
    // Retained snapshots are revisions [4, 6]; transactions <= 4 must be pruned while keeping > 4.
    expect(store.snapshots(initial.id).map((s) => s.revision)).toEqual([4, 6]);
    expect(store.transactions(initial.id).map((t) => t.revision)).toEqual([5, 6]);
    expect(persistence.recover(initial.id).project).toEqual(project);

    // Subsequent reads/writes reuse the cached parse when raw storage text is unchanged.
    const originalParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = ((
      text: string,
      reviver?: (this: unknown, key: string, value: unknown) => unknown,
    ) => {
      parseCalls += 1;
      return originalParse.call(JSON, text, reviver);
    }) as typeof JSON.parse;
    try {
      persistence.saveTransaction(project, insertAt('clip-7', 7_000_000), true);
      expect(parseCalls).toBe(0);
    } finally {
      JSON.parse = originalParse;
    }

    // External storage mutation invalidates the cache.
    const parsed = originalParse(values.get('timeline')!) as { projects: Record<string, unknown> };
    delete parsed.projects[initial.id];
    values.set('timeline', JSON.stringify(parsed));
    expect(store.listProjectIds()).toEqual([]);
  });
});

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function createIndexGapFixture(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE backup_items (id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
    INSERT INTO backup_items VALUES (1, 10), (2, 20);
    CREATE INDEX backup_items_value_idx ON backup_items(value);
  `);
}

function makeFixtureIndexInconsistent(dbPath: string): void {
  // Only call on a closed, freshly created synthetic fixture with no WAL.
  // Locate its index root using SQLite, then change the indexed value 10 to 11
  // in the leaf record for row 1. The table and B-tree structure stay intact.
  expect(existsSync(`${dbPath}-wal`)).toBe(false);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let rootPage: number;
  try {
    expect(db.prepare('SELECT id, value FROM backup_items NOT INDEXED ORDER BY id').all()).toEqual([
      { id: 1, value: 10 },
      { id: 2, value: 20 },
    ]);
    const row = db
      .prepare(
        "SELECT rootpage FROM sqlite_schema WHERE type = 'index' AND name = 'backup_items_value_idx'",
      )
      .get();
    expect(typeof row?.['rootpage']).toBe('number');
    rootPage = row!['rootpage'] as number;
  } finally {
    db.close();
  }

  const bytes = readFileSync(dbPath);
  const encodedPageSize = bytes.readUInt16BE(16);
  const pageSize = encodedPageSize === 1 ? 65536 : encodedPageSize;
  const pageOffset = (rootPage - 1) * pageSize;
  expect(rootPage).toBeGreaterThan(1);
  expect(pageOffset + pageSize).toBeLessThanOrEqual(bytes.length);
  expect(bytes[pageOffset]).toBe(0x0a); // index B-tree leaf page
  expect(bytes.readUInt16BE(pageOffset + 3)).toBe(2);
  const record = Buffer.from([0x04, 0x03, 0x01, 0x09, 0x0a]);
  const matches: number[] = [];
  for (let i = 0; i < 2; i++) {
    const offset = pageOffset + bytes.readUInt16BE(pageOffset + 8 + i * 2);
    if (bytes.subarray(offset, offset + record.length).equals(record)) matches.push(offset);
  }
  expect(matches).toHaveLength(1);
  bytes[matches[0]! + record.length - 1] = 11;
  writeFileSync(dbPath, bytes);
}

function expectFixtureIndexGap(dbPath: string): void {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    expect(db.prepare('SELECT id, value FROM backup_items NOT INDEXED ORDER BY id').all()).toEqual([
      { id: 1, value: 10 },
      { id: 2, value: 20 },
    ]);
    expect(db.prepare('PRAGMA quick_check').get()?.['quick_check']).toBe('ok');
    const problems = db.prepare('PRAGMA integrity_check').all();
    expect(
      problems.some(
        (row) =>
          typeof row['integrity_check'] === 'string' &&
          row['integrity_check'].includes('missing from index backup_items_value_idx'),
      ),
    ).toBe(true);
  } finally {
    db.close();
  }
}

describe('pre-migration SQLite/WAL backup snapshotter (PORT-02-T1)', () => {
  it('captures uncheckpointed WAL state via SHA-256 verified backup without mutating source or WAL', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-wal-backup-'));
    const sourceDir = join(root, 'source');
    const sourceDbPath = join(sourceDir, 'project-store.sqlite3');
    const backupDir = join(root, 'backup');
    const restoreDir = join(root, 'restore');
    let store: SqliteProjectStore<SpikeProject, CommandTransaction> | undefined;
    let walPinConnection: DatabaseSync | undefined;

    try {
      mkdirSync(sourceDir, { recursive: true });
      const initial = emptySpikeProject();
      store = new SqliteProjectStore<SpikeProject, CommandTransaction>(sourceDbPath);
      const persistence = new LocalProjectPersistence(store, adapter);
      persistence.initialize(initial);
      persistence.saveTransaction(initial, insertAt('clip-1', 0), true);

      // Pin WAL autocheckpoint off on an active connection and write another transaction so
      // committed frames remain exclusively in the `-wal` file prior to backup.
      walPinConnection = new DatabaseSync(sourceDbPath);
      walPinConnection.exec('PRAGMA wal_autocheckpoint = 0');
      const latest = persistence.saveTransaction(
        persistence.recover(initial.id).project,
        insertAt('clip-2', 1_000_000),
        true,
      );

      const sourceWalPath = `${sourceDbPath}-wal`;
      const sourceShmPath = `${sourceDbPath}-shm`;
      expect(existsSync(sourceWalPath)).toBe(true);
      expect(statSync(sourceWalPath).size).toBeGreaterThan(0);

      const sourceDbHashBefore = sha256File(sourceDbPath);
      const sourceWalHashBefore = sha256File(sourceWalPath);

      const backupResult = await createPreMigrationSqliteBackup({
        sourceDbPath,
        backupDir,
      });

      expect(backupResult.manifest.format).toBe(PRE_MIGRATION_BACKUP_FORMAT);
      expect(backupResult.manifest.source.journalMode.toLowerCase()).toBe('wal');
      expect(backupResult.manifest.source.hadWalFile).toBe(true);
      expect(backupResult.manifest.source.walBytes).toBe(statSync(sourceWalPath).size);
      expect(backupResult.manifest.artifacts).toHaveLength(1);
      expect(backupResult.manifest.artifacts[0]?.relativePath).toBe(
        PRE_MIGRATION_BACKUP_DB_FILENAME,
      );

      // Source DB and WAL bytes must be preserved untouched (no checkpoint or truncation).
      expect(existsSync(sourceWalPath)).toBe(true);
      expect(sha256File(sourceDbPath)).toBe(sourceDbHashBefore);
      expect(sha256File(sourceWalPath)).toBe(sourceWalHashBefore);

      // Snapshot verification must succeed without creating backup sidecars or mutating source.
      const sourceShmHashBeforeVerify = existsSync(sourceShmPath)
        ? sha256File(sourceShmPath)
        : null;
      const snapshotHashBeforeVerify = sha256File(backupResult.snapshotDbPath);
      const manifestHashBeforeVerify = sha256File(backupResult.manifestPath);

      const verified = verifyPreMigrationSqliteBackup(backupDir, {
        expectedManifestSha256: backupResult.manifestSha256,
      });

      expect(verified.manifestSha256).toBe(backupResult.manifestSha256);
      expect(verified.pageCount).toBe(backupResult.manifest.source.pageCount);
      expect(readdirSync(backupDir).sort()).toEqual([
        PRE_MIGRATION_BACKUP_MANIFEST_FILENAME,
        PRE_MIGRATION_BACKUP_DB_FILENAME,
      ]);
      expect(sha256File(backupResult.snapshotDbPath)).toBe(snapshotHashBeforeVerify);
      expect(sha256File(backupResult.manifestPath)).toBe(manifestHashBeforeVerify);
      expect(sha256File(sourceDbPath)).toBe(sourceDbHashBefore);
      expect(sha256File(sourceWalPath)).toBe(sourceWalHashBefore);
      expect(existsSync(sourceShmPath) ? sha256File(sourceShmPath) : null).toBe(
        sourceShmHashBeforeVerify,
      );

      // Close source handles and prove the backup alone recovers all WAL-committed edits.
      walPinConnection.close();
      walPinConnection = undefined;
      store.close();
      store = undefined;

      const restoredDbPath = join(restoreDir, 'restored.sqlite3');
      mkdirSync(restoreDir, { recursive: true });
      copyFileSync(verified.snapshotDbPath, restoredDbPath);
      const restoredStore = new SqliteProjectStore<SpikeProject, CommandTransaction>(
        restoredDbPath,
      );
      try {
        const recovered = new LocalProjectPersistence(restoredStore, adapter).recover(initial.id);
        expect(recovered.project).toEqual(latest);
        expect(recovered.revision).toBe(2);
        expect(recovered.recoveredWithWarnings).toBe(false);
      } finally {
        restoredStore.close();
      }
    } finally {
      try {
        walPinConnection?.close();
      } catch {
        // Ignore cleanup close error.
      }
      try {
        store?.close();
      } catch {
        // Ignore cleanup close error.
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to publish a WAL snapshot with missing index entries', async () => {
    const root = mkdtempSync(join(qualifiedTestRoot(), 'joy-media-backup-index-wal-'));
    const sourceDbPath = join(root, 'source.sqlite3');
    const backupDir = join(root, 'backup');
    let source: DatabaseSync | undefined;
    try {
      source = new DatabaseSync(sourceDbPath);
      createIndexGapFixture(source);
      source.close();
      source = undefined;
      makeFixtureIndexInconsistent(sourceDbPath);
      source = new DatabaseSync(sourceDbPath);
      source.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE wal_fixture (value INTEGER);
        INSERT INTO wal_fixture VALUES (1);
      `);
      expect(source.prepare('PRAGMA journal_mode').get()?.['journal_mode']).toBe('wal');
      expect(existsSync(`${sourceDbPath}-wal`)).toBe(true);
      expect(statSync(`${sourceDbPath}-wal`).size).toBeGreaterThan(32);
      expect(existsSync(`${sourceDbPath}-shm`)).toBe(true);
      expectFixtureIndexGap(sourceDbPath);
      const sourceHash = sha256File(sourceDbPath);
      const walHash = sha256File(`${sourceDbPath}-wal`);

      await expect(
        createPreMigrationSqliteBackup({ sourceDbPath, backupDir }),
      ).rejects.toMatchObject({ code: 'BACKUP_INTEGRITY_FAILED' });

      expect(sha256File(sourceDbPath)).toBe(sourceHash);
      expect(sha256File(`${sourceDbPath}-wal`)).toBe(walHash);
      expect(existsSync(join(backupDir, PRE_MIGRATION_BACKUP_DB_FILENAME))).toBe(false);
      expect(existsSync(join(backupDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME))).toBe(false);
    } finally {
      source?.close();
    }
  });

  it('refuses a checksum-matching backup with missing index entries', async () => {
    const root = mkdtempSync(join(qualifiedTestRoot(), 'joy-media-backup-index-verify-'));
    const sourceDbPath = join(root, 'source.sqlite3');
    try {
      const source = new DatabaseSync(sourceDbPath);
      try {
        createIndexGapFixture(source);
      } finally {
        source.close();
      }
      const sourceHash = sha256File(sourceDbPath);
      const created = await createPreMigrationSqliteBackup({
        sourceDbPath,
        backupDir: join(root, 'backup'),
      });

      makeFixtureIndexInconsistent(created.snapshotDbPath);
      expectFixtureIndexGap(created.snapshotDbPath);

      // Match both checksums to the altered snapshot so the SQLite check, not a
      // checksum failure, must detect the missing index entries.
      const manifest = JSON.parse(readFileSync(created.manifestPath, 'utf8')) as {
        artifacts: Array<{ sha256: string; bytes: number }>;
      };
      manifest.artifacts[0]!.sha256 = sha256File(created.snapshotDbPath);
      manifest.artifacts[0]!.bytes = statSync(created.snapshotDbPath).size;
      writeFileSync(created.manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      const expectedManifestSha256 = sha256File(created.manifestPath);

      expect(() =>
        verifyPreMigrationSqliteBackup(created.backupDir, { expectedManifestSha256 }),
      ).toThrowError(expect.objectContaining({ code: 'BACKUP_INTEGRITY_FAILED' }));
      expect(sha256File(sourceDbPath)).toBe(sourceHash);
    } finally {
      // Retain the synthetic fixture for inspection.
    }
  });

  it('verifies backup artifacts independently even if source is subsequently modified or removed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-backup-indep-'));
    const sourceDbPath = join(root, 'source.sqlite3');
    const backupDir = join(root, 'backup');
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(sourceDbPath);

    try {
      const persistence = new LocalProjectPersistence(store, adapter);
      persistence.initialize(emptySpikeProject());
    } finally {
      store.close();
    }

    try {
      const created = await createPreMigrationSqliteBackup({ sourceDbPath, backupDir });
      unlinkSync(sourceDbPath);
      const verified = verifyPreMigrationSqliteBackup(backupDir, {
        expectedManifestSha256: created.manifestSha256,
      });
      expect(verified.manifest.source.fileName).toBe('source.sqlite3');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed with typed errors on tampered, truncated, incomplete, or sidecar-contaminated backups', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-backup-tamper-'));
    const sourceDbPath = join(root, 'source.sqlite3');
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(sourceDbPath);

    try {
      const persistence = new LocalProjectPersistence(store, adapter);
      persistence.initialize(emptySpikeProject());
    } finally {
      store.close();
    }

    try {
      // 1. Same-size byte tampering inside snapshot.sqlite -> BACKUP_CHECKSUM_MISMATCH
      const tamperDir = join(root, 'bak-tamper');
      await createPreMigrationSqliteBackup({ sourceDbPath, backupDir: tamperDir });
      const snapPath = join(tamperDir, PRE_MIGRATION_BACKUP_DB_FILENAME);
      const snapBytes = readFileSync(snapPath);
      snapBytes[snapBytes.length - 1] = (snapBytes[snapBytes.length - 1]! ^ 0xff) & 0xff;
      writeFileSync(snapPath, snapBytes);
      expect(() => verifyPreMigrationSqliteBackup(tamperDir)).toThrowError(SqliteBackupError);
      try {
        verifyPreMigrationSqliteBackup(tamperDir);
      } catch (error) {
        expect(error).toBeInstanceOf(SqliteBackupError);
        expect((error as SqliteBackupError).code).toBe('BACKUP_CHECKSUM_MISMATCH');
      }

      // 2. Truncated snapshot.sqlite -> BACKUP_SIZE_MISMATCH
      const truncateDir = join(root, 'bak-truncate');
      await createPreMigrationSqliteBackup({ sourceDbPath, backupDir: truncateDir });
      const truncSnap = join(truncateDir, PRE_MIGRATION_BACKUP_DB_FILENAME);
      writeFileSync(truncSnap, readFileSync(truncSnap).subarray(0, 128));
      try {
        verifyPreMigrationSqliteBackup(truncateDir);
        expect.unreachable('expected size mismatch');
      } catch (error) {
        expect((error as SqliteBackupError).code).toBe('BACKUP_SIZE_MISMATCH');
      }

      // 3. Missing snapshot.sqlite -> BACKUP_INCOMPLETE
      const missingSnapDir = join(root, 'bak-missing-snap');
      await createPreMigrationSqliteBackup({ sourceDbPath, backupDir: missingSnapDir });
      unlinkSync(join(missingSnapDir, PRE_MIGRATION_BACKUP_DB_FILENAME));
      try {
        verifyPreMigrationSqliteBackup(missingSnapDir);
        expect.unreachable('expected incomplete backup');
      } catch (error) {
        expect((error as SqliteBackupError).code).toBe('BACKUP_INCOMPLETE');
      }

      // 4. Missing backup-manifest.json -> BACKUP_INCOMPLETE
      const missingManifestDir = join(root, 'bak-missing-manifest');
      await createPreMigrationSqliteBackup({ sourceDbPath, backupDir: missingManifestDir });
      unlinkSync(join(missingManifestDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME));
      try {
        verifyPreMigrationSqliteBackup(missingManifestDir);
        expect.unreachable('expected incomplete backup');
      } catch (error) {
        expect((error as SqliteBackupError).code).toBe('BACKUP_INCOMPLETE');
      }

      // 5. Tampered manifest when expectedManifestSha256 is pinned -> BACKUP_CHECKSUM_MISMATCH
      const manifestTamperDir = join(root, 'bak-manifest-tamper');
      const created = await createPreMigrationSqliteBackup({
        sourceDbPath,
        backupDir: manifestTamperDir,
      });
      const manifestPath = join(manifestTamperDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME);
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
      parsed['createdAt'] = '2020-01-01T00:00:00.000Z';
      writeFileSync(manifestPath, JSON.stringify(parsed));
      try {
        verifyPreMigrationSqliteBackup(manifestTamperDir, {
          expectedManifestSha256: created.manifestSha256,
        });
        expect.unreachable('expected manifest checksum mismatch');
      } catch (error) {
        expect((error as SqliteBackupError).code).toBe('BACKUP_CHECKSUM_MISMATCH');
      }

      // 6. Path traversal inside manifest relativePath -> BACKUP_MANIFEST_INVALID
      parsed['artifacts'] = [
        {
          role: 'sqlite-database',
          relativePath: '../escape.sqlite',
          sha256: '0'.repeat(64),
          bytes: 100,
        },
      ];
      writeFileSync(manifestPath, JSON.stringify(parsed));
      try {
        verifyPreMigrationSqliteBackup(manifestTamperDir);
        expect.unreachable('expected invalid manifest');
      } catch (error) {
        expect((error as SqliteBackupError).code).toBe('BACKUP_MANIFEST_INVALID');
      }

      // 7. Unexpected WAL sidecar inside backupDir -> BACKUP_INCOMPLETE
      const sidecarDir = join(root, 'bak-sidecar');
      await createPreMigrationSqliteBackup({ sourceDbPath, backupDir: sidecarDir });
      writeFileSync(join(sidecarDir, `${PRE_MIGRATION_BACKUP_DB_FILENAME}-wal`), 'rogue-wal');
      try {
        verifyPreMigrationSqliteBackup(sidecarDir);
        expect.unreachable('expected sidecar rejection');
      } catch (error) {
        expect((error as SqliteBackupError).code).toBe('BACKUP_INCOMPLETE');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed on missing, empty, or corrupt sources and existing backup targets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-backup-source-'));
    try {
      // Missing source
      await expect(
        createPreMigrationSqliteBackup({
          sourceDbPath: join(root, 'missing.sqlite3'),
          backupDir: join(root, 'bak-missing'),
        }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError', code: 'BACKUP_SOURCE_MISSING' });

      // Empty 0-byte source
      const emptyDb = join(root, 'empty.sqlite3');
      const emptyBackupDir = join(root, 'bak-empty');
      writeFileSync(emptyDb, '');
      await expect(
        createPreMigrationSqliteBackup({ sourceDbPath: emptyDb, backupDir: emptyBackupDir }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError', code: 'BACKUP_SOURCE_INVALID' });
      expect(existsSync(emptyBackupDir)).toBe(false);

      // Corrupt non-SQLite source
      const corruptDb = join(root, 'corrupt.sqlite3');
      const corruptBackupDir = join(root, 'bak-corrupt');
      writeFileSync(corruptDb, 'not a valid sqlite database header'.repeat(8));
      await expect(
        createPreMigrationSqliteBackup({ sourceDbPath: corruptDb, backupDir: corruptBackupDir }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError', code: 'BACKUP_SOURCE_INVALID' });
      expect(existsSync(corruptBackupDir)).toBe(false);

      // Existing target refuses overwrite by default
      const validDb = join(root, 'valid.sqlite3');
      const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(validDb);
      try {
        new LocalProjectPersistence(store, adapter).initialize(emptySpikeProject());
      } finally {
        store.close();
      }
      const existingDir = join(root, 'bak-existing');
      await createPreMigrationSqliteBackup({ sourceDbPath: validDb, backupDir: existingDir });
      await expect(
        createPreMigrationSqliteBackup({ sourceDbPath: validDb, backupDir: existingDir }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError', code: 'BACKUP_TARGET_EXISTS' });

      // Unsafe path / invalid input rejections
      await expect(
        createPreMigrationSqliteBackup({ sourceDbPath: validDb, backupDir: validDb }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError', code: 'BACKUP_INVALID_INPUT' });
      await expect(
        createPreMigrationSqliteBackup({
          sourceDbPath: join(root, 'snapshot.sqlite'),
          backupDir: root,
        }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError' });
      expect(() => verifyPreMigrationSqliteBackup('')).toThrowError(
        expect.objectContaining({ name: 'SqliteBackupError', code: 'BACKUP_INVALID_INPUT' }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when a WAL source has -wal without -shm and does not mutate source or publish backup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-wal-no-shm-'));
    const origDir = join(root, 'orig');
    const fixtureDir = join(root, 'fixture');
    const backupDir = join(root, 'backup');
    const origDbPath = join(origDir, 'source.sqlite3');
    const fixtureDbPath = join(fixtureDir, 'source.sqlite3');
    let origStore: SqliteProjectStore<SpikeProject, CommandTransaction> | undefined;
    let walPinConnection: DatabaseSync | undefined;

    try {
      mkdirSync(origDir, { recursive: true });
      mkdirSync(fixtureDir, { recursive: true });

      const initial = emptySpikeProject();
      origStore = new SqliteProjectStore<SpikeProject, CommandTransaction>(origDbPath);
      const persistence = new LocalProjectPersistence(origStore, adapter);
      persistence.initialize(initial);

      walPinConnection = new DatabaseSync(origDbPath);
      walPinConnection.exec('PRAGMA wal_autocheckpoint = 0');
      persistence.saveTransaction(initial, insertAt('clip-1', 0), true);

      expect(existsSync(`${origDbPath}-wal`)).toBe(true);
      expect(existsSync(`${origDbPath}-shm`)).toBe(true);

      // Snapshot raw files into a disposable fixture copy so handles can be closed cleanly,
      // then delete only the -shm sidecar while keeping -wal.
      copyFileSync(origDbPath, fixtureDbPath);
      copyFileSync(`${origDbPath}-wal`, `${fixtureDbPath}-wal`);
      copyFileSync(`${origDbPath}-shm`, `${fixtureDbPath}-shm`);
      walPinConnection.close();
      walPinConnection = undefined;
      origStore.close();
      origStore = undefined;

      unlinkSync(`${fixtureDbPath}-shm`);
      expect(existsSync(`${fixtureDbPath}-wal`)).toBe(true);
      expect(existsSync(`${fixtureDbPath}-shm`)).toBe(false);

      const dbHashBefore = sha256File(fixtureDbPath);
      const walHashBefore = sha256File(`${fixtureDbPath}-wal`);

      let caught: unknown;
      try {
        await createPreMigrationSqliteBackup({ sourceDbPath: fixtureDbPath, backupDir });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(SqliteBackupError);
      expect((caught as SqliteBackupError).code).toBe('BACKUP_SOURCE_WAL_SHM_MISSING');
      expect((caught as SqliteBackupError).message).toContain('-wal');
      expect((caught as SqliteBackupError).message).toContain('-shm');

      // No -shm created, source DB and WAL bytes unchanged, and no backup directory published.
      expect(existsSync(`${fixtureDbPath}-shm`)).toBe(false);
      expect(sha256File(fixtureDbPath)).toBe(dbHashBefore);
      expect(sha256File(`${fixtureDbPath}-wal`)).toBe(walHashBefore);
      expect(existsSync(backupDir)).toBe(false);
    } finally {
      try {
        walPinConnection?.close();
      } catch {
        // Ignore cleanup close error.
      }
      try {
        origStore?.close();
      } catch {
        // Ignore cleanup close error.
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serializes concurrent backup publishers exclusively and blocks mid-publish verification', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-backup-concurrent-'));
    const sourceA = join(root, 'source-a.sqlite3');
    const sourceB = join(root, 'source-b.sqlite3');
    const backupDir = join(root, 'shared-backup');

    try {
      const storeA = new SqliteProjectStore<SpikeProject, CommandTransaction>(sourceA);
      try {
        const pA = new LocalProjectPersistence(storeA, adapter);
        const initA = emptySpikeProject();
        pA.initialize(initA);
        pA.saveTransaction(initA, insertAt('clip-a', 0), true);
      } finally {
        storeA.close();
      }

      const storeB = new SqliteProjectStore<SpikeProject, CommandTransaction>(sourceB);
      try {
        const pB = new LocalProjectPersistence(storeB, adapter);
        const initB = emptySpikeProject();
        pB.initialize(initB);
        pB.saveTransaction(initB, insertAt('clip-b-1', 0), true);
        pB.saveTransaction(pB.recover(initB.id).project, insertAt('clip-b-2', 1_000_000), true);
      } finally {
        storeB.close();
      }

      let signalPaused!: () => void;
      let releasePublisherA!: () => void;
      const pausedPromise = new Promise<void>((resolve) => {
        signalPaused = resolve;
      });
      const resumePromise = new Promise<void>((resolve) => {
        releasePublisherA = resolve;
      });

      const publisherAPromise = createPreMigrationSqliteBackup({
        sourceDbPath: sourceA,
        backupDir,
        beforePublish: async () => {
          signalPaused();
          await resumePromise;
        },
      });

      await pausedPromise;

      // While Publisher A holds the exclusive publication lock, verification must fail closed
      // and concurrent publishers (with or without overwrite) must be rejected without clobbering.
      expect(() => verifyPreMigrationSqliteBackup(backupDir)).toThrowError(
        expect.objectContaining({ name: 'SqliteBackupError', code: 'BACKUP_INCOMPLETE' }),
      );
      await expect(
        createPreMigrationSqliteBackup({ sourceDbPath: sourceB, backupDir }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError', code: 'BACKUP_TARGET_BUSY' });
      await expect(
        createPreMigrationSqliteBackup({ sourceDbPath: sourceB, backupDir, overwrite: true }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError', code: 'BACKUP_TARGET_BUSY' });

      releasePublisherA();
      const publishedA = await publisherAPromise;

      const verified = verifyPreMigrationSqliteBackup(backupDir, {
        expectedManifestSha256: publishedA.manifestSha256,
      });
      expect(verified.manifest.source.fileName).toBe('source-a.sqlite3');
      expect(readdirSync(backupDir).sort()).toEqual([
        PRE_MIGRATION_BACKUP_MANIFEST_FILENAME,
        PRE_MIGRATION_BACKUP_DB_FILENAME,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses overwriting or deleting another publisher files during raced non-overwrite publication', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-backup-exclusive-race-'));
    const sourceDbPath = join(root, 'source.sqlite3');

    try {
      const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(sourceDbPath);
      try {
        new LocalProjectPersistence(store, adapter).initialize(emptySpikeProject());
      } finally {
        store.close();
      }

      // Case 1: External actor drops snapshot.sqlite right before publication -> BACKUP_TARGET_EXISTS, file untouched.
      const beforeDir = join(root, 'race-before');
      const externalBeforeBytes = Buffer.from('external-publisher-snapshot-before-publish');
      await expect(
        createPreMigrationSqliteBackup({
          sourceDbPath,
          backupDir: beforeDir,
          beforePublish: ({ snapshotDbPath }) => {
            writeFileSync(snapshotDbPath, externalBeforeBytes);
          },
        }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError', code: 'BACKUP_TARGET_EXISTS' });
      expect(readFileSync(join(beforeDir, PRE_MIGRATION_BACKUP_DB_FILENAME))).toEqual(
        externalBeforeBytes,
      );
      expect(existsSync(join(beforeDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME))).toBe(false);

      // Case 2: External actor creates backup-manifest.json after our snapshot.sqlite link ->
      // Exclusive link fails EEXIST; retain the snapshot and lock for safe recovery.
      const manifestRaceDir = join(root, 'race-manifest');
      const externalManifestBytes = Buffer.from('{"external":"manifest-only"}\n');
      await expect(
        createPreMigrationSqliteBackup({
          sourceDbPath,
          backupDir: manifestRaceDir,
          afterSnapshotPublish: ({ manifestPath }) => {
            writeFileSync(manifestPath, externalManifestBytes);
          },
        }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError', code: 'BACKUP_TARGET_EXISTS' });
      expect(existsSync(join(manifestRaceDir, PRE_MIGRATION_BACKUP_DB_FILENAME))).toBe(true);
      expect(() => verifyPreMigrationSqliteBackup(manifestRaceDir)).toThrowError(
        expect.objectContaining({ code: 'BACKUP_INCOMPLETE' }),
      );
      expect(readFileSync(join(manifestRaceDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME))).toEqual(
        externalManifestBytes,
      );

      // Case 3: External actor replaces BOTH snapshot.sqlite and backup-manifest.json after snapshot publish ->
      // rollback sees snapshot.sqlite inode is no longer ours and preserves both external files untouched.
      const bothRaceDir = join(root, 'race-both');
      const externalSnapBytes = Buffer.from('external-publisher-replaced-snapshot');
      const externalBothManifestBytes = Buffer.from('{"external":"both-files"}\n');
      await expect(
        createPreMigrationSqliteBackup({
          sourceDbPath,
          backupDir: bothRaceDir,
          afterSnapshotPublish: ({ snapshotDbPath, manifestPath }) => {
            unlinkSync(snapshotDbPath);
            writeFileSync(snapshotDbPath, externalSnapBytes);
            writeFileSync(manifestPath, externalBothManifestBytes);
          },
        }),
      ).rejects.toMatchObject({ name: 'SqliteBackupError', code: 'BACKUP_TARGET_BUSY' });
      expect(readFileSync(join(bothRaceDir, PRE_MIGRATION_BACKUP_DB_FILENAME))).toEqual(
        externalSnapBytes,
      );
      expect(readFileSync(join(bothRaceDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME))).toEqual(
        externalBothManifestBytes,
      );

      const snapshotRaceDir = join(root, 'race-snapshot-only');
      await expect(
        createPreMigrationSqliteBackup({
          sourceDbPath,
          backupDir: snapshotRaceDir,
          afterSnapshotPublish: ({ snapshotDbPath }) => {
            unlinkSync(snapshotDbPath);
            writeFileSync(snapshotDbPath, externalSnapBytes);
          },
        }),
      ).rejects.toMatchObject({ code: 'BACKUP_TARGET_BUSY' });
      expect(readFileSync(join(snapshotRaceDir, PRE_MIGRATION_BACKUP_DB_FILENAME))).toEqual(
        externalSnapBytes,
      );
      expect(existsSync(join(snapshotRaceDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses overwrite of an existing verified backup without changing its bytes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-backup-no-replacement-'));
    try {
      const sourceDbPath = join(root, 'source.sqlite3');
      const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(sourceDbPath);
      new LocalProjectPersistence(store, adapter).initialize(emptySpikeProject());
      store.close();
      const backupDir = join(root, 'backup');
      const original = await createPreMigrationSqliteBackup({ sourceDbPath, backupDir });
      const dbBytes = readFileSync(original.snapshotDbPath);
      const manifestBytes = readFileSync(original.manifestPath);
      await expect(
        createPreMigrationSqliteBackup({ sourceDbPath, backupDir, overwrite: true }),
      ).rejects.toMatchObject({ code: 'BACKUP_TARGET_EXISTS' });
      expect(readFileSync(original.snapshotDbPath)).toEqual(dbBytes);
      expect(readFileSync(original.manifestPath)).toEqual(manifestBytes);
      verifyPreMigrationSqliteBackup(backupDir, {
        expectedManifestSha256: original.manifestSha256,
      });

      for (const fileName of [
        PRE_MIGRATION_BACKUP_DB_FILENAME,
        PRE_MIGRATION_BACKUP_MANIFEST_FILENAME,
      ]) {
        const partialDir = join(root, `partial-${fileName}`);
        mkdirSync(partialDir);
        const partialPath = join(partialDir, fileName);
        const partialBytes = Buffer.from(`existing ${fileName}`);
        writeFileSync(partialPath, partialBytes);
        await expect(
          createPreMigrationSqliteBackup({ sourceDbPath, backupDir: partialDir, overwrite: true }),
        ).rejects.toMatchObject({ code: 'BACKUP_TARGET_EXISTS' });
        expect(readFileSync(partialPath)).toEqual(partialBytes);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves an interrupted publication locked and refuses further attempts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-backup-crash-'));
    try {
      const sourceDbPath = join(root, 'source.sqlite3');
      const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(sourceDbPath);
      new LocalProjectPersistence(store, adapter).initialize(emptySpikeProject());
      store.close();
      const backupDir = join(root, 'backup');
      mkdirSync(backupDir);
      const lockPath = join(backupDir, '.joy-backup-publish.lock');
      const lockBytes = Buffer.from('interrupted publisher');
      writeFileSync(lockPath, lockBytes);
      const partial = Buffer.from('partial snapshot');
      const snapshotPath = join(backupDir, PRE_MIGRATION_BACKUP_DB_FILENAME);
      writeFileSync(snapshotPath, partial);
      expect(() => verifyPreMigrationSqliteBackup(backupDir)).toThrowError(
        expect.objectContaining({ code: 'BACKUP_INCOMPLETE' }),
      );
      await expect(
        createPreMigrationSqliteBackup({ sourceDbPath, backupDir, overwrite: true }),
      ).rejects.toMatchObject({ code: 'BACKUP_TARGET_BUSY' });
      expect(readFileSync(lockPath)).toEqual(lockBytes);
      expect(readFileSync(snapshotPath)).toEqual(partial);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('syncs verified backup directories on fixed NTFS and classifies write/volume errors fail-closed', async () => {
    expect(isBackupWriteCapacityOrIoError({ code: 'ENOSPC', message: 'no space left' })).toBe(true);
    expect(
      isBackupWriteCapacityOrIoError({ errcode: 13, message: 'database or disk is full' }),
    ).toBe(true);
    expect(isBackupWriteCapacityOrIoError({ errcode: 522, message: 'disk I/O error' })).toBe(true);
    expect(
      isBackupWriteCapacityOrIoError({
        code: 'SQLITE_CORRUPT',
        message: 'database disk image is malformed',
      }),
    ).toBe(false);

    if (process.platform === 'win32') {
      const refuse = (reason: string): never => {
        throw new SqliteBackupError('BACKUP_DURABILITY_UNSUPPORTED', reason);
      };
      expect(() =>
        requireQualifiedWindowsNtfsVolume('\\\\unc-host\\share\\backup', refuse),
      ).toThrowError(expect.objectContaining({ code: 'BACKUP_DURABILITY_UNSUPPORTED' }));
      expect(() =>
        requireQualifiedWindowsNtfsVolume('D:\\backup', refuse, () => ({
          FileSystem: 'FAT32',
          DriveType: 2,
        })),
      ).toThrowError(expect.objectContaining({ code: 'BACKUP_DURABILITY_UNSUPPORTED' }));

      const root = mkdtempSync(join(tmpdir(), 'joy-backup-ntfs-sync-'));
      try {
        const sourceDbPath = join(root, 'source.sqlite3');
        const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(sourceDbPath);
        new LocalProjectPersistence(store, adapter).initialize(emptySpikeProject());
        store.close();
        const backupDir = join(root, 'backup');
        const created = await createPreMigrationSqliteBackup({ sourceDbPath, backupDir });
        const verified = verifyPreMigrationSqliteBackup(backupDir, {
          expectedManifestSha256: created.manifestSha256,
        });
        syncVerifiedPreMigrationBackupForFence(verified);
        expect(verified.manifestSha256).toBe(created.manifestSha256);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('BrowserProjectStore write does not mark untouched corrupt sibling projects validated', () => {
    const rawMap = new Map<string, string>();
    const kv = {
      getItem: (key: string) => rawMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        rawMap.set(key, value);
      },
    };
    const key = 'joy-test-sibling-validation';
    kv.setItem(
      key,
      JSON.stringify({
        projects: {
          'proj-a': { snapshots: [], transactions: [] },
          'proj-b': { snapshots: 'corrupt-not-array', transactions: [] },
        },
      }),
    );
    const store = new BrowserProjectStore<SpikeProject, CommandTransaction>(kv, key, true);
    const initial = { ...emptySpikeProject(), id: 'proj-a' };
    store.writeSnapshot('proj-a', {
      revision: 0,
      schemaVersion: initial.schemaVersion,
      checksum: 'chk-0',
      payload: initial,
    });
    expect(store.snapshots('proj-a')).toHaveLength(1);
    expect(() => store.snapshots('proj-b')).toThrow(PersistenceError);
  });
});
