import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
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

it('serializes competing reservations and resumes each durable phase without changing unrelated state', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-migration-intent-'));
  const path = join(root, 'catalog.sqlite');
  const intent = {
    projectId: 'legacy',
    operationId: 'op',
    ownerToken: 'owner',
    sourceIdentity: 'source',
    backupDigest: 'a'.repeat(64),
    root: join(root, 'destination'),
  };
  let first = new SqliteProjectFolderCatalog(path);
  const second = new SqliteProjectFolderCatalog(path);
  try {
    const unrelated = { projectId: 'other', root: join(root, 'other'), binding };
    expect(first.register(unrelated)).toEqual({ kind: 'registered' });
    const lock = new DatabaseSync(path);
    try {
      lock.exec('BEGIN IMMEDIATE');
      expect(() => first.reserveMigration(intent)).toThrow();
      expect(() =>
        second.reserveMigration({ ...intent, operationId: 'rival', ownerToken: 'rival' }),
      ).toThrow();
      lock.exec('ROLLBACK');
    } finally {
      lock.close();
    }
    expect(first.reserveMigration(intent)).toBe('reserved');
    expect(second.reserveMigration({ ...intent, operationId: 'rival', ownerToken: 'rival' })).toBe(
      'conflict',
    );
    for (const change of [
      { ownerToken: 'rival' },
      { sourceIdentity: 'other-source' },
      { backupDigest: 'b'.repeat(64) },
      { root: join(root, 'other-destination') },
      { operationId: 'rival' },
    ]) {
      expect(second.reserveMigration({ ...intent, ...change })).toBe('conflict');
      expect(second.advanceMigration({ ...intent, ...change }, 'fenced')).toBe(false);
    }
    expect(second.reserveMigration({ ...intent, projectId: 'rival' })).toBe('conflict');
    expect(second.register({ projectId: intent.projectId, root: intent.root, binding }).kind).toBe(
      'conflict',
    );
    expect(second.reserveCreateSeed(intent.projectId, 'a'.repeat(64), 'b'.repeat(64)).kind).toBe(
      'conflict',
    );
    expect(first.projectDisposition(intent.projectId)).toEqual({ kind: 'pending' });
    expect(first.advanceMigration(intent, 'bound', binding)).toBe(false);
    first.close();
    first = new SqliteProjectFolderCatalog(path);
    expect(first.reserveMigration(intent)).toBe('existing');
    expect(first.inspectMigration(intent)).toEqual({ kind: 'prepared' });
    expect(first.advanceMigration(intent, 'fenced')).toBe(true);
    expect(second.advanceMigration(intent, 'fenced')).toBe(true);
    first.close();
    first = new SqliteProjectFolderCatalog(path);
    expect(first.inspectMigration(intent)).toEqual({ kind: 'fenced' });
    expect(first.advanceMigration(intent, 'bound', binding)).toBe(true);
    expect(first.inspectMigration(intent)).toEqual({ kind: 'bound', binding });
    expect(second.advanceMigration(intent, 'bound', binding)).toBe(true);
    expect(
      second.advanceMigration(intent, 'bound', {
        ...binding,
        root: { ...binding.root, ino: '99' },
      }),
    ).toBe(false);
    expect(second.advanceMigration(intent, 'fenced')).toBe(false);
    expect(first.list()).toEqual([unrelated]);
    expect(first.projectDisposition(intent.projectId)).toEqual({ kind: 'pending' });
    expect(first.unregister(unrelated.projectId, unrelated.root, binding).kind).toBe(
      'unregistered',
    );
  } finally {
    first.close();
    second.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('fails closed on unknown or inconsistent crash state without deleting either location', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-migration-phase-'));
  const path = join(root, 'catalog.sqlite');
  const intent = {
    projectId: 'legacy',
    operationId: 'op',
    ownerToken: 'owner',
    sourceIdentity: 'source',
    backupDigest: 'a'.repeat(64),
    root: join(root, 'destination'),
  };
  const source = join(root, 'source');
  const destination = join(root, 'destination');
  writeFileSync(source, 'source bytes');
  writeFileSync(destination, 'destination bytes');
  const catalog = new SqliteProjectFolderCatalog(path);
  const raw = new DatabaseSync(path);
  try {
    expect(catalog.reserveMigration(intent)).toBe('reserved');
    for (const [phase, value] of [
      ['future-phase', null],
      ['fenced', '{}'],
      ['bound', null],
    ] as const) {
      raw
        .prepare('UPDATE project_folder_migration_intents SET phase = ?, binding_json = ?')
        .run(phase, value);
      expect(catalog.reserveMigration(intent)).toBe('conflict');
      expect(catalog.inspectMigration(intent)).toEqual({ kind: 'recovery' });
      expect(catalog.advanceMigration(intent, 'fenced')).toBe(false);
      expect(catalog.advanceMigration(intent, 'bound', binding)).toBe(false);
      expect(catalog.projectDisposition(intent.projectId)).toEqual({ kind: 'pending' });
      expect(readFileSync(source, 'utf8')).toBe('source bytes');
      expect(readFileSync(destination, 'utf8')).toBe('destination bytes');
      expect(
        raw.prepare('SELECT phase, binding_json FROM project_folder_migration_intents').get(),
      ).toMatchObject({ phase, binding_json: value });
    }
  } finally {
    raw.close();
    catalog.close();
    rmSync(root, { recursive: true, force: true });
  }
});
