import type { DatabaseSync } from 'node:sqlite';

/** A folder reservation or binding owns this project identity. */
export class ProjectFolderLegacyAdmissionError extends Error {
  constructor() {
    super('Project identity belongs to a folder project; recovery is required.');
    this.name = 'ProjectFolderLegacyAdmissionError';
  }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !==
    undefined
  );
}

/** Must run after BEGIN IMMEDIATE on the connection performing the legacy mutation. */
export function assertLegacyProjectAdmission(db: DatabaseSync, projectId: string): void {
  for (const table of [
    'project_folder_create_seeds',
    'project_folder_create_intents',
    'project_folder_catalog',
    'project_folder_migration_intents',
    'project_folder_trash',
  ]) {
    if (
      tableExists(db, table) &&
      db.prepare('SELECT 1 FROM ' + table + ' WHERE project_id = ? LIMIT 1').get(projectId) !==
        undefined
    )
      throw new ProjectFolderLegacyAdmissionError();
  }
}

/** Must run inside the catalog reservation's BEGIN IMMEDIATE. */
export function hasLegacyProjectIdentity(db: DatabaseSync, projectId: string): boolean {
  for (const table of [
    'project_heads',
    'project_head_receipts',
    'project_head_retired_requests',
    'project_head_tombstones',
    'project_head_undo',
    'project_lifecycle_v1',
    'project_documents',
    'snapshots',
    'transactions',
  ]) {
    if (
      tableExists(db, table) &&
      db.prepare('SELECT 1 FROM ' + table + ' WHERE project_id = ? LIMIT 1').get(projectId) !==
        undefined
    )
      return true;
  }
  return false;
}
