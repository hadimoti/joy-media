import {
  createApprovedHeadAdmission,
  stopApprovedHeadAdmission,
} from './approved-head-admission.js';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Worker } from 'node:worker_threads';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  assertLegacyProjectAdmission,
  createFolderProject,
  materializeProjectFolderAsset,
  migrateLegacyProjectToFolder,
  openProjectFolder,
  ProjectFolderLegacyAdmissionError,
  projectFolderName,
  projectDirectoryIdentity,
  createPreparedEditPlan,
  PREPARED_EDIT_POLICY,
  readSavedProjectHeadFromDatabase,
  renameProjectFolder,
  rollbackLegacyProjectMigration,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { ProjectFolderServiceError } from './project-folder-worker-protocol.js';
import type { ProjectFolderWorkerRequest } from './project-folder-worker-protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectFolderWorkerClient,
  ProjectFolderWorkerOutcomeUnknownError,
  createProjectFolderPorts,
  createProjectFolderControl,
  softTrashProjectFolder,
  listTrashedProjectFolders,
  restoreTrashedProjectFolder,
  permanentlyDeleteTrashedProjectFolder,
  rebuildProjectLibraryIndex,
  setProjectFolderCoverReference,
  inspectProjectMissingMedia,
  relinkMissingMediaByFingerprint,
  createSavedVersion,
  listSavedVersions,
  restoreSavedVersion,
} from './project-folder-service.js';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';
import type { ProjectHeadPort, ProjectDocumentPort } from '../main/media-channel.js';

class FakeWorker extends EventEmitter {
  readonly postMessage = vi.fn((_message: unknown) => {});
  readonly terminate = vi.fn(async () => 0);
  asWorker(): Worker {
    return this as unknown as Worker;
  }
}

