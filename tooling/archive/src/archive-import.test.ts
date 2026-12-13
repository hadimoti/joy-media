import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveFolderDuplicateBundle } from '@joy-media/project-persistence';
import {
  createProjectFolder,
  importProjectFolderAsset,
  openProjectFolderDiscover,
  projectFolderName,
  readSavedProjectHeadFromDatabase,
  verifyCanonicalProjectIdPositions,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import {
  exportOwnerArchive,
  packProjectFolderArchive,
  type ProjectArchiveEnvelope,
} from './archive-export.js';
import type { ProjectArchiveSource } from './archive-export.js';
import {
  ArchiveImportError,
  importOwnerArchive,
  inspectProjectFolderArchive,
  unpackProjectFolderArchive,
} from './archive-import.js';
import {
  normalizePortableArchivePath,
  resolveArchiveExtractionPath,
} from './archive-entry-path.js';
import { sha256Hex } from './manifest.js';
import {
  ArchiveEncryptionError,
  decryptArchive,
  encryptArchive,
  generateArchiveKey,
} from './encryption.js';
import type { ArchiveBundle } from './archive-export.js';
import { buildManifest } from './manifest.js';

function sourceWithOneProject(): ProjectArchiveSource {
  return {
    async listProjects() {
      return [{ id: 'proj-1', document: { title: 'A' } }];
    },
    async listMediaAssets() {
      return [{ id: 'asset-1', displayName: 'clip.mp4', bytes: Buffer.from('abc') }];
    },
  };
}

describe('importOwnerArchive', () => {
  it('round-trips a real export back to its exact entries', async () => {
    const exported = await exportOwnerArchive(
      'user@example.com',
      sourceWithOneProject(),
      () => 'T0',
    );
    const imported = importOwnerArchive(exported.encrypted, exported.keyBase64);
    expect(imported.manifest).toEqual(exported.manifest);
    expect(imported.entries.map((e) => e.name).sort()).toEqual([
      'media/proj-1/asset-1-clip.mp4',
      'projects/proj-1.json',
    ]);
  });

  it('refuses to import with the wrong key', async () => {
    const exported = await exportOwnerArchive(
      'user@example.com',
      sourceWithOneProject(),
      () => 'T0',
    );
    expect(() =>
      importOwnerArchive(exported.encrypted, generateArchiveKey().toString('base64')),
    ).toThrow(ArchiveEncryptionError);
  });

  it('refuses to import a tampered ciphertext', async () => {
    const exported = await exportOwnerArchive(
      'user@example.com',
      sourceWithOneProject(),
      () => 'T0',
    );
    const bytes = Buffer.from(exported.encrypted.ciphertext, 'base64');
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    const tampered = { ...exported.encrypted, ciphertext: bytes.toString('base64') };
    expect(() => importOwnerArchive(tampered, exported.keyBase64)).toThrow(ArchiveEncryptionError);
  });

  it('refuses a payload that decrypts to non-JSON', () => {
    const key = generateArchiveKey();
    const encrypted = encryptArchive(Buffer.from('not json at all'), key);
    expect(() => importOwnerArchive(encrypted, key.toString('base64'))).toThrow(ArchiveImportError);
  });

  it('refuses a payload missing the expected {manifest, entries} shape', () => {
    const key = generateArchiveKey();
    const encrypted = encryptArchive(Buffer.from(JSON.stringify({ hello: 'world' })), key);
    expect(() => importOwnerArchive(encrypted, key.toString('base64'))).toThrow(ArchiveImportError);
  });

  it('refuses an archive whose manifest checksum does not match its (tampered) entries', async () => {
    const exported = await exportOwnerArchive(
      'user@example.com',
      sourceWithOneProject(),
      () => 'T0',
    );
    const key = Buffer.from(exported.keyBase64, 'base64');

    // Decrypt, tamper with an entry's plaintext bytes, re-encrypt with the same key: GCM
    // authentication accepts it (it's a legitimately fresh encryption of different bytes),
    // so this exercises the *manifest checksum* check specifically, independent of the
    // ciphertext-authenticity check already covered above.
    const plaintext = decryptArchive(exported.encrypted, key);
    const bundle = JSON.parse(plaintext.toString('utf8')) as ArchiveBundle;
    const tamperedBundle: ArchiveBundle = {
      ...bundle,
      entries: bundle.entries.map((entry) =>
        entry.name === 'projects/proj-1.json'
          ? { ...entry, bytesBase64: Buffer.from('{"title":"TAMPERED"}').toString('base64') }
          : entry,
      ),
    };
    const reEncrypted = encryptArchive(Buffer.from(JSON.stringify(tamperedBundle)), key);

    expect(() => importOwnerArchive(reEncrypted, exported.keyBase64)).toThrow(ArchiveImportError);
  });

  it('normalizes malformed entry shapes as ArchiveImportError before trusting bytes', async () => {
    const exported = await exportOwnerArchive(
      'user@example.com',
      sourceWithOneProject(),
      () => 'T0',
    );
    const key = Buffer.from(exported.keyBase64, 'base64');
    const tamperedBundle = {
      manifest: exported.manifest,
      entries: [{ name: 'projects/proj-1.json' }],
    };
    const encrypted = encryptArchive(Buffer.from(JSON.stringify(tamperedBundle), 'utf8'), key);
    expect(() => importOwnerArchive(encrypted, exported.keyBase64)).toThrowError(
      ArchiveImportError,
    );
    expect(() => importOwnerArchive(encrypted, exported.keyBase64)).toThrowError(
      expect.objectContaining({ code: 'ARCHIVE_PAYLOAD_INVALID' }),
    );
  });

  it.each(['projects/project-1.json', 'projects/PROJECT-1.json'])(
    'rejects colliding names (%s) even with a consistent manifest',
    (secondName) => {
      const key = generateArchiveKey();
      const entries = [
        { name: 'projects/project-1.json', bytes: Buffer.from('{"title":"first"}') },
        { name: secondName, bytes: Buffer.from('{"title":"second"}') },
      ];
      const manifest = buildManifest(entries, () => 'T0');
      const bundle: ArchiveBundle = {
        manifest,
        entries: entries.map((entry) => ({
          name: entry.name,
          bytesBase64: entry.bytes.toString('base64'),
        })),
      };
      const encrypted = encryptArchive(Buffer.from(JSON.stringify(bundle)), key);

      expect(() => importOwnerArchive(encrypted, key.toString('base64'))).toThrowError(
        expect.objectContaining({ code: 'ARCHIVE_ENTRY_NAME_DUPLICATE' }),
      );
    },
  );

  it.each([
    ['projects/item', 'projects/item/child'],
    ['projects/item/child', 'projects/item'],
  ])('rejects file and directory collisions in either order', (first, second) => {
    const key = generateArchiveKey();
    const entries = [
      { name: first, bytes: Buffer.from('a') },
      { name: second, bytes: Buffer.from('b') },
    ];
    const bundle: ArchiveBundle = {
      manifest: buildManifest(entries, () => 'T0'),
      entries: entries.map((entry) => ({
        name: entry.name,
        bytesBase64: entry.bytes.toString('base64'),
      })),
    };
    const encrypted = encryptArchive(Buffer.from(JSON.stringify(bundle)), key);
    expect(() => importOwnerArchive(encrypted, key.toString('base64'))).toThrowError(
      expect.objectContaining({ code: 'ARCHIVE_ENTRY_NAME_DUPLICATE' }),
    );
  });

  it('rejects non-portable Windows and Linux paths before returning archive bytes', () => {
    const key = generateArchiveKey();
    const entries = [{ name: 'projects/../outside.json', bytes: Buffer.from('{}') }];
    const bundle: ArchiveBundle = {
      manifest: buildManifest(entries, () => 'T0'),
      entries: entries.map((entry) => ({
        name: entry.name,
        bytesBase64: entry.bytes.toString('base64'),
      })),
    };
    const encrypted = encryptArchive(Buffer.from(JSON.stringify(bundle)), key);

    expect(() => importOwnerArchive(encrypted, key.toString('base64'))).toThrowError(
      expect.objectContaining({ code: 'ARCHIVE_ENTRY_NAME_INVALID' }),
    );
  });
});

describe('unpackProjectFolderArchive & path normalization (PORT-03-T3)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempRoot(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'joy-archive-unpack-'));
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

  it('normalizes relative Windows backslashes to POSIX forward slashes and rejects traversal/drive/reserved/NUL/bidi paths', () => {
    expect(normalizePortableArchivePath('assets\\clip-1.bin')).toBe('assets/clip-1.bin');
    expect(normalizePortableArchivePath('fonts/Vazir-Bold.ttf')).toBe('fonts/Vazir-Bold.ttf');

    for (const unsafe of [
      '',
      '../escape.bin',
      'assets/../../escape.bin',
      '..\\escape.bin',
      '/etc/passwd',
      '\\Windows\\System32\\cmd.exe',
      '\\\\server\\share\\file.bin',
      'C:\\temp\\file.bin',
      'C:relative.bin',
      'assets/CON.txt',
      'assets/nul',
      'assets/COM1.bin',
      'assets/bad\0byte.bin',
      'assets/bad\u202ename.bin',
      'assets/trailing-dot.',
      'assets/trailing-space ',
      'assets//double-slash.bin',
    ]) {
      expect(() => normalizePortableArchivePath(unsafe)).toThrow();
    }
  });

  it('does not publish a remix when rebuilding its private pages fails', async () => {
    const root = makeTempRoot();
    const projectsRoot = path.join(root, 'projects');
    const targetProjectsRoot = path.join(root, 'imports');
    mkdirSync(projectsRoot);
    mkdirSync(targetProjectsRoot);
    const source = await createClosedProject(projectsRoot, 'Archive');
    const original = path.join(source.folder, 'project.sqlite');
    const before = readFileSync(original);
    const archivePath = path.join(root, 'fixture.joyarchive');
    await packProjectFolderArchive({
      projectFolder: source.folder,
      projectsRoot,
      archivePath,
      encrypt: false,
    });
    const exec = DatabaseSync.prototype.exec;
    const fault = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === 'VACUUM') throw new Error('Simulated private rebuild failure');
      return exec.call(this, sql);
    });
    try {
      await expect(
        unpackProjectFolderArchive({ archivePath, targetProjectsRoot, remix: true }),
      ).rejects.toThrow('Simulated private rebuild failure');
    } finally {
      fault.mockRestore();
    }
    expect(readdirSync(targetProjectsRoot)).toEqual([]);
    expect(readFileSync(original).equals(before)).toBe(true);
  });

  it('scrubs current and freed conversation bytes on remix but preserves the exact backup', async () => {
    const root = makeTempRoot();
    const projectsRoot = path.join(root, 'projects');
    const targetProjectsRoot = path.join(root, 'imports');
    mkdirSync(projectsRoot);
    mkdirSync(targetProjectsRoot);
    const source = await createClosedProject(projectsRoot, 'Private notes');
    const original = path.join(source.folder, 'project.sqlite');
    const live = 'SYNTHETIC-CURRENT-CONVERSATION-';
    const freed = 'SYNTHETIC-HISTORICAL-CONVERSATION-';
    const db = new DatabaseSync(original);
    try {
      db.exec(
        'PRAGMA journal_mode=WAL; PRAGMA secure_delete=OFF;' +
          'CREATE TABLE joy_code_session_project_records (project_id TEXT PRIMARY KEY NOT NULL, schema_version INTEGER NOT NULL, revision TEXT NOT NULL, payload TEXT NOT NULL, payload_sha256 TEXT NOT NULL);' +
          "CREATE TABLE vendor_data (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO vendor_data VALUES (42, 'preserved')",
      );
      const insert = db.prepare(
        'INSERT INTO joy_code_session_project_records VALUES (?, 1, ?, ?, ?)',
      );
      const put = (marker: string, count: number) => {
        const payload = JSON.stringify({ message: marker.repeat(count) });
        insert.run(source.projectId, randomUUID(), payload, sha256Hex(Buffer.from(payload)));
      };
      put(freed, 2048);
      db.exec('DELETE FROM joy_code_session_project_records');
      put(live, 256);
      expect(Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count)).toBeGreaterThan(0);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    const before = readFileSync(original);
    for (const marker of [live, freed]) expect(before.includes(marker)).toBe(true);
    const archivePath = path.join(root, 'fixture.joyarchive');
    await packProjectFolderArchive({
      projectFolder: source.folder,
      projectsRoot,
      archivePath,
      encrypt: false,
    });
    const exact = await unpackProjectFolderArchive({ archivePath, targetProjectsRoot });
    const remix = await unpackProjectFolderArchive({
      archivePath,
      targetProjectsRoot,
      remix: true,
    });
    expect(readFileSync(original).equals(before)).toBe(true);
    expect(readFileSync(path.join(exact.folder, 'project.sqlite')).equals(before)).toBe(true);
    const staged = path.join(remix.folder, 'project.sqlite');
    const bytes = readFileSync(staged);
    for (const marker of [live, freed]) expect.soft(bytes.includes(marker), marker).toBe(false);
    for (const suffix of ['-wal', '-shm', '-journal'])
      expect(existsSync(staged + suffix)).toBe(false);
    const check = new DatabaseSync(pathToFileURL(staged).href + '?immutable=1', { readOnly: true });
    try {
      expect(check.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      expect(check.prepare('SELECT * FROM joy_code_session_project_records').all()).toEqual([]);
      expect(check.prepare('SELECT project_id FROM joy_folder_metadata').get()).toEqual({
        project_id: remix.projectId,
      });
      expect(check.prepare('SELECT * FROM vendor_data').all()).toEqual([
        { id: 42, label: 'preserved' },
      ]);
    } finally {
      check.close();
    }
  });

  it('round-trips encrypted and unencrypted .joyarchive across exact copy and remix with 100% SHA-256 parity', async () => {
    const root = makeTempRoot();
    const srcRoot = path.join(root, 'source-projects');
    const dstRoot = path.join(root, 'dest-projects');
    const mediaRoot = path.join(root, 'media');
    mkdirSync(srcRoot, { recursive: true });
    mkdirSync(dstRoot, { recursive: true });
    mkdirSync(mediaRoot, { recursive: true });

    const assetBytes = Buffer.from('exact-binary-footage-stream-001');
    const assetPath = path.join(mediaRoot, 'footage.mp4');
    writeFileSync(assetPath, assetBytes);
    const assetSha = createHash('sha256').update(assetBytes).digest('hex');

    const created = await createClosedProject(srcRoot, 'سفر‌نامه', assetPath);

    mkdirSync(path.join(created.folder, 'fonts'), { recursive: true });
    mkdirSync(path.join(created.folder, 'luts'), { recursive: true });
    mkdirSync(path.join(created.folder, 'versions'), { recursive: true });
    writeFileSync(path.join(created.folder, 'fonts', 'Vazir.ttf'), Buffer.from('vazir-font'));
    writeFileSync(path.join(created.folder, 'luts', 'Warm.cube'), Buffer.from('LUT_3D_SIZE 2'));
    writeFileSync(path.join(created.folder, 'versions', 'snap-1.json'), Buffer.from('{"v":1}'));

    // Store unknown JSON metadata inside project_documents so remix preservation is verified.
    const db = new DatabaseSync(path.join(created.folder, 'project.sqlite'));
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_documents (
        project_id TEXT PRIMARY KEY,
        revision_id TEXT NOT NULL,
        document_json TEXT NOT NULL,
        look_instances_json TEXT,
        updated_at TEXT NOT NULL
      )
    `);
    db.prepare('INSERT INTO project_documents VALUES (?, ?, ?, ?, ?)').run(
      created.projectId,
      'revision-1',
      JSON.stringify({ id: created.projectId, title: 'سفر‌نامه', vendorExt: { lutGain: 1.25 } }),
      JSON.stringify({ id: created.projectId, items: [{ id: 'look-1' }] }),
      '2026-12-09T10:00:00.000Z',
    );
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    rmSync(path.join(created.folder, 'project.sqlite-wal'), { force: true });
    rmSync(path.join(created.folder, 'project.sqlite-shm'), { force: true });

    const archivePath = path.join(root, 'bundle.joyarchive');
    const packed = await packProjectFolderArchive({
      projectFolder: created.folder,
      projectsRoot: srcRoot,
      archivePath,
      encrypt: true,
    });
    expect(packed.encrypted).toBe(true);

    // Inspect without key succeeds for outer metadata (decrypted: false), fails unpack without key.
    const inspectedNoKey = inspectProjectFolderArchive({ archivePath });
    expect(inspectedNoKey.encrypted).toBe(true);
    expect(inspectedNoKey.decrypted).toBe(false);
    await expect(
      unpackProjectFolderArchive({ archivePath, targetProjectsRoot: dstRoot }),
    ).rejects.toMatchObject({ code: 'ARCHIVE_KEY_REQUIRED' });

    // Exact copy unpack with key + digest verification
    const unpackedExact = await unpackProjectFolderArchive({
      archivePath,
      targetProjectsRoot: dstRoot,
      keyBase64: packed.keyBase64!,
      expectedArchiveDigestSha256: packed.archiveDigestSha256,
    });
    expect(unpackedExact.projectId).toBe(created.projectId);
    expect(unpackedExact.remixed).toBe(false);
    expect(
      createHash('sha256')
        .update(readFileSync(path.join(unpackedExact.folder, 'assets', `${assetSha}.bin`)))
        .digest('hex'),
    ).toBe(assetSha);
    expect(readFileSync(path.join(unpackedExact.folder, 'fonts', 'Vazir.ttf'), 'utf8')).toBe(
      'vazir-font',
    );
    expect(readFileSync(path.join(unpackedExact.folder, 'luts', 'Warm.cube'), 'utf8')).toBe(
      'LUT_3D_SIZE 2',
    );
    expect(readFileSync(path.join(unpackedExact.folder, 'versions', 'snap-1.json'), 'utf8')).toBe(
      '{"v":1}',
    );
    expect(existsSync(path.join(unpackedExact.folder, 'cache'))).toBe(true);

    const reopenedExact = await openProjectFolderDiscover(unpackedExact.folder, 'read-only');
    expect(reopenedExact.ok).toBe(true);
    if (reopenedExact.ok) {
      await reopenedExact.value.close();
    }

    // Remix unpack into a brand-new projectId & title
    const remixId = randomUUID();
    const unpackedRemix = await unpackProjectFolderArchive({
      archivePath,
      targetProjectsRoot: dstRoot,
      keyBase64: packed.keyBase64!,
      remix: true,
      newProjectId: remixId,
      newTitle: 'نسخه ریمیکس',
    });
    expect(unpackedRemix.projectId).toBe(remixId);
    expect(unpackedRemix.sourceProjectId).toBe(created.projectId);
    expect(unpackedRemix.remixed).toBe(true);

    const remixDb = new DatabaseSync(
      `${pathToFileURL(path.join(unpackedRemix.folder, 'project.sqlite')).href}?immutable=1`,
      { readOnly: true },
    );
    try {
      const docRow = remixDb
        .prepare('SELECT project_id, document_json FROM project_documents LIMIT 1')
        .get() as { readonly project_id: string; readonly document_json: string };
      expect(docRow.project_id).toBe(remixId);
      const parsedDoc = JSON.parse(docRow.document_json) as {
        id: string;
        title: string;
        vendorExt: { lutGain: number };
      };
      expect(parsedDoc.id).toBe(remixId);
      expect(parsedDoc.title).toBe('نسخه ریمیکس');
      expect(parsedDoc.vendorExt.lutGain).toBe(1.25);
    } finally {
      remixDb.close();
    }
    expect(
      sha256Hex(readFileSync(path.join(unpackedRemix.folder, 'assets', `${assetSha}.bin`))),
    ).toBe(assetSha);
  });

  it('normalizes Windows backslash entry paths on unpack and fails closed on tampering leaving zero partial target folder', async () => {
    const root = makeTempRoot();
    const srcRoot = path.join(root, 'src');
    const dstRoot = path.join(root, 'dst');
    mkdirSync(srcRoot, { recursive: true });
    mkdirSync(dstRoot, { recursive: true });

    const created = await createClosedProject(srcRoot, 'CrossOS Test');

    mkdirSync(path.join(created.folder, 'captions'), { recursive: true });
    writeFileSync(path.join(created.folder, 'captions', 'sub.vtt'), Buffer.from('WEBVTT\n'));

    const archivePath = path.join(root, 'plain.joyarchive');
    await packProjectFolderArchive({
      projectFolder: created.folder,
      projectsRoot: srcRoot,
      archivePath,
      encrypt: false,
    });

    // Rewrite envelope with Windows-style `\` paths (and consistent checksums) to test cross-OS normalization
    const envelope = JSON.parse(readFileSync(archivePath, 'utf8')) as ProjectArchiveEnvelope;
    const rawEntries = (
      envelope.payload as { entries: Array<{ name: string; bytesBase64: string }> }
    ).entries.map((entry) => ({
      name: entry.name.replace(/\//gu, '\\'),
      bytesBase64: entry.bytesBase64,
    }));
    const winManifestEntries = envelope.manifest.entries
      .map((entry) => ({ ...entry, name: entry.name.replace(/\//gu, '\\') }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const winManifestChecksum = sha256Hex(
      Buffer.from(
        winManifestEntries
          .map((entry) => `${entry.name}:${entry.sha256}:${entry.byteLength}`)
          .join('\n'),
        'utf8',
      ),
    );
    const winEnvelope: ProjectArchiveEnvelope = {
      ...envelope,
      manifest: {
        ...envelope.manifest,
        entries: winManifestEntries,
        manifestChecksum: winManifestChecksum,
      },
      snapshotIntegrity: {
        ...envelope.snapshotIntegrity,
        anchorSqliteEntry: envelope.snapshotIntegrity.anchorSqliteEntry.replace(/\//gu, '\\'),
      },
      payloadDigestSha256: sha256Hex(
        Buffer.from(
          JSON.stringify({
            manifest: {
              ...envelope.manifest,
              entries: winManifestEntries,
              manifestChecksum: winManifestChecksum,
            },
            snapshotIntegrity: {
              ...envelope.snapshotIntegrity,
              anchorSqliteEntry: envelope.snapshotIntegrity.anchorSqliteEntry.replace(/\//gu, '\\'),
            },
            entries: rawEntries,
          }),
          'utf8',
        ),
      ),
      payload: { entries: rawEntries },
    };
    const winArchivePath = path.join(root, 'windows-paths.joyarchive');
    writeFileSync(winArchivePath, JSON.stringify(winEnvelope, null, 2));

    const unpackedWin = await unpackProjectFolderArchive({
      archivePath: winArchivePath,
      targetProjectsRoot: dstRoot,
    });
    expect(readFileSync(path.join(unpackedWin.folder, 'captions', 'sub.vtt'), 'utf8')).toBe(
      'WEBVTT\n',
    );

    // Now tamper with one byte inside an unencrypted entry and verify fail-closed + zero target leftovers
    const dstTamperRoot = path.join(root, 'dst-tamper');
    mkdirSync(dstTamperRoot, { recursive: true });
    const tamperedEnvelope = JSON.parse(
      readFileSync(archivePath, 'utf8'),
    ) as ProjectArchiveEnvelope;
    const tamperedPayload = tamperedEnvelope.payload as {
      entries: Array<{ name: string; bytesBase64: string }>;
    };
    tamperedPayload.entries = tamperedPayload.entries.map((entry) =>
      entry.name === 'captions/sub.vtt'
        ? { ...entry, bytesBase64: Buffer.from('TAMPERED\n').toString('base64') }
        : entry,
    );
    const tamperedPath = path.join(root, 'tampered.joyarchive');
    writeFileSync(tamperedPath, JSON.stringify(tamperedEnvelope));

    await expect(
      unpackProjectFolderArchive({
        archivePath: tamperedPath,
        targetProjectsRoot: dstTamperRoot,
      }),
    ).rejects.toMatchObject({ code: 'ARCHIVE_CHECKSUM_MISMATCH' });
    expect(readdirSync(dstTamperRoot)).toEqual([]);

    // Also test path traversal + reserved Windows names even with self-consistent manifest/digest fail before extraction
    const evilEnvelope = JSON.parse(readFileSync(archivePath, 'utf8')) as ProjectArchiveEnvelope;
    const evilPayload = evilEnvelope.payload as {
      entries: Array<{ name: string; bytesBase64: string }>;
    };
    evilPayload.entries.push({
      name: '../outside.txt',
      bytesBase64: Buffer.from('evil').toString('base64'),
    });
    const evilManifest = buildManifest(
      evilPayload.entries.map((entry) => ({
        name: entry.name,
        bytes: Buffer.from(entry.bytesBase64, 'base64'),
      })),
      () => evilEnvelope.manifest.createdAt,
    );
    const evilSnapshot = {
      ...evilEnvelope.snapshotIntegrity,
      expectedEntryCount: evilPayload.entries.length,
    };
    const evilFinal: ProjectArchiveEnvelope = {
      ...evilEnvelope,
      manifest: evilManifest,
      snapshotIntegrity: evilSnapshot,
      payloadDigestSha256: sha256Hex(
        Buffer.from(
          JSON.stringify({
            manifest: evilManifest,
            snapshotIntegrity: evilSnapshot,
            entries: evilPayload.entries,
          }),
          'utf8',
        ),
      ),
      payload: { entries: evilPayload.entries },
    };
    const evilArchivePath = path.join(root, 'evil-traversal.joyarchive');
    writeFileSync(evilArchivePath, JSON.stringify(evilFinal));
    await expect(
      unpackProjectFolderArchive({
        archivePath: evilArchivePath,
        targetProjectsRoot: dstTamperRoot,
      }),
    ).rejects.toMatchObject({ code: 'ARCHIVE_ENTRY_NAME_INVALID' });
    expect(readdirSync(dstTamperRoot)).toEqual([]);
  });

  it('refuses symlink escape inside staging directory via resolveArchiveExtractionPath', () => {
    const root = makeTempRoot();
    const staging = path.join(root, 'stage');
    const outside = path.join(root, 'outside');
    mkdirSync(staging, { recursive: true });
    mkdirSync(outside, { recursive: true });

    let linked = false;
    try {
      symlinkSync(outside, path.join(staging, 'assets'), 'junction');
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      expect(() => resolveArchiveExtractionPath(staging, 'assets/pwned.bin')).toThrow(
        /Symlink or junction/u,
      );
    }
    expect(() => resolveArchiveExtractionPath(staging, '../escape.bin')).toThrow();
    expect(resolveArchiveExtractionPath(staging, 'fonts/Vazir.ttf')).toBe(
      path.join(staging, 'fonts', 'Vazir.ttf'),
    );
  });

  it('rewrites all canonical projectId positions, saved_versions, and strips migration/session tables on remix unpack', async () => {
    const root = makeTempRoot();
    const srcRoot = path.join(root, 'src-rich');
    const dstRoot = path.join(root, 'dst-rich');
    mkdirSync(srcRoot, { recursive: true });
    mkdirSync(dstRoot, { recursive: true });

    const created = await createClosedProject(srcRoot, 'Rich Archive Source');
    const srcId = created.projectId;
    const remixId = randomUUID();

    const richBundle = {
      projectId: srcId,
      timeline: {
        schemaVersion: 0,
        id: srcId,
        projectId: srcId,
        rootCompositionId: 'root',
        compositions: {
          root: {
            id: 'root',
            projectId: srcId,
            name: 'Root',
            width: 1280,
            height: 720,
            frameRate: { num: 30, den: 1 },
            durationUs: 60_000_000,
            tracks: [
              {
                id: 'track-0',
                kind: 'video',
                family: 'visual',
                name: 'Visual 1',
                order: 1,
                enabled: true,
                clips: [],
              },
              {
                id: 'track-1',
                kind: 'video',
                family: 'audio',
                name: 'Audio 1',
                order: 0,
                enabled: true,
                clips: [],
              },
            ],
          },
        },
      },
      visual: {
        schemaVersion: 1,
        id: srcId,
        projectId: srcId,
        title: 'Rich Archive Source',
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
        rootCompositionId: 'root',
        settings: { defaultLocale: 'en' },
        compositions: {
          root: {
            id: 'root',
            projectId: srcId,
            name: 'Root composition',
            width: 1280,
            height: 720,
            pixelAspectRatio: { num: 1, den: 1 },
            frameRate: { num: 30, den: 1 },
            durationUs: 60_000_000,
            background: '#000000',
            tracks: [
              {
                id: 'caption-track',
                kind: 'caption',
                name: 'Captions',
                order: 0,
                enabled: true,
                locked: false,
                clips: [],
              },
            ],
          },
        },
        assets: {
          'clip-a': {
            id: 'clip-a',
            projectId: srcId,
            kind: 'video',
            displayName: 'clip.mp4',
            sha256: 'a'.repeat(64),
            bytes: 1024,
            descriptor: { mimeType: 'video/mp4' },
          },
        },
        variables: {},
        markers: [],
        visualObjects: {},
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
                trackId: 'track-0',
                clip: {
                  id: 'v1',
                  kind: 'video',
                  assetId: 'clip-a',
                  startUs: 0,
                  durationUs: 500_000,
                  sourceInUs: 0,
                },
                sourceEndUs: 500_000,
                asset: { id: 'clip-a', kind: 'video', sha256: 'a'.repeat(64), bytes: 1024 },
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
        pluginData: {},
        customVendorExt: { ok: true },
      },
      lookInstances: { schemaVersion: 1, id: srcId, projectId: srcId, instances: {} },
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
    };
    const headJson = JSON.stringify(richBundle);
    const db = new DatabaseSync(path.join(created.folder, 'project.sqlite'));
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_heads (
        project_id TEXT PRIMARY KEY NOT NULL, revision TEXT NOT NULL, updated_at TEXT NOT NULL, bundle_json TEXT NOT NULL
      );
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
    db.prepare('INSERT INTO project_heads VALUES (?, ?, ?, ?)').run(
      srcId,
      'revision-1',
      '2026-12-09T00:00:00.000Z',
      headJson,
    );
    const vSha = sha256Hex(Buffer.from(headJson, 'utf8'));
    db.prepare(
      'INSERT INTO joy_saved_versions VALUES (?, ?, 1, ?, ?, 0, ?, ?, ?, ?, NULL, ?, NULL, NULL)',
    ).run(
      'ver-1',
      srcId,
      'revision-1',
      'Snap 1',
      'manual',
      '2026-12-09T00:00:00.000Z',
      vSha,
      headJson,
      vSha,
    );
    db.prepare('INSERT INTO joy_folder_migration VALUES (?, ?)').run('op-1', srcId);
    db.prepare('INSERT INTO joy_code_session_projects VALUES (?, ?)').run('sess-1', srcId);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    rmSync(path.join(created.folder, 'project.sqlite-wal'), { force: true });
    rmSync(path.join(created.folder, 'project.sqlite-shm'), { force: true });

    const archivePath = path.join(root, 'rich.joyarchive');
    await packProjectFolderArchive({
      projectFolder: created.folder,
      projectsRoot: srcRoot,
      archivePath,
      encrypt: false,
    });

    const unpackedRemix = await unpackProjectFolderArchive({
      archivePath,
      targetProjectsRoot: dstRoot,
      remix: true,
      newProjectId: remixId,
      newTitle: 'Remixed Rich Project',
    });

    const reopened = await openProjectFolderDiscover(unpackedRemix.folder, 'read-only');
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) throw new Error(reopened.message);
    try {
      const checkRes = await withProjectFolderOperation(reopened.value, remixId, false, (rDb) => {
        const head = readSavedProjectHeadFromDatabase(rDb, remixId)!;
        expect(verifyCanonicalProjectIdPositions(head.bundle, remixId)).toEqual({
          ok: true,
          value: true,
        });
        expect(
          (head.bundle.visual as unknown as Record<string, unknown>)['customVendorExt'],
        ).toEqual({ ok: true });
        const verRow = rDb
          .prepare(
            'SELECT project_id, snapshot_sha256, preview_sha256, bundle_json FROM joy_saved_versions WHERE version_id = ?',
          )
          .get('ver-1') as {
          project_id: string;
          snapshot_sha256: string;
          preview_sha256: string;
          bundle_json: string;
        };
        expect(verRow.project_id).toBe(remixId);
        expect(verRow.snapshot_sha256).toBe(sha256Hex(Buffer.from(verRow.bundle_json, 'utf8')));
        expect(verRow.preview_sha256).toBe(verRow.snapshot_sha256);
        expect(verifyCanonicalProjectIdPositions(JSON.parse(verRow.bundle_json), remixId)).toEqual({
          ok: true,
          value: true,
        });
        expect(rDb.prepare('SELECT COUNT(*) AS c FROM joy_folder_migration').get()).toEqual({
          c: 0,
        });
        expect(rDb.prepare('SELECT COUNT(*) AS c FROM joy_code_session_projects').get()).toEqual({
          c: 0,
        });
      });
      expect(checkRes.ok).toBe(true);
    } finally {
      await reopened.value.close();
    }
  });

  it('Batch A: deriveFolderDuplicateBundle rewrites all canonical projectId positions so pack -> exact non-remix unpack succeeds', async () => {
    const dir = makeTempRoot();
    const srcRoot = path.join(dir, 'src-projects');
    const dstRoot = path.join(dir, 'dst-projects');
    mkdirSync(srcRoot, { recursive: true });
    mkdirSync(dstRoot, { recursive: true });

    const sourceId = randomUUID();
    const copyId = randomUUID();
    const mediaBytes = Buffer.from('desktop-dup-archive-bytes');
    const mediaSha = sha256Hex(mediaBytes);
    const mediaFile = path.join(dir, 'clip.mp4');
    writeFileSync(mediaFile, mediaBytes);

    const openedNew = await createProjectFolder(srcRoot, 'Desktop Dup Copy', copyId);
    if (!openedNew.ok) throw new Error(openedNew.message);
    try {
      const imp = await importProjectFolderAsset(openedNew.value, {
        id: 'clip-1',
        kind: 'video',
        displayName: 'clip.mp4',
        path: mediaFile,
      });
      if (!imp.ok) throw new Error(imp.message);
    } finally {
      await openedNew.value.close();
    }
    const copyFolder = path.join(srcRoot, projectFolderName('Desktop Dup Copy', copyId));

    const richSourceBundle = {
      projectId: sourceId,
      timeline: {
        schemaVersion: 0,
        id: sourceId,
        projectId: sourceId,
        rootCompositionId: 'root',
        compositions: {
          root: {
            id: 'root',
            projectId: sourceId,
            name: 'Root',
            width: 1280,
            height: 720,
            frameRate: { num: 30, den: 1 },
            durationUs: 60_000_000,
            tracks: [
              {
                id: 'track-0',
                kind: 'video',
                family: 'visual',
                name: 'Visual 1',
                order: 1,
                enabled: true,
                clips: [],
              },
              {
                id: 'track-1',
                kind: 'video',
                family: 'audio',
                name: 'Audio 1',
                order: 0,
                enabled: true,
                clips: [],
              },
            ],
          },
        },
      },
      visual: {
        schemaVersion: 1,
        id: sourceId,
        projectId: sourceId,
        title: 'Desktop Dup Source',
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
        rootCompositionId: 'root',
        settings: { defaultLocale: 'en' },
        compositions: {
          root: {
            id: 'root',
            projectId: sourceId,
            name: 'Root composition',
            width: 1280,
            height: 720,
            pixelAspectRatio: { num: 1, den: 1 },
            frameRate: { num: 30, den: 1 },
            durationUs: 60_000_000,
            background: '#000000',
            tracks: [
              {
                id: 'caption-track',
                kind: 'caption',
                name: 'Captions',
                order: 0,
                enabled: true,
                locked: false,
                clips: [],
              },
            ],
          },
        },
        assets: {
          'clip-1': {
            id: 'clip-1',
            projectId: sourceId,
            kind: 'video',
            displayName: 'clip.mp4',
            sha256: mediaSha,
            bytes: mediaBytes.byteLength,
            descriptor: { mimeType: 'video/mp4' },
          },
        },
        variables: {},
        markers: [],
        visualObjects: {},
        pluginData: {},
        captionDocuments: {
          'cap-1': {
            id: 'cap-1',
            projectId: sourceId,
            language: 'en',
            direction: 'ltr',
            speakers: [{ id: 's1', name: 'Host' }],
            words: { w1: { id: 'w1', text: 'Hi', startUs: 0, endUs: 500_000 } },
            segments: [{ id: 'seg1', startUs: 0, endUs: 500_000, wordIds: ['w1'] }],
            transcriptSource: {
              version: 1,
              sourceBytes: 'unverified',
              projectId: sourceId,
              editorProjectId: sourceId,
              timelineProjectId: sourceId,
              visualProjectId: sourceId,
              controlPlaneProjectId: sourceId,
              compositionId: 'root',
              documentId: 'cap-1',
              media: {
                trackId: 'track-0',
                clip: {
                  id: 'v1',
                  kind: 'video',
                  assetId: 'clip-1',
                  startUs: 0,
                  durationUs: 500_000,
                  sourceInUs: 0,
                },
                sourceEndUs: 500_000,
                asset: {
                  id: 'clip-1',
                  kind: 'video',
                  sha256: mediaSha,
                  bytes: mediaBytes.byteLength,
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
              language: 'en',
              speakers: [{ id: 's1', name: 'Host' }],
              sourceWords: { w1: { id: 'w1', text: 'Hi', startUs: 0, endUs: 500_000 } },
              placedWords: { w1: { id: 'w1', text: 'Hi', startUs: 0, endUs: 500_000 } },
              placedSegments: [{ id: 'seg1', startUs: 0, endUs: 500_000, wordIds: ['w1'] }],
            },
          },
        },
      },
      lookInstances: { id: sourceId, projectId: sourceId, schemaVersion: 1, instances: {} },
      graph: {
        schemaVersion: 1,
        projectId: sourceId,
        nodes: [
          {
            id: 'trim-a',
            projectId: sourceId,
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
        groups: [{ id: 'g1', label: 'Grp', nodeIds: ['trim-a'], projectId: sourceId }],
      },
      artifacts: {
        projectId: sourceId,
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
              projectId: sourceId,
            },
            createdAt: '2026-12-09T00:00:00.000Z',
            updatedAt: '2026-12-09T00:00:00.000Z',
            projectId: sourceId,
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
                projectId: sourceId,
              },
              createdAt: '2026-12-09T00:00:00.000Z',
              projectId: sourceId,
            },
          ],
        },
      },
    } as unknown as Parameters<typeof deriveFolderDuplicateBundle>[0];

    const duplicatedBundle = deriveFolderDuplicateBundle(richSourceBundle, {
      sourceProjectId: sourceId,
      projectId: copyId,
      title: 'Desktop Dup Copy',
    });
    expect(verifyCanonicalProjectIdPositions(duplicatedBundle, copyId)).toEqual({
      ok: true,
      value: true,
    });

    const db = new DatabaseSync(path.join(copyFolder, 'project.sqlite'));
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_heads (
        project_id TEXT PRIMARY KEY NOT NULL, revision TEXT NOT NULL, updated_at TEXT NOT NULL, bundle_json TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO project_heads VALUES (?, ?, ?, ?)').run(
      copyId,
      'revision-1',
      '2026-12-09T00:00:01.000Z',
      JSON.stringify(duplicatedBundle),
    );
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    rmSync(path.join(copyFolder, 'project.sqlite-wal'), { force: true });
    rmSync(path.join(copyFolder, 'project.sqlite-shm'), { force: true });

    const archivePath = path.join(dir, 'derived-dup.joyarchive');
    await packProjectFolderArchive({
      projectFolder: copyFolder,
      projectsRoot: srcRoot,
      archivePath,
      encrypt: false,
    });
    const unpacked = await unpackProjectFolderArchive({
      archivePath,
      targetProjectsRoot: dstRoot,
      remix: false,
    });
    expect(unpacked.projectId).toBe(copyId);
  });
});
