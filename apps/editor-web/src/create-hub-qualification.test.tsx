// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  createProjectBinState,
  createProjectFolder,
  filterAndSortMediaItems,
  moveAssetToProjectFolder,
  reconcileMultiFileImportBatch,
  reconcileProjectBinAssets,
  removeBinReference,
  renameProjectFolder,
  resolveMediaCardFit,
} from './project-bin-folders.js';
import { createBoundedDerivativeBatcher } from './derivative-batch-telemetry.js';
import { createWaveformUiLeaseManager } from './waveform-ui-lease.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('Create hub, Media bin, Text retirement, and Waveform leases (1A-03/04, 1B-01/03..06/08..10, 1C.2-02..08)', () => {
  it('1B-01 & 1B-03: keeps project-first bin isolated, moves/removes folder references without deleting originals, and preserves siblings on partial multi-file import', () => {
    let bin = createProjectBinState('proj-a', { online: false });
    expect(bin.defaultScope).toBe('project');

    bin = reconcileProjectBinAssets(bin, [
      {
        assetId: 'a-video',
        projectId: 'proj-a',
        displayName: 'Interview.mp4',
        kind: 'video',
        origin: 'imported',
        createdAt: '2026-12-17T08:00:00Z',
        durationUs: 12_000_000,
        sizeBytes: 5_000_000,
        legacyTags: ['broll', 'interview'],
      },
      {
        assetId: 'a-tts',
        projectId: 'proj-a',
        displayName: 'Narration FA.wav',
        kind: 'audio',
        origin: 'tts',
        createdAt: '2026-12-17T08:05:00Z',
        durationUs: 4_000_000,
        sizeBytes: 400_000,
      },
      {
        assetId: 'a-other-project',
        projectId: 'proj-b',
        displayName: 'Leak.mp4',
        kind: 'video',
        origin: 'imported',
        createdAt: '2026-12-17T08:06:00Z',
      },
    ]);
    // Zero cross-project leakage.
    expect(bin.references.map((r) => r.assetId)).toEqual(['a-video', 'a-tts']);

    bin = createProjectFolder(bin, {
      id: 'f-1',
      name: 'Scenes',
      createdAt: '2026-12-17T08:01:00Z',
    });
    bin = renameProjectFolder(bin, 'f-1', 'Dailies');
    bin = moveAssetToProjectFolder(bin, 'a-video', 'f-1');
    expect(bin.folders[0]?.name).toBe('Dailies');
    expect(bin.references.find((r) => r.assetId === 'a-video')?.folderId).toBe('f-1');

    const removed = removeBinReference(bin, 'a-tts');
    expect(removed.removedAssetId).toBe('a-tts');
    expect(removed.originalDeleted).toBe(false);
    expect(removed.sharedLibraryDeleted).toBe(false);
    expect(removed.nextState.references).toHaveLength(1);

    // Multi-file batch preserves successful siblings alongside duplicate/failed/canceled items.
    const batch = reconcileMultiFileImportBatch('project', new Set(['hash-dup']), [
      { fileName: 'ok.mp4', identityKey: 'hash-ok', assetId: 'a-ok' },
      { fileName: 'dup.mp4', identityKey: 'hash-dup', assetId: 'a-dup' },
      { fileName: 'corrupt.mov', identityKey: 'hash-bad', error: 'Unreadable container' },
      { fileName: 'aborted.wav', identityKey: 'hash-cancel', canceled: true },
    ]);
    expect(batch.importedCount).toBe(1);
    expect(batch.duplicateCount).toBe(1);
    expect(batch.failedCount).toBe(1);
    expect(batch.canceledCount).toBe(1);
    expect(batch.originalsUntouched).toBe(true);
  });

  it('1B-05 & 1B-06: applies matte cover/contain alpha fit and distinct kind/origin/legacy-tag/sort filtering', () => {
    expect(resolveMediaCardFit({ kind: 'video', hasAlpha: false })).toEqual({
      objectFit: 'cover',
      showCheckerboard: false,
    });
    expect(resolveMediaCardFit({ kind: 'image', hasAlpha: true })).toEqual({
      objectFit: 'contain',
      showCheckerboard: true,
    });

    const items = [
      {
        assetId: '1',
        projectId: 'p',
        displayName: 'Alpha Logo.png',
        kind: 'image' as const,
        origin: 'imported' as const,
        createdAt: '2026-12-16T01:00:00Z',
        sizeBytes: 200,
        legacyTags: ['brand-pack'],
      },
      {
        assetId: '2',
        projectId: 'p',
        displayName: 'Voice Take.wav',
        kind: 'audio' as const,
        origin: 'recorded' as const,
        createdAt: '2026-12-17T01:00:00Z',
        durationUs: 9_000_000,
        sizeBytes: 900,
      },
    ];
    expect(
      filterAndSortMediaItems(items, {
        kind: 'all',
        origin: 'all',
        query: 'brand-pack',
        sort: 'newest',
      }).map((i) => i.assetId),
    ).toEqual(['1']);
    expect(
      filterAndSortMediaItems(items, {
        kind: 'audio',
        origin: 'recorded',
        query: '',
        sort: 'size',
      }).map((i) => i.assetId),
    ).toEqual(['2']);
  });

  it('1B-04: measures assetIterations vs ipcCalls independently and rejects stale/canceled derivative batches', async () => {
    const batcher = createBoundedDerivativeBatcher({ maxBatchSize: 2 });
    const fetcher = vi.fn(async (ids: readonly string[]) =>
      ids.map((assetId) => ({ assetId, rootId: 'root-1', status: 'ready' as const })),
    );
    const results = await batcher.requestVisible('root-1', ['a', 'b', 'c', 'a'], fetcher);
    expect(results).toHaveLength(3);
    const snap = batcher.snapshot();
    expect(snap.assetIterations).toBe(4);
    expect(snap.ipcCalls).toBe(2);
    expect(snap.browserDerivativesSupported).toBe(true);

    // Rejects mismatched root results cleanly.
    const wrongRoot = await batcher.requestVisible('root-2', ['x'], async () => [
      { assetId: 'x', rootId: 'root-1', status: 'ready' },
    ]);
    expect(wrongRoot).toEqual([]);
    expect(batcher.snapshot().rejectedStaleResults).toBe(1);
  });

  it('1B-10 & 1C.2-02/08: removes metadata-only Google Fonts discovery from TextPanel and manages bounded waveform UI leases with zero fake audio bars', async () => {
    const textPanelSrc = readFileSync(join(here, 'TextPanel.tsx'), 'utf8');
    expect(textPanelSrc).not.toContain('font-catalog-discovery');
    expect(textPanelSrc).not.toContain('Optional font catalog discovery');
    expect(textPanelSrc).toContain('onRequestInspectorEdit');

    const auditionSrc = readFileSync(join(here, 'AssetCardAudition.tsx'), 'utf8');
    expect(auditionSrc).not.toContain('FAKE_WAVEFORM');

    const lease = createWaveformUiLeaseManager({ maxEntries: 4 });
    let resolvePending!: (p: {
      key: string;
      peaks: number[];
      durationSec: number;
      sampleRate: number;
    }) => void;
    const pendingPromise = lease.acquire(
      'card-1',
      'wav-a',
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );
    lease.release('card-1', 'wav-a');
    resolvePending({ key: 'wav-a', peaks: [0.2, 0.8], durationSec: 2, sampleRate: 48000 });
    expect(await pendingPromise).toBeUndefined();
    expect(lease.snapshot().canceledDecodes).toBe(1);

    const loaded = await lease.acquire('card-2', 'wav-b', async () => ({
      key: 'wav-b',
      peaks: [0.1, 0.5, 0.9],
      durationSec: 3,
      sampleRate: 48000,
    }));
    expect(loaded?.peaks).toEqual([0.1, 0.5, 0.9]);
    lease.retireScope();
    expect(lease.snapshot().cachedEntries).toBe(0);
    expect(lease.snapshot().activeLeases).toBe(0);
  });
});
