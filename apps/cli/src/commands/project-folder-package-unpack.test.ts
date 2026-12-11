import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { parseProjectPackage } from '@joy-media/project-persistence';
import {
  createFolderProject,
  openProjectFolder,
  readSavedProjectHeadFromDatabase,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';
import * as persistenceDesktop from '@joy-media/project-persistence/desktop';
import { FOLDER_CREATION_CLEANUP_WARNING } from '../utils/folder-cleanup-warning.js';

const roots: string[] = [];
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function waveBytes(): Buffer {
  // One short 48 kHz mono PCM recording, with a real RIFF/WAVE header.
  const samples = 480;
  const data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(48000, 24);
  data.writeUInt32LE(96000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++)
    data.writeInt16LE(Math.round(10000 * Math.sin((i * Math.PI) / 24)), 44 + i * 2);
  return data;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'joy-cli-folder-unpack-test-'));
  roots.push(root);
  const sourceId = 'source-package';
  const target = 'folder-import-target';
  const time = '2026-11-29T00:00:00.000Z';
  const bytes = waveBytes();
  const asset = {
    id: 'audio-original',
    kind: 'audio' as const,
    displayName: 'voice.wav',
    sha256: sha(bytes),
    bytes: bytes.length,
  };
  const missing = { id: 'offline-image', kind: 'image' as const, displayName: 'offline.png' };
  const base = createEmptyEditorProject({
    projectId: sourceId,
    title: 'Imported folder package',
    now: time,
    width: 640,
    height: 360,
    fps: 30,
  });
  const clip = {
    id: 'audio-clip',
    kind: 'video' as const,
    assetId: asset.id,
    startUs: 0,
    durationUs: 10000,
    sourceInUs: 0,
  };
  const timeline = {
    ...base.timeline,
    compositions: {
      root: {
        ...base.timeline.compositions.root!,
        tracks: base.timeline.compositions.root!.tracks.map((track) =>
          track.family === 'audio' ? { ...track, clips: [clip] } : track,
        ),
      },
    },
  };
  const visual = { ...base.visual, assets: { [asset.id]: asset, [missing.id]: missing } };
  const pkg = {
    format: 'joy-media-project',
    schemaVersion: 1,
    app: 'JOY Media',
    exportedAt: time,
    source: { id: sourceId, title: visual.title, createdAt: time, updatedAt: time },
    documents: { timeline, visual, lookInstances: emptyLookInstancesDocument(sourceId) },
    media: [
      { asset, status: 'embedded', dataBase64: bytes.toString('base64') },
      { asset: missing, status: 'missing', missingReason: 'unavailable' },
    ],
  };
  const packagePath = join(root, 'input.joyproject.json');
  const serialized = JSON.stringify(pkg);
  writeFileSync(packagePath, serialized, { flag: 'wx' });
  return {
    root,
    packagePath,
    digest: sha(serialized),
    bytes,
    asset,
    missing,
    target,
    database: join(root, 'profile', 'joy-media.sqlite3'),
    projectsRoot: join(root, 'projects'),
  };
}

function args(f: ReturnType<typeof fixture>) {
  return [
    'project',
    'package',
    'unpack',
    f.packagePath,
    '--project',
    f.target,
    '--idempotency-key',
    'folder-package-request',
    '--projects-root',
    f.projectsRoot,
    '--sqlite-path',
    f.database,
    '--json',
  ];
}

function inventory(root: string) {
  const found: { path: string; sha256: string }[] = [];
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) visit(p);
      else if (entry.isFile())
        found.push({ path: relative(root, p), sha256: sha(readFileSync(p)) });
    }
  }
  visit(root);
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

function response(stdout: { mock: { calls: readonly (readonly unknown[])[] } }) {
  const value = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
  return value.ok === true ? value.result : value.ok === false ? value.error : value;
}

function catalogFolder(f: ReturnType<typeof fixture>) {
  const catalog = new SqliteProjectFolderCatalog(f.database, { readOnly: true });
  try {
    const rows = catalog.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.projectId).toBe(f.target);
    expect(rows[0]?.binding).toBeDefined();
    return rows[0]!;
  } finally {
    catalog.close();
  }
}

