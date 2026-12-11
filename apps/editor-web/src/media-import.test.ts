import { describe, expect, it, vi } from 'vitest';
import type {
  BrowserAsset,
  BrowserAssetRegistration,
  BrowserMediaDescriptor,
} from './control-plane-client.js';
import {
  describeMedia,
  importDroppedMediaFiles,
  importMediaFile,
  normalizedMimeType,
  sniffMediaMimeType,
  type MediaImportOptions,
} from './media-import.js';
import { importLibraryFolderAssetToProject } from './owned-library-import.js';

function installDroppedFileBridge(batch: {
  readonly tickets: readonly {
    readonly kind: 'local-file';
    readonly id: string;
    readonly displayName: string;
    readonly mediaKind: 'video' | 'audio' | 'image';
    readonly mimeType: string;
    readonly sourceIndex: number;
  }[];
  readonly folderDepth: 1;
  readonly folderCount: number;
}) {
  const listeners: ((progress: {
    ticketId: string;
    stage: 'hash' | 'store';
    ratio: number;
  }) => void)[] = [];
  const bridge = {
    channels: [],
    invoke: vi.fn(async () => undefined),
    importDroppedFiles: vi.fn(async () => batch),
    onDroppedImportProgress: vi.fn((listener) => {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    }),
  };
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    value: { joyDesktop: bridge },
    configurable: true,
    writable: true,
  });
  return {
    bridge,
    listeners,
    restore() {
      if (priorWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
      else Object.defineProperty(globalThis, 'window', priorWindow);
    },
  };
}

