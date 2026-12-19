import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import type { BrowserAsset } from './control-plane-client.js';
import { ProjectMediaResolver } from './project-media-resolver.js';
import { clearMediaSource } from './media-object-url.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';

/**
 * A Blob that refuses the whole-file read. Only sliced reads are possible, so a
 * descriptor digest can only be verified without copying the file into one buffer.
 */
class WholeFileReadForbiddenBlob extends Blob {
  override async arrayBuffer(): Promise<ArrayBuffer> {
    throw new Error('whole-file read is not allowed');
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function catalogAsset(sha256: string, bytes: number): BrowserAsset {
  return {
    id: 'media-1',
    projectId: 'project-1',
    kind: 'video',
    displayName: 'clip.mp4',
    sha256,
    bytes,
    descriptor: { mimeType: 'video/mp4' },
    createdAt: 0,
    cloudBacked: false,
  };
}

/** A project whose own record names `media-1` by the checksum and size of `text`. */
function projectNaming(text: string, assetId = 'media-1'): JoyProjectV1 {
  const bytes = new TextEncoder().encode(text);
  return {
    assets: {
      [assetId]: {
        id: assetId,
        kind: 'video',
        displayName: 'clip.mp4',
        sha256: sha256Hex(bytes),
        bytes: bytes.byteLength,
        descriptor: { mimeType: 'video/mp4' },
      },
    },
  } as unknown as JoyProjectV1;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('ProjectMediaResolver', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('pins OPFS bytes verified by an unbound project record and revokes their URL with the resolver', async () => {
    const text = 'imported original';
    const assetId = 'joylib-' + sha256Hex(new TextEncoder().encode(text));
    const blob = new Blob([text], { type: 'video/mp4' });
    const get = vi.fn(async () => blob);
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:verified-local');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const resolver = new ProjectMediaResolver({
      projectId: 'native-head',
      project: projectNaming(text, assetId),
      client: { assets: vi.fn(async () => []) },
      originalCache: { get },
    });
    const source = await resolver.resolveVerifiedLocalPreview(assetId);
    expect(source).toEqual({ url: 'blob:verified-local', mimeType: 'video/mp4', source: 'opfs' });
    expect(create).toHaveBeenCalledWith(blob);
    await expect(resolver.resolveVerifiedLocalPreview(assetId)).resolves.toBe(source);
    expect(get).toHaveBeenCalledOnce();
    expect(resolver.ownsUrl(source.url)).toBe(true);
    resolver.clear();
    expect(revoke).toHaveBeenCalledWith(source.url);
    expect(resolver.ownsUrl(source.url)).toBe(false);
  });

  it.each([undefined, new Blob(['tampered'])])(
    'refuses missing or wrong pinned bytes even when a shared catalog URL is already cached',
    async (blob) => {
      const text = 'authored';
      const digest = sha256Hex(new TextEncoder().encode(text));
      const assetId = 'joylib-' + digest;
      vi.stubGlobal('window', { joyDesktop: { channels: [] } });
      const create = vi.spyOn(URL, 'createObjectURL');
      const resolver = new ProjectMediaResolver({
        projectId: 'native-head',
        project: projectNaming(text, assetId),
        client: { assets: vi.fn(async () => [{ ...catalogAsset(digest, 8), id: assetId }]) },
        originalCache: { get: vi.fn(async () => blob) },
      });
      await expect(resolver.resolve(assetId)).resolves.toMatchObject({ source: 'desktop' });
      await expect(resolver.resolveVerifiedLocalPreview(assetId)).rejects.toThrow(
        /unavailable|changed/,
      );
      expect(create).not.toHaveBeenCalled();
    },
  );

  it('invalidates a pending local read on clear without creating or caching a stale URL', async () => {
    const local = deferred<Blob | undefined>();
    const get = vi.fn(() => local.promise);
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:stale');
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      project: projectNaming('fresh'),
      controlPlaneReady: false,
      client: {
        assets: vi.fn(async () => []),
      },
      originalCache: { get },
    });

    const pending = resolver.resolve('media-1');
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    resolver.clear();
    const invalidated = expect(pending).rejects.toThrow('invalidated');
    local.resolve(new Blob(['old'], { type: 'video/mp4' }));
    await invalidated;
    expect(create).not.toHaveBeenCalled();

    const fresh = new Blob(['fresh'], { type: 'video/mp4' });
    get.mockResolvedValue(fresh);
    create.mockReturnValue('blob:fresh');
    await expect(resolver.resolve('media-1')).resolves.toMatchObject({ url: 'blob:fresh' });
    expect(get).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledExactlyOnceWith(fresh);
    resolver.clear();
  });

  it('releases a preview media element before resolver clear revokes its URL', async () => {
    let source = '';
    const events: string[] = [];
    const video = {
      pause: () => events.push('pause'),
      removeAttribute: (name: string) => {
        if (name === 'src') source = '';
        events.push(name === 'src' ? 'remove-src' : 'remove-poster');
      },
      load: () => events.push('load'),
      getAttribute: (name: string) => (name === 'src' ? source : null),
    } as unknown as HTMLVideoElement;
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      expect(source).toBe('');
      events.push(`revoke:${url}`);
    });
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      project: projectNaming('preview'),
      controlPlaneReady: false,
      client: {
        assets: vi.fn(async () => []),
      },
      originalCache: { get: vi.fn(async () => new Blob(['preview'], { type: 'video/mp4' })) },
    });

    const resolved = await resolver.resolve('media-1');
    source = resolved.url;
    resolver.clear(() => clearMediaSource(video));

    expect(events).toEqual(['pause', 'remove-src', 'remove-poster', 'load', 'revoke:blob:preview']);
  });

  it('preserves concurrent deduplication in the new epoch when an older request settles', async () => {
    const oldRead = deferred<Blob | undefined>();
    const currentRead = deferred<Blob | undefined>();
    const get = vi.fn().mockReturnValueOnce(oldRead.promise).mockReturnValue(currentRead.promise);
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:current');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      project: projectNaming('current'),
      controlPlaneReady: false,
      client: {
        assets: vi.fn(async () => []),
      },
      originalCache: { get },
    });

    const oldRequest = resolver.resolve('media-1');
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    resolver.clear();
    const currentRequest = resolver.resolve('media-1');
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    const invalidated = expect(oldRequest).rejects.toThrow('invalidated');
    oldRead.resolve(new Blob(['old'], { type: 'video/mp4' }));
    await invalidated;
    const duplicateRequest = resolver.resolve('media-1');
    currentRead.resolve(new Blob(['current'], { type: 'video/mp4' }));
    const current = await currentRequest;
    expect(await duplicateRequest).toBe(current);
    expect(await resolver.resolve('media-1')).toBe(current);
    expect(get).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
    resolver.clear();
    resolver.clear();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:current');
  });

  it('prefers OPFS bytes and reuses the object URL', async () => {
    const blob = new Blob(['local'], { type: 'video/mp4' });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      project: projectNaming('local'),
      client: {
        assets: vi.fn(async () => []),
      },
      originalCache: { get: vi.fn(async () => blob) },
    });

    await expect(resolver.resolve('media-1')).resolves.toEqual({
      url: 'blob:local',
      mimeType: 'video/mp4',
      source: 'opfs',
    });
    await expect(resolver.resolve('media-1')).resolves.toBe(await resolver.resolve('media-1'));
    resolver.clear();
    expect(revoke).toHaveBeenCalledWith('blob:local');
    create.mockRestore();
    revoke.mockRestore();
  });

  it('verifies a matching descriptor sha256 without reading the whole blob', async () => {
    const bytes = new TextEncoder().encode('local-bytes-never-read-whole');
    const blob = new WholeFileReadForbiddenBlob([bytes], { type: 'video/mp4' });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      client: {
        assets: vi.fn(async () => [catalogAsset(sha256Hex(bytes), bytes.byteLength)]),
      },
      originalCache: { get: vi.fn(async () => blob) },
    });

    await expect(resolver.resolve('media-1')).resolves.toEqual({
      url: 'blob:local',
      mimeType: 'video/mp4',
      source: 'opfs',
    });
    expect(create).toHaveBeenCalledExactlyOnceWith(blob);
    resolver.clear();
  });

  it('hashes a file larger than one slice in bounded slices and never as one read', async () => {
    // Larger than the 8 MiB hashing slice, so a whole-file read through a slice would show up as an oversized slice.
    const bytes = new Uint8Array(20 * 1024 * 1024).fill(7);
    const sliceSizes: number[] = [];
    class SliceRecordingBlob extends WholeFileReadForbiddenBlob {
      override slice(start?: number, end?: number, contentType?: string): Blob {
        const part = super.slice(start, end, contentType);
        sliceSizes.push(part.size);
        return part;
      }
    }
    const blob = new SliceRecordingBlob([bytes], { type: 'video/mp4' });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      client: {
        assets: vi.fn(async () => [catalogAsset(sha256Hex(bytes), bytes.byteLength)]),
      },
      originalCache: { get: vi.fn(async () => blob) },
    });

    await expect(resolver.resolve('media-1')).resolves.toMatchObject({ source: 'opfs' });
    expect(sliceSizes.length).toBeGreaterThan(1);
    expect(Math.max(...sliceSizes)).toBeLessThanOrEqual(8 * 1024 * 1024);
    resolver.clear();
  });

  it('rejects a local blob whose digest does not match the descriptor', async () => {
    const bytes = new TextEncoder().encode('local-bytes-never-read-whole');
    const blob = new WholeFileReadForbiddenBlob([bytes], { type: 'video/mp4' });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const actual = sha256Hex(bytes);
    const wrong = actual.startsWith('a') ? `b${actual.slice(1)}` : `a${actual.slice(1)}`;
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      client: {
        assets: vi.fn(async () => [catalogAsset(wrong, bytes.byteLength)]),
      },
      originalCache: { get: vi.fn(async () => blob) },
    });

    await expect(resolver.resolve('media-1')).rejects.toThrow(
      'Media clip.mp4 is unavailable in the local cache',
    );
    expect(create).not.toHaveBeenCalled();
    resolver.clear();
  });

  it('provides only owner-authorized local bytes to the observation host', async () => {
    const blob = new Blob(['local-observation'], { type: 'video/mp4' });
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      project: projectNaming('local-observation'),
      client: {
        assets: vi.fn(async () => []),
      },
      originalCache: { get: vi.fn(async () => blob) },
    });

    await expect(resolver.resolveObservationSource('media-1')).resolves.toEqual({
      blob,
      mimeType: 'video/mp4',
      source: 'opfs',
    });
    resolver.clear();
  });

  it('does not reinterpret a shipped sample URL as local user observation bytes', async () => {
    const resolver = new ProjectMediaResolver({
      projectId: 'signed-out-project',
      project: {
        assets: {
          'asset-intro': {
            id: 'asset-intro',
            kind: 'video',
            displayName: 'Intro',
            sha256: '251bfbd224c94447c39fbd8f5d58b58130e9c773e6a304a3de6e74f5325b66a7',
            bytes: 466_206,
          },
        },
      } as unknown as JoyProjectV1,
      controlPlaneReady: false,
      client: {
        assets: vi.fn(async () => []),
      },
      originalCache: { get: vi.fn(async () => undefined) },
    });

    await expect(resolver.resolveObservationSource('asset-intro')).rejects.toThrow(
      'trusted local observation bytes',
    );
  });

  it('correctly reports owned URLs and consumer elements, detaching only when owned', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:owned-url');
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      project: projectNaming('data'),
      controlPlaneReady: false,
      client: {
        assets: vi.fn(async () => []),
      },
      originalCache: { get: vi.fn(async () => new Blob(['data'], { type: 'video/mp4' })) },
    });

    expect(resolver.ownsUrl(null)).toBe(false);
    expect(resolver.ownsUrl('blob:unresolved')).toBe(false);

    const resolved = await resolver.resolve('media-1');
    expect(resolved.url).toBe('blob:owned-url');
    expect(resolver.ownsUrl('blob:owned-url')).toBe(true);
    expect(resolver.ownsUrl('blob:other-url')).toBe(false);

    let ownedSrc: string | null = 'blob:owned-url';
    const ownedElement = {
      getAttribute: (name: string) => (name === 'src' ? ownedSrc : null),
      removeAttribute: (name: string) => {
        if (name === 'src') ownedSrc = null;
      },
      pause: vi.fn(),
      load: vi.fn(),
    } as unknown as HTMLVideoElement;

    let otherSrc: string | null = 'blob:other-url';
    const otherElement = {
      getAttribute: (name: string) => (name === 'src' ? otherSrc : null),
      removeAttribute: (name: string) => {
        if (name === 'src') otherSrc = null;
      },
      pause: vi.fn(),
      load: vi.fn(),
    } as unknown as HTMLVideoElement;

    expect(resolver.ownsConsumer(null)).toBe(false);
    expect(resolver.ownsConsumer(ownedElement)).toBe(true);
    expect(resolver.ownsConsumer(otherElement)).toBe(false);

    expect(resolver.detachConsumerIfOwned(otherElement)).toBe(false);
    expect(otherSrc).toBe('blob:other-url');

    expect(resolver.detachConsumerIfOwned(ownedElement)).toBe(true);
    expect(ownedSrc).toBeNull();

    resolver.clear();
  });

  it('detaches a detached video element holding a resolved URL on clear', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:detached-partner');
    const revokedUrls: string[] = [];
    let detachedSrc: string | null = null;
    const detachedVideo = {
      getAttribute: (name: string) => (name === 'src' ? detachedSrc : null),
      removeAttribute: (name: string) => {
        if (name === 'src') detachedSrc = null;
      },
      pause: vi.fn(),
      load: vi.fn(),
    } as unknown as HTMLVideoElement;

    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      expect(detachedSrc).toBeNull();
      revokedUrls.push(url);
    });

    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      project: projectNaming('data'),
      controlPlaneReady: false,
      client: {
        assets: vi.fn(async () => []),
      },
      originalCache: { get: vi.fn(async () => new Blob(['data'], { type: 'video/mp4' })) },
    });

    const resolved = await resolver.resolve('media-1');
    detachedSrc = resolved.url;
    expect(resolver.ownsConsumer(detachedVideo)).toBe(true);

    resolver.clear(() => {
      expect(resolver.detachConsumerIfOwned(detachedVideo)).toBe(true);
      expect(detachedSrc).toBeNull();
    });

    expect(revokedUrls).toEqual(['blob:detached-partner']);
  });

  it('resolves a desktop-library asset without requiring an OPFS renderer copy', async () => {
    vi.stubGlobal('window', { joyDesktop: {} });
    const id = `joylib-${'a'.repeat(64)}`;
    const asset: BrowserAsset = {
      ...catalogAsset('a'.repeat(64), 12),
      id,
      displayName: 'clip.mp4',
    };
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      controlPlaneReady: true,
      client: { assets: vi.fn(async () => [asset]) },
      originalCache: { get: vi.fn(async () => undefined) },
    });

    await expect(resolver.resolve(id)).resolves.toEqual({
      url: `joy-asset://library/video/${id}`,
      mimeType: 'video/mp4',
      source: 'desktop',
    });
    resolver.clear();
  });
});

