import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { createFolderProject } from './project-folder-create.js';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import {
  assertCanonicalSubtreeSafe,
  duplicateProjectFolder,
  moveProjectFolder,
  renameProjectFolder,
  selectProjectFoldersDirectory,
  validateProjectFolderBoundaryPath,
} from './project-folder-location.js';
import { verifyCanonicalProjectIdPositions } from './project-bundle-identity.js';
import type { ProjectDocumentBundle } from './project-package.js';
import {
  openProjectFolder,
  projectFolderName,
  resolveNonSymlinkRealPath,
  sameCanonicalRealPath,
  withProjectFolderOperation,
} from './project-folder-store.js';
import { readSavedProjectHeadFromDatabase, SqliteProjectHeadStore } from './project-head-store.js';

const tempRoots: string[] = [];
const sha = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

function makeTempDir(prefix = 'joy-port03-t1-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function directoryInventory(root: string): Array<{ path: string; sha256: string }> {
  const result: Array<{ path: string; sha256: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile())
        result.push({ path: relative(root, full), sha256: sha(readFileSync(full)) });
    }
  };
  walk(root);
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

async function seedFolderProjectFixture(options: {
  root: string;
  projectsRoot: string;
  catalogPath: string;
  projectId: string;
  title: string;
  mediaBytes?: Buffer;
  unknownField?: string;
}) {
  const mediaBytes = options.mediaBytes ?? Buffer.from('sample-owned-video-bytes-port03');
  const mediaSha = sha(mediaBytes);
  const base = createEmptyEditorProject({
    projectId: options.projectId,
    title: options.title,
    now: '2026-12-09T10:00:00.000Z',
    width: 1280,
    height: 720,
    fps: 30,
  });
  const visual = {
    ...base.visual,
    assets: {
      'clip-video': {
        id: 'clip-video',
        kind: 'video' as const,
        displayName: 'ویدیو_می‌خواهم.mp4',
        sha256: mediaSha,
        bytes: mediaBytes.length,
        descriptor: { mimeType: 'video/mp4' },
      },
    },
    ...(options.unknownField === undefined
      ? {}
      : { customPreservedField: { nested: options.unknownField, count: 42 } }),
  };
  const timeline = {
    ...base.timeline,
    ...(options.unknownField === undefined ? {} : { customTimelineMeta: options.unknownField }),
  };
  const bundle = {
    timeline,
    visual,
    lookInstances: emptyLookInstancesDocument(options.projectId),
    ...(options.unknownField === undefined ? {} : { customBundleTag: options.unknownField }),
  };
  const created = await createFolderProject({
    catalogPath: options.catalogPath,
    projectsRoot: options.projectsRoot,
    title: options.title,
    commit: {
      projectId: options.projectId,
      requestKey: `seed-${options.projectId}`,
      expectedRevision: null,
      policyDigest: 'test-seed-v1',
      operationDigest: `seed-${options.projectId}`,
      bundle: bundle as never,
    },
    originals: [{ assetId: 'clip-video', bytes: mediaBytes }],
  });
  if (!created.ok) throw new Error(created.message);
  const catalog = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
  try {
    const record = catalog.get(options.projectId)!;
    return {
      projectId: options.projectId,
      revision: created.value.revision,
      folder: record.root,
      mediaSha,
      mediaBytes,
    };
  } finally {
    catalog.close();
  }
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('project folder location policy', () => {
  const base = {
    platform: 'win32' as const,
    isPackaged: true,
    documentsDirectory: 'C:\\Users\\Hadi\\Documents',
    homeDirectory: 'C:\\Users\\Hadi',
    oneDriveRoots: ['C:\\Users\\Hadi\\OneDrive'],
  };
  it('preserves the owner choice ahead of development overrides', () => {
    expect(
      selectProjectFoldersDirectory({
        ...base,
        isPackaged: false,
        configuredRoot: 'D:\\Chosen',
        developmentOverride: 'E:\\Test',
      }),
    ).toBe('D:\\Chosen');
  });
  it('uses Documents or the home fallback only when Documents is inside OneDrive', () => {
    expect(selectProjectFoldersDirectory(base)).toBe('C:\\Users\\Hadi\\Documents\\JOY Projects');
    expect(
      selectProjectFoldersDirectory({
        ...base,
        documentsDirectory: 'c:\\users\\hadi\\onedrive\\Documents',
      }),
    ).toBe('C:\\Users\\Hadi\\JOY Projects');
    expect(
      selectProjectFoldersDirectory({
        ...base,
        documentsDirectory: 'C:\\Users\\Hadi\\OneDriveBackup\\Documents',
      }),
    ).toBe('C:\\Users\\Hadi\\OneDriveBackup\\Documents\\JOY Projects');
  });
  it('ignores development override when packaged and rejects relative overrides otherwise', () => {
    expect(selectProjectFoldersDirectory({ ...base, developmentOverride: 'relative' })).toBe(
      'C:\\Users\\Hadi\\Documents\\JOY Projects',
    );
    expect(() =>
      selectProjectFoldersDirectory({
        ...base,
        isPackaged: false,
        developmentOverride: 'relative',
      }),
    ).toThrow();
    expect(
      selectProjectFoldersDirectory({
        ...base,
        isPackaged: false,
        developmentOverride: 'D:\\Test',
      }),
    ).toBe('D:\\Test');
  });
  it('uses native POSIX paths on Linux', () => {
    expect(
      selectProjectFoldersDirectory({
        platform: 'posix',
        isPackaged: true,
        documentsDirectory: '/home/user/Documents',
        homeDirectory: '/home/user',
        oneDriveRoots: [],
      }),
    ).toBe('/home/user/Documents/JOY Projects');
  });
  it('rejects Windows roots that depend on the current drive', () => {
    expect(() =>
      selectProjectFoldersDirectory({ ...base, configuredRoot: '\\Projects' }),
    ).toThrow();
    expect(() =>
      selectProjectFoldersDirectory({
        ...base,
        isPackaged: false,
        developmentOverride: '\\Projects',
      }),
    ).toThrow();
    expect(() =>
      selectProjectFoldersDirectory({ ...base, documentsDirectory: '\\Documents' }),
    ).toThrow();
    expect(() =>
      selectProjectFoldersDirectory({ ...base, homeDirectory: '\\Users\\Synthetic' }),
    ).toThrow();
    expect(
      selectProjectFoldersDirectory({ ...base, configuredRoot: '\\\\server\\share\\Projects' }),
    ).toBe('\\\\server\\share\\Projects');
  });
});

describe('PORT-03-T1 canonical root-boundary validation and atomic lifecycle', () => {
  it('validates canonical root confinement and refuses traversal, reserved names, trailing dots/spaces, drive-relative paths, and junctions/symlinks', () => {
    const root = makeTempDir();
    const projectsRoot = join(root, 'projects');
    const outsideRoot = join(root, 'outside');
    mkdirSync(projectsRoot);
    mkdirSync(outsideRoot);

    const persianFolder = join(projectsRoot, 'پروژهٔ_می‌خواهم-abc123.joyproj');
    mkdirSync(persianFolder);
    expect(
      validateProjectFolderBoundaryPath(persianFolder, projectsRoot, {
        requireExists: true,
        requireNoNestedSymlinks: true,
      }),
    ).toMatchObject({ ok: true, value: { canonicalPath: persianFolder } });

    const invalidCases = [
      `${projectsRoot}\\..\\outside\\evil.joyproj`,
      `${projectsRoot}\\..\\projects\\sneaky.joyproj`,
      `${projectsRoot}/../projects/sneaky.joyproj`,
      'relative.joyproj',
      'C:drive-relative.joyproj',
      '\\root-relative.joyproj',
      projectsRoot,
      join(projectsRoot, 'CON.joyproj'),
      join(projectsRoot, 'nul.joyproj'),
      join(projectsRoot, 'COM1.joyproj'),
      join(projectsRoot, 'LPT9.joyproj'),
      join(projectsRoot, 'trailing-space.joyproj '),
      join(projectsRoot, 'trailing-dot.joyproj.'),
      join(projectsRoot, 'bad\0null.joyproj'),
      join(outsideRoot, 'outside.joyproj'),
    ];
    for (const candidate of invalidCases) {
      expect(validateProjectFolderBoundaryPath(candidate, projectsRoot).ok, candidate).toBe(false);
    }

    const junctionAlias = join(projectsRoot, 'junction.joyproj');
    symlinkSync(outsideRoot, junctionAlias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(validateProjectFolderBoundaryPath(junctionAlias, projectsRoot).ok).toBe(false);
    expect(
      validateProjectFolderBoundaryPath(join(junctionAlias, 'inner.joyproj'), projectsRoot).ok,
    ).toBe(false);

    const nestedLinkFolder = join(projectsRoot, 'nested.joyproj');
    mkdirSync(join(nestedLinkFolder, 'assets'), { recursive: true });
    symlinkSync(
      outsideRoot,
      join(nestedLinkFolder, 'assets', 'escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    expect(assertCanonicalSubtreeSafe(nestedLinkFolder).ok).toBe(false);
    expect(
      validateProjectFolderBoundaryPath(nestedLinkFolder, projectsRoot, {
        requireExists: true,
        requireNoNestedSymlinks: true,
      }).ok,
    ).toBe(false);
  });

  it('atomically renames a Persian/Unicode project folder, preserves UUID/history/media SHA-256, and rolls back on catalog failure', async () => {
    const root = makeTempDir();
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot);
    const catalogPath = join(root, 'catalog.sqlite');
    const fixture = await seedFolderProjectFixture({
      root,
      projectsRoot,
      catalogPath,
      projectId: 'proj-rename-persian-1',
      title: 'پروژهٔ_اولیه',
    });

    // Make one additional revision so history depth > 1 is preserved across rename.
    const opened = await openProjectFolder(fixture.folder, fixture.projectId, 'write');
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.message);
    let secondRevision = '';
    try {
      const updated = await withProjectFolderOperation(
        opened.value,
        fixture.projectId,
        true,
        (db) => {
          const current = readSavedProjectHeadFromDatabase(db, fixture.projectId)!;
          const headStore = new SqliteProjectHeadStore({ database: db });
          try {
            return headStore.commitWithUndo({
              projectId: fixture.projectId,
              requestKey: 'second-edit',
              expectedRevision: current.revision,
              policyDigest: 'test',
              operationDigest: 'second-edit',
              bundle: {
                ...current.bundle,
                visual: { ...current.bundle.visual, title: 'پروژهٔ_دوم' },
              },
            });
          } finally {
            headStore.close();
          }
        },
      );
      if (!updated.ok) throw new Error(updated.message);
      secondRevision = updated.value.resultingRevision;
    } finally {
      await opened.value.close();
    }

    const newTitle = 'تدوین_نهایی_می‌خواهم';
    const renamed = await renameProjectFolder({
      projectsRoot,
      sourceFolder: fixture.folder,
      newTitle,
      catalogPath,
    });
    expect(renamed.ok).toBe(true);
    if (!renamed.ok) throw new Error(renamed.message);

    expect(renamed.value.projectId).toBe(fixture.projectId);
    expect(renamed.value.title).toBe(newTitle);
    expect(renamed.value.assetSha256s).toEqual([fixture.mediaSha]);
    expect(existsSync(fixture.folder)).toBe(false);
    expect(existsSync(renamed.value.folder)).toBe(true);
    expect(renamed.value.folder).toContain('تدوین_نهایی_می‌خواهم');

    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      const record = catalog.get(fixture.projectId);
      expect(record?.root).toBe(renamed.value.folder);
      expect(catalog.projectDisposition(fixture.projectId).kind).toBe('bound');
    } finally {
      catalog.close();
    }

    const verifyRenamed = await openProjectFolder(
      renamed.value.folder,
      fixture.projectId,
      'read-only',
    );
    expect(verifyRenamed.ok).toBe(true);
    if (!verifyRenamed.ok) throw new Error(verifyRenamed.message);
    try {
      const headRes = await withProjectFolderOperation(
        verifyRenamed.value,
        fixture.projectId,
        false,
        (db) => ({
          head: readSavedProjectHeadFromDatabase(db, fixture.projectId)!,
          undoCount: (
            db.prepare('SELECT COUNT(*) AS c FROM project_head_undo').get() as { c: number }
          ).c,
          receiptCount: (
            db.prepare('SELECT COUNT(*) AS c FROM project_head_receipts').get() as { c: number }
          ).c,
        }),
      );
      expect(headRes.ok).toBe(true);
      if (headRes.ok) {
        expect(headRes.value.head.bundle.visual.title).toBe(newTitle);
        expect(headRes.value.head.bundle.visual.id).toBe(fixture.projectId);
        expect(headRes.value.undoCount).toBe(1);
        expect(headRes.value.receiptCount).toBeGreaterThanOrEqual(3);
        expect(headRes.value.head.revision).not.toBe(secondRevision);
      }
    } finally {
      await verifyRenamed.value.close();
    }

    // Verify rollback when catalog relocation fails (simulate conflicting catalog entry).
    const conflictCatalogPath = join(root, 'conflict-catalog.sqlite');
    const conflictCatalog = new SqliteProjectFolderCatalog(conflictCatalogPath);
    conflictCatalog.close();
    const beforeRollbackInventory = directoryInventory(renamed.value.folder);
    const failedRename = await renameProjectFolder({
      projectsRoot,
      sourceFolder: renamed.value.folder,
      newTitle: 'Should Rollback',
      catalogPath: conflictCatalogPath,
      requireCatalogEntry: true,
    });
    expect(failedRename.ok).toBe(false);
    expect(existsSync(renamed.value.folder)).toBe(true);
    expect(directoryInventory(renamed.value.folder)).toEqual(beforeRollbackInventory);

    // Force a mid-relocate conflict (catalog bound to a mismatched root) so move rolls back after DB rename.
    const brokenCatalog = new SqliteProjectFolderCatalog(catalogPath);
    brokenCatalog.unregister(fixture.projectId);
    brokenCatalog.register({
      projectId: fixture.projectId,
      root: join(projectsRoot, 'stale-wrong.joyproj'),
      binding: renamed.value.binding,
    });
    brokenCatalog.close();
    const rollbackConflict = await renameProjectFolder({
      projectsRoot,
      sourceFolder: renamed.value.folder,
      newTitle: 'Should Not Persist',
      catalogPath,
    });
    expect(rollbackConflict.ok).toBe(false);
    expect(existsSync(renamed.value.folder)).toBe(true);
    expect(
      existsSync(join(projectsRoot, projectFolderName('Should Not Persist', fixture.projectId))),
    ).toBe(false);
    expect(directoryInventory(renamed.value.folder)).toEqual(beforeRollbackInventory);

    // Busy WAL checkpoint failure must leave sourceCanonical/project.sqlite 100% untouched.
    const sourceDbPath = join(renamed.value.folder, 'project.sqlite');
    const readerDb = new DatabaseSync(sourceDbPath);
    const writerDb = new DatabaseSync(sourceDbPath);
    try {
      readerDb.exec('PRAGMA journal_mode = WAL; BEGIN; SELECT count(*) FROM sqlite_schema;');
      writerDb.exec(
        'PRAGMA wal_autocheckpoint = 0; CREATE TABLE IF NOT EXISTS busy_pin (v INTEGER); INSERT INTO busy_pin VALUES (1);',
      );
      const sqliteBytesBeforeBusy = createHash('sha256')
        .update(readFileSync(sourceDbPath))
        .digest('hex');
      const busyRename = await renameProjectFolder({
        projectsRoot,
        sourceFolder: renamed.value.folder,
        newTitle: 'Busy Should Not Mutate',
        catalogPath,
      });
      expect(busyRename.ok).toBe(false);
      if (!busyRename.ok) {
        expect(busyRename.code).toBe('busy');
      }
      expect(existsSync(renamed.value.folder)).toBe(true);
      expect(
        existsSync(
          join(projectsRoot, projectFolderName('Busy Should Not Mutate', fixture.projectId)),
        ),
      ).toBe(false);
      expect(createHash('sha256').update(readFileSync(sourceDbPath)).digest('hex')).toBe(
        sqliteBytesBeforeBusy,
      );
    } finally {
      readerDb.exec('ROLLBACK;');
      readerDb.close();
      writerDb.close();
    }
    const checkDb = new DatabaseSync(sourceDbPath, { readOnly: true });
    try {
      const profile = checkDb
        .prepare('SELECT display_name FROM joy_folder_profile WHERE project_id = ?')
        .get(fixture.projectId) as { readonly display_name?: string } | undefined;
      expect(profile?.display_name).not.toBe('Busy Should Not Mutate');
    } finally {
      checkDb.close();
    }
  });

  it('atomically moves across roots with EXDEV copy+verify+swap fallback and refuses move-into-self/descendant', async () => {
    const root = makeTempDir();
    const sourceRoot = join(root, 'source-root');
    const targetRoot = join(root, 'target-root');
    mkdirSync(sourceRoot);
    mkdirSync(targetRoot);
    const catalogPath = join(root, 'catalog.sqlite');
    const fixture = await seedFolderProjectFixture({
      root,
      projectsRoot: sourceRoot,
      catalogPath,
      projectId: 'proj-move-exdev-1',
      title: 'Move Me',
    });

    // Moving a root into itself or a child of source must be refused before any I/O.
    const intoSelf = await moveProjectFolder({
      sourceProjectsRoot: sourceRoot,
      targetProjectsRoot: fixture.folder,
      sourceFolder: fixture.folder,
      catalogPath,
    });
    expect(intoSelf.ok).toBe(false);

    // Simulate EXDEV cross-device rename failure.
    const moved = await moveProjectFolder({
      sourceProjectsRoot: sourceRoot,
      targetProjectsRoot: targetRoot,
      sourceFolder: fixture.folder,
      catalogPath,
      renameDirectory: () => {
        const err = new Error('EXDEV') as NodeJS.ErrnoException;
        err.code = 'EXDEV';
        throw err;
      },
    });
    expect(moved.ok).toBe(true);
    if (!moved.ok) throw new Error(moved.message);
    expect(moved.value.usedCrossDeviceFallback).toBe(true);
    expect(moved.value.projectId).toBe(fixture.projectId);
    expect(moved.value.assetSha256s).toEqual([fixture.mediaSha]);
    expect(existsSync(fixture.folder)).toBe(false);
    expect(existsSync(moved.value.folder)).toBe(true);

    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catalog.get(fixture.projectId)?.root).toBe(moved.value.folder);
    } finally {
      catalog.close();
    }

    const reopened = await openProjectFolder(moved.value.folder, fixture.projectId, 'read-only');
    expect(reopened.ok).toBe(true);
    if (reopened.ok) await reopened.value.close();
  });

  it('duplicates a closed project folder to a new UUID while preserving unknown JSON fields, media hashes, and byte-identical source', async () => {
    const root = makeTempDir();
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot);
    const catalogPath = join(root, 'catalog.sqlite');
    const fixture = await seedFolderProjectFixture({
      root,
      projectsRoot,
      catalogPath,
      projectId: 'proj-dup-src-1',
      title: 'اصلی_می‌خواهم',
      unknownField: 'keep-me-verbatim',
    });

    const sourceInventoryBefore = directoryInventory(fixture.folder);

    const sameUuid = await duplicateProjectFolder({
      sourceProjectsRoot: projectsRoot,
      sourceFolder: fixture.folder,
      newTitle: 'کپی جدید',
      newProjectId: fixture.projectId,
      catalogPath,
    });
    expect(sameUuid.ok).toBe(false);

    const dup = await duplicateProjectFolder({
      sourceProjectsRoot: projectsRoot,
      sourceFolder: fixture.folder,
      newTitle: 'کپی جدید فارسی',
      catalogPath,
    });
    expect(dup.ok).toBe(true);
    if (!dup.ok) throw new Error(dup.message);
    expect(dup.value.projectId).not.toBe(fixture.projectId);
    expect(dup.value.assetSha256s).toEqual([fixture.mediaSha]);
    expect(directoryInventory(fixture.folder)).toEqual(sourceInventoryBefore);
    expect(sha(readFileSync(join(dup.value.folder, 'assets', `${fixture.mediaSha}.bin`)))).toBe(
      fixture.mediaSha,
    );

    const reopenedDup = await openProjectFolder(dup.value.folder, dup.value.projectId, 'read-only');
    expect(reopenedDup.ok).toBe(true);
    if (!reopenedDup.ok) throw new Error(reopenedDup.message);
    try {
      const headRes = await withProjectFolderOperation(
        reopenedDup.value,
        dup.value.projectId,
        false,
        (db) => readSavedProjectHeadFromDatabase(db, dup.value.projectId),
      );
      expect(headRes.ok).toBe(true);
      if (headRes.ok && headRes.value) {
        const bundle = headRes.value.bundle as unknown as Record<string, unknown>;
        expect(headRes.value.bundle.timeline.id).toBe(dup.value.projectId);
        expect(headRes.value.bundle.visual.id).toBe(dup.value.projectId);
        expect(headRes.value.bundle.visual.title).toBe('کپی جدید فارسی');
        expect(headRes.value.bundle.lookInstances.id).toBe(dup.value.projectId);
        expect(bundle['customBundleTag']).toBe('keep-me-verbatim');
        expect((bundle['timeline'] as Record<string, unknown>)['customTimelineMeta']).toBe(
          'keep-me-verbatim',
        );
        expect((bundle['visual'] as Record<string, unknown>)['customPreservedField']).toEqual({
          nested: 'keep-me-verbatim',
          count: 42,
        });
      }
    } finally {
      await reopenedDup.value.close();
    }

    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(
        catalog
          .list()
          .map((r) => r.projectId)
          .sort(),
      ).toEqual([fixture.projectId, dup.value.projectId].sort());
    } finally {
      catalog.close();
    }
  });

  it('preserves catalog database file-identity binding (ino/birthtimeNs) across rename rollback so reopen and head commit+undo succeed', async () => {
    const root = makeTempDir();
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot);
    const catalogPath = join(root, 'catalog.sqlite');
    const fixture = await seedFolderProjectFixture({
      root,
      projectsRoot,
      catalogPath,
      projectId: 'proj-rollback-bind-1',
      title: 'Before Fail',
    });

    // Inject catalog conflict on target folder path so renameProjectFolder commits temp DB then hits catalog.relocate failure & rolls back.
    const conflictingTarget = join(
      projectsRoot,
      projectFolderName('After Fail', fixture.projectId),
    );
    const cat = new SqliteProjectFolderCatalog(catalogPath);
    let bindingBefore;
    try {
      bindingBefore = cat.get(fixture.projectId)!.binding!;
      cat.register({
        projectId: 'other-occupier',
        root: conflictingTarget,
        binding: bindingBefore,
      });
    } finally {
      cat.close();
    }

    const dbStatBefore = lstatSync(join(fixture.folder, 'project.sqlite'), { bigint: true });
    const failedRename = await renameProjectFolder({
      projectsRoot,
      sourceFolder: fixture.folder,
      newTitle: 'After Fail',
      expectedProjectId: fixture.projectId,
      catalogPath,
    });
    expect(failedRename.ok).toBe(false);
    if (!failedRename.ok) expect(failedRename.code).toBe('changed');
    const dbStatAfter = lstatSync(join(fixture.folder, 'project.sqlite'), { bigint: true });
    expect(dbStatAfter.ino).toBe(dbStatBefore.ino);
    expect(dbStatAfter.birthtimeNs).toBe(dbStatBefore.birthtimeNs);

    const reopened = await openProjectFolder(
      fixture.folder,
      fixture.projectId,
      'write',
      undefined,
      bindingBefore,
    );
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) throw new Error(reopened.message);
    try {
      const commitRes = await withProjectFolderOperation(
        reopened.value,
        fixture.projectId,
        true,
        (db) => {
          const current = readSavedProjectHeadFromDatabase(db, fixture.projectId)!;
          expect(current.revision).toBe(fixture.revision);
          expect(current.bundle.visual.title).toBe('Before Fail');
          const headStore = new SqliteProjectHeadStore({ database: db });
          const receipt = headStore.commitWithUndo({
            projectId: fixture.projectId,
            requestKey: `post-rollback-${randomUUID()}`,
            expectedRevision: current.revision,
            policyDigest: 'rollback-test',
            operationDigest: 'rollback-test',
            bundle: {
              ...current.bundle,
              visual: { ...current.bundle.visual, title: 'After Rollback Edit' },
            },
          });
          headStore.close();
          return receipt.resultingRevision;
        },
      );
      expect(commitRes.ok).toBe(true);
    } finally {
      await reopened.value.close();
    }
  });

  it('rewrites EVERY schema-owned projectId slot (compositions, assets, caption transcriptSource, graph, artifacts, saved_versions) and strips migration/session tables on duplicate', async () => {
    const root = makeTempDir();
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot);
    const catalogPath = join(root, 'catalog.sqlite');
    const srcId = '11111111-1111-4111-8111-111111111111';
    const fixture = await seedFolderProjectFixture({
      root,
      projectsRoot,
      catalogPath,
      projectId: srcId,
      title: 'Rich Duplicate Source',
    });

    // Inject nested schema-owned projectId fields + saved_versions + joy_folder_migration + joy_code_session_projects
    const richOpen = await openProjectFolder(fixture.folder, srcId, 'write');
    expect(richOpen.ok).toBe(true);
    if (!richOpen.ok) throw new Error(richOpen.message);
    try {
      await withProjectFolderOperation(richOpen.value, srcId, true, (db) => {
        const head = readSavedProjectHeadFromDatabase(db, srcId)!;
        const richBundle: Record<string, unknown> = {
          ...(head.bundle as unknown as Record<string, unknown>),
          projectId: srcId,
          timeline: {
            ...head.bundle.timeline,
            projectId: srcId,
            compositions: Object.fromEntries(
              Object.entries(head.bundle.timeline.compositions).map(([cid, comp]) => [
                cid,
                { ...comp, projectId: srcId },
              ]),
            ),
          },
          visual: {
            ...head.bundle.visual,
            projectId: srcId,
            compositions: Object.fromEntries(
              Object.entries(head.bundle.visual.compositions).map(([cid, comp]) => [
                cid,
                { ...comp, projectId: srcId },
              ]),
            ),
            assets: {
              'clip-video': {
                ...head.bundle.visual.assets['clip-video']!,
                projectId: srcId,
              },
            },
            captionDocuments: {
              'cap-1': {
                id: 'cap-1',
                projectId: srcId,
                language: 'fa-IR',
                direction: 'rtl',
                speakers: [{ id: 'spk-1', name: 'گوینده' }],
                words: { w1: { id: 'w1', text: 'سلام', startUs: 0, endUs: 500_000 } },
                segments: [{ id: 'seg-1', startUs: 0, endUs: 500_000, wordIds: ['w1'] }],
                transcriptSource: {
                  version: 1,
                  sourceBytes: 'unverified',
                  projectId: srcId,
                  editorProjectId: srcId,
                  timelineProjectId: srcId,
                  visualProjectId: srcId,
                  controlPlaneProjectId: srcId,
                  compositionId: 'root',
                  documentId: 'cap-1',
                  media: {
                    trackId: 'v-track',
                    clip: {
                      id: 'v1',
                      kind: 'video',
                      assetId: 'clip-video',
                      startUs: 0,
                      durationUs: 500_000,
                      sourceInUs: 0,
                    },
                    sourceEndUs: 500_000,
                    asset: {
                      id: 'clip-video',
                      kind: 'video',
                      sha256: fixture.mediaSha,
                      bytes: fixture.mediaBytes.byteLength,
                    },
                  },
                  caption: {
                    visualTrackId: 'caption-track',
                    timelineTrackId: 'track-0',
                    visualClip: {
                      id: 'c1',
                      kind: 'caption',
                      captionDocumentId: 'cap-1',
                      startUs: 0,
                      durationUs: 500_000,
                    },
                    timelineClip: {
                      id: 'c1',
                      kind: 'video',
                      assetId: 'joy-caption-layer',
                      startUs: 0,
                      durationUs: 500_000,
                      sourceInUs: 0,
                    },
                  },
                  language: 'fa-IR',
                  speakers: [{ id: 'spk-1', name: 'گوینده' }],
                  sourceWords: { w1: { id: 'w1', text: 'سلام', startUs: 0, endUs: 500_000 } },
                  placedWords: { w1: { id: 'w1', text: 'سلام', startUs: 0, endUs: 500_000 } },
                  placedSegments: [{ id: 'seg-1', startUs: 0, endUs: 500_000, wordIds: ['w1'] }],
                },
              },
            },
          },
          lookInstances: {
            ...head.bundle.lookInstances,
            projectId: srcId,
          },
          graph: {
            schemaVersion: 1,
            projectId: srcId,
            nodes: [
              {
                id: 'trim-a',
                projectId: srcId,
                type: 'transform.trim',
                schemaVersion: 1,
                label: 'Trim',
                inputs: [],
                outputs: [],
                config: {},
                executionPolicy: { requiredCapabilities: [], requiresApproval: false },
              },
            ],
            edges: [],
            groups: [{ id: 'g1', label: 'Grp', nodeIds: ['trim-a'], projectId: srcId }],
          },
          artifacts: {
            projectId: srcId,
            artifacts: {
              a1: {
                id: 'a1',
                kind: 'script',
                schemaVersion: 1,
                revision: 1,
                label: 'Art',
                contentRef: { type: 'inline', value: 'x' },
                binding: { type: 'none' },
                provenance: {
                  sourceArtifactIds: [],
                  inputHashes: [],
                  createdBy: { type: 'human', id: 'u1' },
                  projectId: srcId,
                },
                createdAt: '2026-12-09T00:00:00.000Z',
                updatedAt: '2026-12-09T00:00:00.000Z',
                projectId: srcId,
              },
            },
            versions: {
              a1: [
                {
                  id: 'av1',
                  artifactId: 'a1',
                  revision: 1,
                  contentRef: { type: 'inline', value: 'x' },
                  provenance: {
                    sourceArtifactIds: [],
                    inputHashes: [],
                    createdBy: { type: 'human', id: 'u1' },
                    projectId: srcId,
                  },
                  createdAt: '2026-12-09T00:00:00.000Z',
                  projectId: srcId,
                },
              ],
            },
          },
          customNestedExt: {
            keepSourceReferenceLiteral: 'do-not-corrupt-unknown',
            nested: { flag: true },
          },
        };
        const headStore = new SqliteProjectHeadStore({ database: db });
        headStore.commitWithUndo({
          projectId: srcId,
          requestKey: 'seed-rich-bundle',
          expectedRevision: head.revision,
          policyDigest: 'rich',
          operationDigest: 'rich',
          bundle: richBundle as unknown as ProjectDocumentBundle,
        });
        headStore.close();

        const verJson = JSON.stringify(richBundle);
        const verSha = createHash('sha256').update(verJson, 'utf8').digest('hex');
        db.exec(`
          CREATE TABLE IF NOT EXISTS joy_saved_versions (
            version_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, sequence_number INTEGER NOT NULL,
            source_revision TEXT NOT NULL, label TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
            kind TEXT NOT NULL DEFAULT 'manual', created_at TEXT NOT NULL, snapshot_sha256 TEXT NOT NULL,
            bundle_json TEXT NOT NULL, preview_relative_path TEXT, preview_sha256 TEXT NOT NULL,
            preview_bytes INTEGER, preview_mime_type TEXT
          );
          CREATE TABLE IF NOT EXISTS joy_folder_migration (operation_id TEXT PRIMARY KEY, project_id TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS joy_code_session_projects (session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL);
        `);
        db.prepare(
          'INSERT INTO joy_saved_versions VALUES (?, ?, 1, ?, ?, 0, ?, ?, ?, ?, NULL, ?, NULL, NULL)',
        ).run(
          'ver-1',
          srcId,
          'rev-1',
          'Snap 1',
          'manual',
          '2026-12-09T00:00:00.000Z',
          verSha,
          verJson,
          verSha,
        );
        db.prepare('INSERT INTO joy_folder_migration VALUES (?, ?)').run('op-1', srcId);
        db.prepare('INSERT INTO joy_code_session_projects VALUES (?, ?)').run('sess-1', srcId);
      });
    } finally {
      await richOpen.value.close();
    }

    const dup = await duplicateProjectFolder({
      sourceProjectsRoot: projectsRoot,
      sourceFolder: fixture.folder,
      newTitle: 'Rich Duplicated',
      catalogPath,
    });
    expect(dup.ok).toBe(true);
    if (!dup.ok) throw new Error(dup.message);
    const dstId = dup.value.projectId;

    const reopenedDup = await openProjectFolder(dup.value.folder, dstId, 'read-only');
    expect(reopenedDup.ok).toBe(true);
    if (!reopenedDup.ok) throw new Error(reopenedDup.message);
    try {
      const checkRes = await withProjectFolderOperation(reopenedDup.value, dstId, false, (db) => {
        const dupHead = readSavedProjectHeadFromDatabase(db, dstId)!;
        expect(verifyCanonicalProjectIdPositions(dupHead.bundle, dstId)).toEqual({
          ok: true,
          value: true,
        });
        expect((dupHead.bundle as unknown as Record<string, unknown>)['customNestedExt']).toEqual({
          keepSourceReferenceLiteral: 'do-not-corrupt-unknown',
          nested: { flag: true },
        });
        expect(dupHead.bundle.visual.assets['clip-video']?.id).toBe('clip-video');

        const verRow = db
          .prepare(
            'SELECT project_id, snapshot_sha256, preview_sha256, bundle_json FROM joy_saved_versions WHERE version_id = ?',
          )
          .get('ver-1') as {
          readonly project_id: string;
          readonly snapshot_sha256: string;
          readonly preview_sha256: string;
          readonly bundle_json: string;
        };
        expect(verRow.project_id).toBe(dstId);
        expect(verRow.snapshot_sha256).toBe(
          createHash('sha256').update(verRow.bundle_json, 'utf8').digest('hex'),
        );
        expect(verRow.preview_sha256).toBe(verRow.snapshot_sha256);
        expect(
          verifyCanonicalProjectIdPositions(
            JSON.parse(verRow.bundle_json) as ProjectDocumentBundle,
            dstId,
          ),
        ).toEqual({
          ok: true,
          value: true,
        });

        expect(db.prepare('SELECT COUNT(*) AS c FROM joy_folder_migration').get()).toEqual({
          c: 0,
        });
        expect(db.prepare('SELECT COUNT(*) AS c FROM joy_code_session_projects').get()).toEqual({
          c: 0,
        });
      });
      expect(checkRes.ok).toBe(true);
    } finally {
      await reopenedDup.value.close();
    }
  });

  it('fails closed with busy when a WAL reader prevents checkpoint before rename and never unlinks -wal', async () => {
    const base = makeTempDir('joy-wal-busy-');
    const projectsRoot = join(base, 'projects');
    const catalogPath = join(base, 'catalog.sqlite');
    mkdirSync(projectsRoot);
    const seeded = await seedFolderProjectFixture({
      root: base,
      projectsRoot,
      catalogPath,
      projectId: 'proj-wal-busy',
      title: 'Busy Rename',
    });

    const dbPath = join(seeded.folder, 'project.sqlite');
    const writer = new DatabaseSync(dbPath);
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      writer.exec('PRAGMA journal_mode = WAL');
      reader.exec('BEGIN');
      reader.prepare('SELECT 1').get();
      writer.exec(
        'CREATE TABLE IF NOT EXISTS joy_busy_probe (id INTEGER PRIMARY KEY); INSERT INTO joy_busy_probe (id) VALUES (1);',
      );
      expect(existsSync(`${dbPath}-wal`)).toBe(true);

      const renamed = await renameProjectFolder({
        projectsRoot,
        sourceFolder: seeded.folder,
        newTitle: 'Should Fail Busy',
        catalogPath,
      });
      expect(renamed.ok).toBe(false);
      if (!renamed.ok) expect(renamed.code).toBe('busy');
      // Uncheckpointed WAL sidecar must remain intact on disk.
      expect(existsSync(`${dbPath}-wal`)).toBe(true);
    } finally {
      reader.close();
      writer.close();
    }
  });

  it('compares canonical real paths case-insensitively on win32 and rejects symlinks', () => {
    const base = makeTempDir('joy-real-path-');
    const realDir = join(base, 'RealFolder');
    mkdirSync(realDir);
    expect(resolveNonSymlinkRealPath(realDir)).toBe(realDir);
    if (process.platform === 'win32') {
      expect(sameCanonicalRealPath(realDir.toLowerCase(), realDir.toUpperCase())).toBe(true);
      expect(resolveNonSymlinkRealPath(realDir.toLowerCase()).toLowerCase()).toBe(
        realDir.toLowerCase(),
      );
    } else {
      expect(sameCanonicalRealPath(realDir, realDir)).toBe(true);
    }
    const linkDir = join(base, 'LinkedFolder');
    try {
      symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      expect(() => resolveNonSymlinkRealPath(linkDir)).toThrow();
    } catch {
      // Skip symlink assertion if environment forbids creating symlinks/junctions.
    }
  });
});
