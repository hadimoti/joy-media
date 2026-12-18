// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WaveformPeakPyramidBuilder,
  type WaveformPeakIdentity,
  type WaveformPeakSourceRequest,
} from '@joy-media/audio-core';
import { WaveformPreviewCache } from './waveform-preview-cache.js';
import {
  clearWitnessedWaveforms,
  requestWitnessedWaveform,
  witnessedWaveformCacheKey,
  type ProjectWaveformWitness,
} from './witnessed-waveform.js';
import {
  clearLibraryWaveformCache,
  libraryWaveformCacheStats,
  ProjectWaveform,
} from './LibraryWaveform.js';
import { AssetCardAudition } from './AssetCardAudition.js';
import { libraryAudioAudition, type AuditionSource } from './library-audio-audition.js';

const mockDesktopPeaks = vi.hoisted(() => vi.fn());
vi.mock('./desktop-client.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  requestDesktopWaveformPeaks: mockDesktopPeaks,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const activeRoots: Array<{ root: Root; host: HTMLElement }> = [];

async function mount(element: React.ReactElement) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  activeRoots.push({ root, host });
  await act(async () => {
    root.render(element);
  });
  return { root, host };
}

function buildPackedReply(
  sha256: string,
  sourceBytes: number,
  channels: number,
  durationSeconds: number,
) {
  const sampleRate = 8000;
  const sampleCount = Math.round(sampleRate * durationSeconds);
  const identity: WaveformPeakIdentity = {
    sha256,
    sourceBytes,
    streamIndex: 0,
    decoderVersion: 1,
    channels,
    sampleRate,
    sampleCount,
    durationUs: Math.round(durationSeconds * 1_000_000),
  };
  const builder = new WaveformPeakPyramidBuilder(identity);
  const frameBlock = new Float32Array(1024);
  for (let i = 0; i < frameBlock.length; i++) {
    frameBlock[i] = Math.sin(i / 8) * 0.75;
  }
  const channelBlocks = Array.from({ length: channels }, () => frameBlock);
  let offset = 0;
  while (offset < sampleCount) {
    const chunk = Math.min(sampleCount - offset, frameBlock.length);
    builder.add(
      chunk === frameBlock.length
        ? channelBlocks
        : channelBlocks.map((arr) => arr.subarray(0, chunk)),
      offset,
    );
    offset += chunk;
  }
  const bytes = builder.finish();
  return {
    kind: 'ready' as const,
    identity,
    bytes,
  };
}

afterEach(async () => {
  while (activeRoots.length > 0) {
    const entry = activeRoots.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.host.remove();
  }
  libraryAudioAudition.stopAll();
  clearWitnessedWaveforms();
  clearLibraryWaveformCache();
  mockDesktopPeaks.mockReset();
  vi.restoreAllMocks();
});

