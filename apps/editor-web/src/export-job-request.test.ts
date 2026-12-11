import { describe, expect, it, vi } from 'vitest';
import type * as Mediabunny from 'mediabunny';
import {
  canonicalStagedExportMimeType,
  canVerifyDeliveryCodec,
  createRenderExportJobPayload,
  exportAudioNormalization,
  exportRequestedFrameRate,
  exportVideoCodec,
} from './export-job-request.js';

const codecProbe = vi.hoisted(() => vi.fn());
vi.mock('mediabunny', () => ({ canDecodeVideo: codecProbe }));

describe('render export job request', () => {
  it('binds the marked source window to the Worker request', () => {
    const request = createRenderExportJobPayload({
      controlPlaneProjectId: 'p',
      frameCount: 6,
      revision: 1,
      width: 640,
      height: 360,
      frameRate: 30,
      durationUs: 200_000,
      sourceRange: { startUs: 1_000_000, endUs: 1_200_000 },
      preset: 'custom',
      videoBitrate: 1_000_000,
      audio: { codec: 'aac', sampleRate: 48000, channels: 2, bitrate: 128000 },
    });
    expect(request.manifest).toMatchObject({
      sourceRange: { startUs: 1_000_000, endUs: 1_200_000 },
    });
  });
  it('forwards snapped source span and separately preserves raw marks', () => {
    const request = createRenderExportJobPayload({
      controlPlaneProjectId: 'p',
      frameCount: 15,
      revision: 1,
      width: 640,
      height: 360,
      frameRate: 30000 / 1001,
      durationUs: 500500,
      frameRateRational: { num: 30000, den: 1001 },
      sourceRange: { startUs: 500500, endUs: 1001000 },
      sourceRangeInput: { startUs: 500000, endUs: 1000000 },
      preset: 'custom',
      videoBitrate: 1_000_000,
      audio: { codec: 'aac', sampleRate: 48000, channels: 2, bitrate: 128000 },
    });
    expect(request.manifest).toMatchObject({
      sourceRange: { startUs: 500500, endUs: 1001000 },
      sourceRangeInput: { startUs: 500000, endUs: 1000000 },
    });
  });
  it('freezes the chosen rational for retries and retains legacy preset retries', () => {
    expect(exportRequestedFrameRate('ntsc', { num: 30, den: 1 })).toEqual({
      num: 30000,
      den: 1001,
    });
    expect(exportRequestedFrameRate('project', { num: 60000, den: 2002 })).toEqual({
      num: 30000,
      den: 1001,
    });
    expect(exportRequestedFrameRate('ntsc', undefined, {})).toBeUndefined();
    expect(
      exportRequestedFrameRate('preset', undefined, {
        frameRateRational: { num: 30000, den: 1001 },
      }),
    ).toEqual({ num: 30000, den: 1001 });
    expect(() => exportRequestedFrameRate('project', undefined)).toThrow(/unavailable/);
    const request = createRenderExportJobPayload({
      controlPlaneProjectId: 'p',
      frameCount: 30,
      revision: 1,
      width: 640,
      height: 360,
      frameRate: 30000 / 1001,
      frameRateRational: { num: 30000, den: 1001 },
      durationUs: 1_001_000,
      preset: 'custom',
      videoBitrate: 1_000_000,
      audio: { codec: 'aac', sampleRate: 48000, channels: 2, bitrate: 128000 },
    });
    expect(request.manifest).toMatchObject({ frameRateRational: { num: 30000, den: 1001 } });
  });

  it('uses the pinned Mediabunny capability API and fails closed on probe errors', async () => {
    const real = await vi.importActual<typeof Mediabunny>('mediabunny');
    expect(typeof real.canDecodeVideo).toBe('function');
    codecProbe
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('unsupported'));
    expect(await canVerifyDeliveryCodec('hevc', 640, 360)).toBe(true);
    expect(codecProbe).toHaveBeenLastCalledWith('hevc', { codedWidth: 640, codedHeight: 360 });
    expect(await canVerifyDeliveryCodec('vp9', 640, 360)).toBe(false);
    expect(codecProbe).toHaveBeenLastCalledWith('vp9', { codedWidth: 640, codedHeight: 360 });
    expect(await canVerifyDeliveryCodec('vp9', 640, 360)).toBe(false);
  });
  it('normalizes codec-qualified MP4 MIME values for asset registration', () => {
    expect(canonicalStagedExportMimeType('video/mp4;codecs=avc1.42E01E,mp4a.40.2')).toBe(
      'video/mp4',
    );
    expect(canonicalStagedExportMimeType(' VIDEO/MP4 ')).toBe('video/mp4');
    expect(canonicalStagedExportMimeType('video/mp4;codecs=vp09.00.10.08,mp4a.40.2')).toBe(
      'video/mp4',
    );
    expect(() => canonicalStagedExportMimeType('video/webm')).toThrow(/unsupported MIME/);
  });

  it('binds the render manifest to the opaque control-plane project', () => {
    expect(
      createRenderExportJobPayload({
        controlPlaneProjectId: 'project-control-123',
        frameCount: 30,
        revision: 7,
        width: 1080,
        height: 1920,
        frameRate: 30,
        durationUs: 1_000_000,
        preset: 'reels-1080',
        videoBitrate: 62_208_000,
        audio: { codec: 'aac', sampleRate: 48_000, channels: 2, bitrate: 128_000 },
      }),
    ).toEqual({
      schemaVersion: 1,
      producer: 'browser-staged-preview-export',
      frameCount: 30,
      manifest: {
        projectId: 'project-control-123',
        revision: 7,
        width: 1080,
        height: 1920,
        frameRate: 30,
        durationUs: 1_000_000,
        preset: 'reels-1080',
        videoBitrate: 62_208_000,
        audio: { codec: 'aac', sampleRate: 48_000, channels: 2, bitrate: 128_000 },
      },
    });
  });

  it('includes an opted-in loudness target in the Worker request', () => {
    const request = createRenderExportJobPayload({
      controlPlaneProjectId: 'p',
      frameCount: 30,
      revision: 1,
      width: 64,
      height: 36,
      frameRate: 30,
      durationUs: 1_000_000,
      preset: 'custom',
      videoBitrate: 1_000_000,
      audio: { codec: 'aac', sampleRate: 48000, channels: 2, bitrate: 128000 },
      audioNormalization: 'ebu-r128',
    });
    expect(request.manifest).toMatchObject({ audioNormalization: 'ebu-r128' });
    expect(exportAudioNormalization(true)).toBe('ebu-r128');
    expect(exportAudioNormalization(true, {})).toBeUndefined();
    expect(exportAudioNormalization(false, { audioNormalization: 'ebu-r128' })).toBe('ebu-r128');
  });

  it('passes HEVC to the Worker as frozen intent', () => {
    const request = createRenderExportJobPayload({
      controlPlaneProjectId: 'p',
      frameCount: 30,
      revision: 1,
      width: 64,
      height: 64,
      frameRate: 30,
      durationUs: 1_000_000,
      preset: 'custom',
      videoBitrate: 1_000_000,
      videoCodec: 'hevc',
      audio: { codec: 'aac', sampleRate: 48000, channels: 2, bitrate: 128000 },
    });
    expect(request.manifest).toMatchObject({ videoCodec: 'hevc' });
    expect(exportVideoCodec('h264')).toBeUndefined();
    expect(exportVideoCodec('vp9')).toBe('vp9');
    expect(exportVideoCodec('vp9', {})).toBeUndefined();
    expect(exportVideoCodec('vp9', { videoCodec: 'h264' })).toBe('h264');
    expect(exportVideoCodec('vp9', { videoCodec: 'hevc' })).toBe('hevc');
    expect(exportVideoCodec('h264', { videoCodec: 'vp9' })).toBe('vp9');
  });

  it('accepts the new canvas-backed export presets in the worker payload', () => {
    expect(
      createRenderExportJobPayload({
        controlPlaneProjectId: 'project-control-123',
        frameCount: 30,
        revision: 7,
        width: 3840,
        height: 2160,
        frameRate: 30,
        durationUs: 1_000_000,
        preset: 'landscape-4k',
        videoBitrate: 248_832_000,
        audio: { codec: 'aac', sampleRate: 48_000, channels: 2, bitrate: 128_000 },
      }).manifest,
    ).toMatchObject({
      preset: 'landscape-4k',
      width: 3840,
      height: 2160,
      videoBitrate: 248_832_000,
    });
  });
});
