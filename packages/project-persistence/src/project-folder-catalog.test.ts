import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertLegacyProjectAdmission,
  ProjectFolderLegacyAdmissionError,
} from './project-folder-admission.js';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';

const binding = {
  version: 1 as const,
  scheme: 'win32-ntfs-dev-ino' as const,
  root: { dev: '1', ino: '2', birthtimeNs: '11' },
  assets: { dev: '1', ino: '3', birthtimeNs: '12' },
  database: { dev: '1', ino: '4', birthtimeNs: '13' },
  anchor: { dev: '1', ino: '5', birthtimeNs: '14' },
};
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('machine-local project folder catalog', () => {
  it('persists registrations and refuses identity or path rebinding', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-catalog-'));
    roots.push(root);
    const database = join(root, 'catalog.sqlite');
    const first = { projectId: 'one', root: join(root, 'one.joyproj'), binding };
    const second = { projectId: 'two', root: join(root, 'two.joyproj'), binding };
    const catalog = new SqliteProjectFolderCatalog(database);
    try {
      expect(catalog.register(first)).toEqual({ kind: 'registered' });
      expect(catalog.register(first)).toEqual({ kind: 'existing' });
      expect(catalog.register({ ...first, root: second.root })).toEqual({ kind: 'conflict' });
      expect(catalog.register({ ...second, root: first.root })).toEqual({ kind: 'conflict' });
      expect(catalog.register(second)).toEqual({ kind: 'registered' });
      expect(catalog.list()).toEqual([first, second]);
    } finally {
      catalog.close();
    }

    const reopened = new SqliteProjectFolderCatalog(database, { readOnly: true });
    try {
      expect(() => reopened.register(second)).toThrow('read-only');
      expect(reopened.get('one')).toEqual(first);
      expect(reopened.get('absent')).toBeUndefined();
      expect(reopened.list()).toEqual([first, second]);
    } finally {
      reopened.close();
    }
  });

  it('rejects relative and noncanonical roots before changing the catalog', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-catalog-'));
    roots.push(root);
    const catalog = new SqliteProjectFolderCatalog(join(root, 'catalog.sqlite'));
    try {
      expect(() =>
        catalog.register({ projectId: 'one', root: 'relative.joyproj', binding }),
      ).toThrow();
      expect(() => catalog.register({ projectId: '', root, binding })).toThrow();
      expect(catalog.list()).toEqual([]);
    } finally {
      catalog.close();
    }
  });
});

it('keeps create intents hidden, rejects conflicting bindings, and publishes receipt atomically', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-intent-'));
  roots.push(root);
  const path = join(root, 'catalog.sqlite');
  const intent = {
    projectId: 'p1',
    requestKeyDigest: 'request',
    operationDigest: 'operation',
    token: 'token',
    root: join(root, 'p1.joyproj'),
  };
  const catalog = new SqliteProjectFolderCatalog(path);
  try {
    expect(catalog.reserveCreate(intent)).toBe('reserved');
    expect(catalog.list()).toEqual([]);
    expect(catalog.register({ projectId: 'p1', root: intent.root })).toEqual({ kind: 'conflict' });
    expect(catalog.reserveCreate({ ...intent, token: 'retry' })).toBe('existing');
    expect(catalog.reserveCreate({ ...intent, operationDigest: 'different' })).toBe('conflict');
    expect(catalog.completeCreate({ ...intent, token: 'foreign' }, 'r1', binding)).toBe(false);
    expect(catalog.list()).toEqual([]);
  } finally {
    catalog.close();
  }

  const reopened = new SqliteProjectFolderCatalog(path);
  try {
    expect(reopened.readCreateIntent('p1')).toEqual(intent);
    expect(reopened.completeCreate(intent, 'r1', binding)).toBe(false);
    expect(reopened.bindCreateIntent(intent, binding)).toBe(true);
    expect(
      reopened.bindCreateIntent(intent, {
        ...binding,
        root: { dev: '1', ino: '999', birthtimeNs: '11' },
      }),
    ).toBe(false);
    expect(reopened.completeCreate(intent, 'r1', binding)).toBe(true);
    expect(reopened.list()).toEqual([{ projectId: 'p1', root: intent.root, binding }]);
    expect(reopened.completeCreate(intent, 'different', binding)).toBe(false);
    expect(reopened.readCreateIntent('p1')?.revision).toBe('r1');
  } finally {
    reopened.close();
  }
});

