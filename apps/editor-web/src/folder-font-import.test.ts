import { afterEach, expect, it, vi } from 'vitest';
import { importFolderFont } from './folder-media-preview.js';

afterEach(() => vi.unstubAllGlobals());
it('streams a synthetic font through the dedicated channel and aborts on cancellation', async () => {
  const token = 'a'.repeat(48);
  const asset = {
    id: 'folder-import-' + 'b'.repeat(32),
    displayName: 'font.ttf',
    sha256: 'c'.repeat(64),
    bytes: 12,
    mimeType: 'font/ttf',
  };
  let current = true;
  const invoke = vi.fn(async (_channel: string, envelope: { request: Record<string, unknown> }) => {
    if (envelope.request.action === 'begin-font-import') {
      current = false;
      return {
        kind: 'begun',
        token,
        revision: 'r1',
        sha256: asset.sha256,
        bytes: asset.bytes,
        assetId: asset.id,
      };
    }
    return { kind: 'discarded' };
  });
  vi.stubGlobal('window', {
    location: { origin: 'joy-media-app://renderer' },
    joyDesktop: { channels: ['desktop.media.project.folder.font-import'], invoke },
  });
  expect(
    await importFolderFont('project', 'r1', asset, new Blob([new Uint8Array(12)]), () => current),
  ).toBe('stale');
  expect(invoke.mock.calls.map((call) => call[1].request.action)).toEqual([
    'begin-font-import',
    'abort',
  ]);
  expect(
    invoke.mock.calls.every((call) => call[0] === 'desktop.media.project.folder.font-import'),
  ).toBe(true);
});
