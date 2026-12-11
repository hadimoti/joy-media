import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  openProjectFolder,
  openProjectFolderDiscover,
  captureProjectFolderBinding,
  sameProjectFolderBinding,
  type ProjectFolderCatalogRecord,
  SqliteProjectFolderCatalog,
  type ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';
import { CommandFailure, getDefaultSqlitePath } from './project-loader.js';

/** The profile database is a locator, never the authority for folder content. */
export function folderProfile(sqlitePath?: string): { catalogPath: string } {
  return { catalogPath: resolve(sqlitePath ?? getDefaultSqlitePath({ provision: false })) };
}

export function listFolderLocations(
  catalogPath: string,
): Array<{ projectId: string; root: string }> {
  if (!existsSync(catalogPath)) return [];
  try {
    const db = new DatabaseSync(catalogPath, { readOnly: true, timeout: 5000 });
    let hasCatalog: boolean;
    try {
      hasCatalog =
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_catalog'",
          )
          .get() !== undefined;
    } finally {
      db.close();
    }
    if (!hasCatalog) return [];
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      return catalog.list();
    } finally {
      catalog.close();
    }
  } catch {
    throw new CommandFailure(
      'PROJECT_FOLDER_CATALOG_UNREADABLE',
      'The project folder catalog could not be read.',
    );
  }
}

function lookupFolderProject(
  catalogPath: string,
  projectId: string,
): ProjectFolderCatalogRecord | undefined {
  if (!existsSync(catalogPath)) return undefined;
  let disposition: ReturnType<SqliteProjectFolderCatalog['projectDisposition']>;
  try {
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      disposition = catalog.projectDisposition(projectId);
    } finally {
      catalog.close();
    }
  } catch {
    throw new CommandFailure(
      'PROJECT_FOLDER_CATALOG_UNREADABLE',
      'The project folder catalog could not be read.',
    );
  }
  if (disposition.kind === 'pending')
    throw new CommandFailure(
      'PROJECT_FOLDER_RECOVERY',
      'Project creation is incomplete. Retry the original creation request to recover it.',
    );
  if (disposition.kind === 'trashed')
    throw new CommandFailure(
      'PROJECT_TRASHED',
      'This folder project is currently in trash. Restore it first.',
    );
  return disposition.kind === 'bound' ? disposition.record : undefined;
}

export function locateFolderProject(catalogPath: string, projectId: string): string | undefined {
  return lookupFolderProject(catalogPath, projectId)?.root;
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
  const record = lookupFolderProject(catalogPath, projectId);
  if (record === undefined) return undefined;
  if (record.binding === undefined)
    throw new CommandFailure(
      'PROJECT_FOLDER_BINDING_UNVERIFIED',
      'The stored folder location requires explicit recovery.',
    );
  const opened = await openProjectFolder(record.root, projectId, mode, undefined, record.binding);
  if (!opened.ok)
    throw new CommandFailure(
      'PROJECT_FOLDER_' + opened.code.toUpperCase().replaceAll('-', '_'),
      opened.message,
    );
  const binding = captureProjectFolderBinding(opened.value);
  if (!binding.ok || !sameProjectFolderBinding(record.binding, binding.value)) {
    await opened.value.close();
    throw new CommandFailure(
      'PROJECT_FOLDER_CHANGED',
      'The stored folder location now refers to a different project binding.',
    );
  }
  return opened.value;
}

/** An explicit path is inspected and used under one retained folder binding. */
export async function openSelectedFolder(
  catalogPath: string,
  projectId: string | undefined,
  explicitPath: string | undefined,
  mode: 'read-only' | 'write',
): Promise<ProjectFolderHandle | undefined> {
  if (explicitPath === undefined)
    return projectId === undefined ? undefined : openLocatedFolder(catalogPath, projectId, mode);
  const result = await openProjectFolderDiscover(resolve(explicitPath), mode);
  if (!result.ok)
    throw new CommandFailure(
      'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
      result.message,
    );
  if (projectId !== undefined && result.value.projectId !== projectId) {
    await result.value.close();
    throw new CommandFailure(
      'PROJECT_FOLDER_WRONG_PROJECT',
      'The folder does not contain the requested project.',
    );
  }
  return result.value;
}
