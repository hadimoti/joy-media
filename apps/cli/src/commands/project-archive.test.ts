import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createFolderProject,
  openProjectFolderDiscover,
  readSavedProjectHeadFromDatabase,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';

const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

describe('project archive CLI commands (PORT-03-T3)', () => {
  let root: string;
  let homeDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'joy-cli-archive-'));
    homeDir = join(root, 'env-home');
    mkdirSync(homeDir, { recursive: true });
    vi.stubEnv('USERPROFILE', homeDir);
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('APPDATA', join(homeDir, 'AppData', 'Roaming'));
    vi.stubEnv('LOCALAPPDATA', join(homeDir, 'AppData', 'Local'));
    vi.stubEnv('JOY_MEDIA_HOME', join(homeDir, '.joy-media'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function invokeCli(args: string[]): Promise<{
    readonly code: number;
    readonly stdoutText: string;
    readonly payload: Record<string, unknown>;
  }> {
    const chunks: string[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...items) => {
      chunks.push(`${items.map((item) => String(item)).join(' ')}\n`);
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const code = await runCli(args);
      const stdoutText = chunks.join('').trim();
      const payload = JSON.parse(stdoutText) as Record<string, unknown>;
      return { code, stdoutText, payload };
    } finally {
      stdout.mockRestore();
      logSpy.mockRestore();
      stderr.mockRestore();
    }
  }

  async function seedRegisteredProject(options: {
    projectsRoot: string;
    catalogPath: string;
    projectId: string;
    title: string;
    mediaBytes: Buffer;
  }) {
    const mediaSha = sha256(options.mediaBytes);
    const base = createEmptyEditorProject({
      projectId: options.projectId,
      title: options.title,
      now: '2026-12-09T11:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const bundle = {
      timeline: { ...base.timeline, customTimelineTag: 'keep-me' },
      visual: {
        ...base.visual,
        customPreservedField: { note: 'persian-metadata', version: 7 },
        assets: {
          'clip-main': {
            id: 'clip-main',
            kind: 'video' as const,
            displayName: 'نمایش.mp4',
            sha256: mediaSha,
            bytes: options.mediaBytes.byteLength,
            descriptor: { mimeType: 'video/mp4' },
          },
        },
      },
      lookInstances: emptyLookInstancesDocument(options.projectId),
    };
    const created = await createFolderProject({
      catalogPath: options.catalogPath,
      projectsRoot: options.projectsRoot,
      title: options.title,
      commit: {
        projectId: options.projectId,
        requestKey: `seed-${options.projectId}`,
        expectedRevision: null,
        policyDigest: 'cli-archive-fixture',
        operationDigest: `seed-${options.projectId}`,
        bundle: bundle as never,
      },
      originals: [{ assetId: 'clip-main', bytes: options.mediaBytes }],
    });
    if (!created.ok) throw new Error(created.message);

    const catalog = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
    let folder: string;
    try {
      folder = catalog.get(options.projectId)!.root;
    } finally {
      catalog.close();
    }

    mkdirSync(join(folder, 'fonts'), { recursive: true });
    mkdirSync(join(folder, 'luts'), { recursive: true });
    mkdirSync(join(folder, 'versions'), { recursive: true });
    writeFileSync(join(folder, 'fonts', 'Vazir.ttf'), Buffer.from('vazir-font-bytes'));
    writeFileSync(join(folder, 'luts', 'TealOrange.cube'), Buffer.from('LUT_3D_SIZE 2\n'));
    writeFileSync(join(folder, 'versions', 'v1.json'), Buffer.from('{"label":"initial"}'));

    return { folder, mediaSha, revision: created.value.revision };
  }

  it('packs encrypted archive with --key-file, inspects, refuses tampered unpack, and unpacks exact copy + remix via CLI', async () => {
    const srcRoot = join(root, 'src-projects');
    const dstRoot = join(root, 'dst-projects');
    const dstRemixRoot = join(root, 'dst-remix-projects');
    mkdirSync(srcRoot, { recursive: true });
    mkdirSync(dstRoot, { recursive: true });
    mkdirSync(dstRemixRoot, { recursive: true });

    const srcCatalog = join(root, 'src-catalog.sqlite');
    const dstCatalog = join(root, 'dst-catalog.sqlite');
    const projectId = randomUUID();
    const title = 'پروژه آرشیو‌ساز';
    const mediaBytes = Buffer.from('cli-archive-video-payload-v1');
    const seeded = await seedRegisteredProject({
      projectsRoot: srcRoot,
      catalogPath: srcCatalog,
      projectId,
      title,
      mediaBytes,
    });

    const archivePath = join(root, 'encrypted.joyarchive');
    const keyFilePath = join(root, 'keys', 'archive.key');

    const packed = await invokeCli([
      'project',
      'archive-pack',
      projectId,
      '--output',
      archivePath,
      '--encrypt',
      '--key-file',
      keyFilePath,
      '--sqlite-path',
      srcCatalog,
      '--json',
    ]);
    expect(packed.code).toBe(0);
    const packResult = packed.payload;
    expect(packResult.kind).toBe('project-archive-packed');
    expect(packResult.encrypted).toBe(true);
    expect(packResult.keyBase64).toBeUndefined();
    expect(packResult.keyFile).toBe(keyFilePath);
    expect(existsSync(keyFilePath)).toBe(true);
    const digest = String(packResult.archiveDigestSha256);

    const inspected = await invokeCli([
      'project',
      'archive-inspect',
      archivePath,
      '--key-file',
      keyFilePath,
      '--expected-archive-digest',
      digest,
      '--json',
    ]);
    expect(inspected.code).toBe(0);
    expect(inspected.payload.kind).toBe('project-archive-inspected');
    expect(inspected.payload.decrypted).toBe(true);

    // Preview without --apply leaves dstRoot completely empty
    const preview = await invokeCli([
      'project',
      'archive-unpack',
      archivePath,
      '--projects-root',
      dstRoot,
      '--key-file',
      keyFilePath,
      '--sqlite-path',
      dstCatalog,
      '--json',
    ]);
    expect(preview.code).toBe(0);
    expect(preview.payload.kind).toBe('project-archive-unpack-prepared');
    expect(readdirSync(dstRoot)).toEqual([]);

    // Tampered archive unpack fails closed and leaves dstRoot completely empty
    const tamperedPath = join(root, 'tampered.joyarchive');
    const rawArchive = JSON.parse(readFileSync(archivePath, 'utf8')) as Record<string, unknown>;
    (rawArchive.payload as Record<string, string>).ciphertext = 'AAAA';
    writeFileSync(tamperedPath, JSON.stringify(rawArchive));
    const tamperedUnpack = await invokeCli([
      'project',
      'archive-unpack',
      tamperedPath,
      '--projects-root',
      dstRoot,
      '--key-file',
      keyFilePath,
      '--apply',
      '--expected-archive-digest',
      sha256(readFileSync(tamperedPath)),
      '--sqlite-path',
      dstCatalog,
      '--json',
    ]);
    expect(tamperedUnpack.code).toBe(1);
    expect(
      typeof tamperedUnpack.payload.error === 'string' ||
        typeof tamperedUnpack.payload.code === 'string',
    ).toBe(true);
    expect(readdirSync(dstRoot)).toEqual([]);

    // Clean unpack (exact portable copy)
    const unpacked = await invokeCli([
      'project',
      'archive-unpack',
      archivePath,
      '--projects-root',
      dstRoot,
      '--key-file',
      keyFilePath,
      '--apply',
      '--expected-archive-digest',
      digest,
      '--sqlite-path',
      dstCatalog,
      '--json',
    ]);
    expect(unpacked.code).toBe(0);
    const unpackResult = unpacked.payload;
    expect(unpackResult.kind).toBe('project-archive-unpacked');
    expect(unpackResult.projectId).toBe(projectId);
    expect(unpackResult.remixed).toBe(false);
    const unpackedFolder = String(unpackResult.folder);

    expect(sha256(readFileSync(join(unpackedFolder, 'assets', `${seeded.mediaSha}.bin`)))).toBe(
      seeded.mediaSha,
    );
    expect(readFileSync(join(unpackedFolder, 'fonts', 'Vazir.ttf'), 'utf8')).toBe(
      'vazir-font-bytes',
    );
    expect(readFileSync(join(unpackedFolder, 'luts', 'TealOrange.cube'), 'utf8')).toBe(
      'LUT_3D_SIZE 2\n',
    );
    expect(readFileSync(join(unpackedFolder, 'versions', 'v1.json'), 'utf8')).toBe(
      '{"label":"initial"}',
    );

    // Verify catalog registered exact copy & project opens cleanly
    const checkCatalog = new SqliteProjectFolderCatalog(dstCatalog, { readOnly: true });
    try {
      expect(checkCatalog.get(projectId)?.root).toBe(unpackedFolder);
    } finally {
      checkCatalog.close();
    }

    // Remix unpack into a new project UUID & Persian title while preserving unknown JSON fields
    const remixId = randomUUID();
    const remixed = await invokeCli([
      'project',
      'archive-unpack',
      archivePath,
      '--projects-root',
      dstRemixRoot,
      '--key-file',
      keyFilePath,
      '--remix',
      '--project',
      remixId,
      '--name',
      'نسخه دوم‌تدوین',
      '--apply',
      '--expected-archive-digest',
      digest,
      '--sqlite-path',
      dstCatalog,
      '--json',
    ]);
    expect(remixed.code).toBe(0);
    const remixResult = remixed.payload;
    expect(remixResult.kind).toBe('project-archive-unpacked');
    expect(remixResult.projectId).toBe(remixId);
    expect(remixResult.remixed).toBe(true);
    const remixFolder = String(remixResult.folder);

    const openedRemix = await openProjectFolderDiscover(remixFolder, 'read-only');
    expect(openedRemix.ok).toBe(true);
    if (openedRemix.ok) {
      try {
        const savedHead = await withProjectFolderOperation(
          openedRemix.value,
          remixId,
          false,
          (db) => readSavedProjectHeadFromDatabase(db, remixId),
        );
        expect(savedHead.ok).toBe(true);
        if (savedHead.ok && savedHead.value) {
          const visual = savedHead.value.bundle.visual as unknown as Record<string, unknown>;
          expect(visual.title).toBe('نسخه دوم‌تدوین');
          expect(visual.customPreservedField).toEqual({ note: 'persian-metadata', version: 7 });
        }
      } finally {
        await openedRemix.value.close();
      }
    }

    // Confirm immutable SQLite read still passes integrity
    const db = new DatabaseSync(
      `${pathToFileURL(join(remixFolder, 'project.sqlite')).href}?immutable=1`,
      { readOnly: true },
    );
    try {
      expect((db.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check).toBe(
        'ok',
      );
    } finally {
      db.close();
    }
  });

  it('supports unencrypted --project-folder pack and unpack roundtrip without a key file', async () => {
    const srcRoot = join(root, 'plain-src');
    const dstRoot = join(root, 'plain-dst');
    mkdirSync(srcRoot, { recursive: true });
    mkdirSync(dstRoot, { recursive: true });

    const srcCatalog = join(root, 'plain-src-cat.sqlite');
    const dstCatalog = join(root, 'plain-dst-cat.sqlite');
    const projectId = randomUUID();
    const seeded = await seedRegisteredProject({
      projectsRoot: srcRoot,
      catalogPath: srcCatalog,
      projectId,
      title: 'Unencrypted Bundle',
      mediaBytes: Buffer.from('plain-bytes-999'),
    });

    const plainArchive = join(root, 'plain.joyarchive');
    const packed = await invokeCli([
      'project',
      'archive-pack',
      '--project-folder',
      seeded.folder,
      '--output',
      plainArchive,
      '--json',
    ]);
    expect(packed.code).toBe(0);
    const packResult = packed.payload;
    expect(packResult.encrypted).toBe(false);

    const unpacked = await invokeCli([
      'project',
      'archive-unpack',
      plainArchive,
      '--projects-root',
      dstRoot,
      '--apply',
      '--expected-archive-digest',
      String(packResult.archiveDigestSha256),
      '--sqlite-path',
      dstCatalog,
      '--json',
    ]);
    expect(unpacked.code).toBe(0);
    const unpackedFolder = String(unpacked.payload.folder);
    expect(sha256(readFileSync(join(unpackedFolder, 'assets', `${seeded.mediaSha}.bin`)))).toBe(
      seeded.mediaSha,
    );
  });

  it('refuses catalog or legacy identity conflict on archive-unpack --apply and cleans up staged/unpacked folders (Defect 6)', async () => {
    const srcRoot = join(root, 'conflict-src');
    const dstRoot = join(root, 'conflict-dst');
    mkdirSync(srcRoot, { recursive: true });
    mkdirSync(dstRoot, { recursive: true });

    const srcCatalog = join(root, 'conflict-src-cat.sqlite');
    const dstCatalog = join(root, 'conflict-dst-cat.sqlite');
    const projectId = randomUUID();
    const seeded = await seedRegisteredProject({
      projectsRoot: srcRoot,
      catalogPath: srcCatalog,
      projectId,
      title: 'Conflict Check',
      mediaBytes: Buffer.from('conflict-check-bytes'),
    });

    const archivePath = join(root, 'conflict.joyarchive');
    const packed = await invokeCli([
      'project',
      'archive-pack',
      projectId,
      '--output',
      archivePath,
      '--sqlite-path',
      srcCatalog,
      '--json',
    ]);
    expect(packed.code).toBe(0);
    const digest = String(packed.payload.archiveDigestSha256);

    // Seed legacy project_heads row in dstCatalog with conflictingRemixId
    const conflictingRemixId = randomUUID();
    const base = createEmptyEditorProject({
      projectId: conflictingRemixId,
      title: 'Legacy Owner',
      now: '2026-12-09T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const legacyStore = new SqliteProjectHeadStore(dstCatalog);
    try {
      legacyStore.commit({
        projectId: conflictingRemixId,
        requestKey: 'seed-legacy',
        expectedRevision: null,
        policyDigest: 'legacy',
        operationDigest: 'legacy',
        bundle: {
          timeline: base.timeline,
          visual: base.visual,
          lookInstances: emptyLookInstancesDocument(conflictingRemixId),
        } as never,
      });
    } finally {
      legacyStore.close();
    }

    const legacyConflict = await invokeCli([
      'project',
      'archive-unpack',
      archivePath,
      '--projects-root',
      dstRoot,
      '--remix',
      '--project',
      conflictingRemixId,
      '--apply',
      '--expected-archive-digest',
      digest,
      '--sqlite-path',
      dstCatalog,
      '--json',
    ]);
    expect(legacyConflict.code).toBe(1);
    expect(readdirSync(dstRoot)).toEqual([]);

    // Also confirm trashed projectId in dstCatalog blocks exact unpack cleanly
    const cat = new SqliteProjectFolderCatalog(dstCatalog);
    try {
      cat.recordTrash({
        trashId: `trash-${randomUUID()}`,
        projectId,
        originalRoot: join(srcRoot, 'gone.joyproj'),
        trashedRoot: join(dstRoot, '.joy-trash', 'gone.joyproj'),
        manifestSha256: 'b'.repeat(64),
        trashedAt: '2026-12-09T00:00:00.000Z',
        receiptJson: '{}',
      });
    } finally {
      cat.close();
    }

    const trashedConflict = await invokeCli([
      'project',
      'archive-unpack',
      archivePath,
      '--projects-root',
      dstRoot,
      '--apply',
      '--expected-archive-digest',
      digest,
      '--sqlite-path',
      dstCatalog,
      '--json',
    ]);
    expect(trashedConflict.code).toBe(1);
    expect(readdirSync(dstRoot)).toEqual([]);
  });
});