it('persists the first creation timestamp and rejects changed semantic inputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-seed-'));
  roots.push(root);
  const path = join(root, 'catalog.sqlite');
  const first = new SqliteProjectFolderCatalog(path);
  let createdAt = '';
  try {
    const seed = first.reserveCreateSeed('p1', 'a'.repeat(64), 'b'.repeat(64));
    expect(seed.kind).toBe('seed');
    if (seed.kind !== 'seed') return;
    createdAt = seed.createdAt;
    expect(Number.isFinite(Date.parse(createdAt))).toBe(true);
    expect(first.list()).toEqual([]);
    expect(first.register({ projectId: 'p1', root: join(root, 'p1.joyproj') })).toEqual({
      kind: 'conflict',
    });
  } finally {
    first.close();
  }
  const reopened = new SqliteProjectFolderCatalog(path);
  try {
    expect(reopened.reserveCreateSeed('p1', 'a'.repeat(64), 'b'.repeat(64))).toEqual({
      kind: 'seed',
      createdAt,
      replayed: true,
    });
    expect(reopened.reserveCreateSeed('p1', 'a'.repeat(64), 'c'.repeat(64))).toEqual({
      kind: 'conflict',
    });
    expect(
      reopened.reserveCreate({
        projectId: 'p1',
        requestKeyDigest: 'c'.repeat(64),
        operationDigest: 'op',
        token: 't',
        root: join(root, 'p1.joyproj'),
      }),
    ).toBe('conflict');
    expect(reopened.list()).toEqual([]);
  } finally {
    reopened.close();
  }
});

it('persists an explicitly selected root without creating a project', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-root-'));
  roots.push(root);
  const database = join(root, 'profile.sqlite');
  const chosen = join(root, 'chosen');
  const catalog = new SqliteProjectFolderCatalog(database);
  try {
    expect(catalog.getProjectsRoot()).toBeUndefined();
    catalog.setProjectsRoot(chosen);
    expect(catalog.list()).toEqual([]);
  } finally {
    catalog.close();
  }
  const reopened = new SqliteProjectFolderCatalog(database, { readOnly: true });
  try {
    expect(reopened.getProjectsRoot()).toBe(chosen);
    expect(() => reopened.setProjectsRoot(chosen)).toThrow('read-only');
  } finally {
    reopened.close();
  }
});

it('distinguishes seed-only and incomplete creation from an unbound legacy ID', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-disposition-'));
  roots.push(root);
  const catalog = new SqliteProjectFolderCatalog(join(root, 'profile.sqlite'));
  try {
    expect(catalog.projectDisposition('unknown')).toEqual({ kind: 'unbound' });
    expect(catalog.reserveCreateSeed('seeded', 'a'.repeat(64), 'b'.repeat(64))).toMatchObject({
      kind: 'seed',
    });
    expect(catalog.projectDisposition('seeded')).toEqual({ kind: 'pending' });
    const intent = {
      projectId: 'pending',
      requestKeyDigest: 'a',
      operationDigest: 'b',
      token: 't',
      root: join(root, 'pending.joyproj'),
    };
    expect(catalog.reserveCreate(intent)).toBe('reserved');
    expect(catalog.projectDisposition('pending')).toEqual({ kind: 'pending' });
    expect(catalog.bindCreateIntent(intent, binding)).toBe(true);
    expect(catalog.completeCreate(intent, 'r1', binding)).toBe(true);
    expect(catalog.projectDisposition('pending')).toMatchObject({
      kind: 'bound',
      record: { projectId: 'pending', binding },
    });
  } finally {
    catalog.close();
  }
});

