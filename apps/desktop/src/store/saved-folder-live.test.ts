import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  createFolderProject,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createProjectFolderWorkerDispatcher,
  createProjectFolderWorkerRuntime,
} from './project-folder-worker.js';
import { createSavedFolderOriginalControl } from './saved-folder-original-service.js';

it('revokes live preview on a same-size original change while export keeps its verified snapshot', async () => {
  const root = await mkdtemp(join(await realpath(qualifiedTestRoot()), 'joy-live-original-'));
  const projectsRoot = join(root, 'projects'),
    scratch = join(root, 'scratch'),
    catalogPath = join(root, 'catalog.sqlite');
  await mkdir(projectsRoot);
  await mkdir(scratch);
  const original = Buffer.from('synthetic original bytes');
  const changed = Buffer.alloc(original.length, 7);
  const sha256 = createHash('sha256').update(original).digest('hex');
  const asset = {
    id: 'media',
    kind: 'audio' as const,
    displayName: 'synthetic.wav',
    sha256,
    bytes: original.length,
    descriptor: { mimeType: 'audio/wav' },
  };
  const empty = createEmptyEditorProject({
    projectId: 'live-fixture',
    title: 'Live',
    now: '2026-12-05T00:00:00Z',
    width: 320,
    height: 180,
    fps: 30,
  });
  const bundle = {
    timeline: empty.timeline,
    visual: { ...empty.visual, assets: { media: asset } },
    lookInstances: emptyLookInstancesDocument('live-fixture'),
  };
  const created = await createFolderProject({
    catalogPath,
    projectsRoot,
    title: 'Live',
    commit: {
      projectId: 'live-fixture',
      requestKey: 'create',
      expectedRevision: null,
      policyDigest: 'test',
      operationDigest: 'test',
      bundle,
    },
    originals: [{ assetId: 'media', bytes: original }],
  });
  if (!created.ok) throw new Error(created.message);
  const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
  const folder = catalog.list()[0]!.root;
  catalog.close();
  const originalPath = join(folder, 'assets', `${sha256}.bin`);
  const fixedTime = new Date('2020-01-01T00:00:00.000Z');
  await utimes(originalPath, fixedTime, fixedTime);
  const before = await stat(originalPath, { bigint: true });
  const runtime = createProjectFolderWorkerRuntime({
    catalogPath,
    projectsRoot,
    previewScratchRoot: scratch,
  });
  let n = 0;
  const call = (operation: string, payload: unknown, projectId = 'live-fixture') =>
    runtime.dispatch({
      version: 1,
      requestId: `live-${++n}`,
      projectId,
      operation: operation as never,
      payload,
    });
  const control = createSavedFolderOriginalControl({
    request: (scope, operation, payload) => call(operation, payload, scope) as never,
  });
  try {
    const serviceOpened = await control.open('live-fixture', {
      assetId: 'media',
      revision: created.value.revision,
    });
    if (serviceOpened.kind !== 'opened' || !('token' in serviceOpened))
      throw new Error('Service fixture did not open');
    expect(await control.checkLive('live-fixture', serviceOpened.token)).toMatchObject({
      kind: 'current',
    });
    const opened = await call('media.export.original', {
      assetId: 'media',
      revision: created.value.revision,
    });
    const token = (opened as { value: { value: { token: string } } }).value.value.token;
    expect(await call('media.export.original.live', { token })).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'current' } },
    });
    await writeFile(originalPath, changed);
    await utimes(originalPath, fixedTime, fixedTime);
    const after = await stat(originalPath, { bigint: true });
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(after.ctimeNs).not.toBe(before.ctimeNs);
    expect(await control.checkLive('live-fixture', serviceOpened.token)).toMatchObject({
      kind: 'changed',
    });
    expect(
      (
        await control.serve(
          new Request(
            `joy-media-app://renderer/_joy-saved-folder-original/${serviceOpened.token}`,
            { method: 'HEAD' },
          ),
        )
      ).status,
    ).toBe(200);
    expect(await call('media.export.original.live', { token })).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'changed' } },
    });
    const snapshot = await call('media.export.original.access', { token, offset: 0 });
    expect(snapshot).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'block', data: new Uint8Array(original) } },
    });
    await writeFile(originalPath, original);
    expect(await call('media.export.original.live', { token })).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'changed' } },
    });
    const reopened = await call('media.export.original', {
      assetId: 'media',
      revision: created.value.revision,
    });
    const newToken = (reopened as { value: { value: { token: string } } }).value.value.token;
    expect(await call('media.export.original.live', { token: newToken })).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { kind: 'current' } },
    });
  } finally {
    await call('shutdown', {}, 'worker-control');
  }
}, 30000);

