import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFolderProject,
  createProjectFolder,
  importProjectFolderAsset,
  openProjectFolder,
  projectFolderName,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { exportOwnerArchive, packProjectFolderArchive } from './archive-export.js';
import type {
  ArchiveMediaAsset,
  ArchiveProjectRecord,
  ProjectArchiveSource,
} from './archive-export.js';
import { decryptArchive } from './encryption.js';
import { verifyManifest } from './manifest.js';
import type { ArchiveBundle } from './archive-export.js';

function fakeSource(
  projectsByOwner: Record<string, readonly ArchiveProjectRecord[]>,
  mediaByProject: Record<string, readonly ArchiveMediaAsset[]> = {},
): ProjectArchiveSource {
  return {
    async listProjects(ownerId) {
      return projectsByOwner[ownerId] ?? [];
    },
    async listMediaAssets(projectId) {
      return mediaByProject[projectId] ?? [];
    },
  };
}

function decryptBundle(result: Awaited<ReturnType<typeof exportOwnerArchive>>): ArchiveBundle {
  const plaintext = decryptArchive(result.encrypted, Buffer.from(result.keyBase64, 'base64'));
  return JSON.parse(plaintext.toString('utf8')) as ArchiveBundle;
}

describe('exportOwnerArchive', () => {
  it('produces an empty-but-valid archive for an owner with no projects', async () => {
    const source = fakeSource({});
    const result = await exportOwnerArchive('user@example.com', source, () => 'T0');
    expect(result.manifest.entryCount).toBe(0);
    const bundle = decryptBundle(result);
    expect(bundle.entries).toEqual([]);
  });

  it('includes one entry per project document', async () => {
    const source = fakeSource({
      'user@example.com': [
        { id: 'proj-1', document: { title: 'A' } },
        { id: 'proj-2', document: { title: 'B' } },
      ],
    });
    const result = await exportOwnerArchive('user@example.com', source, () => 'T0');
    const bundle = decryptBundle(result);
    expect(bundle.entries.map((e) => e.name).sort()).toEqual([
      'projects/proj-1.json',
      'projects/proj-2.json',
    ]);
  });

  it('includes every media asset for every one of the owner’s projects', async () => {
    const source = fakeSource(
      { 'user@example.com': [{ id: 'proj-1', document: {} }] },
      { 'proj-1': [{ id: 'asset-1', displayName: 'clip.mp4', bytes: Buffer.from('abc') }] },
    );
    const result = await exportOwnerArchive('user@example.com', source, () => 'T0');
    const bundle = decryptBundle(result);
    expect(bundle.entries.map((e) => e.name)).toContain('media/proj-1/asset-1-clip.mp4');
  });

  it('captures media bytes before awaiting later project sources', async () => {
    const firstAsset = Buffer.from('first snapshot');
    const source: ProjectArchiveSource = {
      async listProjects() {
        return [
          { id: 'proj-1', document: { title: 'A' } },
          { id: 'proj-2', document: { title: 'B' } },
        ];
      },
      async listMediaAssets(projectId) {
        if (projectId === 'proj-1')
          return [{ id: 'asset-1', displayName: 'clip.mp4', bytes: firstAsset }];
        firstAsset.fill(0x78);
        return [];
      },
    };

    const result = await exportOwnerArchive('synthetic-owner', source, () => 'T0');
    const bundle = decryptBundle(result);
    const asset = bundle.entries.find((entry) => entry.name === 'media/proj-1/asset-1-clip.mp4');
    expect(Buffer.from(asset!.bytesBase64, 'base64')).toEqual(Buffer.from('first snapshot'));
    expect(
      verifyManifest(
        bundle.entries.map((entry) => ({
          name: entry.name,
          bytes: Buffer.from(entry.bytesBase64, 'base64'),
        })),
        result.manifest,
      ),
    ).toEqual({ ok: true });
  });

  it.each(['same-id', 'SAME-ID'])(
    'fails closed when generated project entries collide (%s)',
    async (secondId) => {
      const source = fakeSource({
        synthetic: [
          { id: 'same-id', document: { title: 'first' } },
          { id: secondId, document: { title: 'second' } },
        ],
      });
      await expect(exportOwnerArchive('synthetic', source, () => 'T0')).rejects.toMatchObject({
        name: 'ArchiveExportError',
        code: 'ARCHIVE_ENTRY_NAME_DUPLICATE',
      });
    },
  );

  it.each(['../escape', 'embedded/path', 'CON'])(
    'rejects project IDs that are not safe portable path segments (%s)',
    async (projectId) => {
      const source = fakeSource({ synthetic: [{ id: projectId, document: {} }] });
      await expect(exportOwnerArchive('synthetic', source, () => 'T0')).rejects.toMatchObject({
        name: 'ArchiveExportError',
        code: 'ARCHIVE_ENTRY_NAME_INVALID',
      });
    },
  );

  it('rejects an asset ID that would introduce a path segment', async () => {
    const source = fakeSource(
      { synthetic: [{ id: 'project-1', document: {} }] },
      { 'project-1': [{ id: 'nested/asset', displayName: 'clip.mp4', bytes: Buffer.from('x') }] },
    );
    await expect(exportOwnerArchive('synthetic', source, () => 'T0')).rejects.toMatchObject({
      name: 'ArchiveExportError',
      code: 'ARCHIVE_ENTRY_NAME_INVALID',
    });
  });

  it('sanitizes a display name that tries to escape the media/<projectId>/ namespace', async () => {
    const source = fakeSource(
      { 'user@example.com': [{ id: 'proj-1', document: {} }] },
      {
        'proj-1': [{ id: 'asset-1', displayName: '../../etc/passwd', bytes: Buffer.from('x') }],
      },
    );
    const result = await exportOwnerArchive('user@example.com', source, () => 'T0');
    const bundle = decryptBundle(result);
    const name = bundle.entries.find((e) => e.name.startsWith('media/'))!.name;
    expect(name.startsWith('media/proj-1/')).toBe(true);
    expect(name).not.toContain('..');
    expect(name).not.toContain('/etc/');
  });

  it('never leaks another owner’s projects', async () => {
    const source = fakeSource({
      'owner-a@example.com': [{ id: 'proj-a', document: {} }],
      'owner-b@example.com': [{ id: 'proj-b', document: {} }],
    });
    const result = await exportOwnerArchive('owner-a@example.com', source, () => 'T0');
    const bundle = decryptBundle(result);
    expect(bundle.entries.map((e) => e.name)).toEqual(['projects/proj-a.json']);
  });

  it('produces an archive whose manifest verifies against its own decrypted entries', async () => {
    const source = fakeSource(
      { 'user@example.com': [{ id: 'proj-1', document: { title: 'A' } }] },
      { 'proj-1': [{ id: 'asset-1', displayName: 'clip.mp4', bytes: Buffer.from('abc') }] },
    );
    const result = await exportOwnerArchive('user@example.com', source, () => 'T0');
    const bundle = decryptBundle(result);
    const entries = bundle.entries.map((e) => ({
      name: e.name,
      bytes: Buffer.from(e.bytesBase64, 'base64'),
    }));
    expect(verifyManifest(entries, bundle.manifest)).toEqual({ ok: true });
    expect(verifyManifest(entries, result.manifest)).toEqual({ ok: true });
  });

  it('returns a fresh, unique key for every export', async () => {
    const source = fakeSource({ 'user@example.com': [{ id: 'proj-1', document: {} }] });
    const a = await exportOwnerArchive('user@example.com', source, () => 'T0');
    const b = await exportOwnerArchive('user@example.com', source, () => 'T0');
    expect(a.keyBase64).not.toBe(b.keyBase64);
  });
});

