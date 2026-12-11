import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import {
  assertLegacyProjectAdmission,
  ProjectFolderLegacyAdmissionError,
} from './project-folder-admission.js';
import { SqliteProjectStore } from './sqlite-store.js';
import { SqliteProjectHeadStore } from './project-head-store.js';

const configuredRoot = process.env['JOY_ADMISSION_FIXTURE_ROOT'];
const fixtureRoot = configuredRoot ?? mkdtempSync(join(tmpdir(), 'joy-admission-'));
afterAll(() => {
  if (configuredRoot === undefined) rmSync(fixtureRoot, { recursive: true, force: true });
});
let n = 0;
function fixture(): string {
  const root = join(fixtureRoot!, String(++n));
  mkdirSync(root, { recursive: true });
  return join(root, 'catalog.sqlite');
}
const binding = {
  version: 1 as const,
  scheme: 'win32-ntfs-dev-ino' as const,
  root: { dev: '1', ino: '2', birthtimeNs: '11' },
  assets: { dev: '1', ino: '3', birthtimeNs: '12' },
  database: { dev: '1', ino: '4', birthtimeNs: '13' },
  anchor: { dev: '1', ino: '5', birthtimeNs: '14' },
};
const digest = 'a'.repeat(64);
const intent = (id: string, path: string) => ({
  projectId: id,
  requestKeyDigest: digest,
  operationDigest: 'operation',
  token: 'token',
  root: join(path, id + '.joyproj'),
});

