import { claimApprovedHeadAdmission } from '../store/approved-head-admission.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ProviderUnavailableError, createVoiceConsentManager } from '@joy-media/provider-sdk';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { join } from 'node:path';
import { resolveNativeProjectOriginal } from '@joy-media/project-persistence/desktop';
import { IPC_CHANNELS as MAIN_IPC_CHANNELS } from '../ipc.js';
import { createAssetLibrary, createAssetLibraryCatalogWitnesses } from '../store/asset-library.js';
import { LocalDatabase } from '../store/local-database.js';
import { createJobOrchestrator } from '../jobs/job-orchestrator.js';
import type { DispatchJob } from '../jobs/job-dispatch.js';
import {
  createLocalOriginalWriter,
  MAX_LOCAL_ORIGINAL_BYTES,
  MAX_ORIGINAL_CHUNK_BYTES,
} from './local-originals.js';
import type { FolderTicketTarget } from './dropped-media-import.js';
import {
  createMediaChannelHandlers,
  MEDIA_CHANNELS,
  publicJobError,
  type MediaChannelDeps,
  type AsyncProjectHeadPort,
} from './media-channel.js';
import type { AssetLibraryPort } from '../store/asset-library.js';
import { ProjectFolderServiceError } from '../store/project-folder-worker-protocol.js';
import type { FolderRecoveryRequest } from '../store/project-folder-recovery.js';

const tempDirs: string[] = [];
const require = createRequire(import.meta.url);

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(
  library?: AssetLibraryPort | ((db: LocalDatabase) => AssetLibraryPort),
  whisper?: {
    endpoint?: string;
    modelId?: string;
  },
  mediaDeps: Partial<
    Pick<
      MediaChannelDeps,
      | 'readDerivativeRange'
      | 'statDerivative'
      | 'voiceConsent'
      | 'workerStatus'
      | 'workerRunNonce'
      | 'nativeRestoreDatabasePath'
      | 'asyncProjectDocuments'
      | 'asyncProjectHeads'
      | 'folderProjects'
      | 'folderPackageImport'
      | 'droppedMediaImports'
      | 'assetLibraryWitnesses'
      | 'pickProjectDirectory'
      | 'chooseExportDestination'
    >
  > = {},
  filePath = ':memory:',
  orchestratorNow: () => string = () => '2026-11-23T00:00:00.000Z',
) {
  const db = new LocalDatabase({ filePath, now: () => '2026-11-23T00:00:00.000Z' });
  const assetLibrary = typeof library === 'function' ? library(db) : library;
  let ids = 0;
  const orchestrator = createJobOrchestrator({
    store: db.jobDispatch,
    now: orchestratorNow,
    newId: () => `job-${++ids}`,
    newLeaseToken: () => 'lease-token',
  });
  const originalsDir = mkdtempSync(join(tmpdir(), 'joy-media-originals-'));
  tempDirs.push(originalsDir);
  const handlers = createMediaChannelHandlers({
    orchestrator,
    jobStore: db.jobDispatch,
    projectDocuments: db.projectDocuments,
    projectHeads: db.projectHeads,
    assets: db.localAssets,
    originals: createLocalOriginalWriter({ directory: originalsDir, assets: db.localAssets }),
    ...mediaDeps,
    ...(assetLibrary === undefined ? {} : { library: assetLibrary }),
    ...(whisper === undefined
      ? {}
      : {
          whisper: {
            getEndpoint: () =>
              whisper.endpoint === undefined
                ? undefined
                : { endpoint: whisper.endpoint, modelId: whisper.modelId ?? 'faster-whisper' },
          },
        }),
  });
  return { db, orchestrator, handlers };
}

function validWhisperPayload() {
  return { language: 'en-US', media: new Uint8Array([1, 2, 3]), mediaType: 'audio/wav' };
}

async function listenWhisperServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<Server> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

async function closeWhisperServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

const DOCUMENT = { schemaVersion: 1, clips: [] };

function finishedDerivativeJob(
  id: string,
  path: string,
  bytes: number,
  sha256: string,
): DispatchJob {
  return {
    id,
    kind: 'derivative:export',
    jobType: 'render.export',
    refId: 'ref-1',
    status: 'done',
    createdAt: 'T0',
    updatedAt: 'T0',
    error: undefined,
    progress: 1,
    attempts: 1,
    workerId: 'w-1',
    leaseToken: undefined,
    leaseExpiresAt: undefined,
    cancelRequested: false,
    derivative: { sha256, bytes, mimeType: 'video/mp4', path },
    resultJson: undefined,
  };
}

describe('publicJobError', () => {
  it('keeps a plain Worker error, and withholds one that names a file', () => {
    expect(publicJobError('source is not a video')).toBe('source is not a video');
    expect(publicJobError("ENOENT: no such file, open 'C:\\Users\\HadiMoti\\clip.mp4'")).toBe(
      'The job failed. Its details are not shown here.',
    );
    expect(publicJobError(undefined)).toBeUndefined();
  });
});