describe('project folder worker client', () => {
  it('only confirms stock discard after the worker reports clean scratch removal', async () => {
    const worker = new FakeWorker();
    const control = createProjectFolderControl(new ProjectFolderWorkerClient(worker.asWorker()));
    const id = 'folder-import-570caa11' + 'a'.repeat(24);
    const replies = [
      { kind: 'unavailable', cleanupWarning: true },
      { kind: 'discarded', cleanupWarning: true },
      { kind: 'discarded' },
    ];
    worker.postMessage.mockImplementation((message) => {
      const request = message as ProjectFolderWorkerRequest;
      expect(request.operation).toBe('media.recovery');
      expect(request.payload).toEqual({ action: 'discard-stock', assetId: id });
      worker.emit('message', {
        version: 1,
        requestId: request.requestId,
        ok: true,
        value: replies.shift(),
      });
    });
    expect(await control.discardStock('p', id)).toBe(false);
    expect(await control.discardStock('p', id)).toBe(false);
    expect(await control.discardStock('p', id)).toBe(true);
  });
  it.each([
    ['this-attempt', true],
    ['unattributed', true],
    [undefined, false],
    ['unknown', false],
    ['extra', false],
  ])('ATTR- validates receipt attribution %s', async (attribution, valid) => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const plan = createPreparedEditPlan(
      'p',
      'r1',
      '11111111-1111-1111-1111-111111111111',
      {
        kind: 'timeline.setTrackLabelColor',
        compositionId: 'root',
        trackId: 'track-0',
        color: 'forest',
      },
      PREPARED_EDIT_POLICY,
    );
    const receipt = { projectId: 'p', baseRevision: 'r1', resultingRevision: 'r2' };
    worker.postMessage.mockImplementation((message) => {
      const request = message as ProjectFolderWorkerRequest;
      const attemptId = (request.payload as { attemptId: string }).attemptId;
      let value: object;
      if (request.operation === 'prepared-color.inspect')
        value = { kind: 'ready', projectId: 'p', baseRevision: 'r1', attemptId };
      else if (request.operation === 'prepared-color.apply')
        value = { kind: 'already-applied', projectId: 'p', currentRevision: 'r2', receipt };
      else
        value = {
          kind: 'receipt-found',
          projectId: 'p',
          currentRevision: 'r2',
          receipt,
          ...(attribution === undefined
            ? {}
            : { attribution: attribution === 'extra' ? 'this-attempt' : attribution }),
          ...(attribution === 'extra' ? { extra: true } : {}),
        };
      worker.emit('message', { version: 1, requestId: request.requestId, ok: true, value });
    });
    const inspection = await client.inspectPreparedTrackColor('p', plan);
    if (inspection.kind !== 'ready') throw new Error('Expected ready');
    expect(await inspection.apply()).toMatchObject({ kind: 'already-applied', receipt });
    if (valid)
      expect(await inspection.reconcile()).toMatchObject({
        kind: 'receipt-found',
        attribution,
        receipt,
      });
    else
      await expect(inspection.reconcile()).rejects.toMatchObject({
        code: 'paired-edit-unavailable',
      });
  });

  it('cancels a pending pairing immediately and targets the later offer by ID', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const controller = new AbortController();
    const pending = client.offerPairedTitle('p', 'r1', controller.signal);
    const offer = worker.postMessage.mock.calls[0]![0] as ProjectFolderWorkerRequest;
    const { offerId } = offer.payload as { offerId: string };
    expect(offer).toMatchObject({
      operation: 'paired-edit.offer',
      projectId: 'p',
      payload: { offerId, expectedRevision: 'r1', mode: 'prepared-title' },
    });
    controller.abort();
    await expect(pending).rejects.toThrow('paired-edit-unavailable');
    const revoke = worker.postMessage.mock.calls[1]![0] as ProjectFolderWorkerRequest;
    expect(revoke).toMatchObject({
      operation: 'paired-edit.revoke',
      projectId: 'p',
      payload: { offerId },
    });
    worker.emit('message', {
      version: 1,
      requestId: offer.requestId,
      ok: true,
      value: {
        kind: 'offer',
        handoff: {
          version: 1,
          projectId: 'p',
          sessionId: offerId,
          port: 12345,
          fingerprint: '0'.repeat(64),
          grant: 'a'.repeat(43),
        },
      },
    });
    worker.emit('message', {
      version: 1,
      requestId: revoke.requestId,
      ok: true,
      value: { kind: 'revoked' },
    });
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
  });

  it.each(['cancel', 'revoke', 'close'] as const)(
    'suppresses a delayed proxy result after %s and disposes its record',
    async (action) => {
      const worker = new FakeWorker();
      const control = createProjectFolderControl(new ProjectFolderWorkerClient(worker.asWorker()));
      const requests: Array<{ requestId: string; operation: string }> = [];
      worker.postMessage.mockImplementation((message) => {
        requests.push(message as { requestId: string; operation: string });
      });
      const reply = (index: number, value: unknown) =>
        worker.emit('message', {
          version: 1,
          requestId: requests[index]!.requestId,
          ok: true,
          value,
        });
      const id = 'a'.repeat(32);
      const start = control.proxy('p', {
        action: 'start',
        revision: 'r1',
        assetId: 'video',
        maxHeight: 360,
      });
      reply(0, { kind: 'bound', value: { kind: 'started', jobId: id } });
      expect(await start).toEqual({ kind: 'started', jobId: id });
      const status = control.proxy('p', { action: 'status', revision: 'r1', jobId: id });
      let closing: Promise<unknown> | undefined;
      if (action === 'cancel')
        expect(await control.proxy('p', { action: 'cancel', revision: 'r1', jobId: id })).toEqual({
          kind: 'cancelled',
        });
      else if (action === 'revoke') await control.revokePreviewStreams();
      else closing = control.close('p');
      expect(requests[2]?.operation).toBe('media.proxy.dispose');
      reply(1, {
        kind: 'bound',
        value: {
          kind: 'ready',
          data: new Uint8Array([1]),
          sourceSha256: 'b'.repeat(64),
          mimeType: 'video/mp4',
        },
      });
      expect(await status).toEqual({ kind: 'unavailable' });
      reply(2, { kind: 'released' });
      if (closing) {
        await new Promise((resolve) => setImmediate(resolve));
        expect(requests[3]?.operation).toBe('close');
        reply(3, { kind: 'closed' });
        await closing;
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(await control.proxy('p', { action: 'status', revision: 'r1', jobId: id })).toEqual({
        kind: 'unavailable',
      });
    },
  );

  it('releases a terminal proxy and rejects oversized status bytes', async () => {
    const worker = new FakeWorker();
    const control = createProjectFolderControl(new ProjectFolderWorkerClient(worker.asWorker()));
    const id = 'a'.repeat(32);
    worker.postMessage.mockImplementation((message) => {
      const request = message as { requestId: string; operation: string };
      const value =
        request.operation === 'media.proxy.start'
          ? { kind: 'bound', value: { kind: 'started', jobId: id } }
          : request.operation === 'media.proxy.status'
            ? {
                kind: 'bound',
                value: {
                  kind: 'ready',
                  data: new Uint8Array(8 * 1024 * 1024 + 1),
                  sourceSha256: 'b'.repeat(64),
                  mimeType: 'video/mp4',
                },
              }
            : { kind: 'released' };
      worker.emit('message', { version: 1, requestId: request.requestId, ok: true, value });
    });
    expect(
      await control.proxy('p', {
        action: 'start',
        revision: 'r',
        assetId: 'video',
        maxHeight: 360,
      }),
    ).toEqual({ kind: 'started', jobId: id });
    expect(await control.proxy('p', { action: 'status', revision: 'r', jobId: id })).toEqual({
      kind: 'unavailable',
    });
    expect(await control.proxy('p', { action: 'release', revision: 'r', jobId: id })).toEqual({
      kind: 'released',
    });
    expect(await control.proxy('p', { action: 'status', revision: 'r', jobId: id })).toEqual({
      kind: 'unavailable',
    });
  });

  it('disposes a proxy start that returns after renderer revocation', async () => {
    const worker = new FakeWorker();
    const control = createProjectFolderControl(new ProjectFolderWorkerClient(worker.asWorker()));
    const start = control.proxy('p', {
      action: 'start',
      revision: 'r1',
      assetId: 'video',
      maxHeight: 360,
    });
    const first = worker.postMessage.mock.calls[0]![0] as { requestId: string };
    await control.revokePreviewStreams();
    worker.emit('message', {
      version: 1,
      requestId: first.requestId,
      ok: true,
      value: { kind: 'bound', value: { kind: 'started', jobId: 'a'.repeat(32) } },
    });
    expect(await start).toEqual({ kind: 'unavailable' });
    const disposal = worker.postMessage.mock.calls[1]![0] as {
      requestId: string;
      operation: string;
    };
    expect(disposal.operation).toBe('media.proxy.dispose');
    worker.emit('message', {
      version: 1,
      requestId: disposal.requestId,
      ok: true,
      value: { kind: 'released' },
    });
  });

  it('discards a font read completed after the renderer stops', async () => {
    const worker = new FakeWorker();
    const control = createProjectFolderControl(new ProjectFolderWorkerClient(worker.asWorker()));
    const pending = control.readFont('project', 'font');
    const request = worker.postMessage.mock.calls[0]![0] as { requestId: string };
    await control.stopPreviewStreams();
    worker.emit('message', {
      version: 1,
      requestId: request.requestId,
      ok: true,
      value: { kind: 'bound', value: { kind: 'ready', data: new Uint8Array([1]) } },
    });
    expect(await pending).toEqual({ kind: 'unavailable' });
  });

  it('keeps logical preview URLs usable across eviction of idle snapshots', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-stream-control-'));
    const path = join(root, 'original.bin');
    const bytes = 33 * 1024 * 1024;
    writeFileSync(path, Buffer.alloc(bytes, 23));
    const sha256 = 'b'.repeat(64),
      mimeType = 'audio/wav';
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const control = createProjectFolderControl(client);
    const resident = new Map<string, string>();
    const draftId = 'folder-replacement-0123456789abcdef';
    const draft = { kind: 'audio' as const, sha256, bytes, mimeType };
    let draftPreparations = 0;
    let sequence = 0;
    let maxResident = 0;
    worker.postMessage.mockImplementation((message) => {
      const req = message as {
        requestId: string;
        operation: string;
        projectId: string;
        payload: { token?: string; assetId?: string };
      };
      let value: unknown = { kind: 'unavailable' };
      if (req.operation === 'media.preview') {
        if (resident.size < 8) {
          if (req.payload.assetId === draftId) {
            expect(req.payload).toMatchObject({ assetId: draftId, mode: 'stream', draft });
            draftPreparations++;
          }
          const token = (++sequence).toString(16).padStart(48, '0');
          resident.set(token, req.payload.assetId!);
          maxResident = Math.max(maxResident, resident.size);
          value = { kind: 'bound', value: { kind: 'stream', token, bytes, sha256, mimeType } };
        }
      } else if (req.operation === 'media.preview.access' && resident.has(req.payload.token!)) {
        value = {
          kind: 'bound',
          value: { kind: 'stream-access', token: req.payload.token, bytes, sha256, mimeType, path },
        };
      } else if (req.operation === 'media.preview.release') {
        resident.delete(req.payload.token!);
        value = { kind: 'released' };
      }
      worker.emit('message', { version: 1, requestId: req.requestId, ok: true, value });
    });
    const tokens: string[] = [];
    const url = (token: string) => 'joy-media-app://renderer/_joy-folder-preview/' + token;
    const readRange = async (token: string) => {
      const response = await control.servePreview(
        new Request(url(token), { headers: { range: 'bytes=3-5' } }),
      );
      expect(response.status).toBe(206);
      expect(response.headers.get('content-range')).toBe('bytes 3-5/' + bytes);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([23, 23, 23]));
    };
    try {
      for (let i = 0; i < 10; i++) {
        const stream = (await control.preview('p1', {
          assetId: i === 0 ? draftId : 'asset-' + i,
          mode: 'stream',
          ...(i === 0 ? { draft } : {}),
        })) as { kind: string; token: string };
        expect(stream).toMatchObject({ kind: 'stream', bytes, sha256, mimeType });
        expect(stream.token).toMatch(/^[a-f0-9]{48}$/u);
        tokens.push(stream.token);
        await readRange(stream.token);
      }
      expect(new Set(tokens).size).toBe(10);
      expect(maxResident).toBe(8);
      expect([...resident.values()]).not.toContain(draftId);
      await readRange(tokens[0]!);
      expect([...resident.values()]).toContain(draftId);
      expect(draftPreparations).toBe(2);
      expect(
        (await control.servePreview(new Request(url(tokens[0]!), { method: 'HEAD' }))).headers.get(
          'content-length',
        ),
      ).toBe(String(bytes));
      expect((await control.servePreview(new Request(url(tokens[0]!) + '?extra=1'))).status).toBe(
        404,
      );
      expect(await control.releasePreview('foreign', tokens[0]!)).toEqual({ kind: 'pending' });
      const active = await control.servePreview(new Request(url(tokens[0]!)));
      const reader = active.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      await reader.cancel();
      expect(await control.releasePreview('p1', tokens[0]!)).toEqual({ kind: 'released' });
      expect((await control.servePreview(new Request(url(tokens[0]!)))).status).toBe(404);
      await control.revokePreviewStreams();
      expect(resident.size).toBe(0);
      expect((await control.servePreview(new Request(url(tokens[9]!)))).status).toBe(404);
      const fresh = (await control.preview('p1', { assetId: 'asset-0', mode: 'stream' })) as {
        token: string;
      };
      await readRange(fresh.token);
      await control.revokePreviewStreams();
    } finally {
      await control.stopPreviewStreams();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves explicit unbound or not-declared fallback with every resident reader active', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-stream-capacity-'));
    const path = join(root, 'original.bin'),
      bytes = 33 * 1024 * 1024;
    writeFileSync(path, Buffer.alloc(bytes, 23));
    const sha256 = 'b'.repeat(64),
      mimeType = 'audio/wav';
    const worker = new FakeWorker(),
      client = new ProjectFolderWorkerClient(worker.asWorker());
    const control = createProjectFolderControl(client);
    let next = 0;
    worker.postMessage.mockImplementation((message) => {
      const req = message as {
        requestId: string;
        operation: string;
        projectId: string;
        payload: { token?: string; assetId?: string; mode?: string };
      };
      let value: unknown = { kind: 'released' };
      if (req.operation === 'media.preview') {
        if (req.payload.mode === 'probe-stream') {
          value =
            req.projectId === 'legacy'
              ? { kind: 'unbound' }
              : {
                  kind: 'bound',
                  value: { kind: req.payload.assetId === 'unsaved' ? 'not-declared' : 'available' },
                };
        } else
          value = {
            kind: 'bound',
            value: {
              kind: 'stream',
              token: (++next).toString(16).padStart(48, '0'),
              bytes,
              sha256,
              mimeType,
            },
          };
      } else if (req.operation === 'media.preview.access')
        value = {
          kind: 'bound',
          value: { kind: 'stream-access', token: req.payload.token, bytes, sha256, mimeType, path },
        };
      worker.emit('message', { version: 1, requestId: req.requestId, ok: true, value });
    });
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    try {
      for (let i = 0; i < 8; i++) {
        const p = (await control.preview('p1', { assetId: 'asset-' + i, mode: 'stream' })) as {
          token: string;
        };
        const response = await control.servePreview(
          new Request('joy-media-app://renderer/_joy-folder-preview/' + p.token),
        );
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        readers.push(reader);
        expect((await reader.read()).done).toBe(false);
      }
      expect(await control.preview('legacy', { assetId: 'legacy', mode: 'stream' })).toEqual({
        kind: 'unbound',
      });
      expect(await control.preview('p1', { assetId: 'unsaved', mode: 'stream' })).toEqual({
        kind: 'not-declared',
      });
      expect(await control.preview('p1', { assetId: 'ninth', mode: 'stream' })).toEqual({
        kind: 'unavailable',
      });
      expect(next).toBe(8);
    } finally {
      await Promise.allSettled(readers.map((reader) => reader.cancel()));
      await control.revokePreviewStreams();
      await control.stopPreviewStreams();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('holds submitted recovery publication until its receipt settles, refuses late abort and new uploads', async () => {
    const worker = new FakeWorker(),
      client = new ProjectFolderWorkerClient(worker.asWorker());
    const control = createProjectFolderControl(client);
    const token = 'a'.repeat(48);
    const begin = {
      action: 'begin' as const,
      assetId: 'large',
      expectedRevision: 'r1',
      sha256: 'b'.repeat(64),
      bytes: 17 * 1024 * 1024,
    };
    const started = control.restoreStream('p1', begin);
    const req = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
    worker.emit('message', {
      version: 1,
      requestId: req.requestId,
      ok: true,
      value: {
        kind: 'bound',
        value: {
          kind: 'begun',
          token,
          revision: begin.expectedRevision,
          sha256: begin.sha256,
          bytes: begin.bytes,
        },
      },
    });
    expect(await started).toMatchObject({ kind: 'begun', token });
    const finish = control.restoreStream('p1', { action: 'finish', token });
    expect(control.hasRecoveryPublication()).toBe(true);
    let drained = false;
    const closing = control.waitForRecoveryPublications().then(() => {
      drained = true;
    });
    expect(await control.restoreStream('p1', { action: 'abort', token })).toEqual({
      kind: 'unavailable',
    });
    expect(await control.restoreStream('p2', begin)).toEqual({ kind: 'unavailable' });
    expect(drained).toBe(false);
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    const last = worker.postMessage.mock.calls[1]?.[0] as { requestId: string };
    const receipt = { kind: 'restored', revision: 'r1', sha256: begin.sha256, bytes: begin.bytes };
    worker.emit('message', {
      version: 1,
      requestId: last.requestId,
      ok: true,
      value: { kind: 'bound', value: receipt },
    });
    expect(await finish).toEqual(receipt);
    await closing;
    expect(drained).toBe(true);
    expect(control.hasRecoveryPublication()).toBe(false);
  });

  it('scopes general import tokens to the import operation, not recovery or replacement', async () => {
    const worker = new FakeWorker(),
      client = new ProjectFolderWorkerClient(worker.asWorker()),
      control = createProjectFolderControl(client);
    const token = 'a'.repeat(48),
      assetId = 'folder-import-' + 'b'.repeat(32);
    const begin = {
      action: 'begin-import' as const,
      assetId,
      expectedRevision: 'r1',
      sha256: 'c'.repeat(64),
      bytes: 4,
      mediaKind: 'audio' as const,
      displayName: 'Test.wav',
      mimeType: 'audio/wav',
    };
    expect(await control.restoreStream('p1', begin)).toEqual({ kind: 'unavailable' });
    expect(await control.restoreStream('p1', begin, true)).toEqual({ kind: 'unavailable' });
    const pending = control.restoreStream('p1', begin, 'import');
    const req = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
    worker.emit('message', {
      version: 1,
      requestId: req.requestId,
      ok: true,
      value: {
        kind: 'bound',
        value: { kind: 'begun', token, revision: 'r1', sha256: begin.sha256, bytes: 4, assetId },
      },
    });
    expect(await pending).toMatchObject({ kind: 'begun', assetId, token });
    expect(await control.restoreStream('p1', { action: 'finish', token }, true)).toEqual({
      kind: 'unavailable',
    });
    expect(await control.restoreStream('p1', { action: 'abort', token })).toEqual({
      kind: 'unavailable',
    });
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    const finish = control.restoreStream('p1', { action: 'finish', token }, 'import');
    const last = worker.postMessage.mock.calls[1]?.[0] as { requestId: string };
    const receipt = { kind: 'added', revision: 'r1', sha256: begin.sha256, bytes: 4, assetId };
    worker.emit('message', {
      version: 1,
      requestId: last.requestId,
      ok: true,
      value: { kind: 'bound', value: receipt },
    });
    expect(await finish).toEqual(receipt);
  });

  it('prevents crossing exact recovery and replacement-stream token scopes', async () => {
    const worker = new FakeWorker(),
      client = new ProjectFolderWorkerClient(worker.asWorker());
    const control = createProjectFolderControl(client);
    const token = 'a'.repeat(48),
      replacementId = 'folder-replacement-0123456789abcdef';
    const begin = {
      action: 'begin-replacement' as const,
      assetId: 'old',
      replacementId,
      expectedRevision: 'r1',
      sha256: 'b'.repeat(64),
      bytes: 17 * 1024 * 1024,
      mimeType: 'audio/wav',
    };
    expect(await control.restoreStream('p1', begin)).toEqual({ kind: 'unavailable' });
    const started = control.restoreStream('p1', begin, true);
    const req = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
    worker.emit('message', {
      version: 1,
      requestId: req.requestId,
      ok: true,
      value: {
        kind: 'bound',
        value: {
          kind: 'begun',
          token,
          revision: 'r1',
          sha256: begin.sha256,
          bytes: begin.bytes,
          replacementId,
        },
      },
    });
    expect(await started).toMatchObject({ kind: 'begun', token, replacementId });
    expect(await control.restoreStream('p1', { action: 'finish', token })).toEqual({
      kind: 'unavailable',
    });
    expect(await control.restoreStream('p1', { action: 'abort', token })).toEqual({
      kind: 'unavailable',
    });
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    const finish = control.restoreStream('p1', { action: 'finish', token }, true);
    const last = worker.postMessage.mock.calls[1]?.[0] as { requestId: string };
    const receipt = {
      kind: 'imported',
      revision: 'r1',
      sha256: begin.sha256,
      bytes: begin.bytes,
      replacementId,
    };
    worker.emit('message', {
      version: 1,
      requestId: last.requestId,
      ok: true,
      value: { kind: 'bound', value: receipt },
    });
    expect(await finish).toEqual(receipt);
  });

  it('sends cooperative preview cancellation before waiting for ordinary shutdown', async () => {
    const worker = new FakeWorker(),
      dispose = vi.fn(async () => {});
    const client = new ProjectFolderWorkerClient(worker.asWorker(), 1000, dispose);
    const pending = client.request('p1', 'media.preview', { assetId: 'large', mode: 'stream' });
    const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
    const closing = client.shutdown();
    expect(worker.postMessage.mock.calls[1]?.[0]).toEqual({ kind: 'cancel-preview-preparation' });
    worker.emit('message', {
      version: 1,
      requestId: sent.requestId,
      ok: true,
      value: { kind: 'bound', value: { kind: 'unavailable' } },
    });
    await pending;
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledTimes(3));
    const shutdown = worker.postMessage.mock.calls[2]?.[0] as {
      requestId: string;
      operation: string;
    };
    expect(shutdown.operation).toBe('shutdown');
    worker.emit('message', {
      version: 1,
      requestId: shutdown.requestId,
      ok: true,
      value: { kind: 'closed' },
    });
    await closing;
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('correlates responses and drains pending work before shutdown', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.request('project-1', 'head.read', {});
    const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
    const shutdown = client.shutdown();
    await expect(client.request('project-1', 'head.read', {})).rejects.toBeInstanceOf(
      ProjectFolderWorkerOutcomeUnknownError,
    );
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.emit('message', {
      version: 1,
      requestId: sent.requestId,
      ok: true,
      value: { revision: 'r1' },
    });
    await expect(pending).resolves.toMatchObject({ ok: true, value: { revision: 'r1' } });
    await Promise.resolve();
    const closing = worker.postMessage.mock.calls[1]?.[0] as {
      requestId: string;
      operation: string;
    };
    expect(closing.operation).toBe('shutdown');
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.emit('message', {
      version: 1,
      requestId: closing.requestId,
      ok: true,
      value: { kind: 'closed' },
    });
    await shutdown;
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('reports an unknown outcome for all pending work if the worker exits', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.request('project-1', 'head.commit', {});
    worker.emit('exit', 1);
    await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    await expect(client.request('project-1', 'head.read', {})).rejects.toBeInstanceOf(
      ProjectFolderWorkerOutcomeUnknownError,
    );
    await expect(client.shutdown()).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
  });

  it('does not accept a reply for an unrelated request', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.request('project-1', 'head.read', {});
    worker.emit('message', { version: 1, requestId: 'other', ok: true, value: null });
    await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    await expect(client.shutdown()).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
  });
});

