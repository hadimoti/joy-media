import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import {
  createFolderProject,
  importProjectFolderAsset,
  openProjectFolder,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  type AssetRecordV1,
} from '@joy-media/project-schema';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';
import type { ProjectFolderOperation } from './project-folder-worker-protocol.js';
import { createSavedFolderOriginalControl } from './saved-folder-original-service.js';
import { createSavedSpeechStaging } from './saved-speech-staging.js';
import { SAVED_ORIGINAL_BLOCK_BYTES } from './saved-folder-original.js';

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const unavailable = { kind: 'unavailable' };

it('authorizes saved originals only and revokes bounded streams on revision change or close', async () => {
  const root = await mkdtemp(join(await realpath(qualifiedTestRoot()), 'joy-saved-original-test-'));
  const catalogPath = join(root, 'catalog.sqlite3'),
    projectsRoot = join(root, 'projects');
  const scratch = join(root, 'scratch');
  const projectId = 'saved-original-test';
  await Promise.all([mkdir(projectsRoot), mkdir(scratch)]);
  const original = Buffer.alloc(33 * 1024 * 1024 + 9, 7);
  original.set([1, 2, 3, 4], SAVED_ORIGINAL_BLOCK_BYTES - 2);
  const asset: AssetRecordV1 = {
    id: 'original-media',
    kind: 'audio',
    displayName: 'original.wav',
    sha256: digest(original),
    bytes: original.length,
    descriptor: { mimeType: 'audio/wav' },
  };
  const draftId = 'folder-import-' + '1'.repeat(32),
    replacementId = 'folder-replacement-' + '2'.repeat(16);
  const unattached = Buffer.from('unattached owned bytes');
  const oversized = { ...asset, id: 'oversized', bytes: 5 * 1024 ** 3 + 1 };
  const empty = createEmptyEditorProject({
    projectId,
    title: 'Saved original',
    now: '2026-12-03T00:00:00Z',
    width: 320,
    height: 180,
    fps: 30,
  });
  const bundle = {
    timeline: empty.timeline,
    visual: { ...empty.visual, assets: { [asset.id]: asset, oversized } },
    lookInstances: emptyLookInstancesDocument(projectId),
  };
  const commit = {
    projectId,
    requestKey: 'create',
    expectedRevision: null,
    policyDigest: 'policy',
    operationDigest: 'create',
    bundle,
  };
  let runtime: ReturnType<typeof createProjectFolderWorkerRuntime> | undefined;
  let sequence = 0;
  const request = async (scope: string, operation: ProjectFolderOperation, payload: unknown) => {
    const reply = await runtime!.dispatch({
      version: 1,
      requestId: 'saved-' + ++sequence,
      projectId: scope,
      operation,
      payload,
    });
    if (reply === undefined) throw new Error('Invalid fixture request');
    return reply;
  };
  const send = async (op: ProjectFolderOperation, payload: unknown, scope = projectId) => {
    const reply = await request(scope, op, payload);
    if (!reply.ok) throw new Error('Unexpected worker refusal: ' + reply.code);
    return reply.value as { kind: string; value?: Record<string, unknown> };
  };
  try {
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: empty.visual.title,
      commit,
    });
    if (!created.ok) throw new Error(created.message);
    const revision = created.value.revision;
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const folderRoot = catalog.list()[0]!.root;
    catalog.close();
    const folder = await openProjectFolder(folderRoot, projectId, 'write');
    if (!folder.ok) throw new Error(folder.message);
    try {
      for (const [id, bytes] of [
        [asset.id, original],
        [draftId, unattached],
        [replacementId, unattached],
      ] as const) {
        const path = join(root, id + '.wav');
        await writeFile(path, bytes);
        const imported = await importProjectFolderAsset(folder.value, {
          id,
          kind: 'audio',
          displayName: asset.displayName,
          path,
          expectedSha256: digest(bytes),
          expectedBytes: bytes.length,
        });
        expect(imported.ok).toBe(true);
      }
    } finally {
      await folder.value.close();
    }

    runtime = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    const control = createSavedFolderOriginalControl({ request });
    const ask = { assetId: asset.id, revision };
    const open = async (wantedRevision = revision) => {
      const result = await control.open(projectId, { assetId: asset.id, revision: wantedRevision });
      expect(result).toMatchObject({
        kind: 'opened',
        projectId,
        assetId: asset.id,
        revision: wantedRevision,
        bytes: original.length,
        sha256: asset.sha256,
        mimeType: 'audio/wav',
      });
      if (result.kind !== 'opened' || !('token' in result))
        throw new Error('Missing export handle');
      expect(result).not.toHaveProperty('path');
      return {
        token: result.token,
        url: 'joy-media-app://renderer/_joy-saved-folder-original/' + result.token,
      };
    };
    expect(await control.open('wrong-project', ask)).toEqual({ kind: 'unbound' });
    expect(await control.open('wrong-project', ask, true)).toEqual({ kind: 'missing' });
    expect(await control.open(projectId, { ...ask, revision: 'stale-revision' }, true)).toEqual({
      kind: 'stale',
    });
    expect(await control.open(projectId, { ...ask, assetId: 'missing-asset' }, true)).toEqual({
      kind: 'missing',
    });
    expect(await control.open(projectId, { ...ask, assetId: 'missing-asset' })).toEqual(
      unavailable,
    );
    expect(await control.open(projectId, { ...ask, revision: 'stale-revision' })).toEqual(
      unavailable,
    );
    expect(await control.open(projectId, { ...ask, assetId: oversized.id })).toEqual({
      kind: 'unsupported-size',
    });
    for (const assetId of [draftId, replacementId]) {
      expect(await control.open(projectId, { assetId, revision })).toEqual(unavailable);
    }
    expect(
      await request(projectId, 'media.export.original', { ...ask, path: '../media.wav' }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(
      await request(projectId, 'media.export.original', { ...ask, assetId: '../media.wav' }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });

    const originalPath = join(folderRoot, 'assets', asset.sha256 + '.bin');
    const proxy = Buffer.alloc(original.length, 9);
    await writeFile(originalPath, proxy);
    expect(await control.open(projectId, ask)).toEqual(unavailable);
    await writeFile(originalPath, original);

    const first = await open();
    expect(
      await send(
        'media.export.original.access',
        { token: first.token, offset: 0 },
        'wrong-project',
      ),
    ).toEqual(unavailable);
    expect(
      await send('media.export.original.release', { token: first.token }, 'wrong-project'),
    ).toEqual({ kind: 'pending' });
    const range = await control.serve(
      new Request(first.url, {
        headers: {
          range: `bytes=${SAVED_ORIGINAL_BLOCK_BYTES - 2}-${SAVED_ORIGINAL_BLOCK_BYTES + 1}`,
        },
      }),
    );
    expect(range.status).toBe(206);
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    const complete = await control.serve(new Request(first.url));
    const completeReader = complete.body!.getReader();
    const streamedHash = createHash('sha256');
    let streamedBytes = 0;
    for (;;) {
      const block = await completeReader.read();
      if (block.done) break;
      expect(block.value.byteLength).toBeLessThanOrEqual(SAVED_ORIGINAL_BLOCK_BYTES);
      streamedBytes += block.value.byteLength;
      streamedHash.update(block.value);
    }
    expect(streamedBytes).toBe(original.length);
    expect(streamedHash.digest('hex')).toBe(asset.sha256);
    const streaming = await control.serve(new Request(first.url));
    const reader = streaming.body!.getReader();
    expect((await reader.read()).value).toHaveLength(SAVED_ORIGINAL_BLOCK_BYTES);

    // The private speech transfer is bounded and only returns its identity after
    // all bytes have been read and the saved head has been checked again.
    const speechHash = createHash('sha256');
    let speechBytes = 0;
    const speech = await control.copyForSpeech(
      projectId,
      ask,
      new AbortController().signal,
      async (block) => {
        expect(block.byteLength).toBeLessThanOrEqual(SAVED_ORIGINAL_BLOCK_BYTES);
        speechBytes += block.byteLength;
        speechHash.update(block);
      },
    );
    expect(speech).toEqual({
      projectId,
      assetId: asset.id,
      revision,
      bytes: original.length,
      sha256: asset.sha256,
      mimeType: 'audio/wav',
    });
    expect(speechBytes).toBe(original.length);
    expect(speechHash.digest('hex')).toBe(asset.sha256);
    const stageSpeech = createSavedSpeechStaging(control.copyForSpeech, scratch);
    let speechConsumerCalled = false;
    await expect(
      stageSpeech(projectId, ask, new AbortController().signal, async () => {
        speechConsumerCalled = true;
      }),
    ).rejects.toThrow('Saved speech staging unavailable');
    expect(speechConsumerCalled).toBe(false);
    const abort = new AbortController();
    await expect(
      control.copyForSpeech(projectId, ask, abort.signal, async () => abort.abort()),
    ).rejects.toThrow();
    let receivedStaleBytes = false;
    await expect(
      control.copyForSpeech(
        projectId,
        { ...ask, revision: 'stale-revision' },
        new AbortController().signal,
        async () => {
          receivedStaleBytes = true;
        },
      ),
    ).rejects.toThrow();
    expect(receivedStaleBytes).toBe(false);
    await expect(
      control.copyForSpeech(projectId, ask, new AbortController().signal, async () => {
        throw new Error('sink failed');
      }),
    ).rejects.toThrow('sink failed');

    // Save while an export response is paused. Its next block and a fresh HEAD
    // must fail even though the new revision declares identical original bytes.
    let nextRevision = '';
    let received = 0;
    await expect(
      control.copyForSpeech(projectId, ask, new AbortController().signal, async (block) => {
        received += block.byteLength;
        if (received !== original.length) return;
        const saved = await send('head.commit', {
          ...commit,
          requestKey: 'advance',
          operationDigest: 'advance',
          expectedRevision: revision,
          bundle: { ...bundle, visual: { ...bundle.visual, title: 'New saved title' } },
        });
        nextRevision = saved.value!.resultingRevision as string;
      }),
    ).rejects.toThrow();
    expect(nextRevision).toEqual(expect.any(String));
    expect(nextRevision).not.toBe(revision);
    await expect(reader.read()).rejects.toThrow('unavailable');
    expect((await control.serve(new Request(first.url, { method: 'HEAD' }))).status).toBe(404);
    expect(await control.open(projectId, ask)).toEqual(unavailable);

    const corrupt = await open(nextRevision);
    const [snapshot] = await readdir(scratch);
    expect(snapshot).toBeDefined();
    await writeFile(join(scratch, snapshot!, 'original.bin'), proxy);
    const damaged = await control.serve(new Request(corrupt.url));
    await expect(damaged.arrayBuffer()).rejects.toThrow('unavailable');

    const lifecycle = await open(nextRevision);
    const transition = { projectId, expectedRevision: nextRevision, policyDigest: 'policy' };
    await send('lifecycle.transition', {
      ...transition,
      action: 'trash',
      expectedGeneration: 0,
      requestKey: 'trash-fixture',
      operationDigest: 'trash',
    });
    expect(await control.open(projectId, { ...ask, revision: nextRevision })).toEqual(unavailable);
    await send('lifecycle.transition', {
      ...transition,
      action: 'restore',
      expectedGeneration: 1,
      requestKey: 'restore-fixture',
      operationDigest: 'restore',
    });
    // Restore keeps the same head revision. Its new lifecycle generation
    // must not revive a capability from before trash.
    expect((await control.serve(new Request(lifecycle.url, { method: 'HEAD' }))).status).toBe(404);

    const closing = await open(nextRevision);
    expect(await send('close', {})).toEqual({ kind: 'closed' });
    expect((await control.serve(new Request(closing.url))).status).toBe(404);
    expect(await send('media.export.original.access', { token: closing.token })).toEqual(
      unavailable,
    );

    const bound = await open(nextRevision);
    const catalogMutation = new DatabaseSync(catalogPath);
    try {
      catalogMutation
        .prepare('UPDATE project_folder_catalog SET binding_json = NULL WHERE project_id = ?')
        .run(projectId);
    } finally {
      catalogMutation.close();
    }
    expect((await control.serve(new Request(bound.url, { method: 'HEAD' }))).status).toBe(404);
    expect(await control.open(projectId, { ...ask, revision: nextRevision })).toEqual(unavailable);
    expect(await readdir(scratch)).toEqual([]);
  } finally {
    if (runtime !== undefined) await send('shutdown', {}, 'worker-control');
    // Retain the synthetic fixture for inspection.
  }
}, 60_000);

