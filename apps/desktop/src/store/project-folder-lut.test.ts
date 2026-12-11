import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createFolderProject,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';

it('stores a bounded LUT as a verified owned original and reads its saved declaration', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-lut-'));
  const projectsRoot = join(root, 'projects'),
    scratch = join(root, 'scratch');
  mkdirSync(projectsRoot);
  mkdirSync(scratch);
  const catalogPath = join(root, 'catalog.sqlite'),
    projectId = 'lut-fixture';
  const empty = createEmptyEditorProject({
    projectId,
    title: 'LUT',
    now: '2026-12-06T00:00:00Z',
    width: 320,
    height: 180,
    fps: 30,
  });
  const bundle = {
    timeline: empty.timeline,
    visual: empty.visual,
    lookInstances: emptyLookInstancesDocument(projectId),
  };
  const created = await createFolderProject({
    catalogPath,
    projectsRoot,
    title: 'LUT',
    commit: {
      projectId,
      requestKey: 'create',
      expectedRevision: null,
      policyDigest: 'policy',
      operationDigest: 'create',
      bundle,
    },
  });
  if (!created.ok) throw new Error(created.message);
  const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
  const folder = catalog.list()[0]!.root;
  catalog.close();
  const runtime = createProjectFolderWorkerRuntime({
    catalogPath,
    projectsRoot,
    previewScratchRoot: scratch,
  });
  let n = 0;
  const call = (operation: string, payload: unknown, scope = projectId) =>
    runtime.dispatch({ version: 1, requestId: 'lut-' + ++n, projectId: scope, operation, payload });
  const dispatch = async (operation: string, payload: unknown) => {
    const result = await call(operation, payload);
    if (!result?.ok) throw new Error(JSON.stringify(result));
    return (result.value as { value: Record<string, unknown> }).value;
  };
  const bytes = Buffer.from(
    'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n',
  );
  const sha256 = createHash('sha256').update(bytes).digest('hex'),
    assetId = 'folder-import-' + 'a'.repeat(32);
  const begin = {
    action: 'begin-import',
    assetId,
    expectedRevision: created.value.revision,
    sha256,
    bytes: bytes.length,
    mediaKind: 'lut',
    displayName: 'test.cube',
    mimeType: 'application/x-cube',
  };
  try {
    expect((await call('media.recovery', { ...begin, mimeType: 'image/png' }))?.ok).toBe(false);
    const started = await dispatch('media.recovery', begin);
    await call('media.recovery', {
      action: 'append',
      token: started.token,
      offset: 0,
      dataBase64: bytes.toString('base64'),
    });
    expect(
      await dispatch('media.recovery', { action: 'finish', token: started.token }),
    ).toMatchObject({ kind: 'added', assetId });
    expect(readFileSync(join(folder, 'assets', sha256 + '.bin'))).toEqual(bytes);
    const draft = { kind: 'lut', sha256, bytes: bytes.length, mimeType: 'application/x-cube' };
    expect(await dispatch('media.preview', { assetId, mode: 'read', draft })).toMatchObject({
      kind: 'ready',
      data: new Uint8Array(bytes),
      sha256,
      mimeType: draft.mimeType,
    });
    const asset = {
      id: assetId,
      kind: 'lut' as const,
      displayName: 'test.cube',
      sha256,
      bytes: bytes.length,
      descriptor: { mimeType: 'application/x-cube' },
    };
    const changed = { ...bundle, visual: { ...bundle.visual, assets: { [assetId]: asset } } };
    await dispatch('head.commit', {
      projectId,
      requestKey: 'save',
      expectedRevision: created.value.revision,
      policyDigest: 'policy',
      operationDigest: 'save',
      bundle: changed,
    });
    expect(await dispatch('media.preview', { assetId, mode: 'read' })).toMatchObject({
      kind: 'ready',
      sha256,
      data: new Uint8Array(bytes),
    });
    const head = await dispatch('head.read', {});
    const opened = await dispatch('media.export.original', { assetId, revision: head.revision });
    expect(opened).toMatchObject({
      kind: 'opened',
      sha256,
      bytes: bytes.length,
      mimeType: 'application/x-cube',
    });
    await call('media.export.original.release', { token: opened.token });
  } finally {
    await call('shutdown', {}, 'worker-control');
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
