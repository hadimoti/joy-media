import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyTransaction } from '@joy-media/commands';
import type { CommandTransaction } from '@joy-media/commands';
import { validateSpikeProject } from '@joy-media/project-schema';
import type { SpikeProject } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import { LocalProjectPersistence } from './persistence.js';
import type { PersistenceAdapter } from './persistence.js';
import { SqliteProjectStore } from './sqlite-store.js';

const adapter: PersistenceAdapter<SpikeProject, CommandTransaction> = {
  projectId: (project) => project.id,
  schemaVersion: (project) => project.schemaVersion,
  validate: validateSpikeProject,
  apply: (project, transaction) => applyTransaction(project, transaction).project,
};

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

describe('SqliteProjectStore', () => {
  it('persists a snapshot plus log across a fresh store instance opened on the same file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-sqlite-store-'));
    const filePath = join(directory, 'project-store.sqlite3');
    const initial = emptySpikeProject();

    const first = new LocalProjectPersistence(
      new SqliteProjectStore<SpikeProject, CommandTransaction>(filePath),
      adapter,
    );
    first.initialize(initial);
    const expected = first.saveTransaction(initial, insertAt('clip-1', 0), true);

    expect(existsSync(filePath)).toBe(true);
    const reopened = new LocalProjectPersistence(
      new SqliteProjectStore<SpikeProject, CommandTransaction>(filePath),
      adapter,
    );
    expect(reopened.recover(initial.id)).toMatchObject({ project: expected, revision: 1 });
  });

  it('keeps the snapshot log bounded and still recovers the newest', () => {
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(':memory:');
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

  it('compares the current revision across SQLite handles and refuses stale resurrection', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-sqlite-cas-'));
    const filePath = join(directory, 'project-store.sqlite3');
    const initial = emptySpikeProject();
    const first = new SqliteProjectStore<SpikeProject, CommandTransaction>(filePath);
    const second = new SqliteProjectStore<SpikeProject, CommandTransaction>(filePath);
    const snapshot = (revision: number) => ({
      payload: initial,
      checksum: `c${revision}`,
      revision,
      schemaVersion: initial.schemaVersion,
    });

    first.writeSnapshot(initial.id, snapshot(1));
    first.writeSnapshot(initial.id, snapshot(2));
    expect(second.writeSnapshotIfCurrentRevision(initial.id, 1, snapshot(3))).toEqual({
      written: false,
      actualRevision: 2,
    });
    expect(second.snapshots(initial.id).map((entry) => entry.revision)).toEqual([1, 2]);

    first.deleteProject(initial.id);
    expect(second.writeSnapshotIfCurrentRevision(initial.id, 2, snapshot(3))).toEqual({
      written: false,
      actualRevision: 0,
    });
    expect(second.snapshots(initial.id)).toEqual([]);
    first.close();
    second.close();
  });

  it('refuses conditional snapshots that cannot become the next retained revision', () => {
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(':memory:');
    const project = emptySpikeProject();
    const snapshot = (revision: number) => ({
      payload: project,
      checksum: `c${revision}`,
      revision,
      schemaVersion: project.schemaVersion,
    });
    try {
      store.writeSnapshot(project.id, snapshot(2));
      for (const revision of [1, 2, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() =>
          store.writeSnapshotIfCurrentRevision(project.id, 2, snapshot(revision), 1),
        ).toThrow(RangeError);
      }
      expect(store.snapshots(project.id)).toEqual([snapshot(2)]);
    } finally {
      store.close();
    }
  });

  it('lists project ids that have snapshots or transactions', () => {
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(':memory:');
    const persistence = new LocalProjectPersistence(store, adapter);
    persistence.initialize(emptySpikeProject());
    expect(store.listProjectIds()).toEqual(['spike-project']);
  });

  it('deletes every snapshot and transaction for one project without touching others', () => {
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(':memory:');
    const persistence = new LocalProjectPersistence(store, adapter);
    const project = emptySpikeProject();
    persistence.initialize(project);
    persistence.saveTransaction(project, insertAt('clip-1', 0), true);

    store.deleteProject(project.id);

    expect(store.snapshots(project.id)).toEqual([]);
    expect(store.transactions(project.id)).toEqual([]);
    expect(store.listProjectIds()).toEqual([]);
  });

  it('rolls a partially-written snapshot batch back on failure, leaving prior data intact', () => {
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(':memory:');
    const project = emptySpikeProject();
    store.writeSnapshot(project.id, {
      payload: project,
      checksum: 'c0',
      revision: 0,
      schemaVersion: project.schemaVersion,
    });

    // A non-serializable payload (a BigInt) makes JSON.stringify throw mid-transaction; the
    // whole write must roll back rather than leave a partially-rewritten snapshot table.
    const poisoned = { ...project, id: project.id } as unknown as SpikeProject;
    Object.defineProperty(poisoned, 'poison', { value: 1n, enumerable: true });
    expect(() =>
      store.writeSnapshot(project.id, {
        payload: poisoned,
        checksum: 'c1',
        revision: 1,
        schemaVersion: project.schemaVersion,
      }),
    ).toThrow();

    expect(store.snapshots(project.id)).toHaveLength(1);
    expect(store.snapshots(project.id)[0]?.checksum).toBe('c0');
  });

  it('closes cleanly and rejects further use of the same handle', () => {
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(':memory:');
    const project = emptySpikeProject();
    store.writeSnapshot(project.id, {
      payload: project,
      checksum: 'c0',
      revision: 0,
      schemaVersion: project.schemaVersion,
    });
    store.close();
    expect(() => store.listProjectIds()).toThrow();
  });

  it('rejects duplicate revisions via PRIMARY KEY and rolls back without altering prior snapshots', () => {
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(':memory:');
    const project = emptySpikeProject();
    const makeSnap = (revision: number, checksum: string) => ({
      payload: project,
      checksum,
      revision,
      schemaVersion: project.schemaVersion,
    });
    try {
      store.writeSnapshot(project.id, makeSnap(1, 'c1'), 5);
      store.writeSnapshot(project.id, makeSnap(2, 'c2'), 5);

      expect(() => store.writeSnapshot(project.id, makeSnap(2, 'c2-dup'))).toThrow(/UNIQUE/i);
      expect(() => store.writeSnapshot(project.id, makeSnap(2, 'c2-dup'), 5)).toThrow(/UNIQUE/i);
      expect(() => store.writeSnapshot(project.id, makeSnap(1, 'c1-dup'), 1)).toThrow(/UNIQUE/i);

      expect(store.snapshots(project.id).map((s) => [s.revision, s.checksum])).toEqual([
        [1, 'c1'],
        [2, 'c2'],
      ]);
    } finally {
      store.close();
    }
  });

  it('matches retainNewestSnapshots edge cases (undefined, 0, negative, 1, 5, 20, Infinity, out-of-order) and isolates projects', () => {
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(':memory:');
    const projectA = emptySpikeProject();
    const projectB = { ...emptySpikeProject(), id: 'other-project' };
    const snap = (project: SpikeProject, revision: number) => ({
      payload: project,
      checksum: `c${revision}`,
      revision,
      schemaVersion: project.schemaVersion,
    });

    try {
      // Seed project B to confirm project A pruning never touches project B
      store.writeSnapshot(projectB.id, snap(projectB, 1));
      store.writeSnapshot(projectB.id, snap(projectB, 2));

      // retainSnapshots = undefined keeps all
      store.writeSnapshot(projectA.id, snap(projectA, 1));
      store.writeSnapshot(projectA.id, snap(projectA, 2));
      store.writeSnapshot(projectA.id, snap(projectA, 3));
      expect(store.snapshots(projectA.id).map((s) => s.revision)).toEqual([1, 2, 3]);

      // retainSnapshots = Infinity keeps all
      store.writeSnapshot(projectA.id, snap(projectA, 4), Number.POSITIVE_INFINITY);
      expect(store.snapshots(projectA.id).map((s) => s.revision)).toEqual([1, 2, 3, 4]);

      // retainSnapshots = 2 keeps newest 2
      store.writeSnapshot(projectA.id, snap(projectA, 5), 2);
      expect(store.snapshots(projectA.id).map((s) => s.revision)).toEqual([4, 5]);

      // Inserting an older revision (2) with retainSnapshots = 2 prunes it immediately, keeping [4, 5]
      store.writeSnapshot(projectA.id, snap(projectA, 2), 2);
      expect(store.snapshots(projectA.id).map((s) => s.revision)).toEqual([4, 5]);

      // retainSnapshots = 0 and negative always keep at least 1 newest snapshot
      store.writeSnapshot(projectA.id, snap(projectA, 6), 0);
      expect(store.snapshots(projectA.id).map((s) => s.revision)).toEqual([6]);
      store.writeSnapshot(projectA.id, snap(projectA, 7), -3);
      expect(store.snapshots(projectA.id).map((s) => s.revision)).toEqual([7]);

      // retainSnapshots = 5 and 20 bound correctly across many sequential saves
      for (let rev = 8; rev <= 35; rev++) {
        store.writeSnapshot(projectA.id, snap(projectA, rev), 20);
      }
      expect(store.snapshots(projectA.id).map((s) => s.revision)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 16),
      );
      store.writeSnapshot(projectA.id, snap(projectA, 36), 5);
      expect(store.snapshots(projectA.id).map((s) => s.revision)).toEqual([32, 33, 34, 35, 36]);

      // Project B remained untouched
      expect(store.snapshots(projectB.id).map((s) => s.revision)).toEqual([1, 2]);
    } finally {
      store.close();
    }
  });

  it('atomically appends, prunes, and rolls back on writeSnapshotIfCurrentRevision', () => {
    const store = new SqliteProjectStore<SpikeProject, CommandTransaction>(':memory:');
    const project = emptySpikeProject();
    const snap = (revision: number, payload: SpikeProject = project) => ({
      payload,
      checksum: `c${revision}`,
      revision,
      schemaVersion: project.schemaVersion,
    });
    try {
      // Initial CAS write from revision 0 -> 1
      expect(store.writeSnapshotIfCurrentRevision(project.id, 0, snap(1), 3)).toEqual({
        written: true,
        actualRevision: 1,
      });
      // Advance through revisions 2..5 with retain=3 -> keeps [3, 4, 5]
      for (let rev = 2; rev <= 5; rev++) {
        expect(store.writeSnapshotIfCurrentRevision(project.id, rev - 1, snap(rev), 3)).toEqual({
          written: true,
          actualRevision: rev,
        });
      }
      expect(store.snapshots(project.id).map((s) => s.revision)).toEqual([3, 4, 5]);

      // Stale CAS check fails without modifying DB
      expect(store.writeSnapshotIfCurrentRevision(project.id, 4, snap(6), 3)).toEqual({
        written: false,
        actualRevision: 5,
      });
      expect(store.snapshots(project.id).map((s) => s.revision)).toEqual([3, 4, 5]);

      // Poisoned payload throws and rolls back cleanly without pruning or advancing head
      const poisoned = { ...project } as unknown as SpikeProject;
      Object.defineProperty(poisoned, 'poison', { value: 1n, enumerable: true });
      expect(() =>
        store.writeSnapshotIfCurrentRevision(project.id, 5, snap(6, poisoned), 3),
      ).toThrow();
      expect(store.snapshots(project.id).map((s) => s.revision)).toEqual([3, 4, 5]);
    } finally {
      store.close();
    }
  });
});
