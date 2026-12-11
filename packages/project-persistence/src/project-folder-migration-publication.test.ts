import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';

const binding = {
  version: 1 as const,
  scheme: 'win32-ntfs-dev-ino' as const,
  root: { dev: '1', ino: '2', birthtimeNs: '11' },
  assets: { dev: '1', ino: '3', birthtimeNs: '12' },
  database: { dev: '1', ino: '4', birthtimeNs: '13' },
  anchor: { dev: '1', ino: '5', birthtimeNs: '14' },
};

it('publishes only the bound operation and replays its exact catalog binding', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-migration-publication-'));
  const path = join(root, 'catalog.sqlite');
  const intent = {
    projectId: 'legacy',
    operationId: 'operation',
    ownerToken: 'owner',
    sourceIdentity: 'source',
    backupDigest: 'a'.repeat(64),
    root: join(root, 'legacy.joyproj'),
  };
  const other = { projectId: 'other', root: join(root, 'other.joyproj'), binding };
  let catalog = new SqliteProjectFolderCatalog(path);
  try {
    expect(catalog.register(other).kind).toBe('registered');
    expect(catalog.reserveMigration(intent)).toBe('reserved');
    expect(catalog.completeMigration(intent, binding)).toBe(false);
    expect(catalog.advanceMigration(intent, 'fenced')).toBe(true);
    expect(catalog.completeMigration(intent, binding)).toBe(false);
    expect(catalog.advanceMigration(intent, 'bound', binding)).toBe(true);
    expect(catalog.completeMigration({ ...intent, ownerToken: 'rival' }, binding)).toBe(false);
    expect(
      catalog.completeMigration(intent, { ...binding, root: { ...binding.root, ino: '99' } }),
    ).toBe(false);
    expect(catalog.projectDisposition(intent.projectId)).toEqual({ kind: 'pending' });
    expect(catalog.completeMigration(intent, binding)).toBe(true);
    catalog.close();
    catalog = new SqliteProjectFolderCatalog(path);
    expect(catalog.reserveMigration(intent)).toBe('existing');
    expect(catalog.inspectMigration(intent)).toEqual({ kind: 'published', binding });
    expect(catalog.projectDisposition(intent.projectId)).toEqual({
      kind: 'bound',
      record: { projectId: intent.projectId, root: intent.root, binding },
    });
    expect(catalog.completeMigration(intent, binding)).toBe(true);
    expect(catalog.completeMigration({ ...intent, backupDigest: 'b'.repeat(64) }, binding)).toBe(
      false,
    );
    expect(catalog.reserveMigration({ ...intent, operationId: 'rival' })).toBe('conflict');
    expect(catalog.unregister(intent.projectId, intent.root, binding).kind).toBe('conflict');
    expect(catalog.get(other.projectId)).toEqual(other);
  } finally {
    catalog.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('reports inconsistent published state as recovery instead of a valid binding', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-migration-publication-damaged-'));
  const path = join(root, 'catalog.sqlite');
  const intent = {
    projectId: 'legacy',
    operationId: 'operation',
    ownerToken: 'owner',
    sourceIdentity: 'source',
    backupDigest: 'a'.repeat(64),
    root: join(root, 'legacy.joyproj'),
  };
  const catalog = new SqliteProjectFolderCatalog(path);
  const raw = new DatabaseSync(path);
  try {
    expect(catalog.reserveMigration(intent)).toBe('reserved');
    expect(catalog.advanceMigration(intent, 'fenced')).toBe(true);
    expect(catalog.advanceMigration(intent, 'bound', binding)).toBe(true);
    expect(catalog.completeMigration(intent, binding)).toBe(true);
    raw.prepare('DELETE FROM project_folder_catalog WHERE project_id = ?').run(intent.projectId);
    expect(catalog.inspectMigration(intent)).toEqual({ kind: 'recovery' });
    expect(catalog.projectDisposition(intent.projectId)).toEqual({ kind: 'pending' });
    expect(catalog.reserveMigration(intent)).toBe('conflict');
    expect(catalog.completeMigration(intent, binding)).toBe(false);
  } finally {
    raw.close();
    catalog.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('rolls back the catalog pointer if recording publication fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-migration-atomic-'));
  const path = join(root, 'catalog.sqlite');
  const intent = {
    projectId: 'legacy',
    operationId: 'operation',
    ownerToken: 'owner',
    sourceIdentity: 'source',
    backupDigest: 'a'.repeat(64),
    root: join(root, 'legacy.joyproj'),
  };
  const catalog = new SqliteProjectFolderCatalog(path);
  const raw = new DatabaseSync(path);
  try {
    expect(catalog.reserveMigration(intent)).toBe('reserved');
    expect(catalog.advanceMigration(intent, 'fenced')).toBe(true);
    expect(catalog.advanceMigration(intent, 'bound', binding)).toBe(true);
    raw.exec(
      "CREATE TRIGGER fail_publish BEFORE UPDATE ON project_folder_migration_intents WHEN NEW.phase = 'published' BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
    );
    expect(() => catalog.completeMigration(intent, binding)).toThrow('injected failure');
    expect(catalog.get(intent.projectId)).toBeUndefined();
    expect(catalog.inspectMigration(intent)).toEqual({ kind: 'bound', binding });
    expect(catalog.projectDisposition(intent.projectId)).toEqual({ kind: 'pending' });
    raw.exec('DROP TRIGGER fail_publish');
    expect(catalog.completeMigration(intent, binding)).toBe(true);
  } finally {
    raw.close();
    catalog.close();
    rmSync(root, { recursive: true, force: true });
  }
});