it('preserves PORT-02 migration_intent provenance across trash/restore, blocks legacy admission & duplicate create while trashed, and relocates library index atomically', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-trash-batch-a-'));
  roots.push(root);
  const dbPath = join(root, 'catalog.sqlite');
  const catalog = new SqliteProjectFolderCatalog(dbPath);
  const projectId = 'migrated-proj-1';
  const origRoot = join(root, 'orig.joyproj');
  const trashedRoot = join(root, '.joy-trash', 'trash-1', 'orig.joyproj');
  const restoredRoot = join(root, 'restored-collided.joyproj');
  const newBinding = {
    ...binding,
    root: { dev: '1', ino: '22', birthtimeNs: '21' },
    database: { dev: '1', ino: '44', birthtimeNs: '41' },
  };
  try {
    const intent = {
      projectId,
      operationId: 'op-mig-1',
      ownerToken: 'owner-tok-1',
      sourceIdentity: 'legacy-db-id-1',
      backupDigest: 'e'.repeat(64),
      root: origRoot,
    };
    expect(catalog.reserveMigration(intent)).toBe('reserved');
    expect(catalog.advanceMigration(intent, 'fenced')).toBe(true);
    expect(catalog.advanceMigration(intent, 'bound', binding)).toBe(true);
    expect(catalog.completeMigration(intent, binding)).toBe(true);

    catalog.upsertLibraryIndex({
      projectId,
      folderRoot: origRoot,
      title: 'Migrated Project',
      revision: 'rev-1',
      updatedAt: '2026-12-09T10:00:00.000Z',
      coverAssetId: null,
      coverSha256: null,
      coverRelativePath: null,
      lifecycleState: 'active',
      binding,
    });

    // Single-transaction relocate + libraryIndexUpdate
    const movedRoot = join(root, 'moved.joyproj');
    expect(
      catalog.relocate({
        projectId,
        expectedOldRoot: origRoot,
        expectedOldBinding: binding,
        newRoot: movedRoot,
        newBinding,
        libraryIndexUpdate: {
          title: 'Moved Title',
          revision: 'rev-2',
          updatedAt: '2026-12-09T11:00:00.000Z',
        },
      }),
    ).toEqual({ kind: 'relocated' });
    expect(catalog.listLibraryIndex()[0]).toMatchObject({
      folderRoot: movedRoot,
      title: 'Moved Title',
      revision: 'rev-2',
    });

    // Trash migrated project -> captures migration_intent_json & clears live locators
    expect(
      catalog.recordTrash({
        trashId: 'trash-1',
        projectId,
        originalRoot: movedRoot,
        trashedRoot,
        manifestSha256: 'a'.repeat(64),
        trashedAt: '2026-12-09T12:00:00.000Z',
        receiptJson: '{"trashId":"trash-1"}',
      }),
    ).toEqual({ kind: 'recorded' });

    expect(catalog.projectDisposition(projectId)).toEqual({
      kind: 'trashed',
      trashId: 'trash-1',
      originalRoot: movedRoot,
      trashedRoot,
    });
    expect(catalog.register({ projectId, root: join(root, 'new.joyproj'), binding })).toEqual({
      kind: 'conflict',
    });
    expect(catalog.reserveCreateSeed(projectId, 'a'.repeat(64), 'b'.repeat(64))).toEqual({
      kind: 'conflict',
    });
    expect(
      catalog.reserveCreate({
        projectId,
        requestKeyDigest: 'a'.repeat(64),
        operationDigest: 'b'.repeat(64),
        token: 'tok',
        root: join(root, 'new.joyproj'),
      }),
    ).toBe('conflict');
    expect(
      catalog.reserveMigration({
        ...intent,
        operationId: 'op-mig-2',
        root: join(root, 'new.joyproj'),
      }),
    ).toBe('conflict');

    // Legacy admission must also reject trashed projectId while in trash!
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec('BEGIN IMMEDIATE');
      expect(() => assertLegacyProjectAdmission(rawDb, projectId)).toThrow(
        ProjectFolderLegacyAdmissionError,
      );
      rawDb.exec('ROLLBACK');
    } finally {
      rawDb.close();
    }

    // Restore to non-clobbering path -> restores PORT-02 migration_intent provenance with updated folder_root/binding
    expect(
      catalog.restoreTrash(
        'trash-1',
        { projectId, root: restoredRoot, binding },
        {
          projectId,
          folderRoot: restoredRoot,
          title: 'Moved Title',
          revision: 'rev-2',
          updatedAt: '2026-12-09T13:00:00.000Z',
          coverAssetId: null,
          coverSha256: null,
          coverRelativePath: null,
          lifecycleState: 'active',
          binding,
        },
      ),
    ).toEqual({ kind: 'restored' });
    expect(catalog.projectDisposition(projectId)).toMatchObject({
      kind: 'bound',
      record: { root: restoredRoot },
    });
    expect(catalog.getMigrationIntentRecord(projectId)).toMatchObject({
      projectId,
      operationId: 'op-mig-1',
      ownerToken: 'owner-tok-1',
      sourceIdentity: 'legacy-db-id-1',
      backupDigest: 'e'.repeat(64),
      root: restoredRoot,
      phase: 'published',
      binding,
    });
  } finally {
    catalog.close();
  }
});
