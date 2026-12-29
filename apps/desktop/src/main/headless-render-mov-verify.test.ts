import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    exit: vi.fn(),
    setPath: vi.fn(),
    commandLine: { appendSwitch: vi.fn() },
    whenReady: vi.fn(() => new Promise<void>(() => undefined)),
  },
  BrowserWindow: vi.fn(),
  ipcMain: { handle: vi.fn() },
  net: { fetch: vi.fn() },
  session: { fromPartition: vi.fn() },
}));

import { checkedExistingMovVerification } from './headless-render.js';

function baseMovReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    container: 'mov',
    durationUs: 1_000_000,
    videoTrackCount: 1,
    decodedVideoFrames: 30,
    videoTracks: [
      {
        codec: 'prores',
        codecTag: 'ap4h',
        pixelFormat: 'yuva444p12le',
        alphaDecoded: true,
        decodedFrames: 30,
        width: 1080,
        height: 1920,
        frameRate: 30,
      },
    ],
    audioTrackCount: 1,
    decodedAudioFrames: 48_000,
    audioTracks: [
      {
        codec: 'pcm_s24le',
        sampleRate: 48000,
        channels: 2,
        decodedFrames: 48_000,
      },
    ],
    ...overrides,
  };
}

describe('checkedExistingMovVerification (R9-BUG-01)', () => {
  it.each(['yuva444p12le', 'yuva444p10le', 'ayuv64le'])(
    'accepts alpha ProRes 4444 pixel format %s',
    (pixelFormat) => {
      const report = baseMovReport({
        videoTracks: [
          {
            codec: 'prores',
            codecTag: 'ap4h',
            pixelFormat,
            alphaDecoded: true,
            decodedFrames: 30,
            width: 1080,
            height: 1920,
            frameRate: 30,
          },
        ],
      });
      expect(checkedExistingMovVerification(report)).toBe(report);
    },
  );

  it('accepts valid video-only ProRes 4444 MOV with audioTrackCount === 0', () => {
    const report = baseMovReport({
      audioTrackCount: 0,
      decodedAudioFrames: 0,
      audioTracks: [],
    });
    expect(checkedExistingMovVerification(report)).toBe(report);
  });

  it('rejects unsupported pixel formats and mismatched audioTrackCount', () => {
    const badPixFmt = baseMovReport({
      videoTracks: [
        {
          codec: 'prores',
          codecTag: 'ap4h',
          pixelFormat: 'yuv422p10le',
          alphaDecoded: true,
          decodedFrames: 30,
          width: 1080,
          height: 1920,
          frameRate: 30,
        },
      ],
    });
    expect(() => checkedExistingMovVerification(badPixFmt)).toThrow(/invalid/i);

    const badAudio = baseMovReport({
      audioTrackCount: 0,
      decodedAudioFrames: 1,
      audioTracks: [],
    });
    expect(() => checkedExistingMovVerification(badAudio)).toThrow(/invalid/i);
  });
});