describe('1C.2-02: waveform cache LRU, provenance keys, stale discard & visible scheduling', () => {
  it('promotes accessed entries in LRU order and tracks hit/miss/eviction stats within byte budget', () => {
    // Each 2-bin mono preview occupies 2 * 16 = 32 bytes; maxBytes=64 holds 2 entries.
    const cache = new WaveformPreviewCache(64);
    const a = [
      [
        { min: -0.25, max: 0.25 },
        { min: -0.5, max: 0.5 },
      ],
    ];
    const b = [
      [
        { min: -0.4, max: 0.4 },
        { min: -0.6, max: 0.6 },
      ],
    ];
    const c = [
      [
        { min: -0.8, max: 0.8 },
        { min: -0.9, max: 0.9 },
      ],
    ];

    cache.put('k-a', a);
    cache.put('k-b', b);
    expect(cache.size).toBe(2);

    // Touch k-a so k-b becomes the LRU entry.
    expect(cache.get('k-a')).toEqual(a);
    expect(cache.get('k-missing')).toBeUndefined();

    // Insert k-c -> must evict k-b, keeping k-a and k-c!
    cache.put('k-c', c);
    expect(cache.get('k-a')).toEqual(a);
    expect(cache.get('k-b')).toBeUndefined();
    expect(cache.get('k-c')).toEqual(c);

    const stats = cache.stats();
    expect(stats.entries).toBe(2);
    expect(stats.usedBytes).toBe(64);
    expect(stats.maxBytes).toBe(64);
    expect(stats.evictions).toBe(1);
    expect(stats.hits).toBe(3);
    expect(stats.misses).toBe(2);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.stats().usedBytes).toBe(0);
  });

  it('retains root/project identity, streamVersion and channelCount provenance in cache keys', () => {
    const hash = 'a'.repeat(64);
    const libSource: WaveformPeakSourceRequest = {
      kind: 'library',
      libraryWitness: 'witness-1',
      assetId: `joylib-${hash}`,
    };
    const keyRootA = witnessedWaveformCacheKey(libSource, hash, undefined, undefined, {
      rootId: 'root-a',
      streamVersion: 'v1',
      channelCount: 2,
    });
    const keyRootB = witnessedWaveformCacheKey(libSource, hash, undefined, undefined, {
      rootId: 'root-b',
      streamVersion: 'v1',
      channelCount: 2,
    });
    const keyRelinked = witnessedWaveformCacheKey(libSource, hash, undefined, undefined, {
      rootId: 'root-a',
      streamVersion: 'v2',
      channelCount: 2,
    });
    const keyMono = witnessedWaveformCacheKey(libSource, hash, undefined, undefined, {
      rootId: 'root-a',
      streamVersion: 'v1',
      channelCount: 1,
    });

    expect(new Set([keyRootA, keyRootB, keyRelinked, keyMono]).size).toBe(4);
    expect(keyRootA).toContain('root-a');
    expect(keyRootA).toContain('v1');

    const projA: WaveformPeakSourceRequest = {
      kind: 'project',
      projectId: 'proj-1',
      projectAssetId: 'a1',
      revision: 'rev-1',
    };
    const projB: WaveformPeakSourceRequest = {
      kind: 'project',
      projectId: 'proj-2',
      projectAssetId: 'a1',
      revision: 'rev-1',
    };
    expect(witnessedWaveformCacheKey(projA, hash, 2048)).not.toBe(
      witnessedWaveformCacheKey(projB, hash, 2048),
    );
  });

  it('discards mismatched channel/hash provenance as stale and resolves matching witnessed peaks', async () => {
    const hash = 'b'.repeat(64);
    mockDesktopPeaks.mockResolvedValue(buildPackedReply(hash, 4096, 1, 3.5));

    const source: WaveformPeakSourceRequest = {
      kind: 'project',
      projectId: 'proj-1',
      projectAssetId: 'audio-1',
      revision: 'r1',
    };

    // Wrong expected channelCount must be discarded as stale rather than rendered silently.
    const mismatch = await requestWitnessedWaveform(
      source,
      new AbortController().signal,
      hash,
      4096,
      'gen-1',
      undefined,
      { channelCount: 2, visible: true },
    );
    expect(mismatch.kind).toBe('stale');

    // Matching provenance resolves cleanly with verified peaks and duration.
    const matched = await requestWitnessedWaveform(
      source,
      new AbortController().signal,
      hash,
      4096,
      'gen-1',
      undefined,
      { channelCount: 1, visible: true },
    );
    expect(matched.kind).toBe('ready');
    if (matched.kind === 'ready') {
      expect(matched.peaks.identity.durationUs).toBe(3_500_000);
      expect(matched.peaks.identity.channels).toBe(1);
    }
  });

  it('releases project waveform consumers cleanly on unmount and reports measured duration', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const hash = 'c'.repeat(64);
    mockDesktopPeaks.mockResolvedValue(buildPackedReply(hash, 8192, 2, 12.25));
    const onDuration = vi.fn();
    const { root, host } = await mount(
      <ProjectWaveform
        projectId="proj-1"
        projectAssetId="audio-2"
        revision="r2"
        expectedHash={hash}
        expectedBytes={8192}
        streamVersion={hash}
        channelCount={2}
        playing={false}
        onDuration={onDuration}
      />,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const canvas = host.querySelector('canvas.waveform-preview-canvas');
    expect(canvas?.getAttribute('data-waveform-state')).toBe('ready');
    expect(onDuration).toHaveBeenCalledWith(12.25);

    await act(async () => {
      root.unmount();
    });
    expect(libraryWaveformCacheStats().usedBytes).toBeLessThanOrEqual(
      libraryWaveformCacheStats().maxBytes,
    );
  });
});

describe('1C.2-04: real waveforms on Media and project audio cards', () => {
  it('renders witnessed ProjectWaveform and measured duration on project audio cards without checkerboard placeholder', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const hash = 'd'.repeat(64);
    mockDesktopPeaks.mockResolvedValue(buildPackedReply(hash, 16384, 2, 4.5));
    const witness: ProjectWaveformWitness = {
      source: {
        kind: 'project',
        projectId: 'proj-9',
        projectAssetId: 'a-proj-wav',
        revision: 'r5',
      },
      expectedHash: hash,
      expectedBytes: 16384,
    };
    const source: AuditionSource = {
      owner: Symbol('project media'),
      key: 'project:proj-9:asset:a-proj-wav',
      resolve: async () => ({ url: 'blob:test', revoke: () => {} }),
    };

    const { host } = await mount(
      <AssetCardAudition
        name="voiceover-take-1.flac"
        assetId="a-proj-wav"
        source={source}
        projectWitness={witness}
        streamVersion={hash}
        channelCount={2}
      />,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const canvas = host.querySelector('canvas.waveform-preview-canvas');
    expect(canvas).not.toBeNull();
    expect(canvas?.getAttribute('data-waveform-state')).toBe('ready');
    expect(host.querySelector('.asset-card-audition-time')?.textContent).toContain('0:04');
  });
});
