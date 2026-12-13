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
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';
import { createSavedFolderOriginalControl } from './saved-folder-original-service.js';

it('revokes live preview on a same-size original change while export keeps its verified snapshot', async () => {
  const root = await mkdtemp(
    join(await realpath(qualifiedTestRoot()), 'joy-live-original-'),
  );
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
