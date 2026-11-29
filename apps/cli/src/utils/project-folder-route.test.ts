import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectFolder, SqliteProjectFolderCatalog } from '@joy-media/project-persistence/desktop';
import { folderProfile, locateFolderProject, openLocatedFolder } from './project-folder-route.js';

const fixtures: string[] = [];
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-cli-route-'));
  fixtures.push(root);
  return root;
}
afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('CLI folder locator', () => {
  it('uses the selected profile database and does not provision missing profiles', () => {
    const path = join(fixture(), 'profile.sqlite');
    expect(folderProfile(path)).toEqual({ catalogPath: resolve(path) });
    expect(locateFolderProject(path, 'unknown')).toBeUndefined();
    const db = new DatabaseSync(path);
    db.close();
    expect(locateFolderProject(path, 'unknown')).toBeUndefined();
  });

  it('rejects an unreadable profile instead of treating it as an absent folder', () => {
    const path = join(fixture(), 'profile.sqlite');
    writeFileSync(path, 'not a database');
    expect(() => locateFolderProject(path, 'unknown')).toThrow('catalog could not be read');
  });

  it('validates registered identity and does not fall back on mismatch or missing folder', async () => {
    const root = fixture();
    const profile = join(root, 'profile.sqlite');
    const created = await createProjectFolder(root, 'project', 'actual');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const folder = created.value.root;
    await created.value.close();
    const catalog = new SqliteProjectFolderCatalog(profile);
    try {
      expect(catalog.register({ projectId: 'different', root: folder }).kind).toBe('registered');
    } finally {
      catalog.close();
    }
    await expect(openLocatedFolder(profile, 'different', 'read-only')).rejects.toMatchObject({
      code: 'PROJECT_FOLDER_WRONG_PROJECT',
    });
    rmSync(folder, { recursive: true, force: true });
    await expect(openLocatedFolder(profile, 'different', 'read-only')).rejects.toMatchObject({
      code: 'PROJECT_FOLDER_MISSING',
    });
    expect(await openLocatedFolder(profile, 'unknown', 'read-only')).toBeUndefined();
  });
});
