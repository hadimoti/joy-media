/** Browser-local JSON store for snapshot/log persistence; no DOM globals required. */

import { PersistenceError, retainNewestSnapshots } from './persistence.js';
import type { ProjectStore, StoredSnapshot, StoredTransaction } from './persistence.js';

export interface BrowserKeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

interface BrowserDatabase<P, T> {
  readonly projects: Record<
    string,
    {
      readonly snapshots: readonly StoredSnapshot<P>[];
      readonly transactions: readonly StoredTransaction<T>[];
    }
  >;
}

/** One localStorage key per project domain; writes replace one complete JSON value. */
export class BrowserProjectStore<P, T> implements ProjectStore<P, T> {
  constructor(
    private readonly storage: BrowserKeyValueStore,
    private readonly storageKey: string,
    private readonly rejectCorruptDatabase = false,
  ) {}

  writeSnapshot(projectId: string, snapshot: StoredSnapshot<P>, retainSnapshots?: number): void {
    const database = this.read(projectId);
    const project = database.projects[projectId] ?? { snapshots: [], transactions: [] };
    this.write({
      projects: {
        ...database.projects,
        [projectId]: {
          ...project,
          snapshots: retainNewestSnapshots(project.snapshots, snapshot, retainSnapshots),
        },
      },
    });
  }

  writeTransaction(projectId: string, transaction: StoredTransaction<T>): void {
    const database = this.read(projectId);
    const project = database.projects[projectId] ?? { snapshots: [], transactions: [] };
    this.write({
      projects: {
        ...database.projects,
        [projectId]: { ...project, transactions: [...project.transactions, transaction] },
      },
    });
  }

  snapshots(projectId: string): readonly StoredSnapshot<P>[] {
    return this.read(projectId).projects[projectId]?.snapshots ?? [];
  }

  transactions(projectId: string): readonly StoredTransaction<T>[] {
    return this.read(projectId).projects[projectId]?.transactions ?? [];
  }

  listProjectIds(): readonly string[] {
    return Object.keys(this.read().projects).sort();
  }

  deleteProject(projectId: string): void {
    const database = this.read(projectId);
    if (database.projects[projectId] === undefined) return;
    const projects = { ...database.projects };
    delete projects[projectId];
    this.write({ projects });
  }

  private read(projectId?: string): BrowserDatabase<P, T> {
    let serialized: string | null;
    try {
      serialized = this.storage.getItem(this.storageKey);
    } catch (error) {
      if (!this.rejectCorruptDatabase) throw error;
      throw new PersistenceError(
        'PERSISTENCE_READ_FAILED',
        `project database "${this.storageKey}" could not be read`,
      );
    }
    if (serialized === null) return { projects: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(serialized);
    } catch {
      if (!this.rejectCorruptDatabase) return { projects: {} };
      throw this.databaseCorrupt(`is corrupt: it contains invalid JSON`);
    }
    if (!isRecord(parsed) || !isRecord(parsed.projects)) {
      if (!this.rejectCorruptDatabase) return { projects: {} };
      throw this.databaseCorrupt(`is corrupt: it has an invalid project map`);
    }
    if (projectId !== undefined) {
      const project = parsed.projects[projectId];
      if (
        project !== undefined &&
        (!isRecord(project) ||
          !Array.isArray(project.snapshots) ||
          !project.snapshots.every(isStoredSnapshotRecord) ||
          !Array.isArray(project.transactions) ||
          !project.transactions.every(isStoredTransactionRecord))
      ) {
        if (!this.rejectCorruptDatabase) return parsed as unknown as BrowserDatabase<P, T>;
        throw this.databaseCorrupt(`is corrupt: it has an invalid record for "${projectId}"`);
      }
    }
    return parsed as unknown as BrowserDatabase<P, T>;
  }

  private databaseCorrupt(reason: string): PersistenceError {
    return new PersistenceError(
      'PERSISTENCE_DATABASE_CORRUPT',
      `project database "${this.storageKey}" ${reason}`,
    );
  }

  private write(database: BrowserDatabase<P, T>): void {
    this.storage.setItem(this.storageKey, JSON.stringify(database));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStoredSnapshotRecord(value: unknown): boolean {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.revision) &&
    typeof value.schemaVersion === 'number' &&
    typeof value.checksum === 'string' &&
    Object.hasOwn(value, 'payload')
  );
}

function isStoredTransactionRecord(value: unknown): boolean {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.revision) &&
    typeof value.checksum === 'string' &&
    Object.hasOwn(value, 'payload')
  );
}