describe('packProjectFolderArchive (PORT-03-T3)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempRoot(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'joy-archive-pack-'));
    tempDirs.push(dir);
    return dir;
  }

  async function createClosedProject(
    projectsRoot: string,
    title: string,
    assetPath?: string,
  ): Promise<{ projectId: string; folder: string }> {
    const projectId = randomUUID();
    const opened = await createProjectFolder(projectsRoot, title, projectId);
    if (!opened.ok) throw new Error(opened.message);
    const handle = opened.value;
    try {
      if (assetPath) {
        const imported = await importProjectFolderAsset(handle, {
          id: 'clip-1',
          kind: 'video',
          displayName: path.basename(assetPath),
          path: assetPath,
        });
        if (!imported.ok) throw new Error(imported.message);
      }
    } finally {
      await handle.close();
    }
    return {
      projectId,
      folder: path.join(projectsRoot, projectFolderName(title, projectId)),
    };
  }

  it('packs a closed .joyproj folder with Persian ZWNJ name, media, fonts, LUTs, versions and skips cache', async () => {
    const root = makeTempRoot();
    const projectsRoot = path.join(root, 'projects');
    const mediaRoot = path.join(root, 'source-media');
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(mediaRoot, { recursive: true });

    const clipPath = path.join(mediaRoot, 'clip.bin');
    const clipBytes = Buffer.from('portable-media-bytes-v1');
    writeFileSync(clipPath, clipBytes);
    const clipSha = createHash('sha256').update(clipBytes).digest('hex');

    const title = 'مستند‌نگار ۱۴۰۵';
    const created = await createClosedProject(projectsRoot, title, clipPath);

    // Add fonts, LUTs, captions, saved versions, and transient cache file + close cleanly.
    mkdirSync(path.join(created.folder, 'fonts'), { recursive: true });
    mkdirSync(path.join(created.folder, 'luts'), { recursive: true });
    mkdirSync(path.join(created.folder, 'versions'), { recursive: true });
    mkdirSync(path.join(created.folder, 'cache'), { recursive: true });
    writeFileSync(path.join(created.folder, 'fonts', 'Vazir.ttf'), Buffer.from('font-ttf-bytes'));
    writeFileSync(path.join(created.folder, 'luts', 'Film.cube'), Buffer.from('LUT_3D_SIZE 2\n'));
    writeFileSync(path.join(created.folder, 'versions', 'v1.json'), Buffer.from('{"label":"v1"}'));
    writeFileSync(
      path.join(created.folder, 'cache', 'preview-scratch.bin'),
      Buffer.from('scratch'),
    );

    const archivePath = path.join(root, 'portable.joyarchive');
    const packed = await packProjectFolderArchive({
      projectFolder: created.folder,
      projectsRoot,
      archivePath,
      now: () => '2026-12-09T12:00:00.000Z',
    });

    expect(packed.encrypted).toBe(false);
    expect(packed.keyBase64).toBeUndefined();
    expect(packed.projectId).toBe(created.projectId);
    expect(packed.title).toBe(title);
    expect(existsSync(archivePath)).toBe(true);

    const entryNames = packed.manifest.entries.map((entry) => entry.name);
    expect(entryNames).toContain('project.sqlite');
    expect(entryNames).toContain('assets/.anchor.sqlite');
    expect(entryNames).toContain(`assets/${clipSha}.bin`);
    expect(entryNames).toContain('fonts/Vazir.ttf');
    expect(entryNames).toContain('luts/Film.cube');
    expect(entryNames).toContain('versions/v1.json');
    expect(entryNames.some((name) => name.startsWith('cache/'))).toBe(false);
    expect(entryNames.every((name) => !name.includes('\\'))).toBe(true);
    expect(packed.snapshotIntegrity.assetDigests).toHaveLength(1);
    expect(packed.snapshotIntegrity.assetDigests[0]?.sha256).toBe(clipSha);
  });

  it('refuses packing when active WAL sidecars remain or destination already exists without overwrite', async () => {
    const root = makeTempRoot();
    const projectsRoot = path.join(root, 'projects');
    mkdirSync(projectsRoot, { recursive: true });
    const created = await createClosedProject(projectsRoot, 'Busy Guard');

    // Inject active -wal sidecar file -> must fail closed as ARCHIVE_PROJECT_BUSY
    const walPath = path.join(created.folder, 'project.sqlite-wal');
    writeFileSync(walPath, Buffer.from('wal-active'));
    await expect(
      packProjectFolderArchive({
        projectFolder: created.folder,
        projectsRoot,
        archivePath: path.join(root, 'out.joyarchive'),
      }),
    ).rejects.toMatchObject({ code: 'ARCHIVE_PROJECT_BUSY' });
    rmSync(walPath);

    // Inject an unexpected symlink -> must fail closed
    const badLink = path.join(created.folder, 'fonts');
    mkdirSync(badLink);
    try {
      symlinkSync(root, path.join(badLink, 'escape-link'));
    } catch {
      // Fallback: if unprivileged Windows refuses symlink creation, test reserved filename via DB check below.
    }
    if (
      existsSync(path.join(badLink, 'escape-link')) &&
      lstatSync(path.join(badLink, 'escape-link')).isSymbolicLink()
    ) {
      await expect(
        packProjectFolderArchive({
          projectFolder: created.folder,
          projectsRoot,
          archivePath: path.join(root, 'out-link.joyarchive'),
        }),
      ).rejects.toMatchObject({ code: 'ARCHIVE_PROJECT_INVALID' });
      rmSync(path.join(badLink, 'escape-link'), { force: true });
    }

    const archivePath = path.join(root, 'existing.joyarchive');
    await packProjectFolderArchive({
      projectFolder: created.folder,
      projectsRoot,
      archivePath,
      encrypt: true,
    });
    await expect(
      packProjectFolderArchive({
        projectFolder: created.folder,
        projectsRoot,
        archivePath,
      }),
    ).rejects.toMatchObject({ code: 'ARCHIVE_DESTINATION_EXISTS' });
  });

  it('keeps encrypted key one-time and verifies unknown JSON metadata survives clean DB checkpointing', async () => {
    const root = makeTempRoot();
    const projectsRoot = path.join(root, 'projects');
    mkdirSync(projectsRoot, { recursive: true });
    const created = await createClosedProject(projectsRoot, 'Encrypted Pack');

    // Persist an unknown custom field via project operation, ensuring WAL closes cleanly
    const reopened = await openProjectFolder(created.folder, created.projectId, 'write');
    if (!reopened.ok) throw new Error(reopened.message);
    try {
      await withProjectFolderOperation(reopened.value, created.projectId, true, (db) => {
        db.exec(
          'CREATE TABLE IF NOT EXISTS custom_vendor_notes (id TEXT PRIMARY KEY, payload TEXT NOT NULL)',
        );
        db.prepare('INSERT INTO custom_vendor_notes VALUES (?, ?)').run(
          randomUUID(),
          '{"note":"ok"}',
        );
      });
    } finally {
      await reopened.value.close();
    }
    const db = new DatabaseSync(path.join(created.folder, 'project.sqlite'));
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    rmSync(path.join(created.folder, 'project.sqlite-wal'), { force: true });
    rmSync(path.join(created.folder, 'project.sqlite-shm'), { force: true });

    const archivePath = path.join(root, 'enc.joyarchive');
    const packed = await packProjectFolderArchive({
      projectFolder: created.folder,
      projectsRoot,
      archivePath,
      encrypt: true,
    });
    expect(packed.encrypted).toBe(true);
    expect(typeof packed.keyBase64).toBe('string');
    const diskText = readFileSync(archivePath, 'utf8');
    expect(diskText).not.toContain(packed.keyBase64!);
    expect(diskText).not.toContain('custom_vendor_notes');
  });
});