describe('importMediaFile', () => {
  it('imports verified media through the native folder target without opening the shared cache', async () => {
    const input = new File(['folder media payload'], 'clip.wav', { type: 'audio/wav' });
    const sha256 = await digest(input),
      assetId = 'folder-import-' + '1'.repeat(32),
      token = 'a'.repeat(48);
    const calls: Record<string, unknown>[] = [];
    const invoke = vi.fn(
      async (channel: string, payload: { projectId: string; request: Record<string, unknown> }) => {
        expect(channel).toBe('desktop.media.project.folder.import-stream');
        expect(payload.projectId).toBe('native-editor-id');
        const req = payload.request;
        calls.push(req);
        if (req.action === 'inspect') return { kind: 'ready', revision: 'r1' };
        if (req.action === 'begin-import')
          return { kind: 'begun', assetId, token, revision: 'r1', sha256, bytes: input.size };
        if (req.action === 'append') return { kind: 'appended', nextOffset: input.size };
        return { kind: 'added', assetId, revision: 'r1', sha256, bytes: input.size };
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
        ],
        invoke,
      },
    });
    const cache = { put: vi.fn(async () => undefined) };
    try {
      const result = await importMediaFile({
        projectId: 'cloud-binding',
        projectTitle: 'Project',
        file: input,
        assetId,
        folderTarget: { projectId: 'native-editor-id', stillCurrent: () => true },
        originalAssetCache: cache,
        describeMedia: async () => ({ mimeType: 'audio/wav', durationUs: 1000 }),
      });
      expect(result).toMatchObject({
        id: assetId,
        projectId: 'native-editor-id',
        sha256,
        bytes: input.size,
        cloudBacked: false,
      });
      expect(calls.map((c) => c.action)).toEqual(['inspect', 'begin-import', 'append', 'finish']);
      expect(calls[1]).toMatchObject({
        assetId,
        expectedRevision: 'r1',
        mediaKind: 'audio',
        sha256,
      });
      expect(cache.put).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('cancels an admitted folder import before publication and never opens shared media', async () => {
    const input = new File(['folder payload'], 'clip.wav', { type: 'audio/wav' });
    const sha256 = await digest(input),
      assetId = 'folder-import-' + '2'.repeat(32),
      token = 'a'.repeat(48),
      controller = new AbortController();
    const actions: string[] = [];
    const invoke = vi.fn(
      async (_channel: string, payload: { request: Record<string, unknown> }) => {
        const action = String(payload.request.action);
        actions.push(action);
        if (action === 'inspect') return { kind: 'ready', revision: 'r1' };
        if (action === 'begin-import')
          return { kind: 'begun', assetId, token, revision: 'r1', sha256, bytes: input.size };
        if (action === 'append') {
          controller.abort();
          return { kind: 'appended', nextOffset: input.size };
        }
        if (action === 'abort') return { kind: 'discarded' };
        throw new Error('Unexpected publication');
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
        ],
        invoke,
      },
    });
    const cache = { put: vi.fn(async () => undefined) };
    try {
      await expect(
        importMediaFile({
          projectId: 'cloud',
          projectTitle: 'P',
          file: input,
          assetId,
          folderTarget: {
            projectId: 'native',
            stillCurrent: () => true,
            signal: controller.signal,
            allowUnboundLegacy: true,
          },
          originalAssetCache: cache,
          describeMedia: async () => ({ mimeType: 'audio/wav' }),
        }),
      ).rejects.toThrow('cancelled');
      expect(actions).toEqual(['inspect', 'begin-import', 'append', 'abort']);
      expect(cache.put).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('reports unconfirmed folder publication with the exact identity without shared fallback', async () => {
    const input = new File(['folder payload'], 'clip.wav', { type: 'audio/wav' });
    const sha256 = await digest(input),
      assetId = 'folder-import-' + '3'.repeat(32),
      token = 'a'.repeat(48);
    const actions: string[] = [];
    const invoke = vi.fn(
      async (_channel: string, payload: { request: Record<string, unknown> }) => {
        const action = String(payload.request.action);
        actions.push(action);
        if (action === 'inspect') return { kind: 'ready', revision: 'r1' };
        if (action === 'begin-import')
          return { kind: 'begun', assetId, token, revision: 'r1', sha256, bytes: input.size };
        if (action === 'append') return { kind: 'appended', nextOffset: input.size };
        if (action === 'finish')
          return {
            kind: 'added',
            assetId: 'folder-import-' + '4'.repeat(32),
            revision: 'r1',
            sha256,
            bytes: input.size,
          };
        throw new Error('Unexpected abort after publication');
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
        ],
        invoke,
      },
    });
    const cache = { put: vi.fn(async () => undefined) };
    try {
      await expect(
        importMediaFile({
          projectId: 'cloud',
          projectTitle: 'P',
          file: input,
          assetId,
          folderTarget: { projectId: 'native', stillCurrent: () => true, allowUnboundLegacy: true },
          originalAssetCache: cache,
          describeMedia: async () => ({ mimeType: 'audio/wav' }),
        }),
      ).rejects.toThrow('Folder publication unconfirmed for ' + assetId);
      expect(actions).toEqual(['inspect', 'begin-import', 'append', 'finish']);
      expect(cache.put).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each(['cancel', 'switch', 'throw', 'microtask-cancel', 'microtask-switch'] as const)(
    'does not let a completion observer override a confirmed import (%s)',
    async (mode) => {
      const input = new File(['folder payload'], 'clip.wav', { type: 'audio/wav' });
      const sha256 = await digest(input),
        assetId = 'folder-import-' + '5'.repeat(32),
        token = 'a'.repeat(48),
        controller = new AbortController();
      let current = true;
      const actions: string[] = [];
      const invoke = vi.fn(
        async (_channel: string, payload: { request: Record<string, unknown> }) => {
          const action = String(payload.request.action);
          actions.push(action);
          if (action === 'inspect') return { kind: 'ready', revision: 'r1' };
          if (action === 'begin-import')
            return { kind: 'begun', assetId, token, revision: 'r1', sha256, bytes: input.size };
          if (action === 'append') return { kind: 'appended', nextOffset: input.size };
          if (action === 'finish')
            return {
              kind: 'added',
              assetId,
              revision: 'r1',
              sha256,
              bytes: input.size,
              cleanupWarning: true,
            };
          throw new Error('Unexpected abort after publication');
        },
      );
      vi.stubGlobal('window', {
        location: { origin: 'joy-media-app://renderer' },
        joyDesktop: {
          channels: [
            'desktop.media.project.folder.import-stream',
            'desktop.media.project.folder.preview',
            'desktop.media.project.folder.preview.release',
          ],
          invoke,
        },
      });
      const cache = { put: vi.fn(async () => undefined) };
      try {
        const imported = importMediaFile({
          projectId: 'cloud',
          projectTitle: 'P',
          file: input,
          assetId,
          folderTarget: {
            projectId: 'native',
            stillCurrent: () => current,
            signal: controller.signal,
          },
          originalAssetCache: cache,
          describeMedia: async () => ({ mimeType: 'audio/wav' }),
          onProgress: ({ ratio }) => {
            if (ratio !== 1) return;
            if (mode === 'cancel') controller.abort();
            if (mode === 'switch') current = false;
            if (mode === 'microtask-cancel') queueMicrotask(() => controller.abort());
            if (mode === 'microtask-switch')
              queueMicrotask(() => {
                current = false;
              });
            throw new Error('Observer failed');
          },
        });
        if (mode === 'throw')
          await expect(imported).resolves.toMatchObject({ id: assetId, sha256 });
        else
          await expect(imported).rejects.toThrow(
            'verified original ' + assetId + ' retained without attaching; staging cleanup pending',
          );
        expect(actions).toEqual(['inspect', 'begin-import', 'append', 'finish']);
        expect(cache.put).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it('fails closed on an unavailable folder inspection rather than writing to shared media', async () => {
    const invoke = vi.fn(async () => ({ kind: 'unavailable' }));
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
        ],
        invoke,
      },
    });
    const cache = { put: vi.fn(async () => undefined) };
    try {
      await expect(
        importMediaFile({
          projectId: 'cloud',
          projectTitle: 'P',
          file: new File(['data'], 'clip.wav', { type: 'audio/wav' }),
          folderTarget: { projectId: 'native', stillCurrent: () => true },
          originalAssetCache: cache,
        }),
      ).rejects.toThrow('no shared library fallback');
      expect(cache.put).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('refuses an unbound folder target without explicit legacy permission', async () => {
    const invoke = vi.fn(async () => ({ kind: 'unbound' }));
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
        ],
        invoke,
      },
    });
    const cache = { put: vi.fn(async () => undefined) };
    try {
      await expect(
        importMediaFile({
          projectId: 'cloud',
          projectTitle: 'P',
          file: new File(['data'], 'clip.wav', { type: 'audio/wav' }),
          folderTarget: { projectId: 'native', stillCurrent: () => true },
          originalAssetCache: cache,
        }),
      ).rejects.toThrow('no shared library fallback');
      expect(cache.put).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('preserves an authoritative unbound legacy import with explicit permission', async () => {
    const invoke = vi.fn(async () => ({ kind: 'unbound' }));
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
        ],
        invoke,
      },
    });
    const cache = { put: vi.fn(async () => undefined) };
    const client = {
      ensureProject: vi.fn(async () => undefined),
      registerAsset: vi.fn(async (_id: string, asset: BrowserAssetRegistration) =>
        browserAsset(asset),
      ),
      assets: vi.fn(async () => []),
      uploadAssetOriginal: vi.fn(async (_id: string, asset: BrowserAsset) => asset),
    };
    try {
      await importMediaFile({
        projectId: 'cloud',
        projectTitle: 'P',
        file: new File(['data'], 'clip.wav', { type: 'audio/wav' }),
        folderTarget: { projectId: 'native', stillCurrent: () => true, allowUnboundLegacy: true },
        originalAssetCache: cache,
        client,
        describeMedia: async () => ({ mimeType: 'audio/wav' }),
      });
      expect(client.ensureProject).toHaveBeenCalledWith('cloud', 'P');
      expect(cache.put).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses the content-addressed asset ID for registration and the original cache by default', async () => {
    const input = new File(['content-addressed bytes'], 'clip.mp4', { type: 'video/mp4' });
    const sha256 = await digest(input);
    const registered: BrowserAssetRegistration[] = [];
    const client = {
      ensureProject: vi.fn(async () => undefined),
      registerAsset: vi.fn(async (_projectId: string, next: BrowserAssetRegistration) => {
        registered.push(next);
        return browserAsset(next);
      }),
      assets: vi.fn(async () => []),
      uploadAssetOriginal: vi.fn(async (_projectId, asset) => asset),
    } satisfies NonNullable<MediaImportOptions['client']>;
    const cache = { put: vi.fn(async () => undefined) };

    await importMediaFile({
      projectId: 'project-1',
      projectTitle: 'Project',
      file: input,
      client,
      originalAssetCache: cache,
      describeMedia: async () => ({ mimeType: 'video/mp4' }),
    });

    expect(registered[0]?.id).toBe(`joylib-${sha256}`);
    expect(cache.put).toHaveBeenCalledWith(
      { assetId: `joylib-${sha256}`, sha256, bytes: input.size, mimeType: 'video/mp4' },
      input,
    );
  });

  it('verifies, registers, caches, and cloud-uploads the same original', async () => {
    const calls: string[] = [];
    let registration: BrowserAssetRegistration | undefined;
    const client = {
      ensureProject: vi.fn(async () => {
        calls.push('ensure');
      }),
      registerAsset: vi.fn(async (_projectId: string, next: BrowserAssetRegistration) => {
        calls.push('register');
        registration = next;
        return browserAsset(next);
      }),
      assets: vi.fn(async () => []),
      uploadAssetOriginal: vi.fn(async (_projectId, asset, file, onProgress) => {
        calls.push('upload');
        expect(file).toBe(input);
        onProgress?.(1);
        return { ...browserAsset(registration!), ...asset };
      }),
    } satisfies NonNullable<MediaImportOptions['client']>;
    const cache = {
      put: vi.fn(async (descriptor, file) => {
        calls.push('cache');
        expect(file).toBe(input);
        expect(descriptor.sha256).toMatch(/^[a-f0-9]{64}$/);
      }),
    };
    const progress: number[] = [];
    const input = new File(['verified bytes'], 'clip.mp4', { type: 'video/mp4' });

    const result = await importMediaFile({
      projectId: 'project-1',
      projectTitle: 'Project',
      file: input,
      assetId: 'clip-1',
      client,
      originalAssetCache: cache,
      describeMedia: async () => ({ mimeType: 'video/mp4', durationUs: 2_500_000 }),
      onProgress: ({ ratio }) => progress.push(ratio),
    });

    expect(calls).toEqual(['cache', 'ensure', 'register', 'upload']);
    expect(registration).toMatchObject({
      id: 'clip-1',
      bytes: input.size,
      kind: 'video',
      descriptor: { mimeType: 'video/mp4', durationUs: 2_500_000 },
    });
    expect(result.id).toBe('clip-1');
    expect(progress.at(-1)).toBe(1);
  });

  it('resumes a failed cloud upload when the prior registration matches', async () => {
    const input = new File(['retry bytes'], 'retry.wav', { type: 'audio/wav' });
    const sha256 = await digest(input);
    const existing = browserAsset({
      id: 'retry-1',
      kind: 'audio',
      displayName: input.name,
      sha256,
      bytes: input.size,
      descriptor: { mimeType: 'audio/wav' },
      locations: [{ kind: 'opfs-cache', ref: `opfs-${sha256.slice(0, 32)}` }],
    });
    const upload = vi.fn(async () => existing);
    const client = {
      ensureProject: vi.fn(async () => undefined),
      registerAsset: vi.fn(async () => {
        throw new Error('ASSET_EXISTS: retry-1');
      }),
      assets: vi.fn(async () => [existing]),
      uploadAssetOriginal: upload,
    } satisfies NonNullable<MediaImportOptions['client']>;

    await expect(
      importMediaFile({
        projectId: 'project-1',
        projectTitle: 'Project',
        file: input,
        assetId: 'retry-1',
        client,
        originalAssetCache: { put: vi.fn(async () => undefined) },
        describeMedia: async () => ({ mimeType: 'audio/wav' }),
      }),
    ).resolves.toEqual(existing);
    expect(upload).toHaveBeenCalledOnce();
  });

  it('reuses the generated asset ID when the same File is retried after upload failure', async () => {
    const input = new File(['retry bytes'], 'retry.mp4', { type: 'video/mp4' });
    const registrations: BrowserAssetRegistration[] = [];
    const upload = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary upload failure'))
      .mockImplementationOnce(async (_projectId, asset) => asset);
    const client = {
      ensureProject: vi.fn(async () => undefined),
      registerAsset: vi.fn(async (_projectId: string, registration: BrowserAssetRegistration) => {
        registrations.push(registration);
        if (registrations.length > 1) throw new Error('ASSET_EXISTS: retry');
        return browserAsset(registration);
      }),
      assets: vi.fn(async () => [browserAsset(registrations[0]!)]),
      uploadAssetOriginal: upload,
    } satisfies NonNullable<MediaImportOptions['client']>;
    const options = {
      projectId: 'project-1',
      projectTitle: 'Project',
      file: input,
      client,
      originalAssetCache: { put: vi.fn(async () => undefined) },
      describeMedia: async () => ({ mimeType: 'video/mp4' }),
      createAssetId: vi
        .fn()
        .mockReturnValueOnce('media-stable-retry')
        .mockReturnValueOnce('media-should-not-be-used'),
    } satisfies MediaImportOptions;

    await expect(importMediaFile(options)).rejects.toThrow('temporary upload failure');
    await expect(importMediaFile(options)).resolves.toMatchObject({ id: 'media-stable-retry' });

    expect(registrations.map(({ id }) => id)).toEqual(['media-stable-retry', 'media-stable-retry']);
    expect(options.createAssetId).toHaveBeenCalledOnce();
  });

  it('keeps a synthetic upload file while preserving its human-readable catalog name', async () => {
    const input = new File(['render bytes'], 'joycode-render-1.png', { type: 'image/png' });
    let registration: BrowserAssetRegistration | undefined;
    const client = {
      ensureProject: vi.fn(async () => undefined),
      registerAsset: vi.fn(async (_projectId: string, next: BrowserAssetRegistration) => {
        registration = next;
        return browserAsset(next);
      }),
      assets: vi.fn(async () => []),
      uploadAssetOriginal: vi.fn(async (_projectId, asset) => ({
        ...browserAsset(registration!),
        ...asset,
      })),
    } satisfies NonNullable<MediaImportOptions['client']>;

    await importMediaFile({
      projectId: 'project-1',
      projectTitle: 'Project',
      file: input,
      displayName: 'Product Orbit · 3D Render',
      assetId: 'render-1',
      client,
      originalAssetCache: { put: vi.fn(async () => undefined) },
      describeMedia: async () => ({ mimeType: 'image/png', width: 32, height: 32 }),
    });

    expect(registration?.displayName).toBe('Product Orbit · 3D Render');
    expect(client.uploadAssetOriginal).toHaveBeenCalledOnce();
  });

  it('does not overwrite a colliding asset registration', async () => {
    const input = new File(['new bytes'], 'clip.png', { type: 'image/png' });
    const different = browserAsset({
      id: 'taken',
      kind: 'image',
      displayName: 'old.png',
      sha256: 'a'.repeat(64),
      bytes: 99,
      descriptor: { mimeType: 'image/png' },
      locations: [{ kind: 'opfs-cache', ref: 'opfs-old' }],
    });
    const upload = vi.fn();
    const client = {
      ensureProject: vi.fn(async () => undefined),
      registerAsset: vi.fn(async () => {
        throw new Error('ASSET_EXISTS: taken');
      }),
      assets: vi.fn(async () => [different]),
      uploadAssetOriginal: upload,
    } satisfies NonNullable<MediaImportOptions['client']>;

    await expect(
      importMediaFile({
        projectId: 'project-1',
        projectTitle: 'Project',
        file: input,
        assetId: 'taken',
        client,
        originalAssetCache: { put: vi.fn(async () => undefined) },
        describeMedia: async () => ({ mimeType: 'image/png' }),
      }),
    ).rejects.toThrow('already belongs to different media');
    expect(upload).not.toHaveBeenCalled();
  });

  it('infers common media MIME types but rejects unrelated files and empty originals', async () => {
    expect(normalizedMimeType({ name: 'voice.M4A', type: '' })).toBe('audio/mp4');
    expect(() => normalizedMimeType({ name: 'notes.txt', type: '' })).toThrow('supported');

    await expect(
      importMediaFile({
        projectId: 'project-1',
        projectTitle: 'Project',
        file: new File([], 'empty.mp4', { type: 'video/mp4' }),
        originalAssetCache: { put: vi.fn(async () => undefined) },
      }),
    ).rejects.toThrow('empty');
  });

  it('sniffs image signatures before trusting a declared MIME type', () => {
    expect(sniffMediaMimeType(new TextEncoder().encode('GIF89a'), 'image/png')).toBe('image/gif');
    expect(
      sniffMediaMimeType(
        Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
        'image/png',
      ),
    ).toBe('image/webp');
  });
});

describe('importDroppedMediaFiles', () => {
  it('prepares a witnessed library ticket and streams its original into the bound folder', async () => {
    const sha256 = 'a'.repeat(64);
    const asset = {
      id: `joylib-${sha256}`,
      projectId: '',
      kind: 'video' as const,
      displayName: 'large.mp4',
      sha256,
      bytes: 33 * 1024 * 1024,
      descriptor: { mimeType: 'video/mp4' },
      createdAt: 1,
      cloudBacked: false,
    };
    const ticket = {
      kind: 'local-file' as const,
      id: `library-${'c'.repeat(32)}`,
      displayName: asset.displayName,
      mediaKind: 'video' as const,
      mimeType: 'video/mp4',
      sourceIndex: 0,
    };
    const invoke = vi.fn(async (channel: string, payload: Record<string, unknown>) => {
      if (
        channel === 'desktop.media.project.folder.import-dropped' &&
        payload.action === 'prepare-library'
      ) {
        expect(payload).toEqual({
          version: 1,
          action: 'prepare-library',
          witness: 'root-witness',
          assetId: asset.id,
          projectId: 'native-project',
        });
        return ticket;
      }
      if (channel === 'desktop.media.project.folder.import-stream')
        return { kind: 'ready', revision: 'r1' };
      if (channel === 'desktop.media.project.folder.import-dropped') {
        expect(payload).toEqual({
          version: 1,
          projectId: 'native-project',
          expectedRevision: 'r1',
          ticketId: ticket.id,
          descriptor: asset.descriptor,
        });
        return {
          id: `folder-import-${'d'.repeat(32)}`,
          kind: asset.kind,
          displayName: asset.displayName,
          sha256,
          bytes: asset.bytes,
          descriptor: asset.descriptor,
          folderRevision: 'r1',
          deduplicated: false,
        };
      }
      if (channel === 'desktop.media.asset.revoke-dropped') return { revoked: true };
      throw new Error(`Unexpected channel ${channel}`);
    });
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.media.project.folder.import-dropped',
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
          'desktop.media.asset.revoke-dropped',
        ],
        invoke,
      },
    });
    try {
      const result = await importLibraryFolderAssetToProject(
        { projectId: 'cloud-binding', projectTitle: 'Project', files: [] },
        { projectId: 'native-project', stillCurrent: () => true },
        { witness: 'root-witness', asset },
      );
      expect(result).toEqual({
        kind: 'imported',
        asset: expect.objectContaining({
          id: `folder-import-${'d'.repeat(32)}`,
          projectId: 'native-project',
          sha256,
          bytes: asset.bytes,
        }),
      });
      expect(invoke).toHaveBeenCalledWith('desktop.media.asset.revoke-dropped', {
        ticketIds: [ticket.id],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['success', 'cancel', 'switch-on-revoke', 'unavailable'] as const)(
    'folder-ticket batch keeps confirmed receipts and never uses shared cache (%s)',
    async (mode) => {
      const ticket = {
        kind: 'local-file' as const,
        id: 'folder-ticket',
        displayName: 'child.wav',
        mediaKind: 'audio' as const,
        mimeType: 'audio/wav',
        sourceIndex: 0,
      };
      const batch = { tickets: [ticket], folderDepth: 1 as const, folderCount: 1 };
      const controller = new AbortController();
      let current = true;
      const assetId = 'folder-import-' + 'a'.repeat(32),
        sha256 = 'b'.repeat(64);
      const invoke = vi.fn(
        async (channel: string, payload: Record<string, unknown>): Promise<unknown> => {
          if (channel === 'desktop.media.project.folder.import-stream') {
            expect(payload.projectId).toBe('native');
            return mode === 'unavailable'
              ? { kind: 'unavailable' }
              : { kind: 'ready', revision: 'r1' };
          }
          if (channel === 'desktop.media.project.folder.import-dropped') {
            expect(payload).toEqual({
              version: 1,
              projectId: 'native',
              expectedRevision: 'r1',
              ticketId: ticket.id,
              descriptor: { mimeType: 'audio/wav' },
            });
            if (mode === 'cancel') controller.abort();
            return {
              id: assetId,
              kind: 'audio',
              displayName: ticket.displayName,
              sha256,
              bytes: 4,
              descriptor: { mimeType: 'audio/wav', privatePath: 'ignored' },
              folderRevision: 'r1',
              deduplicated: false,
              cleanupWarning: true,
            };
          }
          if (channel === 'desktop.media.asset.revoke-dropped') {
            if (mode === 'switch-on-revoke') current = false;
            return { revoked: true };
          }
          if (channel === 'desktop.media.asset.cancel-dropped-import') return { cancelled: true };
          throw new Error('Unexpected channel ' + channel);
        },
      );
      vi.stubGlobal('window', {
        location: { origin: 'joy-media-app://renderer' },
        joyDesktop: {
          channels: [
            'desktop.media.project.folder.import-stream',
            'desktop.media.project.folder.import-dropped',
            'desktop.media.project.folder.preview',
            'desktop.media.project.folder.preview.release',
          ],
          invoke,
          importDroppedFiles: async () => batch,
        },
      });
      const cache = { putFromVerifiedDesktopImport: vi.fn(async () => undefined) };
      const client = {
        ensureProject: vi.fn(async () => undefined),
        importDroppedAsset: vi.fn(),
        cancelDroppedImport: vi.fn(async () => undefined),
      };
      const onImported = vi.fn(async () => undefined);
      try {
        const result = importDroppedMediaFiles({
          projectId: 'cloud',
          projectTitle: 'P',
          files: [new File(['data'], 'folder')],
          folderTarget: {
            projectId: 'native',
            stillCurrent: () => current,
            signal: controller.signal,
            allowUnboundLegacy: true,
          },
          client,
          originalAssetCache: cache,
          onImported,
        });
        if (mode === 'unavailable')
          await expect(result).rejects.toThrow('no shared library fallback');
        else {
          const value = await result;
          expect(value?.folderReceipts).toEqual([
            {
              assetId,
              displayName: ticket.displayName,
              revision: 'r1',
              cleanupWarning: true,
              asset: expect.objectContaining({
                id: assetId,
                projectId: 'native',
                sha256,
                bytes: 4,
              }),
            },
          ]);
          if (mode === 'success') {
            expect(value?.assets).toMatchObject([
              { id: assetId, projectId: 'native', sha256, descriptor: { mimeType: 'audio/wav' } },
            ]);
            expect(value?.cancelled).toBe(false);
          } else {
            expect(value?.assets).toEqual([]);
            expect(value?.cancelled).toBe(true);
          }
          if (mode === 'cancel') expect(onImported).not.toHaveBeenCalled();
        }
        expect(invoke).toHaveBeenCalledWith('desktop.media.asset.revoke-dropped', {
          ticketIds: [ticket.id],
        });
        expect(cache.putFromVerifiedDesktopImport).not.toHaveBeenCalled();
        expect(client.ensureProject).not.toHaveBeenCalled();
        expect(client.importDroppedAsset).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  const ticket = {
    kind: 'local-file' as const,
    id: 'drop-ticket-1',
    displayName: 'clip.mp4',
    mediaKind: 'video' as const,
    mimeType: 'video/mp4',
    sourceIndex: 0,
  };
  const batch = { tickets: [ticket], folderDepth: 1 as const, folderCount: 0 };

  it('explicit unbound fallback rechecks the folder target before legacy metadata and import', async () => {
    const ticket = {
      kind: 'local-file' as const,
      id: 'legacy-ticket',
      displayName: 'child.wav',
      mediaKind: 'audio' as const,
      mimeType: 'audio/wav',
      sourceIndex: 0,
    };
    const batch = { tickets: [ticket], folderDepth: 1 as const, folderCount: 1 };
    const invoke = vi.fn(async (channel: string) =>
      channel === 'desktop.media.project.folder.import-stream'
        ? { kind: 'unbound' }
        : { revoked: true },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.import-dropped',
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
        ],
        invoke,
        importDroppedFiles: async () => batch,
      },
    });
    let current = true;
    const cache = { putFromVerifiedDesktopImport: vi.fn(async () => undefined) };
    const client = {
      ensureProject: vi.fn(async () => undefined),
      importDroppedAsset: vi.fn(),
      cancelDroppedImport: vi.fn(async () => undefined),
    };
    try {
      const result = await importDroppedMediaFiles({
        projectId: 'cloud',
        projectTitle: 'P',
        files: [new File(['data'], 'folder')],
        folderTarget: {
          projectId: 'native',
          stillCurrent: () => current,
          allowUnboundLegacy: true,
        },
        client,
        originalAssetCache: cache,
        onProgress: () => {
          current = false;
        },
      });
      expect(result).toMatchObject({ assets: [], cancelled: true });
      expect(client.importDroppedAsset).not.toHaveBeenCalled();
      expect(cache.putFromVerifiedDesktopImport).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledWith('desktop.media.asset.revoke-dropped', {
        ticketIds: [ticket.id],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each(['ready', 'unavailable'] as const)(
    'stops scoped legacy submission when the same project is no longer authoritatively unbound (%s)',
    async (kind) => {
      const tickets = [
        {
          kind: 'local-file' as const,
          id: 'first',
          displayName: 'first.wav',
          mediaKind: 'audio' as const,
          mimeType: 'audio/wav',
          sourceIndex: 0,
        },
        {
          kind: 'local-file' as const,
          id: 'second',
          displayName: 'second.wav',
          mediaKind: 'audio' as const,
          mimeType: 'audio/wav',
          sourceIndex: 0,
        },
      ];
      const batch = { tickets, folderDepth: 1 as const, folderCount: 1 };
      let disposition:
        { kind: 'unbound' } | { kind: 'ready'; revision: string } | { kind: 'unavailable' } = {
        kind: 'unbound',
      };
      const invoke = vi.fn(
        async (channel: string, payload: Record<string, unknown>): Promise<unknown> => {
          if (channel === 'desktop.media.project.folder.import-stream') {
            expect(payload.projectId).toBe('native');
            return disposition;
          }
          if (channel === 'desktop.media.asset.revoke-dropped') return { revoked: true };
          throw new Error('Unexpected channel ' + channel);
        },
      );
      vi.stubGlobal('window', {
        location: { origin: 'joy-media-app://renderer' },
        joyDesktop: {
          channels: [
            'desktop.media.project.folder.import-stream',
            'desktop.media.project.folder.import-dropped',
            'desktop.media.project.folder.preview',
            'desktop.media.project.folder.preview.release',
          ],
          invoke,
          importDroppedFiles: async () => batch,
        },
      });
      const cache = { putFromVerifiedDesktopImport: vi.fn(async () => undefined) };
      const imported = browserAsset({
        id: 'legacy-first',
        kind: 'audio',
        displayName: 'first.wav',
        sha256: 'a'.repeat(64),
        bytes: 4,
        descriptor: { mimeType: 'audio/wav' },
        locations: [],
      });
      const client = {
        ensureProject: vi.fn(async () => undefined),
        importDroppedAsset: vi.fn(async () => imported),
        cancelDroppedImport: vi.fn(async () => undefined),
      };
      const onImported = vi.fn(async () => {
        disposition = kind === 'ready' ? { kind, revision: 'r1' } : { kind };
      });
      try {
        const result = await importDroppedMediaFiles({
          projectId: 'cloud',
          projectTitle: 'P',
          files: [new File(['data'], 'folder')],
          folderTarget: { projectId: 'native', stillCurrent: () => true, allowUnboundLegacy: true },
          client,
          originalAssetCache: cache,
          onImported,
        });
        expect(client.importDroppedAsset).toHaveBeenCalledExactlyOnceWith('cloud', 'first', {
          mimeType: 'audio/wav',
        });
        expect(onImported).toHaveBeenCalledOnce();
        expect(result).toMatchObject({
          assets: [],
          cancelled: true,
          failures: [
            {
              displayName: 'second.wav',
              message: expect.stringContaining('no shared library fallback'),
            },
            {
              displayName: 'first.wav',
              message: 'Import stopped; an asset registration or library entry may remain',
            },
          ],
        });
        expect(
          invoke.mock.calls.filter(
            ([channel]) => channel === 'desktop.media.project.folder.import-stream',
          ),
        ).toHaveLength(3);
        expect(invoke).toHaveBeenCalledWith('desktop.media.asset.revoke-dropped', {
          ticketIds: ['first', 'second'],
        });
        expect(cache.putFromVerifiedDesktopImport).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('retains a confirmed folder asset when a later ticket fails without publication', async () => {
    const tickets = [
      {
        kind: 'local-file' as const,
        id: 'first',
        displayName: 'first.wav',
        mediaKind: 'audio' as const,
        mimeType: 'audio/wav',
        sourceIndex: 0,
      },
      {
        kind: 'local-file' as const,
        id: 'second',
        displayName: 'second.wav',
        mediaKind: 'audio' as const,
        mimeType: 'audio/wav',
        sourceIndex: 0,
      },
    ];
    const batch = { tickets, folderDepth: 1 as const, folderCount: 1 };
    const assetId = 'folder-import-' + 'a'.repeat(32),
      sha256 = 'b'.repeat(64);
    const invoke = vi.fn(
      async (channel: string, payload: Record<string, unknown>): Promise<unknown> => {
        if (channel === 'desktop.media.project.folder.import-stream')
          return { kind: 'ready', revision: 'r1' };
        if (channel === 'desktop.media.project.folder.import-dropped') {
          if (payload.ticketId === 'second') throw new Error('Stale saved revision');
          return {
            id: assetId,
            kind: 'audio',
            displayName: 'first.wav',
            sha256,
            bytes: 4,
            descriptor: { mimeType: 'audio/wav' },
            folderRevision: 'r1',
            deduplicated: false,
          };
        }
        if (channel === 'desktop.media.asset.revoke-dropped') return { revoked: true };
        throw new Error('Unexpected channel');
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.import-dropped',
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
        ],
        invoke,
        importDroppedFiles: async () => batch,
      },
    });
    const cache = { putFromVerifiedDesktopImport: vi.fn(async () => undefined) };
    try {
      const result = await importDroppedMediaFiles({
        projectId: 'cloud',
        projectTitle: 'P',
        files: [new File(['data'], 'folder')],
        folderTarget: { projectId: 'native', stillCurrent: () => true },
        originalAssetCache: cache,
      });
      expect(result?.assets).toMatchObject([{ id: assetId, sha256 }]);
      expect(result?.folderReceipts).toMatchObject([
        { assetId, revision: 'r1', asset: { id: assetId, sha256 } },
      ]);
      expect(result?.failures).toEqual([
        { displayName: 'second.wav', message: 'Stale saved revision' },
      ]);
      expect(result?.cancelled).toBe(false);
      expect(cache.putFromVerifiedDesktopImport).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('does not request tickets or start imports when already cancelled', async () => {
    const dropped = installDroppedFileBridge(batch);
    const controller = new AbortController();
    controller.abort();
    const importDroppedAsset = vi.fn();
    try {
      await expect(
        importDroppedMediaFiles({
          projectId: 'project-1',
          projectTitle: 'Project',
          files: [new File(['bytes'], 'clip.mp4', { type: 'video/mp4' })],
          signal: controller.signal,
          client: {
            ensureProject: vi.fn(async () => undefined),
            importDroppedAsset,
            cancelDroppedImport: vi.fn(async () => undefined),
          },
          originalAssetCache: { putFromVerifiedDesktopImport: vi.fn(async () => undefined) },
        }),
      ).rejects.toThrow(/cancel/i);
      expect(dropped.bridge.importDroppedFiles).not.toHaveBeenCalled();
      expect(importDroppedAsset).not.toHaveBeenCalled();
    } finally {
      dropped.restore();
    }
  });

  it('checks cancellation after metadata inspection and revokes the abandoned batch', async () => {
    const dropped = installDroppedFileBridge(batch);
    const controller = new AbortController();
    const importDroppedAsset = vi.fn(async () => {
      throw new Error('must not start after cancellation');
    });
    try {
      const result = await importDroppedMediaFiles({
        projectId: 'project-1',
        projectTitle: 'Project',
        files: [new File(['bytes'], 'clip.mp4', { type: 'video/mp4' })],
        signal: controller.signal,
        client: {
          ensureProject: vi.fn(async () => undefined),
          importDroppedAsset,
          cancelDroppedImport: vi.fn(async () => undefined),
        },
        originalAssetCache: { putFromVerifiedDesktopImport: vi.fn(async () => undefined) },
        onProgress: ({ ratio }) => {
          if (ratio === 0.02) controller.abort();
        },
      });

      expect(importDroppedAsset).not.toHaveBeenCalled();
      expect(result?.cancelled).toBe(true);
      expect(result?.failures).toEqual([]);
      expect(dropped.bridge.invoke).toHaveBeenCalledWith('desktop.media.asset.revoke-dropped', {
        ticketIds: ['drop-ticket-1'],
      });
    } finally {
      dropped.restore();
    }
  });

  it('does not cache or add an asset to the timeline when cancelled during the import await', async () => {
    const dropped = installDroppedFileBridge(batch);
    const controller = new AbortController();
    const file = new File(['bytes'], 'clip.mp4', { type: 'video/mp4' });
    const importedAsset = browserAsset({
      id: 'asset-1',
      kind: 'video',
      displayName: 'clip.mp4',
      sha256: 'a'.repeat(64),
      bytes: file.size,
      descriptor: { mimeType: 'video/mp4' },
      locations: [],
    });
    let resolveImport!: (asset: BrowserAsset) => void;
    let signalImportStarted!: () => void;
    const pendingImport = new Promise<BrowserAsset>((resolve) => {
      resolveImport = resolve;
    });
    const importStarted = new Promise<void>((resolve) => {
      signalImportStarted = resolve;
    });
    const importDroppedAsset = vi.fn(() => {
      signalImportStarted();
      return pendingImport;
    });
    const cancelDroppedImport = vi.fn(async () => undefined);
    const cache = { putFromVerifiedDesktopImport: vi.fn(async () => undefined) };
    const onImported = vi.fn(async () => undefined);
    try {
      const importing = importDroppedMediaFiles({
        projectId: 'project-1',
        projectTitle: 'Project',
        files: [file],
        signal: controller.signal,
        client: {
          ensureProject: vi.fn(async () => undefined),
          importDroppedAsset,
          cancelDroppedImport,
        },
        originalAssetCache: cache,
        onImported,
      });

      await importStarted;
      controller.abort();
      resolveImport(importedAsset);
      const result = await importing;

      expect(result).toMatchObject({
        assets: [],
        cancelled: true,
        failures: [
          {
            displayName: 'clip.mp4',
            message: 'Import stopped; an asset registration or library entry may remain',
          },
        ],
      });
      expect(cancelDroppedImport).toHaveBeenCalledWith(ticket.id);
      expect(cache.putFromVerifiedDesktopImport).not.toHaveBeenCalled();
      expect(onImported).not.toHaveBeenCalled();
    } finally {
      dropped.restore();
    }
  });

  it('keeps the library uncertainty when a cancelled native import rejects', async () => {
    const dropped = installDroppedFileBridge(batch);
    const controller = new AbortController();
    let rejectImport!: (error: Error) => void;
    let signalImportStarted!: () => void;
    const pendingImport = new Promise<BrowserAsset>((_resolve, reject) => {
      rejectImport = reject;
    });
    const importStarted = new Promise<void>((resolve) => {
      signalImportStarted = resolve;
    });
    const cache = { putFromVerifiedDesktopImport: vi.fn(async () => undefined) };
    try {
      const importing = importDroppedMediaFiles({
        projectId: 'project-1',
        projectTitle: 'Project',
        files: [new File(['bytes'], 'clip.mp4', { type: 'video/mp4' })],
        signal: controller.signal,
        client: {
          ensureProject: vi.fn(async () => undefined),
          importDroppedAsset: vi.fn(() => {
            signalImportStarted();
            return pendingImport;
          }),
          cancelDroppedImport: vi.fn(async () => undefined),
        },
        originalAssetCache: cache,
      });

      await importStarted;
      controller.abort();
      rejectImport(
        new Error('Import cancelled; an asset registration or library entry may remain'),
      );

      expect(await importing).toMatchObject({
        assets: [],
        cancelled: true,
        failures: [
          {
            displayName: 'clip.mp4',
            message: 'Import stopped; an asset registration or library entry may remain',
          },
        ],
      });
      expect(cache.putFromVerifiedDesktopImport).not.toHaveBeenCalled();
    } finally {
      dropped.restore();
    }
  });

  it('reports file name, batch count, percentage, and progress from the main-process stream', async () => {
    const dropped = installDroppedFileBridge(batch);
    const file = new File(['bytes'], 'clip.mp4', { type: 'video/mp4' });
    const importedAsset = browserAsset({
      id: 'asset-1',
      kind: 'video',
      displayName: 'clip.mp4',
      sha256: 'a'.repeat(64),
      bytes: file.size,
      descriptor: { mimeType: 'video/mp4' },
      locations: [],
    });
    const progress: {
      ratio: number;
      message: string;
      fileName?: string;
      current?: number;
      total?: number;
    }[] = [];
    try {
      await importDroppedMediaFiles({
        projectId: 'project-1',
        projectTitle: 'Project',
        files: [file],
        client: {
          ensureProject: vi.fn(async () => undefined),
          importDroppedAsset: vi.fn(async () => {
            dropped.listeners[0]?.({ ticketId: ticket.id, stage: 'store', ratio: 0.5 });
            return importedAsset;
          }),
          cancelDroppedImport: vi.fn(async () => undefined),
        },
        originalAssetCache: { putFromVerifiedDesktopImport: vi.fn(async () => undefined) },
        onProgress: (event) => progress.push(event),
      });

      expect(progress).toContainEqual(
        expect.objectContaining({
          fileName: 'clip.mp4',
          current: 1,
          total: 1,
          ratio: 0.675,
        }),
      );
      expect(dropped.bridge.invoke).toHaveBeenCalledWith('desktop.media.asset.revoke-dropped', {
        ticketIds: ['drop-ticket-1'],
      });
    } finally {
      dropped.restore();
    }
  });
});

function browserAsset(registration: BrowserAssetRegistration): BrowserAsset {
  return { ...registration, projectId: 'project-1', createdAt: 1, cloudBacked: true };
}

async function digest(file: File): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe('describeMedia (timed-media blob lifecycle)', () => {
  // Regression for real-service-acceptance: reimport of an exported MP4
  // surfaced `net::ERR_FILE_NOT_FOUND (blob:<opaque>:0)` because
  // describeTimedMedia revoked its object URL after removeAttribute('src')
  // + load(). The browser's resource-fetch on the now-revoked URL races
  // with cleanup. Revoke must happen before the element is detached.
  it('revokes the object URL before removing src and calling load()', async () => {
    const events: string[] = [];
    const url = 'blob:fake-timed-media';
    const fakeVideo: Record<string, unknown> = {
      preload: '',
      src: '',
      duration: 2.5,
      videoWidth: 1920,
      videoHeight: 1080,
      onloadedmetadata: null,
      onerror: null,
      removeAttribute(name: string) {
        if (name === 'src') events.push('removeAttribute:src');
      },
      load() {
        events.push('load');
      },
    };
    Object.defineProperty(fakeVideo, 'onloadedmetadata', {
      get() {
        return (this as { __onloadedmetadata?: unknown }).__onloadedmetadata ?? null;
      },
      set(handler: ((ev: Event) => unknown) | null) {
        (this as { __onloadedmetadata?: unknown }).__onloadedmetadata = handler;
        if (handler !== null) {
          // Simulate the browser firing `loadedmetadata` after `src` is set.
          queueMicrotask(() => {
            handler.call(fakeVideo as unknown as HTMLVideoElement, new Event('loadedmetadata'));
          });
        }
      },
    });

    // The test suite runs under the default Node environment (no jsdom), so
    // `globalThis.document` is undefined. describeTimedMedia's DOM branch
    // requires both `document` and `URL.createObjectURL`; install a minimal
    // document mock for the duration of this test, then restore it. Spying
    // Node's `URL.createObjectURL` / `revokeObjectURL` exercises the real
    // finally-block cleanup order without pulling in jsdom just for one
    // regression.
    type DocumentLike = Pick<Document, 'createElement'>;
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const fakeDocument: DocumentLike = {
      createElement(tag: string): HTMLElement {
        if (tag === 'video') return fakeVideo as unknown as HTMLElement;
        throw new Error(`describeMedia test stub does not implement createElement("${tag}")`);
      },
    };
    // describeTimedMedia uses `window.setTimeout` / `window.clearTimeout`
    // for the metadata-read timeout; provide thin shims that delegate to
    // the Node timer globals so the real cleanup path runs to completion.
    const fakeWindow = {
      setTimeout(handler: (...args: unknown[]) => void, ms?: number): unknown {
        return setTimeout(handler, ms);
      },
      clearTimeout(handle: unknown): void {
        clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
      },
    };
    Object.defineProperty(globalThis, 'document', {
      value: fakeDocument,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: fakeWindow,
      configurable: true,
      writable: true,
    });

    const createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      events.push('createObjectURL');
      return url;
    });
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((value) => {
      events.push(`revokeObjectURL:${value}`);
    });

    try {
      const file = new File(['mp4-bytes'], 'reimport.mp4', { type: 'video/mp4' });
      const descriptor = await describeMedia(file, 'video', 'video/mp4');

      expect(createUrl).toHaveBeenCalledOnce();
      expect(revokeUrl).toHaveBeenCalledExactlyOnceWith(url);
      expect(descriptor).toEqual({
        mimeType: 'video/mp4',
        durationUs: 2_500_000,
        width: 1920,
        height: 1080,
      });

      // Clear and unload the media consumer before revoking its URL so a
      // pending fetch cannot race into `net::ERR_FILE_NOT_FOUND`.
      const revokeIndex = events.indexOf(`revokeObjectURL:${url}`);
      const removeSrcIndex = events.indexOf('removeAttribute:src');
      const loadIndex = events.indexOf('load');
      expect(revokeIndex).toBeGreaterThanOrEqual(0);
      expect(removeSrcIndex).toBeGreaterThanOrEqual(0);
      expect(loadIndex).toBeGreaterThanOrEqual(0);
      expect(removeSrcIndex).toBeLessThan(revokeIndex);
      expect(loadIndex).toBeLessThan(revokeIndex);
    } finally {
      createUrl.mockRestore();
      revokeUrl.mockRestore();
      if (originalDocument === undefined) {
        Reflect.deleteProperty(globalThis, 'document');
      } else {
        Object.defineProperty(globalThis, 'document', originalDocument);
      }
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        Object.defineProperty(globalThis, 'window', originalWindow);
      }
    }
  });

  it('normalizes NFD File.name to match NFC ticket displayName and consumes duplicate names in order', async () => {
    const nfdName = 'e\u0301clair.png';
    const nfcName = nfdName.normalize('NFC');
    expect(nfdName).not.toBe(nfcName);

    const file1 = new File(['png-1'], nfdName, { type: 'image/png' });
    const file2 = new File(['png-2-distinct'], nfdName, { type: 'image/png' });
    const tickets = [
      {
        kind: 'local-file' as const,
        id: 'ticket-nfd-1',
        displayName: nfcName,
        mediaKind: 'image' as const,
        mimeType: 'image/png',
        sourceIndex: 0,
      },
      {
        kind: 'local-file' as const,
        id: 'ticket-nfd-2',
        displayName: nfcName,
        mediaKind: 'image' as const,
        mimeType: 'image/png',
        sourceIndex: 1,
      },
    ];
    const droppedBridge = installDroppedFileBridge({
      tickets,
      folderDepth: 1,
      folderCount: 0,
    });
    const dimensions = [
      { width: 320, height: 180 },
      { width: 640, height: 360 },
    ];
    let probeIndex = 0;
    const originalBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
    Object.defineProperty(globalThis, 'createImageBitmap', {
      value: vi.fn(async () => {
        const next = dimensions[probeIndex++]!;
        return { width: next.width, height: next.height, close: () => undefined };
      }),
      configurable: true,
      writable: true,
    });

    const cachedFiles: File[] = [];
    const client = {
      ensureProject: vi.fn(async () => undefined),
      importDroppedAsset: vi.fn(
        async (_projectId: string, ticketId: string, descriptor: BrowserMediaDescriptor) => ({
          id: `joylib-${ticketId === 'ticket-nfd-1' ? '1'.repeat(64) : '2'.repeat(64)}`,
          projectId: 'proj-nfd',
          kind: 'image' as const,
          displayName: nfcName,
          sha256: ticketId === 'ticket-nfd-1' ? '1'.repeat(64) : '2'.repeat(64),
          bytes: ticketId === 'ticket-nfd-1' ? 5 : 14,
          descriptor: { ...descriptor, mimeType: 'image/png' },
          createdAt: 1,
          cloudBacked: false,
        }),
      ),
      cancelDroppedImport: vi.fn(async () => undefined),
    };
    const cache = {
      putFromVerifiedDesktopImport: vi.fn(async (_entry, file: File) => {
        cachedFiles.push(file);
        return undefined;
      }),
    };

    try {
      const result = await importDroppedMediaFiles({
        projectId: 'proj-nfd',
        projectTitle: 'NFD Test',
        files: [file1, file2],
        client,
        originalAssetCache: cache,
      });

      expect(result?.cancelled).toBe(false);
      expect(result?.assets).toHaveLength(2);
      expect(client.importDroppedAsset).toHaveBeenNthCalledWith(1, 'proj-nfd', 'ticket-nfd-1', {
        mimeType: 'image/png',
        width: 320,
        height: 180,
      });
      expect(client.importDroppedAsset).toHaveBeenNthCalledWith(2, 'proj-nfd', 'ticket-nfd-2', {
        mimeType: 'image/png',
        width: 640,
        height: 360,
      });
      expect(cachedFiles).toEqual([file1, file2]);
    } finally {
      droppedBridge.restore();
      if (originalBitmap === undefined) Reflect.deleteProperty(globalThis, 'createImageBitmap');
      else Object.defineProperty(globalThis, 'createImageBitmap', originalBitmap);
    }
  });
});