it('uses legacy data only for explicitly unbound IDs, never after worker failure', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker());
  const legacyRead = vi.fn(() => undefined);
  const heads = {
    readHead: legacyRead,
    inspectHead: vi.fn(),
    commit: vi.fn(),
    purgeHead: vi.fn(),
  } as unknown as ProjectHeadPort;
  const docs = { get: vi.fn(), put: vi.fn() } as unknown as ProjectDocumentPort;
  const ports = createProjectFolderPorts(client, heads, docs);

  const unbound = ports.heads.readHead('old-project');
  let sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', {
    version: 1,
    requestId: sent.requestId,
    ok: true,
    value: { kind: 'unbound' },
  });
  await expect(unbound).resolves.toBeUndefined();
  expect(legacyRead).toHaveBeenCalledOnce();

  const failed = ports.heads.readHead('folder-project');
  sent = worker.postMessage.mock.calls[1]?.[0] as { requestId: string };
  worker.emit('message', {
    version: 1,
    requestId: sent.requestId,
    ok: false,
    code: 'operation-failed',
  });
  await expect(failed).rejects.toThrow('Project folder operation failed');
  expect(legacyRead).toHaveBeenCalledOnce();
  const shutdown = client.shutdown();
  const closing = worker.postMessage.mock.calls[2]?.[0] as { requestId: string; operation: string };
  expect(closing.operation).toBe('shutdown');
  worker.emit('message', {
    version: 1,
    requestId: closing.requestId,
    ok: true,
    value: { kind: 'closed' },
  });
  await shutdown;
});

it('cleans the main-owned preview scratch after confirmed worker termination', async () => {
  const worker = new FakeWorker();
  const dispose = vi.fn(async () => {
    expect(worker.terminate).toHaveBeenCalledOnce();
  });
  const client = new ProjectFolderWorkerClient(worker.asWorker(), 1000, dispose);
  const closing = client.shutdown();
  const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', {
    version: 1,
    requestId: sent.requestId,
    ok: true,
    value: { kind: 'closed' },
  });
  await closing;
  expect(dispose).toHaveBeenCalledOnce();
});

it('terminates the owned worker when close acknowledgement times out', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker(), 20);
  await expect(client.shutdown()).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('retains reported cleanup phases and terminates after a failed acknowledgement', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker(), 1000);
  const shutdown = client.shutdown();
  const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', {
    version: 1,
    requestId: sent.requestId,
    ok: false,
    code: 'shutdown-failed',
    failures: [{ projectId: 'p1', phase: 'folder' }, { phase: 'catalog' }],
  });
  const error = await shutdown.catch((value) => value);
  expect(error).toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
  expect(error.failures).toEqual([{ projectId: 'p1', phase: 'folder' }, { phase: 'catalog' }]);
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('maps a late transactional legacy admission refusal to recovery', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker());
  const heads = {
    commit: vi.fn(() => {
      throw new ProjectFolderLegacyAdmissionError();
    }),
  } as unknown as ProjectHeadPort;
  const ports = createProjectFolderPorts(client, heads, {} as ProjectDocumentPort);
  const pending = ports.heads.commit({ projectId: 'old-project' } as Parameters<
    ProjectHeadPort['commit']
  >[0]);
  const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', {
    version: 1,
    requestId: sent.requestId,
    ok: true,
    value: { kind: 'unbound' },
  });
  const error = await pending.catch((value) => value);
  expect(error).toBeInstanceOf(ProjectFolderServiceError);
  expect(error.code).toBe('recovery');
});

it('keeps folder permanent deletion refusal typed and never falls back to legacy', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker());
  const legacyPurge = vi.fn();
  const ports = createProjectFolderPorts(
    client,
    { purgeHead: legacyPurge } as unknown as ProjectHeadPort,
    {} as ProjectDocumentPort,
  );
  const refused = ports.heads.purgeHead('folder', 'r1', 1);
  const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', {
    version: 1,
    requestId: sent.requestId,
    ok: false,
    code: 'folder-purge-unsupported',
  });
  await expect(refused).rejects.toMatchObject({
    name: 'ProjectFolderServiceError',
    code: 'folder-purge-unsupported',
  });
  expect(legacyPurge).not.toHaveBeenCalled();
  const legacy = ports.heads.purgeHead('legacy', null);
  const next = worker.postMessage.mock.calls[1]?.[0] as { requestId: string };
  worker.emit('message', {
    version: 1,
    requestId: next.requestId,
    ok: true,
    value: { kind: 'unbound' },
  });
  await expect(legacy).resolves.toBeUndefined();
  expect(legacyPurge).toHaveBeenCalledExactlyOnceWith('legacy', null, undefined);
});

