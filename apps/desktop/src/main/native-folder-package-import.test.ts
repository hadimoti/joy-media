import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { SqliteProjectFolderCatalog } from '@joy-media/project-persistence/desktop';
import { createNativeFolderPackageImport } from './native-folder-package-import.js';
import {
  createProjectFolderWorkerRuntime,
  createProjectFolderPackageWorkerRuntime,
} from '../store/project-folder-worker.js';
import type {
  ProjectFolderOperation,
  ProjectFolderWorkerResponse,
} from '../store/project-folder-worker-protocol.js';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const roots: string[] = [];
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const prepare = {
  version: 1,
  action: 'prepare',
  projectId: 'package-target',
  requestKey: 'package-request',
} as const;
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'joy-native-package-adapter-'));
  roots.push(root);
  const time = '2026-11-29T00:00:00.000Z';
  const sourceId = 'package-source';
  const bytes = Buffer.alloc(44 + 960);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(48000, 24);
  bytes.writeUInt32LE(96000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(960, 40);
  const audio = {
    id: 'audio',
    kind: 'audio' as const,
    displayName: 'voice.wav',
    sha256: sha(bytes),
    bytes: bytes.length,
  };
  const missing = { id: 'offline', kind: 'image' as const, displayName: 'offline.png' };
  const base = createEmptyEditorProject({
    projectId: sourceId,
    title: 'Package fixture',
    now: time,
    width: 640,
    height: 360,
    fps: 30,
  });
  const visual = { ...base.visual, assets: { [audio.id]: audio, [missing.id]: missing } };
  const timeline = {
    ...base.timeline,
    compositions: {
      root: {
        ...base.timeline.compositions.root!,
        tracks: base.timeline.compositions.root!.tracks.map((track) =>
          track.family === 'audio'
            ? {
                ...track,
                clips: [
                  {
                    id: 'clip-audio',
                    kind: 'video' as const,
                    assetId: audio.id,
                    startUs: 0,
                    durationUs: 10000,
                    sourceInUs: 0,
                  },
                ],
              }
            : track,
        ),
      },
    },
  };
  const pkg = {
    format: 'joy-media-project',
    schemaVersion: 1,
    app: 'JOY Media',
    exportedAt: time,
    source: { id: sourceId, title: visual.title, createdAt: time, updatedAt: time },
    documents: { timeline, visual, lookInstances: emptyLookInstancesDocument(sourceId) },
    media: [
      { asset: audio, status: 'embedded', dataBase64: bytes.toString('base64') },
      { asset: missing, status: 'missing', missingReason: 'unavailable' },
    ],
  };
  const serialized = JSON.stringify(pkg);
  const path = join(root, 'fixture.joyproject.json');
  writeFileSync(path, serialized, { flag: 'wx' });
  const config = {
    catalogPath: join(root, 'catalog.sqlite3'),
    projectsRoot: join(root, 'projects'),
  };
  const runtime = createProjectFolderWorkerRuntime(config);
  const packageRuntime = createProjectFolderPackageWorkerRuntime(config);
  const request = async (
    projectId: string,
    operation: ProjectFolderOperation,
    payload: unknown,
  ): Promise<ProjectFolderWorkerResponse> => {
    const reply = await (operation.startsWith('package.') ? packageRuntime : runtime).dispatch({
      version: 1,
      requestId: randomUUID(),
      projectId,
      operation,
      payload,
    });
    if (reply === undefined) throw new Error('Worker refused envelope');
    return reply;
  };
  cleanups.push(async () => {
    await packageRuntime.dispatch({
      version: 1,
      requestId: randomUUID(),
      projectId: 'worker-control',
      operation: 'shutdown',
      payload: {},
    });
    await request('worker-control', 'shutdown', {});
  });
  const choose = vi.fn(async (): Promise<string | undefined> => path);
  const worker = { request: vi.fn(request) };
  const controller = createNativeFolderPackageImport({ worker, choosePackage: choose });
  return {
    root,
    path,
    bytes,
    serialized,
    digest: sha(serialized),
    config,
    choose,
    worker,
    controller,
    request,
  };
}
function rows(catalogPath: string) {
  const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
  try {
    return catalog.list();
  } finally {
    catalog.close();
  }
}
function inventory(root: string): Buffer[] {
  const result: Buffer[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...inventory(path));
    else if (entry.isFile()) result.push(readFileSync(path));
  }
  return result;
}
type Prepared = {
  kind: 'prepared';
  token: string;
  projectId: string;
  requestKey: string;
  contentDigest: string;
};
async function selected(
  f: ReturnType<typeof fixture>,
  input: unknown = prepare,
): Promise<Prepared> {
  const value = (await f.controller.invoke(input)) as Prepared;
  expect(value.kind).toBe('prepared');
  expect(value.contentDigest).toBe(f.digest);
  expect(value.token).toMatch(/^[a-f0-9]{48}$/u);
  return value;
}
function apply(p: Prepared) {
  return {
    version: 1,
    action: 'apply',
    projectId: p.projectId,
    requestKey: p.requestKey,
    contentDigest: p.contentDigest,
    token: p.token,
  };
}