it('drops a pending open when the owning renderer lifetime is revoked', async () => {
  type WorkerReply = Awaited<
    ReturnType<Parameters<typeof createSavedFolderOriginalControl>[0]['request']>
  >;
  let respond!: (value: WorkerReply) => void;
  const pending = new Promise<WorkerReply>((done) => {
    respond = done;
  });
  const calls: ProjectFolderOperation[] = [];
  const projectId = 'project',
    revision = 'revision',
    assetId = 'asset',
    token = '3'.repeat(48);
  const control = createSavedFolderOriginalControl({
    request(_scope, op) {
      calls.push(op);
      return op === 'media.export.original'
        ? pending
        : Promise.resolve({
            version: 1,
            requestId: 'release',
            ok: true,
            value: { kind: 'released' },
          });
    },
  });
  const opening = control.open(projectId, { revision, assetId });
  control.revoke();
  respond({
    version: 1,
    requestId: 'open',
    ok: true,
    value: {
      kind: 'bound',
      value: {
        kind: 'opened',
        projectId,
        revision,
        assetId,
        token,
        bytes: 4,
        sha256: '4'.repeat(64),
        mimeType: 'audio/wav',
      },
    },
  });
  expect(await opening).toEqual(unavailable);
  expect(calls).toEqual(['media.export.original', 'media.export.original.release']);
  expect(
    (
      await control.serve(
        new Request('joy-media-app://renderer/_joy-saved-folder-original/' + token),
      )
    ).status,
  ).toBe(404);
});