describe('desktop.media channels', () => {
  it('mints library tickets only from a witnessed catalog and an explicit native project', async () => {
    const binding = { directory: 'fixture-root', dev: 1n, ino: 2n, birthtimeNs: 3n };
    const witnesses = {
      beginRead: async () => {
        throw new Error('unused');
      },
      finishRead: async () => '',
      resolve: (token: string) => (token === 'witness' ? binding : undefined),
      invalidate: () => undefined,
    };
    const ticket = {
      kind: 'local-file' as const,
      id: 'ticket-1',
      displayName: 'clip.mp4',
      mediaKind: 'video' as const,
      mimeType: 'video/mp4',
      sourceIndex: 0,
    };
    const discardStock = vi.fn(async () => true);
    const prepareLibraryFolderSource = vi.fn(async () => ticket);
    const { handlers, db } = setup(undefined, undefined, {
      assetLibraryWitnesses: witnesses,
      folderProjects: {
        discardStock,
        create: async () => ({ kind: 'pending' }),
        close: async () => ({ kind: 'closed' }),
        restoreStream: async () => ({}),
      },
      droppedMediaImports: {
        prepareLibraryFolderSource,
        importTicket: async () => ({ ok: false, error: 'unused' }),
        cancel: async () => ({ ok: false }),
        revokeTickets: () => undefined,
      },
    });
    const invoke = handlers['desktop.media.project.folder.import-dropped'];
    const payload = {
      version: 1,
      action: 'prepare-library',
      witness: 'witness',
      assetId: 'joylib-' + 'a'.repeat(64),
      projectId: 'native',
    };
    try {
      expect(await invoke({ ...payload, path: 'C:/private' })).toMatchObject({ ok: false });
      expect(await invoke({ ...payload, witness: 'forged' })).toMatchObject({ ok: false });
      expect(await invoke({ ...payload, projectId: '../wrong' })).toMatchObject({ ok: false });
      expect(prepareLibraryFolderSource).not.toHaveBeenCalled();
      expect(await invoke(payload)).toEqual({ ok: true, data: ticket });
      expect(prepareLibraryFolderSource).toHaveBeenCalledWith(binding, payload.assetId, 'native');
      expect(await invoke({ ...payload, action: 'prepare-stock' })).toEqual({
        ok: true,
        data: ticket,
      });
      expect(prepareLibraryFolderSource).toHaveBeenCalledWith(
        binding,
        payload.assetId,
        'native',
        true,
      );
      const discard = {
        version: 1,
        projectId: 'native',
        action: 'discard-stock',
        assetId: 'folder-import-570caa11' + 'a'.repeat(24),
      };
      expect(await invoke({ ...discard, assetId: payload.assetId })).toMatchObject({ ok: false });
      expect(discardStock).not.toHaveBeenCalled();
      expect(await invoke(discard)).toMatchObject({ ok: true });
      expect(discardStock).toHaveBeenCalledWith('native', discard.assetId);
      discardStock.mockResolvedValueOnce(false);
      expect(await invoke(discard)).toEqual({
        ok: true,
        data: { kind: 'unavailable', cleanupWarning: true },
      });
      expect(await invoke(discard)).toEqual({ ok: true, data: { kind: 'discarded' } });
    } finally {
      db.close();
    }
  });

  it('binds folder dropped tickets to the native project and revision without caller paths', async () => {
    const restoreStream = vi.fn(async () => ({ kind: 'unavailable' }));
    const cancelFolderImports = vi.fn();
    const close = vi.fn(async () => ({ kind: 'closed' }));
    const importTicket = vi.fn(
      async (_id: string, _descriptor: unknown, scope?: FolderTicketTarget) => {
        expect(scope?.projectId).toBe('native');
        expect(scope?.expectedRevision).toBe('r1');
        await scope?.request({ action: 'abort', token: 'a'.repeat(48) });
        return { ok: false as const, error: 'Refused' };
      },
    );
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: { create: async () => ({ kind: 'pending' }), close, restoreStream },
      droppedMediaImports: {
        importTicket,
        cancel: async () => ({ ok: false }),
        revokeTickets: () => undefined,
        cancelFolderImports,
      },
    });
    const invoke = handlers['desktop.media.project.folder.import-dropped'];
    const payload = {
      version: 1,
      projectId: 'native',
      expectedRevision: 'r1',
      ticketId: 'ticket-1',
      descriptor: { mimeType: 'audio/wav' },
    };
    try {
      expect(await invoke({ ...payload, path: 'ignored' })).toMatchObject({ ok: false });
      expect(importTicket).not.toHaveBeenCalled();
      expect(await invoke(payload)).toEqual({ ok: false, error: 'Refused' });
      expect(restoreStream).toHaveBeenCalledWith(
        'native',
        { action: 'abort', token: 'a'.repeat(48) },
        'import',
      );
      expect(
        await handlers['desktop.media.project.folder.close']({ version: 1, projectId: 'native' }),
      ).toMatchObject({ ok: true, data: { kind: 'closed' } });
      expect(cancelFolderImports).toHaveBeenCalledWith('native');
      expect(cancelFolderImports.mock.invocationCallOrder[0]).toBeLessThan(
        close.mock.invocationCallOrder[0]!,
      );
    } finally {
      db.close();
    }
  });

  it('uses a distinct folder import channel, strips host paths and preserves authoritative unbound', async () => {
    const assetId = 'folder-import-' + 'a'.repeat(32),
      token = 'a'.repeat(48),
      sha256 = 'b'.repeat(64);
    const begin = {
      action: 'begin-import',
      assetId,
      expectedRevision: 'r1',
      sha256,
      bytes: 4,
      mediaKind: 'audio',
      displayName: 'Test.wav',
      mimeType: 'audio/wav',
    };
    const inspectImport = vi.fn(async () => ({ kind: 'ready', revision: 'r1', path: 'private' }));
    const restoreStream = vi.fn(async () => ({
      kind: 'begun',
      token,
      assetId,
      revision: 'r1',
      sha256,
      bytes: 4,
      path: 'private',
    }));
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({ kind: 'pending' }),
        close: async () => ({ kind: 'closed' }),
        inspectImport,
        restoreStream,
      },
    });
    const invoke = handlers['desktop.media.project.folder.import-stream'];
    try {
      expect(await invoke({ version: 1, projectId: 'p1', request: { action: 'inspect' } })).toEqual(
        { ok: true, data: { kind: 'ready', revision: 'r1' } },
      );
      inspectImport.mockResolvedValueOnce({
        kind: 'unbound',
        revision: 'ignored',
        path: 'ignored',
      });
      expect(await invoke({ version: 1, projectId: 'p1', request: { action: 'inspect' } })).toEqual(
        { ok: true, data: { kind: 'unbound' } },
      );
      const payload = { version: 1, projectId: 'p1', request: begin };
      expect(await handlers['desktop.media.project.folder.recovery'](payload)).toMatchObject({
        ok: false,
      });
      expect(
        await handlers['desktop.media.project.folder.replacement-stream'](payload),
      ).toMatchObject({ ok: false });
      expect(await invoke(payload)).toEqual({
        ok: true,
        data: { kind: 'begun', token, assetId, revision: 'r1', sha256, bytes: 4 },
      });
      expect(restoreStream).toHaveBeenCalledWith('p1', begin, 'import');
    } finally {
      db.close();
    }
  });

  it('routes native package import exclusively through its explicit service', async () => {
    const input = { version: 1, action: 'prepare', projectId: 'p1', requestKey: 'r1' };
    const reply = { version: 1, kind: 'canceled', projectId: 'p1', requestKey: 'r1' };
    const invoke = vi.fn(async () => reply);
    const native = setup(undefined, undefined, { folderPackageImport: { invoke } });
    const unavailable = setup();
    try {
      expect(await native.handlers['desktop.media.project.folder.package-import'](input)).toEqual({
        ok: true,
        data: reply,
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith(input);
      expect(
        await unavailable.handlers['desktop.media.project.folder.package-import'](input),
      ).toMatchObject({ ok: false });
    } finally {
      native.db.close();
      unavailable.db.close();
    }
  });

  it('declares every media channel once', () => {
    expect(new Set(MEDIA_CHANNELS).size).toBe(MEDIA_CHANNELS.length);
    expect(MEDIA_CHANNELS).toHaveLength(66);
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.folder.prores-preview');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.folder.duplicate');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.folder.package-import');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.folder.import-dropped');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.folder.import-stream');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.folder.replacement-stream');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.folder.recovery');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.folder.preview.release');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.folder.import-replacement');
    expect(MEDIA_CHANNELS).toContain('desktop.media.speech.run');
    expect(MEDIA_CHANNELS).toContain('desktop.media.asset.store-speech-reference');
    expect(MEDIA_CHANNELS).toContain('desktop.media.speech.status');
    expect(MEDIA_CHANNELS).toContain('desktop.media.qc.run');
    expect(MEDIA_CHANNELS).toContain('desktop.media.mask.run');
    expect(MEDIA_CHANNELS).toContain('desktop.media.asset.remove-internal');
    expect(MEDIA_CHANNELS).toContain('desktop.media.asset.upload-original-chunk');
    expect(MEDIA_CHANNELS).toContain('desktop.media.asset.upload-original-finish');
    expect(MEDIA_CHANNELS).toContain('desktop.media.asset.upload-original-abort');
    expect(MEDIA_CHANNELS).toContain('desktop.media.asset.revoke-dropped');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.import.asset.begin');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.import.commit');
    expect(MEDIA_CHANNELS).toContain('desktop.media.project.import.abort');
    expect(MEDIA_CHANNELS).toContain('desktop.media.derivative.transfer.begin');
    expect(MEDIA_CHANNELS).toContain('desktop.media.derivative.transfer.chunk');
    expect(MEDIA_CHANNELS).toContain('desktop.media.derivative.transfer.finish');
    expect(MEDIA_CHANNELS).toContain('desktop.media.derivative.transfer.cancel');
  });

  it('keeps the main and preload speech channels in the IPC allowlists', () => {
    const preload = require('../preload/ipc-channels.cjs') as { IPC_CHANNELS: readonly string[] };
    expect(preload.IPC_CHANNELS).toEqual(MAIN_IPC_CHANNELS);
    expect(MAIN_IPC_CHANNELS).toEqual(
      expect.arrayContaining(['desktop.media.speech.run', 'desktop.media.speech.status']),
    );
  });

  it('serializes a project import begin already in flight with a concurrent abort', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-project-import-begin-abort-'));
    tempDirs.push(root);
    const db = new LocalDatabase({ filePath: join(root, 'desktop.sqlite'), now: () => 'T0' });
    const originals = createLocalOriginalWriter({
      directory: join(root, 'media', 'originals'),
      assets: db.localAssets,
    });
    let signalBegin!: () => void;
    let releaseBegin!: () => void;
    const beginReached = new Promise<void>((resolve) => (signalBegin = resolve));
    const beginGate = new Promise<void>((resolve) => (releaseBegin = resolve));
    const gatedOriginals = {
      ...originals,
      beginOriginalUpload: async (uploadId: string, expectedBytes: number) => {
        signalBegin();
        await beginGate;
        return originals.beginOriginalUpload(uploadId, expectedBytes);
      },
    };
    let ids = 0;
    const orchestrator = createJobOrchestrator({
      store: db.jobDispatch,
      now: () => 'T0',
      newId: () => `job-${++ids}`,
      newLeaseToken: () => 'lease-token',
    });
    const handlers = createMediaChannelHandlers({
      orchestrator,
      jobStore: db.jobDispatch,
      projectDocuments: db.projectDocuments,
      projectHeads: db.projectHeads,
      assets: db.localAssets,
      originals: gatedOriginals,
    });
    const bytes = new TextEncoder().encode('pending media');
    const importId = 'begin-abort-batch';
    const assetId = 'asset-begin-abort';
    const begin = handlers['desktop.media.project.import.asset.begin']({
      importId,
      id: assetId,
      kind: 'video',
      displayName: 'pending.mp4',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.byteLength,
      descriptor: { mimeType: 'video/mp4' },
    });
    await beginReached;
    const abort = handlers['desktop.media.project.import.abort']({ importId });
    releaseBegin();
    await expect(begin).resolves.toMatchObject({ ok: true });
    await expect(abort).resolves.toMatchObject({ ok: true, data: { aborted: true } });
    expect(db.localAssets.get(assetId)).toBeUndefined();
    await expect(
      handlers['desktop.media.project.import.asset.chunk']({
        importId,
        assetId,
        offset: 0,
        bytes,
      }),
    ).resolves.toMatchObject({ ok: false, error: 'Project import asset is not active' });
    expect(await handlers['desktop.media.project.import.commit']({ importId })).toMatchObject({
      ok: false,
      error: 'Project import is already closed',
    });
    db.close();
  });

  it('stores imported package media privately for the native project reader and rolls back failed batches', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-project-import-native-'));
    tempDirs.push(root);
    const databasePath = join(root, 'desktop.sqlite');
    const db = new LocalDatabase({ filePath: databasePath, now: () => 'T0' });
    const originalDirectory = join(root, 'media', 'originals');
    const originals = createLocalOriginalWriter({
      directory: originalDirectory,
      assets: db.localAssets,
    });
    const library = {
      addAsset: vi.fn(async () => ({ ok: true as const })),
      removeEntry: vi.fn(async () => ({ removed: false })),
      removeInternalAsset: vi.fn(async () => ({ removed: false })),
      removeInternalEntries: vi.fn(async () => undefined),
    };
    let ids = 0;
    const orchestrator = createJobOrchestrator({
      store: db.jobDispatch,
      now: () => 'T0',
      newId: () => `job-${++ids}`,
      newLeaseToken: () => 'lease-token',
    });
    const handlers = createMediaChannelHandlers({
      orchestrator,
      jobStore: db.jobDispatch,
      projectDocuments: db.projectDocuments,
      projectHeads: db.projectHeads,
      assets: db.localAssets,
      originals,
      library,
    });
    const abortedNewBytes = new TextEncoder().encode('aborted-new-project-import-bytes');
    const abortedNewSha256 = createHash('sha256').update(abortedNewBytes).digest('hex');
    const abortedNewImportId = 'import-batch-aborted-new';
    const abortedNewAssetId = 'asset-import-aborted-new';
    expect(
      await handlers['desktop.media.project.import.asset.begin']({
        importId: abortedNewImportId,
        id: abortedNewAssetId,
        kind: 'video',
        displayName: 'cancelled.mp4',
        sha256: abortedNewSha256,
        bytes: abortedNewBytes.byteLength,
        descriptor: { mimeType: 'video/mp4' },
      }),
    ).toMatchObject({ ok: true });
    expect(
      await handlers['desktop.media.project.import.asset.chunk']({
        importId: abortedNewImportId,
        assetId: abortedNewAssetId,
        offset: 0,
        bytes: abortedNewBytes,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await handlers['desktop.media.project.import.asset.finish']({
        importId: abortedNewImportId,
        assetId: abortedNewAssetId,
      }),
    ).toMatchObject({ ok: true });
    // Before commit, finished project-import bytes stay in transaction-owned staging:
    expect(existsSync(join(originalDirectory, `${abortedNewSha256}.bin`))).toBe(false);
    expect(
      await handlers['desktop.media.project.import.abort']({ importId: abortedNewImportId }),
    ).toMatchObject({ ok: true, data: { aborted: true } });
    expect(db.localAssets.get(abortedNewAssetId)).toBeUndefined();
    expect(existsSync(join(originalDirectory, `${abortedNewSha256}.bin`))).toBe(false);
    expect(readdirSync(originalDirectory)).toEqual([]);

    const original = new TextEncoder().encode('project-private-media');
    const sha256 = createHash('sha256').update(original).digest('hex');
    const importId = 'import-batch-1';
    const assetId = 'asset-import-1';
    expect(
      await handlers['desktop.media.project.import.asset.begin']({
        importId,
        id: assetId,
        kind: 'video',
        displayName: 'synthetic.mp4',
        sha256,
        bytes: original.byteLength,
        descriptor: { mimeType: 'video/mp4' },
      }),
    ).toMatchObject({ ok: true });
    expect(
      await handlers['desktop.media.project.import.asset.chunk']({
        importId,
        assetId,
        offset: 0,
        bytes: original.subarray(0, 7),
      }),
    ).toMatchObject({ ok: true });
    expect(
      await handlers['desktop.media.project.import.asset.chunk']({
        importId,
        assetId,
        offset: 7,
        bytes: original.subarray(7),
      }),
    ).toMatchObject({ ok: true });
    expect(
      await handlers['desktop.media.project.import.asset.finish']({ importId, assetId }),
    ).toMatchObject({ ok: true });
    expect(db.localAssets.get(assetId)).toMatchObject({ id: assetId, internal: true, sha256 });
    expect(db.localAssets.get(assetId)?.storedPath).toBeUndefined();
    expect(existsSync(join(originalDirectory, `${sha256}.bin`))).toBe(false);
    expect(library.addAsset).not.toHaveBeenCalled();

    const dedupImportId = 'import-batch-2';
    const dedupAssetId = 'asset-import-2';
    await handlers['desktop.media.project.import.asset.begin']({
      importId: dedupImportId,
      id: dedupAssetId,
      kind: 'video',
      displayName: 'copy.mp4',
      sha256,
      bytes: original.byteLength,
    });
    await handlers['desktop.media.project.import.asset.chunk']({
      importId: dedupImportId,
      assetId: dedupAssetId,
      offset: 0,
      bytes: original,
    });
    await handlers['desktop.media.project.import.asset.finish']({
      importId: dedupImportId,
      assetId: dedupAssetId,
    });
    expect(
      await handlers['desktop.media.project.import.commit']({
        importId: dedupImportId,
        settleAttached: true,
      }),
    ).toMatchObject({
      ok: true,
    });
    await handlers['desktop.media.project.import.abort']({ importId });
    expect(db.localAssets.get(assetId)).toBeUndefined();
    expect(readdirSync(originalDirectory)).toEqual([`${sha256}.bin`]);
    expect(db.localAssets.get(dedupAssetId)).toMatchObject({
      internal: true,
      sha256,
      storedPath: join(originalDirectory, `${sha256}.bin`),
    });
    expect(
      resolveNativeProjectOriginal(databasePath, {
        id: dedupAssetId,
        kind: 'video',
        displayName: 'copy.mp4',
        sha256,
        bytes: original.byteLength,
      }),
    ).toMatchObject({ status: 'ready', sha256, bytes: original.byteLength });
    expect(readFileSync(join(originalDirectory, `${sha256}.bin`))).toEqual(Buffer.from(original));

    const failedImportId = 'import-batch-3';
    const failedAssetId = 'asset-import-3';
    await handlers['desktop.media.project.import.asset.begin']({
      importId: failedImportId,
      id: failedAssetId,
      kind: 'video',
      displayName: 'bad.mp4',
      sha256,
      bytes: original.byteLength,
    });
    await handlers['desktop.media.project.import.asset.chunk']({
      importId: failedImportId,
      assetId: failedAssetId,
      offset: 0,
      bytes: new TextEncoder().encode('wrong bytes'),
    });
    expect(
      await handlers['desktop.media.project.import.asset.finish']({
        importId: failedImportId,
        assetId: failedAssetId,
      }),
    ).toMatchObject({ ok: false });
    await handlers['desktop.media.project.import.abort']({ importId: failedImportId });
    expect(db.localAssets.get(failedAssetId)).toBeUndefined();
    expect(readFileSync(join(originalDirectory, `${sha256}.bin`))).toEqual(Buffer.from(original));
    expect(library.addAsset).not.toHaveBeenCalled();

    const quittingImportId = 'import-batch-4';
    const quittingAssetId = 'asset-import-4';
    await handlers['desktop.media.project.import.asset.begin']({
      importId: quittingImportId,
      id: quittingAssetId,
      kind: 'video',
      displayName: 'unfinished.mp4',
      sha256,
      bytes: original.byteLength,
    });
    await handlers['desktop.media.project.import.asset.chunk']({
      importId: quittingImportId,
      assetId: quittingAssetId,
      offset: 0,
      bytes: original.subarray(0, 3),
    });
    await handlers.discardProjectImports();
    expect(db.localAssets.get(quittingAssetId)).toBeUndefined();
    expect(readFileSync(join(originalDirectory, `${sha256}.bin`))).toEqual(Buffer.from(original));
    db.close();
  });

  it('rolls back earlier batch assets on multi-asset commit failure, retries incomplete abort cleanups, replaces corrupt equal-length blobs, and probes committed native originals (Round 5 #2, #3, #4)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-project-import-round5-'));
    tempDirs.push(root);
    const databasePath = join(root, 'desktop.sqlite');
    const db = new LocalDatabase({ filePath: databasePath, now: () => 'T0' });
    try {
      const originalDirectory = join(root, 'media', 'originals');
      let blockStagedUnlink = false;
      const originals = createLocalOriginalWriter({
        directory: originalDirectory,
        assets: db.localAssets,
        unlinkFile: async (path) => {
          if (blockStagedUnlink && String(path).endsWith('.upload')) {
            throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
              code: 'EPERM',
            });
          }
          await unlink(path);
        },
      });
      let ids = 0;
      const orchestrator = createJobOrchestrator({
        store: db.jobDispatch,
        now: () => 'T0',
        newId: () => `job-${++ids}`,
        newLeaseToken: () => 'lease-token',
      });
      const handlers = createMediaChannelHandlers({
        orchestrator,
        jobStore: db.jobDispatch,
        projectDocuments: db.projectDocuments,
        projectHeads: db.projectHeads,
        assets: db.localAssets,
        originals,
      });

      // 1) Round 5 #3: EPERM during project.import.abort returns incomplete error and retains staged .upload for retry:
      const abortRetryBytes = new TextEncoder().encode('round5-abort-retry-staged-bytes');
      const abortRetrySha = createHash('sha256').update(abortRetryBytes).digest('hex');
      const abortRetryImportId = 'import-round5-abort-retry';
      const abortRetryAssetId = 'asset-round5-abort-retry';

      expect(
        await handlers['desktop.media.project.import.asset.begin']({
          importId: abortRetryImportId,
          id: abortRetryAssetId,
          kind: 'video',
          displayName: 'locked.mp4',
          sha256: abortRetrySha,
          bytes: abortRetryBytes.byteLength,
          descriptor: { mimeType: 'video/mp4' },
        }),
      ).toMatchObject({ ok: true });
      expect(
        await handlers['desktop.media.project.import.asset.chunk']({
          importId: abortRetryImportId,
          assetId: abortRetryAssetId,
          offset: 0,
          bytes: abortRetryBytes,
        }),
      ).toMatchObject({ ok: true });
      expect(
        await handlers['desktop.media.project.import.asset.finish']({
          importId: abortRetryImportId,
          assetId: abortRetryAssetId,
        }),
      ).toMatchObject({ ok: true });

      const stagedFiles = readdirSync(originalDirectory).filter((name) => name.endsWith('.upload'));
      expect(stagedFiles).toHaveLength(1);

      blockStagedUnlink = true;
      expect(
        await handlers['desktop.media.project.import.abort']({ importId: abortRetryImportId }),
      ).toEqual({
        ok: false,
        error: 'Project import media cleanup is incomplete',
      });
      expect(readdirSync(originalDirectory).filter((name) => name.endsWith('.upload'))).toEqual(
        stagedFiles,
      );
      expect(db.localAssets.get(abortRetryAssetId)).toMatchObject({ id: abortRetryAssetId });
      expect(
        await handlers['desktop.media.project.import.commit']({ importId: abortRetryImportId }),
      ).toEqual({
        ok: false,
        error: 'Project import is already closed',
      });

      blockStagedUnlink = false;
      expect(
        await handlers['desktop.media.project.import.abort']({ importId: abortRetryImportId }),
      ).toEqual({
        ok: true,
        data: { aborted: true },
      });
      expect(db.localAssets.get(abortRetryAssetId)).toBeUndefined();
      expect(readdirSync(originalDirectory)).toEqual([]);

      // 2) Round 5 #2a: Multi-asset commit failure rolls back earlier newly-created .bin while preserving pre-existing shared .bin:
      const sharedBytes = new TextEncoder().encode('round5-preexisting-shared-blob');
      const sharedSha = createHash('sha256').update(sharedBytes).digest('hex');
      mkdirSync(originalDirectory, { recursive: true });
      writeFileSync(join(originalDirectory, `${sharedSha}.bin`), sharedBytes);

      const freshFirstBytes = new TextEncoder().encode('round5-fresh-first-batch-asset');
      const freshFirstSha = createHash('sha256').update(freshFirstBytes).digest('hex');
      const failingThirdBytes = new TextEncoder().encode('round5-failing-third-batch-asset');
      const failingThirdSha = createHash('sha256').update(failingThirdBytes).digest('hex');

      const batchImportId = 'import-round5-atomic-batch';
      for (const entry of [
        { id: 'asset-batch-fresh', bytes: freshFirstBytes, sha256: freshFirstSha },
        { id: 'asset-batch-shared', bytes: sharedBytes, sha256: sharedSha },
        { id: 'asset-batch-fail', bytes: failingThirdBytes, sha256: failingThirdSha },
      ]) {
        expect(
          await handlers['desktop.media.project.import.asset.begin']({
            importId: batchImportId,
            id: entry.id,
            kind: 'video',
            displayName: `${entry.id}.mp4`,
            sha256: entry.sha256,
            bytes: entry.bytes.byteLength,
          }),
        ).toMatchObject({ ok: true });
        expect(
          await handlers['desktop.media.project.import.asset.chunk']({
            importId: batchImportId,
            assetId: entry.id,
            offset: 0,
            bytes: entry.bytes,
          }),
        ).toMatchObject({ ok: true });
        expect(
          await handlers['desktop.media.project.import.asset.finish']({
            importId: batchImportId,
            assetId: entry.id,
          }),
        ).toMatchObject({ ok: true });
      }

      // Remove the 3rd asset's SQLite row right before batch commit so asset #3 fails after assets #1 & #2 commit:
      db.localAssets.remove('asset-batch-fail');
      expect(
        await handlers['desktop.media.project.import.commit']({ importId: batchImportId }),
      ).toEqual({
        ok: false,
        error: 'Asset is not registered',
      });

      // Asset #1's newly created .bin was rolled back; pre-existing shared .bin was preserved; all 3 rows are gone:
      expect(existsSync(join(originalDirectory, `${freshFirstSha}.bin`))).toBe(false);
      expect(existsSync(join(originalDirectory, `${failingThirdSha}.bin`))).toBe(false);
      expect(readdirSync(originalDirectory)).toEqual([`${sharedSha}.bin`]);
      expect(readFileSync(join(originalDirectory, `${sharedSha}.bin`))).toEqual(
        Buffer.from(sharedBytes),
      );
      expect(db.localAssets.get('asset-batch-fresh')).toBeUndefined();
      expect(db.localAssets.get('asset-batch-shared')).toBeUndefined();
      expect(db.localAssets.get('asset-batch-fail')).toBeUndefined();

      // 3) Round 5 #4 & #2c: Corrupt equal-length ${sha256}.bin is replaced with verified staged bytes, and probe-committed reports true only once stored on disk:
      const targetBytes = new TextEncoder().encode('round5-verified-destination-bytes');
      const targetSha = createHash('sha256').update(targetBytes).digest('hex');
      const corruptBytes = new Uint8Array(targetBytes);
      corruptBytes[0] = corruptBytes[0]! ^ 0xff;
      writeFileSync(join(originalDirectory, `${targetSha}.bin`), corruptBytes);

      const corruptImportId = 'import-round5-corrupt-replace';
      const corruptAssetId = 'asset-round5-corrupt-replace';
      expect(
        await handlers['desktop.media.project.import.asset.begin']({
          action: 'probe-committed',
          assetId: corruptAssetId,
          sha256: targetSha,
          bytes: targetBytes.byteLength,
        }),
      ).toEqual({ ok: true, data: { available: false } });

      await handlers['desktop.media.project.import.asset.begin']({
        importId: corruptImportId,
        id: corruptAssetId,
        kind: 'video',
        displayName: 'verified.mp4',
        sha256: targetSha,
        bytes: targetBytes.byteLength,
      });
      await handlers['desktop.media.project.import.asset.chunk']({
        importId: corruptImportId,
        assetId: corruptAssetId,
        offset: 0,
        bytes: targetBytes,
      });
      await handlers['desktop.media.project.import.asset.finish']({
        importId: corruptImportId,
        assetId: corruptAssetId,
      });
      // Still staged (not committed), so probe-committed must report false:
      expect(
        await handlers['desktop.media.project.import.asset.begin']({
          action: 'probe-committed',
          assetId: corruptAssetId,
          sha256: targetSha,
          bytes: targetBytes.byteLength,
        }),
      ).toEqual({ ok: true, data: { available: false } });

      expect(
        await handlers['desktop.media.project.import.commit']({ importId: corruptImportId }),
      ).toEqual({
        ok: true,
        data: { committed: true },
      });
      expect(readFileSync(join(originalDirectory, `${targetSha}.bin`))).toEqual(
        Buffer.from(targetBytes),
      );
      expect(
        resolveNativeProjectOriginal(databasePath, {
          id: corruptAssetId,
          kind: 'video',
          displayName: 'verified.mp4',
          sha256: targetSha,
          bytes: targetBytes.byteLength,
        }),
      ).toMatchObject({ status: 'ready', sha256: targetSha, bytes: targetBytes.byteLength });
      expect(
        await handlers['desktop.media.project.import.asset.begin']({
          action: 'probe-committed',
          assetId: corruptAssetId,
          sha256: targetSha,
          bytes: targetBytes.byteLength,
        }),
      ).toEqual({ ok: true, data: { available: true } });
    } finally {
      db.close();
    }
  });

  it('closes Round 6 findings #1, #2, #3, and #4 across overlapping commits/rollbacks, cross-session repairs, retryable batch/committed EPERM cleanups, and equal-length corrupt probe-committed checks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-project-import-round6-'));
    tempDirs.push(root);
    const databasePath = join(root, 'desktop.sqlite');
    const originalDirectory = join(root, 'media', 'originals');

    // --- Round 6 #2 seed: Session 1 persists an older project's asset row in SQLite ---
    const legacyBytes = new TextEncoder().encode('round6-cross-session-shared-media-bytes');
    const legacySha = createHash('sha256').update(legacyBytes).digest('hex');
    const legacyTargetPath = join(originalDirectory, `${legacySha}.bin`);
    {
      const session1Db = new LocalDatabase({ filePath: databasePath, now: () => 'T0' });
      const session1Originals = createLocalOriginalWriter({
        directory: originalDirectory,
        assets: session1Db.localAssets,
      });
      expect(
        session1Db.localAssets.register({
          id: 'legacy-session1-asset',
          kind: 'video',
          displayName: 'older-project.mp4',
          sha256: legacySha,
          bytes: legacyBytes.byteLength,
          internal: true,
        }),
      ).toEqual({ kind: 'registered' });
      expect(await session1Originals.storeOriginal('legacy-session1-asset', legacyBytes)).toEqual({
        ok: true,
      });
      session1Db.close();
    }

    // Corrupt the older project's ${sha256}.bin in-place with equal-length wrong bytes:
    const corruptLegacyBytes = new Uint8Array(legacyBytes);
    corruptLegacyBytes[0] = corruptLegacyBytes[0]! ^ 0xff;
    writeFileSync(legacyTargetPath, corruptLegacyBytes);

    // --- Session 2 opens the persisted SQLite database with a fresh writer ---
    const db = new LocalDatabase({ filePath: databasePath, now: () => 'T1' });
    try {
      let pauseStagedUnlink = false;
      let signalStagedUnlink!: () => void;
      let releaseStagedUnlink!: () => void;
      const stagedUnlinkEntered = new Promise<void>((resolve) => {
        signalStagedUnlink = resolve;
      });

      let blockRenameForAssetId: string | undefined;
      let blockBinUnlink = false;
      let blockUploadUnlink = false;

      const originals = createLocalOriginalWriter({
        directory: originalDirectory,
        assets: db.localAssets,
        renameFile: async (oldPath, newPath) => {
          if (blockRenameForAssetId !== undefined) {
            throw Object.assign(new Error('EPERM: operation not permitted, rename'), {
              code: 'EPERM',
            });
          }
          await rename(oldPath, newPath);
        },
        unlinkFile: async (path) => {
          const text = String(path);
          if (pauseStagedUnlink && text.endsWith('.upload')) {
            pauseStagedUnlink = false;
            signalStagedUnlink();
            await new Promise<void>((resolve) => {
              releaseStagedUnlink = resolve;
            });
          }
          if (blockUploadUnlink && text.endsWith('.upload')) {
            throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
              code: 'EPERM',
            });
          }
          if (blockBinUnlink && text.endsWith('.bin')) {
            throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
              code: 'EPERM',
            });
          }
          await unlink(path);
        },
      });
      let ids = 0;
      const orchestrator = createJobOrchestrator({
        store: db.jobDispatch,
        now: () => 'T1',
        newId: () => `job-${++ids}`,
        newLeaseToken: () => 'lease-token',
      });
      const handlers = createMediaChannelHandlers({
        orchestrator,
        jobStore: db.jobDispatch,
        projectDocuments: db.projectDocuments,
        projectHeads: db.projectHeads,
        assets: db.localAssets,
        originals,
      });

      const stageOneAsset = async (
        importId: string,
        assetId: string,
        bytes: Uint8Array,
        sha256: string,
      ) => {
        expect(
          await handlers['desktop.media.project.import.asset.begin']({
            importId,
            id: assetId,
            kind: 'video',
            displayName: `${assetId}.mp4`,
            sha256,
            bytes: bytes.byteLength,
          }),
        ).toMatchObject({ ok: true });
        expect(
          await handlers['desktop.media.project.import.asset.chunk']({
            importId,
            assetId,
            offset: 0,
            bytes,
          }),
        ).toMatchObject({ ok: true });
        expect(
          await handlers['desktop.media.project.import.asset.finish']({
            importId,
            assetId,
          }),
        ).toMatchObject({ ok: true });
      };

      // 1) Round 6 #4: probe-committed detects equal-length byte corruption on an already-registered native original:
      expect(
        await handlers['desktop.media.project.import.asset.begin']({
          action: 'probe-committed',
          assetId: 'legacy-session1-asset',
          sha256: legacySha,
          bytes: legacyBytes.byteLength,
        }),
      ).toEqual({ ok: true, data: { available: false } });

      // 2) Round 6 #2: Repairing import heals ${legacySha}.bin, and rolling back the repair preserves the repaired file for legacy-session1-asset:
      await stageOneAsset('import-r6-repair', 'asset-r6-repair', legacyBytes, legacySha);
      expect(
        await handlers['desktop.media.project.import.commit']({ importId: 'import-r6-repair' }),
      ).toEqual({ ok: true, data: { committed: true } });
      expect(readFileSync(legacyTargetPath)).toEqual(Buffer.from(legacyBytes));

      expect(
        await handlers['desktop.media.project.import.abort']({
          importId: 'import-r6-repair',
          rollbackCommitted: true,
        }),
      ).toEqual({ ok: true, data: { aborted: true } });
      expect(db.localAssets.get('asset-r6-repair')).toBeUndefined();
      expect(existsSync(legacyTargetPath)).toBe(true);
      expect(readFileSync(legacyTargetPath)).toEqual(Buffer.from(legacyBytes));
      expect(
        await handlers['desktop.media.project.import.asset.begin']({
          action: 'probe-committed',
          assetId: 'legacy-session1-asset',
          sha256: legacySha,
          bytes: legacyBytes.byteLength,
        }),
      ).toEqual({ ok: true, data: { available: true } });

      // 3) Round 6 #1: Overlapping imports with distinct asset IDs sharing a checksum never leave a committed asset missing its .bin:
      const raceBytes = new TextEncoder().encode('round6-overlapping-checksum-race-bytes');
      const raceSha = createHash('sha256').update(raceBytes).digest('hex');
      const raceTargetPath = join(originalDirectory, `${raceSha}.bin`);

      await stageOneAsset('import-r6-race-1', 'asset-r6-race-1', raceBytes, raceSha);
      await stageOneAsset('import-r6-race-2', 'asset-r6-race-2', raceBytes, raceSha);

      expect(
        await handlers['desktop.media.project.import.commit']({ importId: 'import-r6-race-1' }),
      ).toEqual({ ok: true, data: { committed: true } });

      pauseStagedUnlink = true;
      const commitRace2 = Promise.resolve(
        handlers['desktop.media.project.import.commit']({ importId: 'import-r6-race-2' }),
      );
      await stagedUnlinkEntered;

      const rollbackRace1 = Promise.resolve(
        handlers['desktop.media.project.import.abort']({
          importId: 'import-r6-race-1',
          rollbackCommitted: true,
        }),
      );
      releaseStagedUnlink();

      expect(await commitRace2).toEqual({ ok: true, data: { committed: true } });
      expect(await rollbackRace1).toEqual({ ok: true, data: { aborted: true } });

      expect(db.localAssets.get('asset-r6-race-1')).toBeUndefined();
      expect(existsSync(raceTargetPath)).toBe(true);
      expect(readFileSync(raceTargetPath)).toEqual(Buffer.from(raceBytes));
      expect(
        await handlers['desktop.media.project.import.asset.begin']({
          action: 'probe-committed',
          assetId: 'asset-r6-race-2',
          sha256: raceSha,
          bytes: raceBytes.byteLength,
        }),
      ).toEqual({ ok: true, data: { available: true } });

      // Clean up race-2 via retryable committed rollback check (#3b):
      blockBinUnlink = true;
      expect(
        await handlers['desktop.media.project.import.abort']({
          importId: 'import-r6-race-2',
          rollbackCommitted: true,
        }),
      ).toEqual({
        ok: false,
        error: 'Project import media cleanup is incomplete',
      });
      expect(existsSync(raceTargetPath)).toBe(true);
      // While rollback is pending retry, probe-committed must NOT report available: true:
      expect(
        await handlers['desktop.media.project.import.asset.begin']({
          action: 'probe-committed',
          assetId: 'asset-r6-race-2',
          sha256: raceSha,
          bytes: raceBytes.byteLength,
        }),
      ).toEqual({ ok: true, data: { available: false } });

      blockBinUnlink = false;
      expect(
        await handlers['desktop.media.project.import.abort']({
          importId: 'import-r6-race-2',
          rollbackCommitted: true,
        }),
      ).toEqual({ ok: true, data: { aborted: true } });
      expect(existsSync(raceTargetPath)).toBe(false);
      expect(db.localAssets.get('asset-r6-race-2')).toBeUndefined();

      // 4) Round 6 #3a & #3c: Batch commit failure where asset #1 commits .bin, asset #2 fails rename with EPERM,
      // and EPERM simultaneously blocks unlinking asset #1's .bin and asset #2's .upload -> keeps import retryable!
      const batchBytes1 = new TextEncoder().encode('round6-batch-retry-first-asset-bytes');
      const batchSha1 = createHash('sha256').update(batchBytes1).digest('hex');
      const batchTarget1 = join(originalDirectory, `${batchSha1}.bin`);
      const batchBytes2 = new TextEncoder().encode('round6-batch-retry-second-asset-bytes');
      const batchSha2 = createHash('sha256').update(batchBytes2).digest('hex');

      await stageOneAsset('import-r6-batch-retry', 'asset-r6-b1', batchBytes1, batchSha1);
      await stageOneAsset('import-r6-batch-retry', 'asset-r6-b2', batchBytes2, batchSha2);

      const originalCommit = originals.commitOriginalUpload.bind(originals);
      vi.spyOn(originals, 'commitOriginalUpload').mockImplementation((uploadId: string) => {
        if (uploadId === 'asset-r6-b2') {
          blockRenameForAssetId = 'asset-r6-b2';
          blockBinUnlink = true;
          blockUploadUnlink = true;
        }
        return originalCommit(uploadId);
      });

      const failedBatchCommit = await handlers['desktop.media.project.import.commit']({
        importId: 'import-r6-batch-retry',
      });
      expect(failedBatchCommit).toEqual({
        ok: false,
        error: 'Original could not be stored; project import media cleanup is incomplete',
      });
      // Both asset #1's .bin and asset #2's .upload are still locked on disk, and importId was NOT closed:
      expect(existsSync(batchTarget1)).toBe(true);
      expect(
        readdirSync(originalDirectory).filter((name) => name.endsWith('.upload')),
      ).toHaveLength(1);

      // Clear EPERM faults and retry abort({ importId }) -> deletes BOTH .bin and .upload and closes importId!
      blockRenameForAssetId = undefined;
      blockBinUnlink = false;
      blockUploadUnlink = false;
      expect(
        await handlers['desktop.media.project.import.abort']({
          importId: 'import-r6-batch-retry',
        }),
      ).toEqual({ ok: true, data: { aborted: true } });

      expect(existsSync(batchTarget1)).toBe(false);
      expect(readdirSync(originalDirectory).filter((name) => name.endsWith('.upload'))).toEqual([]);
      expect(db.localAssets.get('asset-r6-b1')).toBeUndefined();
      expect(db.localAssets.get('asset-r6-b2')).toBeUndefined();
      expect(readdirSync(originalDirectory)).toEqual([`${legacySha}.bin`]);
    } finally {
      db.close();
    }
  });

  it('closes Round 7 findings #3, #4, and #5 across failed-verification/markStored EPERM retries, concurrent committed rollbacks, and symlink replacement verified by resolveNativeProjectOriginal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-project-import-round7-'));
    tempDirs.push(root);
    const databasePath = join(root, 'desktop.sqlite');
    const originalDirectory = join(root, 'media', 'originals');
    mkdirSync(originalDirectory, { recursive: true });

    const db = new LocalDatabase({ filePath: databasePath, now: () => 'T1' });
    try {
      let blockUploadUnlink = false;
      let blockBinUnlink = false;
      let throwOnMarkStoredFor: string | undefined;

      const realMarkStored = db.localAssets.markStored.bind(db.localAssets);
      vi.spyOn(db.localAssets, 'markStored').mockImplementation((assetId, storedPath) => {
        if (assetId === throwOnMarkStoredFor) {
          throw new Error('SQLITE_BUSY: simulated markStored failure');
        }
        return realMarkStored(assetId, storedPath);
      });

      const originals = createLocalOriginalWriter({
        directory: originalDirectory,
        assets: db.localAssets,
        unlinkFile: async (path) => {
          const text = String(path);
          if (blockUploadUnlink && text.endsWith('.upload')) {
            throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
              code: 'EPERM',
            });
          }
          if (blockBinUnlink && text.endsWith('.bin')) {
            throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
              code: 'EPERM',
            });
          }
          await unlink(path);
        },
      });
      let ids = 0;
      const handlers = createMediaChannelHandlers({
        orchestrator: createJobOrchestrator({
          store: db.jobDispatch,
          now: () => 'T1',
          newId: () => `job-${++ids}`,
          newLeaseToken: () => 'lease-token',
        }),
        jobStore: db.jobDispatch,
        projectDocuments: db.projectDocuments,
        projectHeads: db.projectHeads,
        assets: db.localAssets,
        originals,
      });

      const stageAsset = async (
        importId: string,
        assetId: string,
        bytes: Uint8Array,
        sha256: string,
      ) => {
        expect(
          await handlers['desktop.media.project.import.asset.begin']({
            importId,
            id: assetId,
            kind: 'video',
            displayName: `${assetId}.mp4`,
            sha256,
            bytes: bytes.byteLength,
          }),
        ).toMatchObject({ ok: true });
        expect(
          await handlers['desktop.media.project.import.asset.chunk']({
            importId,
            assetId,
            offset: 0,
            bytes,
          }),
        ).toMatchObject({ ok: true });
        return handlers['desktop.media.project.import.asset.finish']({
          importId,
          assetId,
        });
      };

      // 1) Round 7 #3 Gap A: Checksum mismatch during finish + EPERM on .upload unlink keeps upload owned until abort retry succeeds:
      const verifyBytes = new TextEncoder().encode('round7-verify-mismatch-bytes');
      const verifySha = createHash('sha256').update(verifyBytes).digest('hex');
      const wrongVerifyBytes = new Uint8Array(verifyBytes);
      wrongVerifyBytes[0] = wrongVerifyBytes[0]! ^ 0xff;

      blockUploadUnlink = true;
      expect(
        await stageAsset(
          'import-r7-verify-fail',
          'asset-r7-verify-fail',
          wrongVerifyBytes,
          verifySha,
        ),
      ).toEqual({
        ok: false,
        error: 'Original does not match its registered checksum',
      });
      expect(
        readdirSync(originalDirectory).filter((name) => name.endsWith('.upload')),
      ).toHaveLength(1);
      expect(
        await handlers['desktop.media.project.import.abort']({
          importId: 'import-r7-verify-fail',
        }),
      ).toEqual({
        ok: false,
        error: 'Project import media cleanup is incomplete',
      });
      expect(
        readdirSync(originalDirectory).filter((name) => name.endsWith('.upload')),
      ).toHaveLength(1);

      blockUploadUnlink = false;
      expect(
        await handlers['desktop.media.project.import.abort']({
          importId: 'import-r7-verify-fail',
        }),
      ).toEqual({ ok: true, data: { aborted: true } });
      expect(readdirSync(originalDirectory)).toEqual([]);
      expect(db.localAssets.get('asset-r7-verify-fail')).toBeUndefined();

      // 2) Round 7 #3 Gap B: markStored throws after .bin rename while .bin unlink hits EPERM -> project.import.abort retries blob rollback even though entry.committed was false!
      const markBytes = new TextEncoder().encode('round7-mark-stored-throw-bytes');
      const markSha = createHash('sha256').update(markBytes).digest('hex');
      const markTarget = join(originalDirectory, `${markSha}.bin`);

      expect(
        await stageAsset('import-r7-mark-fail', 'asset-r7-mark-fail', markBytes, markSha),
      ).toMatchObject({ ok: true });
      throwOnMarkStoredFor = 'asset-r7-mark-fail';
      blockBinUnlink = true;

      expect(
        await handlers['desktop.media.project.import.commit']({ importId: 'import-r7-mark-fail' }),
      ).toEqual({
        ok: false,
        error: 'Original could not be stored; project import media cleanup is incomplete',
      });
      expect(existsSync(markTarget)).toBe(true);

      throwOnMarkStoredFor = undefined;
      blockBinUnlink = false;
      expect(
        await handlers['desktop.media.project.import.abort']({ importId: 'import-r7-mark-fail' }),
      ).toEqual({ ok: true, data: { aborted: true } });
      expect(existsSync(markTarget)).toBe(false);
      expect(db.localAssets.get('asset-r7-mark-fail')).toBeUndefined();
      expect(readdirSync(originalDirectory)).toEqual([]);

      // 3) Round 7 #4: Two concurrent project.import.abort({ rollbackCommitted: true }) calls sharing a session-created ${sha256}.bin delete BOTH rows AND ${sha256}.bin:
      const sharedRollbackBytes = new TextEncoder().encode('round7-concurrent-rollback-bytes');
      const sharedRollbackSha = createHash('sha256').update(sharedRollbackBytes).digest('hex');
      const sharedRollbackTarget = join(originalDirectory, `${sharedRollbackSha}.bin`);

      expect(
        await stageAsset(
          'import-r7-conc-1',
          'asset-r7-conc-1',
          sharedRollbackBytes,
          sharedRollbackSha,
        ),
      ).toMatchObject({ ok: true });
      expect(
        await stageAsset(
          'import-r7-conc-2',
          'asset-r7-conc-2',
          sharedRollbackBytes,
          sharedRollbackSha,
        ),
      ).toMatchObject({ ok: true });
      expect(
        await handlers['desktop.media.project.import.commit']({ importId: 'import-r7-conc-1' }),
      ).toEqual({ ok: true, data: { committed: true } });
      expect(
        await handlers['desktop.media.project.import.commit']({ importId: 'import-r7-conc-2' }),
      ).toEqual({ ok: true, data: { committed: true } });
      expect(existsSync(sharedRollbackTarget)).toBe(true);

      const [abortConc1, abortConc2] = await Promise.all([
        handlers['desktop.media.project.import.abort']({
          importId: 'import-r7-conc-1',
          rollbackCommitted: true,
        }),
        handlers['desktop.media.project.import.abort']({
          importId: 'import-r7-conc-2',
          rollbackCommitted: true,
        }),
      ]);
      expect(abortConc1).toEqual({ ok: true, data: { aborted: true } });
      expect(abortConc2).toEqual({ ok: true, data: { aborted: true } });
      expect(db.localAssets.get('asset-r7-conc-1')).toBeUndefined();
      expect(db.localAssets.get('asset-r7-conc-2')).toBeUndefined();
      expect(existsSync(sharedRollbackTarget)).toBe(false);
      expect(readdirSync(originalDirectory)).toEqual([]);

      // 4) Round 7 #5: Pre-existing symlink at media/originals/${sha256}.bin pointing to external identical bytes is rejected by probe-committed and replaced with a regular file accepted by resolveNativeProjectOriginal:
      const symBytes = new TextEncoder().encode('round7-symlink-destination-bytes');
      const symSha = createHash('sha256').update(symBytes).digest('hex');
      const externalSymTarget = join(root, 'external-sym-source.bin');
      writeFileSync(externalSymTarget, symBytes);
      const symOriginalPath = join(originalDirectory, `${symSha}.bin`);
      symlinkSync(externalSymTarget, symOriginalPath, 'file');
      expect(lstatSync(symOriginalPath).isSymbolicLink()).toBe(true);

      expect(
        await stageAsset('import-r7-symlink', 'asset-r7-symlink', symBytes, symSha),
      ).toMatchObject({ ok: true });
      expect(
        await handlers['desktop.media.project.import.commit']({ importId: 'import-r7-symlink' }),
      ).toEqual({ ok: true, data: { committed: true } });

      expect(lstatSync(symOriginalPath).isSymbolicLink()).toBe(false);
      expect(lstatSync(symOriginalPath).isFile()).toBe(true);
      expect(readFileSync(externalSymTarget)).toEqual(Buffer.from(symBytes));
      expect(
        await handlers['desktop.media.project.import.asset.begin']({
          action: 'probe-committed',
          assetId: 'asset-r7-symlink',
          sha256: symSha,
          bytes: symBytes.byteLength,
        }),
      ).toEqual({ ok: true, data: { available: true } });
      expect(
        resolveNativeProjectOriginal(databasePath, {
          id: 'asset-r7-symlink',
          kind: 'video',
          displayName: 'asset-r7-symlink.mp4',
          sha256: symSha,
          bytes: symBytes.byteLength,
        }),
      ).toMatchObject({
        status: 'ready',
        sha256: symSha,
        bytes: symBytes.byteLength,
      });

      // 5) Round 8 #3: Post-rename verification read failure during project.import.commit cleans up .bin immediately or retries via project.import.abort after EPERM:
      db.localAssets.remove('asset-r7-symlink');
      rmSync(symOriginalPath, { force: true });
      const r8ReadFailBytes = new TextEncoder().encode('round8-post-rename-read-failure-bytes');
      const r8ReadFailSha = createHash('sha256').update(r8ReadFailBytes).digest('hex');
      const r8ReadFailTarget = join(originalDirectory, `${r8ReadFailSha}.bin`);
      const { open: fsOpen, rename: fsRename } = await import('node:fs/promises');
      let r8RenamedToTarget = false;
      let r8FailPostRenameOpen = false;

      const r8Originals = createLocalOriginalWriter({
        directory: originalDirectory,
        assets: db.localAssets,
        renameFile: async (oldPath, newPath) => {
          await fsRename(oldPath, newPath);
          if (String(newPath) === r8ReadFailTarget) {
            r8RenamedToTarget = true;
          }
        },
        openFile: async (path, flags, mode) => {
          if (r8FailPostRenameOpen && r8RenamedToTarget && String(path) === r8ReadFailTarget) {
            throw Object.assign(new Error('EIO: simulated post-rename read failure'), {
              code: 'EIO',
            });
          }
          return fsOpen(path, flags, mode);
        },
        unlinkFile: async (path) => {
          if (blockBinUnlink && String(path).endsWith('.bin')) {
            throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
              code: 'EPERM',
            });
          }
          await unlink(path);
        },
      });
      const r8Handlers = createMediaChannelHandlers({
        orchestrator: createJobOrchestrator({
          store: db.jobDispatch,
          now: () => 'T1',
          newId: () => `job-${++ids}`,
          newLeaseToken: () => 'lease-token',
        }),
        jobStore: db.jobDispatch,
        projectDocuments: db.projectDocuments,
        projectHeads: db.projectHeads,
        assets: db.localAssets,
        originals: r8Originals,
      });
      const stageR8Asset = async (
        importId: string,
        assetId: string,
        bytes: Uint8Array,
        sha256: string,
      ) => {
        expect(
          await r8Handlers['desktop.media.project.import.asset.begin']({
            importId,
            id: assetId,
            kind: 'video',
            displayName: `${assetId}.mp4`,
            sha256,
            bytes: bytes.byteLength,
          }),
        ).toMatchObject({ ok: true });
        expect(
          await r8Handlers['desktop.media.project.import.asset.chunk']({
            importId,
            assetId,
            offset: 0,
            bytes,
          }),
        ).toMatchObject({ ok: true });
        return r8Handlers['desktop.media.project.import.asset.finish']({
          importId,
          assetId,
        });
      };

      // 5a) Immediate unlink succeeds after post-rename read failure -> 0 rows and 0 .bin blobs:
      expect(
        await stageR8Asset(
          'import-r8-read-fail-imm',
          'asset-r8-read-fail-imm',
          r8ReadFailBytes,
          r8ReadFailSha,
        ),
      ).toMatchObject({ ok: true });
      r8RenamedToTarget = false;
      r8FailPostRenameOpen = true;
      expect(
        await r8Handlers['desktop.media.project.import.commit']({
          importId: 'import-r8-read-fail-imm',
        }),
      ).toEqual({
        ok: false,
        error: 'Original could not be stored',
      });
      expect(r8RenamedToTarget).toBe(true);
      expect(existsSync(r8ReadFailTarget)).toBe(false);
      expect(db.localAssets.get('asset-r8-read-fail-imm')).toBeUndefined();
      expect(readdirSync(originalDirectory)).toEqual([]);

      // 5b) Post-rename read failure + EPERM on immediate .bin unlink -> abort retry unlinks .bin and removes SQLite row:
      expect(
        await stageR8Asset(
          'import-r8-read-fail-eperm',
          'asset-r8-read-fail-eperm',
          r8ReadFailBytes,
          r8ReadFailSha,
        ),
      ).toMatchObject({ ok: true });
      r8RenamedToTarget = false;
      blockBinUnlink = true;
      expect(
        await r8Handlers['desktop.media.project.import.commit']({
          importId: 'import-r8-read-fail-eperm',
        }),
      ).toEqual({
        ok: false,
        error: 'Original could not be stored; project import media cleanup is incomplete',
      });
      expect(r8RenamedToTarget).toBe(true);
      expect(existsSync(r8ReadFailTarget)).toBe(true);
      expect(
        await r8Handlers['desktop.media.project.import.abort']({
          importId: 'import-r8-read-fail-eperm',
        }),
      ).toEqual({
        ok: false,
        error: 'Project import media cleanup is incomplete',
      });

      blockBinUnlink = false;
      r8FailPostRenameOpen = false;
      expect(
        await r8Handlers['desktop.media.project.import.abort']({
          importId: 'import-r8-read-fail-eperm',
        }),
      ).toEqual({ ok: true, data: { aborted: true } });
      expect(existsSync(r8ReadFailTarget)).toBe(false);
      expect(db.localAssets.get('asset-r8-read-fail-eperm')).toBeUndefined();
      expect(readdirSync(originalDirectory)).toEqual([]);

      // 6) Round 8 #4: Failed committed rollback is exempt from the 64-entry committedProjectImports eviction cap across 70 subsequent commits:
      const victimBytes = new TextEncoder().encode('round8-failed-rollback-eviction-victim');
      const victimSha = createHash('sha256').update(victimBytes).digest('hex');
      const victimTarget = join(originalDirectory, `${victimSha}.bin`);

      expect(
        await stageR8Asset(
          'import-r8-evict-victim',
          'asset-r8-evict-victim',
          victimBytes,
          victimSha,
        ),
      ).toMatchObject({ ok: true });
      expect(
        await r8Handlers['desktop.media.project.import.commit']({
          importId: 'import-r8-evict-victim',
        }),
      ).toEqual({ ok: true, data: { committed: true } });
      expect(existsSync(victimTarget)).toBe(true);
      expect(db.localAssets.get('asset-r8-evict-victim')).toBeDefined();

      // First rollbackCommitted abort fails with EPERM:
      blockBinUnlink = true;
      expect(
        await r8Handlers['desktop.media.project.import.abort']({
          importId: 'import-r8-evict-victim',
          rollbackCommitted: true,
        }),
      ).toEqual({
        ok: false,
        error: 'Project import media cleanup is incomplete',
      });

      // Commit 70 subsequent independent imports (exceeding the 64-entry settled history cap):
      const fillerBytes = new TextEncoder().encode('round8-filler-committed-import-bytes');
      const fillerSha = createHash('sha256').update(fillerBytes).digest('hex');
      for (let i = 0; i < 70; i += 1) {
        const laterImportId = `import-r8-later-${i}`;
        const laterAssetId = `asset-r8-later-${i}`;
        expect(
          await stageR8Asset(laterImportId, laterAssetId, fillerBytes, fillerSha),
        ).toMatchObject({ ok: true });
        expect(
          await r8Handlers['desktop.media.project.import.commit']({ importId: laterImportId }),
        ).toEqual({ ok: true, data: { committed: true } });
      }

      // Victim record was NOT evicted: while EPERM persists, retry still reports incomplete cleanup (never false success) and probe-committed blocks reuse:
      expect(
        await r8Handlers['desktop.media.project.import.asset.begin']({
          action: 'probe-committed',
          assetId: 'asset-r8-evict-victim',
          sha256: victimSha,
          bytes: victimBytes.byteLength,
        }),
      ).toEqual({ ok: true, data: { available: false } });
      expect(
        await r8Handlers['desktop.media.project.import.abort']({
          importId: 'import-r8-evict-victim',
          rollbackCommitted: true,
        }),
      ).toEqual({
        ok: false,
        error: 'Project import media cleanup is incomplete',
      });
      expect(db.localAssets.get('asset-r8-evict-victim')).toBeDefined();
      expect(existsSync(victimTarget)).toBe(true);

      // Clear EPERM and retry abort -> victim's SQLite row AND .bin blob are both removed:
      blockBinUnlink = false;
      expect(
        await r8Handlers['desktop.media.project.import.abort']({
          importId: 'import-r8-evict-victim',
          rollbackCommitted: true,
        }),
      ).toEqual({ ok: true, data: { aborted: true } });
      expect(db.localAssets.get('asset-r8-evict-victim')).toBeUndefined();
      expect(existsSync(victimTarget)).toBe(false);

      // 7) Round 9 #8: An unsettled native commit (before renderer attachment settles OR before its first rollbackCommitted abort)
      // is NEVER evicted by 70 later settled commits, so its very first rollbackCommitted abort removes both SQLite registration and .bin:
      const unsettledBytes = new TextEncoder().encode('round9-unsettled-pre-first-abort-victim');
      const unsettledSha = createHash('sha256').update(unsettledBytes).digest('hex');
      const unsettledTarget = join(originalDirectory, `${unsettledSha}.bin`);

      expect(
        await stageR8Asset(
          'import-r9-unsettled-victim',
          'asset-r9-unsettled-victim',
          unsettledBytes,
          unsettledSha,
        ),
      ).toMatchObject({ ok: true });
      expect(
        await r8Handlers['desktop.media.project.import.commit']({
          importId: 'import-r9-unsettled-victim',
        }),
      ).toEqual({ ok: true, data: { committed: true } });
      expect(existsSync(unsettledTarget)).toBe(true);
      expect(db.localAssets.get('asset-r9-unsettled-victim')).toBeDefined();

      // Commit AND explicitly settle 70 subsequent imports (exceeding the 64-entry settled cap):
      const r9FillerBytes = new TextEncoder().encode('round9-settled-filler-import-bytes');
      const r9FillerSha = createHash('sha256').update(r9FillerBytes).digest('hex');
      for (let i = 0; i < 70; i += 1) {
        const settledImportId = `import-r9-settled-${i}`;
        const settledAssetId = `asset-r9-settled-${i}`;
        expect(
          await stageR8Asset(settledImportId, settledAssetId, r9FillerBytes, r9FillerSha),
        ).toMatchObject({ ok: true });
        expect(
          await r8Handlers['desktop.media.project.import.commit']({ importId: settledImportId }),
        ).toEqual({ ok: true, data: { committed: true } });
        expect(
          await r8Handlers['desktop.media.project.import.commit']({
            importId: settledImportId,
            settleAttached: true,
          }),
        ).toEqual({ ok: true, data: { committed: true, settled: true } });
      }

      // Now issue the VERY FIRST rollbackCommitted abort on import-r9-unsettled-victim -> must NOT be evicted!
      expect(
        await r8Handlers['desktop.media.project.import.abort']({
          importId: 'import-r9-unsettled-victim',
          rollbackCommitted: true,
        }),
      ).toEqual({ ok: true, data: { aborted: true } });
      expect(db.localAssets.get('asset-r9-unsettled-victim')).toBeUndefined();
      expect(existsSync(unsettledTarget)).toBe(false);

      // 8) Round 10 #7: Unsettled commits remain settleable after > 512 closed/aborted imports roll closedProjectImports over,
      // settled commits survive discardProjectImports(), AND unsettled commits that never receive settleAttached ARE rolled back on shutdown!
      const r10SettledBytes = new TextEncoder().encode(
        'round10-unsettled-across-550-closed-then-settled',
      );
      const r10SettledSha = createHash('sha256').update(r10SettledBytes).digest('hex');
      const r10SettledTarget = join(originalDirectory, `${r10SettledSha}.bin`);

      const r10OrphanBytes = new TextEncoder().encode(
        'round10-unsettled-across-550-closed-never-settled-shutdown',
      );
      const r10OrphanSha = createHash('sha256').update(r10OrphanBytes).digest('hex');
      const r10OrphanTarget = join(originalDirectory, `${r10OrphanSha}.bin`);

      expect(
        await stageR8Asset(
          'import-r10-late-settle',
          'asset-r10-late-settle',
          r10SettledBytes,
          r10SettledSha,
        ),
      ).toMatchObject({ ok: true });
      expect(
        await r8Handlers['desktop.media.project.import.commit']({
          importId: 'import-r10-late-settle',
        }),
      ).toEqual({ ok: true, data: { committed: true } });

      expect(
        await stageR8Asset(
          'import-r10-unsettled-shutdown',
          'asset-r10-unsettled-shutdown',
          r10OrphanBytes,
          r10OrphanSha,
        ),
      ).toMatchObject({ ok: true });
      expect(
        await r8Handlers['desktop.media.project.import.commit']({
          importId: 'import-r10-unsettled-shutdown',
        }),
      ).toEqual({ ok: true, data: { committed: true } });

      expect(existsSync(r10SettledTarget)).toBe(true);
      expect(existsSync(r10OrphanTarget)).toBe(true);

      // Roll the 512-entry closedProjectImports history ring over with 550 closed/aborted imports:
      for (let i = 0; i < 550; i += 1) {
        expect(
          await r8Handlers['desktop.media.project.import.abort']({
            importId: `import-r10-closed-ring-${i}`,
          }),
        ).toEqual({ ok: true, data: { aborted: true } });
      }

      // Unknown / never-committed importId cannot claim settlement:
      expect(
        await r8Handlers['desktop.media.project.import.commit']({
          importId: 'import-r10-never-committed',
          settleAttached: true,
        }),
      ).toEqual({
        ok: false,
        error: 'Project import is not awaiting attachment settlement',
      });

      // Late settleAttached on 'import-r10-late-settle' AFTER 550 closed imports still marks it settled (and is idempotent):
      expect(
        await r8Handlers['desktop.media.project.import.commit']({
          importId: 'import-r10-late-settle',
          settleAttached: true,
        }),
      ).toEqual({ ok: true, data: { committed: true, settled: true } });
      expect(
        await r8Handlers['desktop.media.project.import.commit']({
          importId: 'import-r10-late-settle',
          settleAttached: true,
        }),
      ).toEqual({ ok: true, data: { committed: true, settled: true } });

      // Simulate renderer loss / app shutdown via discardProjectImports():
      // - 'import-r10-late-settle' (settled!) MUST survive intact.
      // - 'import-r10-unsettled-shutdown' (never settled!) MUST be rolled back (SQLite row + .bin deleted).
      await r8Handlers.discardProjectImports();

      expect(db.localAssets.get('asset-r10-late-settle')).toBeDefined();
      expect(existsSync(r10SettledTarget)).toBe(true);

      expect(db.localAssets.get('asset-r10-unsettled-shutdown')).toBeUndefined();
      expect(existsSync(r10OrphanTarget)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('reports speech model readiness from the local worker presence', () => {
    const currentRunNonce = 'run-current';
    const { db, handlers } = setup(undefined, undefined, {
      workerStatus: () => ({
        connection: 'online',
        capabilities: [],
      }),
      workerRunNonce: () => currentRunNonce,
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.transcribe', 'speech.synthesize', 'speech.model.kokoro-82m'],
      lastHelloAt: new Date().toISOString(),
      runNonce: currentRunNonce,
    });

    expect(handlers['desktop.media.speech.status']({})).toMatchObject({
      ok: true,
      data: {
        models: [
          // The real worker has no per-model flag for Whisper: speech.transcribe alone means it is ready.
          { modelId: 'faster-whisper-large-v3-turbo', state: 'preflight-ready' },
          { modelId: 'kokoro-82m', state: 'preflight-ready' },
          { modelId: 'chatterbox-en', state: 'setup-required' },
          { modelId: 'chatterbox-fa', state: 'setup-required' },
        ],
      },
    });
  });

  it('reports known speech engines unavailable when no local Worker is present', () => {
    const { handlers } = setup();

    expect(handlers['desktop.media.speech.status']({})).toMatchObject({
      ok: true,
      data: {
        models: [
          {
            modelId: 'faster-whisper-large-v3-turbo',
            state: 'unavailable',
            reasonCode: 'WORKER_UNAVAILABLE',
          },
          { modelId: 'kokoro-82m', state: 'unavailable', reasonCode: 'WORKER_UNAVAILABLE' },
          { modelId: 'chatterbox-en', state: 'unavailable', reasonCode: 'WORKER_UNAVAILABLE' },
          { modelId: 'chatterbox-fa', state: 'unavailable', reasonCode: 'WORKER_UNAVAILABLE' },
        ],
      },
    });
  });

  it('reports Whisper as setup-required when the worker does not advertise speech.transcribe', () => {
    const currentRunNonce = 'run-current';
    const { db, handlers } = setup(undefined, undefined, {
      workerStatus: () => ({
        connection: 'online',
        capabilities: [],
      }),
      workerRunNonce: () => currentRunNonce,
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.synthesize', 'speech.model.kokoro-82m'],
      lastHelloAt: new Date().toISOString(),
      runNonce: currentRunNonce,
    });

    expect(handlers['desktop.media.speech.status']({})).toMatchObject({
      ok: true,
      data: {
        models: [
          { modelId: 'faster-whisper-large-v3-turbo', state: 'setup-required' },
          { modelId: 'kokoro-82m', state: 'preflight-ready' },
          { modelId: 'chatterbox-en', state: 'setup-required' },
          { modelId: 'chatterbox-fa', state: 'setup-required' },
        ],
      },
    });
  });

  it('reports persisted speech capabilities as last-observed when the supervised Worker is offline', () => {
    const { db, handlers } = setup(undefined, undefined, {
      workerStatus: () => ({
        connection: 'offline',
        capabilities: [],
        lastSeenAt: '2026-11-24T00:00:00.000Z',
      }),
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.transcribe', 'speech.synthesize', 'speech.model.kokoro-82m'],
      lastHelloAt: '2000-01-01T00:00:00.000Z',
    });

    expect(handlers['desktop.media.speech.status']({})).toMatchObject({
      ok: true,
      data: {
        models: [
          {
            modelId: 'faster-whisper-large-v3-turbo',
            state: 'last-observed',
            lastObservedState: 'preflight-ready',
            lastObservedAt: '2000-01-01T00:00:00.000Z',
          },
          {
            modelId: 'kokoro-82m',
            state: 'last-observed',
            lastObservedState: 'preflight-ready',
            lastObservedAt: '2000-01-01T00:00:00.000Z',
          },
          {
            modelId: 'chatterbox-en',
            state: 'last-observed',
            lastObservedState: 'setup-required',
            lastObservedAt: '2000-01-01T00:00:00.000Z',
          },
          {
            modelId: 'chatterbox-fa',
            state: 'last-observed',
            lastObservedState: 'setup-required',
            lastObservedAt: '2000-01-01T00:00:00.000Z',
          },
        ],
      },
    });
  });

  it('does not treat an old hello as this Worker run readiness', () => {
    const { db, handlers } = setup(undefined, undefined, {
      workerStatus: () => ({
        connection: 'online',
        capabilities: [],
        lastSeenAt: '2026-11-24T00:00:00.000Z',
      }),
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.transcribe'],
      lastHelloAt: '2000-01-01T00:00:00.000Z',
    });

    expect(handlers['desktop.media.speech.status']({})).toMatchObject({
      ok: true,
      data: {
        models: [
          {
            modelId: 'faster-whisper-large-v3-turbo',
            state: 'last-observed',
            lastObservedState: 'preflight-ready',
          },
          { modelId: 'kokoro-82m', state: 'last-observed', lastObservedState: 'setup-required' },
          { modelId: 'chatterbox-en', state: 'last-observed', lastObservedState: 'setup-required' },
          { modelId: 'chatterbox-fa', state: 'last-observed', lastObservedState: 'setup-required' },
        ],
      },
    });
  });

  it('does not accept a delayed hello from a previous child after restart', () => {
    const { db, handlers } = setup(undefined, undefined, {
      workerStatus: () => ({
        connection: 'online',
        capabilities: [],
        lastSeenAt: new Date().toISOString(),
      }),
      workerRunNonce: () => 'new-child-run',
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.transcribe'],
      lastHelloAt: new Date().toISOString(),
      runNonce: 'old-child-run',
    });
    expect(
      (
        (handlers['desktop.media.speech.status']({}) as { data?: unknown }).data as {
          models: { state: string; lastObservedState?: string }[];
        }
      ).models[0],
    ).toMatchObject({ state: 'last-observed', lastObservedState: 'preflight-ready' });
  });

  it('keeps a fresh matching hello as last-observed while the supervisor is offline', () => {
    const currentRunNonce = 'offline-run';
    const { db, handlers } = setup(undefined, undefined, {
      workerStatus: () => ({
        connection: 'offline',
        capabilities: [],
        lastSeenAt: new Date().toISOString(),
      }),
      workerRunNonce: () => currentRunNonce,
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.transcribe'],
      lastHelloAt: new Date().toISOString(),
      runNonce: currentRunNonce,
    });
    expect(
      (
        (handlers['desktop.media.speech.status']({}) as { data?: unknown }).data as {
          models: { state: string; lastObservedState?: string }[];
        }
      ).models[0],
    ).toMatchObject({ state: 'last-observed', lastObservedState: 'preflight-ready' });
  });

  it('demotes a 24-hour-old matching hello to last-observed while the child remains online', () => {
    const currentRunNonce = 'stale-run';
    const { db, handlers } = setup(undefined, undefined, {
      workerStatus: () => ({
        connection: 'online',
        capabilities: [],
        lastSeenAt: new Date().toISOString(),
      }),
      workerRunNonce: () => currentRunNonce,
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.transcribe'],
      lastHelloAt: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
      runNonce: currentRunNonce,
    });
    expect(
      (
        (handlers['desktop.media.speech.status']({}) as { data?: unknown }).data as {
          models: { state: string; lastObservedState?: string }[];
        }
      ).models[0],
    ).toMatchObject({ state: 'last-observed', lastObservedState: 'preflight-ready' });
  });

  it('accepts a fresh matching hello within the 15-second idle cadence window', () => {
    const currentRunNonce = 'fresh-run';
    const { db, handlers } = setup(undefined, undefined, {
      workerStatus: () => ({
        connection: 'online',
        capabilities: [],
        lastSeenAt: new Date().toISOString(),
      }),
      workerRunNonce: () => currentRunNonce,
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.transcribe'],
      lastHelloAt: new Date(Date.now() - 15_500).toISOString(),
      runNonce: currentRunNonce,
    });
    expect(
      (
        (handlers['desktop.media.speech.status']({}) as { data?: unknown }).data as {
          models: { state: string }[];
        }
      ).models[0],
    ).toMatchObject({ state: 'preflight-ready' });
  });

  it('keeps current speech status and dispatch after obsolete and legacy hellos arrive later', () => {
    const currentRunNonce = 'current-child-run';
    const { orchestrator, handlers } = setup(
      undefined,
      undefined,
      {
        workerStatus: () => ({ connection: 'online', capabilities: [] }),
        workerRunNonce: () => currentRunNonce,
      },
      ':memory:',
      () => new Date().toISOString(),
    );
    orchestrator.hello('worker-1', ['speech.transcribe'], currentRunNonce, currentRunNonce);
    orchestrator.hello('worker-1', [], 'previous-child-run', currentRunNonce);
    orchestrator.hello('worker-1', [], undefined, currentRunNonce);

    const status = handlers['desktop.media.speech.status']({}) as {
      data: { models: { state: string }[] };
    };
    expect(status.data.models[0]).toMatchObject({ state: 'preflight-ready' });
    expect(
      orchestrator.submit({
        jobType: 'speech.transcribe',
        refId: 'ref-1',
        kind: 'speech.transcribe',
        payload: {
          schemaVersion: 1,
          language: 'en-US',
          modelId: 'faster-whisper-large-v3-turbo',
        },
      }),
    ).toMatchObject({ ok: true });
  });

  it('reports an unstaged registered speech source before submitting a transcription job', async () => {
    const { db, handlers } = setup();
    db.localAssets.register({
      id: 'audio-ref',
      kind: 'audio',
      displayName: 'Reference',
      sha256: 'a'.repeat(64),
      bytes: 1,
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      // Exactly what the real worker advertises for speech-to-text (it has no Whisper model flag).
      capabilities: ['speech.transcribe'],
      lastHelloAt: 'T0',
    });

    await expect(
      handlers['desktop.media.speech.run']({
        jobType: 'speech.transcribe',
        refId: 'audio-ref',
        payload: { schemaVersion: 1, language: 'en-US', modelId: 'faster-whisper-large-v3-turbo' },
      }),
    ).resolves.toMatchObject({ ok: false, error: 'SOURCE_UNAVAILABLE' });
    expect(db.jobDispatch.get('job-1')).toBeUndefined();
  });

  it('admits a saved folder transcription with a server-authored binding', async () => {
    const token = 'a'.repeat(48);
    const openSavedOriginal = vi.fn(
      async (projectId: string, request: { assetId: string; revision: string }) => ({
        kind: 'opened',
        projectId,
        ...request,
        token,
        sha256: 'b'.repeat(64),
        bytes: 123,
        mimeType: 'audio/wav',
      }),
    );
    const releaseSavedOriginal = vi.fn(async () => undefined);
    const { db, handlers } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({}),
        close: async () => ({}),
        openSavedOriginal,
        releaseSavedOriginal,
      },
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.transcribe'],
      lastHelloAt: 'T0',
    });
    const result = await handlers['desktop.media.speech.run']({
      jobType: 'speech.transcribe',
      refId: 'folder-asset',
      folderSource: { projectId: 'project-1', revision: 'rev-1' },
      payload: { schemaVersion: 1, language: 'en-US', modelId: 'faster-whisper-large-v3-turbo' },
    });
    expect(result).toMatchObject({ ok: true, data: { jobId: 'job-1' } });
    expect(JSON.parse(db.jobDispatch.get('job-1')!.payloadJson!).folderSource).toEqual({
      projectId: 'project-1',
      revision: 'rev-1',
      assetId: 'folder-asset',
      sha256: 'b'.repeat(64),
      bytes: 123,
    });
    expect(releaseSavedOriginal).toHaveBeenCalledWith('project-1', token);
  });

  it('queues transcription only for a staged registered local source', async () => {
    const { db, handlers } = setup();
    const bytes = new Uint8Array([1, 2, 3]);
    handlers['desktop.media.asset.register']({
      id: 'staged-audio',
      kind: 'audio',
      displayName: 'Audio',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.byteLength,
    });
    await handlers['desktop.media.asset.upload-original']({ assetId: 'staged-audio', bytes });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      // Exactly what the real worker advertises for speech-to-text (it has no Whisper model flag).
      capabilities: ['speech.transcribe'],
      lastHelloAt: 'T0',
    });

    await expect(
      handlers['desktop.media.speech.run']({
        jobType: 'speech.transcribe',
        refId: 'staged-audio',
        payload: { schemaVersion: 1, language: 'en-US', modelId: 'faster-whisper-large-v3-turbo' },
      }),
    ).resolves.toMatchObject({ ok: true, data: { jobId: 'job-1' } });
    expect(db.jobDispatch.get('job-1')).toMatchObject({
      jobType: 'speech.transcribe',
      refId: 'staged-audio',
    });
  });

  it('binds a generated voice consent to its registered source and rejects cross-asset reuse', async () => {
    const consentManager = createVoiceConsentManager();
    const { db, orchestrator, handlers } = setup(undefined, undefined, {
      voiceConsent: consentManager,
    });
    const firstBytes = new Uint8Array([1, 2, 3]);
    const secondBytes = new Uint8Array([4, 5, 6]);
    const addAudio = async (id: string, bytes: Uint8Array) => {
      handlers['desktop.media.asset.register']({
        id,
        kind: 'audio',
        displayName: 'Voice reference',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes: bytes.byteLength,
      });
      await handlers['desktop.media.asset.upload-original']({ assetId: id, bytes });
    };
    await addAudio('voice-a', firstBytes);
    await addAudio('voice-b', secondBytes);
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.synthesize', 'speech.model.chatterbox-en'],
      lastHelloAt: 'T0',
    });
    const input = {
      schemaVersion: 1,
      language: 'en-US',
      modelId: 'chatterbox-en',
      text: 'Hello',
    };
    const result = await handlers['desktop.media.speech.run']({
      jobType: 'speech.synthesize',
      refId: 'voice-a',
      payload: input,
      consent: { acknowledged: true, purpose: 'general' },
    });
    expect(result).toMatchObject({ ok: true, data: { jobId: 'job-1' } });
    expect(db.jobDispatch.get('job-1')?.refId).toBe('voice-a');
    const queuedPayload = JSON.parse(db.jobDispatch.get('job-1')!.payloadJson!);
    expect(queuedPayload.worker).toEqual({
      consent: { acknowledged: true, purpose: 'general' },
    });
    expect(queuedPayload.voiceId).toBeTruthy();
    expect(consentManager.getVoice(queuedPayload.voiceId)).toMatchObject({
      ownerUserId: 'desktop-local',
      allowedUsersOrTeams: ['desktop-local'],
    });
    expect(orchestrator.lease('worker-1')).toMatchObject({
      refId: 'voice-a',
      payload: { worker: { consent: { acknowledged: true, purpose: 'general' } } },
    });

    await expect(
      handlers['desktop.media.speech.run']({
        jobType: 'speech.synthesize',
        refId: 'voice-b',
        payload: { ...input, voiceId: queuedPayload.voiceId },
        consent: { acknowledged: true, purpose: 'general' },
      }),
    ).resolves.toMatchObject({ ok: false, error: 'CONSENT_DENIED' });
    expect(db.jobDispatch.get('job-2')).toBeUndefined();
  });

  it('imports a verified WAV reference without writing the shared library catalog', async () => {
    const addAsset = vi.fn(async () => ({ ok: true as const }));
    const library: AssetLibraryPort = {
      addAsset,
      removeEntry: async () => ({ removed: false }),
      removeInternalAsset: async () => ({ removed: false }),
      removeInternalEntries: async () => undefined,
    };
    const { db, handlers } = setup(library);
    const bytes = new Uint8Array(44);
    bytes.set([82, 73, 70, 70], 0);
    bytes.set([87, 65, 86, 69], 8);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = `joylib-${sha256}`;
    const input = {
      id,
      kind: 'audio',
      displayName: 'Reference.wav',
      sha256,
      bytes: bytes.length,
      descriptor: { mimeType: 'audio/wav' },
      original: bytes,
    };
    expect(await handlers['desktop.media.asset.store-speech-reference'](input)).toMatchObject({
      ok: true,
      data: { id },
    });
    expect(readFileSync(db.localAssets.storedPath(id)!)).toEqual(Buffer.from(bytes));
    expect(addAsset).not.toHaveBeenCalled();
    const changed = new Uint8Array(bytes);
    changed[changed.length - 1] = 1;
    expect(
      await handlers['desktop.media.asset.store-speech-reference']({ ...input, original: changed }),
    ).toMatchObject({ ok: false });
    expect(addAsset).not.toHaveBeenCalled();
    writeFileSync(db.localAssets.storedPath(id)!, changed);
    expect(await handlers['desktop.media.asset.store-speech-reference'](input)).toMatchObject({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(addAsset).not.toHaveBeenCalled();
  });

  it('refuses a content-addressed reference when its registered checksum does not match the selected ID', async () => {
    const { db, handlers } = setup();
    const bytes = new Uint8Array([1, 2, 3]);
    const id = `joylib-${'a'.repeat(64)}`;
    handlers['desktop.media.asset.register']({
      id,
      kind: 'audio',
      displayName: 'Reference',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    });
    await handlers['desktop.media.asset.upload-original']({ assetId: id, bytes });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.synthesize', 'speech.model.chatterbox-en'],
      lastHelloAt: 'T0',
    });
    await expect(
      handlers['desktop.media.speech.run']({
        jobType: 'speech.synthesize',
        refId: id,
        payload: { schemaVersion: 1, language: 'en-US', modelId: 'chatterbox-en', text: 'Hello' },
        consent: { acknowledged: true, purpose: 'general' },
      }),
    ).resolves.toMatchObject({ ok: false, error: 'SOURCE_UNAVAILABLE' });
    expect(db.jobDispatch.get('job-1')).toBeUndefined();
  });

  it('denies Persian synthesis without reference voice rights consent', async () => {
    const { db, handlers } = setup();
    const bytes = new Uint8Array([1, 2, 3]);
    handlers['desktop.media.asset.register']({
      id: 'fa-voice',
      kind: 'audio',
      displayName: 'Voice reference',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.byteLength,
    });
    await handlers['desktop.media.asset.upload-original']({ assetId: 'fa-voice', bytes });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.synthesize', 'speech.model.chatterbox-fa'],
      lastHelloAt: 'T0',
    });
    await expect(
      handlers['desktop.media.speech.run']({
        jobType: 'speech.synthesize',
        refId: 'fa-voice',
        payload: {
          schemaVersion: 1,
          language: 'fa-IR',
          modelId: 'chatterbox-fa',
          text: 'سلام',
          purpose: 'personal-noncommercial',
        },
      }),
    ).resolves.toMatchObject({ ok: false, error: 'CONSENT_DENIED' });
    expect(db.jobDispatch.get('job-1')).toBeUndefined();
  });

  it('rejects Persian synthesis when acknowledged consent has a different purpose', async () => {
    const { db, handlers } = setup();
    const bytes = new Uint8Array([1, 2, 3]);
    handlers['desktop.media.asset.register']({
      id: 'fa-purpose-reference',
      kind: 'audio',
      displayName: 'Voice reference',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.byteLength,
    });
    await handlers['desktop.media.asset.upload-original']({
      assetId: 'fa-purpose-reference',
      bytes,
    });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.synthesize', 'speech.model.chatterbox-fa'],
      lastHelloAt: 'T0',
    });
    await expect(
      handlers['desktop.media.speech.run']({
        jobType: 'speech.synthesize',
        refId: 'fa-purpose-reference',
        payload: {
          schemaVersion: 1,
          language: 'fa-IR',
          modelId: 'chatterbox-fa',
          text: '\u0633\u0644\u0627\u0645',
          purpose: 'personal-noncommercial',
        },
        consent: { acknowledged: true, purpose: 'general' },
      }),
    ).resolves.toMatchObject({ ok: false, error: 'CONSENT_DENIED' });
    expect(db.jobDispatch.get('job-1')).toBeUndefined();
  });

  it('preserves explicitly acknowledged Persian non-commercial worker purpose', async () => {
    const { db, handlers } = setup();
    const bytes = new Uint8Array([1, 2, 3]);
    handlers['desktop.media.asset.register']({
      id: 'fa-voice',
      kind: 'audio',
      displayName: 'Voice reference',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.byteLength,
    });
    await handlers['desktop.media.asset.upload-original']({ assetId: 'fa-voice', bytes });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.synthesize', 'speech.model.chatterbox-fa'],
      lastHelloAt: 'T0',
    });
    await expect(
      handlers['desktop.media.speech.run']({
        jobType: 'speech.synthesize',
        refId: 'fa-voice',
        payload: {
          schemaVersion: 1,
          language: 'fa-IR',
          modelId: 'chatterbox-fa',
          text: 'سلام',
          purpose: 'personal-noncommercial',
        },
        consent: { acknowledged: true, purpose: 'personal-noncommercial' },
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(JSON.parse(db.jobDispatch.get('job-1')!.payloadJson!)).toMatchObject({
      purpose: 'personal-noncommercial',
      worker: { consent: { acknowledged: true, purpose: 'personal-noncommercial' } },
    });
  });

  it('allows safe local Chatterbox preset voiceId slugs without a sourceAsset and fails closed on invalid or spoofed voiceIds', async () => {
    const consentManager = createVoiceConsentManager();
    const { db, orchestrator, handlers } = setup(undefined, undefined, {
      voiceConsent: consentManager,
    });
    const bytes = new Uint8Array([1, 2, 3]);
    handlers['desktop.media.asset.register']({
      id: 'fa-voice',
      kind: 'audio',
      displayName: 'Voice reference',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.byteLength,
    });
    await handlers['desktop.media.asset.upload-original']({ assetId: 'fa-voice', bytes });
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: [
        'speech.synthesize',
        'speech.model.chatterbox-fa',
        'speech.model.chatterbox-en',
      ],
      lastHelloAt: 'T0',
    });

    // Valid Persian preset without sourceAsset uses BUILTIN_SPEECH_OUTPUT_REF_ID ('speech-output')
    const faPreset = await handlers['desktop.media.speech.run']({
      jobType: 'speech.synthesize',
      payload: {
        schemaVersion: 1,
        language: 'fa-IR',
        modelId: 'chatterbox-fa',
        text: 'سلام',
        voiceId: 'hadi-persian',
      },
      consent: { acknowledged: true, purpose: 'general' },
    });
    expect(faPreset).toMatchObject({ ok: true, data: { jobId: 'job-1' } });
    expect(db.jobDispatch.get('job-1')?.refId).toBe('speech-output');
    expect(JSON.parse(db.jobDispatch.get('job-1')!.payloadJson!)).toMatchObject({
      modelId: 'chatterbox-fa',
      voiceId: 'hadi-persian',
      purpose: 'general',
      worker: { consent: { acknowledged: true, purpose: 'general' } },
    });
    expect(consentManager.getVoice('hadi-persian')).toBeUndefined();
    expect(orchestrator.lease('worker-1')).toMatchObject({
      refId: 'speech-output',
      payload: { modelId: 'chatterbox-fa', voiceId: 'hadi-persian' },
    });

    // Valid English preset without sourceAsset also routes through speech-output
    const enPreset = await handlers['desktop.media.speech.run']({
      jobType: 'speech.synthesize',
      payload: {
        schemaVersion: 1,
        language: 'en-US',
        modelId: 'chatterbox-en',
        text: 'Hello preset',
        voiceId: 'hadi-english',
      },
      consent: { acknowledged: true, purpose: 'general' },
    });
    expect(enPreset).toMatchObject({ ok: true, data: { jobId: 'job-2' } });
    expect(db.jobDispatch.get('job-2')?.refId).toBe('speech-output');
    expect(JSON.parse(db.jobDispatch.get('job-2')!.payloadJson!)).toMatchObject({
      modelId: 'chatterbox-en',
      voiceId: 'hadi-english',
    });

    // Missing both sourceAsset and preset voiceId still fails SOURCE_UNAVAILABLE for chatterbox-fa
    await expect(
      handlers['desktop.media.speech.run']({
        jobType: 'speech.synthesize',
        payload: {
          schemaVersion: 1,
          language: 'fa-IR',
          modelId: 'chatterbox-fa',
          text: 'سلام',
        },
        consent: { acknowledged: true, purpose: 'general' },
      }),
    ).resolves.toMatchObject({ ok: false, error: 'SOURCE_UNAVAILABLE' });

    // Invalid / traversal / malformed preset slugs fail closed
    for (const badVoiceId of [
      '../escape',
      '..',
      'Hadi-Persian',
      'hadi_persian',
      '-leading',
      'a'.repeat(65),
    ]) {
      await expect(
        handlers['desktop.media.speech.run']({
          jobType: 'speech.synthesize',
          payload: {
            schemaVersion: 1,
            language: 'fa-IR',
            modelId: 'chatterbox-fa',
            text: 'سلام',
            voiceId: badVoiceId,
          },
          consent: { acknowledged: true, purpose: 'general' },
        }),
      ).resolves.toMatchObject({ ok: false, error: 'Invalid media request' });
    }

    // Combining sourceAsset with even a valid preset voiceId slug stays strictly forbidden
    await expect(
      handlers['desktop.media.speech.run']({
        jobType: 'speech.synthesize',
        refId: 'fa-voice',
        payload: {
          schemaVersion: 1,
          language: 'fa-IR',
          modelId: 'chatterbox-fa',
          text: 'سلام',
          voiceId: 'hadi-persian',
        },
        consent: { acknowledged: true, purpose: 'general' },
      }),
    ).resolves.toMatchObject({ ok: false, error: 'CONSENT_DENIED' });
    expect(db.jobDispatch.get('job-3')).toBeUndefined();
  });

  it('returns the CANCELED code when a queued speech job is canceled', async () => {
    const { db, handlers } = setup();
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.synthesize', 'speech.model.kokoro-82m'],
      lastHelloAt: 'T0',
    });
    const run = await handlers['desktop.media.speech.run']({
      jobType: 'speech.synthesize',
      payload: { schemaVersion: 1, language: 'en-US', modelId: 'kokoro-82m', text: 'Hello' },
      consent: { acknowledged: true, purpose: 'general' },
    });
    const jobId = (run.data as { jobId: string }).jobId;
    expect(handlers['desktop.media.job.cancel']({ jobId })).toMatchObject({
      data: { status: 'cancelled', error: 'CANCELED' },
    });
  });

  it('queues built-in synthesis with the desktop-owned output reference and validated consent', async () => {
    const { db, orchestrator, handlers } = setup();
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.synthesize', 'speech.model.kokoro-82m'],
      lastHelloAt: 'T0',
    });
    const result = await handlers['desktop.media.speech.run']({
      jobType: 'speech.synthesize',
      payload: { schemaVersion: 1, language: 'en-US', modelId: 'kokoro-82m', text: 'Hello' },
      consent: { acknowledged: true, purpose: 'general' },
    });
    expect(result).toMatchObject({ ok: true, data: { jobId: 'job-1' } });
    expect(db.jobDispatch.get('job-1')?.refId).toBe('speech-output');
    expect(JSON.parse(db.jobDispatch.get('job-1')!.payloadJson!)).toMatchObject({
      worker: { consent: { acknowledged: true, purpose: 'general' } },
    });
    expect(orchestrator.lease('worker-1')).toMatchObject({
      refId: 'speech-output',
      payload: { worker: { consent: { acknowledged: true, purpose: 'general' } } },
    });
  });

  it('rejects a Kokoro synthesis request with a reference before queueing it', async () => {
    const { db, handlers } = setup();
    db.jobDispatch.savePresence({
      workerId: 'worker-1',
      capabilities: ['speech.synthesize', 'speech.model.kokoro-82m'],
      lastHelloAt: 'T0',
    });

    await expect(
      handlers['desktop.media.speech.run']({
        jobType: 'speech.synthesize',
        refId: 'reference-audio',
        payload: { schemaVersion: 1, language: 'en-US', modelId: 'kokoro-82m', text: 'Hello' },
        consent: { acknowledged: true, purpose: 'general' },
      }),
    ).resolves.toMatchObject({ ok: false, error: 'KOKORO_REFERENCE_UNSUPPORTED' });
    expect(db.jobDispatch.get('job-1')).toBeUndefined();
  });

  it('connects localhost through 127.0.0.1 while preserving the Host header and saved model provenance', async () => {
    const server = await listenWhisperServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ words: [{ word: 'hello', start: 0.1, end: 0.4 }] }));
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      let host: string | undefined;
      server.once('request', (request) => {
        host = request.headers.host;
      });
      const { handlers } = setup(undefined, {
        endpoint: `http://localhost:${address.port}/v1`,
        modelId: 'whisper-large-v3',
      });

      await expect(
        handlers['desktop.media.speech.transcribe']({
          language: 'en-US',
          media: new Uint8Array([1, 2, 3]),
          mediaType: 'audio/wav',
        }),
      ).resolves.toMatchObject({
        ok: true,
        data: {
          language: 'en-US',
          words: [{ text: 'hello', startUs: 100_000, endUs: 400_000 }],
          provenance: { modelId: 'whisper-large-v3' },
        },
      });
      expect(host).toBe(`localhost:${address.port}`);
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('uses valid top-level Whisper words once when segment words repeat them', async () => {
    const server = await listenWhisperServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          words: [{ word: 'hello', start: 0, end: 0.2 }],
          segments: [{ words: [{ word: 'hello', start: 0, end: 0.2 }] }],
        }),
      );
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing server address');
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      await expect(
        handlers['desktop.media.speech.transcribe'](validWhisperPayload()),
      ).resolves.toMatchObject({
        data: { words: [{ text: 'hello', startUs: 0, endUs: 200_000 }] },
      });
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('uses nested Whisper segment words when the top-level word list is empty', async () => {
    const server = await listenWhisperServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          words: [],
          segments: [{ words: [{ word: 'nested', start: 0, end: 0.3 }] }],
        }),
      );
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing server address');
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      await expect(
        handlers['desktop.media.speech.transcribe'](validWhisperPayload()),
      ).resolves.toMatchObject({
        data: { words: [{ text: 'nested', startUs: 0, endUs: 300_000 }] },
      });
    } finally {
      await closeWhisperServer(server);
    }
  });

  it.each([
    ['unset', undefined],
    ['IPv6 loopback', 'http://[::1]:1234/v1'],
    ['public host', 'https://speech.example/v1'],
    ['localhost subdomain that resolves to loopback', 'http://whisper.localhost:1234/v1'],
    ['other name', 'http://speech.example:1234/v1'],
  ])('refuses %s without making a request', async (_label, endpoint) => {
    const server = await listenWhisperServer((_request, response) => response.end('{}'));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      let requestCount = 0;
      server.on('request', () => requestCount++);
      const { handlers } = setup(undefined, {
        ...(endpoint === undefined ? {} : { endpoint }),
      });
      await expect(
        handlers['desktop.media.speech.transcribe'](validWhisperPayload()),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
      expect(requestCount).toBe(0);
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('treats a redirect response as an error', async () => {
    const server = await listenWhisperServer((_request, response) => {
      response.writeHead(302, { location: '/other' }).end();
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      await expect(
        handlers['desktop.media.speech.transcribe'](validWhisperPayload()),
      ).rejects.toMatchObject({
        message: 'The local Whisper server could not process the media.',
      });
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('refuses oversized media before making a request', async () => {
    const server = await listenWhisperServer((_request, response) => response.end('{}'));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      let requestCount = 0;
      server.on('request', () => requestCount++);
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      await expect(
        handlers['desktop.media.speech.transcribe']({
          ...validWhisperPayload(),
          media: new Uint8Array(200 * 1024 * 1024 + 1),
        }),
      ).rejects.toMatchObject({ message: 'Local Whisper media exceeds the 200 MB limit.' });
      expect(requestCount).toBe(0);
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('refuses non-audio and non-video media types before making a request', async () => {
    const server = await listenWhisperServer((_request, response) => response.end('{}'));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      let requestCount = 0;
      server.on('request', () => requestCount++);
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      await expect(
        handlers['desktop.media.speech.transcribe']({
          ...validWhisperPayload(),
          mediaType: 'image/png',
        }),
      ).rejects.toMatchObject({ message: 'Local Whisper only accepts audio or video media.' });
      expect(requestCount).toBe(0);
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('cuts off a streamed response after 64 MB', async () => {
    let closed = false;
    let resolveClosed!: () => void;
    const peerClosed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const server = await listenWhisperServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.flushHeaders();
      let sent = 0;
      const chunk = Buffer.alloc(1024 * 1024, 0x20);
      const interval = setInterval(() => {
        sent++;
        response.write(chunk);
      }, 2);
      response.on('close', () => {
        clearInterval(interval);
        closed = !response.writableEnded;
        if (closed) resolveClosed();
      });
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      await expect(
        handlers['desktop.media.speech.transcribe'](validWhisperPayload()),
      ).rejects.toMatchObject({
        message: 'The local Whisper server response exceeds the 64 MB limit.',
      });
      await peerClosed;
      expect(closed).toBe(true);
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('rejects a response whose Content-Length exceeds 64 MB', async () => {
    let closed = false;
    const server = await listenWhisperServer((_request, response) => {
      response.on('close', () => {
        closed = !response.writableEnded;
      });
      response.writeHead(200, { 'content-length': String(64 * 1024 * 1024 + 1) }).flushHeaders();
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      await expect(
        handlers['desktop.media.speech.transcribe'](validWhisperPayload()),
      ).rejects.toMatchObject({
        message: 'The local Whisper server response exceeds the 64 MB limit.',
      });
      await vi.waitFor(() => expect(closed).toBe(true));
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('returns the fixed unavailable message when the request deadline expires', async () => {
    const server = await listenWhisperServer(() => undefined);
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      const receivedRequest = new Promise<void>((resolve) =>
        server.once('request', () => resolve()),
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const result = handlers['desktop.media.speech.transcribe'](validWhisperPayload());
      const unavailable = expect(result).rejects.toMatchObject({
        message: 'The local Whisper server could not process the media.',
      });
      await receivedRequest;
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      await unavailable;
    } finally {
      vi.useRealTimers();
      await closeWhisperServer(server);
    }
  });

  it('drops words with a negative start and refuses replies with no valid words', async () => {
    const server = await listenWhisperServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          words: [
            { word: 'bad', start: -0.1, end: 0.2 },
            { word: 'good', start: 0, end: 0.2, probability: 1.2 },
          ],
        }),
      );
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      await expect(
        handlers['desktop.media.speech.transcribe'](validWhisperPayload()),
      ).resolves.toMatchObject({
        data: { words: [{ text: 'good', startUs: 0, endUs: 200_000 }] },
      });
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('refuses Whisper replies that do not include timed words', async () => {
    const server = await listenWhisperServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ text: 'hello' }));
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      await expect(
        handlers['desktop.media.speech.transcribe'](validWhisperPayload()),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('does not infer word boundaries from a segment-wide transcript interval', async () => {
    const server = await listenWhisperServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          text: 'می باشد و ادامه دارد',
          segments: [{ text: 'می باشد و ادامه دارد', start: 1.25, end: 8.5 }],
        }),
      );
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Missing test server address');
      const { handlers } = setup(undefined, { endpoint: `http://127.0.0.1:${address.port}/v1` });
      await expect(
        handlers['desktop.media.speech.transcribe'](validWhisperPayload()),
      ).rejects.toMatchObject({ message: 'The local Whisper reply has no timed words.' });
    } finally {
      await closeWhisperServer(server);
    }
  });

  it('validates catalog removal ids and passes valid ids through to the library', async () => {
    const removeEntry = vi.fn(async () => ({ removed: true }));
    const library: AssetLibraryPort = {
      addAsset: async () => ({ ok: true }),
      removeEntry,
      removeInternalAsset: async () => ({ removed: false }),
      removeInternalEntries: async () => undefined,
    };
    const binding = { directory: 'fixture-root', dev: 1n, ino: 2n, birthtimeNs: 3n };
    const witnesses = {
      beginRead: async () => {
        throw new Error('not used');
      },
      finishRead: async () => 'fixture-witness',
      resolve: (token: string) => (token === 'fixture-witness' ? binding : undefined),
      invalidate: () => undefined,
    };
    const { handlers } = setup(library, undefined, { assetLibraryWitnesses: witnesses });
    const id = `joylib-${'a'.repeat(64)}`;

    await expect(
      handlers['desktop.asset-library.remove-entry']({ id, witness: 'fixture-witness' }),
    ).resolves.toEqual({
      ok: true,
      data: { removed: true },
    });
    expect(removeEntry).toHaveBeenCalledWith(id, binding);
    await expect(
      handlers['desktop.asset-library.remove-entry']({ id: '../catalog.json' }),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/Invalid asset library entry id/),
    });
    expect(removeEntry).toHaveBeenCalledTimes(1);
    await expect(handlers['desktop.asset-library.remove-entry']({ id })).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/library.*identity/i),
    });
    await expect(
      handlers['desktop.asset-library.remove-entry']({ id, witness: ' ' }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      handlers['desktop.asset-library.remove-entry']({ id, expectedRoot: 'fixture-root' }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      handlers['desktop.asset-library.remove-entry']({ id, witness: 'fixture-root' }),
    ).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/folder changed/i) });
    expect(removeEntry).toHaveBeenCalledTimes(1);
  });

  it('returns a fixed safe message and logs unexpected catalog removal errors', async () => {
    const error = new Error('EACCES: C:\\private\\catalog.json.lock');
    const removeEntry = vi.fn(async () => {
      throw error;
    });
    const library: AssetLibraryPort = {
      addAsset: async () => ({ ok: true }),
      removeEntry,
      removeInternalAsset: async () => ({ removed: false }),
      removeInternalEntries: async () => undefined,
    };
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const binding = { directory: 'fixture-root', dev: 1n, ino: 2n, birthtimeNs: 3n };
    const { handlers } = setup(library, undefined, {
      assetLibraryWitnesses: {
        beginRead: async () => {
          throw new Error('not used');
        },
        finishRead: async () => 'fixture-witness',
        resolve: () => binding,
        invalidate: () => undefined,
      },
    });

    await expect(
      handlers['desktop.asset-library.remove-entry']({
        id: `joylib-${'d'.repeat(64)}`,
        witness: 'fixture-witness',
      }),
    ).resolves.toEqual({ ok: false, error: 'Catalog removal failed' });
    expect(log).toHaveBeenCalledWith('Catalog removal failed', error);
  });

  it('reports a changed library root from the store without retrying the removal', async () => {
    const removeEntry = vi.fn(async () => {
      throw new Error('The asset library folder changed. Refresh and try again.');
    });
    const library: AssetLibraryPort = {
      addAsset: async () => ({ ok: true }),
      removeEntry,
      removeInternalAsset: async () => ({ removed: false }),
      removeInternalEntries: async () => undefined,
    };
    const binding = { directory: 'fixture-root', dev: 1n, ino: 2n, birthtimeNs: 3n };
    const { handlers } = setup(library, undefined, {
      assetLibraryWitnesses: {
        beginRead: async () => {
          throw new Error('not used');
        },
        finishRead: async () => 'fixture-witness',
        resolve: () => binding,
        invalidate: () => undefined,
      },
    });
    const id = `joylib-${'a'.repeat(64)}`;
    await expect(
      handlers['desktop.asset-library.remove-entry']({ id, witness: 'fixture-witness' }),
    ).resolves.toEqual({
      ok: false,
      error: 'The asset library folder changed. Refresh and try again.',
    });
    expect(removeEntry).toHaveBeenCalledOnce();
    expect(removeEntry).toHaveBeenCalledWith(id, binding);
  });

  it('refuses a render before the Worker has reported the capability', () => {
    const { handlers } = setup();
    const result = handlers['desktop.media.render.enqueue']({
      refId: 'ref-1',
      payload: { timeline: [] },
    });
    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining('Worker has not reported its capabilities'),
    });
  });

  it('queues a render once the Worker has reported it, and reports its status', () => {
    const { orchestrator, handlers } = setup();
    orchestrator.hello('w-1', ['render.export']);
    const queued = handlers['desktop.media.render.enqueue']({
      refId: 'ref-1',
      payload: { timeline: [] },
    });
    expect(queued).toEqual({ ok: true, data: { jobId: 'job-1' } });
    const status = handlers['desktop.media.job.status']({ jobId: 'job-1' });
    expect(status).toMatchObject({ ok: true, data: { id: 'job-1', status: 'queued' } });
  });

  it('never returns a lease token, a worker id or a path in job status', () => {
    const { orchestrator, handlers } = setup();
    orchestrator.hello('w-1', ['render.export']);
    handlers['desktop.media.render.enqueue']({ refId: 'ref-1', payload: {} });
    const serialized = JSON.stringify(handlers['desktop.media.job.status']({ jobId: 'job-1' }));
    expect(serialized).not.toContain('lease-token');
    expect(serialized).not.toContain('w-1');
    expect(serialized).not.toContain('path');
  });

  it('returns only validated synthesis timing metadata on a completed speech job', () => {
    const { db, handlers } = setup();
    db.jobDispatch.insert({
      id: 'speech-done',
      kind: 'speech.synthesize',
      jobType: 'speech.synthesize',
      refId: 'speech-output',
      status: 'done',
      createdAt: 'T0',
      updatedAt: 'T1',
      error: undefined,
      progress: 100,
      attempts: 1,
      workerId: 'private-worker',
      leaseToken: undefined,
      leaseExpiresAt: undefined,
      cancelRequested: false,
      derivative: undefined,
      resultJson: JSON.stringify({
        speech: { durationUs: 800_000, timingSource: 'unavailable', words: [] },
      }),
    });
    db.jobDispatch.save({ ...db.jobDispatch.get('speech-done')!, status: 'done' });
    expect(handlers['desktop.media.job.status']({ jobId: 'speech-done' })).toMatchObject({
      data: { speech: { durationUs: 800_000, timingSource: 'unavailable', words: [] } },
    });
    db.jobDispatch.save({
      ...db.jobDispatch.get('speech-done')!,
      resultJson: JSON.stringify({
        speech: { durationUs: -1, timingSource: 'unavailable', words: [] },
      }),
    });
    expect(handlers['desktop.media.job.status']({ jobId: 'speech-done' })).not.toHaveProperty(
      'data.speech',
    );
  });

  it('cancels a queued job, and reports the result', () => {
    const { orchestrator, handlers } = setup();
    orchestrator.hello('w-1', ['render.export']);
    handlers['desktop.media.render.enqueue']({ refId: 'ref-1', payload: {} });
    const cancelled = handlers['desktop.media.job.cancel']({ jobId: 'job-1' });
    expect(cancelled).toMatchObject({ ok: true, data: { id: 'job-1', status: 'cancelled' } });
  });

  it('refuses an unknown job and an invalid job id', () => {
    const { handlers } = setup();
    expect(handlers['desktop.media.job.status']({ jobId: 'missing' })).toEqual({
      ok: false,
      error: 'Unknown job',
    });
    expect(handlers['desktop.media.job.status']({ jobId: '../escape' })).toEqual({
      ok: false,
      error: 'Invalid job id',
    });
  });

  it('refuses a render request with no reference or with a non-object payload', () => {
    const { orchestrator, handlers } = setup();
    orchestrator.hello('w-1', ['render.export']);
    expect(handlers['desktop.media.render.enqueue']({ payload: {} })).toEqual({
      ok: false,
      error: 'Invalid media request',
    });
    expect(handlers['desktop.media.render.enqueue']({ refId: 'ref-1', payload: [] })).toEqual({
      ok: false,
      error: 'Invalid media request',
    });
  });

  it('lists workers: none before a hello, then the reporting Worker', () => {
    const { orchestrator, handlers } = setup();
    expect(handlers['desktop.media.workers.list']({})).toEqual({ ok: true, data: [] });
    orchestrator.hello('w-1', ['render.export', 'audio.ml-denoise']);
    const listed = handlers['desktop.media.workers.list']({}) as {
      data: { workerId: string; capabilities: string[]; lastHelloAt: string }[];
    };
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toMatchObject({
      workerId: 'w-1',
      lastHelloAt: '2026-11-23T00:00:00.000Z',
    });
    expect([...listed.data[0]!.capabilities].sort()).toEqual(['audio.ml-denoise', 'render.export']);
  });

  it('refuses denoise, because the orchestrator does not dispatch audio.ml-denoise yet', () => {
    const { orchestrator, handlers } = setup();
    orchestrator.hello('w-1', ['audio.ml-denoise']);
    expect(handlers['desktop.media.audio.denoise']({ refId: 'ref-1', payload: {} })).toMatchObject({
      ok: false,
      error: expect.stringContaining('not available'),
    });
  });

  it('refuses a QC run before the Worker has reported media.qc, then queues it once it has', () => {
    const { orchestrator, handlers } = setup();
    expect(handlers['desktop.media.qc.run']({ refId: 'asset-1', payload: {} })).toEqual({
      ok: false,
      error: expect.stringContaining('Worker has not reported its capabilities'),
    });
    orchestrator.hello('w-1', ['media.qc']);
    expect(handlers['desktop.media.qc.run']({ refId: 'asset-1', payload: {} })).toEqual({
      ok: true,
      data: { jobId: 'job-1' },
    });
    expect(handlers['desktop.media.job.status']({ jobId: 'job-1' })).toMatchObject({
      ok: true,
      data: { id: 'job-1', jobType: 'media.qc', status: 'queued' },
    });
    expect(handlers['desktop.media.qc.run']({ payload: {} })).toEqual({
      ok: false,
      error: 'Invalid media request',
    });
  });

  it('runs picture and video masks through desktop.media.mask.run and rejects anything else', () => {
    const { orchestrator, handlers } = setup();
    const run = handlers['desktop.media.mask.run'];
    expect(run({ refId: 'asset-1', jobType: 'mask.image', payload: {} })).toEqual({
      ok: false,
      error: expect.stringContaining('Worker has not reported its capabilities'),
    });
    orchestrator.hello('w-1', ['mask.image', 'mask.video']);
    expect(run({ refId: 'asset-1', jobType: 'media.qc', payload: {} })).toEqual({
      ok: false,
      error: 'Invalid mask job type',
    });
    expect(run({ refId: 'asset-1', payload: {} })).toEqual({
      ok: false,
      error: 'Invalid mask job type',
    });
    expect(run({ jobType: 'mask.image', payload: {} })).toEqual({
      ok: false,
      error: 'Invalid media request',
    });
    expect(run({ refId: 'asset-1', jobType: 'mask.video', payload: { mode: 'subject' } })).toEqual({
      ok: true,
      data: { jobId: 'job-1' },
    });
    expect(handlers['desktop.media.job.status']({ jobId: 'job-1' })).toMatchObject({
      ok: true,
      data: { id: 'job-1', jobType: 'mask.video', status: 'queued' },
    });
  });

  it('returns the QC report in job status once the job is done, and nothing for a queued one', () => {
    const { db, orchestrator, handlers } = setup();
    orchestrator.hello('w-1', ['media.qc']);
    handlers['desktop.media.qc.run']({ refId: 'asset-1', payload: {} });
    expect(handlers['desktop.media.job.status']({ jobId: 'job-1' })).not.toHaveProperty(
      'data.report',
    );
    const queued = db.jobDispatch.get('job-1');
    if (queued === undefined) throw new Error('job-1 was not stored');
    const report = { version: 1, reportId: 'qc-report-job-1', findings: [] };
    db.jobDispatch.save({
      ...queued,
      status: 'done',
      resultJson: JSON.stringify({ kind: 'media.qc', assetId: 'asset-1', report }),
    });
    expect(handlers['desktop.media.job.status']({ jobId: 'job-1' })).toMatchObject({
      ok: true,
      data: { id: 'job-1', status: 'done', report },
    });
  });

  it('returns a finished derivative as bytes, after checking its checksum, and never its path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-media-channel-'));
    try {
      const bytes = Buffer.from('thumbnail-bytes');
      const path = join(dir, 'job-d-thumb.jpg');
      writeFileSync(path, bytes);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const { db, handlers } = setup();
      const job: DispatchJob = {
        id: 'job-d',
        kind: 'derivative:thumbnail',
        jobType: 'asset.thumbnail',
        refId: 'ref-1',
        status: 'done',
        createdAt: 'T0',
        updatedAt: 'T0',
        error: undefined,
        progress: 1,
        attempts: 1,
        workerId: 'w-1',
        leaseToken: undefined,
        leaseExpiresAt: undefined,
        cancelRequested: false,
        derivative: { sha256, bytes: bytes.length, mimeType: 'image/jpeg', path },
        resultJson: undefined,
      };
      db.jobDispatch.insert(job);

      const result = await handlers['desktop.media.derivative.bytes']({ jobId: 'job-d' });
      expect(result).toMatchObject({
        ok: true,
        data: { mimeType: 'image/jpeg', sha256 },
      });
      expect(JSON.stringify(result)).not.toContain(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a derivative whose bytes no longer match the recorded checksum', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-media-channel-'));
    try {
      const path = join(dir, 'job-bad-thumb.jpg');
      writeFileSync(path, Buffer.from('tampered'));
      const { db, handlers } = setup();
      const job: DispatchJob = {
        id: 'job-bad',
        kind: 'derivative:thumbnail',
        jobType: 'asset.thumbnail',
        refId: 'ref-1',
        status: 'done',
        createdAt: 'T0',
        updatedAt: 'T0',
        error: undefined,
        progress: 1,
        attempts: 1,
        workerId: 'w-1',
        leaseToken: undefined,
        leaseExpiresAt: undefined,
        cancelRequested: false,
        derivative: { sha256: 'a'.repeat(64), bytes: 8, mimeType: 'image/jpeg', path },
        resultJson: undefined,
      };
      db.jobDispatch.insert(job);
      const result = await handlers['desktop.media.derivative.bytes']({ jobId: 'job-bad' });
      expect(result).toEqual({ ok: false, error: 'Derivative failed its checksum' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a derivative file that is missing, without throwing', async () => {
    const { db, handlers } = setup();
    const job: DispatchJob = {
      id: 'job-missing',
      kind: 'derivative:thumbnail',
      jobType: 'asset.thumbnail',
      refId: 'ref-1',
      status: 'done',
      createdAt: 'T0',
      updatedAt: 'T0',
      error: undefined,
      progress: 1,
      attempts: 1,
      workerId: 'w-1',
      leaseToken: undefined,
      leaseExpiresAt: undefined,
      cancelRequested: false,
      derivative: {
        sha256: 'a'.repeat(64),
        bytes: 3,
        mimeType: 'image/jpeg',
        path: join(tmpdir(), 'joy-media-channel-no-such-file.jpg'),
      },
      resultJson: undefined,
    };
    db.jobDispatch.insert(job);
    const result = await handlers['desktop.media.derivative.bytes']({ jobId: 'job-missing' });
    expect(result).toEqual({ ok: false, error: 'Derivative file is not available' });
  });

  it('does not expose a transcription derivative before job completion', async () => {
    const { db, handlers } = setup();
    const job = {
      ...finishedDerivativeJob('unfinished-transcript', 'unused', 3, 'a'.repeat(64)),
      jobType: 'speech.transcribe',
      status: 'running',
    } as DispatchJob;
    db.jobDispatch.insert(job);
    for (const channel of [
      'desktop.media.derivative.bytes',
      'desktop.media.derivative.transfer.begin',
    ] as const) {
      expect(await handlers[channel]({ jobId: job.id })).toEqual({
        ok: false,
        error: 'No derivative for this job',
      });
    }
  });

  it('saves only the verified completed MP4 to the native picker destination', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-native-export-'));
    const bytes = Buffer.from('exact verified MP4 bytes');
    const source = join(dir, 'source.mp4');
    const target = join(dir, 'chosen-name.mp4');
    writeFileSync(source, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const chooseExportDestination = vi
      .fn<() => Promise<string | undefined>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(target);
    const { db, handlers } = setup(undefined, undefined, { chooseExportDestination });
    try {
      const job = finishedDerivativeJob('job-save', source, bytes.length, sha256);
      db.jobDispatch.insert(job);
      db.jobDispatch.save(job);
      const save = handlers['desktop.media.render.save-verified'];
      const request = { jobId: 'job-save', filename: 'suggested.mp4', sha256 };
      expect(await save({ ...request, path: target })).toMatchObject({ ok: false });
      expect(await save({ ...request, sha256: '0'.repeat(64) })).toMatchObject({ ok: false });
      expect(chooseExportDestination).not.toHaveBeenCalled();
      expect(await save(request)).toEqual({ ok: true, data: { kind: 'cancelled' } });
      expect(existsSync(target)).toBe(false);
      expect(await save(request)).toEqual({ ok: true, data: { kind: 'saved' } });
      expect(chooseExportDestination).toHaveBeenLastCalledWith('suggested.mp4');
      expect(readFileSync(target)).toEqual(bytes);
      expect(await save(request)).toMatchObject({
        ok: false,
        error: expect.stringContaining('already exists'),
      });
      expect(readFileSync(target)).toEqual(bytes);
      expect(readdirSync(dir).sort()).toEqual(['chosen-name.mp4', 'source.mp4']);
      const damaged = join(dir, 'damaged.mp4');
      chooseExportDestination.mockResolvedValueOnce(damaged);
      writeFileSync(source, Buffer.alloc(bytes.length));
      expect(await save(request)).toMatchObject({ ok: false });
      expect(existsSync(damaged)).toBe(false);
      expect(readdirSync(dir).sort()).toEqual(['chosen-name.mp4', 'source.mp4']);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires the trusted render receipt even when saving a matching cached MP4', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-native-cached-export-'));
    const bytes = readFileSync(
      new URL('../../../../packages/test-fixtures/media/video.mp4', import.meta.url),
    );
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const target = join(dir, 'cached.mp4');
    const cacheAssetId = 'export-cache-11111111-2222-4333-a444-555555555555';
    const chooseExportDestination = vi.fn(async () => target);
    const { db, handlers } = setup(undefined, undefined, { chooseExportDestination });
    try {
      const save = handlers['desktop.media.render.save-verified'];
      const request = { jobId: 'cached-render', cacheAssetId, filename: 'suggested.mp4', sha256 };
      expect(chooseExportDestination).not.toHaveBeenCalled();
      expect(
        await handlers['desktop.media.asset.register']({
          id: cacheAssetId,
          kind: 'video',
          displayName: 'Verified export cache.mp4.stage',
          internal: true,
          sha256,
          bytes: bytes.length,
          descriptor: { mimeType: 'video/mp4' },
        }),
      ).toMatchObject({ ok: true });
      expect(
        await handlers['desktop.media.asset.upload-original']({ assetId: cacheAssetId, bytes }),
      ).toMatchObject({ ok: true });
      expect(await save(request)).toMatchObject({
        ok: false,
        error: expect.stringContaining('receipt'),
      });
      expect(chooseExportDestination).not.toHaveBeenCalled();
      const job = finishedDerivativeJob(
        request.jobId,
        join(dir, 'missing-derivative.mp4'),
        bytes.length,
        sha256,
      );
      db.jobDispatch.insert(job);
      db.jobDispatch.save({ ...job, derivative: { ...job.derivative!, sha256: 'a'.repeat(64) } });
      expect(await save({ ...request, sha256: 'a'.repeat(64) })).toMatchObject({
        ok: false,
        error: expect.stringContaining('does not match'),
      });
      expect(chooseExportDestination).not.toHaveBeenCalled();
      db.jobDispatch.save(job);
      expect(await save(request)).toEqual({ ok: true, data: { kind: 'saved' } });
      const stored = db.localAssets.get(cacheAssetId)?.storedPath;
      expect(stored).toBeDefined();
      expect(
        await handlers['desktop.media.asset.remove-internal']({ assetId: cacheAssetId }),
      ).toEqual({ ok: true, data: { removed: true } });
      expect(db.localAssets.get(cacheAssetId)).toBeUndefined();
      expect(existsSync(stored!)).toBe(false);
      expect(readFileSync(target)).toEqual(bytes);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('streams a derivative in bounded chunks and verifies its hash before finish', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-media-derivative-transfer-'));
    try {
      const source = Buffer.from('exact derivative bytes');
      const path = join(dir, 'export.mp4');
      writeFileSync(path, source);
      const sha256 = createHash('sha256').update(source).digest('hex');
      const { db, handlers } = setup();
      db.jobDispatch.insert(finishedDerivativeJob('job-stream', path, source.length, sha256));

      const begin = await handlers['desktop.media.derivative.transfer.begin']({
        jobId: 'job-stream',
      });
      expect(begin).toMatchObject({
        ok: true,
        data: { mimeType: 'video/mp4', sha256, size: source.length, chunkBytes: 4 * 1024 * 1024 },
      });
      const transferId = (begin.data as { transferId: string }).transferId;
      const chunk = await handlers['desktop.media.derivative.transfer.chunk']({
        transferId,
        offset: 0,
      });
      expect(chunk.ok).toBe(true);
      const chunkBytes = (chunk.data as { bytes: Uint8Array }).bytes;
      expect(Buffer.from(chunkBytes)).toEqual(source);
      expect(await handlers['desktop.media.derivative.transfer.finish']({ transferId })).toEqual({
        ok: true,
        data: { sha256, size: source.length },
      });
      expect(
        await handlers['desktop.media.derivative.transfer.chunk']({ transferId, offset: 0 }),
      ).toMatchObject({
        ok: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cancels an in-flight derivative read and releases its transfer state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-media-derivative-cancel-'));
    try {
      const source = Buffer.from('cancel me');
      const path = join(dir, 'export.mp4');
      writeFileSync(path, source);
      const readAborted = vi.fn();
      const { db, handlers } = setup(undefined, undefined, {
        readDerivativeRange: (_path, _start, _end, signal) =>
          new Promise<Uint8Array>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                readAborted();
                reject(new Error('read aborted'));
              },
              { once: true },
            );
          }),
      });
      const sha256 = createHash('sha256').update(source).digest('hex');
      db.jobDispatch.insert(finishedDerivativeJob('job-cancel', path, source.length, sha256));

      const begin = await handlers['desktop.media.derivative.transfer.begin']({
        jobId: 'job-cancel',
      });
      const transferId = (begin.data as { transferId: string }).transferId;
      const pendingChunk = handlers['desktop.media.derivative.transfer.chunk']({
        transferId,
        offset: 0,
      });
      await Promise.resolve();
      expect(await handlers['desktop.media.derivative.transfer.cancel']({ transferId })).toEqual({
        ok: true,
      });
      expect(await pendingChunk).toMatchObject({ ok: false });
      expect(readAborted).toHaveBeenCalledOnce();
      expect(
        await handlers['desktop.media.derivative.transfer.chunk']({ transferId, offset: 0 }),
      ).toMatchObject({
        ok: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an oversized derivative before reading any chunks', async () => {
    const rangeReader = vi.fn();
    const { db, handlers } = setup(undefined, undefined, {
      statDerivative: async () => ({ size: MAX_LOCAL_ORIGINAL_BYTES + 1 }),
      readDerivativeRange: rangeReader,
    });
    db.jobDispatch.insert(
      finishedDerivativeJob('job-oversized', 'virtual-oversized.mp4', 1, 'a'.repeat(64)),
    );

    const result = await handlers['desktop.media.derivative.transfer.begin']({
      jobId: 'job-oversized',
    });

    expect(result).toMatchObject({ ok: false });
    expect(rangeReader).not.toHaveBeenCalled();
  });

  it('reports not-yet-available for the channels whose local stores are not built', () => {
    const { handlers } = setup();
    for (const channel of ['desktop.media.preview.frame', 'desktop.media.audio.denoise'] as const) {
      const result = handlers[channel]({});
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('not available') });
    }
  });

  it('validates saved-folder duplicate identity and sanitizes the reply', async () => {
    const request = {
      version: 1,
      sourceProjectId: 'source',
      sourceRevision: 'r1',
      projectId: 'copy',
      requestKey: 'req',
      title: 'Copy',
      bundleSha256: 'a'.repeat(64),
    };
    const identity = {
      projectId: request.projectId,
      requestKey: request.requestKey,
      bundleSha256: request.bundleSha256,
    };
    const duplicate = vi.fn(async (): Promise<unknown> => ({
      kind: 'created',
      ...identity,
      revision: 'r2',
      replayed: false,
      privatePath: 'private',
    }));
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({ kind: 'pending' }),
        close: async () => ({ kind: 'closed' }),
        duplicate,
      },
    });
    const invoke = handlers['desktop.media.project.folder.duplicate'];
    try {
      expect(await invoke({ ...request, path: 'not-an-admitted-field' })).toMatchObject({
        ok: false,
      });
      expect(await invoke({ ...request, projectId: request.sourceProjectId })).toMatchObject({
        ok: false,
      });
      expect(duplicate).not.toHaveBeenCalled();
      expect(await invoke(request)).toEqual({
        ok: true,
        data: { version: 1, kind: 'created', ...identity, revision: 'r2', replayed: false },
      });
      expect(duplicate).toHaveBeenCalledExactlyOnceWith(request);
      duplicate.mockResolvedValueOnce({
        kind: 'created',
        ...identity,
        projectId: 'foreign',
        revision: 'r2',
        replayed: false,
      });
      expect(await invoke(request)).toEqual({
        ok: true,
        data: { version: 1, kind: 'pending', ...identity, code: 'DUPLICATE_UNCONFIRMED' },
      });
    } finally {
      db.close();
    }
  });

  it('passes only a pathless picker action to the native project chooser', async () => {
    const pickProjectDirectory = vi.fn(async () => ({ kind: 'cancelled' }));
    const { handlers, db } = setup(undefined, undefined, { pickProjectDirectory });
    try {
      const pick = handlers['desktop.media.project.folder.pick'];
      expect(await pick({ kind: 'open', path: 'C:/unapproved/project.joyproj' })).toMatchObject({
        ok: false,
      });
      expect(await pick({ kind: 'open' })).toEqual({ ok: true, data: { kind: 'cancelled' } });
      expect(pickProjectDirectory).toHaveBeenCalledExactlyOnceWith('open');
    } finally {
      db.close();
    }
  });

  it('validates folder create bindings and never accepts renderer paths', async () => {
    const create = vi.fn(async (): Promise<unknown> => ({
      kind: 'created',
      projectId: 'p1',
      revision: 'r1',
      replayed: false,
    }));
    const close = vi.fn(async () => ({ kind: 'closed' }));
    const { handlers, db } = setup(undefined, undefined, { folderProjects: { create, close } });
    const request = {
      version: 1 as const,
      projectId: 'p1',
      requestKey: 'request',
      expectedRevision: null,
      policyDigest: 'policy',
      operationDigest: 'operation',
      bundle: {
        timeline: { ...emptySpikeProject(), id: 'p1' },
        visual: { ...createLegacyAnimationFixture(), id: 'p1', title: 'New' },
        lookInstances: { id: 'p1', schemaVersion: 1, instances: {} },
      },
    };
    try {
      expect(
        await handlers['desktop.media.project.folder.create']({
          version: 1,
          title: 'New',
          request,
        }),
      ).toEqual({
        ok: true,
        data: { version: 1, kind: 'created', projectId: 'p1', revision: 'r1', replayed: false },
      });
      expect(
        await handlers['desktop.media.project.folder.create']({
          version: 1,
          title: 'New',
          request,
          root: 'C:\\foreign',
        }),
      ).toMatchObject({ ok: false });
      expect(
        await handlers['desktop.media.project.folder.create']({
          version: 1,
          title: 'New',
          request: {
            ...request,
            bundle: { ...request.bundle, visual: { ...request.bundle.visual, id: 'foreign' } },
          },
        }),
      ).toMatchObject({ ok: false });
      expect(create).toHaveBeenCalledOnce();
      create.mockResolvedValueOnce({
        kind: 'created',
        projectId: 'p1',
        revision: 'r1',
        replayed: true,
        cleanupWarning: true,
      });
      expect(
        await handlers['desktop.media.project.folder.create']({
          version: 1,
          title: 'New',
          request,
        }),
      ).toEqual({
        ok: true,
        data: {
          version: 1,
          kind: 'created',
          projectId: 'p1',
          revision: 'r1',
          replayed: true,
          cleanupWarning: true,
        },
      });
      create.mockResolvedValueOnce({ kind: 'error', code: 'changed', cleanupWarning: true });
      expect(
        await handlers['desktop.media.project.folder.create']({
          version: 1,
          title: 'New',
          request,
        }),
      ).toEqual({
        ok: true,
        data: { version: 1, kind: 'error', code: 'changed', cleanupWarning: true },
      });
      expect(
        await handlers['desktop.media.project.folder.close']({ version: 1, projectId: 'p1' }),
      ).toEqual({ ok: true, data: { version: 1, kind: 'closed', projectId: 'p1' } });
    } finally {
      db.close();
    }
  });

  it('validates proxy IPC scope and bounds worker replies', async () => {
    const proxy = vi.fn(async () => ({
      kind: 'ready',
      data: new Uint8Array(8 * 1024 * 1024 + 1),
      sourceSha256: 'b'.repeat(64),
      mimeType: 'video/mp4',
      path: 'secret',
    }));
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({ kind: 'pending' }),
        close: async () => ({ kind: 'closed' }),
        proxy,
      },
    });
    try {
      const invoke = handlers['desktop.media.project.folder.proxy'];
      const status = {
        version: 1,
        projectId: 'p1',
        action: 'status',
        revision: 'r1',
        jobId: 'a'.repeat(32),
      };
      expect(await invoke({ ...status, path: 'untrusted' })).toMatchObject({ ok: false });
      expect(await invoke({ ...status, jobId: '../unsafe' })).toMatchObject({ ok: false });
      expect(
        await invoke({
          version: 1,
          projectId: 'p1',
          action: 'start',
          revision: 'r1',
          assetId: '../unsafe',
          maxHeight: 360,
        }),
      ).toMatchObject({ ok: false });
      expect(proxy).not.toHaveBeenCalled();
      expect(await invoke(status)).toEqual({ ok: true, data: { kind: 'unavailable' } });
      proxy.mockResolvedValueOnce({
        kind: 'ready',
        data: new Uint8Array([1]),
        sourceSha256: 'b'.repeat(64),
        mimeType: 'video/mp4',
        path: 'secret',
      });
      expect(await invoke(status)).toEqual({
        ok: true,
        data: {
          kind: 'ready',
          data: new Uint8Array([1]),
          sourceSha256: 'b'.repeat(64),
          mimeType: 'video/mp4',
        },
      });
    } finally {
      db.close();
    }
  });

  it('returns a bounded versioned saved-folder media preview through the native port', async () => {
    const data = new Uint8Array([1, 2, 3]);
    const identity = {
      bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      mimeType: 'audio/wav',
    };
    const preview = vi.fn(
      async (_projectId: string, request: { assetId: string; mode: 'probe' | 'read' }) =>
        request.mode === 'probe'
          ? { kind: 'available', ...identity }
          : { kind: 'ready', ...identity, data },
    );
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({ kind: 'pending' }),
        close: async () => ({ kind: 'closed' }),
        preview,
        releasePreview: vi.fn(async () => ({ kind: 'released' })),
      },
    });
    const payload = { version: 1, projectId: 'p1', assetId: 'a1', mode: 'probe' };
    try {
      expect(await handlers['desktop.media.project.folder.preview'](payload)).toEqual({
        ok: true,
        data: { kind: 'available', ...identity },
      });
      expect(
        await handlers['desktop.media.project.folder.preview']({ ...payload, mode: 'read' }),
      ).toEqual({ ok: true, data: { kind: 'ready', ...identity, data } });
      expect(preview).toHaveBeenCalledWith('p1', { assetId: 'a1', mode: 'read' });
      expect(
        await handlers['desktop.media.project.folder.preview.release']({
          version: 1,
          projectId: 'p1',
          token: 'a'.repeat(48),
        }),
      ).toEqual({ ok: true, data: { kind: 'released' } });
    } finally {
      db.close();
    }
  });

  it('limits ProRes preview IPC to a saved identity and strips private paths', async () => {
    const token = 'a'.repeat(48),
      sha256 = 'b'.repeat(64);
    const openProresPreview = vi.fn(async () => ({
      kind: 'ready',
      token,
      sourceSha256: sha256,
      sha256: 'c'.repeat(64),
      bytes: 10,
      mimeType: 'video/webm',
      path: 'private',
    }));
    const releaseProresPreview = vi.fn(async () => undefined);
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({}),
        close: async () => ({}),
        openProresPreview,
        releaseProresPreview,
      },
    });
    try {
      const invoke = handlers['desktop.media.project.folder.prores-preview'];
      const request = {
        version: 1,
        action: 'open',
        projectId: 'p1',
        assetId: 'a1',
        revision: 'r1',
        sha256,
      };
      expect(await invoke({ ...request, path: 'private' })).toMatchObject({ ok: false });
      expect(openProresPreview).not.toHaveBeenCalled();
      expect(await invoke(request)).toEqual({
        ok: true,
        data: {
          kind: 'ready',
          token,
          sourceSha256: sha256,
          sha256: 'c'.repeat(64),
          bytes: 10,
          mimeType: 'video/webm',
        },
      });
      expect(await invoke({ version: 1, action: 'release', projectId: 'p1', token })).toEqual({
        ok: true,
        data: { kind: 'released' },
      });
      expect(releaseProresPreview).toHaveBeenCalledWith('p1', token);
    } finally {
      db.close();
    }
  });

  it('admits only the saved export identity and exposes only an opaque handle', async () => {
    const projectId = 'p1',
      assetId = 'asset',
      revision = 'r1',
      token = '1'.repeat(48);
    const identity = {
      projectId,
      assetId,
      revision,
      token,
      bytes: 3,
      sha256: 'b'.repeat(64),
      mimeType: 'audio/wav',
    };
    const openSavedOriginal = vi.fn(async () => ({
      kind: 'opened',
      ...identity,
      path: 'private-path',
    }));
    const releaseSavedOriginal = vi.fn(async () => undefined);
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({ kind: 'pending' }),
        close: async () => ({ kind: 'closed' }),
        openSavedOriginal,
        releaseSavedOriginal,
      },
    });
    try {
      const invoke = handlers['desktop.media.project.folder.export-original'];
      const request = { version: 1, action: 'open', projectId, assetId, revision };
      expect(await invoke({ ...request, path: '../private.wav' })).toMatchObject({ ok: false });
      expect(await invoke({ ...request, draft: { bytes: 3 } })).toMatchObject({ ok: false });
      expect(await invoke({ ...request, assetId: 'C:\\private.wav' })).toMatchObject({ ok: false });
      expect(openSavedOriginal).not.toHaveBeenCalled();
      expect(await invoke(request)).toEqual({ ok: true, data: { kind: 'opened', ...identity } });
      expect(openSavedOriginal).toHaveBeenCalledWith(projectId, { assetId, revision });
      openSavedOriginal.mockResolvedValueOnce({
        kind: 'opened',
        ...identity,
        revision: 'r2',
        path: 'private',
      });
      expect(await invoke(request)).toEqual({ ok: true, data: { kind: 'unavailable' } });
      expect(await invoke({ version: 1, action: 'release', projectId, token })).toEqual({
        ok: true,
        data: { kind: 'released' },
      });
      expect(releaseSavedOriginal).toHaveBeenCalledWith(projectId, token);
    } finally {
      db.close();
    }
  });

  it('validates and sanitizes a streamed recovery receipt without accepting paths', async () => {
    const begin = {
      action: 'begin',
      assetId: 'original',
      expectedRevision: 'r1',
      bytes: 17 * 1024 * 1024,
      sha256: '1'.repeat(64),
    };
    const token = 'a'.repeat(48);
    const restoreStream = vi.fn(async () => ({
      kind: 'begun',
      revision: 'r1',
      sha256: begin.sha256,
      bytes: begin.bytes,
      token,
      path: 'private-path',
    }));
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({ kind: 'pending' }),
        close: async () => ({ kind: 'closed' }),
        restoreStream,
      },
    });
    const invoke = handlers['desktop.media.project.folder.recovery'];
    try {
      expect(await invoke({ version: 1, projectId: 'p1', request: begin })).toEqual({
        ok: true,
        data: { kind: 'begun', revision: 'r1', sha256: begin.sha256, bytes: begin.bytes, token },
      });
      expect(
        await invoke({ version: 1, projectId: 'p1', request: { ...begin, path: 'arbitrary' } }),
      ).toMatchObject({ ok: false });
      expect(
        await invoke({
          version: 1,
          projectId: 'p1',
          request: { ...begin, bytes: 5 * 1024 ** 3 + 1 },
        }),
      ).toMatchObject({ ok: false });
      expect(restoreStream).toHaveBeenCalledOnce();
    } finally {
      db.close();
    }
  });

  it('distinguishes replacement-stream admissions from exact recovery and sanitizes receipts', async () => {
    const begin = {
      action: 'begin-replacement',
      assetId: 'old',
      replacementId: 'folder-replacement-0123456789abcdef',
      expectedRevision: 'r1',
      bytes: 33 * 1024 * 1024,
      sha256: '1'.repeat(64),
      mimeType: 'audio/wav',
    };
    const token = 'a'.repeat(48);
    const restoreStream = vi.fn(async () => ({
      kind: 'begun',
      revision: 'r1',
      sha256: begin.sha256,
      bytes: begin.bytes,
      token,
      replacementId: begin.replacementId,
      path: 'private-path',
    }));
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({ kind: 'pending' }),
        close: async () => ({ kind: 'closed' }),
        restoreStream,
      },
    });
    const payload = { version: 1, projectId: 'p1', request: begin };
    try {
      expect(await handlers['desktop.media.project.folder.recovery'](payload)).toMatchObject({
        ok: false,
      });
      expect(await handlers['desktop.media.project.folder.replacement-stream'](payload)).toEqual({
        ok: true,
        data: {
          kind: 'begun',
          revision: 'r1',
          sha256: begin.sha256,
          bytes: begin.bytes,
          token,
          replacementId: begin.replacementId,
        },
      });
      expect(restoreStream).toHaveBeenCalledWith('p1', begin, true);
    } finally {
      db.close();
    }
  });

  it('routes a bounded exact folder-original restore to the project port', async () => {
    const restoreOriginal = vi.fn(async (_id: string, request: { expectedRevision: string }) => ({
      kind: 'restored',
      revision: request.expectedRevision,
    }));
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({ kind: 'pending' }),
        close: async () => ({ kind: 'closed' }),
        restoreOriginal,
      },
    });
    const payload = {
      version: 1,
      projectId: 'p1',
      assetId: '_voice',
      expectedRevision: 'r1',
      dataBase64: 'AQID',
    };
    try {
      expect(await handlers['desktop.media.project.folder.restore-original'](payload)).toEqual({
        ok: true,
        data: { kind: 'restored', revision: 'r1' },
      });
      expect(restoreOriginal).toHaveBeenCalledWith('p1', {
        assetId: '_voice',
        expectedRevision: 'r1',
        dataBase64: 'AQID',
      });
    } finally {
      db.close();
    }
  });

  it('routes only a verified folder replacement receipt and refuses renderer paths', async () => {
    const sha256 = createHash('sha256').update(Buffer.from('replacement')).digest('hex');
    const dataBase64 = Buffer.from('replacement').toString('base64');
    const replacementId = 'folder-replacement-0123456789abcdef';
    const payload = {
      version: 1,
      projectId: 'p1',
      assetId: 'old',
      expectedRevision: 'r1',
      replacementId,
      sha256,
      bytes: 11,
      mimeType: 'audio/wav',
      dataBase64,
    };
    const result = { kind: 'imported', revision: 'r1', replacementId, sha256, bytes: 11 };
    const importReplacement = vi.fn(async () => result);
    const { handlers, db } = setup(undefined, undefined, {
      folderProjects: {
        create: async () => ({ kind: 'pending' }),
        close: async () => ({ kind: 'closed' }),
        importReplacement,
      },
    });
    const invoke = handlers['desktop.media.project.folder.import-replacement'];
    try {
      expect(await invoke(payload)).toEqual({ ok: true, data: result });
      expect(await invoke({ ...payload, path: 'foreign' })).toMatchObject({ ok: false });
      expect(await invoke({ ...payload, replacementId: 'old' })).toMatchObject({ ok: false });
      expect(importReplacement).toHaveBeenCalledOnce();
      importReplacement.mockResolvedValueOnce({ ...result, revision: 'other' });
      expect(await invoke(payload)).toEqual({ ok: true, data: { kind: 'unavailable' } });
    } finally {
      db.close();
    }
  });

  it('awaits asynchronous project ports and preserves their IPC results', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const get = vi.fn(async (projectId: string) => {
      await blocked;
      return { projectId, revisionId: 'rev-async', document: DOCUMENT };
    });
    const asyncProjectDocuments: NonNullable<MediaChannelDeps['asyncProjectDocuments']> = {
      get,
      put: async () => ({ kind: 'missing' }),
    };
    const { handlers, db } = setup(undefined, undefined, { asyncProjectDocuments });
    try {
      const pending = handlers['desktop.media.project.document.get']({ projectId: 'proj-1' });
      expect(get).toHaveBeenCalledWith('proj-1', undefined);
      release();
      await expect(pending).resolves.toEqual({
        ok: true,
        data: { projectId: 'proj-1', revisionId: 'rev-async', document: DOCUMENT },
      });
    } finally {
      db.close();
    }
  });

  it('stores a project document, refuses a stale base, and reports a missing project', async () => {
    const { handlers } = setup();
    expect(
      await handlers['desktop.media.project.document.put']({
        projectId: 'proj-1',
        baseRevisionId: '',
        revisionId: 'rev-1',
        document: DOCUMENT,
      }),
    ).toEqual({ ok: true, data: { kind: 'saved', projectId: 'proj-1', revisionId: 'rev-1' } });
    expect(await handlers['desktop.media.project.document.get']({ projectId: 'proj-1' })).toEqual({
      ok: true,
      data: { projectId: 'proj-1', revisionId: 'rev-1', document: DOCUMENT },
    });
    expect(
      await handlers['desktop.media.project.document.put']({
        projectId: 'proj-1',
        baseRevisionId: 'rev-0',
        revisionId: 'rev-2',
        document: DOCUMENT,
      }),
    ).toEqual({ ok: true, data: { kind: 'conflict', revisionId: 'rev-1' } });
    expect(
      await handlers['desktop.media.project.document.put']({
        projectId: 'proj-2',
        baseRevisionId: 'rev-1',
        revisionId: 'rev-2',
        document: DOCUMENT,
      }),
    ).toEqual({ ok: true, data: { kind: 'missing' } });
  });

  it('reads and CAS-writes a complete project head through the persistent main handler', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-head-handler-'));
    tempDirs.push(directory);
    const filePath = join(directory, 'profile.sqlite3');
    const first = setup(undefined, undefined, {}, filePath);
    const projectBundle = {
      timeline: { ...emptySpikeProject(), id: 'timeline-id' },
      visual: { ...createLegacyAnimationFixture(), id: 'visual-id' },
      lookInstances: { id: 'looks-id', schemaVersion: 1, instances: {} },
    } satisfies ProjectDocumentBundle;
    const maxProjectId = `a${'x'.repeat(255)}`;
    const unicodeRequestKey = '🔑'.repeat(128);

    expect(
      await first.handlers['desktop.media.project.head.get']({
        version: 1,
        projectId: maxProjectId,
      }),
    ).toEqual({ ok: true, data: { version: 1, kind: 'missing', projectId: maxProjectId } });
    const invalidFirstWrite = await first.handlers['desktop.media.project.head.put']({
      version: 1,
      projectId: maxProjectId,
      requestKey: 'head-request-1',
      expectedRevision: 'revision-stale',
      policyDigest: 'policy-v1',
      operationDigest: 'operation-v1',
      bundle: projectBundle,
    });
    expect(invalidFirstWrite).toEqual({
      ok: true,
      data: { version: 1, kind: 'stale', currentRevision: null },
    });

    const saved = (await first.handlers['desktop.media.project.head.put']({
      version: 1,
      projectId: maxProjectId,
      requestKey: unicodeRequestKey,
      expectedRevision: null,
      policyDigest: 'policy-v1',
      operationDigest: 'operation-v1',
      bundle: projectBundle,
    })) as { readonly data: { readonly receipt: { readonly resultingRevision: string } } };
    expect(saved.data.receipt.resultingRevision).toMatch(/^revision-/);
    first.db.close();

    const reopened = setup(undefined, undefined, {}, filePath);
    expect(
      await reopened.handlers['desktop.media.project.head.get']({
        version: 1,
        projectId: maxProjectId,
      }),
    ).toEqual({
      ok: true,
      data: {
        version: 1,
        kind: 'found',
        projectId: maxProjectId,
        revision: saved.data.receipt.resultingRevision,
        bundle: projectBundle,
      },
    });
    const stale = await reopened.handlers['desktop.media.project.head.put']({
      version: 1,
      projectId: maxProjectId,
      requestKey: 'head-request-2',
      expectedRevision: null,
      policyDigest: 'policy-v1',
      operationDigest: 'operation-v1',
      bundle: { ...projectBundle, visual: { ...projectBundle.visual, title: 'Stale' } },
    });
    expect(stale).toEqual({
      ok: true,
      data: { version: 1, kind: 'stale', currentRevision: saved.data.receipt.resultingRevision },
    });
    reopened.db.projectHeads.transitionProjectLifecycle({
      action: 'trash',
      projectId: maxProjectId,
      requestKey: 'trash-from-ipc-test',
      expectedRevision: saved.data.receipt.resultingRevision,
      expectedGeneration: 0,
      policyDigest: 'lifecycle-policy',
      operationDigest: 'lifecycle-trash',
    });
    expect(
      await reopened.handlers['desktop.media.project.lifecycle.get']({
        version: 1,
        projectId: maxProjectId,
      }),
    ).toEqual({
      ok: true,
      data: {
        version: 1,
        projectId: maxProjectId,
        kind: 'found',
        state: 'trashed',
        generation: 1,
        headRevision: saved.data.receipt.resultingRevision,
        lifecycleRevision: saved.data.receipt.resultingRevision,
      },
    });
    expect(
      await reopened.handlers['desktop.media.project.head.put']({
        version: 1,
        projectId: maxProjectId,
        requestKey: 'autosave-after-trash',
        expectedRevision: saved.data.receipt.resultingRevision,
        policyDigest: 'policy-v1',
        operationDigest: 'autosave',
        bundle: { ...projectBundle, visual: { ...projectBundle.visual, title: 'Must not save' } },
      }),
    ).toEqual({ ok: true, data: { version: 1, kind: 'trashed' } });
    expect(
      await reopened.handlers['desktop.media.project.lifecycle.transition']({
        version: 1,
        action: 'restore',
        projectId: maxProjectId,
        requestKey: 'restore-from-ipc-test',
        expectedRevision: saved.data.receipt.resultingRevision,
        expectedGeneration: 1,
        policyDigest: 'lifecycle-policy',
        operationDigest: 'lifecycle-restore',
      }),
    ).toMatchObject({
      ok: true,
      data: { version: 1, kind: 'saved', receipt: { replayed: false } },
    });
    const purge = reopened.handlers['desktop.media.project.head.purge'];
    const inspect = reopened.handlers['desktop.media.project.head.inspect'];
    expect(await inspect({ version: 1, projectId: maxProjectId })).toEqual({
      ok: true,
      data: {
        version: 1,
        projectId: maxProjectId,
        kind: 'found',
        revision: saved.data.receipt.resultingRevision,
      },
    });
    expect(await purge({ version: 1, projectId: maxProjectId })).toMatchObject({ ok: false });
    expect(await purge({ version: 1, projectId: maxProjectId, expectedRevision: null })).toEqual({
      ok: true,
      data: {
        version: 1,
        projectId: maxProjectId,
        kind: 'stale',
        currentRevision: saved.data.receipt.resultingRevision,
      },
    });
    expect(
      await purge({
        version: 1,
        projectId: maxProjectId,
        expectedRevision: saved.data.receipt.resultingRevision,
      }),
    ).toMatchObject({
      ok: true,
      data: { version: 1, projectId: maxProjectId, kind: 'stale-lifecycle' },
    });
    reopened.db.projectHeads.transitionProjectLifecycle({
      action: 'trash',
      projectId: maxProjectId,
      requestKey: 'trash-before-purge',
      expectedRevision: saved.data.receipt.resultingRevision,
      expectedGeneration: 2,
      policyDigest: 'policy',
      operationDigest: 'trash-before-purge',
    });
    expect(
      await purge({
        version: 1,
        projectId: maxProjectId,
        expectedRevision: saved.data.receipt.resultingRevision,
        expectedLifecycleGeneration: 3,
      }),
    ).toMatchObject({ ok: true, data: { version: 1, projectId: maxProjectId, kind: 'purged' } });
    expect(await inspect({ version: 1, projectId: maxProjectId })).toEqual({
      ok: true,
      data: { version: 1, projectId: maxProjectId, kind: 'purged' },
    });
    expect(
      await reopened.handlers['desktop.media.project.head.get']({
        version: 1,
        projectId: maxProjectId,
      }),
    ).toEqual({
      ok: true,
      data: { version: 1, projectId: maxProjectId, kind: 'missing' },
    });
    reopened.db.close();
  });

  it('restores only the exact saved native original without changing the project head', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-native-exact-restore-'));
    tempDirs.push(directory);
    const databasePath = join(directory, 'profile.sqlite3');
    const { db, handlers } = setup(
      undefined,
      undefined,
      { nativeRestoreDatabasePath: databasePath },
      databasePath,
    );
    try {
      const bytes = new TextEncoder().encode('native exact original');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const asset = {
        id: `joylib-${sha256}`,
        kind: 'video' as const,
        displayName: 'clip.mp4',
        sha256,
        bytes: bytes.length,
      };
      const target = join(directory, 'media', 'originals', `${sha256}.bin`);
      expect(db.localAssets.registerStored(asset, target)).toBe(true);
      const bundle = {
        timeline: { ...emptySpikeProject(), id: 'timeline-restore' },
        visual: {
          ...createLegacyAnimationFixture(),
          id: 'visual-restore',
          assets: { [asset.id]: asset },
        },
        lookInstances: { id: 'looks-restore', schemaVersion: 1, instances: {} },
      } satisfies ProjectDocumentBundle;
      const receipt = db.projectHeads.commit({
        projectId: 'restore-project',
        requestKey: 'seed',
        expectedRevision: null,
        policyDigest: 'fixture',
        operationDigest: 'seed',
        bundle,
      });
      const operations = handlers as unknown as Record<
        string,
        (payload: unknown) => Promise<{ ok: boolean; data?: unknown }>
      >;
      const begin = operations['desktop.media.project.original.restore.begin'];
      expect(begin).toBeTypeOf('function');
      let request = {
        projectId: 'restore-project',
        expectedRevision: receipt.resultingRevision,
        assetId: asset.id,
        bytes: bytes.length,
      };
      expect(await begin!({ ...request, expectedRevision: 'revision-stale' })).toMatchObject({
        ok: false,
      });
      expect(await begin!(request)).toMatchObject({ ok: true });
      expect(
        await operations['desktop.media.project.original.restore.abort']!(request),
      ).toMatchObject({ ok: true });
      expect(
        await operations['desktop.media.project.original.restore.chunk']!({
          ...request,
          offset: 0,
          chunk: bytes,
        }),
      ).toMatchObject({ ok: false });
      expect(existsSync(target)).toBe(false);
      expect(await begin!(request)).toMatchObject({ ok: true });
      await handlers.discardProjectImports();
      expect(
        await operations['desktop.media.project.original.restore.chunk']!({
          ...request,
          offset: 0,
          chunk: bytes,
        }),
      ).toMatchObject({ ok: false });
      expect(existsSync(target)).toBe(false);
      expect(await begin!(request)).toMatchObject({ ok: true });
      expect(
        await operations['desktop.media.project.original.restore.chunk']!({
          ...request,
          offset: 0,
          chunk: new Uint8Array(bytes.length),
        }),
      ).toMatchObject({ ok: true });
      expect(
        await operations['desktop.media.project.original.restore.finish']!(request),
      ).toMatchObject({ ok: false });
      expect(existsSync(target)).toBe(false);
      expect(await begin!(request)).toMatchObject({ ok: true });
      expect(
        await operations['desktop.media.project.original.restore.chunk']!({
          ...request,
          offset: 0,
          chunk: bytes,
        }),
      ).toMatchObject({ ok: true });
      const next = db.projectHeads.commit({
        projectId: 'restore-project',
        requestKey: 'edit',
        expectedRevision: receipt.resultingRevision,
        policyDigest: 'fixture',
        operationDigest: 'edit',
        bundle: { ...bundle, visual: { ...bundle.visual, title: 'new title' } },
      });
      expect(
        await operations['desktop.media.project.original.restore.finish']!(request),
      ).toMatchObject({ ok: false });
      expect(existsSync(target)).toBe(false);
      request = { ...request, expectedRevision: next.resultingRevision };
      expect(await begin!(request)).toMatchObject({ ok: true });
      expect(
        await operations['desktop.media.project.original.restore.chunk']!({
          ...request,
          offset: 0,
          chunk: bytes,
        }),
      ).toMatchObject({ ok: true });
      expect(
        await operations['desktop.media.project.original.restore.finish']!(request),
      ).toMatchObject({ ok: true });
      expect(resolveNativeProjectOriginal(databasePath, asset)).toMatchObject({
        status: 'ready',
        sha256,
        bytes: bytes.length,
      });
      expect(readFileSync(target)).toEqual(Buffer.from(bytes));
      expect(db.projectHeads.readHead('restore-project')?.revision).toBe(next.resultingRevision);
      writeFileSync(target, Buffer.alloc(bytes.length));
      expect(await begin!(request)).toMatchObject({ ok: true });
      expect(
        await operations['desktop.media.project.original.restore.chunk']!({
          ...request,
          offset: 0,
          chunk: bytes,
        }),
      ).toMatchObject({ ok: true });
      expect(
        await operations['desktop.media.project.original.restore.finish']!(request),
      ).toMatchObject({ ok: false });
      expect(readFileSync(target)).toEqual(Buffer.alloc(bytes.length));
    } finally {
      db.close();
    }
  });

  it('commits only reviewed existing heads and reads exact receipt identity without writing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-approved-head-'));
    tempDirs.push(directory);
    const filePath = join(directory, 'profile.sqlite3');
    const first = setup(undefined, undefined, {}, filePath);
    const approvedHandlers = first.handlers as Record<string, (payload: unknown) => unknown>;
    const projectId = 'approved-project';
    const originalBundle = {
      timeline: { ...emptySpikeProject(), id: 'timeline-approved' },
      visual: { ...createLegacyAnimationFixture(), id: 'visual-approved' },
      lookInstances: { id: 'looks-approved', schemaVersion: 1, instances: {} },
    } satisfies ProjectDocumentBundle;
    const initial = (await first.handlers['desktop.media.project.head.put']({
      version: 1,
      projectId,
      requestKey: 'initial-head',
      expectedRevision: null,
      policyDigest: 'policy-v1',
      operationDigest: 'seed-v1',
      bundle: originalBundle,
    })) as { readonly data: { readonly receipt: { readonly resultingRevision: string } } };
    const baseRevision = initial.data.receipt.resultingRevision;
    const approvedBundle = {
      ...originalBundle,
      visual: { ...originalBundle.visual, title: 'Reviewed title' },
    };
    const approved = {
      version: 1 as const,
      projectId,
      requestKey: 'approved-edit-1',
      expectedRevision: baseRevision,
      policyDigest: 'policy-v1',
      operationDigest: 'approved-operation-v1',
      bundle: approvedBundle,
    };

    const committed =
      await approvedHandlers['desktop.media.project.head.commit-approved']!(approved);
    expect(committed).toMatchObject({
      ok: true,
      data: { version: 1, kind: 'saved', receipt: { projectId, baseRevision } },
    });
    const receipt = (
      committed as { readonly data: { readonly receipt: { readonly resultingRevision: string } } }
    ).data.receipt;
    expect(
      first.db.projectHeads.readUndoHead(projectId, receipt.resultingRevision)?.bundle,
    ).toEqual(originalBundle);

    expect(await approvedHandlers['desktop.media.project.head.commit-approved']!(approved)).toEqual(
      committed,
    );
    expect(await approvedHandlers['desktop.media.project.head.receipt']!(approved)).toEqual({
      ok: true,
      data: {
        version: 1,
        kind: 'found',
        receipt: { projectId, baseRevision, resultingRevision: receipt.resultingRevision },
      },
    });
    expect(
      await approvedHandlers['desktop.media.project.head.receipt']!({
        ...approved,
        bundle: originalBundle,
      }),
    ).toEqual({
      ok: true,
      data: { version: 1, kind: 'request-conflict' },
    });
    expect(
      await approvedHandlers['desktop.media.project.head.commit-approved']!({
        ...approved,
        bundle: originalBundle,
      }),
    ).toEqual({ ok: true, data: { version: 1, kind: 'request-conflict' } });

    const beforeMissingReceiptRead = first.db.projectHeads.readHead(projectId)!;
    expect(
      await approvedHandlers['desktop.media.project.head.receipt']!({
        ...approved,
        requestKey: 'unknown-key',
      }),
    ).toEqual({
      ok: true,
      data: { version: 1, kind: 'missing' },
    });
    expect(first.db.projectHeads.readHead(projectId)).toEqual(beforeMissingReceiptRead);
    expect(first.db.projectHeads.readReceipt(projectId, 'unknown-key')).toBeUndefined();

    expect(
      await approvedHandlers['desktop.media.project.head.commit-approved']!({
        ...approved,
        requestKey: 'stale-approved-edit',
        operationDigest: 'stale-op',
      }),
    ).toEqual({
      ok: true,
      data: { version: 1, kind: 'stale', currentRevision: receipt.resultingRevision },
    });
    expect(
      await approvedHandlers['desktop.media.project.head.commit-approved']!({
        ...approved,
        expectedRevision: null,
      }),
    ).toMatchObject({ ok: false });
    expect(
      await approvedHandlers['desktop.media.project.head.commit-approved']!({
        ...approved,
        unexpected: true,
      }),
    ).toMatchObject({ ok: false });

    const laterBundle = {
      ...approvedBundle,
      visual: { ...approvedBundle.visual, title: 'Later edit' },
    };
    const later = await first.handlers['desktop.media.project.head.put']({
      version: 1,
      projectId,
      requestKey: 'later-edit',
      expectedRevision: receipt.resultingRevision,
      policyDigest: 'policy-v1',
      operationDigest: 'later-op',
      bundle: laterBundle,
    });
    expect(later).toMatchObject({ ok: true, data: { kind: 'saved' } });
    const headAfterLaterEdit = first.db.projectHeads.readHead(projectId);
    expect(await approvedHandlers['desktop.media.project.head.commit-approved']!(approved)).toEqual(
      committed,
    );
    expect(first.db.projectHeads.readHead(projectId)).toEqual(headAfterLaterEdit);
    first.db.close();

    const reopened = setup(undefined, undefined, {}, filePath);
    const reopenedApprovedHandlers = reopened.handlers as Record<
      string,
      (payload: unknown) => unknown
    >;
    expect(await reopenedApprovedHandlers['desktop.media.project.head.receipt']!(approved)).toEqual(
      {
        ok: true,
        data: {
          version: 1,
          kind: 'found',
          receipt: { projectId, baseRevision, resultingRevision: receipt.resultingRevision },
        },
      },
    );
    expect(reopened.db.projectHeads.readHead(projectId)?.bundle).toEqual(laterBundle);
    reopened.db.close();
  });

  it('fences the exact in-flight approved request before retirement reaches SQLite', async () => {
    let entered!: () => void;
    let proceed!: () => void;
    let retire!: () => void;
    const commitEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const commitReleased = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    const retirementReleased = new Promise<void>((resolve) => {
      retire = resolve;
    });
    const fixture = setup(undefined, undefined, {
      asyncProjectHeads: {
        readHead: async (id) => fixture.db.projectHeads.readHead(id),
        inspectHead: async (id) => fixture.db.projectHeads.inspectHead(id),
        purgeHead: async (id, revision) => fixture.db.projectHeads.purgeHead(id, revision),
        commit: async (request) => fixture.db.projectHeads.commit(request),
        commitWithUndo: async (request, admission) => {
          expect(admission?.buffer).toBeInstanceOf(SharedArrayBuffer);
          // Simulate the worker awaiting its folder session with a cloned view.
          const workerAdmission = structuredClone(admission!);
          entered();
          await commitReleased;
          return fixture.db.projectHeads.commitWithUndo(request, undefined, undefined, () =>
            claimApprovedHeadAdmission(workerAdmission),
          );
        },
        retireApproved: async (request) => {
          await retirementReleased;
          return fixture.db.projectHeads.retireApproved(request);
        },
      },
    });
    try {
      const projectId = 'approved-stop-exact';
      const bundle = {
        timeline: { ...emptySpikeProject(), id: 'timeline-stop-exact' },
        visual: { ...createLegacyAnimationFixture(), id: 'visual-stop-exact' },
        lookInstances: { id: 'looks-stop-exact', schemaVersion: 1, instances: {} },
      } satisfies ProjectDocumentBundle;
      const initial = fixture.db.projectHeads.commit({
        projectId,
        bundle,
        requestKey: 'seed',
        expectedRevision: null,
        policyDigest: 'local',
        operationDigest: 'seed',
      });
      const approved = {
        version: 1,
        projectId,
        requestKey: 'reviewed',
        expectedRevision: initial.resultingRevision,
        policyDigest: 'local',
        operationDigest: 'title',
        bundle: { ...bundle, visual: { ...bundle.visual, title: 'Reviewed change' } },
      };
      const handlers = fixture.handlers;
      const pendingCommit = handlers['desktop.media.project.head.commit-approved'](approved);
      await commitEntered;
      const changed = {
        ...approved,
        bundle: { ...bundle, visual: { ...bundle.visual, title: 'Foreign change' } },
      };
      expect(await handlers['desktop.media.project.head.retire-approved'](changed)).toMatchObject({
        ok: true,
        data: { kind: 'request-conflict' },
      });
      expect(await handlers['desktop.media.project.head.commit-approved'](changed)).toMatchObject({
        ok: true,
        data: { kind: 'request-conflict' },
      });
      const pendingStop = handlers['desktop.media.project.head.retire-approved'](approved);
      proceed();
      expect(await pendingCommit).toMatchObject({ ok: true, data: { kind: 'request-conflict' } });
      expect(fixture.db.projectHeads.readReceiptForRequest(approved)).toEqual({ kind: 'missing' });
      // The first commit has returned, but SQLite has not yet written the
      // tombstone. A duplicate cannot enter that gap.
      expect(await handlers['desktop.media.project.head.commit-approved'](approved)).toMatchObject({
        ok: true,
        data: { kind: 'request-conflict' },
      });
      expect(fixture.db.projectHeads.readHead(projectId)?.revision).toBe(initial.resultingRevision);
      retire();
      expect(await pendingStop).toMatchObject({ ok: true, data: { kind: 'retired' } });
      expect(fixture.db.projectHeads.readReceiptForRequest(approved)).toEqual({ kind: 'retired' });
    } finally {
      proceed();
      retire();
      fixture.db.close();
    }
  });

  it('retires an unresolved approved request and reports a prior commit instead of retiring it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-approved-retirement-'));
    tempDirs.push(directory);
    const filePath = join(directory, 'profile.sqlite3');
    const first = setup(undefined, undefined, {}, filePath);
    const handlers = first.handlers as Record<string, (payload: unknown) => unknown>;
    const projectId = 'approved-retirement-project';
    const initialBundle = {
      timeline: { ...emptySpikeProject(), id: 'timeline-retirement' },
      visual: { ...createLegacyAnimationFixture(), id: 'visual-retirement' },
      lookInstances: { id: 'looks-retirement', schemaVersion: 1, instances: {} },
    } satisfies ProjectDocumentBundle;
    const initial = (await handlers['desktop.media.project.head.put']!({
      version: 1,
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'policy',
      operationDigest: 'seed-op',
      bundle: initialBundle,
    })) as { readonly data: { readonly receipt: { readonly resultingRevision: string } } };
    const pending = {
      version: 1 as const,
      projectId,
      requestKey: 'pending-approval',
      expectedRevision: initial.data.receipt.resultingRevision,
      policyDigest: 'policy',
      operationDigest: 'approved-op',
      bundle: { ...initialBundle, visual: { ...initialBundle.visual, title: 'Approved' } },
    };

    expect(await handlers['desktop.media.project.head.retire-approved']!(pending)).toEqual({
      ok: true,
      data: { version: 1, kind: 'retired' },
    });
    expect(await handlers['desktop.media.project.head.receipt']!(pending)).toEqual({
      ok: true,
      data: { version: 1, kind: 'retired' },
    });
    expect(await handlers['desktop.media.project.head.commit-approved']!(pending)).toEqual({
      ok: true,
      data: { version: 1, kind: 'request-conflict' },
    });
    expect(
      await handlers['desktop.media.project.head.receipt']!({
        ...pending,
        operationDigest: 'changed',
      }),
    ).toEqual({ ok: true, data: { version: 1, kind: 'request-conflict' } });
    expect(
      await handlers['desktop.media.project.head.retire-approved']!({
        ...pending,
        expectedRevision: null,
      }),
    ).toMatchObject({ ok: false });

    const committed = {
      ...pending,
      requestKey: 'already-committed',
      operationDigest: 'committed-op',
    };
    expect(await handlers['desktop.media.project.head.commit-approved']!(committed)).toMatchObject({
      ok: true,
      data: { kind: 'saved' },
    });
    expect(await handlers['desktop.media.project.head.retire-approved']!(committed)).toMatchObject({
      ok: true,
      data: { version: 1, kind: 'saved' },
    });
    first.db.close();

    const reopened = setup(undefined, undefined, {}, filePath);
    const reopenedHandlers = reopened.handlers as Record<string, (payload: unknown) => unknown>;
    expect(await reopenedHandlers['desktop.media.project.head.receipt']!(pending)).toEqual({
      ok: true,
      data: { version: 1, kind: 'retired' },
    });
    reopened.db.projectHeads.purgeHead(
      projectId,
      reopened.db.projectHeads.readHead(projectId)!.revision,
    );
    expect(await reopenedHandlers['desktop.media.project.head.receipt']!(pending)).toEqual({
      ok: true,
      data: { version: 1, kind: 'missing' },
    });
    reopened.db.close();
  });

  it('reads nothing for an unknown project or for an older revision', async () => {
    const { handlers } = setup();
    await handlers['desktop.media.project.document.put']({
      projectId: 'proj-1',
      baseRevisionId: '',
      revisionId: 'rev-1',
      document: DOCUMENT,
    });
    expect(await handlers['desktop.media.project.document.get']({ projectId: 'missing' })).toEqual({
      ok: true,
      data: null,
    });
    expect(
      await handlers['desktop.media.project.document.get']({
        projectId: 'proj-1',
        revisionId: 'rev-0',
      }),
    ).toEqual({ ok: true, data: null });
  });

  it('refuses a document write with a bad project ID or a document that is not an object', async () => {
    const { handlers } = setup();
    expect(
      await handlers['desktop.media.project.document.put']({
        projectId: '../escape',
        baseRevisionId: '',
        revisionId: 'rev-1',
        document: DOCUMENT,
      }),
    ).toEqual({ ok: false, error: 'Invalid media request' });
    expect(
      await handlers['desktop.media.project.document.put']({
        projectId: 'proj-1',
        baseRevisionId: '',
        revisionId: 'rev-1',
        document: [],
      }),
    ).toEqual({ ok: false, error: 'Invalid media request' });
  });

  it('refuses a Look Instances document over the same size cap as the document', async () => {
    const { handlers } = setup();
    expect(
      await handlers['desktop.media.project.document.put']({
        projectId: 'proj-1',
        baseRevisionId: '',
        revisionId: 'rev-1',
        document: DOCUMENT,
        lookInstances: { blob: 'x'.repeat(32 * 1024 * 1024) },
      }),
    ).toEqual({ ok: false, error: 'Invalid media request' });
  });

  it('says why an original is refused when it is larger than the local limit', () => {
    const { handlers } = setup();
    expect(
      handlers['desktop.media.asset.register']({
        id: 'asset-large',
        kind: 'video',
        displayName: 'large.mp4',
        sha256: 'a'.repeat(64),
        bytes: MAX_LOCAL_ORIGINAL_BYTES + 1,
      }),
    ).toEqual({ ok: false, error: 'The original is larger than the 5 GiB local limit' });
  });

  it('stores an original sent in pieces only when the finished file matches the registration', async () => {
    const { db, handlers } = setup();
    const bytes = Buffer.from('chunked-original-bytes');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const registration = {
      id: 'asset-chunked',
      kind: 'video',
      displayName: 'clip.webm.stage',
      sha256,
      bytes: bytes.length,
      descriptor: { mimeType: 'video/webm' },
    };
    expect(handlers['desktop.media.asset.register'](registration)).toEqual({
      ok: true,
      data: { id: 'asset-chunked' },
    });

    expect(
      await handlers['desktop.media.asset.upload-original-chunk']({
        assetId: 'asset-chunked',
        offset: 3,
        bytes: new Uint8Array(bytes.subarray(3)),
      }),
    ).toEqual({ ok: false, error: 'Original upload is out of order' });
    expect(
      await handlers['desktop.media.asset.upload-original-chunk']({
        assetId: 'asset-chunked',
        offset: 0,
        bytes: new Uint8Array(bytes.subarray(0, 8)),
      }),
    ).toEqual({ ok: true, data: { assetId: 'asset-chunked' } });
    expect(
      await handlers['desktop.media.asset.upload-original-chunk']({
        assetId: 'asset-chunked',
        offset: 8,
        bytes: new Uint8Array(bytes.subarray(8)),
      }),
    ).toEqual({ ok: true, data: { assetId: 'asset-chunked' } });
    expect(
      await handlers['desktop.media.asset.upload-original-finish']({ assetId: 'asset-chunked' }),
    ).toEqual({ ok: true, data: { assetId: 'asset-chunked' } });

    const storedPath = db.localAssets.storedPath('asset-chunked');
    expect(storedPath).toBeDefined();
    expect(readFileSync(storedPath!).equals(bytes)).toBe(true);
  });

  it('refuses a malformed chunk or finish request before it reaches the disk', async () => {
    const { handlers } = setup();
    expect(
      await handlers['desktop.media.asset.upload-original-chunk']({
        assetId: 'asset-1',
        offset: -1,
        bytes: new Uint8Array(1),
      }),
    ).toEqual({ ok: false, error: 'Invalid media request' });
    expect(await handlers['desktop.media.asset.upload-original-finish']({})).toEqual({
      ok: false,
      error: 'Invalid media request',
    });
  });

  it('refuses a piece above the one-message limit, or one whose offset is not a whole number', async () => {
    const { handlers } = setup();
    expect(
      await handlers['desktop.media.asset.upload-original-chunk']({
        assetId: 'asset-1',
        offset: 0,
        bytes: new Uint8Array(MAX_ORIGINAL_CHUNK_BYTES + 1),
      }),
    ).toEqual({ ok: false, error: 'Invalid media request' });
    expect(
      await handlers['desktop.media.asset.upload-original-chunk']({
        assetId: 'asset-1',
        offset: 1.5,
        bytes: new Uint8Array(1),
      }),
    ).toEqual({ ok: false, error: 'Invalid media request' });
  });

  it('drops an unfinished upload when the renderer aborts it, so it cannot be finished', async () => {
    const { handlers } = setup();
    const bytes = Buffer.from('aborted-original-bytes');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    handlers['desktop.media.asset.register']({
      id: 'asset-aborted',
      kind: 'video',
      displayName: 'clip.webm.stage',
      sha256,
      bytes: bytes.length,
      descriptor: { mimeType: 'video/webm' },
    });
    await handlers['desktop.media.asset.upload-original-chunk']({
      assetId: 'asset-aborted',
      offset: 0,
      bytes: new Uint8Array(bytes.subarray(0, 8)),
    });

    expect(
      await handlers['desktop.media.asset.upload-original-abort']({ assetId: 'asset-aborted' }),
    ).toEqual({ ok: true, data: { assetId: 'asset-aborted' } });
    expect(
      await handlers['desktop.media.asset.upload-original-finish']({ assetId: 'asset-aborted' }),
    ).toEqual({ ok: false, error: 'Original upload is incomplete' });
  });

  it('registers an asset, and stores an original only when it matches the registration', async () => {
    const { db, handlers } = setup();
    const bytes = Buffer.from('original-bytes');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const registration = {
      id: 'asset-1',
      kind: 'video',
      displayName: 'clip.webm.stage',
      sha256,
      bytes: bytes.length,
      descriptor: { mimeType: 'video/webm', durationUs: 1_000_000 },
    };
    expect(handlers['desktop.media.asset.register'](registration)).toEqual({
      ok: true,
      data: { id: 'asset-1' },
    });
    expect(handlers['desktop.media.asset.register'](registration)).toEqual({
      ok: true,
      data: { id: 'asset-1' },
    });
    expect(
      handlers['desktop.media.asset.register']({ ...registration, sha256: 'b'.repeat(64) }),
    ).toEqual({ ok: false, error: 'Asset ID is already registered with other content' });
    expect(handlers['desktop.media.asset.register']({ ...registration, id: '../escape' })).toEqual({
      ok: false,
      error: 'Invalid media request',
    });

    const stored = await handlers['desktop.media.asset.upload-original']({
      assetId: 'asset-1',
      bytes: new Uint8Array(bytes),
    });
    expect(stored).toEqual({ ok: true, data: { assetId: 'asset-1' } });
    const storedPath = db.localAssets.storedPath('asset-1');
    expect(storedPath).toBeDefined();
    expect(readFileSync(storedPath!).equals(bytes)).toBe(true);
    expect(JSON.stringify(stored)).not.toContain(storedPath!);
    expect(db.localAssets.get('asset-1')?.descriptor).toEqual(registration.descriptor);

    expect(
      await handlers['desktop.media.asset.upload-original']({
        assetId: 'asset-1',
        bytes: new Uint8Array(Buffer.from('original-bytes-longer')),
      }),
    ).toEqual({ ok: false, error: 'Original size does not match its registration' });
    expect(
      await handlers['desktop.media.asset.upload-original']({
        assetId: 'asset-1',
        bytes: new Uint8Array(Buffer.from('ORIGINAL-BYTES')),
      }),
    ).toEqual({ ok: false, error: 'Original does not match its registered checksum' });
    expect(
      await handlers['desktop.media.asset.upload-original']({
        assetId: 'asset-unknown',
        bytes: new Uint8Array(bytes),
      }),
    ).toEqual({ ok: false, error: 'Asset is not registered' });
    expect(existsSync(storedPath!)).toBe(true);
  });

  it('reports a library failure after storing the uploaded original', async () => {
    let addedId: string | undefined;
    const { handlers, db } = setup({
      async addAsset(assetId) {
        addedId = assetId;
        return { ok: false, error: 'The asset library could not be updated: disk full' };
      },
      async removeEntry() {
        return { removed: false };
      },
      async removeInternalAsset() {
        return { removed: false };
      },
      async removeInternalEntries() {},
    });
    const bytes = Buffer.from('original-bytes');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    handlers['desktop.media.asset.register']({
      id: 'asset-2',
      kind: 'video',
      displayName: 'clip.webm',
      sha256,
      bytes: bytes.length,
    });
    expect(
      await handlers['desktop.media.asset.upload-original']({ assetId: 'asset-2', bytes }),
    ).toEqual({ ok: false, error: 'The asset library could not be updated: disk full' });
    expect(addedId).toBe('asset-2');
    expect(db.localAssets.storedPath('asset-2')).toBeDefined();
  });

  it('allows internal export staging to succeed even when the configured asset library is unavailable', async () => {
    const { handlers, db } = setup({
      async addAsset() {
        return { ok: false, error: 'The asset library could not be updated: drive disconnected' };
      },
      async removeEntry() {
        return { removed: false };
      },
      async removeInternalAsset() {
        return { removed: false };
      },
      async removeInternalEntries() {},
    });
    const bytes = Buffer.from('staged-export-bytes');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    handlers['desktop.media.asset.register']({
      id: 'export-stage-offline',
      kind: 'video',
      displayName: 'export.mp4.stage',
      internal: true,
      sha256,
      bytes: bytes.length,
    });
    expect(
      await handlers['desktop.media.asset.upload-original']({
        assetId: 'export-stage-offline',
        bytes,
      }),
    ).toEqual({ ok: true, data: { assetId: 'export-stage-offline' } });
    expect(db.localAssets.storedPath('export-stage-offline')).toBeDefined();
  });

  it('keeps internal registrations private and removes them by registration id', async () => {
    // Cleanup checks the parent directory's timestamps while the catalog lock
    // is held. Give it a private parent so other workers can keep using TEMP.
    const fixture = mkdtempSync(join(tmpdir(), 'joy-media-export-library-'));
    tempDirs.push(fixture);
    const libraryDirectory = join(fixture, 'library');
    mkdirSync(libraryDirectory);
    let simulateParallelTempUse = false;
    let siblingCreated = false;
    const { db, handlers } = setup((database) =>
      createAssetLibrary({
        directory: () => libraryDirectory,
        registrations: database.localAssets,
        catalogWitnesses: createAssetLibraryCatalogWitnesses(() => libraryDirectory),
        async writeOwnerToken(handle, token) {
          await handle.writeFile(token);
          if (simulateParallelTempUse && !siblingCreated) {
            tempDirs.push(mkdtempSync(join(tmpdir(), 'joy-media-concurrent-worker-')));
            siblingCreated = true;
          }
        },
      }),
    );
    const removeInternalAsset = handlers['desktop.media.asset.remove-internal'];
    const sharedBytes = Buffer.from('user media and staged export share these bytes');
    const privateBytes = Buffer.from('private staged export bytes');

    const registerAndUpload = async (
      id: string,
      bytes: Buffer,
      displayName: string,
      internal = false,
    ) => {
      const registration = {
        id,
        kind: 'video',
        displayName,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes: bytes.length,
        descriptor: { mimeType: 'video/mp4' },
        ...(internal ? { internal: true } : {}),
      };
      expect(handlers['desktop.media.asset.register'](registration)).toEqual({
        ok: true,
        data: { id },
      });
      expect(db.localAssets.get(id)?.internal).toBe(internal || undefined);
      await expect(
        handlers['desktop.media.asset.upload-original']({
          assetId: id,
          bytes: new Uint8Array(bytes),
        }),
      ).resolves.toEqual({ ok: true, data: { assetId: id } });
      return registration;
    };

    const user = await registerAndUpload('user-video-1', sharedBytes, 'my-video.mp4');
    const sharedStage = await registerAndUpload(
      'stage-attempt-2',
      sharedBytes,
      'my-video.mp4.stage',
      true,
    );
    const privateStage = await registerAndUpload(
      'stage-attempt-3',
      privateBytes,
      'private-export.mp4.stage',
      true,
    );
    const privateContentId = `joylib-${privateStage.sha256}`;
    await expect(removeInternalAsset({ assetId: privateContentId })).resolves.toEqual({
      ok: true,
      data: { removed: false },
    });
    simulateParallelTempUse = true;
    await expect(removeInternalAsset({ assetId: sharedStage.id })).resolves.toEqual({
      ok: true,
      data: { removed: false },
    });
    expect(siblingCreated).toBe(true);
    await expect(removeInternalAsset({ assetId: privateStage.id })).resolves.toEqual({
      ok: true,
      data: { removed: true },
    });

    const catalog = JSON.parse(readFileSync(join(libraryDirectory, 'catalog.json'), 'utf8')) as {
      counts: unknown;
      assets: Array<Record<string, unknown>>;
    };
    expect(catalog.counts).toEqual({ total: 1, audio: 0, image: 0, video: 1 });
    expect(catalog.assets).toHaveLength(1);
    expect(catalog.assets[0]).toMatchObject({
      id: `joylib-${user.sha256}`,
      displayName: 'my-video.mp4',
    });
    expect(catalog.assets[0]?.internal).not.toBe(true);
    expect(catalog.assets.some((asset) => String(asset['displayName']).endsWith('.stage'))).toBe(
      false,
    );
  });
});