describe('export resolver lifetime', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it('keeps the export OPFS source usable after the live preview resolver clears', async () => {
    const blob = new Blob(['snapshot'], { type: 'video/mp4' });
    const create = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:preview')
      .mockReturnValueOnce('blob:export');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const preview = new ProjectMediaResolver({
      projectId: 'project-1',
      project: projectNaming('snapshot'),
      controlPlaneReady: false,
      client: { assets: vi.fn(async () => []) },
      originalCache: { get: vi.fn(async () => blob) },
    });
    const exportResolver = preview.forkForProject(projectNaming('snapshot'));
    await preview.resolve('media-1');
    const exportSource = await exportResolver.resolve('media-1');
    preview.clear();
    expect(revoke).not.toHaveBeenCalledWith(exportSource.url);
    expect(await exportResolver.resolve('media-1')).toEqual(exportSource);
    exportResolver.clear();
    expect(revoke).toHaveBeenCalledWith(exportSource.url);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('keeps an export lookup pending when the preview resolver is cleared', async () => {
    const local = deferred<Blob | undefined>();
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:export-pending');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const preview = new ProjectMediaResolver({
      projectId: 'project-1',
      project: projectNaming('snapshot'),
      controlPlaneReady: false,
      client: { assets: vi.fn(async () => []) },
      originalCache: { get: () => local.promise },
    });
    const exportResolver = preview.forkForProject(projectNaming('snapshot'));
    const pending = exportResolver.resolve('media-1');
    preview.clear();
    local.resolve(new Blob(['snapshot'], { type: 'video/mp4' }));
    expect((await pending).url).toBe('blob:export-pending');
    expect(revoke).not.toHaveBeenCalled();
    exportResolver.clear();
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith('blob:export-pending');
  });

  it('checks a retained export fallback against the frozen project integrity claim', async () => {
    const preview = new ProjectMediaResolver({
      projectId: 'project-1',
      project: projectNaming('original'),
      controlPlaneReady: false,
      client: { assets: vi.fn(async () => []) },
      originalCache: { get: async () => undefined },
    });
    const create = vi.spyOn(URL, 'createObjectURL');
    const exportResolver = preview.forkForProject(projectNaming('original'), {
      get: async () => new Blob(['different']),
    });
    await expect(exportResolver.resolve('media-1')).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
    exportResolver.clear();
  });

  it('keeps the shipped reference usable independently of preview resolver cleanup', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const preview = new ProjectMediaResolver({
      projectId: 'project-1',
      project: INITIAL_EDITOR_PROJECT,
      controlPlaneReady: false,
      client: { assets: vi.fn(async () => []) },
      originalCache: { get: async () => undefined },
    });
    const exportResolver = preview.forkForProject(structuredClone(INITIAL_EDITOR_PROJECT));
    const source = await exportResolver.resolve('asset-intro');
    expect(source.source).toBe('reference');
    await preview.resolve('asset-intro');
    preview.clear();
    expect(await exportResolver.resolve('asset-intro')).toEqual(source);
    expect(revoke).not.toHaveBeenCalled();
    exportResolver.clear();
  });

  it('retains V1 preview video frame across non-asset text edits and clears when active clip changes (BUG-QA-10)', async () => {
    const mod = (await import('./project-media-resolver.js')) as Record<string, unknown>;
    const shouldRetain = mod.shouldRetainPreviewVideoFrame as
      | ((input: {
          readonly previousProjectId: string | undefined;
          readonly nextProjectId: string;
          readonly previousClipId: string | undefined;
          readonly nextClipId: string | undefined;
        }) => boolean)
      | undefined;
    expect(typeof shouldRetain).toBe('function');
    expect(
      shouldRetain!({
        previousProjectId: 'proj-1',
        nextProjectId: 'proj-1',
        previousClipId: 'v1-hero',
        nextClipId: 'v1-hero',
      }),
    ).toBe(true);
    expect(
      shouldRetain!({
        previousProjectId: 'proj-1',
        nextProjectId: 'proj-2',
        previousClipId: 'v1-hero',
        nextClipId: 'v1-hero',
      }),
    ).toBe(false);
    expect(
      shouldRetain!({
        previousProjectId: 'proj-1',
        nextProjectId: 'proj-1',
        previousClipId: 'v1-hero',
        nextClipId: undefined,
      }),
    ).toBe(false);
    expect(
      shouldRetain!({
        previousProjectId: 'proj-1',
        nextProjectId: 'proj-1',
        previousClipId: 'v1-hero',
        nextClipId: 'v1-cutaway',
      }),
    ).toBe(false);
  });
});
