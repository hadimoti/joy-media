import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  openProjectFolder,
  SqliteProjectFolderCatalog,
  type ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';
import { CommandFailure, getDefaultSqlitePath } from './project-loader.js';

/** The profile database is a locator, never the authority for folder content. */
export function folderProfile(sqlitePath?: string): { catalogPath: string } {
  return { catalogPath: resolve(sqlitePath ?? getDefaultSqlitePath({ provision: false })) };
}

export function locateFolderProject(catalogPath: string, projectId: string): string | undefined {
  if (!existsSync(catalogPath)) return undefined;
  try {
    const db = new DatabaseSync(catalogPath, { readOnly: true });
    let hasCatalog: boolean;
    try {
      hasCatalog = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_catalog'",
      ).get() !== undefined;
    } finally {
      db.close();
    }
    if (!hasCatalog) return undefined;
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      return catalog.get(projectId)?.root;
    } finally {
      catalog.close();
    }
  } catch {
    throw new CommandFailure('PROJECT_FOLDER_CATALOG_UNREADABLE', 'The project folder catalog could not be read.');
  }
}

/**
 * A registered folder must be validated against its embedded ID on every open.
 * Once a record exists, any open failure is reported instead of falling back to
 * a different project in a legacy database.
 */
export async function openLocatedFolder(
  catalogPath: string,
  projectId: string,
  mode: 'read-only' | 'write',
): Promise<ProjectFolderHandle | undefined> {
  const root = locateFolderProject(catalogPath, projectId);
  if (root === undefined) return undefined;
  const opened = await openProjectFolder(root, projectId, mode);
  if (!opened.ok)
    throw new CommandFailure('PROJECT_FOLDER_' + opened.code.toUpperCase().replaceAll('-', '_'), opened.message);
  return opened.value;
}