it('refuses a corrupt private transfer and releases its snapshot', async () => {
  const projectId = 'project',
    revision = 'revision',
    assetId = 'asset',
    token = 'a'.repeat(48);
  let released = false;
  const control = createSavedFolderOriginalControl({
    async request(_scope, operation, payload) {
      if (operation === 'media.export.original.release') {
        released = true;
        return { version: 1, requestId: 'fixture', ok: true, value: { kind: 'released' } };
      }
      const result =
        operation === 'media.export.original'
          ? {
              kind: 'opened',
              projectId,
              revision,
              assetId,
              token,
              bytes: 3,
              sha256: digest(Buffer.from('abc')),
              mimeType: 'audio/wav',
            }
          : (payload as { offset?: number }).offset === undefined
            ? { kind: 'current', revision }
            : { kind: 'block', revision, offset: 0, data: Buffer.from('bad') };
      return {
        version: 1,
        requestId: 'fixture',
        ok: true,
        value: { kind: 'bound', value: result },
      };
    },
  });
  await expect(
    control.copyForSpeech(
      projectId,
      { revision, assetId },
      new AbortController().signal,
      async () => undefined,
    ),
  ).rejects.toThrow();
  expect(released).toBe(true);
  expect(
    (
      await control.serve(
        new Request('joy-media-app://renderer/_joy-saved-folder-original/' + token),
      )
    ).status,
  ).toBe(404);
});