it('reports folder permanent deletion as unsupported rather than purged', async () => {
  const purgeHead = vi.fn(async () => {
    throw new ProjectFolderServiceError('folder-purge-unsupported');
  });
  const { db, handlers } = setup(undefined, undefined, {
    asyncProjectHeads: { purgeHead } as unknown as AsyncProjectHeadPort,
  });
  try {
    const request = {
      version: 1,
      projectId: 'folder',
      expectedRevision: 'r1',
      expectedLifecycleGeneration: 1,
    };
    expect(await handlers['desktop.media.project.head.purge'](request)).toEqual({
      ok: true,
      data: { version: 1, projectId: 'folder', kind: 'folder-purge-unsupported' },
    });
    expect(purgeHead).toHaveBeenCalledExactlyOnceWith('folder', 'r1', 1);
  } finally {
    db.close();
  }
});

it('scopes font IPC to exact requests and verifies worker bytes and upload mode', async () => {
  const bytes = new Uint8Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const readFont = vi.fn(async () => ({
    kind: 'ready',
    sha256,
    bytes: bytes.length,
    mimeType: 'font/ttf',
    data: bytes,
  }));
  const restoreStream = vi.fn(async (_projectId: string, request: FolderRecoveryRequest) =>
    request.action === 'begin-font-import'
      ? {
          kind: 'begun',
          token: 'a'.repeat(48),
          revision: request.expectedRevision,
          sha256: request.sha256,
          bytes: request.bytes,
          assetId: request.assetId,
        }
      : { kind: 'unavailable' },
  );
  const { handlers, db } = setup(undefined, undefined, {
    folderProjects: { create: async () => ({}), close: async () => ({}), readFont, restoreStream },
  });
  try {
    const read = handlers['desktop.media.project.folder.font-read'];
    expect(
      await read({ version: 1, projectId: 'project', fontId: 'body', path: 'C:/secret' }),
    ).toMatchObject({ ok: false });
    expect(
      await read({ version: 1, projectId: 'project', fontId: 'https://example.invalid/font' }),
    ).toMatchObject({ ok: false });
    expect(readFont).not.toHaveBeenCalled();
    expect(await read({ version: 1, projectId: 'project', fontId: 'body' })).toMatchObject({
      ok: true,
      data: { kind: 'ready', sha256 },
    });
    bytes[0] = 9;
    expect(await read({ version: 1, projectId: 'project', fontId: 'body' })).toEqual({
      ok: true,
      data: { kind: 'unavailable' },
    });
    const request = {
      action: 'begin-font-import',
      assetId: 'folder-import-' + 'b'.repeat(32),
      expectedRevision: 'r1',
      sha256,
      bytes: 12,
      displayName: 'font.ttf',
      mimeType: 'font/ttf',
    };
    expect(
      await handlers['desktop.media.project.folder.import-stream']({
        version: 1,
        projectId: 'project',
        request,
      }),
    ).toMatchObject({ ok: false });
    expect(
      await handlers['desktop.media.project.folder.font-import']({
        version: 1,
        projectId: 'project',
        request,
      }),
    ).toMatchObject({ ok: true, data: { kind: 'begun', assetId: request.assetId } });
    expect(restoreStream).toHaveBeenCalledWith('project', request, 'font');
  } finally {
    db.close();
  }
});
