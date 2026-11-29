import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssetRecordV1, JoyProjectV1 } from '@joy-media/project-schema';
import { folderMediaPreview } from './folder-media-preview.js';
import { ProjectMediaResolver } from './project-media-resolver.js';
import { deriveMissingMedia } from './missing-media.js';
import { createMissingMediaHost } from './missing-media-host.js';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { withoutLibraryServedEntries } from './library-media-available.js';
import { integrityClaims } from './media-identity.js';

const bytes = new TextEncoder().encode('verified saved original');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const asset: AssetRecordV1 = { id: 'media-1', kind: 'audio', displayName: 'original.wav',
  bytes: bytes.length, sha256, descriptor: { mimeType: 'audio/wav' } };
const identity = { sha256, bytes: bytes.length, mimeType: 'audio/wav' };
const claims = integrityClaims(asset, undefined);
const channel = 'desktop.media.project.folder.preview';
function bridge(invoke: ReturnType<typeof vi.fn>, origin = 'joy-media-app://renderer') {
  vi.stubGlobal('window', { location: { origin }, joyDesktop: { channels: [channel], invoke } });
}
function resolver(get = vi.fn(async () => undefined as Blob | undefined)) {
  return new ProjectMediaResolver({
    projectId: 'cloud-scope-id', controlPlaneReady: false,
    project: { id: 'native-project-id', assets: { [asset.id]: asset } } as unknown as JoyProjectV1,
    client: { assets: vi.fn(async () => []) }, originalCache: { get },
  });
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('folder preview consumers', () => {
  it('uses the actual saved project scope, verifies the blob and revokes its URL on clear', async () => {
    const invoke = vi.fn(async () => ({ kind: 'ready', ...identity, data: bytes }));
    bridge(invoke);
    const get = vi.fn(async () => undefined);
    const instance = resolver(get);
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:folder-original');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    expect(await instance.resolve(asset.id)).toEqual({ source: 'desktop', mimeType: 'audio/wav', url: 'blob:folder-original' });
    expect(invoke).toHaveBeenCalledWith(channel, { version: 1, projectId: 'native-project-id', assetId: asset.id, mode: 'read' });
    expect(get).not.toHaveBeenCalled();
    const blob = create.mock.calls[0]![0] as Blob;
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    instance.clear(); expect(revoke).toHaveBeenCalledWith('blob:folder-original');
  });

  it('rejects differing bytes or claims and never serves a cache for an unavailable saved original', async () => {
    const invoke = vi.fn(async () => ({ kind: 'ready', ...identity, data: new Uint8Array(bytes.length) }));
    bridge(invoke);
    expect(await folderMediaPreview('native-project-id', asset, claims, 'read')).toEqual({ kind: 'unavailable' });
    invoke.mockResolvedValue({ kind: 'ready', ...identity, data: bytes });
    expect(await folderMediaPreview('native-project-id', asset, [{ sha256: '0'.repeat(64) }], 'read')).toEqual({ kind: 'unavailable' });
    const get = vi.fn(async () => new Blob([bytes]));
    invoke.mockResolvedValue({ kind: 'unavailable', ...identity, data: bytes });
    await expect(resolver(get).resolve(asset.id)).rejects.toThrow('saved folder original');
    expect(get).not.toHaveBeenCalled();
  });

  it('keeps legacy and draft-cache fallback when the host identifies an unbound or unsaved asset', async () => {
    const invoke = vi.fn(async () => ({ kind: 'unbound' })); bridge(invoke);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cache');
    const get = vi.fn(async () => new Blob([bytes], { type: 'audio/wav' }));
    expect(await resolver(get).resolve(asset.id)).toMatchObject({ source: 'opfs' });
    invoke.mockResolvedValue({ kind: 'not-declared' });
    expect(await resolver(get).resolve(asset.id)).toMatchObject({ source: 'opfs' });
  });

  it('does not call the packaged-only preview channel in Desktop development', async () => {
    const invoke = vi.fn(async () => { throw new Error('blocked origin'); });
    bridge(invoke, 'http://localhost:5173');
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dev-cache');
    const get = vi.fn(async () => new Blob([bytes], { type: 'audio/wav' }));
    expect(await resolver(get).resolve(asset.id)).toMatchObject({ source: 'opfs' });
    expect(await folderMediaPreview('native-project-id', asset, claims, 'probe')).toEqual({ kind: 'unbound' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not create an object URL for a late folder response after clear', async () => {
    let complete!: (value: unknown) => void;
    const invoke = vi.fn(() => new Promise(resolve => { complete = resolve; }));
    bridge(invoke);
    const instance = resolver();
    const create = vi.spyOn(URL, 'createObjectURL');
    const pending = instance.resolve(asset.id);
    const refused = expect(pending).rejects.toThrow('invalidated');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    instance.clear(); complete({ kind: 'ready', ...identity, data: bytes });
    await refused; expect(create).not.toHaveBeenCalled();
  });

  it('keeps a catalog-unchecked folder row and never hides it with the legacy library', async () => {
    const cache = { get: vi.fn(async () => new Blob([bytes])), put: vi.fn(async () => {}) };
    const libraryId = 'joylib-' + 'a'.repeat(64);
    const entries = await deriveMissingMedia({ [libraryId]: { ...asset, id: libraryId } }, cache, undefined,
      { catalogUnchecked: true, folderProbe: async () => 'available' });
    expect(entries).toMatchObject([{ assetId: libraryId, reason: 'catalog-unchecked',
      state: 'unverified', folderRecoveryUnavailable: true }]);
    const fetchFile = vi.fn(async () => ({ ok: true }));
    expect(await withoutLibraryServedEntries(entries, { isDesktop: () => true, fetchFile })).toEqual(entries);
    expect(fetchFile).not.toHaveBeenCalled();
    expect(cache.get).not.toHaveBeenCalled();
  });

  it('refuses unsupported folder recovery before native restore, cache writes or document changes', async () => {
    const empty = createEmptyEditorProject({ projectId: 'native-project-id', title: 'Folder preview',
      now: '2026-11-29T00:00:00Z', width: 320, height: 180, fps: 30 });
    const timeline = { ...empty.timeline, compositions: { root: { ...empty.timeline.compositions.root!,
      tracks: empty.timeline.compositions.root!.tracks.map(track => track.family === 'audio' ? {
        ...track, clips: [{ id: 'fixture-clip', kind: 'video' as const, assetId: asset.id,
          startUs: 0, durationUs: 1000000, sourceInUs: 0 }],
      } : track) } } };
    const session = { timelineProject: timeline, visualProject: { ...empty.visual, assets: { [asset.id]: asset } },
      historyEntries: [], historyCursorSequence: 0, dispatchCompound: vi.fn() };
    const get = vi.fn(async () => new Blob([bytes]));
    const put = vi.fn(async () => {});
    const restoreNative = vi.fn(async () => ({ ok: true as const }));
    const fetchShippedSample = vi.fn(async () => new Blob([bytes]));
    const invoke = vi.fn(async () => ({ kind: 'unavailable' })); bridge(invoke);
    const host = createMissingMediaHost(session, async () => ({ get, put }), undefined,
      { restoreNative, fetchShippedSample });
    const entries = await host.list(); expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.folderRecoveryUnavailable).toBe(true);
    const file = new Blob([bytes], { type: 'audio/wav' });
    for (const recover of [
      () => host.relink(entry, file), () => host.useDifferentFile(entry, file),
      () => host.useCachedFile(entry), () => host.useShippedSample(entry),
    ]) expect(await recover()).toEqual({ ok: false, reason: 'folder-recovery-unavailable' });
    const matched = await host.matchFiles([{ file, fileName: 'original.wav' }]);
    expect(matched.matches).toEqual([]);
    expect(matched.unresolvedAssetIds).toContain(asset.id);
    expect(restoreNative).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled(); expect(fetchShippedSample).not.toHaveBeenCalled();
    expect(session.dispatchCompound).not.toHaveBeenCalled();
  });

  it('uses verified folder availability for missing-media rows and preserves a known unavailable entry', async () => {
    const cache = { get: vi.fn(async () => new Blob([bytes])), put: vi.fn(async () => {}) };
    const assets = { [asset.id]: asset };
    expect(await deriveMissingMedia(assets, cache, undefined, { folderProbe: async () => 'available' })).toEqual([]);
    expect(cache.get).not.toHaveBeenCalled();
    const entries = await deriveMissingMedia(assets, cache, undefined, { folderProbe: async () => 'unavailable' });
    expect(entries).toMatchObject([{ assetId: asset.id, reason: 'folder-unavailable' }]);
    const libraryId = 'joylib-' + 'a'.repeat(64);
    const retained = [{ ...entries[0]!, assetId: libraryId, record: { ...asset, id: libraryId } }];
    const fetchFile = vi.fn(async () => ({ ok: true }));
    expect(await withoutLibraryServedEntries(retained, { isDesktop: () => true, fetchFile })).toEqual(retained);
    expect(fetchFile).not.toHaveBeenCalled();
  });
});
