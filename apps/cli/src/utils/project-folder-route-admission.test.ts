import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ProjectPersistenceDesktopModule from '@joy-media/project-persistence/desktop';

const mocks = vi.hoisted(() => ({ open: vi.fn(), capture: vi.fn() }));
vi.mock('@joy-media/project-persistence/desktop', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectPersistenceDesktopModule>();
  return { ...actual, openProjectFolder: mocks.open, captureProjectFolderBinding: mocks.capture };
});

import {
  ProjectFolderLegacyAdmissionError,
  SqliteProjectFolderCatalog,
  SqliteProjectStore,
} from '@joy-media/project-persistence/desktop';
import { locateFolderProject, openLocatedFolder } from './project-folder-route.js';
import {
  CommandFailure,
  createDefaultProject,
  reportFailure,
  saveProject,
} from './project-loader.js';

const dirs: string[] = [];
const identity = { dev: '1', ino: '2', birthtimeNs: '3' };
const binding = {
  version: 1 as const,
  scheme: 'win32-ntfs-dev-ino' as const,
  root: identity,
  assets: identity,
  database: identity,
  anchor: identity,
};
function profile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'joy-cli-admission-'));
  dirs.push(dir);
  return join(dir, 'profile.sqlite');
}
beforeEach(() => {
  mocks.open.mockReset();
  mocks.capture.mockReset();
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('folder routing admission', () => {
  it('keeps an empty or old profile unbound without provisioning schema', async () => {
    const path = profile();
    expect(locateFolderProject(path, 'legacy')).toBeUndefined();
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE legacy_projects (id TEXT)');
    db.close();
    expect(locateFolderProject(path, 'legacy')).toBeUndefined();
    expect(await openLocatedFolder(path, 'legacy', 'write')).toBeUndefined();
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      expect(
        check.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'project_folder_catalog'").get(),
      ).toBeUndefined();
    } finally {
      check.close();
    }
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it('refuses seed-only and incomplete intent states for locator and open', async () => {
    const path = profile();
    const catalog = new SqliteProjectFolderCatalog(path);
    try {
      catalog.reserveCreateSeed('seeded', 'a'.repeat(64), 'b'.repeat(64));
      catalog.reserveCreate({
        projectId: 'pending',
        requestKeyDigest: 'a'.repeat(64),
        operationDigest: 'b'.repeat(64),
        token: 'token',
        root: join(dirname(path), 'pending'),
      });
    } finally {
      catalog.close();
    }
    for (const id of ['seeded', 'pending']) {
      expect(() => locateFolderProject(path, id)).toThrowError(
        expect.objectContaining({ code: 'PROJECT_FOLDER_RECOVERY' }),
      );
      await expect(openLocatedFolder(path, id, 'write')).rejects.toMatchObject({
        code: 'PROJECT_FOLDER_RECOVERY',
      });
    }
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it('passes stored identity to open before the retained postcheck', async () => {
    const path = profile();
    const root = join(dirname(path), 'project');
    const catalog = new SqliteProjectFolderCatalog(path);
    try {
      expect(catalog.register({ projectId: 'bound', root, binding }).kind).toBe('registered');
    } finally {
      catalog.close();
    }
    const handle = { close: vi.fn() };
    mocks.open.mockResolvedValue({ ok: true, value: handle });
    mocks.capture.mockReturnValue({ ok: true, value: binding });
    expect(await openLocatedFolder(path, 'bound', 'write')).toBe(handle);
    expect(mocks.open).toHaveBeenCalledWith(root, 'bound', 'write', undefined, binding);
    expect(mocks.capture).toHaveBeenCalledWith(handle);
    expect(handle.close).not.toHaveBeenCalled();
  });

  it('closes a handle when its postcheck fails', async () => {
    const path = profile();
    const root = join(dirname(path), 'project');
    const catalog = new SqliteProjectFolderCatalog(path);
    try {
      expect(catalog.register({ projectId: 'bound', root, binding }).kind).toBe('registered');
    } finally {
      catalog.close();
    }
    const handle = { close: vi.fn().mockResolvedValue(undefined) };
    mocks.open.mockResolvedValue({ ok: true, value: handle });
    mocks.capture.mockReturnValue({ ok: false, code: 'changed', message: 'changed' });
    await expect(openLocatedFolder(path, 'bound', 'write')).rejects.toMatchObject({
      code: 'PROJECT_FOLDER_CHANGED',
    });
    expect(handle.close).toHaveBeenCalledOnce();
  });
});

it('translates only the typed transaction refusal to a recovery response', () => {
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    expect(reportFailure(new ProjectFolderLegacyAdmissionError(), true, 'edit')).toBe(1);
    const response = JSON.parse(String(stdout.mock.calls[0]?.[0])) as { code: string };
    expect(response.code).toBe('PROJECT_FOLDER_RECOVERY');
    stdout.mockClear();
    expect(reportFailure(new CommandFailure('EXPECTED', 'expected', 2), true, 'edit')).toBe(2);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0])).code).toBe('EXPECTED');
    stdout.mockClear();
    expect(reportFailure(new Error('other'), true, 'edit')).toBe(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0])).code).toBe('UNEXPECTED');
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});

it('preserves the typed refusal through the legacy database wrapper', () => {
  const path = profile();
  const refusal = vi
    .spyOn(SqliteProjectStore.prototype, 'writeSnapshotIfCurrentRevision')
    .mockImplementation(() => {
      throw new ProjectFolderLegacyAdmissionError();
    });
  try {
    const project = createDefaultProject('Synthetic', { id: 'reserved' });
    expect(() => saveProject(project, { source: 'sqlite', path, revision: 0 })).toThrowError(
      expect.objectContaining({ code: 'PROJECT_FOLDER_RECOVERY' }),
    );
  } finally {
    refusal.mockRestore();
  }
});

it('refuses an old catalog row without trusted binding before opening', async () => {
  const path = profile();
  const db = new DatabaseSync(path);
  db.exec(
    'CREATE TABLE project_folder_catalog (project_id TEXT PRIMARY KEY, folder_root TEXT NOT NULL)',
  );
  db.prepare('INSERT INTO project_folder_catalog VALUES (?, ?)').run(
    'old',
    join(dirname(path), 'old'),
  );
  db.close();
  await expect(openLocatedFolder(path, 'old', 'write')).rejects.toMatchObject({
    code: 'PROJECT_FOLDER_BINDING_UNVERIFIED',
  });
  expect(mocks.open).not.toHaveBeenCalled();
});

it('preserves a pre-open binding refusal without running the postcheck', async () => {
  const path = profile();
  const root = join(dirname(path), 'project');
  const catalog = new SqliteProjectFolderCatalog(path);
  try {
    expect(catalog.register({ projectId: 'bound', root, binding }).kind).toBe('registered');
  } finally {
    catalog.close();
  }
  mocks.open.mockResolvedValue({ ok: false, code: 'changed', message: 'changed' });
  await expect(openLocatedFolder(path, 'bound', 'write')).rejects.toMatchObject({
    code: 'PROJECT_FOLDER_CHANGED',
  });
  expect(mocks.open).toHaveBeenCalledWith(root, 'bound', 'write', undefined, binding);
  expect(mocks.capture).not.toHaveBeenCalled();
});
