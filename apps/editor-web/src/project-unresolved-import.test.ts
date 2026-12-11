import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, type AssetRecordV1 } from '@joy-media/project-schema';
import { deriveMissingMedia, matchReplacementFiles } from './missing-media.js';
import { verifyReplacementMedia } from './media-relink.js';
import { ProjectMediaResolver } from './project-media-resolver.js';
import { EditorSession } from './editor-session.js';
import { createMissingMediaHost } from './missing-media-host.js';
import { withoutLibraryServedEntries } from './library-media-available.js';
import { exportOtioCuts, importOtioCuts } from '@joy-media/timeline-engine';

const bytes = new Blob(['unrelated'], { type: 'image/png' });
const hash = createHash('sha256').update('unrelated').digest('hex');
const unresolved = (id: string) =>
  ({
    id,
    kind: 'image',
    displayName: 'Imported',
    originalIdentity: { state: 'unresolved-import' },
  }) as AssetRecordV1;

function setup(id: string, marked: boolean, catalogId = id) {
  const record = marked ? unresolved(id) : { id, kind: 'image' as const, displayName: 'Legacy' };
  const project = createEmptyEditorProject({
    projectId: 'project',
    title: 'Project',
    now: '2026-11-27T00:00:00.000Z',
    width: 1920,
    height: 1080,
    fps: 30,
  }).visual;
  const client = {
    assets: vi.fn(async () => [
      {
        id: catalogId,
        projectId: project.id,
        kind: 'image' as const,
        displayName: 'Other catalog entry',
        sha256: hash,
        bytes: bytes.size,
        descriptor: { mimeType: 'image/png' },
        createdAt: 0,
        cloudBacked: false,
      },
    ]),
  };
  const cache = { get: vi.fn(async () => bytes), put: vi.fn(async () => undefined) };
  const resolver = new ProjectMediaResolver({
    projectId: project.id,
    project: { ...project, assets: { [id]: record } },
    client,
    originalCache: cache,
  });
  return { record, client, cache, resolver };
}

