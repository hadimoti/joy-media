import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import {
  emptyLookInstancesDocument,
  migrateV0ToV1,
  validateJoyProjectV1,
  validateSpikeProject,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import {
  InMemoryProjectStore,
  LocalProjectPersistence,
  legacyPersistenceChecksum,
  type PersistenceAdapter,
} from './persistence.js';
import {
  migrateLegacyProjectToFolder,
  readLegacyProjectDocumentBundle,
  readLegacySnapshotBundle,
} from './project-folder-migration.js';

const timelineAdapter: PersistenceAdapter<SpikeProject, CommandTransaction> = {
  projectId: (project) => project.id,
  schemaVersion: (project) => project.schemaVersion,
  validate: validateSpikeProject,
  apply: (project, transaction) => applyTransaction(project, transaction).project,
};

const visualAdapter: PersistenceAdapter<JoyProjectV1, CommandTransaction> = {
  projectId: (project) => project.id,
  schemaVersion: (project) => project.schemaVersion,
  validate: validateJoyProjectV1,
  apply: (project) => project,
};

function insert(id: string, startUs: number): CommandTransaction {
  return {
    label: `Insert ${id} 😀`,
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

/** The source persistence implementation produces the checksums, not the migration reader. */
function fixture(schemaVersion: 0 | 1, includeVisualTransactions = false) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA temp_store = MEMORY;
    CREATE TABLE snapshots (project_id TEXT NOT NULL, revision INTEGER NOT NULL,
      schema_version INTEGER NOT NULL, payload TEXT NOT NULL, checksum TEXT NOT NULL,
      PRIMARY KEY (project_id, revision));
    CREATE TABLE transactions (project_id TEXT NOT NULL, revision INTEGER NOT NULL,
      payload TEXT NOT NULL, checksum TEXT NOT NULL, PRIMARY KEY (project_id, revision));
  `);

  const initial = { ...emptySpikeProject(), unknownExtension: { label: 'سلام 😀' } };
  const timelineStore = new InMemoryProjectStore<SpikeProject, CommandTransaction>();
  const timelineWriter = new LocalProjectPersistence(timelineStore, timelineAdapter);
  timelineWriter.initialize(initial);
  const afterFirst = timelineWriter.saveTransaction(initial, insert('first', 0), true);
  const expectedTimeline = timelineWriter.saveTransaction(
    afterFirst,
    insert('second', 1_000_000),
    true,
  );
  const visual = {
    ...migrateV0ToV1(expectedTimeline).project,
    unknownExtension: { label: 'سلام 😀' },
  };

  const visualStore = new InMemoryProjectStore<JoyProjectV1, CommandTransaction>();
  new LocalProjectPersistence(visualStore, visualAdapter).initialize(visual);
  const snapshot = (schemaVersion === 0 ? timelineStore : visualStore).snapshots(initial.id)[0]!;
  db.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)').run(
    initial.id,
    snapshot.revision,
    snapshot.schemaVersion,
    JSON.stringify(snapshot.payload),
    snapshot.checksum,
  );
  if (schemaVersion === 0 || includeVisualTransactions) {
    const statement = db.prepare('INSERT INTO transactions VALUES (?, ?, ?, ?)');
    for (const entry of timelineStore.transactions(initial.id)) {
      statement.run(initial.id, entry.revision, JSON.stringify(entry.payload), entry.checksum);
    }
  }
  return { db, projectId: initial.id, expectedTimeline, visual };
}

function readWithoutChangingRows(db: DatabaseSync, projectId: string) {
  const rows = () => ({
    snapshots: db.prepare('SELECT * FROM snapshots ORDER BY project_id, revision').all(),
    transactions: db.prepare('SELECT * FROM transactions ORDER BY project_id, revision').all(),
  });
  const before = rows();
  const result = readLegacySnapshotBundle(db, projectId, true);
  expect(rows()).toEqual(before);
  return result;
}

describe('legacy snapshot migration checksum validation', () => {
  it('retains the source FNV-1a checksum vector for serialized JSON', () => {
    expect(legacyPersistenceChecksum(1)).toBe('340ca71c');
  });

  it('checks source checksums but refuses a replayed v0 timeline without its visual companion', () => {
    const { db, projectId } = fixture(0);
    try {
      const row = db
        .prepare('SELECT payload FROM snapshots WHERE project_id = ?')
        .get(projectId) as { payload: string };
      // Whitespace is not checksummed: the source hashes JSON.stringify of the parsed value.
      db.prepare('UPDATE snapshots SET payload = ? WHERE project_id = ?').run(
        JSON.stringify(JSON.parse(row.payload), null, 2),
        projectId,
      );
      const result = readWithoutChangingRows(db, projectId);
      expect(result).toMatchObject({
        ok: false,
        code: 'unsupported',
        message: expect.stringMatching(/visual.*companion/i),
      });
    } finally {
      db.close();
    }
  });

  it('refuses a v1 visual snapshot containing clips without its timeline companion', () => {
    const { db, projectId } = fixture(1);
    try {
      const result = readWithoutChangingRows(db, projectId);
      expect(result).toMatchObject({
        ok: false,
        code: 'unsupported',
        message: expect.stringMatching(/timeline.*companion/i),
      });
    } finally {
      db.close();
    }
  });

  it('only examines transactions after the selected snapshot for the requested project', () => {
    const { db, projectId } = fixture(0);
    try {
      db.prepare("INSERT INTO transactions VALUES (?, 0, '{}', 'bad')").run(projectId);
      db.prepare("INSERT INTO transactions VALUES ('other-project', 99, '{}', 'bad')").run();
      const result = readWithoutChangingRows(db, projectId);
      expect(result).toMatchObject({ ok: false, code: 'unsupported' });
    } finally {
      db.close();
    }
  });

  it('rejects a checksummed v0 transaction that cannot be replayed', () => {
    const { db, projectId } = fixture(0);
    try {
      const duplicate = insert('first', 2_000_000);
      db.prepare('INSERT INTO transactions VALUES (?, ?, ?, ?)').run(
        projectId,
        3,
        JSON.stringify(duplicate),
        legacyPersistenceChecksum(duplicate),
      );
      expect(readWithoutChangingRows(db, projectId)).toMatchObject({
        ok: false,
        code: 'damaged',
        message: expect.stringMatching(/replay/i),
      });
    } finally {
      db.close();
    }
  });

  it.each([0, 1] as const)(
    'refuses an empty v%s snapshot when its companion is unknown',
    (schemaVersion) => {
      const { db, projectId } = fixture(schemaVersion);
      try {
        db.prepare('DELETE FROM transactions WHERE project_id = ?').run(projectId);
        if (schemaVersion === 1) {
          const visualStore = new InMemoryProjectStore<JoyProjectV1, CommandTransaction>();
          new LocalProjectPersistence(visualStore, visualAdapter).initialize(
            migrateV0ToV1(emptySpikeProject()).project,
          );
          const snapshot = visualStore.snapshots(projectId)[0]!;
          db.prepare('UPDATE snapshots SET payload = ?, checksum = ? WHERE project_id = ?').run(
            JSON.stringify(snapshot.payload),
            snapshot.checksum,
            projectId,
          );
        }
        expect(readWithoutChangingRows(db, projectId)).toMatchObject({
          ok: false,
          code: 'unsupported',
        });
      } finally {
        db.close();
      }
    },
  );

  it.each([false, true])(
    'refuses project_documents without a timeline companion (looks present: %s)',
    (hasLooks) => {
      const { db, projectId, visual } = fixture(1);
      try {
        db.exec(`CREATE TABLE project_documents (
        project_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL,
        document_json TEXT NOT NULL, look_instances_json TEXT
      )`);
        db.prepare('INSERT INTO project_documents VALUES (?, ?, ?, ?)').run(
          projectId,
          'revision-1',
          JSON.stringify(visual),
          hasLooks ? JSON.stringify(emptyLookInstancesDocument(projectId)) : null,
        );
        const rows = () => ({
          documents: db.prepare('SELECT * FROM project_documents').all(),
          snapshots: db.prepare('SELECT * FROM snapshots').all(),
          transactions: db.prepare('SELECT * FROM transactions').all(),
        });
        const before = rows();
        const result = readLegacyProjectDocumentBundle(db, projectId);
        expect(result).toMatchObject({
          ok: false,
          code: 'unsupported',
          message: expect.stringMatching(/timeline.*companion/i),
        });
        expect(readLegacyProjectDocumentBundle(db, 'another-project')).toEqual({
          ok: true,
          value: undefined,
        });
        expect(rows()).toEqual(before);
      } finally {
        db.close();
      }
    },
  );

  it('refuses a snapshot whose stored schema disagrees with its checksummed document', () => {
    const { db, projectId } = fixture(1);
    try {
      db.prepare('UPDATE snapshots SET schema_version = 0 WHERE project_id = ?').run(projectId);
      expect(readWithoutChangingRows(db, projectId)).toMatchObject({
        ok: false,
        code: 'damaged',
        message: expect.stringMatching(/schema version/i),
      });
    } finally {
      db.close();
    }
  });

  it('refuses a malformed latest revision instead of falling back to an older snapshot', () => {
    const { db, projectId } = fixture(0);
    try {
      const row = db
        .prepare('SELECT schema_version, payload, checksum FROM snapshots WHERE project_id = ?')
        .get(projectId) as {
        schema_version: number;
        payload: string;
        checksum: string;
      };
      db.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)').run(
        projectId,
        'malformed-revision',
        row.schema_version,
        row.payload,
        row.checksum,
      );
      expect(readWithoutChangingRows(db, projectId)).toMatchObject({
        ok: false,
        code: 'damaged',
      });
    } finally {
      db.close();
    }
  });

  it('refuses a bad latest snapshot rather than silently using an older valid one', () => {
    const { db, projectId } = fixture(0);
    try {
      const row = db
        .prepare('SELECT schema_version, payload FROM snapshots WHERE project_id = ?')
        .get(projectId) as {
        schema_version: number;
        payload: string;
      };
      db.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)').run(
        projectId,
        1,
        row.schema_version,
        row.payload,
        '00000000',
      );
      expect(readWithoutChangingRows(db, projectId)).toMatchObject({
        ok: false,
        code: 'damaged',
        message: expect.stringMatching(/snapshot.*checksum/i),
      });
    } finally {
      db.close();
    }
  });

  it.each([0, 1] as const)(
    'rejects a modified v%s snapshot even when its JSON remains valid',
    (schemaVersion) => {
      const { db, projectId } = fixture(schemaVersion);
      try {
        const row = db
          .prepare('SELECT payload FROM snapshots WHERE project_id = ?')
          .get(projectId) as { payload: string };
        const payload = { ...JSON.parse(row.payload), unknownExtension: { label: 'changed' } };
        db.prepare('UPDATE snapshots SET payload = ? WHERE project_id = ?').run(
          JSON.stringify(payload),
          projectId,
        );
        const result = readWithoutChangingRows(db, projectId);
        expect(result).toMatchObject({
          ok: false,
          code: 'damaged',
          message: expect.stringMatching(/snapshot.*checksum/i),
        });
      } finally {
        db.close();
      }
    },
  );

  it.each([
    '00000000',
    '0000000',
    '00000000\n',
    'ABCDEF12',
    '0000000g',
    'sha256-1234',
    'a'.repeat(64),
  ])('rejects an incorrect, malformed, or unsupported snapshot checksum %s', (checksum) => {
    const { db, projectId } = fixture(0);
    try {
      db.prepare('UPDATE snapshots SET checksum = ? WHERE project_id = ?').run(checksum, projectId);
      const result = readWithoutChangingRows(db, projectId);
      expect(result).toMatchObject({
        ok: false,
        code: 'damaged',
        message: expect.stringMatching(/checksum/i),
      });
    } finally {
      db.close();
    }
  });

  it('rejects even a correct SHA-256 because the source schema stores legacy FNV checksums', () => {
    const { db, projectId } = fixture(0);
    try {
      const row = db
        .prepare('SELECT payload FROM snapshots WHERE project_id = ?')
        .get(projectId) as { payload: string };
      const sha256 = createHash('sha256').update(row.payload, 'utf8').digest('hex');
      db.prepare('UPDATE snapshots SET checksum = ? WHERE project_id = ?').run(sha256, projectId);
      expect(readWithoutChangingRows(db, projectId)).toMatchObject({
        ok: false,
        code: 'damaged',
        message: expect.stringMatching(/snapshot.*checksum/i),
      });
    } finally {
      db.close();
    }
  });

  it.each(['payload', 'checksum'] as const)(
    'rejects a corrupted later transaction %s before publishing a bundle',
    (field) => {
      const { db, projectId } = fixture(0);
      try {
        if (field === 'payload') {
          const row = db
            .prepare('SELECT payload FROM transactions WHERE project_id = ? AND revision = 2')
            .get(projectId) as { payload: string };
          const payload = { ...JSON.parse(row.payload), label: 'changed but valid' };
          db.prepare(
            'UPDATE transactions SET payload = ? WHERE project_id = ? AND revision = 2',
          ).run(JSON.stringify(payload), projectId);
        } else {
          db.prepare(
            "UPDATE transactions SET checksum = '00000000' WHERE project_id = ? AND revision = 2",
          ).run(projectId);
        }
        const result = readWithoutChangingRows(db, projectId);
        expect(result).toMatchObject({
          ok: false,
          code: 'damaged',
          message: expect.stringMatching(/transaction.*checksum/i),
        });
      } finally {
        db.close();
      }
    },
  );

  it.each(['ABCDEF12', 'sha256-1234'])(
    'rejects the unsupported transaction checksum %s',
    (checksum) => {
      const { db, projectId } = fixture(0);
      try {
        db.prepare(
          'UPDATE transactions SET checksum = ? WHERE project_id = ? AND revision = 2',
        ).run(checksum, projectId);
        expect(readWithoutChangingRows(db, projectId)).toMatchObject({
          ok: false,
          code: 'damaged',
          message: expect.stringMatching(/transaction.*checksum/i),
        });
      } finally {
        db.close();
      }
    },
  );

  it('refuses pending v1 transactions instead of silently ignoring them', () => {
    const { db, projectId } = fixture(1, true);
    try {
      expect(readWithoutChangingRows(db, projectId)).toMatchObject({
        ok: false,
        code: 'unsupported',
        message: expect.stringMatching(/transaction/i),
      });
      db.prepare(
        "UPDATE transactions SET checksum = '00000000' WHERE project_id = ? AND revision = 2",
      ).run(projectId);
      expect(readWithoutChangingRows(db, projectId)).toMatchObject({
        ok: false,
        code: 'damaged',
        message: expect.stringMatching(/transaction.*checksum/i),
      });
    } finally {
      db.close();
    }
  });

  it('refuses an oversized snapshot before parsing it', () => {
    const { db, projectId } = fixture(0);
    try {
      db.prepare('UPDATE snapshots SET payload = ? WHERE project_id = ?').run(
        'x'.repeat(32 * 1024 * 1024 + 1),
        projectId,
      );
      const result = readLegacySnapshotBundle(db, projectId, true);
      expect(result).toMatchObject({
        ok: false,
        code: 'unsupported',
        message: expect.stringMatching(/limit/i),
      });
    } finally {
      db.close();
    }
  }, 20_000);

  it('refuses an oversized pending transaction before replay', () => {
    const { db, projectId } = fixture(0);
    try {
      db.prepare('UPDATE transactions SET payload = ? WHERE project_id = ? AND revision = 2').run(
        'x'.repeat(32 * 1024 * 1024 + 1),
        projectId,
      );
      const result = readLegacySnapshotBundle(db, projectId, true);
      expect(result).toMatchObject({
        ok: false,
        code: 'unsupported',
        message: expect.stringMatching(/limit/i),
      });
    } finally {
      db.close();
    }
  }, 20_000);

  it('refuses an excessively long replay before applying transactions', () => {
    const { db, projectId } = fixture(0);
    try {
      db.prepare(
        `WITH RECURSIVE n(value) AS (SELECT 3 UNION ALL SELECT value + 1 FROM n WHERE value < 10001)
        INSERT INTO transactions SELECT ?, value, '{}', '00000000' FROM n`,
      ).run(projectId);
      const result = readWithoutChangingRows(db, projectId);
      expect(result).toMatchObject({
        ok: false,
        code: 'unsupported',
        message: expect.stringMatching(/limit/i),
      });
    } finally {
      db.close();
    }
  });

  it('fails closed at preflight before invoking either lifecycle hook when source is missing', async () => {
    const root = resolve('synthetic-migration-missing-source');
    let hookCalled = false;
    const result = await migrateLegacyProjectToFolder({
      sourceDbPath: join(root, 'source.sqlite'),
      backupDir: join(root, 'backup'),
      projectsRoot: join(root, 'projects'),
      catalogPath: join(root, 'catalog.sqlite'),
      projectId: 'synthetic-project',
      beforeHeadCommit: () => {
        hookCalled = true;
      },
      beforeCatalogCutover: () => {
        hookCalled = true;
      },
    });
    expect(result).toMatchObject({ ok: false, code: 'backup-failed' });
    expect(hookCalled).toBe(false);
  });
});
