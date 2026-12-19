// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WaveformPeakPyramidBuilder, type WaveformPeakIdentity } from '@joy-media/audio-core';
import { TimelineElementMedia } from './TimelineElementVisual.js';
import { clearTimelineMediaCaches, TimelineMediaCacheScope } from './timeline-media-cache.js';
import type { ProjectWaveformWitness } from './witnessed-waveform.js';

const mockDesktopPeaks = vi.hoisted(() => vi.fn());
vi.mock('./desktop-client.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  requestDesktopWaveformPeaks: mockDesktopPeaks,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function buildPackedReply(sha256: string, sourceBytes: number) {
  const sampleRate = 8000;
  const sampleCount = 16000;
  const identity: WaveformPeakIdentity = {
    sha256,
    sourceBytes,
    streamIndex: 0,
    decoderVersion: 1,
    channels: 2,
    sampleRate,
    sampleCount,
    durationUs: 2_000_000,
  };
  const builder = new WaveformPeakPyramidBuilder(identity);
  const block = new Float32Array(sampleCount);
  for (let i = 0; i < block.length; i += 1) {
    block[i] = Math.sin(i / 12) * 0.8;
  }
  builder.add([block, block], 0);
  return {
    kind: 'ready' as const,
    identity,
    bytes: builder.finish(),
  };
}

afterEach(() => {
  clearTimelineMediaCaches();
  mockDesktopPeaks.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('BUG-02: Timeline cross-track audio clip move (A2 -> A1) waveform retention', () => {
  it('retains verified waveform across unmount/remount on track move even while autosave revision advances', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const sha256 = 'e'.repeat(64);
    const sourceBytes = 32044;
    mockDesktopPeaks
      .mockResolvedValueOnce(buildPackedReply(sha256, sourceBytes))
      .mockResolvedValue({ kind: 'stale' as const });

    const scope = new TimelineMediaCacheScope();
    const media = {
      assetId: 'audio-clip-asset',
      durationUs: 2_000_000,
      sourceInUs: 0,
    };
    const makeWitness = (revision: string): ProjectWaveformWitness => ({
      source: {
        kind: 'project',
        projectId: 'proj-move',
        projectAssetId: 'audio-clip-asset',
        revision,
      },
      expectedHash: sha256,
      expectedBytes: sourceBytes,
    });

    // 1. Mount clip on track A2 at revision r1: loads witnessed waveform canvas.
    const trackA2 = document.createElement('div');
    document.body.appendChild(trackA2);
    const rootA2 = createRoot(trackA2);

    await act(async () => {
      rootA2.render(
        <TimelineElementMedia
          cacheScope={scope}
          kind="audio"
          widthPx={240}
          pixelsPerSecond={120}
          media={media}
          projectWaveform={makeWitness('r1')}
          waveformRenderer="canvas"
        />,
      );
    });

    await vi.waitFor(() => {
      expect(trackA2.querySelector('canvas[data-waveform-canvas="true"]')).not.toBeNull();
    });
    expect(trackA2.querySelector('.timeline-clip-waveform.is-placeholder')).toBeNull();

    // 2. Move clip from A2 -> A1: A2 unmounts and A1 mounts a fresh TimelineElementMedia
    //    at revision r2 while SQLite autosave transiently returns { kind: 'stale' }.
    const trackA1 = document.createElement('div');
    document.body.appendChild(trackA1);
    const rootA1 = createRoot(trackA1);

    await act(async () => {
      rootA2.unmount();
      rootA1.render(
        <TimelineElementMedia
          cacheScope={scope}
          kind="audio"
          widthPx={240}
          pixelsPerSecond={120}
          media={media}
          projectWaveform={makeWitness('r2')}
          waveformRenderer="canvas"
        />,
      );
    });

    // Waveform canvas MUST remain mounted immediately on A1 — never reverting to an empty ghost placeholder!
    expect(trackA1.querySelector('.timeline-clip-waveform.is-placeholder')).toBeNull();
    expect(trackA1.querySelector('canvas[data-waveform-canvas="true"]')).not.toBeNull();
    expect(
      trackA1
        .querySelector('canvas[data-waveform-canvas="true"]')
        ?.getAttribute('data-waveform-silence-flat'),
    ).toBe('false');

    // 3. Invalidating the asset generation on the scope must immediately evict the cached source.
    await act(async () => {
      scope.invalidateAsset('audio-clip-asset');
      rootA1.render(
        <TimelineElementMedia
          cacheScope={scope}
          kind="audio"
          widthPx={240}
          pixelsPerSecond={120}
          media={media}
          projectWaveform={makeWitness('r3')}
          waveformRenderer="canvas"
        />,
      );
    });
    expect(trackA1.querySelector('.timeline-clip-waveform.is-placeholder')).not.toBeNull();

    await act(async () => {
      rootA1.unmount();
    });
    trackA2.remove();
    trackA1.remove();
  });
});
