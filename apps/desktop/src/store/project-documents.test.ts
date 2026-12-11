import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ProjectFolderLegacyAdmissionError } from '@joy-media/project-persistence/desktop';
import { ensureProjectDocumentSchema, SqliteProjectDocumentStore } from './project-documents.js';

function createStore(): SqliteProjectDocumentStore {
  const db = new DatabaseSync(':memory:');
  ensureProjectDocumentSchema(db);
  return new SqliteProjectDocumentStore(db, () => 'T0');
}

describe('SqliteProjectDocumentStore', () => {
  it('rolls back a reserved project write and permits an unrelated legacy write', () => {
    const db = new DatabaseSync(':memory:');
    ensureProjectDocumentSchema(db);
    db.exec(`CREATE TABLE project_folder_create_seeds (
      project_id TEXT PRIMARY KEY NOT NULL, request_digest TEXT NOT NULL,
      input_digest TEXT NOT NULL, created_at TEXT NOT NULL
    )`);
    db.exec(`CREATE TABLE project_head_receipts (project_id TEXT NOT NULL)`);
    db.prepare('INSERT INTO project_folder_create_seeds VALUES (?, ?, ?, ?)').run(
      'reserved',
      'request',
      'input',
      'T0',
    );
    const documents = new SqliteProjectDocumentStore(db, () => 'T0');
    try {
      expect(() =>
        documents.put({
          projectId: 'reserved',
          baseRevisionId: '',
          revisionId: 'r1',
          document: { n: 1 },
        }),
      ).toThrow(ProjectFolderLegacyAdmissionError);
      expect(db.prepare('SELECT * FROM project_documents').all()).toEqual([]);
      expect(db.prepare('SELECT * FROM project_head_receipts').all()).toEqual([]);
      expect(
        documents.put({
          projectId: 'legacy',
          baseRevisionId: '',
          revisionId: 'r2',
          document: { n: 2 },
        }),
      ).toEqual({ kind: 'saved', revisionId: 'r2' });
      expect(documents.get('legacy')).toEqual({
        projectId: 'legacy',
        revisionId: 'r2',
        document: { n: 2 },
      });
    } finally {
      db.close();
    }
  });

  it('keeps the latest revision of each project and reads it back as written', () => {
    const documents = createStore();
    expect(
      documents.put({ projectId: 'p', baseRevisionId: '', revisionId: 'r1', document: { n: 1 } }),
    ).toEqual({ kind: 'saved', revisionId: 'r1' });
    expect(
      documents.put({ projectId: 'p', baseRevisionId: 'r1', revisionId: 'r2', document: { n: 2 } }),
    ).toEqual({ kind: 'saved', revisionId: 'r2' });
    expect(documents.get('p')).toEqual({ projectId: 'p', revisionId: 'r2', document: { n: 2 } });
  });

  it('refuses a write built on a revision that is not stored, and names the stored one', () => {
    const documents = createStore();
    documents.put({ projectId: 'p', baseRevisionId: '', revisionId: 'r1', document: { n: 1 } });
    expect(
      documents.put({ projectId: 'p', baseRevisionId: 'r0', revisionId: 'r9', document: { n: 9 } }),
    ).toEqual({ kind: 'conflict', revisionId: 'r1' });
    expect(documents.get('p')).toEqual({ projectId: 'p', revisionId: 'r1', document: { n: 1 } });
  });

  it('treats a retry of the same write as saved, and refuses other content under a landed revision', () => {
    const documents = createStore();
    documents.put({ projectId: 'p', baseRevisionId: '', revisionId: 'r1', document: { n: 1 } });
    documents.put({ projectId: 'p', baseRevisionId: 'r1', revisionId: 'r2', document: { n: 2 } });
    expect(
      documents.put({ projectId: 'p', baseRevisionId: 'r1', revisionId: 'r2', document: { n: 2 } }),
    ).toEqual({ kind: 'saved', revisionId: 'r2' });
    expect(
      documents.put({
        projectId: 'p',
        baseRevisionId: 'r1',
        revisionId: 'r2',
        document: { n: 99 },
      }),
    ).toEqual({ kind: 'conflict', revisionId: 'r2' });
    expect(documents.get('p')?.document).toEqual({ n: 2 });
  });

  it('reports a missing project when the write names a base revision', () => {
    const documents = createStore();
    expect(
      documents.put({ projectId: 'p', baseRevisionId: 'r1', revisionId: 'r2', document: {} }),
    ).toEqual({ kind: 'missing' });
    expect(documents.get('p')).toBeUndefined();
  });

  it('keeps the stored Look Instances document unless a write sends a new one', () => {
    const documents = createStore();
    documents.put({
      projectId: 'p',
      baseRevisionId: '',
      revisionId: 'r1',
      document: {},
      lookInstances: { instances: { a: 1 } },
    });
    documents.put({ projectId: 'p', baseRevisionId: 'r1', revisionId: 'r2', document: { n: 2 } });
    expect(documents.get('p')).toEqual({
      projectId: 'p',
      revisionId: 'r2',
      document: { n: 2 },
      lookInstances: { instances: { a: 1 } },
    });
    documents.put({
      projectId: 'p',
      baseRevisionId: 'r2',
      revisionId: 'r3',
      document: { n: 3 },
      lookInstances: { instances: {} },
    });
    expect(documents.get('p')?.lookInstances).toEqual({ instances: {} });
  });

  it('keeps projects apart, and reads an older revision as absent', () => {
    const documents = createStore();
    documents.put({ projectId: 'a', baseRevisionId: '', revisionId: 'r1', document: { p: 'a' } });
    documents.put({ projectId: 'b', baseRevisionId: '', revisionId: 'r7', document: { p: 'b' } });
    expect(documents.get('a')?.document).toEqual({ p: 'a' });
    expect(documents.get('b')?.revisionId).toBe('r7');
    expect(documents.get('a', 'r0')).toBeUndefined();
    expect(documents.get('a', 'r1')?.revisionId).toBe('r1');
  });
});
