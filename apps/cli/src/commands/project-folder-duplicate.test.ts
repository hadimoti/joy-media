import { createHash } from 'node:crypto';
import { closeSync, cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createFolderProject, importProjectFolderAsset, openProjectFolder, projectFolderName, readSavedProjectHeadFromDatabase,
  SqliteProjectFolderCatalog, SqliteProjectHeadStore, withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';
import * as persistence from '@joy-media/project-persistence/desktop';
import { withFolderDuplicateCleanup, FolderDuplicateCleanupFailure, FOLDER_DUPLICATE_CLEANUP_WARNING } from './project-folder-duplicate.js';
import * as duplicateRoute from './project-folder-duplicate.js';
import { CommandFailure } from '../utils/project-loader.js';
import { StaleProjectHeadError } from '@joy-media/project-persistence/desktop';

const roots: string[] = [];
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function inventory(root: string) {
  const files: { path: string; sha256: string }[] = [];
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push({ path: relative(root, path), sha256: sha(readFileSync(path)) });
    }
  }
  visit(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
function response(stdout: { mock: { calls: readonly (readonly unknown[])[] } }) {
  const value = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
  return value.ok === true ? value.result : value.ok === false ? value.error : value;
}
function records(database: string) {
  const catalog = new SqliteProjectFolderCatalog(database, { readOnly: true });
  try { return catalog.list(); } finally { catalog.close(); }
}
async function fixture(missingOriginal = false, declaredBytes?: number) {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-duplicate-test-')); roots.push(root);
  const database = join(root, 'profile.sqlite3');
  const projects = join(root, 'projects'); mkdirSync(projects);
  const id = 'source-folder';
  const now = '2026-11-29T00:00:00.000Z';
  const bytes = Buffer.from('fixture-owned-original');
  const asset = { id: 'original-audio', kind: 'audio' as const, displayName: 'sample.wav',
    bytes: declaredBytes ?? bytes.length, sha256: sha(bytes) };
  const offline = { id: 'unresolved-import-offline', kind: 'image' as const, displayName: 'missing.png',
    originalIdentity: { state: 'unresolved-import' as const } };
  const empty = createEmptyEditorProject({ projectId: id, title: 'Source', now, width: 640, height: 360, fps: 30 });
  const timeline = { ...empty.timeline, compositions: { root: { ...empty.timeline.compositions.root!,
    tracks: empty.timeline.compositions.root!.tracks.map(track => track.family === 'audio' ? {
      ...track, clips: [{ id: 'audio-clip', kind: 'video' as const, assetId: asset.id,
        startUs: 0, durationUs: 1000000, sourceInUs: 0 }],
    } : track) }} };
  const bundle = { timeline, visual: { ...empty.visual, assets: { [asset.id]: asset, [offline.id]: offline } },
    lookInstances: emptyLookInstancesDocument(id) };
  const created = await createFolderProject({ catalogPath: database, projectsRoot: projects, title: 'Source',
    commit: { projectId: id, requestKey: 'source-fixture', expectedRevision: null, policyDigest: 'test',
      operationDigest: 'source-fixture', bundle },
    originals: missingOriginal ? [] : [{ assetId: asset.id, bytes }],
  });
  if (!created.ok) throw new Error(created.message);
  const record = records(database)[0]!;
  return { root, database, projects, id, revision: created.value.revision, source: record.root, bundle, asset, bytes };
}
async function editTitle(database: string, id: string, title: string) {
  const record = records(database).find(row => row.projectId === id)!;
  const opened = await openProjectFolder(record.root, id, 'write', undefined, record.binding);
  if (!opened.ok) throw new Error(opened.message);
  try {
    const result = await withProjectFolderOperation(opened.value, id, true, db => {
      const head = readSavedProjectHeadFromDatabase(db, id)!;
      const store = new SqliteProjectHeadStore({ database: db });
      try { return store.commit({ projectId: id, requestKey: 'later-' + id, expectedRevision: head.revision,
        policyDigest: 'test', operationDigest: 'later-edit',
        bundle: { ...head.bundle, visual: { ...head.bundle.visual, title } } }); }
      finally { store.close(); }
    });
    if (!result.ok) throw new Error(result.message);
    return result.value.resultingRevision;
  } finally { await opened.value.close(); }
}
function args(f: Awaited<ReturnType<typeof fixture>>) {
  return ['project','duplicate',f.id,'Duplicate','--expected-revision',f.revision,
    '--idempotency-key','dup-key','--apply','--sqlite-path',f.database,'--json'];
}

describe('saved folder project duplication', () => {
  it('creates independently owned media and preserves an exact replay after later edits', async () => {
    const f = await fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const before = inventory(f.source);
    expect(await runCli(args(f))).toBe(0);
    const result = response(stdout);
    expect(result).toMatchObject({ kind: 'project-duplicated', sourceProjectId: f.id,
      sourceRevision: f.revision, title: 'Duplicate', baseRevision: null, replayed: false });
    expect(result.projectId).not.toBe(f.id);
    const rows = records(f.database); expect(rows).toHaveLength(2);
    const target = rows.find(x => x.projectId === result.projectId)!;
    expect(target.root).not.toBe(f.source);
    expect(readFileSync(join(target.root, 'assets', f.asset.sha256 + '.bin'))).toEqual(f.bytes);
    expect(inventory(f.source)).toEqual(before);
    const opened = await openProjectFolder(target.root, result.projectId, 'read-only', undefined, target.binding);
    if (!opened.ok) throw new Error(opened.message);
    try {
      const head = await withProjectFolderOperation(opened.value, result.projectId, false, db =>
        readSavedProjectHeadFromDatabase(db, result.projectId));
      expect(head).toMatchObject({ ok: true, value: { revision: result.resultingRevision,
        bundle: { timeline: { ...f.bundle.timeline, id: result.projectId },
          visual: { id: result.projectId, title: 'Duplicate', assets: f.bundle.visual.assets },
          lookInstances: { ...f.bundle.lookInstances, id: result.projectId } } } });
    } finally { await opened.value.close(); }
    await editTitle(f.database, f.id, 'Later source');
    const later = await editTitle(f.database, result.projectId, 'Later duplicate');
    const sourceAfter = inventory(f.source), targetAfter = inventory(target.root);
    expect(await runCli(args(f))).toBe(0);
    expect(response(stdout)).toMatchObject({ projectId: result.projectId,
      resultingRevision: result.resultingRevision, replayed: true });
    expect(await runCli(['project','show',result.projectId,'--sqlite-path',f.database,'--json'])).toBe(0);
    expect(response(stdout)).toMatchObject({ id: result.projectId, revision: later, title: 'Later duplicate' });
    expect(await runCli(args(f).map(x => x === 'Duplicate' ? 'Different' : x))).toBe(1);
    expect(response(stdout)).toMatchObject({ code: 'PROJECT_HEAD_REQUEST_CONFLICT' });
    expect(inventory(f.source)).toEqual(sourceAfter); expect(inventory(target.root)).toEqual(targetAfter);
  });

  it('streams an original beyond the former 128 MiB cap with independent matching digests', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-stream-duplicate-test-')); roots.push(root);
    const database = join(root, 'profile.sqlite3');
    const projects = join(root, 'projects'); mkdirSync(projects);
    const id = 'large-source';
    const file = join(root, 'large.wav');
    const dataBytes = 129 * 1024 * 1024;
    const header = Buffer.alloc(44);
    header.write('RIFF'); header.writeUInt32LE(dataBytes+36, 4); header.write('WAVEfmt ',8);
    header.writeUInt32LE(16,16); header.writeUInt16LE(1,20); header.writeUInt16LE(2,22);
    header.writeUInt32LE(48000,24); header.writeUInt32LE(192000,28);
    header.writeUInt16LE(4,32); header.writeUInt16LE(16,34);
    header.write('data',36); header.writeUInt32LE(dataBytes,40);
    const chunk = Buffer.alloc(1024 * 1024, 7);
    const hasher = createHash('sha256');
    const fd = openSync(file,'wx');
    try {
      writeSync(fd,header); hasher.update(header);
      for(let i=0; i<dataBytes/chunk.length; i++) { writeSync(fd,chunk); hasher.update(chunk); }
    } finally { closeSync(fd); }
    const asset = { id: 'large-audio', kind: 'audio' as const, displayName: 'large.wav',
      bytes: dataBytes+header.length, sha256: hasher.digest('hex'), descriptor: { mimeType: 'audio/wav' } };
    const empty = createEmptyEditorProject({ projectId: id, title: 'Large Source',
      now: '2026-11-29T00:00:00Z', width: 640, height: 360, fps: 30 });
    const bundle = { timeline: empty.timeline, visual: { ...empty.visual, assets: { [asset.id]: asset } },
      lookInstances: emptyLookInstancesDocument(id) };
    const created = await createFolderProject({ catalogPath: database, projectsRoot: projects, title: 'Large Source',
      commit: { projectId: id, requestKey: 'large-fixture', expectedRevision: null, policyDigest: 'test',
        operationDigest: 'large-fixture', bundle } });
    if(!created.ok) throw new Error(created.message);
    const source = records(database)[0]!;
    const opened = await openProjectFolder(source.root,id,'write',undefined,source.binding);
    if(!opened.ok) throw new Error(opened.message);
    try {
      expect(await importProjectFolderAsset(opened.value,{ id: asset.id, kind: asset.kind,
        displayName: asset.displayName, path: file, expectedSha256: asset.sha256, expectedBytes: asset.bytes }))
        .toMatchObject({ok:true});
    } finally { await opened.value.close(); }
    const digest = async (path: string) => {
      const h = createHash('sha256');
      for await (const b of createReadStream(path)) h.update(b);
      return h.digest('hex');
    };
    const stdout = vi.spyOn(process.stdout,'write').mockReturnValue(true);
    vi.spyOn(process.stderr,'write').mockReturnValue(true);
    const command = ['project','duplicate',id,'Large Duplicate','--expected-revision',created.value.revision,
      '--idempotency-key','large-dup','--apply','--sqlite-path',database,'--json'];
    expect(await runCli(command)).toBe(0);
    const result = response(stdout);
    const target = records(database).find(row => row.projectId===result.projectId)!;
    expect(target.projectId).not.toBe(id);
    for(const folder of [source.root,target.root]) {
      const path=join(folder,'assets',asset.sha256+'.bin');
      expect(statSync(path).size).toBe(asset.bytes);
      expect(await digest(path)).toBe(asset.sha256);
    }
    expect(await runCli(command)).toBe(0);
    expect(response(stdout)).toMatchObject({projectId:result.projectId,replayed:true});
  }, 60000);

  it('retains a confirmed duplicate receipt if application cleanup reports failure', async () => {
    const receipt = { resultingRevision: 'revision-confirmed', replayed: false };
    const cleanup = vi.fn(async () => { throw new Error('cleanup not confirmed'); });
    expect(await withFolderDuplicateCleanup(async () => receipt, cleanup)).toEqual({
      ...receipt, cleanupWarning: true,
    });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(await withFolderDuplicateCleanup(async () => receipt, async () => {})).toEqual(receipt);
  });

  it('retains the primary failure if application cleanup also reports failure', async () => {
    const primary = new Error('primary');
    const cleanup = vi.fn(async () => { throw new Error('cleanup'); });
    const result = await withFolderDuplicateCleanup(async () => { throw primary; }, cleanup)
      .catch((error: unknown) => error);
    expect(result).toBeInstanceOf(FolderDuplicateCleanupFailure);
    expect((result as FolderDuplicateCleanupFailure).primary).toBe(primary);
    expect(cleanup).toHaveBeenCalledOnce();
    await expect(withFolderDuplicateCleanup(async () => { throw primary; }, async () => {})).rejects.toBe(primary);
  });

  it('reports an application cleanup warning with a confirmed CLI result and no spurious failure', async () => {
    const f = await fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(duplicateRoute, 'tryDuplicateFolderProject').mockResolvedValueOnce({
      resultingRevision: 'revision-confirmed', replayed: false, cleanupWarning: true,
    });
    expect(await runCli(args(f))).toBe(0);
    expect(response(stdout)).toMatchObject({
      kind: 'project-duplicated', resultingRevision: 'revision-confirmed', cleanupWarning: true,
      warnings: [FOLDER_DUPLICATE_CLEANUP_WARNING],
    });
  });

  it('preserves the primary CLI failure code and stale revision when cleanup is unconfirmed', async () => {
    const f = await fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const route = vi.spyOn(duplicateRoute, 'tryDuplicateFolderProject');
    route.mockRejectedValueOnce(new FolderDuplicateCleanupFailure(new CommandFailure('PROJECT_FOLDER_MISSING', 'Missing source.')));
    expect(await runCli(args(f))).toBe(1);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      ok: false, error: { code: 'PROJECT_FOLDER_MISSING', message: 'The saved project, plan, or media failed validation.' },
      warnings: [FOLDER_DUPLICATE_CLEANUP_WARNING],
    });
    route.mockRejectedValueOnce(new FolderDuplicateCleanupFailure(new StaleProjectHeadError('revision-current')));
    expect(await runCli(args(f))).toBe(1);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      ok: false, error: { code: 'STALE_REVISION', currentRevision: 'revision-current' },
      warnings: [FOLDER_DUPLICATE_CLEANUP_WARNING],
    });
  });

  it('propagates destination creation cleanup warnings without erasing the duplicate receipt or conflict', async () => {
    const f = await fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const create = vi.spyOn(persistence, 'createFolderProject');
    create.mockResolvedValueOnce({ ok: true, value: { projectId: 'duplicate-' + sha(JSON.stringify([f.id, 'dup-key'])), revision: 'revision-destination', replayed: false }, cleanupWarning: true });
    expect(await runCli(args(f))).toBe(0);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      ok: true, result: { resultingRevision: 'revision-destination', cleanupWarning: true }, warnings: [FOLDER_DUPLICATE_CLEANUP_WARNING],
    });
    create.mockResolvedValueOnce({ ok: false, code: 'changed', message: 'Conflict', reservationConflict: true, cleanupWarning: true });
    expect(await runCli(args(f))).toBe(1);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
      ok: false, error: { code: 'PROJECT_HEAD_REQUEST_CONFLICT' }, warnings: [FOLDER_DUPLICATE_CLEANUP_WARNING],
    });
  });

  it('reports the individual original size cap without provisioning a fresh catalog', async () => {
    const f = await fixture(true, 5 * 1024 ** 3 + 1);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const fresh = join(f.root, 'new-profile', 'fresh.sqlite3');
    const destination = join(f.root, 'destination'); mkdirSync(destination);
    const before = inventory(f.source);
    const command = args(f).map(x => x === f.database ? fresh : x)
      .concat('--project-folder', f.source, '--projects-root', destination);
    expect(await runCli(command)).toBe(1);
    expect(response(stdout)).toMatchObject({ code: 'PROJECT_DUPLICATE_MEDIA_LIMIT' });
    expect(existsSync(join(f.root, 'new-profile'))).toBe(false);
    expect(readdirSync(destination)).toEqual([]);
    expect(inventory(f.source)).toEqual(before);
  });

  it('refuses stale, unapproved, and unavailable-original requests without new projects', async () => {
    const f = await fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const before = inventory(f.source);
    expect(await runCli(args(f).filter(x => x !== '--apply'))).not.toBe(0);
    expect(await runCli(args(f).map(x => x === f.revision ? 'revision-stale' : x))).toBe(1);
    expect(response(stdout).code).toMatch(/STALE/);
    expect(records(f.database)).toHaveLength(1);
    expect(inventory(f.source)).toEqual(before);
    const absent = await fixture(true);
    const absentBefore = inventory(absent.source);
    expect(await runCli(args(absent))).toBe(1);
    expect(response(stdout).code).toBe('PROJECT_FOLDER_MISSING');
    expect(records(absent.database)).toHaveLength(1);
    expect(inventory(absent.source)).toEqual(absentBefore);
  });

  it('refuses a missing destination or pre-existing name before creating a fresh catalog', async () => {
    const f = await fixture();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const fresh = join(f.root, 'new-profile', 'fresh.sqlite3');
    const destination = join(f.root, 'destination');
    const command = args(f).map(x => x === f.database ? fresh : x)
      .concat('--project-folder', f.source, '--projects-root', destination);
    const before = inventory(f.source);
    expect(await runCli(command)).toBe(2);
    expect(response(stdout).code).toBe('USAGE');
    expect(existsSync(join(f.root, 'new-profile'))).toBe(false);
    mkdirSync(destination);
    const targetId = 'duplicate-' + sha(JSON.stringify([f.id, 'dup-key']));
    const occupied = join(destination, projectFolderName('Duplicate', targetId));
    mkdirSync(occupied);
    expect(await runCli(command)).toBe(1);
    expect(response(stdout).code).toBe('PROJECT_DUPLICATE_ID_CONFLICT');
    expect(existsSync(join(f.root, 'new-profile'))).toBe(false);
    expect(readdirSync(occupied)).toEqual([]);
    expect(inventory(f.source)).toEqual(before);
    expect(records(f.database)).toHaveLength(1);
  });

  it('duplicates an explicitly selected closed copy into a fresh catalog and existing destination', async () => {
    const f = await fixture();
    const held = join(f.root, 'Held copy.joyproj'); cpSync(f.source, held, { recursive: true });
    const destination = join(f.root, 'new-projects'); mkdirSync(destination);
    const fresh = join(f.root, 'fresh.sqlite3');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const before = inventory(held);
    const command = args(f).map(x => x === f.database ? fresh : x)
      .concat('--project-folder', held, '--projects-root', destination);
    expect(await runCli(command)).toBe(0);
    const result = response(stdout);
    expect(result.kind).toBe('project-duplicated');
    const rows = records(fresh);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.projectId).toBe(result.projectId);
    expect(readFileSync(join(rows[0]!.root, 'assets', f.asset.sha256 + '.bin'))).toEqual(f.bytes);
    expect(inventory(held)).toEqual(before); expect(records(f.database)).toHaveLength(1);
    expect(existsSync(join(held, 'fresh.sqlite3'))).toBe(false);
  });
});