describe('folder-target editable package import', () => {
  it('reports a confirmed package import or original refusal with the fixed creation cleanup warning', async () => {
    const f = fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const create = vi.spyOn(persistenceDesktop, 'createFolderProject');
    create.mockResolvedValueOnce({
      ok: true,
      value: { projectId: f.target, revision: 'revision-package', replayed: false },
      cleanupWarning: true,
    });
    const apply = [
      ...args(f),
      '--apply',
      '--expected-package-digest',
      f.digest,
      '--format',
      'json',
    ];
    expect(await runCli(apply)).toBe(0);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      ok: true,
      result: {
        kind: 'project-package-unpacked',
        resultingRevision: 'revision-package',
        cleanupWarning: true,
      },
      warnings: [FOLDER_CREATION_CLEANUP_WARNING],
    });
    create.mockResolvedValueOnce({
      ok: false,
      code: 'changed',
      message: 'Original conflict',
      reservationConflict: true,
      cleanupWarning: true,
    });
    expect(await runCli(apply)).toBe(1);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT' },
      warnings: [FOLDER_CREATION_CLEANUP_WARNING],
    });
  });

  it('prepares read-only, imports the owned original, and replays the exact folder receipt after a later edit', async () => {
    const f = fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await runCli(args(f))).toBe(0);
    expect(response(stdout)).toMatchObject({
      kind: 'project-package-unpack-prepared',
      projectId: f.target,
      contentDigest: f.digest,
      approvalRequired: true,
      media: { embedded: 1, missing: 1, verifiedBytes: f.bytes.length },
    });
    expect(existsSync(f.database)).toBe(false);
    expect(existsSync(f.projectsRoot)).toBe(false);
    const apply = [...args(f), '--apply', '--expected-package-digest', f.digest];
    expect(await runCli(apply)).toBe(0);
    const imported = response(stdout);
    expect(imported).toMatchObject({
      kind: 'project-package-unpacked',
      projectId: f.target,
      baseRevision: null,
      resultingRevision: expect.any(String),
      contentDigest: f.digest,
    });
    const record = catalogFolder(f);
    const opened = await openProjectFolder(
      record.root,
      f.target,
      'write',
      undefined,
      record.binding,
    );
    if (!opened.ok) throw new Error(opened.message);
    let laterRevision: string;
    try {
      const verified = await withProjectFolderOperation(opened.value, f.target, true, (db) => {
        const head = readSavedProjectHeadFromDatabase(db, f.target)!;
        expect(head.revision).toBe(imported.resultingRevision);
        const original = Object.values(head.bundle.visual.assets).find((a) => a.kind === 'audio')!;
        const missing = Object.values(head.bundle.visual.assets).find((a) => a.kind === 'image')!;
        expect(original.id).not.toBe(f.asset.id);
        expect(original.sha256).toBe(f.asset.sha256);
        expect(missing.id).toMatch(/^unresolved-import-/);
        expect(missing.originalIdentity).toEqual({ state: 'unresolved-import' });
        expect(head.bundle.timeline.compositions.root!.tracks[1]!.clips[0]).toMatchObject({
          assetId: original.id,
        });
        expect(head.bundle.lookInstances.id).toBe(f.target);
        const store = new SqliteProjectHeadStore({ database: db });
        try {
          return store.commit({
            projectId: f.target,
            requestKey: 'later-title',
            expectedRevision: head.revision,
            policyDigest: 'test',
            operationDigest: 'later-edit',
            bundle: { ...head.bundle, visual: { ...head.bundle.visual, title: 'Later title' } },
          });
        } finally {
          store.close();
        }
      });
      if (!verified.ok) throw new Error(verified.message);
      laterRevision = verified.value.resultingRevision;
    } finally {
      await opened.value.close();
    }
    const originalFile = join(record.root, 'assets', f.asset.sha256 + '.bin');
    expect(readFileSync(originalFile)).toEqual(f.bytes);
    const before = inventory(record.root);
    expect(await runCli(apply)).toBe(0);
    expect(response(stdout).resultingRevision).toBe(imported.resultingRevision);
    expect(inventory(record.root)).toEqual(before);
    expect(await runCli(['project', 'show', f.target, '--sqlite-path', f.database, '--json'])).toBe(
      0,
    );
    expect(response(stdout)).toMatchObject({
      source: 'folder',
      revision: laterRevision,
      title: 'Later title',
    });
    const repack = join(f.root, 'roundtrip.joyproject.json');
    expect(
      await runCli([
        'project',
        'package',
        'pack',
        f.target,
        '--sqlite-path',
        f.database,
        '--output',
        repack,
        '--json',
      ]),
    ).toBe(0);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(repack, 'utf8')));
    expect(pkg.media.find((m) => m.asset.kind === 'audio')).toMatchObject({
      status: 'embedded',
      dataBase64: f.bytes.toString('base64'),
    });
    expect(pkg.media.find((m) => m.asset.kind === 'image')).toMatchObject({ status: 'missing' });
    expect(sha(readFileSync(f.packagePath))).toBe(f.digest);
    expect(inventory(record.root)).toEqual(before);
  });

  it('refuses an unapproved digest and native-mode conflict without creating a destination', async () => {
    const f = fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runCli([...args(f), '--apply', '--expected-package-digest', '0'.repeat(64)])).toBe(
      1,
    );
    expect(response(stdout)).toMatchObject({ code: 'PROJECT_PACKAGE_DIGEST_MISMATCH' });
    expect(await runCli([...args(f), '--apply'])).toBe(1);
    expect(response(stdout)).toMatchObject({ code: 'PROJECT_PACKAGE_DIGEST_REQUIRED' });
    expect(await runCli([...args(f), '--native'])).not.toBe(0);
    expect(existsSync(f.database)).toBe(false);
    expect(existsSync(f.projectsRoot)).toBe(false);
  });

  it('refuses a different request for a completed folder ID, preserving its content', async () => {
    const f = fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const apply = [...args(f), '--apply', '--expected-package-digest', f.digest];
    expect(await runCli(apply)).toBe(0);
    const record = catalogFolder(f),
      before = inventory(record.root);
    expect(
      await runCli(apply.map((x) => (x === 'folder-package-request' ? 'different-request' : x))),
    ).toBe(1);
    expect(response(stdout)).toMatchObject({ code: 'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT' });
    expect(inventory(record.root)).toEqual(before);
    expect(catalogFolder(f).root).toBe(record.root);
  });

  it('rejects unsupported original metadata during both prepare and apply before any destination write', async () => {
    const f = fixture();
    const pkg = JSON.parse(readFileSync(f.packagePath, 'utf8'));
    pkg.documents.visual.assets[f.asset.id].displayName = 'x'.repeat(1025);
    pkg.media[0].asset.displayName = 'x'.repeat(1025);
    const serialized = JSON.stringify(pkg);
    writeFileSync(f.packagePath, serialized);
    const digest = sha(serialized);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runCli(args(f))).toBe(1);
    expect(response(stdout)).toMatchObject({ code: 'PROJECT_PACKAGE_INVALID' });
    expect(await runCli([...args(f), '--apply', '--expected-package-digest', digest])).toBe(1);
    expect(response(stdout)).toMatchObject({ code: 'PROJECT_PACKAGE_INVALID' });
    expect(existsSync(f.database)).toBe(false);
    expect(existsSync(f.projectsRoot)).toBe(false);
    expect(existsSync(join(f.root, 'profile'))).toBe(false);
  });

  it('reports a retained creation that needs reconciliation as storage failure, not ID conflict', async () => {
    const f = fixture();
    const service = vi.spyOn(persistenceDesktop, 'createFolderProject').mockResolvedValue({
      ok: false,
      code: 'changed',
      message: 'Completed project receipt is missing or changed; recovery is required',
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runCli([...args(f), '--apply', '--expected-package-digest', f.digest])).toBe(1);
    expect(service).toHaveBeenCalledTimes(1);
    expect(response(stdout)).toMatchObject({ code: 'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED' });
  });

  it('validates the initial original identity before reserving any project', async () => {
    const f = fixture();
    const { timeline, visual } = createEmptyEditorProject({
      projectId: f.target,
      title: 'Initial original validation',
      now: '2026-11-29T00:00:00Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const result = await createFolderProject({
      catalogPath: f.database,
      projectsRoot: f.projectsRoot,
      title: visual.title,
      commit: {
        projectId: f.target,
        requestKey: 'identity-validation',
        expectedRevision: null,
        policyDigest: 'test',
        operationDigest: 'test',
        bundle: {
          timeline,
          visual: { ...visual, assets: { [f.asset.id]: f.asset } },
          lookInstances: emptyLookInstancesDocument(f.target),
        },
      },
      originals: [{ assetId: f.asset.id, bytes: Buffer.alloc(f.bytes.length) }],
    });
    expect(result).toMatchObject({ ok: false, code: 'changed' });
    expect(existsSync(f.database)).toBe(false);
    expect(existsSync(f.projectsRoot)).toBe(false);
  });
});