describe('native folder package adapter', () => {
  it('prepares without publication, creates owned originals and replays one exact receipt after controller restart', async () => {
    const f = fixture();
    const p = await selected(f);
    expect(p).toMatchObject({ media: { embedded: 1, missing: 1, verifiedBytes: f.bytes.length } });
    expect(p).not.toHaveProperty('stamp');
    expect(p).not.toHaveProperty('path');
    expect(rows(f.config.catalogPath)).toHaveLength(0);
    expect(existsSync(f.config.projectsRoot)).toBe(false);
    const confirmed = (await f.controller.invoke(apply(p))) as { kind: string; revision: string };
    expect(confirmed).toMatchObject({
      kind: 'confirmed',
      baseRevision: null,
      projectId: p.projectId,
      requestKey: p.requestKey,
      contentDigest: f.digest,
      replayed: false,
      revision: expect.any(String),
    });
    const registered = rows(f.config.catalogPath);
    expect(registered).toHaveLength(1);
    expect(registered[0]!.projectId).toBe(p.projectId);
    expect(inventory(registered[0]!.root).filter((b) => sha(b) === sha(f.bytes))).toHaveLength(1);
    const read = await f.request(p.projectId, 'head.read', {});
    expect(read).toMatchObject({
      ok: true,
      value: {
        kind: 'bound',
        value: {
          revision: confirmed.revision,
          bundle: { visual: { id: p.projectId }, lookInstances: { id: p.projectId } },
        },
      },
    });
    if (!read.ok) throw new Error('missing head');
    const head = (
      read.value as {
        value: {
          bundle: {
            visual: {
              assets: Record<
                string,
                { id: string; kind: string; sha256?: string; originalIdentity?: unknown }
              >;
            };
          };
        };
      }
    ).value;
    const assets = Object.values(head.bundle.visual.assets);
    expect(assets.find((a) => a.kind === 'audio')).toMatchObject({
      id: expect.stringMatching(/^asset-/u),
      sha256: sha(f.bytes),
    });
    expect(assets.find((a) => a.kind === 'image')).toMatchObject({
      id: expect.stringMatching(/^unresolved-import-/u),
      originalIdentity: { state: 'unresolved-import' },
    });
    await f.request(p.projectId, 'close', {});
    const restarted = createNativeFolderPackageImport({
      worker: f.worker,
      choosePackage: f.choose,
    });
    const resumed = (await restarted.invoke({
      ...prepare,
      expectedPackageDigest: f.digest,
    })) as Prepared;
    expect(resumed.kind).toBe('prepared');
    const replay = await restarted.invoke(apply(resumed));
    expect(replay).toMatchObject({
      kind: 'confirmed',
      revision: confirmed.revision,
      replayed: true,
    });
    expect(rows(f.config.catalogPath)).toEqual(registered);
    expect(
      await restarted.invoke({
        ...apply(resumed),
        action: 'acknowledge',
        revision: confirmed.revision,
      }),
    ).toMatchObject({ kind: 'released' });
    expect(readFileSync(f.path, 'utf8')).toBe(f.serialized);
  });
  it('refuses renderer paths and stale tokens; cancel never creates a project', async () => {
    const f = fixture();
    expect(await f.controller.invoke({ ...prepare, path: f.path })).toMatchObject({
      kind: 'refused',
      code: 'INVALID_REQUEST',
    });
    expect(f.choose).not.toHaveBeenCalled();
    f.choose.mockResolvedValueOnce(undefined);
    expect(await f.controller.invoke(prepare)).toMatchObject({ kind: 'canceled' });
    expect(f.worker.request).not.toHaveBeenCalled();
    const p = await selected(f);
    expect(await f.controller.invoke({ ...apply(p), token: '0'.repeat(48) })).toMatchObject({
      kind: 'refused',
      code: 'SELECTION_UNAVAILABLE',
    });
    expect(await f.controller.invoke({ ...apply(p), action: 'cancel' })).toMatchObject({
      kind: 'canceled',
    });
    expect(await f.controller.invoke(apply(p))).toMatchObject({
      kind: 'refused',
      code: 'SELECTION_UNAVAILABLE',
    });
    expect(rows(f.config.catalogPath)).toHaveLength(0);
  });
  it('fails closed if the selected bytes change between prepare and apply', async () => {
    const f = fixture();
    const p = await selected(f);
    writeFileSync(f.path, f.serialized + ' ');
    expect(await f.controller.invoke(apply(p))).toMatchObject({
      kind: 'refused',
      code: 'PROJECT_PACKAGE_FILE_CHANGED',
    });
    expect(rows(f.config.catalogPath)).toHaveLength(0);
    expect(existsSync(f.config.projectsRoot)).toBe(false);
  });
  it('retains the request after a lost reply and blocks unrelated identities until exact replay and acknowledgement', async () => {
    const f = fixture();
    const p = await selected(f);
    f.worker.request
      .mockImplementationOnce(f.request)
      .mockImplementationOnce(async (projectId, operation, payload) => {
        expect(operation).toBe('package.publish');
        const reply = await f.request(projectId, operation, payload);
        expect(reply).toMatchObject({ ok: true, value: { kind: 'confirmed' } });
        throw new Error('simulated lost IPC reply after ordinary successful publication');
      });
    expect(await f.controller.invoke(apply(p))).toMatchObject({
      kind: 'pending',
      contentDigest: f.digest,
    });
    expect(rows(f.config.catalogPath)).toHaveLength(1);
    expect(await f.controller.invoke({ ...apply(p), action: 'cancel' })).toMatchObject({
      kind: 'pending',
    });
    expect(await f.controller.invoke({ ...prepare, projectId: 'another-project' })).toMatchObject({
      kind: 'refused',
      code: 'RECONCILIATION_REQUIRED',
    });
    f.controller.revoke();
    expect(await f.controller.invoke(apply(p))).toMatchObject({
      kind: 'pending',
      code: 'SELECTION_UNAVAILABLE',
    });
    const resumed = await selected(f, { ...prepare, expectedPackageDigest: f.digest });
    const replay = (await f.controller.invoke(apply(resumed))) as {
      kind: string;
      revision: string;
    };
    expect(replay).toMatchObject({ kind: 'confirmed', replayed: true });
    expect(rows(f.config.catalogPath)).toHaveLength(1);
    const next = await selected(f, { ...prepare, expectedPackageDigest: f.digest });
    expect(
      await f.controller.invoke({
        ...apply(next),
        action: 'acknowledge',
        revision: replay.revision,
      }),
    ).toMatchObject({ kind: 'pending', code: 'RECONCILIATION_REQUIRED' });
    expect(await f.controller.invoke(apply(next))).toMatchObject({
      kind: 'confirmed',
      revision: replay.revision,
      replayed: true,
    });
    expect(
      await f.controller.invoke({ ...apply(next), action: 'acknowledge', revision: 'wrong' }),
    ).toMatchObject({ kind: 'pending' });
    expect(
      await f.controller.invoke({
        ...apply(next),
        action: 'acknowledge',
        revision: replay.revision,
      }),
    ).toMatchObject({ kind: 'released' });
  });
  it('rejects a prepare after owner revocation, and fences simultaneous apply and shutdown', async () => {
    const f = fixture();
    let resolveChooser!: (p: string) => void;
    f.choose.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveChooser = resolve;
        }),
    );
    const preparing = f.controller.invoke(prepare);
    f.controller.revoke();
    resolveChooser(f.path);
    expect(await preparing).toMatchObject({ kind: 'refused', code: 'OWNER_REVOKED' });
    expect(f.worker.request).not.toHaveBeenCalled();
    const p = await selected(f);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const published = new Promise<void>((resolve) => {
      started = resolve;
    });
    f.worker.request
      .mockImplementationOnce(f.request)
      .mockImplementationOnce(async (projectId, operation, payload) => {
        expect(operation).toBe('package.publish');
        started();
        await gate;
        return f.request(projectId, operation, payload);
      });
    const first = f.controller.invoke(apply(p));
    expect(await f.controller.invoke(apply(p))).toMatchObject({
      kind: 'pending',
      code: 'IMPORT_IN_PROGRESS',
    });
    await published;
    expect(f.controller.hasPublication()).toBe(true);
    const stopping = f.controller.stop();
    expect(await f.controller.invoke(prepare)).toMatchObject({
      kind: 'refused',
      code: 'IMPORT_BUSY',
    });
    release();
    expect(await first).toMatchObject({ kind: 'confirmed' });
    await stopping;
    expect(f.controller.hasPublication()).toBe(false);
    expect(rows(f.config.catalogPath)).toHaveLength(1);
  });
  it('never treats a malformed worker receipt as confirmation', async () => {
    const f = fixture();
    const p = await selected(f);
    f.worker.request.mockImplementationOnce(f.request).mockResolvedValueOnce({
      version: 1,
      requestId: 'bad',
      ok: true,
      value: {
        ...p,
        kind: 'confirmed',
        version: 1,
        revision: 'made-up',
        baseRevision: null,
        replayed: false,
        contentDigest: '0'.repeat(64),
      },
    });
    expect(await f.controller.invoke(apply(p))).toMatchObject({
      kind: 'pending',
      code: 'INVALID_CREATION_RECEIPT',
    });
    expect(rows(f.config.catalogPath)).toHaveLength(0);
    expect(await f.controller.invoke({ ...prepare, projectId: 'another-project' })).toMatchObject({
      kind: 'refused',
      code: 'RECONCILIATION_REQUIRED',
    });
  });

  it.each([{ cleanupWarning: false }, { cleanupWarning: null }, { unexpected: true }])(
    'rejects a malformed otherwise-matching confirmation and cannot acknowledge it: %o',
    async (extra) => {
      const f = fixture();
      const p = await selected(f);
      f.worker.request.mockImplementationOnce(f.request).mockImplementationOnce(async (...args) => {
        const reply = await f.request(...args);
        expect(reply.ok).toBe(true);
        if (!reply.ok) throw new Error('expected confirmation');
        return { ...reply, value: { ...(reply.value as object), ...extra } };
      });
      expect(await f.controller.invoke(apply(p))).toMatchObject({
        kind: 'pending',
        code: 'INVALID_CREATION_RECEIPT',
      });
      expect(
        await f.controller.invoke({ ...apply(p), action: 'acknowledge', revision: 'made-up' }),
      ).toMatchObject({ kind: 'pending', code: 'RECONCILIATION_REQUIRED' });
      expect(rows(f.config.catalogPath)).toHaveLength(1);
      expect(await f.controller.invoke(apply(p))).toMatchObject({
        kind: 'confirmed',
        replayed: true,
      });
    },
  );

  it('refuses a different file identity even with the same approved bytes', async () => {
    const f = fixture();
    const p = await selected(f);
    renameSync(f.path, join(f.root, 'old-fixture.joyproject.json'));
    writeFileSync(f.path, f.serialized, { flag: 'wx' });
    expect(await f.controller.invoke(apply(p))).toMatchObject({
      kind: 'refused',
      code: 'PROJECT_PACKAGE_FILE_CHANGED',
    });
    expect(rows(f.config.catalogPath)).toHaveLength(0);
    expect(f.worker.request.mock.calls.some((call) => call[1] === 'package.publish')).toBe(false);
  });

  it('stops immediately during read-only verification and never publishes its late reply', async () => {
    const f = fixture();
    const p = await selected(f);
    let release!: () => void;
    let markStarted!: () => void;
    let markFinished!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const finished = new Promise<void>((resolve) => {
      markFinished = resolve;
    });
    f.worker.request.mockImplementationOnce(async (projectId, operation, payload) => {
      expect(operation).toBe('package.verify');
      markStarted();
      await gate;
      try {
        return await f.request(projectId, operation, payload);
      } finally {
        markFinished();
      }
    });
    const first = f.controller.invoke(apply(p));
    await started;
    expect(f.controller.hasPublication()).toBe(false);
    await f.controller.stop();
    expect(await first).toMatchObject({ kind: 'pending', code: 'OWNER_REVOKED' });
    release();
    await finished;
    expect(f.worker.request.mock.calls.some((call) => call[1] === 'package.publish')).toBe(false);
    expect(rows(f.config.catalogPath)).toHaveLength(0);
  });

  it('bounds verification wait without admitting publication', async () => {
    const f = fixture();
    const controller = createNativeFolderPackageImport({
      worker: f.worker,
      choosePackage: f.choose,
      verificationTimeoutMs: 1000,
    });
    const p = await selected({ ...f, controller });
    let release!: () => void;
    let markFinished!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const finished = new Promise<void>((resolve) => {
      markFinished = resolve;
    });
    f.worker.request.mockImplementationOnce(async (projectId, operation, payload) => {
      expect(operation).toBe('package.verify');
      await gate;
      try {
        return await f.request(projectId, operation, payload);
      } finally {
        markFinished();
      }
    });
    expect(await controller.invoke(apply(p))).toMatchObject({
      kind: 'pending',
      code: 'VERIFICATION_TIMEOUT',
    });
    expect(controller.hasPublication()).toBe(false);
    release();
    await finished;
    expect(f.worker.request.mock.calls.some((call) => call[1] === 'package.publish')).toBe(false);
    expect(rows(f.config.catalogPath)).toHaveLength(0);
    await controller.stop();
  });

  it.each([
    { version: 1, kind: 'refused', code: 'PROJECT_PACKAGE_FILE_CHANGED', unexpected: true },
    { version: 1, kind: 'refused', code: 'UNKNOWN_PREPUBLICATION_ERROR' },
  ])('retains a malformed or unrecognized worker refusal during verification', async (value) => {
    const f = fixture();
    const p = await selected(f);
    f.worker.request.mockResolvedValueOnce({ version: 1, requestId: 'bad', ok: true, value });
    expect(await f.controller.invoke(apply(p))).toMatchObject({
      kind: 'pending',
      code: 'INVALID_VERIFICATION_RECEIPT',
    });
    expect(await f.controller.invoke({ ...prepare, projectId: 'another-project' })).toMatchObject({
      kind: 'refused',
      code: 'RECONCILIATION_REQUIRED',
    });
    expect(rows(f.config.catalogPath)).toHaveLength(0);
  });

  it('retains a malformed worker refusal after publication admission', async () => {
    const f = fixture();
    const p = await selected(f);
    f.worker.request.mockImplementationOnce(f.request).mockResolvedValueOnce({
      version: 1,
      requestId: 'bad',
      ok: true,
      value: { version: 1, kind: 'refused', code: 'PROJECT_ROOT_UNSAFE', unexpected: true },
    });
    expect(await f.controller.invoke(apply(p))).toMatchObject({
      kind: 'pending',
      code: 'INVALID_CREATION_RECEIPT',
    });
    expect(await f.controller.invoke({ ...prepare, projectId: 'another-project' })).toMatchObject({
      kind: 'refused',
      code: 'RECONCILIATION_REQUIRED',
    });
    expect(rows(f.config.catalogPath)).toHaveLength(0);
  });
});
