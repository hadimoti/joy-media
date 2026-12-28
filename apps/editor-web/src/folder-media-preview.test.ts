import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssetRecordV1, JoyProjectV1 } from '@joy-media/project-schema';
import {
  folderMediaPreview,
  restoreFolderMedia,
  importFolderReplacement,
} from './folder-media-preview.js';
import { ProjectMediaResolver } from './project-media-resolver.js';
import { deriveMissingMedia } from './missing-media.js';
import { describeMedia } from './media-import.js';
import { createMissingMediaHost } from './missing-media-host.js';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { withoutLibraryServedEntries } from './library-media-available.js';
import { integrityClaims } from './media-identity.js';
import { preflightExportClipSources, runExportPreloadStage } from './export-preload.js';
import { prepareExportStickerImageCache } from './sticker-image-cache.js';

vi.mock('./media-import.js', () => ({
  describeMedia: vi.fn(async (_file: File, _kind: string, mimeType: string) => ({
    mimeType,
    durationUs: 2_000_000,
  })),
}));

const bytes = new TextEncoder().encode('verified saved original');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const asset: AssetRecordV1 = {
  id: 'media-1',
  kind: 'audio',
  displayName: 'original.wav',
  bytes: bytes.length,
  sha256,
  descriptor: { mimeType: 'audio/wav' },
};
const imageAsset: AssetRecordV1 = {
  ...asset,
  id: 'image-1',
  kind: 'image',
  displayName: 'original.png',
  descriptor: { mimeType: 'image/png' },
};
const identity = { sha256, bytes: bytes.length, mimeType: 'audio/wav' };
const claims = integrityClaims(asset, undefined);
const channel = 'desktop.media.project.folder.preview';
const exportChannel = 'desktop.media.project.folder.export-original';
function bridge(invoke: ReturnType<typeof vi.fn>, origin = 'joy-media-app://renderer') {
  vi.stubGlobal('window', {
    location: { origin },
    joyDesktop: {
      channels: [channel, exportChannel, 'desktop.media.project.folder.restore-original'],
      invoke,
    },
  });
}
function resolver(
  get = vi.fn(async () => undefined as Blob | undefined),
  revision: string | null = 'saved-r1',
  projectAsset: AssetRecordV1 = asset,
) {
  return new ProjectMediaResolver({
    projectId: 'cloud-scope-id',
    controlPlaneReady: false,
    ...(revision === null ? {} : { savedExportRevision: revision }),
    project: {
      id: 'native-project-id',
      assets: { [projectAsset.id]: projectAsset },
    } as unknown as JoyProjectV1,
    client: { assets: vi.fn(async () => []) },
    originalCache: { get },
  });
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('folder preview consumers', () => {
  it('uses the revision-bound export handle even after a verified preview has been cached', async () => {
    const token = 'a'.repeat(48);
    const opened = {
      kind: 'opened',
      ...identity,
      token,
      revision: 'saved-r1',
      projectId: 'native-project-id',
      assetId: asset.id,
    };
    const invoke = vi.fn(async (name: string) =>
      name === channel ? { kind: 'ready', ...identity, data: bytes } : opened,
    );
    const get = vi.fn(async () => new Blob(['synthetic proxy']));
    bridge(invoke);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:verified-preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const instance = resolver(get);
    expect(await instance.resolve(asset.id)).toMatchObject({ url: 'blob:verified-preview' });
    const url = 'joy-media-app://renderer/_joy-saved-folder-original/' + token;
    expect(await instance.resolveForExport(asset.id)).toEqual({
      source: 'desktop',
      mimeType: 'audio/wav',
      url,
      provenance: 'project-folder-original',
      savedRevision: 'saved-r1',
    });
    expect(invoke).toHaveBeenCalledWith(exportChannel, {
      version: 1,
      action: 'open',
      projectId: 'native-project-id',
      assetId: asset.id,
      revision: 'saved-r1',
    });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { headers: { 'content-length': String(bytes.length) } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    await instance.assertExportOriginalsCurrent();
    expect(fetch).toHaveBeenCalledWith(url, { method: 'HEAD', cache: 'no-store' });
    await expect(instance.assertExportOriginalsCurrent()).rejects.toThrow('revoked');
    expect(get).not.toHaveBeenCalled();
    instance.clear();
    expect(invoke).toHaveBeenLastCalledWith(exportChannel, {
      version: 1,
      action: 'release',
      projectId: 'native-project-id',
      token,
    });
    invoke.mockResolvedValue({ ...opened, sha256: 'b'.repeat(64) });
    await expect(instance.resolveForExport(asset.id)).rejects.toThrow('saved folder original');
    expect(get).not.toHaveBeenCalled();
  });

  it('releases an export handle that arrives after resolver teardown', async () => {
    let resolve!: (value: unknown) => void;
    const response = new Promise<unknown>((done) => {
      resolve = done;
    });
    const token = 'c'.repeat(48);
    const invoke = vi.fn((_name: string, payload: { action: string }) =>
      payload.action === 'open' ? response : Promise.resolve({ kind: 'released' }),
    );
    bridge(invoke);
    const instance = resolver();
    const resolving = instance.resolveForExport(asset.id);
    instance.clear();
    resolve({
      kind: 'opened',
      ...identity,
      token,
      revision: 'saved-r1',
      projectId: 'native-project-id',
      assetId: asset.id,
    });
    await expect(resolving).rejects.toThrow('invalidated');
    expect(invoke).toHaveBeenLastCalledWith(exportChannel, {
      version: 1,
      action: 'release',
      projectId: 'native-project-id',
      token,
    });
  });

  it('keeps matching cached bytes available for preview but refuses them for final export', async () => {
    const invoke = vi.fn(async () => ({ kind: 'unbound' }));
    bridge(invoke);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cached-preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const get = vi.fn(async () => new Blob([bytes], { type: 'audio/wav' }));
    const instance = resolver(get);
    expect(await instance.resolve(asset.id)).toMatchObject({
      source: 'opfs',
      url: 'blob:cached-preview',
    });
    await expect(instance.resolveForExport(asset.id)).rejects.toThrow(
      'Final export requires a verified original',
    );
    expect(get).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(exportChannel, {
      version: 1,
      action: 'open',
      projectId: 'native-project-id',
      assetId: asset.id,
      revision: 'saved-r1',
    });
    instance.clear();
  });

  it.each(['matching cache', 'proxy cache', 'unknown source'])(
    'does not consult an unbound %s for final export',
    async (kind) => {
      bridge(vi.fn(async () => ({ kind: 'unbound' })));
      const get = vi.fn(async () =>
        kind === 'matching cache'
          ? new Blob([bytes], { type: 'audio/wav' })
          : kind === 'proxy cache'
            ? new Blob(['synthetic proxy'])
            : undefined,
      );
      const instance = resolver(get);
      await expect(instance.resolveForExport(asset.id)).rejects.toThrow(
        'Final export requires a verified original',
      );
      expect(get).not.toHaveBeenCalled();
      instance.clear();
    },
  );

  it('refuses unverified browser sources before fetching cached or reference bytes', async () => {
    bridge(vi.fn(), 'https://editor.invalid');
    const get = vi.fn(async () => new Blob([bytes], { type: 'audio/wav' }));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const instance = resolver(get);
    await expect(instance.loadExportOriginalBlob(asset.id)).rejects.toThrow(
      'Final export requires a verified original',
    );
    expect(get).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    instance.clear();
  });

  it('refuses an unverified alternate audio source through the generic export preflight', async () => {
    const token = 'd'.repeat(48);
    const invoke = vi.fn(async (_name: string, payload: { assetId?: string }) =>
      payload.assetId === asset.id
        ? {
            kind: 'opened',
            ...identity,
            token,
            revision: 'saved-r1',
            projectId: 'native-project-id',
            assetId: asset.id,
          }
        : { kind: 'unbound' },
    );
    bridge(invoke);
    const instance = resolver();
    const signal = new AbortController().signal;
    await expect(
      preflightExportClipSources(
        [
          {
            clipId: 'clip-1',
            visualAssetId: asset.id,
            audioAssetId: 'other-audio',
            audioAssetLabel: 'Voiceover',
          },
        ],
        (id) =>
          runExportPreloadStage('resolving source', () => instance.resolveForExport(id), signal),
      ),
    ).rejects.toThrow(/audio asset "Voiceover".*Final export requires a verified original/u);
    instance.clear();
  });

  it('keeps a saved-original authority refusal visible through generic preflight', async () => {
    bridge(vi.fn(async () => ({ kind: 'busy' })));
    const instance = resolver();
    const signal = new AbortController().signal;
    await expect(
      preflightExportClipSources([{ clipId: 'clip-1', visualAssetId: asset.id }], (id) =>
        runExportPreloadStage('resolving source', () => instance.resolveForExport(id), signal),
      ),
    ).rejects.toThrow('saved folder original export capacity was reached');
  });

  it('uses a verified saved-original handle for generic preflight and image byte loading', async () => {
    const token = 'e'.repeat(48);
    const invoke = vi.fn(async () => ({
      kind: 'opened',
      ...identity,
      mimeType: 'image/png',
      token,
      revision: 'saved-r1',
      projectId: 'native-project-id',
      assetId: imageAsset.id,
    }));
    bridge(invoke);
    const get = vi.fn(async () => new Blob(['synthetic proxy']));
    const instance = resolver(get, 'saved-r1', imageAsset);
    const url = 'joy-media-app://renderer/_joy-saved-folder-original/' + token;
    const fetch = vi.fn(
      async () => new Response(bytes, { headers: { 'content-type': 'image/png' } }),
    );
    vi.stubGlobal('fetch', fetch);
    const prepared = await preflightExportClipSources(
      [{ clipId: 'clip-1', visualAssetId: imageAsset.id }],
      (id) => instance.resolveForExport(id),
    );
    expect(prepared.get('clip-1')?.visualSource).toMatchObject({
      url,
      provenance: 'project-folder-original',
    });
    expect(await (await instance.loadExportOriginalBlob(imageAsset.id)).arrayBuffer()).toEqual(
      bytes.buffer,
    );
    expect(fetch).toHaveBeenCalledWith(url, undefined);
    expect(get).not.toHaveBeenCalled();
    instance.clear();
  });

  it('propagates an unverified image refusal through the export-owned sticker cache', async () => {
    bridge(vi.fn(async () => ({ kind: 'unbound' })));
    const get = vi.fn(async () => new Blob(['synthetic proxy']));
    const instance = resolver(get, 'saved-r1', imageAsset);
    await expect(
      prepareExportStickerImageCache(async (cache, signal) => {
        await cache.syncObject({
          objectId: 'image-1',
          assetId: imageAsset.id,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
          signal,
          loadBlob: (id, currentSignal) => instance.loadExportOriginalBlob(id, currentSignal),
        });
        return new Set(['image-1']);
      }),
    ).rejects.toThrow('Final export requires a verified original');
    expect(get).not.toHaveBeenCalled();
    instance.clear();
  });

  it('reports a revoked saved-original stream while loading export bytes', async () => {
    const token = 'f'.repeat(48);
    bridge(
      vi.fn(async () => ({
        kind: 'opened',
        ...identity,
        mimeType: 'image/png',
        token,
        revision: 'saved-r1',
        projectId: 'native-project-id',
        assetId: imageAsset.id,
      })),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    const instance = resolver(
      vi.fn(async () => undefined),
      'saved-r1',
      imageAsset,
    );
    await expect(instance.loadExportOriginalBlob(imageAsset.id)).rejects.toThrow(
      'saved original could not be read',
    );
    instance.clear();
  });

  it('discards export bytes if the resolver is cleared while a saved stream is loading', async () => {
    const token = '1'.repeat(48);
    bridge(
      vi.fn(async () => ({
        kind: 'opened',
        ...identity,
        mimeType: 'image/png',
        token,
        revision: 'saved-r1',
        projectId: 'native-project-id',
        assetId: imageAsset.id,
      })),
    );
    let finish!: (response: Response) => void;
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const instance = resolver(
      vi.fn(async () => undefined),
      'saved-r1',
      imageAsset,
    );
    const loading = instance.loadExportOriginalBlob(imageAsset.id);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    instance.clear();
    finish(new Response(bytes));
    await expect(loading).rejects.toThrow('invalidated');
  });

  it('requires a confirmed revision for a bound folder even when a storage inspection sees a head', async () => {
    const inspectChannel = 'desktop.media.project.folder.import-stream';
    const invoke = vi.fn(async () => ({ kind: 'ready', revision: 'unconfirmed-r2' }));
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [exportChannel, channel, channel + '.release', inspectChannel],
        invoke,
      },
    });
    const get = vi.fn(async () => new Blob([bytes], { type: 'audio/wav' }));
    const instance = resolver(get, null);
    await expect(instance.resolveForExport(asset.id)).rejects.toThrow('confirmed saved revision');
    expect(invoke).toHaveBeenCalledExactlyOnceWith(inspectChannel, {
      version: 1,
      projectId: 'native-project-id',
      request: { action: 'inspect' },
    });
    expect(get).not.toHaveBeenCalled();
  });
  it('streams a replacement with its own identity and then previews the owned draft', async () => {
    const file = new Blob([new Uint8Array(33 * 1024 * 1024 + 7).fill(13)], { type: 'audio/wav' });
    const digest = 'b'.repeat(64),
      token = 'a'.repeat(48),
      replacementId = 'folder-replacement-0123456789abcdef';
    const replacement = { ...asset, id: replacementId, bytes: file.size, sha256: digest };
    const replacementChannel = 'desktop.media.project.folder.replacement-stream';
    let offset = 0;
    const progress = vi.fn();
    const invoke = vi.fn(
      async (name: string, payload: Record<string, unknown>): Promise<unknown> => {
        if (name === channel)
          return { kind: 'stream', token, sha256: digest, bytes: file.size, mimeType: 'audio/wav' };
        expect(name).toBe(replacementChannel);
        const request = payload.request as Record<string, unknown>;
        if (request.action === 'begin-replacement') {
          expect(request).toMatchObject({
            assetId: asset.id,
            replacementId,
            expectedRevision: 'r1',
            sha256: digest,
            bytes: file.size,
          });
          return {
            kind: 'begun',
            token,
            revision: 'r1',
            sha256: digest,
            bytes: file.size,
            replacementId,
          };
        }
        if (request.action === 'append') {
          expect(request.offset).toBe(offset);
          const chunk = Buffer.from(request.dataBase64 as string, 'base64');
          expect(chunk.length).toBeLessThanOrEqual(4 * 1024 * 1024);
          offset += chunk.length;
          return { kind: 'appended', nextOffset: offset };
        }
        if (request.action === 'finish')
          return {
            kind: 'imported',
            revision: 'r1',
            sha256: digest,
            bytes: file.size,
            replacementId,
            cleanupWarning: true,
          };
        return { kind: 'discarded' };
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          channel,
          'desktop.media.project.folder.preview.release',
          'desktop.media.project.folder.recovery',
          'desktop.media.project.folder.import-replacement',
          replacementChannel,
        ],
        invoke,
      },
    });
    expect(
      await importFolderReplacement('p1', asset.id, 'r1', replacement, file, () => true, {
        onProgress: progress,
      }),
    ).toBe('imported-cleanup-pending');
    expect(offset).toBe(file.size);
    expect(progress).toHaveBeenLastCalledWith('finalizing', file.size, file.size);
    expect(
      await folderMediaPreview('p1', replacement, integrityClaims(replacement, undefined), 'read'),
    ).toMatchObject({
      kind: 'stream',
      url: 'joy-media-app://renderer/_joy-folder-preview/' + token,
    });
    expect(invoke).toHaveBeenLastCalledWith(channel, {
      version: 1,
      projectId: 'p1',
      assetId: replacementId,
      mode: 'stream',
      draft: { kind: 'audio', sha256: digest, bytes: file.size, mimeType: 'audio/wav' },
    });
  }, 30000);

  it('forces the streamed replacement channel for a small selected file when the original is large', async () => {
    const file = new Blob(['different original'], { type: 'audio/wav' }),
      digest = 'a'.repeat(64),
      token = 'b'.repeat(48);
    const replacement = {
      ...asset,
      id: 'folder-replacement-0123456789abcdef',
      sha256: digest,
      bytes: file.size,
    };
    const replacementChannel = 'desktop.media.project.folder.replacement-stream';
    const invoke = vi.fn(
      async (name: string, payload: Record<string, unknown>): Promise<unknown> => {
        expect(name).toBe(replacementChannel);
        const request = payload.request as Record<string, unknown>;
        if (request.action === 'begin-replacement')
          return {
            kind: 'begun',
            token,
            revision: 'r1',
            sha256: digest,
            bytes: file.size,
            replacementId: replacement.id,
          };
        if (request.action === 'append') return { kind: 'appended', nextOffset: file.size };
        if (request.action === 'finish')
          return {
            kind: 'imported',
            revision: 'r1',
            sha256: digest,
            bytes: file.size,
            replacementId: replacement.id,
          };
        return { kind: 'discarded' };
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          channel,
          'desktop.media.project.folder.preview.release',
          'desktop.media.project.folder.recovery',
          'desktop.media.project.folder.import-replacement',
          replacementChannel,
        ],
        invoke,
      },
    });
    expect(
      await importFolderReplacement(
        'p1',
        asset.id,
        'r1',
        replacement,
        file,
        () => true,
        undefined,
        true,
      ),
    ).toBe('imported');
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('uploads a verified large original in bounded chunks and preserves progress/receipt', async () => {
    const file = new Blob([new Uint8Array(17 * 1024 * 1024 + 7).fill(17)]);
    const token = 'a'.repeat(48),
      digest = 'b'.repeat(64),
      recovery = 'desktop.media.project.folder.recovery';
    const progress = vi.fn(),
      requests: string[] = [];
    let offset = 0;
    const invoke = vi.fn(
      async (_channel: string, payload: { request: Record<string, unknown> }): Promise<unknown> => {
        const request = payload.request;
        requests.push(String(request.action));
        if (request.action === 'begin')
          return { kind: 'begun', revision: 'r1', sha256: digest, bytes: file.size, token };
        if (request.action === 'append') {
          expect(request.offset).toBe(offset);
          const bytes = Buffer.from(request.dataBase64 as string, 'base64');
          expect(bytes.length).toBeLessThanOrEqual(4 * 1024 * 1024);
          expect(bytes.every((b) => b === 17)).toBe(true);
          offset += bytes.length;
          return { kind: 'appended', nextOffset: offset };
        }
        if (request.action === 'finish')
          return {
            kind: 'restored',
            revision: 'r1',
            sha256: digest,
            bytes: file.size,
            cleanupWarning: true,
          };
        return { kind: 'discarded' };
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: { channels: [channel, recovery], invoke },
    });
    expect(
      await restoreFolderMedia('p1', 'asset', 'r1', file, () => true, digest, {
        onProgress: progress,
      }),
    ).toBe('restored-cleanup-pending');
    expect(offset).toBe(file.size);
    expect(requests).toEqual(['begin', 'append', 'append', 'append', 'append', 'append', 'finish']);
    expect(progress).toHaveBeenLastCalledWith('finalizing', file.size, file.size);
    const large = { ...asset, bytes: file.size, sha256: digest };
    invoke.mockResolvedValueOnce({
      kind: 'missing',
      revision: 'r1',
      sha256: digest,
      bytes: file.size,
      mimeType: 'audio/wav',
    });
    expect(
      await folderMediaPreview('p1', large, integrityClaims(large, undefined), 'probe'),
    ).toEqual({ kind: 'missing', revision: 'r1' });
    expect(invoke).toHaveBeenLastCalledWith(channel, {
      version: 1,
      projectId: 'p1',
      assetId: large.id,
      mode: 'probe-recovery',
    });
  }, 30000);
  it('keeps an unconfirmed cleanup distinct from a stale restore refusal', async () => {
    const file = new Blob([new Uint8Array(17 * 1024 * 1024)]),
      digest = 'b'.repeat(64),
      token = 'a'.repeat(48);
    let offset = 0;
    const invoke = vi.fn(
      async (_channel: string, payload: { request: Record<string, unknown> }): Promise<unknown> => {
        if (payload.request.action === 'begin')
          return { kind: 'begun', revision: 'r1', sha256: digest, bytes: file.size, token };
        if (payload.request.action === 'append') {
          offset += Buffer.from(payload.request.dataBase64 as string, 'base64').length;
          return { kind: 'appended', nextOffset: offset };
        }
        if (payload.request.action === 'finish') return { kind: 'stale', cleanupWarning: true };
        return { kind: 'discarded' };
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: { channels: [channel, 'desktop.media.project.folder.recovery'], invoke },
    });
    expect(await restoreFolderMedia('p1', 'asset', 'r1', file, () => true, digest)).toBe(
      'unconfirmed',
    );
    invoke.mockResolvedValueOnce({ kind: 'unavailable', cleanupWarning: true });
    expect(await restoreFolderMedia('p1', 'asset', 'r1', file, () => true, digest)).toBe(
      'unconfirmed',
    );
  }, 30000);
  it('cancels a small folder restore during encoding without calling native publication', async () => {
    const controller = new AbortController();
    const invoke = vi.fn(async () => ({ kind: 'restored', revision: 'r1' }));
    bridge(invoke);
    const file = new Blob([new Uint8Array(48 * 1024)]);
    const slice = file.slice.bind(file);
    vi.spyOn(file, 'slice').mockImplementation((start, end, type) => {
      const piece = slice(start, end, type);
      const read = piece.arrayBuffer.bind(piece);
      vi.spyOn(piece, 'arrayBuffer').mockImplementation(async () => {
        const data = await read();
        controller.abort();
        return data;
      });
      return piece;
    });
    expect(
      await restoreFolderMedia('p1', 'small', 'r1', file, () => true, undefined, {
        signal: controller.signal,
      }),
    ).toBe('cancelled');
    expect(invoke).not.toHaveBeenCalled();
  });
  it('preserves a confirmed small restore after publication was submitted', async () => {
    const controller = new AbortController(),
      progress = vi.fn();
    const invoke = vi.fn(async () => {
      controller.abort();
      return { kind: 'restored', revision: 'r1' };
    });
    bridge(invoke);
    const file = new Blob(['exact original']);
    expect(
      await restoreFolderMedia('p1', 'small', 'r1', file, () => true, undefined, {
        signal: controller.signal,
        onProgress: progress,
      }),
    ).toBe('restored');
    expect(progress).toHaveBeenLastCalledWith('finalizing', file.size, file.size);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('cancels large staging before sending publication', async () => {
    const file = new Blob([new Uint8Array(17 * 1024 * 1024)]),
      digest = 'b'.repeat(64),
      token = 'a'.repeat(48);
    const controller = new AbortController(),
      actions: string[] = [];
    const invoke = vi.fn(
      async (_channel: string, payload: { request: Record<string, unknown> }) => {
        actions.push(String(payload.request.action));
        if (payload.request.action === 'begin')
          return { kind: 'begun', revision: 'r1', sha256: digest, bytes: file.size, token };
        if (payload.request.action === 'append') {
          controller.abort();
          return { kind: 'appended', nextOffset: 4 * 1024 * 1024 };
        }
        return { kind: 'discarded' };
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: { channels: [channel, 'desktop.media.project.folder.recovery'], invoke },
    });
    expect(
      await restoreFolderMedia('p1', 'asset', 'r1', file, () => true, digest, {
        signal: controller.signal,
      }),
    ).toBe('cancelled');
    expect(actions).toEqual(['begin', 'append', 'abort']);
  }, 30000);

  it('resolves a large folder original as a fixed native URL without legacy cache and releases it on clear', async () => {
    const large = { ...asset, bytes: 33 * 1024 * 1024 };
    const token = 'a'.repeat(48);
    const release = 'desktop.media.project.folder.preview.release';
    const invoke = vi.fn(async (name: string) =>
      name === release
        ? { kind: 'released' }
        : { kind: 'stream', token, sha256, bytes: large.bytes, mimeType: 'audio/wav' },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: { channels: [channel, release], invoke },
    });
    const get = vi.fn(async () => undefined);
    const instance = new ProjectMediaResolver({
      projectId: 'cloud',
      controlPlaneReady: false,
      project: {
        id: 'native-project-id',
        assets: { [large.id]: large },
      } as unknown as JoyProjectV1,
      client: { assets: vi.fn(async () => []) },
      originalCache: { get },
    });
    expect(await instance.resolve(large.id)).toEqual({
      source: 'desktop',
      mimeType: 'audio/wav',
      url: 'joy-media-app://renderer/_joy-folder-preview/' + token,
    });
    expect(invoke).toHaveBeenCalledWith(channel, {
      version: 1,
      projectId: 'native-project-id',
      assetId: large.id,
      mode: 'stream',
    });
    expect(get).not.toHaveBeenCalled();
    instance.clear();
    expect(invoke).toHaveBeenCalledWith(release, {
      version: 1,
      projectId: 'native-project-id',
      token,
    });
    instance.clear();
    expect(invoke.mock.calls.filter((call) => call[0] === release)).toHaveLength(1);
  });

  it('releases a late stream after clear even if the bridge throws synchronously', async () => {
    const large = { ...asset, bytes: 33 * 1024 * 1024 };
    const token = 'd'.repeat(48),
      release = 'desktop.media.project.folder.preview.release';
    let complete!: (value: unknown) => void;
    const invoke = vi.fn((name: string) => {
      if (name === release) throw new Error('bridge closed');
      return new Promise((resolve) => {
        complete = resolve;
      });
    });
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: { channels: [channel, release], invoke },
    });
    const get = vi.fn(async () => undefined);
    const instance = new ProjectMediaResolver({
      projectId: 'cloud',
      controlPlaneReady: false,
      project: {
        id: 'native-project-id',
        assets: { [large.id]: large },
      } as unknown as JoyProjectV1,
      client: { assets: vi.fn(async () => []) },
      originalCache: { get },
    });
    const pending = instance.resolve(large.id);
    const refused = expect(pending).rejects.toThrow('invalidated');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    instance.clear();
    complete({ kind: 'stream', token, sha256, bytes: large.bytes, mimeType: 'audio/wav' });
    await refused;
    expect(invoke).toHaveBeenCalledWith(release, {
      version: 1,
      projectId: 'native-project-id',
      token,
    });
    expect(get).not.toHaveBeenCalled();
  });

  it('releases a large token if the asset identity is not verified', async () => {
    const large = { ...asset, bytes: 33 * 1024 * 1024 };
    const token = 'c'.repeat(48),
      release = 'desktop.media.project.folder.preview.release';
    const invoke = vi.fn(async (name: string) =>
      name === release
        ? { kind: 'released' }
        : {
            kind: 'stream',
            token,
            sha256: '0'.repeat(64),
            bytes: large.bytes,
            mimeType: 'audio/wav',
          },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: { channels: [channel, release], invoke },
    });
    expect(
      await folderMediaPreview(
        'native-project-id',
        large,
        integrityClaims(large, undefined),
        'read',
      ),
    ).toEqual({ kind: 'unavailable' });
    expect(invoke).toHaveBeenCalledWith(release, {
      version: 1,
      projectId: 'native-project-id',
      token,
    });
  });

  it('uses the actual saved project scope, verifies the blob and revokes its URL on clear', async () => {
    const invoke = vi.fn(async () => ({ kind: 'ready', ...identity, data: bytes }));
    bridge(invoke);
    const get = vi.fn(async () => undefined);
    const instance = resolver(get);
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:folder-original');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    expect(await instance.resolve(asset.id)).toEqual({
      source: 'desktop',
      mimeType: 'audio/wav',
      url: 'blob:folder-original',
    });
    expect(invoke).toHaveBeenCalledWith(channel, {
      version: 1,
      projectId: 'native-project-id',
      assetId: asset.id,
      mode: 'read',
    });
    expect(get).not.toHaveBeenCalled();
    const blob = create.mock.calls[0]![0] as Blob;
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    instance.clear();
    expect(revoke).toHaveBeenCalledWith('blob:folder-original');
  });

  it('rejects differing bytes or claims and never serves a cache for an unavailable saved original', async () => {
    const invoke = vi.fn(async () => ({
      kind: 'ready',
      ...identity,
      data: new Uint8Array(bytes.length),
    }));
    bridge(invoke);
    expect(await folderMediaPreview('native-project-id', asset, claims, 'read')).toEqual({
      kind: 'unavailable',
    });
    invoke.mockResolvedValue({ kind: 'ready', ...identity, data: bytes });
    expect(
      await folderMediaPreview('native-project-id', asset, [{ sha256: '0'.repeat(64) }], 'read'),
    ).toEqual({ kind: 'unavailable' });
    const get = vi.fn(async () => new Blob([bytes]));
    invoke.mockResolvedValue({ kind: 'unavailable', ...identity, data: bytes });
    await expect(resolver(get).resolve(asset.id)).rejects.toThrow('saved folder original');
    expect(get).not.toHaveBeenCalled();
  });

  it('keeps legacy and draft-cache fallback when the host identifies an unbound or unsaved asset', async () => {
    const invoke = vi.fn(async () => ({ kind: 'unbound' }));
    bridge(invoke);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cache');
    const get = vi.fn(async () => new Blob([bytes], { type: 'audio/wav' }));
    expect(await resolver(get).resolve(asset.id)).toMatchObject({ source: 'opfs' });
    invoke.mockResolvedValue({ kind: 'not-declared' });
    expect(await resolver(get).resolve(asset.id)).toMatchObject({ source: 'opfs' });
  });

  it('preserves legacy replacement cache preview while refusing an unverified folder-owned draft', async () => {
    const legacy = { ...asset, id: 'replacement-0123456789abcdef' };
    const owned = { ...asset, id: 'folder-replacement-0123456789abcdef' };
    const invoke = vi.fn(async (_channel: string, request: Record<string, unknown>) =>
      request.draft === undefined ? { kind: 'not-declared' } : { kind: 'unavailable' },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          channel,
          'desktop.media.project.folder.restore-original',
          'desktop.media.project.folder.import-replacement',
        ],
        invoke,
      },
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cache');
    const get = vi.fn(async () => new Blob([bytes], { type: 'audio/wav' }));
    const instance = new ProjectMediaResolver({
      projectId: 'cloud-scope-id',
      controlPlaneReady: false,
      project: {
        id: 'native-project-id',
        assets: { [legacy.id]: legacy, [owned.id]: owned },
      } as unknown as JoyProjectV1,
      client: { assets: vi.fn(async () => []) },
      originalCache: { get },
    });
    expect(await instance.resolve(legacy.id)).toMatchObject({ source: 'opfs' });
    expect(invoke).toHaveBeenCalledWith(channel, {
      version: 1,
      projectId: 'native-project-id',
      assetId: legacy.id,
      mode: 'read',
    });
    expect(get).toHaveBeenCalledOnce();
    await expect(instance.resolve(owned.id)).rejects.toThrow('saved folder original');
    expect(invoke).toHaveBeenCalledWith(channel, {
      version: 1,
      projectId: 'native-project-id',
      assetId: owned.id,
      mode: 'read',
      draft: { kind: 'audio', ...identity },
    });
    expect(get).toHaveBeenCalledOnce();
    // Even a bound host reporting not-declared rather than unavailable cannot authorize fallback.
    invoke.mockResolvedValue({ kind: 'not-declared' });
    instance.clear();
    await expect(instance.resolve(owned.id)).rejects.toThrow('saved folder original');
    expect(get).toHaveBeenCalledOnce();
  });

  it('does not call the packaged-only preview channel in Desktop development', async () => {
    const invoke = vi.fn(async () => {
      throw new Error('blocked origin');
    });
    bridge(invoke, 'http://localhost:5173');
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dev-cache');
    const get = vi.fn(async () => new Blob([bytes], { type: 'audio/wav' }));
    expect(await resolver(get).resolve(asset.id)).toMatchObject({ source: 'opfs' });
    expect(await folderMediaPreview('native-project-id', asset, claims, 'probe')).toEqual({
      kind: 'unbound',
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not create an object URL for a late folder response after clear', async () => {
    let complete!: (value: unknown) => void;
    const invoke = vi.fn(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    bridge(invoke);
    const instance = resolver();
    const create = vi.spyOn(URL, 'createObjectURL');
    const pending = instance.resolve(asset.id);
    const refused = expect(pending).rejects.toThrow('invalidated');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    instance.clear();
    complete({ kind: 'ready', ...identity, data: bytes });
    await refused;
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps a catalog-unchecked folder row and never hides it with the legacy library', async () => {
    const cache = { get: vi.fn(async () => new Blob([bytes])), put: vi.fn(async () => {}) };
    const libraryId = 'joylib-' + 'a'.repeat(64);
    const entries = await deriveMissingMedia(
      { [libraryId]: { ...asset, id: libraryId } },
      cache,
      undefined,
      { catalogUnchecked: true, folderProbe: async () => 'available' },
    );
    expect(entries).toMatchObject([
      {
        assetId: libraryId,
        reason: 'catalog-unchecked',
        state: 'unverified',
        folderRecoveryUnavailable: true,
      },
    ]);
    const fetchFile = vi.fn(async () => ({ ok: true }));
    expect(
      await withoutLibraryServedEntries(entries, { isDesktop: () => true, fetchFile }),
    ).toEqual(entries);
    expect(fetchFile).not.toHaveBeenCalled();
    expect(cache.get).not.toHaveBeenCalled();
  });

  it('offers exact restoration for a verified missing saved original, never uses the legacy cache', async () => {
    const empty = createEmptyEditorProject({
      projectId: 'native-project-id',
      title: 'Restore',
      now: '2026-11-29T00:00:00Z',
      width: 320,
      height: 180,
      fps: 30,
    });
    const timeline = {
      ...empty.timeline,
      compositions: {
        root: {
          ...empty.timeline.compositions.root!,
          tracks: empty.timeline.compositions.root!.tracks.map((track) =>
            track.family === 'audio'
              ? {
                  ...track,
                  clips: [
                    {
                      id: 'fixture-clip',
                      kind: 'video' as const,
                      assetId: asset.id,
                      startUs: 0,
                      durationUs: 1000000,
                      sourceInUs: 0,
                    },
                  ],
                }
              : track,
          ),
        },
      },
    };
    const session = {
      timelineProject: timeline,
      visualProject: { ...empty.visual, assets: { [asset.id]: asset } },
      historyEntries: [],
      historyCursorSequence: 0,
      dispatchCompound: vi.fn(),
    };
    const get = vi.fn(async () => undefined),
      put = vi.fn(async () => {});
    const restoreNative = vi.fn(async () => ({ ok: true as const }));
    const onExactRelink = vi.fn();
    let restored = false;
    const restoreChannel = 'desktop.media.project.folder.restore-original';
    const invoke = vi.fn(async (name: string, payload: unknown) => {
      if (name === restoreChannel) {
        expect(payload).toEqual({
          version: 1,
          projectId: 'native-project-id',
          assetId: asset.id,
          expectedRevision: 'revision-1',
          dataBase64: Buffer.from(bytes).toString('base64'),
        });
        restored = true;
        return { kind: 'restored', revision: 'revision-1' };
      }
      return restored
        ? { kind: 'available', ...identity }
        : { kind: 'missing', revision: 'revision-1', ...identity };
    });
    bridge(invoke);
    const host = createMissingMediaHost(session, async () => ({ get, put }), undefined, {
      restoreNative,
      onExactRelink,
    });
    const entries = await host.list();
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry).toMatchObject({
      folderRecoveryUnavailable: true,
      folderExactRestoreRevision: 'revision-1',
    });
    expect(await host.relink(entry, new Blob([new Uint8Array(bytes.length)]))).toEqual({
      ok: false,
      reason: 'hash-mismatch',
    });
    expect(restored).toBe(false);
    const file = new Blob([bytes], { type: 'audio/wav' });
    expect(await host.useDifferentFile(entry, file)).toEqual({
      ok: false,
      reason: 'folder-recovery-unavailable',
    });
    expect(await host.relink(entry, file)).toEqual({ ok: true });
    expect(restored).toBe(true);
    expect(await host.list()).toEqual([]);
    expect(onExactRelink).toHaveBeenCalledOnce();
    expect(restoreNative).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(session.dispatchCompound).not.toHaveBeenCalled();
  });

  it('repoints a missing folder asset only after an exact native import receipt and never writes the legacy cache', async () => {
    const empty = createEmptyEditorProject({
      projectId: 'native-project-id',
      title: 'Replacement',
      now: '2026-11-29T00:00:00Z',
      width: 320,
      height: 180,
      fps: 30,
    });
    const timeline = {
      ...empty.timeline,
      compositions: {
        root: {
          ...empty.timeline.compositions.root!,
          tracks: empty.timeline.compositions.root!.tracks.map((track) =>
            track.family === 'audio'
              ? {
                  ...track,
                  clips: [
                    {
                      id: 'fixture-clip',
                      kind: 'video' as const,
                      assetId: asset.id,
                      startUs: 0,
                      durationUs: 1000000,
                      sourceInUs: 0,
                    },
                  ],
                }
              : track,
          ),
        },
      },
    };
    const session = {
      timelineProject: timeline,
      visualProject: { ...empty.visual, assets: { [asset.id]: asset } },
      historyEntries: [],
      historyCursorSequence: 0,
      dispatchCompound: vi.fn((_label: string, _parts: unknown) => {}),
    };
    const get = vi.fn(async () => undefined),
      put = vi.fn(async () => {});
    const newBytes = new TextEncoder().encode('a different original');
    const digest = createHash('sha256').update(newBytes).digest('hex');
    const replacementChannel = 'desktop.media.project.folder.import-replacement';
    const invoke = vi.fn(async (name: string, payload: Record<string, unknown>) => {
      if (name === replacementChannel) {
        expect(session.dispatchCompound).not.toHaveBeenCalled();
        expect(payload).toMatchObject({
          projectId: 'native-project-id',
          assetId: asset.id,
          expectedRevision: 'revision-1',
          sha256: digest,
          bytes: newBytes.length,
          mimeType: 'audio/wav',
          dataBase64: Buffer.from(newBytes).toString('base64'),
        });
        return {
          kind: 'imported',
          revision: 'revision-1',
          replacementId: payload.replacementId,
          sha256: digest,
          bytes: newBytes.length,
        };
      }
      return { kind: 'missing', revision: 'revision-1', ...identity };
    });
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [channel, 'desktop.media.project.folder.restore-original', replacementChannel],
        invoke,
      },
    });
    const host = createMissingMediaHost(session, async () => ({ get, put }));
    const [entry] = await host.list();
    const file = new File([newBytes], 'replacement.wav', { type: 'audio/wav' });
    vi.mocked(describeMedia).mockResolvedValueOnce({ mimeType: 'audio/wav', durationUs: 999_999 });
    expect(await host.useDifferentFile(entry!, file)).toEqual({
      ok: false,
      reason: 'source-boundary',
    });
    expect(invoke.mock.calls.some(([name]) => name === replacementChannel)).toBe(false);
    expect(session.dispatchCompound).not.toHaveBeenCalled();

    const result = await host.useDifferentFile(entry!, file);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.replacementId).toMatch(/^folder-replacement-[a-f0-9]{16}$/);
    expect(session.dispatchCompound).toHaveBeenCalledOnce();
    const change = session.dispatchCompound.mock.calls[0]![1] as {
      document: JoyProjectV1;
      timeline: unknown;
    };
    expect(change.document.assets[asset.id]).toEqual(asset);
    expect(change.document.assets[result.replacementId]).toMatchObject({
      sha256: digest,
      bytes: newBytes.length,
      descriptor: { mimeType: 'audio/wav', durationUs: 2_000_000 },
    });
    expect(change.timeline).toBeDefined();
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('reports cleanup warning when a confirmed streamed replacement cannot apply its edit', async () => {
    const old = { ...asset, bytes: 33 * 1024 * 1024, sha256: 'a'.repeat(64) };
    const empty = createEmptyEditorProject({
      projectId: 'native-project-id',
      title: 'Replacement',
      now: '2026-11-29T00:00:00Z',
      width: 320,
      height: 180,
      fps: 30,
    });
    const timeline = {
      ...empty.timeline,
      compositions: {
        root: {
          ...empty.timeline.compositions.root!,
          tracks: empty.timeline.compositions.root!.tracks.map((track) =>
            track.family === 'audio'
              ? {
                  ...track,
                  clips: [
                    {
                      id: 'fixture-clip',
                      kind: 'video' as const,
                      assetId: old.id,
                      startUs: 0,
                      durationUs: 1000000,
                      sourceInUs: 0,
                    },
                  ],
                }
              : track,
          ),
        },
      },
    };
    const session = {
      timelineProject: timeline,
      visualProject: { ...empty.visual, assets: { [old.id]: old } },
      historyEntries: [],
      historyCursorSequence: 0,
      dispatchCompound: vi.fn(() => {
        throw new Error('Edit refused');
      }),
    };
    const get = vi.fn(async () => undefined),
      put = vi.fn(async () => {});
    const file = new File(['different original'], 'replacement.wav', { type: 'audio/wav' }),
      digest = createHash('sha256').update('different original').digest('hex');
    const replacementChannel = 'desktop.media.project.folder.replacement-stream',
      token = 'a'.repeat(48);
    let replacementId: unknown;
    const invoke = vi.fn(
      async (name: string, payload: Record<string, unknown>): Promise<unknown> => {
        if (name === channel)
          return {
            kind: 'missing',
            revision: 'revision-1',
            sha256: old.sha256,
            bytes: old.bytes,
            mimeType: 'audio/wav',
          };
        expect(name).toBe(replacementChannel);
        const request = payload.request as Record<string, unknown>;
        if (request.action === 'begin-replacement') {
          replacementId = request.replacementId;
          return {
            kind: 'begun',
            token,
            revision: 'revision-1',
            sha256: digest,
            bytes: file.size,
            replacementId,
          };
        }
        if (request.action === 'append') return { kind: 'appended', nextOffset: file.size };
        if (request.action === 'finish')
          return {
            kind: 'imported',
            revision: 'revision-1',
            sha256: digest,
            bytes: file.size,
            replacementId,
            cleanupWarning: true,
          };
        throw new Error('Unexpected request');
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          channel,
          'desktop.media.project.folder.preview.release',
          'desktop.media.project.folder.recovery',
          'desktop.media.project.folder.import-replacement',
          replacementChannel,
        ],
        invoke,
      },
    });
    const host = createMissingMediaHost(session, async () => ({ get, put }));
    const [entry] = await host.list();
    expect(await host.useDifferentFile(entry!, file)).toEqual({
      ok: false,
      reason: 'folder-replacement-kept',
      cleanupWarning: true,
    });
    expect(session.dispatchCompound).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('keeps exact folder restore unavailable if the catalog is unchecked', async () => {
    const cache = { get: vi.fn(async () => undefined), put: vi.fn(async () => {}) };
    const entries = await deriveMissingMedia({ [asset.id]: asset }, cache, undefined, {
      catalogUnchecked: true,
      folderProbe: async () => ({ kind: 'missing', revision: 'revision-1' }),
    });
    expect(entries).toMatchObject([
      { folderRecoveryUnavailable: true, reason: 'folder-unavailable' },
    ]);
    expect(entries[0]!.folderExactRestoreRevision).toBeUndefined();
  });

  it('refuses unsupported folder recovery before native restore, cache writes or document changes', async () => {
    const empty = createEmptyEditorProject({
      projectId: 'native-project-id',
      title: 'Folder preview',
      now: '2026-11-29T00:00:00Z',
      width: 320,
      height: 180,
      fps: 30,
    });
    const timeline = {
      ...empty.timeline,
      compositions: {
        root: {
          ...empty.timeline.compositions.root!,
          tracks: empty.timeline.compositions.root!.tracks.map((track) =>
            track.family === 'audio'
              ? {
                  ...track,
                  clips: [
                    {
                      id: 'fixture-clip',
                      kind: 'video' as const,
                      assetId: asset.id,
                      startUs: 0,
                      durationUs: 1000000,
                      sourceInUs: 0,
                    },
                  ],
                }
              : track,
          ),
        },
      },
    };
    const session = {
      timelineProject: timeline,
      visualProject: { ...empty.visual, assets: { [asset.id]: asset } },
      historyEntries: [],
      historyCursorSequence: 0,
      dispatchCompound: vi.fn(),
    };
    const get = vi.fn(async () => new Blob([bytes]));
    const put = vi.fn(async () => {});
    const restoreNative = vi.fn(async () => ({ ok: true as const }));
    const fetchShippedSample = vi.fn(async () => new Blob([bytes]));
    const invoke = vi.fn(async () => ({ kind: 'unavailable' }));
    bridge(invoke);
    const host = createMissingMediaHost(session, async () => ({ get, put }), undefined, {
      restoreNative,
      fetchShippedSample,
    });
    const entries = await host.list();
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.folderRecoveryUnavailable).toBe(true);
    const file = new Blob([bytes], { type: 'audio/wav' });
    for (const recover of [
      () => host.relink(entry, file),
      () => host.useDifferentFile(entry, file),
      () => host.useCachedFile(entry),
      () => host.useShippedSample(entry),
    ])
      expect(await recover()).toEqual({ ok: false, reason: 'folder-recovery-unavailable' });
    const matched = await host.matchFiles([{ file, fileName: 'original.wav' }]);
    expect(matched.matches).toEqual([]);
    expect(matched.unresolvedAssetIds).toContain(asset.id);
    expect(restoreNative).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(fetchShippedSample).not.toHaveBeenCalled();
    expect(session.dispatchCompound).not.toHaveBeenCalled();
  });

  it('uses verified folder availability for missing-media rows and preserves a known unavailable entry', async () => {
    const cache = { get: vi.fn(async () => new Blob([bytes])), put: vi.fn(async () => {}) };
    const assets = { [asset.id]: asset };
    expect(
      await deriveMissingMedia(assets, cache, undefined, { folderProbe: async () => 'available' }),
    ).toEqual([]);
    expect(cache.get).not.toHaveBeenCalled();
    const entries = await deriveMissingMedia(assets, cache, undefined, {
      folderProbe: async () => 'unavailable',
    });
    expect(entries).toMatchObject([{ assetId: asset.id, reason: 'folder-unavailable' }]);
    const libraryId = 'joylib-' + 'a'.repeat(64);
    const retained = [{ ...entries[0]!, assetId: libraryId, record: { ...asset, id: libraryId } }];
    const fetchFile = vi.fn(async () => ({ ok: true }));
    expect(
      await withoutLibraryServedEntries(retained, { isDesktop: () => true, fetchFile }),
    ).toEqual(retained);
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it('relinks an unavailable folder asset via desktop folder stream import and repoints clips (BUG-P11-JC-19)', async () => {
    const empty = createEmptyEditorProject({
      projectId: 'native-project-id',
      title: 'Folder relink',
      now: '2026-12-24T00:00:00Z',
      width: 320,
      height: 180,
      fps: 30,
    });
    const timeline = {
      ...empty.timeline,
      compositions: {
        root: {
          ...empty.timeline.compositions.root!,
          tracks: empty.timeline.compositions.root!.tracks.map((track) =>
            track.family === 'audio'
              ? {
                  ...track,
                  clips: [
                    {
                      id: 'fixture-clip',
                      kind: 'video' as const,
                      assetId: asset.id,
                      startUs: 0,
                      durationUs: 1_000_000,
                      sourceInUs: 0,
                    },
                  ],
                }
              : track,
          ),
        },
      },
    };
    const session = {
      timelineProject: timeline,
      visualProject: { ...empty.visual, assets: { [asset.id]: asset } },
      historyEntries: [],
      historyCursorSequence: 0,
      dispatchCompound: vi.fn(),
    };
    const token = 'a'.repeat(48);
    let begunAssetId = '';
    const invoke = vi.fn(async (ch: string, payload: Record<string, unknown>) => {
      if (ch === channel) return { kind: 'unavailable' };
      if (ch === 'desktop.media.project.folder.import-stream') {
        const req = payload.request as Record<string, unknown>;
        if (req.action === 'inspect') return { kind: 'ready', revision: 'rev-folder-1' };
        if (req.action === 'begin-import') {
          begunAssetId = String(req.assetId);
          return {
            kind: 'begun',
            token,
            revision: 'rev-folder-1',
            assetId: begunAssetId,
            sha256: req.sha256,
            bytes: req.bytes,
          };
        }
        if (req.action === 'append') return { kind: 'appended', nextOffset: bytes.length };
        if (req.action === 'finish') {
          return {
            kind: 'added',
            revision: 'rev-folder-1',
            assetId: begunAssetId,
            sha256,
            bytes: bytes.length,
          };
        }
      }
      return { kind: 'unavailable' };
    });
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          channel,
          'desktop.media.project.folder.preview.release',
          'desktop.media.project.folder.import-stream',
        ],
        invoke,
      },
    });
    const host = createMissingMediaHost(session, async () => ({
      get: vi.fn(async () => undefined),
      put: vi.fn(async () => {}),
    }));
    const entries = await host.list();
    expect(entries).toHaveLength(1);
    const chosen = new File([bytes], 'original.wav', { type: 'audio/wav' });
    const outcome = await host.useDifferentFile(entries[0]!, chosen);
    expect(outcome).toMatchObject({ ok: true, clipCount: 1 });
    if (outcome.ok) {
      expect(outcome.replacementId).toMatch(/^folder-import-[a-f0-9]{32}$/);
    }
    expect(session.dispatchCompound).toHaveBeenCalledTimes(1);
  });
});