it('discards a font read after renderer revocation', async () => {
  const worker = new FakeWorker();
  const control = createProjectFolderControl(new ProjectFolderWorkerClient(worker.asWorker()));
  const pending = control.readFont('project', 'body');
  const sent = worker.postMessage.mock.calls[0]![0] as { requestId: string };
  await control.revokePreviewStreams();
  worker.emit('message', {
    version: 1,
    requestId: sent.requestId,
    ok: true,
    value: { kind: 'bound', value: { kind: 'ready', data: new Uint8Array(12) } },
  });
  expect(await pending).toEqual({ kind: 'unavailable' });
});

describe('PORT-03-T2 folder lifecycle, trash/restore, library rebuild, fingerprint relink, and saved versions', () => {
  const cleanupRoots: string[] = [];
  const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

  function makeWorkspace(): { root: string; projectsRoot: string; catalogPath: string } {
    const root = mkdtempSync(join(tmpdir(), 'joy-port03-t2-'));
    cleanupRoots.push(root);
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot);
    return { root, projectsRoot, catalogPath: join(root, 'catalog.sqlite') };
  }

  async function seedProject(options: {
    projectsRoot: string;
    catalogPath: string;
    projectId: string;
    title: string;
    mediaBytes?: Buffer;
    mediaName?: string;
    coverBytes?: Buffer;
  }) {
    const mediaBytes = options.mediaBytes ?? Buffer.from('interview-mp4-canonical-bytes-v1');
    const mediaSha = sha(mediaBytes);
    const coverBytes = options.coverBytes ?? Buffer.from('png-cover-poster-fixture');
    const coverSha = sha(coverBytes);
    const empty = createEmptyEditorProject({
      projectId: options.projectId,
      title: options.title,
      now: '2026-12-09T11:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const visual = {
      ...empty.visual,
      assets: {
        'media-1': {
          id: 'media-1',
          kind: 'video' as const,
          displayName: options.mediaName ?? 'interview.mp4',
          sha256: mediaSha,
          bytes: mediaBytes.length,
          descriptor: { mimeType: 'video/mp4' },
        },
        'cover-img': {
          id: 'cover-img',
          kind: 'image' as const,
          displayName: 'cover.png',
          sha256: coverSha,
          bytes: coverBytes.length,
          descriptor: { mimeType: 'image/png' },
        },
      },
      pluginData: {
        ...empty.visual.pluginData,
        'joy.cover': { assetId: 'cover-img', sha256: coverSha },
      },
    };
    const bundle = {
      timeline: empty.timeline,
      visual,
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
        policyDigest: 'test-seed',
        operationDigest: `seed-${options.projectId}`,
        bundle,
      },
      originals: [
        { assetId: 'media-1', bytes: mediaBytes },
        { assetId: 'cover-img', bytes: coverBytes },
      ],
    });
    if (!created.ok) throw new Error(created.message);
    const catalog = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
    try {
      return {
        projectId: options.projectId,
        revision: created.value.revision,
        folder: catalog.get(options.projectId)!.root,
        mediaSha,
        mediaBytes,
        coverSha,
      };
    } finally {
      catalog.close();
    }
  }

  afterEach(() => {
    for (const dir of cleanupRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('OF-014: soft-trashes with Persian ZWNJ folder/resources, survives restart, restores deterministically without clobber, and manifest-gates permanent delete', async () => {
    const { root, projectsRoot, catalogPath } = makeWorkspace();
    const seeded = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-of014-persian',
      title: 'تدوین_می‌خواهم_پروژهٔ_۱',
    });
    // Add project font, LUT, and caption resource files inside the project folder.
    mkdirSync(join(seeded.folder, 'fonts'), { recursive: true });
    mkdirSync(join(seeded.folder, 'luts'), { recursive: true });
    mkdirSync(join(seeded.folder, 'captions'), { recursive: true });
    const fontBytes = Buffer.from('Vazirmatn-Regular-TTF-data');
    const lutBytes = Buffer.from('LUT_3D_SIZE 2\n0 0 0\n1 1 1\n');
    const capBytes = Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nسلام دنیا\n');
    writeFileSync(join(seeded.folder, 'fonts', 'vazirmatn.ttf'), fontBytes);
    writeFileSync(join(seeded.folder, 'luts', 'warm.cube'), lutBytes);
    writeFileSync(join(seeded.folder, 'captions', 'fa.srt'), capBytes);

    const trashed = await softTrashProjectFolder({
      projectsRoot,
      projectFolder: seeded.folder,
      catalogPath,
      reason: 'user-trash',
    });
    expect(trashed.ok).toBe(true);
    if (!trashed.ok) throw new Error(trashed.message);
    expect(existsSync(seeded.folder)).toBe(false);
    expect(existsSync(trashed.value.trashedFolderPath)).toBe(true);

    // Simulate restart by listing from disk & reopening catalog.
    const catAfterTrash = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catAfterTrash.list()).toEqual([]);
      expect(catAfterTrash.listTrash().map((t) => t.trashId)).toEqual([trashed.value.trashId]);
    } finally {
      catAfterTrash.close();
    }
    const listedTrash = listTrashedProjectFolders({ projectsRoot, catalogPath });
    expect(listedTrash.ok).toBe(true);
    if (listedTrash.ok) {
      expect(listedTrash.value).toHaveLength(1);
      expect(listedTrash.value[0]?.projectId).toBe(seeded.projectId);
      expect(listedTrash.value[0]?.manifestSha256).toBe(trashed.value.manifestSha256);
    }

    // Create a colliding directory at the original path: refuse clobber by default, allow deterministic rename when requested.
    mkdirSync(seeded.folder);
    writeFileSync(join(seeded.folder, 'keep-existing.txt'), 'do-not-clobber');
    const refusedCollision = await restoreTrashedProjectFolder({
      projectsRoot,
      trashId: trashed.value.trashId,
      catalogPath,
      onCollision: 'refuse',
    });
    expect(refusedCollision.ok).toBe(false);
    expect(readFileSync(join(seeded.folder, 'keep-existing.txt'), 'utf8')).toBe('do-not-clobber');

    const renamedRestore = await restoreTrashedProjectFolder({
      projectsRoot,
      trashId: trashed.value.trashId,
      catalogPath,
      onCollision: 'rename',
    });
    if (!renamedRestore.ok) throw new Error(`${renamedRestore.code}: ${renamedRestore.message}`);
    expect(renamedRestore.ok).toBe(true);
    expect(renamedRestore.value.restoredFolder).not.toBe(seeded.folder);
    expect(
      readFileSync(join(renamedRestore.value.restoredFolder, 'fonts', 'vazirmatn.ttf')),
    ).toEqual(fontBytes);
    expect(readFileSync(join(renamedRestore.value.restoredFolder, 'luts', 'warm.cube'))).toEqual(
      lutBytes,
    );
    expect(readFileSync(join(renamedRestore.value.restoredFolder, 'captions', 'fa.srt'))).toEqual(
      capBytes,
    );
    expect(readFileSync(join(seeded.folder, 'keep-existing.txt'), 'utf8')).toBe('do-not-clobber');
    rmSync(seeded.folder, { recursive: true, force: true });

    // Re-trash the restored project and verify manifest-gated permanent delete safety.
    const trashedAgain = await softTrashProjectFolder({
      projectsRoot,
      projectFolder: renamedRestore.value.restoredFolder,
      catalogPath,
    });
    expect(trashedAgain.ok).toBe(true);
    if (!trashedAgain.ok) throw new Error(trashedAgain.message);

    // Arbitrary user directory MUST NEVER be deleted!
    const userDir = join(root, 'user-documents');
    mkdirSync(userDir);
    writeFileSync(join(userDir, 'important.txt'), 'precious-user-file');
    const refuseUserDir = permanentlyDeleteTrashedProjectFolder({
      projectsRoot,
      targetPath: userDir,
      trashId: trashedAgain.value.trashId,
      catalogPath,
    });
    expect(refuseUserDir.ok).toBe(false);
    expect(readFileSync(join(userDir, 'important.txt'), 'utf8')).toBe('precious-user-file');

    // Active non-trashed project folder MUST NEVER be deleted!
    const activeProject = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-active-protected',
      title: 'Protected Active',
    });
    const refuseActive = permanentlyDeleteTrashedProjectFolder({
      projectsRoot,
      targetPath: activeProject.folder,
      trashId: trashedAgain.value.trashId,
      catalogPath,
    });
    expect(refuseActive.ok).toBe(false);
    expect(existsSync(activeProject.folder)).toBe(true);

    // Tampered manifest inside trashed entry MUST fail closed with zero deletion!
    const extraUnexpected = join(
      projectsRoot,
      '.joy-trash',
      trashedAgain.value.trashId,
      'unexpected.txt',
    );
    writeFileSync(extraUnexpected, 'tamper');
    const refuseTampered = permanentlyDeleteTrashedProjectFolder({
      projectsRoot,
      targetPath: join(projectsRoot, '.joy-trash', trashedAgain.value.trashId),
      trashId: trashedAgain.value.trashId,
      catalogPath,
    });
    expect(refuseTampered.ok).toBe(false);
    expect(existsSync(trashedAgain.value.trashedFolderPath)).toBe(true);
    rmSync(extraUnexpected);

    // Valid manifest-gated permanent delete succeeds cleanly.
    const deleted = permanentlyDeleteTrashedProjectFolder({
      projectsRoot,
      targetPath: join(projectsRoot, '.joy-trash', trashedAgain.value.trashId),
      trashId: trashedAgain.value.trashId,
      catalogPath,
      expectedProjectId: seeded.projectId,
      expectedManifestSha256: trashedAgain.value.manifestSha256,
    });
    expect(deleted.ok).toBe(true);
    expect(existsSync(join(projectsRoot, '.joy-trash', trashedAgain.value.trashId))).toBe(false);
  }, 30_000);

  it('OF-009: quarantines damaged/corrupt catalog index DB and rebuilds exact names, cover hashes, revisions, and UUIDs', async () => {
    const { root, projectsRoot, catalogPath } = makeWorkspace();
    const p1 = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-of009-fa',
      title: 'مستند_می‌خواهم_۱',
      coverBytes: Buffer.from('cover-1-bytes-persian'),
    });
    const p2 = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-of009-en',
      title: 'Studio Documentary Two',
      coverBytes: Buffer.from('cover-2-bytes-doc'),
    });
    await setProjectFolderCoverReference({
      projectFolder: p1.folder,
      coverAssetId: 'cover-img',
      coverSha256: p1.coverSha,
      coverRelativePath: `assets/${p1.coverSha}.bin`,
      catalogPath,
    });
    await setProjectFolderCoverReference({
      projectFolder: p2.folder,
      coverAssetId: 'cover-img',
      coverSha256: p2.coverSha,
      coverRelativePath: `assets/${p2.coverSha}.bin`,
      catalogPath,
    });

    // Also place a trashed folder, a non-project folder, and a junction in projectsRoot that MUST be skipped.
    const p3Trashed = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-of009-trashed',
      title: 'Trashed Ignore',
    });
    await softTrashProjectFolder({ projectsRoot, projectFolder: p3Trashed.folder, catalogPath });
    mkdirSync(join(projectsRoot, 'NonProjectNotes'));
    const outsideTarget = join(root, 'outside-junction');
    mkdirSync(outsideTarget);
    symlinkSync(
      outsideTarget,
      join(projectsRoot, 'Alias.joyproj'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const catBefore = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const truthBefore = catBefore.listLibraryIndex();
    catBefore.close();
    expect(truthBefore).toHaveLength(2);

    // Corrupt/truncate the catalog SQLite DB.
    const corruptPayload = Buffer.from('CORRUPT-NOT-A-SQLITE-DATABASE-TRUNCATED');
    writeFileSync(catalogPath, corruptPayload);

    const rebuilt = await rebuildProjectLibraryIndex({ projectsRoot, catalogPath });
    expect(rebuilt.ok).toBe(true);
    if (!rebuilt.ok) throw new Error(rebuilt.message);
    expect(rebuilt.value.quarantinedBackupPath).toBeTruthy();
    expect(readFileSync(rebuilt.value.quarantinedBackupPath!)).toEqual(corruptPayload);
    expect(rebuilt.value.rebuiltCount).toBe(2);
    expect(rebuilt.value.skippedFolders).toContain('Alias.joyproj');

    const catAfter = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      const rebuiltIndex = catAfter.listLibraryIndex();
      expect(
        rebuiltIndex.map((e) => ({
          projectId: e.projectId,
          title: e.title,
          revision: e.revision,
          coverAssetId: e.coverAssetId,
          coverSha256: e.coverSha256,
          folderRoot: e.folderRoot,
        })),
      ).toEqual(
        truthBefore.map((e) => ({
          projectId: e.projectId,
          title: e.title,
          revision: e.revision,
          coverAssetId: e.coverAssetId,
          coverSha256: e.coverSha256,
          folderRoot: e.folderRoot,
        })),
      );
      expect(
        catAfter
          .list()
          .map((r) => r.projectId)
          .sort(),
      ).toEqual(['proj-of009-en', 'proj-of009-fa']);
    } finally {
      catAfter.close();
    }
  }, 30_000);

  it('OF-010: detects missing media and relinks ONLY the candidate matching byte size AND SHA-256 across same-named files', async () => {
    const { root, projectsRoot, catalogPath } = makeWorkspace();
    const realBytes = Buffer.from('REAL-INTERVIEW-MP4-CONTENT-WITH-EXACT-BYTES-0123456789');
    const seeded = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-of010-relink',
      title: 'Relink Project',
      mediaBytes: realBytes,
      mediaName: 'interview.mp4',
    });

    // Simulate missing/offline media by deleting the stored original binary.
    const ownedBin = join(seeded.folder, 'assets', `${seeded.mediaSha}.bin`);
    rmSync(ownedBin);

    const detected = await inspectProjectMissingMedia(seeded.folder);
    expect(detected.ok).toBe(true);
    if (!detected.ok) throw new Error(detected.message);
    expect(detected.value.missingAssets).toEqual([
      expect.objectContaining({
        assetId: 'media-1',
        displayName: 'interview.mp4',
        expectedSha256: seeded.mediaSha,
        expectedBytes: realBytes.length,
        status: 'missing',
      }),
    ]);

    // Create two moved candidate directories with the EXACT same filename 'interview.mp4'
    const dirA = join(root, 'moved-dirA');
    const dirB = join(root, 'moved-dirB');
    mkdirSync(dirA);
    mkdirSync(dirB);
    // Same length, wrong bytes -> wrong SHA-256!
    const wrongSameLength = Buffer.from('FAKE-INTERVIEW-MP4-CONTENT-WITH-EXACT-BYTES-9999999999');
    expect(wrongSameLength.length).toBe(realBytes.length);
    writeFileSync(join(dirA, 'interview.mp4'), wrongSameLength);
    writeFileSync(join(dirB, 'interview.mp4'), realBytes);

    // Scanning only dirA MUST refuse and leave assets empty.
    const refuseWrong = await relinkMissingMediaByFingerprint({
      projectFolder: seeded.folder,
      assetId: 'media-1',
      searchDirectories: [dirA],
    });
    expect(refuseWrong.ok).toBe(false);
    if (!refuseWrong.ok) expect(refuseWrong.code).toBe('no-matching-candidate');
    expect(existsSync(ownedBin)).toBe(false);

    // Scanning [dirA, dirB] rejects dirA and relinks ONLY dirB!
    const relinked = await relinkMissingMediaByFingerprint({
      projectFolder: seeded.folder,
      assetId: 'media-1',
      searchDirectories: [dirA, dirB],
    });
    expect(relinked.ok).toBe(true);
    if (!relinked.ok) throw new Error(relinked.message);
    expect(relinked.value.relinkedAssetIds).toEqual(['media-1']);
    expect(relinked.value.matchedFiles['media-1']).toBe(join(dirB, 'interview.mp4'));
    expect(relinked.value.decisionsByAsset['media-1']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: join(dirA, 'interview.mp4'),
          status: 'rejected',
          reason: 'sha256-mismatch',
        }),
        expect.objectContaining({
          path: join(dirB, 'interview.mp4'),
          status: 'matched',
          sha256: seeded.mediaSha,
        }),
      ]),
    );
    expect(relinked.value.verifiedPlaybackReady).toBe(true);
    expect(relinked.value.verifiedExportReady).toBe(true);
    expect(sha(readFileSync(ownedBin))).toBe(seeded.mediaSha);

    const postCheck = await inspectProjectMissingMedia(seeded.folder);
    expect(postCheck.ok).toBe(true);
    if (postCheck.ok) expect(postCheck.value.missingAssets).toEqual([]);

    // Confirm export materialization succeeds with readback hash match.
    const opened = await openProjectFolder(seeded.folder, seeded.projectId, 'read-only');
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      try {
        const mat = await materializeProjectFolderAsset(
          opened.value,
          { id: 'media-1', kind: 'video', sha256: seeded.mediaSha, bytes: realBytes.length },
          root,
        );
        expect(mat.ok).toBe(true);
        if (mat.ok) {
          expect(sha(readFileSync(mat.value.path))).toBe(seeded.mediaSha);
          await mat.value.dispose();
        }
      } finally {
        await opened.value.close();
      }
    }
  }, 30_000);

  it('OF-015: enforces saved version retention cap, reports expired versions, restores earliest pinned & last two versions, and preserves current pre-restore edit', async () => {
    const { projectsRoot, catalogPath } = makeWorkspace();
    const seeded = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-of015-versions',
      title: 'V1 Initial',
    });

    const editHeadTitle = async (newTitle: string, key: string) => {
      const opened = await openProjectFolder(seeded.folder, seeded.projectId, 'write');
      if (!opened.ok) throw new Error(opened.message);
      try {
        const res = await withProjectFolderOperation(opened.value, seeded.projectId, true, (db) => {
          const head = readSavedProjectHeadFromDatabase(db, seeded.projectId)!;
          const store = new SqliteProjectHeadStore({ database: db });
          try {
            return store.commitWithUndo({
              projectId: seeded.projectId,
              requestKey: key,
              expectedRevision: head.revision,
              policyDigest: 'test-version-edit',
              operationDigest: key,
              bundle: {
                ...head.bundle,
                visual: { ...head.bundle.visual, title: newTitle },
              },
            });
          } finally {
            store.close();
          }
        });
        if (!res.ok) throw new Error(res.message);
        return res.value.resultingRevision;
      } finally {
        await opened.value.close();
      }
    };

    // Create 5 versions with cap = 3 (v1 pinned, v2..v5 unpinned -> v2 and v3 must expire!)
    const v1 = await createSavedVersion({
      projectFolder: seeded.folder,
      label: 'V1 Pinned',
      pinned: true,
      maxVersions: 3,
      previewFrame: {
        bytes: Buffer.from('preview-frame-v1'),
        mimeType: 'image/png',
        extension: 'png',
      },
    });
    expect(v1.ok).toBe(true);
    if (!v1.ok) throw new Error(v1.message);

    await editHeadTitle('V2 Title', 'edit-v2');
    const v2 = await createSavedVersion({
      projectFolder: seeded.folder,
      label: 'V2',
      maxVersions: 3,
    });
    await editHeadTitle('V3 Title', 'edit-v3');
    const v3 = await createSavedVersion({
      projectFolder: seeded.folder,
      label: 'V3',
      maxVersions: 3,
    });
    await editHeadTitle('V4 Title', 'edit-v4');
    const v4 = await createSavedVersion({
      projectFolder: seeded.folder,
      label: 'V4',
      maxVersions: 3,
    });
    await editHeadTitle('V5 Title', 'edit-v5');
    const v5 = await createSavedVersion({
      projectFolder: seeded.folder,
      label: 'V5',
      maxVersions: 3,
    });

    expect(v2.ok && v3.ok && v4.ok && v5.ok).toBe(true);
    if (!v2.ok || !v3.ok || !v4.ok || !v5.ok) throw new Error('Version creation failed');

    expect(v5.value.retainedVersions.map((v) => v.label)).toEqual(['V1 Pinned', 'V4', 'V5']);
    expect(v5.value.expiredVersions.map((e) => e.label)).toEqual(['V2', 'V3']);
    expect(v5.value.expiredVersions.every((e) => e.reason === 'retention-cap')).toBe(true);
    expect(existsSync(join(seeded.folder, v1.value.version.previewRelativePath!))).toBe(true);

    // Make a live un-versioned edit before restoring v1.
    await editHeadTitle('Current Uncheckpointed Edit 6', 'edit-live-6');

    // Restore V1 Pinned -> must preserve Current Edit 6 automatically!
    const restoredV1 = await restoreSavedVersion({
      projectFolder: seeded.folder,
      versionId: v1.value.version.versionId,
    });
    expect(restoredV1.ok).toBe(true);
    if (!restoredV1.ok) throw new Error(restoredV1.message);
    expect(restoredV1.value.preservedCurrentVersion.kind).toBe('pre-restore-auto');

    // Verify head is now V1 Initial.
    const readTitle = async () => {
      const opened = await openProjectFolder(seeded.folder, seeded.projectId, 'read-only');
      if (!opened.ok) throw new Error(opened.message);
      try {
        const res = await withProjectFolderOperation(
          opened.value,
          seeded.projectId,
          false,
          (db) => readSavedProjectHeadFromDatabase(db, seeded.projectId)!.bundle.visual.title,
        );
        if (!res.ok) throw new Error(res.message);
        return res.value;
      } finally {
        await opened.value.close();
      }
    };
    expect(await readTitle()).toBe('V1 Initial');

    // Restore the last two versions (V4 and V5) AND the preserved pre-restore edit 6!
    const restoredV4 = await restoreSavedVersion({
      projectFolder: seeded.folder,
      versionId: v4.value.version.versionId,
    });
    expect(restoredV4.ok).toBe(true);
    expect(await readTitle()).toBe('V4 Title');

    const restoredV5 = await restoreSavedVersion({
      projectFolder: seeded.folder,
      versionId: v5.value.version.versionId,
    });
    expect(restoredV5.ok).toBe(true);
    expect(await readTitle()).toBe('V5 Title');

    const restoredEdit6 = await restoreSavedVersion({
      projectFolder: seeded.folder,
      versionId: restoredV1.value.preservedCurrentVersion.versionId,
    });
    expect(restoredEdit6.ok).toBe(true);
    expect(await readTitle()).toBe('Current Uncheckpointed Edit 6');

    const listed = await listSavedVersions(seeded.folder);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value.expiredVersions.map((e) => e.label)).toEqual(['V2', 'V3']);
      expect(listed.value.versions.some((v) => v.versionId === v1.value.version.versionId)).toBe(
        true,
      );
      expect(listed.value.versions.some((v) => v.versionId === v4.value.version.versionId)).toBe(
        true,
      );
      expect(listed.value.versions.some((v) => v.versionId === v5.value.version.versionId)).toBe(
        true,
      );
      expect(
        listed.value.versions.some(
          (v) => v.versionId === restoredV1.value.preservedCurrentVersion.versionId,
        ),
      ).toBe(true);
    }
  }, 30_000);

  it('registers an external project, safely creates in a chosen parent, and retains both across rebuild', async () => {
    const { root, projectsRoot, catalogPath } = makeWorkspace();
    const external = join(root, 'External');
    const customParent = join(root, 'Custom');
    const scratch = join(root, 'scratch');
    for (const dir of [external, customParent, scratch]) mkdirSync(dir);
    const seeded = await seedProject({
      projectsRoot: external,
      catalogPath: join(root, 'other-profile.sqlite'),
      projectId: 'picked-existing',
      title: 'Picked Existing',
    });
    const copied = await seedProject({
      projectsRoot: customParent,
      catalogPath: join(root, 'third-profile.sqlite'),
      projectId: seeded.projectId,
      title: 'Same identity elsewhere',
    });
    const projectId = 'picked-new';
    const title = 'Picked New';
    const empty = createEmptyEditorProject({
      projectId,
      title,
      now: '2026-12-09T11:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const commit = {
      projectId,
      requestKey: 'picked-location-create',
      expectedRevision: null,
      policyDigest: 'test',
      operationDigest: 'test',
      bundle: { ...empty, lookInstances: emptyLookInstancesDocument(projectId) },
    };
    const customFolder = join(customParent, projectFolderName(title, projectId));
    const displacedParent = join(root, 'MovedCustom');
    const location = {
      root: customParent,
      parentIdentity: projectDirectoryIdentity(customParent)!,
    };
    expect(location.parentIdentity).toBeDefined();
    let runtime = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    let seq = 0;
    const call = (operation: string, payload: unknown, scope = 'worker-control') =>
      runtime.dispatch({
        version: 1,
        requestId: `picker-${++seq}`,
        projectId: scope,
        operation,
        payload,
      });
    try {
      expect(await call('folder.register-selected', { folder: external })).toMatchObject({
        ok: true,
        value: { kind: 'error', code: 'invalid-input' },
      });
      const alias = join(root, 'Alias.joyproj');
      symlinkSync(seeded.folder, alias, 'junction');
      expect(await call('folder.register-selected', { folder: alias })).toMatchObject({
        ok: true,
        value: { kind: 'error', code: 'unsafe-path' },
      });
      for (let attempt = 0; attempt < 2; attempt++)
        expect(await call('folder.register-selected', { folder: seeded.folder })).toMatchObject({
          ok: true,
          value: { kind: 'opened', projectId: seeded.projectId },
        });
      expect(await call('folder.register-selected', { folder: copied.folder })).toMatchObject({
        ok: true,
        value: { kind: 'error', code: 'conflict' },
      });
      expect(await call('head.read', {}, seeded.projectId)).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { revision: seeded.revision } },
      });

      expect(await call('create', { title, commit, location: {} }, projectId)).toMatchObject({
        ok: true,
        value: { kind: 'location-unavailable' },
      });
      renameSync(customParent, displacedParent);
      mkdirSync(customParent);
      expect(await call('create', { title, commit, location }, projectId)).toMatchObject({
        ok: true,
        value: { kind: 'location-unavailable' },
      });
      expect(readdirSync(customParent)).toEqual([]);
      rmdirSync(customParent);
      symlinkSync(displacedParent, customParent, 'junction');
      expect(await call('create', { title, commit, location }, projectId)).toMatchObject({
        ok: true,
        value: { kind: 'location-unavailable' },
      });
      expect(existsSync(customFolder)).toBe(false);
      unlinkSync(customParent);
      renameSync(displacedParent, customParent);
      expect(await call('create', { title, commit, location }, projectId)).toMatchObject({
        ok: true,
        value: { kind: 'created', projectId },
      });
      expect(existsSync(customFolder)).toBe(true);
      expect(existsSync(join(projectsRoot, projectFolderName(title, projectId)))).toBe(false);

      await call('shutdown', {});
      runtime = createProjectFolderWorkerRuntime({
        catalogPath,
        projectsRoot,
        previewScratchRoot: scratch,
      });
      renameSync(customParent, displacedParent);
      mkdirSync(customParent);
      expect(await call('create', { title, commit, location: {} }, projectId)).toMatchObject({
        ok: false,
        code: 'changed',
      });
      expect(readdirSync(customParent)).toEqual([]);
      rmdirSync(customParent);
      renameSync(displacedParent, customParent);
      expect(await call('create', { title, commit, location: {} }, projectId)).toMatchObject({
        ok: true,
        value: { kind: 'created', projectId, replayed: true },
      });
      expect(await call('library.rebuild-index', {})).toMatchObject({
        ok: true,
        value: { rebuiltCount: 0 },
      });
      expect(await call('head.read', {}, seeded.projectId)).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { revision: seeded.revision } },
      });
      const trash = (await call('folder.trash', {}, projectId)) as {
        value?: { value: { trashId: string } };
      };
      expect(trash).toMatchObject({ ok: true, value: { kind: 'bound' } });
      expect(existsSync(customFolder)).toBe(false);
      expect(
        await call('folder.restore', { trashId: trash.value!.value.trashId }, projectId),
      ).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { projectId } },
      });
      expect(existsSync(customFolder)).toBe(true);
    } finally {
      await call('shutdown', {});
    }
  });

  it.each(['stop-before-admission', 'stop-after-save'] as const)(
    'arbitrates %s at the real folder worker transaction',
    async (order) => {
      const { root, projectsRoot, catalogPath } = makeWorkspace();
      const scratch = join(root, 'scratch');
      mkdirSync(scratch);
      const seeded = await seedProject({
        projectsRoot,
        catalogPath,
        projectId: 'approved-stop-worker',
        title: 'Before approved change',
      });
      const path = join(seeded.folder, 'project.sqlite');
      const reader = new DatabaseSync(path, { readOnly: true });
      const original = readSavedProjectHeadFromDatabase(reader, seeded.projectId)!;
      reader.close();
      const approval = {
        projectId: seeded.projectId,
        expectedRevision: original.revision,
        requestKey: 'approved-stop',
        operationDigest: 'edit-title',
        policyDigest: 'local-only',
        bundle: { ...original.bundle, visual: { ...original.bundle.visual, title: 'Approved' } },
      };
      const runtime = createProjectFolderWorkerRuntime({
        catalogPath,
        projectsRoot,
        previewScratchRoot: scratch,
      });
      let sequence = 0;
      const call = (operation: string, payload: unknown) =>
        runtime.dispatch(
          structuredClone({
            version: 1,
            requestId: 'stop-' + ++sequence,
            operation,
            projectId: seeded.projectId,
            payload,
          }),
        );

      const shouldCommit = order === 'stop-after-save';
      try {
        const admission = createApprovedHeadAdmission();
        const commit = call('head.commit-with-undo', { ...approval, approvalAdmission: admission });
        if (!shouldCommit) stopApprovedHeadAdmission(admission);
        const first = await commit;
        if (shouldCommit) {
          expect(first).toMatchObject({
            ok: true,
            value: {
              kind: 'bound',
              value: { projectId: seeded.projectId, baseRevision: original.revision },
            },
          });
          stopApprovedHeadAdmission(admission);
        } else {
          // The retirement IPC has deliberately not been sent yet. The shared
          // admission itself must protect the transaction already in the worker.
          expect(first).toMatchObject({ ok: false, code: 'request-retired' });
          expect(await call('head.receipt', approval)).toMatchObject({
            ok: true,
            value: { kind: 'bound', value: { kind: 'missing' } },
          });
        }
        expect(await call('head.retire', approval)).toMatchObject({
          ok: true,
          value: { kind: 'bound', value: { kind: shouldCommit ? 'saved' : 'retired' } },
        });
        const replay = await call('head.commit-with-undo', approval);
        if (shouldCommit) {
          if (!first?.ok || !replay?.ok) throw new Error('Expected the original durable receipt');
          expect(replay.value).toEqual(first.value);
        } else {
          expect(replay).toMatchObject({ ok: false, code: 'request-retired' });
        }
      } finally {
        await call('shutdown', {});
      }

      const reopened = new DatabaseSync(path, { readOnly: true });
      try {
        const saved = readSavedProjectHeadFromDatabase(reopened, seeded.projectId);
        expect(saved?.bundle.visual.title).toBe(
          shouldCommit ? 'Approved' : 'Before approved change',
        );
        if (shouldCommit) expect(saved?.revision).not.toBe(original.revision);
        else expect(saved).toEqual(original);
        expect(
          reopened.prepare('SELECT count(*) AS count FROM project_head_receipts').get()?.count,
        ).toBe(shouldCommit ? 2 : 1);
        expect(
          reopened.prepare('SELECT count(*) AS count FROM project_head_undo').get()?.count,
        ).toBe(shouldCommit ? 1 : 0);
      } finally {
        reopened.close();
      }
    },
  );

  it('wires saved versions, trash/restore, and library rebuild through the real folder worker dispatcher', async () => {
    const { root, projectsRoot, catalogPath } = makeWorkspace();
    const scratch = join(root, 'scratch');
    mkdirSync(scratch);
    const seeded = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-worker-t2',
      title: 'Worker Lifecycle',
    });
    const runtime = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    let seq = 0;
    const call = (operation: string, payload: unknown, scope = seeded.projectId) =>
      runtime.dispatch({
        version: 1,
        requestId: `w-${++seq}`,
        projectId: scope,
        operation,
        payload,
      });

    try {
      const ver = await call('versions.create', {
        label: 'worker-v1',
        pinned: true,
        maxVersions: 2,
      });
      expect(ver).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { version: { label: 'worker-v1' } } },
      });

      const trash = (await call('folder.trash', { reason: 'worker-test' })) as {
        ok: boolean;
        value: { kind: string; value: { trashId: string } };
      };
      expect(trash.ok).toBe(true);
      const trashId = trash.value.value.trashId;

      const restore = await call('folder.restore', { trashId });
      expect(restore).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { projectId: seeded.projectId } },
      });

      const rebuilt = await call('library.rebuild-index', {}, 'worker-control');
      expect(rebuilt).toMatchObject({ ok: true, value: { rebuiltCount: 1 } });
    } finally {
      await call('shutdown', {}, 'worker-control');
    }
  }, 30_000);

  it('keeps catalog binding valid after failed renameProjectFolder rollback so OPS-01 worker command.apply and undo succeed (Defect 1)', async () => {
    const { root, projectsRoot, catalogPath } = makeWorkspace();
    const scratch = join(root, 'scratch');
    mkdirSync(scratch);
    const seeded = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-ops01-rollback',
      title: 'Original Active Title',
    });

    const conflictingTarget = join(
      projectsRoot,
      projectFolderName('Colliding Target', seeded.projectId),
    );
    const cat = new SqliteProjectFolderCatalog(catalogPath);
    try {
      const b = cat.get(seeded.projectId)!.binding!;
      cat.register({ projectId: 'other-id', root: conflictingTarget, binding: b });
    } finally {
      cat.close();
    }

    const failedRename = await renameProjectFolder({
      projectsRoot,
      sourceFolder: seeded.folder,
      newTitle: 'Colliding Target',
      expectedProjectId: seeded.projectId,
      catalogPath,
    });
    expect(failedRename.ok).toBe(false);

    const runtime = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    let seq = 0;
    const call = (operation: string, payload: unknown) =>
      runtime.dispatch({
        version: 1,
        requestId: `r-${++seq}`,
        projectId: seeded.projectId,
        operation,
        payload,
      });
    try {
      const opened = (await call('head.read', {})) as {
        ok: boolean;
        value: {
          kind: string;
          value: {
            revision: string;
            bundle: ReturnType<typeof createEmptyEditorProject> & { lookInstances: unknown };
          };
        };
      };
      expect(opened).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { revision: seeded.revision } },
      });

      const binding = (await call('command.binding', {})) as {
        ok: boolean;
        value: { kind: string; value: { bindingFence: string } };
      };
      expect(binding).toMatchObject({ ok: true, value: { kind: 'bound' } });
      const bindingFence = binding.value.value.bindingFence;

      const applied = (await call('command.apply', {
        projectId: seeded.projectId,
        expectedRevision: opened.value.value.revision,
        requestId: 'apply-after-rename-rollback',
        actor: { type: 'human', id: 'editor' },
        bindingFence,
        command: {
          type: 'timeline.renameTrack',
          payload: { compositionId: 'root', trackId: 'track-0', newName: 'Track After Rollback' },
        },
      })) as { ok: boolean; value: { kind: string; value: { resultingRevision: string } } };
      expect(applied).toMatchObject({ ok: true, value: { kind: 'bound' } });

      const afterApply = (await call('head.read', {})) as {
        ok: boolean;
        value: { kind: string; value: { bundle: ReturnType<typeof createEmptyEditorProject> } };
      };
      expect(afterApply.value.value.bundle.timeline.compositions['root']?.tracks[0]?.name).toBe(
        'Track After Rollback',
      );

      const undone = await call('command.undo', {
        projectId: seeded.projectId,
        expectedRevision: applied.value.value.resultingRevision,
        requestId: 'undo-after-rename-rollback',
        actor: { type: 'human', id: 'editor' },
        bindingFence,
      });
      expect(undone).toMatchObject({ ok: true, value: { kind: 'bound' } });

      const afterUndo = (await call('head.read', {})) as {
        ok: boolean;
        value: { kind: string; value: { bundle: ReturnType<typeof createEmptyEditorProject> } };
      };
      expect(afterUndo.value.value.bundle.timeline.compositions['root']?.tracks[0]?.name).toBe(
        'Visual 1',
      );
    } finally {
      await runtime.dispatch({
        version: 1,
        requestId: 'shut',
        projectId: 'ctrl',
        operation: 'shutdown',
        payload: {},
      });
    }
  }, 30_000);

  it('enforces TOCTOU expectedRevision CAS in relinkMissingMediaByFingerprint without mutating files on stale (Defect 3)', async () => {
    const { root, projectsRoot, catalogPath } = makeWorkspace();
    const mediaBytes = Buffer.from('relink-cas-media-bytes');
    const seeded = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-relink-cas',
      title: 'Relink CAS',
      mediaBytes,
    });

    const staleRevision = seeded.revision;
    const assetPath = join(seeded.folder, 'assets', `${seeded.mediaSha}.bin`);
    unlinkSync(assetPath);

    // Advance revision before relink is invoked with staleRevision.
    const opened = await openProjectFolder(seeded.folder, seeded.projectId, 'write');
    if (!opened.ok) throw new Error(opened.message);
    try {
      await withProjectFolderOperation(opened.value, seeded.projectId, true, (db) => {
        const cur = readSavedProjectHeadFromDatabase(db, seeded.projectId)!;
        const headStore = new SqliteProjectHeadStore({ database: db });
        headStore.commitWithUndo({
          projectId: seeded.projectId,
          requestKey: 'advance-rev-before-relink',
          expectedRevision: cur.revision,
          policyDigest: 'cas-test',
          operationDigest: 'cas-test',
          bundle: { ...cur.bundle, visual: { ...cur.bundle.visual, title: 'Advanced Revision' } },
        });
        headStore.close();
      });
    } finally {
      await opened.value.close();
    }

    const candDir = join(root, 'cands');
    mkdirSync(candDir);
    writeFileSync(join(candDir, 'clip.mp4'), mediaBytes);

    const relinkRes = await relinkMissingMediaByFingerprint({
      projectFolder: seeded.folder,
      expectedRevision: staleRevision,
      searchDirectories: [candDir],
      scratchRoot: root,
    });
    expect(relinkRes.ok).toBe(false);
    if (!relinkRes.ok) expect(relinkRes.code).toBe('stale');
    expect(existsSync(assetPath)).toBe(false);
  }, 30_000);

  it('refuses external/traversal and symlinked cover paths inside resolveCoverMetadata & setProjectFolderCoverReference (Defect 4)', async () => {
    const { root, projectsRoot, catalogPath } = makeWorkspace();
    const outsideSecret = join(root, 'outside-secret.bin');
    writeFileSync(outsideSecret, Buffer.from('top-secret-outside-project'));

    const seeded = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-cover-confine',
      title: 'Cover Confined',
    });

    const badSet = await setProjectFolderCoverReference({
      projectFolder: seeded.folder,
      coverAssetId: 'cover',
      coverRelativePath: '../outside-secret.bin',
      catalogPath,
    });
    expect(badSet.ok).toBe(false);
    if (!badSet.ok) expect(badSet.code).toBe('unsafe-path');

    // Inject traversal path inside joy.cover pluginData directly in head bundle & test rebuildProjectLibraryIndex.
    const opened = await openProjectFolder(seeded.folder, seeded.projectId, 'write');
    if (!opened.ok) throw new Error(opened.message);
    try {
      await withProjectFolderOperation(opened.value, seeded.projectId, true, (db) => {
        const cur = readSavedProjectHeadFromDatabase(db, seeded.projectId)!;
        const headStore = new SqliteProjectHeadStore({ database: db });
        headStore.commitWithUndo({
          projectId: seeded.projectId,
          requestKey: 'inject-cover-traversal',
          expectedRevision: cur.revision,
          policyDigest: 'cover-test',
          operationDigest: 'cover-test',
          bundle: {
            ...cur.bundle,
            visual: {
              ...cur.bundle.visual,
              pluginData: { 'joy.cover': { relativePath: '../../outside-secret.bin' } },
            } as unknown as typeof cur.bundle.visual,
          },
        });
        headStore.close();
      });
    } finally {
      await opened.value.close();
    }

    const rebuiltTraversal = await rebuildProjectLibraryIndex({ projectsRoot, catalogPath });
    expect(rebuiltTraversal.ok).toBe(true);
    if (rebuiltTraversal.ok) {
      expect(rebuiltTraversal.value.entries[0]?.coverSha256).toBeNull();
      expect(rebuiltTraversal.value.entries[0]?.coverRelativePath).toBeNull();
    }

    // Also probe symlinked cover inside folder if symlink creation succeeds on host.
    let linked = false;
    try {
      symlinkSync(outsideSecret, join(seeded.folder, 'symlink-cover.png'));
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      const opened2 = await openProjectFolder(seeded.folder, seeded.projectId, 'write');
      if (!opened2.ok) throw new Error(opened2.message);
      try {
        await withProjectFolderOperation(opened2.value, seeded.projectId, true, (db) => {
          const cur = readSavedProjectHeadFromDatabase(db, seeded.projectId)!;
          const headStore = new SqliteProjectHeadStore({ database: db });
          headStore.commitWithUndo({
            projectId: seeded.projectId,
            requestKey: 'inject-cover-symlink',
            expectedRevision: cur.revision,
            policyDigest: 'cover-test',
            operationDigest: 'cover-test',
            bundle: {
              ...cur.bundle,
              visual: {
                ...cur.bundle.visual,
                pluginData: { 'joy.cover': { relativePath: 'symlink-cover.png' } },
              } as unknown as typeof cur.bundle.visual,
            },
          });
          headStore.close();
        });
      } finally {
        await opened2.value.close();
      }
      unlinkSync(join(seeded.folder, 'symlink-cover.png'));
    }
  }, 30_000);

  it('prevents orphan previews on stale createSavedVersion, refuses unpinned creation at pinned cap, and rolls back pre-restore-auto on restore failure (Defect 5)', async () => {
    const { projectsRoot, catalogPath } = makeWorkspace();
    const seeded = await seedProject({
      projectsRoot,
      catalogPath,
      projectId: 'proj-versions-r2',
      title: 'Versions Hardening',
    });

    // (a) Stale createSavedVersion leaves zero orphan preview files in versions/previews/
    const staleCreate = await createSavedVersion({
      projectFolder: seeded.folder,
      label: 'Stale Snap',
      expectedRevision: 'revision-does-not-exist',
      previewFrame: {
        bytes: Buffer.from('stale-preview-bytes'),
        mimeType: 'image/png',
        extension: 'png',
      },
    });
    expect(staleCreate.ok).toBe(false);
    if (!staleCreate.ok) expect(staleCreate.code).toBe('stale');
    const previewsDir = join(seeded.folder, 'versions', 'previews');
    expect(existsSync(previewsDir) ? readdirSync(previewsDir) : []).toEqual([]);

    // (b) When pinnedCount === maxVersions, creating an unpinned version refuses cleanly without self-eviction or bogus expirations
    const p1 = await createSavedVersion({
      projectFolder: seeded.folder,
      label: 'Pin 1',
      pinned: true,
      maxVersions: 2,
    });
    const p2 = await createSavedVersion({
      projectFolder: seeded.folder,
      label: 'Pin 2',
      pinned: true,
      maxVersions: 2,
    });
    expect(p1.ok && p2.ok).toBe(true);

    const overflowUnpinned = await createSavedVersion({
      projectFolder: seeded.folder,
      label: 'Unpinned Overflow',
      pinned: false,
      maxVersions: 2,
      previewFrame: {
        bytes: Buffer.from('should-not-remain'),
        mimeType: 'image/png',
        extension: 'png',
      },
    });
    expect(overflowUnpinned.ok).toBe(false);
    if (!overflowUnpinned.ok) expect(overflowUnpinned.code).toBe('invalid-input');
    expect(existsSync(previewsDir) ? readdirSync(previewsDir) : []).toEqual([]);

    const listedAfterCap = await listSavedVersions(seeded.folder);
    expect(listedAfterCap.ok).toBe(true);
    if (listedAfterCap.ok) {
      expect(listedAfterCap.value.versions.map((v) => v.label)).toEqual(['Pin 1', 'Pin 2']);
      expect(listedAfterCap.value.expiredVersions).toEqual([]);
    }

    // (c) Failed restoreSavedVersion (e.g. target bundle failing commitWithUndo validation) leaves zero orphan pre-restore-auto rows
    const badJson = JSON.stringify({ invalidBundleMissingTimeline: true });
    const badSha = createHash('sha256').update(badJson, 'utf8').digest('hex');
    const db = new DatabaseSync(join(seeded.folder, 'project.sqlite'));
    try {
      db.prepare(
        `INSERT INTO joy_saved_versions
           (version_id, project_id, sequence_number, source_revision, label, pinned, kind, created_at, snapshot_sha256, bundle_json, preview_relative_path, preview_sha256, preview_bytes, preview_mime_type)
         VALUES (?, ?, 99, ?, ?, 0, 'manual', ?, ?, ?, NULL, ?, NULL, NULL)`,
      ).run(
        'ver-corrupt-bundle',
        seeded.projectId,
        seeded.revision,
        'Bad Snap',
        '2026-12-09T00:00:00.000Z',
        badSha,
        badJson,
        badSha,
      );
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(join(seeded.folder, 'project.sqlite' + suffix))) {
        unlinkSync(join(seeded.folder, 'project.sqlite' + suffix));
      }
    }

    const failedRestore = await restoreSavedVersion({
      projectFolder: seeded.folder,
      versionId: 'ver-corrupt-bundle',
    });
    expect(failedRestore.ok).toBe(false);
    const listedAfterFailedRestore = await listSavedVersions(seeded.folder);
    expect(listedAfterFailedRestore.ok).toBe(true);
    if (listedAfterFailedRestore.ok) {
      expect(
        listedAfterFailedRestore.value.versions.some((v) => v.kind === 'pre-restore-auto'),
      ).toBe(false);
    }
  }, 30_000);

  it('Batch A: preserves PORT-02 migration intent and legacy exclusion across softTrash and restoreTrashedProjectFolder (Defect 7)', async () => {
    const { root, projectsRoot, catalogPath } = makeWorkspace();
    const legacyDbPath = join(root, 'legacy-main.sqlite3');
    const backupDir = join(root, 'legacy-backup');
    const projectId = 'proj-batch-a-migrated';

    const empty = createEmptyEditorProject({
      projectId,
      title: 'Legacy Migrated Project',
      now: '2026-12-09T11:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const legacyHead = new SqliteProjectHeadStore(legacyDbPath);
    try {
      legacyHead.commit({
        projectId,
        requestKey: 'legacy-seed',
        expectedRevision: null,
        policyDigest: 'legacy-seed-policy',
        operationDigest: 'legacy-seed-op',
        bundle: {
          timeline: empty.timeline,
          visual: empty.visual,
          lookInstances: emptyLookInstancesDocument(projectId),
        },
      });
    } finally {
      legacyHead.close();
    }

    const migrated = await migrateLegacyProjectToFolder({
      sourceDbPath: legacyDbPath,
      projectId,
      backupDir,
      projectsRoot,
      catalogPath,
    });
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) throw new Error(migrated.message);

    const trashed = await softTrashProjectFolder({
      projectsRoot,
      catalogPath,
      projectFolder: migrated.value.folderRoot,
      reason: 'batch-a-check',
    });
    expect(trashed.ok).toBe(true);
    if (!trashed.ok) throw new Error(trashed.message);

    // While trashed, catalog must still exclude legacy admission and report disposition === 'trashed'.
    const catDuringTrash = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    try {
      expect(catDuringTrash.projectDisposition(projectId)).toMatchObject({
        kind: 'trashed',
        trashId: trashed.value.trashId,
      });
    } finally {
      catDuringTrash.close();
    }
    const admissionDb = new DatabaseSync(catalogPath, { readOnly: true });
    try {
      expect(() => assertLegacyProjectAdmission(admissionDb, projectId)).toThrow(
        ProjectFolderLegacyAdmissionError,
      );
    } finally {
      admissionDb.close();
    }

    const restored = await restoreTrashedProjectFolder({
      projectsRoot,
      catalogPath,
      trashId: trashed.value.trashId,
    });
    expect(restored.ok).toBe(true);
    if (!restored.ok) throw new Error(restored.message);

    // Restoring restores PORT-02 migration intent: unregister without allowPublishedMigration remains blocked,
    // automatic rollback sees post-migration lifecycle receipts and refuses silent overwrite, and explicit
    // allowPublishedMigration unregister + rollback succeeds cleanly.
    const catAfterRestore = new SqliteProjectFolderCatalog(catalogPath);
    let intentRecord: ReturnType<SqliteProjectFolderCatalog['getMigrationIntentRecord']>;
    try {
      intentRecord = catAfterRestore.getMigrationIntentRecord(projectId);
      expect(intentRecord?.phase).toBe('published');
      expect(intentRecord?.root).toBe(restored.value.restoredFolder);
      expect(catAfterRestore.unregister(projectId).kind).toBe('conflict');
    } finally {
      catAfterRestore.close();
    }

    const guardedRestoreDir = join(root, 'restored-legacy-guarded-dir');
    mkdirSync(guardedRestoreDir, { recursive: true });
    const guardedRollback = await rollbackLegacyProjectMigration({
      projectId,
      catalogPath,
      sourceDbPath: legacyDbPath,
      restoreDbPath: join(guardedRestoreDir, 'restored-legacy-guarded.sqlite3'),
      backupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
    });
    expect(guardedRollback.ok).toBe(false);
    if (!guardedRollback.ok) expect(guardedRollback.code).toBe('changed');

    const catUnregister = new SqliteProjectFolderCatalog(catalogPath);
    try {
      expect(intentRecord).toBeDefined();
      const unreg = catUnregister.unregister(
        projectId,
        restored.value.restoredFolder,
        intentRecord!.binding,
        {
          allowPublishedMigration: true,
          expectedBackupDigest: intentRecord!.backupDigest,
        },
      );
      expect(unreg.kind).toBe('unregistered');
    } finally {
      catUnregister.close();
    }

    const cleanRestoreDir = join(root, 'restored-legacy-dir');
    mkdirSync(cleanRestoreDir, { recursive: true });
    const rolledBack = await rollbackLegacyProjectMigration({
      projectId,
      catalogPath,
      sourceDbPath: legacyDbPath,
      restoreDbPath: join(cleanRestoreDir, 'restored-legacy.sqlite3'),
      backupDir,
      expectedBackupManifestSha256: migrated.value.backupManifestSha256,
    });
    expect(rolledBack.ok).toBe(true);
  }, 30_000);
});