describe('folder and legacy SQLite identity admission', () => {
  it('allows the existing schema without catalog tables and blocks only the reserved identity', () => {
    const path = fixture();
    const store = new SqliteProjectStore(path);
    store.writeTransaction('old', { revision: 1, payload: { v: 1 }, checksum: 'one' });
    const catalog = new SqliteProjectFolderCatalog(path);
    try {
      expect(catalog.reserveCreateSeed('reserved', digest, digest).kind).toBe('seed');
      expect(() =>
        store.writeTransaction('reserved', { revision: 1, payload: { v: 2 }, checksum: 'two' }),
      ).toThrow(ProjectFolderLegacyAdmissionError);
      store.writeTransaction('independent', { revision: 1, payload: { v: 3 }, checksum: 'three' });
      expect(store.transactions('reserved')).toEqual([]);
      expect(store.transactions('independent')).toHaveLength(1);
      expect(store.transactions('old')).toHaveLength(1);
    } finally {
      catalog.close();
      store.close();
    }
  });

  it('refuses folder reservation after a legacy snapshot, log, tombstone, document or head identity', () => {
    for (const table of [
      'snapshots',
      'transactions',
      'project_head_tombstones',
      'project_documents',
      'project_heads',
      'project_head_receipts',
      'project_head_retired_requests',
      'project_head_undo',
      'project_lifecycle_v1',
    ]) {
      const path = fixture();
      const db = new DatabaseSync(path);
      db.exec('CREATE TABLE ' + table + ' (project_id TEXT NOT NULL)');
      db.prepare('INSERT INTO ' + table + ' VALUES (?)').run('existing');
      const catalog = new SqliteProjectFolderCatalog(path);
      try {
        expect(catalog.reserveCreateSeed('existing', digest, digest)).toEqual({ kind: 'conflict' });
        expect(catalog.reserveCreate(intent('existing', fixtureRoot!))).toBe('conflict');
        expect(
          catalog.register({
            projectId: 'existing',
            root: join(fixtureRoot!, 'existing.joyproj'),
            binding,
          }),
        ).toEqual({ kind: 'conflict' });
        expect(catalog.reserveCreateSeed('other', digest, digest).kind).toBe('seed');
        expect(db.prepare('SELECT project_id FROM ' + table).all()).toEqual([
          { project_id: 'existing' },
        ]);
      } finally {
        catalog.close();
        db.close();
      }
    }
  });

  it('refuses actual legacy purge and log writes for seed, intent and completed binding', () => {
    for (const state of ['seed', 'intent', 'bound']) {
      const path = fixture();
      const store = new SqliteProjectStore(path);
      const head = new SqliteProjectHeadStore(path);
      const catalog = new SqliteProjectFolderCatalog(path);
      try {
        const request = intent('reserved', fixtureRoot!);
        if (state === 'seed')
          expect(catalog.reserveCreateSeed('reserved', digest, digest).kind).toBe('seed');
        else {
          expect(catalog.reserveCreate(request)).toBe('reserved');
          if (state === 'bound') {
            expect(catalog.bindCreateIntent(request, binding)).toBe(true);
            expect(catalog.completeCreate(request, 'revision-1', binding)).toBe(true);
          }
        }
        const commit = {
          projectId: 'reserved',
          requestKey: 'save',
          expectedRevision: null,
          policyDigest: 'policy',
          operationDigest: 'operation',
          bundle: {
            timeline: { ...emptySpikeProject(), id: 'reserved' },
            visual: { ...createLegacyAnimationFixture(), id: 'reserved' },
            lookInstances: { id: 'reserved', schemaVersion: 1 as const, instances: {} },
          },
        };
        expect(() => head.commit(commit)).toThrow(ProjectFolderLegacyAdmissionError);
        expect(() => head.retireApproved({ ...commit, expectedRevision: 'revision-1' })).toThrow(
          ProjectFolderLegacyAdmissionError,
        );
        expect(() => head.purgeHead('reserved', null)).toThrow(ProjectFolderLegacyAdmissionError);
        expect(() =>
          head.transitionProjectLifecycle({
            projectId: 'reserved',
            requestKey: 'trash',
            expectedRevision: 'revision-1',
            expectedGeneration: 0,
            policyDigest: 'native-project-lifecycle-v1',
            operationDigest: JSON.stringify({ operation: 'project.trash', projectId: 'reserved' }),
            action: 'trash',
          }),
        ).toThrow(ProjectFolderLegacyAdmissionError);
        expect(() =>
          head.duplicateProjectFromSource({
            sourceProjectId: 'source',
            expectedSourceRevision: 'revision-1',
            projectId: 'reserved',
            requestKey: 'duplicate',
            title: 'Copy',
          }),
        ).toThrow(ProjectFolderLegacyAdmissionError);
        expect(() =>
          store.writeTransaction('reserved', { revision: 1, payload: {}, checksum: 'x' }),
        ).toThrow(ProjectFolderLegacyAdmissionError);
        head.purgeHead('independent', null);
        const db = new DatabaseSync(path);
        try {
          expect(
            db.prepare('SELECT project_id FROM project_head_tombstones ORDER BY project_id').all(),
          ).toEqual([{ project_id: 'independent' }]);
          expect(db.prepare('SELECT * FROM project_head_receipts').all()).toEqual([]);
        } finally {
          db.close();
        }
      } finally {
        catalog.close();
        head.close();
        store.close();
      }
    }
  });

  it('retains borrowed folder-database behavior when catalog tables are absent', () => {
    const db = new DatabaseSync(':memory:');
    const head = new SqliteProjectHeadStore({ database: db });
    try {
      head.purgeHead('folder-local', null);
      expect(head.inspectHead('folder-local')).toEqual({ kind: 'purged' });
    } finally {
      head.close();
      db.close();
    }
  });

  it('leaves pre-existing rows unchanged on an admitted transaction refusal', () => {
    const path = fixture();
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE project_head_receipts (project_id TEXT, value TEXT)');
    db.exec("INSERT INTO project_head_receipts VALUES ('legacy','original')");
    const catalog = new SqliteProjectFolderCatalog(path);
    try {
      expect(catalog.reserveCreateSeed('reserved', digest, digest).kind).toBe('seed');
      db.exec('BEGIN IMMEDIATE');
      try {
        expect(() => assertLegacyProjectAdmission(db, 'reserved')).toThrow(
          ProjectFolderLegacyAdmissionError,
        );
      } finally {
        db.exec('ROLLBACK');
      }
      expect(db.prepare('SELECT * FROM project_head_receipts').all()).toEqual([
        { project_id: 'legacy', value: 'original' },
      ]);
    } finally {
      catalog.close();
      db.close();
    }
  });
});