describe('unresolved imported media', () => {
  it('does not resolve an OTIO reference whose name collides with local media', async () => {
    const localId = 'colliding-id';
    const exported = exportOtioCuts({
      id: 'track',
      kind: 'video',
      name: 'Video',
      order: 0,
      enabled: true,
      locked: false,
      clips: [
        { id: 'clip', kind: 'video', assetId: localId, startUs: 0, durationUs: 1, sourceInUs: 0 },
      ],
    });
    if (!exported.ok) throw new Error('export refused');
    const imported = importOtioCuts(exported.value);
    if (!imported.ok) throw new Error('import refused');
    const id = imported.value[0]!.assetId;
    expect(id).not.toBe(localId);
    expect(imported.losses).toContainEqual(
      expect.objectContaining({
        code: 'reference-identity-unverified',
        referenceName: localId,
        assetId: id,
      }),
    );
    const { client, cache, resolver } = setup(id, false, localId);
    await expect(resolver.resolve(id)).rejects.toThrow('unavailable');
    expect(client.assets).not.toHaveBeenCalled();
    expect(cache.get).not.toHaveBeenCalled();
  });
  it('never reads shared catalog or cache for a marked record, including observation', async () => {
    const { client, cache, resolver } = setup('colliding-id', true);
    await expect(resolver.resolve('colliding-id')).rejects.toThrow('unavailable');
    await expect(resolver.resolveObservationSource('colliding-id')).rejects.toThrow('unavailable');
    expect(client.assets).not.toHaveBeenCalled();
    expect(cache.get).not.toHaveBeenCalled();
  });

  it('fails closed for the reserved namespace even if an old record lacks the marker', async () => {
    const id = 'unresolved-import-abc123';
    const { client, cache, resolver } = setup(id, false);
    await expect(resolver.resolve(id)).rejects.toThrow('unavailable');
    expect(client.assets).not.toHaveBeenCalled();
    expect(cache.get).not.toHaveBeenCalled();
  });

  it('refuses an in-flight catalog result if the project marks the asset unresolved', async () => {
    const id = 'inflight-id';
    const record = { id, kind: 'image' as const, displayName: 'Original' };
    const project = createEmptyEditorProject({
      projectId: 'project',
      title: 'Project',
      now: '2026-11-27T00:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    }).visual;
    let release!: (assets: never[]) => void;
    const pendingCatalog = new Promise<never[]>((resolve) => {
      release = resolve;
    });
    const cache = { get: vi.fn(async () => bytes) };
    const resolver = new ProjectMediaResolver({
      projectId: project.id,
      project: { ...project, assets: { [id]: record } },
      client: { assets: () => pendingCatalog },
      originalCache: cache,
    });
    const result = resolver.resolve(id);
    Object.assign(record, { originalIdentity: { state: 'unresolved-import' } });
    release([]);
    await expect(result).rejects.toThrow('unavailable');
    expect(cache.get).not.toHaveBeenCalled();
  });

  it('always lists marked media as unverified, even with an unavailable cache', async () => {
    const id = 'colliding-id';
    const { record, cache } = setup(id, true);
    const list = await deriveMissingMedia({ [id]: record }, cache, async () => [{ sha256: hash }]);
    expect(list).toMatchObject([{ assetId: id, state: 'unverified' }]);
    expect(cache.get).not.toHaveBeenCalled();
    const unavailable = await deriveMissingMedia(
      { [id]: record },
      { ...cache, isAvailable: () => false },
    );
    expect(unavailable).toMatchObject([{ assetId: id, state: 'unverified' }]);
  });

  it('lists an explicitly marked LUT while preserving unmarked non-file behavior', async () => {
    const { cache } = setup('other-id', true);
    const marked = { ...unresolved('marked-lut'), kind: 'lut' } as AssetRecordV1;
    const normal = { id: 'normal-lut', kind: 'lut', displayName: 'Built-in' } as AssetRecordV1;
    const entries = await deriveMissingMedia({ 'marked-lut': marked, 'normal-lut': normal }, cache);
    expect(entries).toMatchObject([{ assetId: 'marked-lut', state: 'unverified' }]);
    expect(cache.get).not.toHaveBeenCalled();
  });

  it('does not hide a marked legacy library ID merely because the library serves that ID', async () => {
    const id = `joylib-${'a'.repeat(64)}`;
    const marked = { assetId: id, record: unresolved(id), state: 'unverified' as const };
    const fetchFile = vi.fn(async () => ({ ok: true }));
    expect(
      await withoutLibraryServedEntries([marked], { isDesktop: () => true, fetchFile }),
    ).toEqual([marked]);
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it('preserves legacy unmarked media resolution', async () => {
    const { client, cache, resolver } = setup('legacy-id', false);
    const source = await resolver.resolve('legacy-id');
    expect(source.source).toBe('opfs');
    expect(client.assets).toHaveBeenCalled();
    expect(cache.get).toHaveBeenCalled();
    resolver.clear();
  });

  it('never treats a package-supplied checksum as a verified in-place relink', async () => {
    const record = { ...unresolved('unresolved-import-id'), sha256: hash, bytes: bytes.size };
    expect(await verifyReplacementMedia(record, bytes)).toEqual({
      ok: false,
      reason: 'unresolved-import',
    });
    const result = await matchReplacementFiles(
      [{ assetId: record.id, record }],
      [{ file: bytes, fileName: 'file.png' }],
    );
    expect(result.matches).toEqual([]);
    expect(result.unresolvedAssetIds).toEqual([record.id]);
  });

  it('repoints an explicit different-file replacement to a fresh verified normal identity', async () => {
    const id = 'unresolved-import-fixture';
    const seeds = createEmptyEditorProject({
      projectId: 'project',
      title: 'Project',
      now: '2026-11-27T00:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    };
    const visual = {
      ...seeds.visual,
      assets: { [id]: unresolved(id) },
      visualObjects: {
        object: {
          id: 'object',
          kind: 'image',
          assetId: id,
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
    } as typeof seeds.visual;
    const session = new EditorSession(storage, seeds.timeline, visual);
    const stored = new Map<string, Blob>();
    const cache = {
      get: vi.fn(async (assetId: string) => stored.get(assetId)),
      put: async (descriptor: { assetId: string }, file: Blob) => {
        stored.set(descriptor.assetId, file);
      },
    };
    const host = createMissingMediaHost(session, async () => cache);
    const entry = (await host.list())[0]!;
    expect(await host.useCachedFile(entry)).toEqual({ ok: false, reason: 'unresolved-import' });
    expect(cache.get).not.toHaveBeenCalled();
    const result = await host.useDifferentFile(entry, bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('replacement failed');
    expect(result.replacementId).not.toMatch(/^unresolved-import-/);
    expect(session.visualProject.visualObjects.object?.assetId).toBe(result.replacementId);
    expect(session.visualProject.assets[result.replacementId]).toMatchObject({
      sha256: hash,
      bytes: bytes.size,
    });
    expect(session.visualProject.assets[result.replacementId]).not.toHaveProperty(
      'originalIdentity',
    );
    expect(session.visualProject.assets[id]).toMatchObject({
      originalIdentity: { state: 'unresolved-import' },
    });
    expect(await host.list()).toEqual([]);
    const resolver = new ProjectMediaResolver({
      projectId: session.visualProject.id,
      project: session.visualProject,
      controlPlaneReady: false,
      client: { assets: async () => [] },
      originalCache: cache,
    });
    expect((await resolver.resolve(result.replacementId)).source).toBe('opfs');
    resolver.clear();
  });

  it('surfaces a marked LUT whose only remaining use is an unsupported grade reference', async () => {
    const id = 'unresolved-import-lut';
    const seeds = createEmptyEditorProject({
      projectId: 'project',
      title: 'Project',
      now: '2026-11-27T00:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    };
    const visual = {
      ...seeds.visual,
      assets: { [id]: { ...unresolved(id), kind: 'lut' } },
      colorGrade: { version: 2, enabled: true, lut: { assetId: id, sha256: hash, intensity: 1 } },
    } as typeof seeds.visual;
    const session = new EditorSession(storage, seeds.timeline, visual);
    const put = vi.fn(async () => undefined);
    const host = createMissingMediaHost(session, async () => ({ get: async () => undefined, put }));
    const entries = await host.list();
    expect(entries).toMatchObject([
      { assetId: id, state: 'unverified', unsupportedUses: ['lut:project-grade'] },
    ]);
    expect(await host.useDifferentFile(entries[0]!, bytes)).toEqual({
      ok: false,
      reason: 'unsupported-only',
    });
    expect(put).not.toHaveBeenCalled();
  });
});
