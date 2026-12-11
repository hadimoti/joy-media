import { describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', () => ({
  mkdtempSync: vi.fn(() => 'synthetic-staging'),
  linkSync: vi.fn(),
}));
vi.mock('@joy-media/export-core', () => ({
  freezeManifest: vi.fn((manifest) => manifest),
  remuxBrowserMp4: vi.fn(),
  remuxBrowserMp4Async: vi.fn(async () => undefined),
  verifyExportAgainstManifest: vi.fn(() => ({ videoCodec: 'h264', audioCodec: 'aac' })),
}));

import {
  remuxBrowserMp4,
  remuxBrowserMp4Async,
  verifyExportAgainstManifest,
} from '@joy-media/export-core';
import { executeLeasedExport, executeLeasedExportAsync } from './export-job.js';

describe('worker H.264 bitrate wiring', () => {
  it.each([undefined, 'h264', 'hevc', 'vp9'] as const)(
    'passes the %s manifest to both final remux paths',
    async (codec) => {
      const input = {
        sourcePath: 'synthetic-input.mp4',
        payload: {
          schemaVersion: 1 as const,
          producer: 'browser-staged-preview-export' as const,
          frameCount: 3,
          manifest: {
            projectId: 'synthetic',
            revision: 1,
            width: 64,
            height: 36,
            frameRate: 30,
            durationUs: 100_000,
            preset: 'custom' as const,
            videoBitrate: 8_000_000,
            audioNormalization: 'ebu-r128' as const,
            ...(codec === undefined ? {} : { videoCodec: codec }),
          },
        },
      };
      const coordinator = { complete: vi.fn() };
      executeLeasedExport(coordinator, 'worker', 'job', input, 'synthetic-output.mp4');
      await executeLeasedExportAsync(coordinator, 'worker', 'job', input, 'synthetic-output.mp4');
      expect(vi.mocked(remuxBrowserMp4).mock.calls.at(-1)?.[4]).toBe(8_000_000);
      expect(vi.mocked(remuxBrowserMp4).mock.calls.at(-1)?.[5]).toBe('ebu-r128');
      expect(vi.mocked(remuxBrowserMp4).mock.calls.at(-1)?.[7]).toBe(codec);
      expect(vi.mocked(remuxBrowserMp4Async).mock.calls.at(-1)?.[4]).toMatchObject({
        videoBitrate: 8_000_000,
        audioNormalization: 'ebu-r128',
        ...(codec === undefined ? {} : { videoCodec: codec }),
      });
      if (codec === undefined)
        expect(vi.mocked(remuxBrowserMp4Async).mock.calls.at(-1)?.[4]).not.toHaveProperty(
          'videoCodec',
        );
      expect(vi.mocked(verifyExportAgainstManifest).mock.calls.at(-1)?.[1]).toEqual(
        input.payload.manifest,
      );
    },
  );

  it('uses only the local opt-in and rejects unrecognized encoder values', async () => {
    const input = {
      sourcePath: 'synthetic-input.mp4',
      payload: {
        schemaVersion: 1 as const,
        producer: 'browser-staged-preview-export' as const,
        frameCount: 3,
        manifest: {
          projectId: 'synthetic',
          revision: 1,
          width: 64,
          height: 36,
          frameRate: 30,
          durationUs: 100_000,
          preset: 'custom' as const,
        },
      },
    };
    try {
      vi.stubEnv('JOY_MEDIA_H264_ENCODER', 'nvenc');
      await executeLeasedExportAsync({ complete: vi.fn() }, 'worker', 'job', input, 'output.mp4');
      expect(vi.mocked(remuxBrowserMp4Async).mock.calls.at(-1)?.[4]).toMatchObject({
        h264Encoder: 'nvenc',
      });
      vi.stubEnv('JOY_MEDIA_H264_ENCODER', 'unrecognized');
      await expect(
        executeLeasedExportAsync({ complete: vi.fn() }, 'worker', 'job', input, 'output.mp4'),
      ).rejects.toThrow(/must be software or nvenc/);
      for (const videoCodec of ['hevc', 'vp9'] as const) {
        await executeLeasedExportAsync(
          { complete: vi.fn() },
          'worker',
          'job',
          {
            ...input,
            payload: { ...input.payload, manifest: { ...input.payload.manifest, videoCodec } },
          },
          'output.mp4',
        );
        expect(vi.mocked(remuxBrowserMp4Async).mock.calls.at(-1)?.[4]).not.toHaveProperty(
          'h264Encoder',
        );
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