it('prioritizes original verification ahead of queued read-only previews without crossing writes or releases', async () => {
  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstBlocker = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const dispatch = createProjectFolderWorkerDispatcher({
    'media.preview': async (req) => {
      const label = (req.payload as { label: string }).label;
      order.push(`start:${label}`);
      if (label === 'preview-running') await firstBlocker;
      order.push(`end:${label}`);
      return { kind: 'available' };
    },
    'media.preview.access': async (req) => {
      order.push(`preview-access:${(req.payload as { label: string }).label}`);
      return { kind: 'ready' };
    },
    'head.read': async () => {
      order.push('head.read');
      return { kind: 'found' };
    },
    'joy-code.project-session': async (req) => {
      order.push(`jc:${(req.payload as { action: string }).action}`);
      return { ok: true };
    },
    'media.export.original': async () => {
      order.push('open');
      return { kind: 'opened' };
    },
    'media.export.original.access': async () => {
      order.push('access');
      return { kind: 'block' };
    },
    'media.export.original.live': async (req) => {
      order.push(`live:${(req.payload as { label: string }).label}`);
      return { kind: 'current' };
    },
    'head.commit': async () => {
      order.push('commit');
      return { kind: 'committed' };
    },
    'media.export.original.release': async () => {
      order.push('release');
      return { kind: 'released' };
    },
  });
  const send = (requestId: string, operation: string, payload: unknown = {}) =>
    dispatch({ version: 1, requestId, projectId: 'proj-1', operation, payload });

  // 1. Running preview occupies the queue while more previews and preview-access are queued behind it.
  const pRun = send('r1', 'media.preview', { label: 'preview-running' });
  const pQ1 = send('r2', 'media.preview', { label: 'preview-q1' });
  const pQ2 = send('r3', 'media.preview.access', { label: 'preview-a2' });
  // 2. Fast read-only head, session read, and original open/access/live arrive:
  //    they must run right after preview-running (ahead of q1 & a2) in FIFO order.
  const pHead = send('r3b', 'head.read');
  const pJcRead = send('r3c', 'joy-code.project-session', { action: 'read' });
  const pOpen = send('r4', 'media.export.original');
  const pAccess = send('r4b', 'media.export.original.access');
  const pLive1 = send('r5', 'media.export.original.live', { label: 'before-write' });
  // 3. Writes (head.commit, joy-code commit) and release remain strict barriers:
  //    subsequent fast reads must NEVER jump ahead of them!
  const pCommit = send('r6', 'head.commit');
  const pQ3 = send('r7', 'media.preview', { label: 'preview-q3' });
  const pJcCommit = send('r7b', 'joy-code.project-session', { action: 'commit' });
  const pJcReadAfter = send('r7c', 'joy-code.project-session', { action: 'read' });
  const pRelease = send('r8', 'media.export.original.release');
  const pQ4 = send('r9', 'media.preview', { label: 'preview-q4' });
  const pLive2 = send('r10', 'media.export.original.live', { label: 'after-release' });

  releaseFirst();
  await Promise.all([
    pRun,
    pQ1,
    pQ2,
    pHead,
    pJcRead,
    pOpen,
    pAccess,
    pLive1,
    pCommit,
    pQ3,
    pJcCommit,
    pJcReadAfter,
    pRelease,
    pQ4,
    pLive2,
  ]);

  expect(order).toEqual([
    'start:preview-running',
    'end:preview-running',
    'head.read',
    'jc:read',
    'open',
    'access',
    'live:before-write',
    'start:preview-q1',
    'end:preview-q1',
    'preview-access:preview-a2',
    'commit',
    'start:preview-q3',
    'end:preview-q3',
    'jc:commit',
    'jc:read',
    'release',
    'live:after-release',
    'start:preview-q4',
    'end:preview-q4',
  ]);
});
