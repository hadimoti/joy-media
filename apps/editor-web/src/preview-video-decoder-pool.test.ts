import { describe, expect, it, vi } from 'vitest';
import type { VideoClip } from '@joy-media/project-schema';
import type { HtmlMediaDecoder } from '@joy-media/playback-engine';
import { PreviewVideoOverlayPool } from './preview-video-decoder-pool.js';

function makeClip(id: string, assetId: string, startUs = 0, durationUs = 10_000_000): VideoClip {
  return {
    id,
    kind: 'video',
    assetId,
    startUs,
    durationUs,
    sourceInUs: 0,
  };
}

function makeFakeVideo() {
  let paused = true;
  const listeners = new Map<string, Set<() => void>>();
  const video = {
    src: '',
    muted: true,
    playsInline: true,
    preload: 'auto',
    crossOrigin: 'anonymous',
    playbackRate: 1,
    currentTime: 0,
    readyState: 4,
    videoWidth: 1080,
    videoHeight: 1920,
    seeking: false,
    get paused() {
      return paused;
    },
    play: vi.fn(async () => {
      paused = false;
    }),
    pause: vi.fn(() => {
      paused = true;
    }),
    load: vi.fn(),
    removeAttribute: vi.fn((name: string) => {
      if (name === 'src') video.src = '';
    }),
    addEventListener: vi.fn((type: string, fn: () => void) => {
      let set = listeners.get(type);
      if (set === undefined) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: () => void) => {
      listeners.get(type)?.delete(fn);
    }),
  };
  return video as unknown as HTMLVideoElement & {
    play: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
  };
}

function makeFakeDecoder(clipLabel: string): HtmlMediaDecoder {
  return {
    decode: vi.fn(async (token, sourceTimeUs, req) => ({
      assetId: token,
      sourceTimeUs,
      token: `${clipLabel}:${req}`,
      bitmap: { width: 1080, height: 1920, data: new Uint8ClampedArray(16) },
    })),
    captureCurrentFrame: vi.fn((req) => ({
      assetId: clipLabel,
      sourceTimeUs: 1_000_000,
      token: `${clipLabel}:${req}`,
      bitmap: { width: 1080, height: 1920, data: new Uint8ClampedArray(16) },
    })),
  };
}

describe('PreviewVideoOverlayPool', () => {
  it('decodes stacked overlay clips during paused scrub and disposes cleanly', async () => {
    const videos: Array<ReturnType<typeof makeFakeVideo>> = [];
    let token = 1;
    const pool = new PreviewVideoOverlayPool(4, {
      createVideo: () => {
        const video = makeFakeVideo();
        videos.push(video);
        return video;
      },
      createCanvas: () => ({ width: 0, height: 0 }) as HTMLCanvasElement,
      createDecoder: () => makeFakeDecoder('overlay'),
      seekAndWait: vi.fn(async () => undefined),
    });

    const v2 = makeClip('clip-v2', 'asset-v2');
    const frames = await pool.syncPaused({
      clips: [v2],
      playheadUs: 2_500_000,
      resolveSourceUrl: async () => 'blob:v2-captions',
      isCurrent: () => true,
      nextToken: () => token++,
      buildFrame: (clip, decoded) => ({
        node: {
          kind: 'video-frame',
          id: clip.id,
          zIndex: 0.25,
          opacity: 1,
          transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
          width: 1080,
          height: 1920,
          sourceTimeUs: decoded.sourceTimeUs,
          color: { r: 0, g: 0, b: 0, a: 0 },
        },
        bitmap: decoded.bitmap!,
      }),
    });

    expect(frames).toHaveLength(1);
    expect(frames[0]?.node.id).toBe('clip-v2');
    expect(pool.slotCount).toBe(1);

    pool.dispose();
    expect(pool.slotCount).toBe(0);
    expect(videos[0]?.pause).toHaveBeenCalled();
  });

  it('starts overlay playback, nudges drift during capturePlayingTick, and pauses exited clips', async () => {
    const videos: Array<ReturnType<typeof makeFakeVideo>> = [];
    let token = 1;
    const pool = new PreviewVideoOverlayPool(4, {
      createVideo: () => {
        const video = makeFakeVideo();
        videos.push(video);
        return video;
      },
      createCanvas: () => ({ width: 0, height: 0 }) as HTMLCanvasElement,
      createDecoder: () => makeFakeDecoder('v2'),
    });

    const v2 = makeClip('clip-v2', 'asset-v2', 0, 10_000_000);
    const buildFrame = (
      clip: VideoClip,
      decoded: {
        sourceTimeUs: number;
        bitmap?: { width: number; height: number; data: Uint8ClampedArray };
      },
    ) => ({
      node: {
        kind: 'video-frame' as const,
        id: clip.id,
        zIndex: 0.25,
        opacity: 1,
        transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
        width: 1080,
        height: 1920,
        sourceTimeUs: decoded.sourceTimeUs,
        color: { r: 0, g: 0, b: 0, a: 0 },
      },
      bitmap: decoded.bitmap!,
    });

    const initial = await pool.syncPlaying({
      clips: [v2],
      playheadUs: 1_000_000,
      resolveSourceUrl: async () => 'blob:v2-captions',
      isCurrent: () => true,
      nextToken: () => token++,
      buildFrame,
    });
    expect(initial).toHaveLength(1);
    expect(videos[0]?.play).toHaveBeenCalledTimes(1);

    // Simulate >45ms drift on tick and verify nudge + frame capture.
    videos[0]!.currentTime = 1.0;
    const tickFrames = pool.capturePlayingTick({
      clips: [v2],
      compositionTimeUs: 1_200_000,
      resolveSourceUrl: async () => 'blob:v2-captions',
      isCurrent: () => true,
      nextToken: () => token++,
      buildFrame,
    });
    expect(tickFrames).toHaveLength(1);
    expect(videos[0]?.currentTime).toBeCloseTo(1.2, 3);

    // Clip exits active window -> slot pauses and returns zero frames.
    const afterExit = pool.capturePlayingTick({
      clips: [],
      compositionTimeUs: 11_000_000,
      resolveSourceUrl: async () => 'blob:v2-captions',
      isCurrent: () => true,
      nextToken: () => token++,
      buildFrame,
    });
    expect(afterExit).toHaveLength(0);
    expect(videos[0]?.pause).toHaveBeenCalled();
  });
});
