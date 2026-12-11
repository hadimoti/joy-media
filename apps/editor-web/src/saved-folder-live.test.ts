import { afterEach, expect, it, vi } from 'vitest';
import {
  openSavedFolderExportOriginal,
  SavedOriginalTransientError,
} from './saved-folder-export-original.js';
afterEach(() => vi.unstubAllGlobals());
it('refuses a changed live original without revoking its independent export snapshot', async () => {
  const hash = 'a'.repeat(64),
    token = 'b'.repeat(48);
  let live = 'current';
  const invoke = vi.fn(async (_channel: string, payload: { action: string }) =>
    payload.action === 'open'
      ? {
          kind: 'opened',
          token,
          projectId: 'p',
          revision: 'r',
          assetId: 'v',
          sha256: hash,
          bytes: 3,
          mimeType: 'video/mp4',
        }
      : payload.action === 'live'
        ? { kind: live, revision: 'r' }
        : { kind: 'released' },
  );
  vi.stubGlobal('window', {
    location: { origin: 'joy-media-app://renderer' },
    joyDesktop: { channels: ['desktop.media.project.folder.export-original'], invoke },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { headers: { 'content-length': '3' } })),
  );
  const original = await openSavedFolderExportOriginal('p', 'r', 'v', {
    id: 'v',
    kind: 'video',
    sha256: hash,
    bytes: 3,
    displayName: 'synthetic',
    descriptor: { mimeType: 'video/mp4' },
  });
  expect(original).toBeDefined();
  await expect(original!.assertLive()).resolves.toBeUndefined();
  live = 'changed';
  await expect(original!.assertLive()).rejects.toThrow(/changed|unavailable/i);
  await expect(original!.assertCurrent()).resolves.toBeUndefined();
  original!.release();
});

it('distinguishes transient admission and live-check failures from changed bytes', async () => {
  const hash = 'a'.repeat(64),
    token = 'b'.repeat(48);
  let kind = 'busy';
  const invoke = vi.fn(async (_channel: string, payload: { action: string }) =>
    payload.action === 'open'
      ? kind === 'busy'
        ? { kind: 'busy' }
        : {
            kind: 'opened',
            token,
            projectId: 'p',
            revision: 'r',
            assetId: 'v',
            sha256: hash,
            bytes: 3,
            mimeType: 'video/mp4',
          }
      : payload.action === 'live'
        ? { kind: 'unavailable' }
        : { kind: 'released' },
  );
  vi.stubGlobal('window', {
    location: { origin: 'joy-media-app://renderer' },
    joyDesktop: { channels: ['desktop.media.project.folder.export-original'], invoke },
  });
  const asset = {
    id: 'v',
    kind: 'video' as const,
    sha256: hash,
    bytes: 3,
    displayName: 'v',
    descriptor: { mimeType: 'video/mp4' },
  };
  await expect(openSavedFolderExportOriginal('p', 'r', 'v', asset)).rejects.toBeInstanceOf(
    SavedOriginalTransientError,
  );
  kind = 'opened';
  invoke.mockRejectedValueOnce(new Error('transport'));
  await expect(openSavedFolderExportOriginal('p', 'r', 'v', asset)).rejects.toBeInstanceOf(
    SavedOriginalTransientError,
  );
  const original = await openSavedFolderExportOriginal('p', 'r', 'v', asset);
  await expect(original!.assertLive()).rejects.toBeInstanceOf(SavedOriginalTransientError);
  original!.release();
});
