import { afterEach, expect, it, vi } from 'vitest';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import { openProresPreview } from './prores-preview.js';

vi.mock('./folder-media-preview.js', () => ({
  inspectFolderMediaImport: async () => ({ kind: 'ready', revision: 'r1' }),
}));
afterEach(() => vi.unstubAllGlobals());

it('binds the derivative to the saved source and releases the opaque token', async () => {
  const token = 'a'.repeat(48),
    sha256 = 'b'.repeat(64);
  const invoke = vi.fn(async () => ({
    kind: 'ready',
    token,
    sourceSha256: sha256,
    sha256: 'c'.repeat(64),
    bytes: 10,
    mimeType: 'video/webm',
  }));
  vi.stubGlobal('window', {
    location: { origin: 'joy-media-app://renderer' },
    joyDesktop: {
      channels: ['desktop.media.project.folder.prores-preview'],
      invoke,
    },
  });
  vi.stubGlobal('document', { createElement: () => ({ canPlayType: () => '' }) });
  const asset: AssetRecordV1 = {
    id: 'a1',
    kind: 'video',
    displayName: 'alpha.mov',
    bytes: 123,
    sha256,
    descriptor: { mimeType: 'video/quicktime' },
  };
  const preview = await openProresPreview('p1', asset);
  expect(preview?.url).toBe('joy-media-app://renderer/_joy-prores-preview/' + token);
  expect(invoke).toHaveBeenCalledWith('desktop.media.project.folder.prores-preview', {
    version: 1,
    action: 'open',
    projectId: 'p1',
    assetId: 'a1',
    revision: 'r1',
    sha256,
  });
  preview?.release();
  expect(invoke).toHaveBeenLastCalledWith('desktop.media.project.folder.prores-preview', {
    version: 1,
    action: 'release',
    projectId: 'p1',
    token,
  });
});

it('uses the ordinary original fallback when the preview route is unavailable', async () => {
  const invoke = vi.fn(async () => ({ kind: 'unavailable' }));
  vi.stubGlobal('window', {
    location: { origin: 'joy-media-app://renderer' },
    joyDesktop: {
      channels: ['desktop.media.project.folder.prores-preview'],
      invoke,
    },
  });
  vi.stubGlobal('document', { createElement: () => ({ canPlayType: () => '' }) });
  const asset: AssetRecordV1 = {
    id: 'a1',
    kind: 'video',
    displayName: 'original.mov',
    bytes: 123,
    sha256: 'b'.repeat(64),
    descriptor: { mimeType: 'video/quicktime' },
  };
  expect(await openProresPreview('p1', asset)).toBeUndefined();
});
