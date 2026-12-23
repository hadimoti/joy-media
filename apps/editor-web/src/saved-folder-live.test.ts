import { afterEach, expect, it, vi } from 'vitest';
import {
  openSavedFolderExportOriginal,
  SAVED_ORIGINAL_LIVE_CHECK_TIMEOUT_MS,
  SavedOriginalTransientError,
} from './saved-folder-export-original.js';
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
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

it('allows a slow-but-valid live check past 2s while still failing closed past the bounded timeout', async () => {
  vi.useFakeTimers();
  const hash = 'a'.repeat(64);
  const token = 'b'.repeat(48);
  let resolveLive!: (value: unknown) => void;
  const invoke = vi.fn((_channel: string, payload: { action: string }) => {
    if (payload.action === 'open') {
      return Promise.resolve({
        kind: 'opened',
        token,
        projectId: 'p',
        revision: 'r',
        assetId: 'v',
        sha256: hash,
        bytes: 3,
        mimeType: 'video/mp4',
      });
    }
    if (payload.action === 'live') {
      return new Promise((resolve) => {
        resolveLive = resolve;
      });
    }
    return Promise.resolve({ kind: 'released' });
  });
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
  const original = await openSavedFolderExportOriginal('p', 'r', 'v', asset);
  expect(original).toBeDefined();

  // Slow startup reply at 2.5s succeeds instead of falsely flagging the original as changed.
  const slowCheck = original!.assertLive();
  await vi.advanceTimersByTimeAsync(2500);
  resolveLive({ kind: 'current', revision: 'r' });
  await expect(slowCheck).resolves.toBeUndefined();

  // A hung live check still fails closed past SAVED_ORIGINAL_LIVE_CHECK_TIMEOUT_MS.
  const hungCheck = original!.assertLive();
  const hungExpectation = expect(hungCheck).rejects.toBeInstanceOf(SavedOriginalTransientError);
  await vi.advanceTimersByTimeAsync(SAVED_ORIGINAL_LIVE_CHECK_TIMEOUT_MS);
  await hungExpectation;

  original!.release();
});
