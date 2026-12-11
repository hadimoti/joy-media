import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BrowserControlPlaneClient } from './local-media-client.js';
import {
  loadProjectExportHistory,
  recoverInterruptedProjectExports,
  saveProjectExportHistory,
  type ProjectExportProcessEntry,
} from './export-history.js';
import {
  confirmInternalExportCleanup,
  ExportInternalCleanupNotice,
  INTERNAL_EXPORT_CLEANUP_WARNING,
  updateInternalExportCleanupEntry,
} from './export-internal-cleanup.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

const base = {
  id: 'synthetic-export',
  projectId: 'synthetic-project',
  filename: 'synthetic.mp4',
  startedAt: '2026-12-04T00:00:00.000Z',
  fingerprint: 'synthetic-fingerprint',
  revision: 1,
  presetId: 'synthetic-preset',
  manifest: { width: 640, height: 360, durationUs: 1_000_000, frameRate: 30 },
} as const;

const verified: ProjectExportProcessEntry = {
  ...base,
  status: 'completed',
  cacheState: 'ready',
  sha256: 'a'.repeat(64),
  totalBytes: 123,
  verification: {
    verifierVersion: 'joy-final-encoded-export-verifier-v1',
    decoderVersion: 'joy-browser-final-encoded-export-decoder-v1',
    checkedAt: '2026-12-04T00:00:01.000Z',
    status: 'verified',
    scope: 'decoded-final-encoded-export',
    facts: {
      container: 'mp4',
      width: 640,
      height: 360,
      durationUs: 1_000_000,
      videoStreamCount: 1,
      audioStreamCount: 1,
      presentationFrameCount: 30,
    },
    checkKinds: [
      'container',
      'video-streams',
      'audio-streams',
      'dimensions',
      'duration',
      'video-pts',
      'video-decode',
      'audio-decode',
    ],
  },
};

describe('internal export cleanup visibility', () => {
  it('confirms only an acknowledged removal and keeps cleanup errors from failing the export', async () => {
    const removed = vi.fn(async () => ({ removed: true }));
    const noMatch = vi.fn(async () => ({ removed: false }));
    const failed = vi.fn(async () => {
      throw new Error('synthetic cleanup failure');
    });

    await expect(confirmInternalExportCleanup(removed)).resolves.toBe(true);
    await expect(confirmInternalExportCleanup(noMatch)).resolves.toBe(false);
    await expect(confirmInternalExportCleanup(failed)).resolves.toBe(false);
    expect(removed).toHaveBeenCalledTimes(1);
    expect(noMatch).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('persists an unconfirmed desktop cleanup beside a verified completed export', async () => {
    const bridge = {
      invoke: vi.fn(async () => {
        throw new Error('synthetic IPC failure');
      }),
    };
    const client = new BrowserControlPlaneClient(bridge);
    const confirmed = await confirmInternalExportCleanup(() =>
      client.deleteInternalAsset(base.projectId, 'synthetic-stage'),
    );
    expect(bridge.invoke).toHaveBeenCalledWith('desktop.media.asset.remove-internal', {
      assetId: 'synthetic-stage',
    });
    const storage = memoryStorage();
    saveProjectExportHistory(storage, base.projectId, [
      updateInternalExportCleanupEntry(
        { ...verified, stagedAssetId: 'synthetic-stage' },
        undefined,
        !confirmed,
      ),
    ]);

    const [loaded] = loadProjectExportHistory(storage, base.projectId);
    expect(loaded).toMatchObject({
      status: 'completed',
      cacheState: 'ready',
      stagedAssetId: 'synthetic-stage',
      internalCleanupUnconfirmed: true,
      verification: { status: 'verified' },
    });
    expect(
      renderToStaticMarkup(createElement(ExportInternalCleanupNotice, { entry: loaded! })),
    ).toContain(INTERNAL_EXPORT_CLEANUP_WARNING);
    expect(
      renderToStaticMarkup(createElement(ExportInternalCleanupNotice, { entry: verified })),
    ).toBe('');
  });

  it('shows unconfirmed cleanup after an interruption without claiming export success', () => {
    const storage = memoryStorage();
    const running: ProjectExportProcessEntry = {
      ...base,
      status: 'running',
      cacheState: 'none',
      stagedAssetId: 'synthetic-stage',
    };
    saveProjectExportHistory(storage, base.projectId, [running]);

    const [recovered] = recoverInterruptedProjectExports(storage, base.projectId);
    expect(recovered).toMatchObject({ status: 'interrupted-retryable', cacheState: 'none' });
    expect(
      renderToStaticMarkup(createElement(ExportInternalCleanupNotice, { entry: recovered! })),
    ).toContain(INTERNAL_EXPORT_CLEANUP_WARNING);
    expect(
      renderToStaticMarkup(createElement(ExportInternalCleanupNotice, { entry: running })),
    ).toBe('');
  });

  it('retains a failed export and its separate cleanup warning on reload', () => {
    const storage = memoryStorage();
    const failed: ProjectExportProcessEntry = {
      ...base,
      status: 'failed',
      cacheState: 'none',
      error: 'synthetic export failure',
      internalCleanupUnconfirmed: true,
    };
    saveProjectExportHistory(storage, base.projectId, [failed]);

    const [loaded] = loadProjectExportHistory(storage, base.projectId);
    expect(loaded).toMatchObject({
      status: 'failed',
      cacheState: 'none',
      error: 'synthetic export failure',
      internalCleanupUnconfirmed: true,
    });
    expect(
      renderToStaticMarkup(createElement(ExportInternalCleanupNotice, { entry: loaded! })),
    ).toContain(INTERNAL_EXPORT_CLEANUP_WARNING);
  });

  it('clears only the acknowledged stage and keeps earlier unconfirmed cleanup visible', () => {
    const failed: ProjectExportProcessEntry = {
      ...base,
      status: 'failed',
      cacheState: 'none',
      error: 'synthetic export failure',
      stagedAssetId: 'synthetic-stage',
    };
    const unknown = updateInternalExportCleanupEntry(failed, undefined, true);
    expect(unknown).toMatchObject({
      status: 'failed',
      stagedAssetId: 'synthetic-stage',
      internalCleanupUnconfirmed: true,
    });
    expect(updateInternalExportCleanupEntry(failed, 'different-stage', false)).toBe(failed);

    const cleaned = updateInternalExportCleanupEntry(failed, 'synthetic-stage', false);
    expect(cleaned).toMatchObject({ status: 'failed', error: 'synthetic export failure' });
    expect(cleaned).not.toHaveProperty('stagedAssetId');
    expect(
      renderToStaticMarkup(createElement(ExportInternalCleanupNotice, { entry: cleaned })),
    ).toBe('');

    const earlierUnconfirmed = updateInternalExportCleanupEntry(unknown, 'synthetic-stage', true);
    expect(earlierUnconfirmed).not.toHaveProperty('stagedAssetId');
    expect(earlierUnconfirmed).toMatchObject({
      internalCleanupUnconfirmed: true,
      status: 'failed',
    });
  });
});
