import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type * as NodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { browserRemuxArgs, EXPORT_FINAL_ENCODE, renderFixture } from '@joy-media/export-core';
import {
  ExportDiskSpaceError,
  assertExportDiskHeadroom,
  classifyExportDiskSpaceError,
  executeLeasedExport,
  executeLeasedExportAsync,
  exportJobPayload,
} from './export-job.js';
// No test in this file may remove an existing path, even when reproducing a cleanup bug.
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof NodeFs>()),
  rmSync: vi.fn(),
}));
describe('leased export job', () => {
  it('binds exact fractional cadence to frame count and rejects a changed numeric rate', () => {
    const payload = {
      schemaVersion: 1,
      producer: 'browser-staged-preview-export',
      frameCount: 30,
      manifest: {
        projectId: 'p',
        revision: 1,
        width: 640,
        height: 360,
        frameRate: 30000 / 1001,
        frameRateRational: { num: 30000, den: 1001 },
        durationUs: 1_001_000,
        preset: 'custom',
      },
    };
    expect(exportJobPayload(payload).manifest.frameRateRational).toEqual({ num: 30000, den: 1001 });
    expect(() => exportJobPayload({ ...payload, frameCount: 29 })).toThrow(/frameCount/);
    expect(() =>
      exportJobPayload({ ...payload, manifest: { ...payload.manifest, frameRate: 30 } }),
    ).toThrow(/invalid/);
    const args = browserRemuxArgs(
      'staged.mp4',
      'output.mp4',
      30000 / 1001,
      30,
      false,
      undefined,
      undefined,
      undefined,
      'h264',
      'software',
      { num: 30000, den: 1001 },
    );
    expect(args[args.indexOf('-r') + 1]).toBe('30000/1001');
    expect(args[args.indexOf('-vf') + 1]).toContain('30000/1001');
  });
  it('preserves an existing destination when manifest validation fails', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-export-preserve-'));
    const output = join(directory, 'existing.mp4');
    writeFileSync(output, 'synthetic original', { flag: 'wx' });
    const complete = vi.fn();
    expect(() =>
      executeLeasedExport(
        { complete },
        'worker',
        'job',
        {
          sourcePath: join(directory, 'source.mp4'),
          payload: {
            schemaVersion: 1,
            producer: 'browser-staged-preview-export',
            frameCount: 3,
            manifest: {
              projectId: 'p',
              revision: 1,
              width: 0,
              height: 36,
              frameRate: 30,
              durationUs: 100_000,
              preset: 'custom',
            },
          },
        },
        output,
      ),
    ).toThrow();
    expect(readFileSync(output, 'utf8')).toBe('synthetic original');
    expect(complete).not.toHaveBeenCalled();
    expect(vi.mocked(rmSync)).not.toHaveBeenCalled();
  });
  it('uses the shared quality settings in Worker remux arguments', () => {
    const args = browserRemuxArgs('staged.mp4', 'output.mp4', 30, 3, false);
    expect(args.slice(args.indexOf('-crf'), args.indexOf('-pix_fmt'))).toEqual([
      '-crf',
      String(EXPORT_FINAL_ENCODE.crf),
      '-preset',
      EXPORT_FINAL_ENCODE.preset,
    ]);
    expect(args.slice(args.indexOf('-b:a'), args.indexOf('-r'))).toEqual([
      '-b:a',
      EXPORT_FINAL_ENCODE.audioBitrate,
      '-threads:v',
      '4',
    ]);
  });

  it('accepts the canvas-backed Landscape 4K format manifest', () => {
    const result = exportJobPayload({
      schemaVersion: 1,
      producer: 'browser-staged-preview-export',
      frameCount: 30,
      manifest: {
        projectId: 'p',
        revision: 1,
        width: 3840,
        height: 2160,
        frameRate: 30,
        durationUs: 1_000_000,
        preset: 'landscape-4k',
        videoBitrate: 248_832_000,
        audio: { codec: 'aac', sampleRate: 48_000, channels: 2, bitrate: 128_000 },
      },
    });

    expect(result.manifest).toMatchObject({
      preset: 'landscape-4k',
      width: 3840,
      height: 2160,
      videoBitrate: 248_832_000,
    });
  });

  it('rejects odd canvas dimensions before invoking FFmpeg or completing the lease', () => {
    const calls: string[] = [];
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-invalid-export-'));
    const output = join(directory, 'out.mp4');

    expect(() =>
      executeLeasedExport(
        { complete: (_workerId, jobId) => calls.push(jobId) },
        'worker-1',
        'job-odd-size',
        {
          sourcePath: join(directory, 'missing.mp4'),
          payload: {
            schemaVersion: 1,
            frameCount: 3,
            producer: 'browser-staged-preview-export',
            manifest: {
              projectId: 'p',
              revision: 1,
              width: 65,
              height: 36,
              frameRate: 30,
              durationUs: 100_000,
              preset: 'custom',
            },
          },
        },
        output,
      ),
    ).toThrow(/even/i);

    expect(calls).toEqual([]);
    expect(existsSync(output)).toBe(false);
  });

  it('verifies output before completing the lease', () => {
    const calls: string[] = [];
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-leased-export-'));
    const source = join(directory, 'source.mp4');
    const output = join(directory, 'out.mp4');
    const manifest = {
      projectId: 'p',
      revision: 1,
      width: 64,
      height: 36,
      frameRate: 30,
      durationUs: 100_000,
      preset: 'reels-1080' as const,
    };
    renderFixture(manifest, source);
    const result = executeLeasedExport(
      { complete: (workerId, jobId) => calls.push(`${workerId}:${jobId}`) },
      'worker-1',
      'job-1',
      {
        sourcePath: source,
        payload: {
          schemaVersion: 1,
          frameCount: 3,
          producer: 'browser-staged-preview-export',
          manifest,
        },
      },
      output,
    );
    expect(result).toMatchObject({ videoCodec: 'h264', audioCodec: 'aac' });
    expect(calls).toEqual(['worker-1:job-1']);
  });

  it('refuses to replace an existing destination after a successful encode', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-export-collision-'));
    const source = join(directory, 'source.mp4');
    const output = join(directory, 'existing.mp4');
    const manifest = {
      projectId: 'p',
      revision: 1,
      width: 64,
      height: 36,
      frameRate: 30,
      durationUs: 100_000,
      preset: 'custom' as const,
    };
    renderFixture(manifest, source);
    writeFileSync(output, 'synthetic original', { flag: 'wx' });
    const complete = vi.fn();
    await expect(
      executeLeasedExportAsync(
        { complete },
        'worker',
        'job',
        {
          sourcePath: source,
          payload: {
            schemaVersion: 1,
            producer: 'browser-staged-preview-export',
            frameCount: 3,
            manifest,
          },
        },
        output,
      ),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(output, 'utf8')).toBe('synthetic original');
    expect(complete).not.toHaveBeenCalled();
  });

  it('does not publish or complete an already-cancelled job', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-export-cancel-'));
    const output = join(directory, 'out.mp4');
    const complete = vi.fn();
    await expect(
      executeLeasedExportAsync(
        { complete },
        'worker',
        'job',
        {
          sourcePath: join(directory, 'missing.mp4'),
          payload: {
            schemaVersion: 1,
            producer: 'browser-staged-preview-export',
            frameCount: 3,
            manifest: {
              projectId: 'p',
              revision: 1,
              width: 64,
              height: 36,
              frameRate: 30,
              durationUs: 100_000,
              preset: 'custom',
            },
          },
        },
        output,
        undefined,
        { cancelled: () => true },
      ),
    ).rejects.toThrow('canceled');
    expect(existsSync(output)).toBe(false);
    expect(complete).not.toHaveBeenCalled();
  });

  it('completes the asynchronous Worker path with the final H.264/AAC encode', async () => {
    const calls: string[] = [];
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-leased-export-async-'));
    const source = join(directory, 'source.mp4');
    const output = join(directory, 'out.mp4');
    const manifest = {
      projectId: 'p',
      revision: 1,
      width: 64,
      height: 36,
      frameRate: 30,
      durationUs: 100_000,
      preset: 'reels-1080' as const,
    };
    renderFixture(manifest, source);
    const result = await executeLeasedExportAsync(
      { complete: (workerId, jobId) => calls.push(`${workerId}:${jobId}`) },
      'worker-1',
      'job-async',
      {
        sourcePath: source,
        payload: {
          schemaVersion: 1,
          frameCount: 3,
          producer: 'browser-staged-preview-export',
          manifest,
        },
      },
      output,
    );
    expect(result).toMatchObject({ videoCodec: 'h264', audioCodec: 'aac' });
    expect(calls).toEqual(['worker-1:job-async']);
  });
  it('does not complete a lease and removes output when rendering fails', () => {
    const calls: string[] = [];
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-leased-export-'));
    const source = join(directory, 'source.mp4');
    const output = join(directory, 'out.mp4');
    renderFixture(
      {
        projectId: 'p',
        revision: 1,
        width: 64,
        height: 36,
        frameRate: 30,
        durationUs: 100_000,
        preset: 'reels-1080',
      },
      source,
    );
    expect(() =>
      executeLeasedExport(
        { complete: (_workerId, jobId) => calls.push(jobId) },
        'worker-1',
        'job-1',
        {
          sourcePath: source,
          payload: {
            schemaVersion: 1,
            frameCount: 3,
            producer: 'browser-staged-preview-export',
            manifest: {
              projectId: 'p',
              revision: 1,
              width: 0,
              height: 36,
              frameRate: 30,
              durationUs: 100_000,
              preset: 'reels-1080',
            },
          },
        },
        output,
      ),
    ).toThrow(/manifest|dimensions|duration|frame rate/i);
    expect(calls).toEqual([]);
    expect(existsSync(output)).toBe(false);
  });
  it('rejects malformed or cadence-mismatched Worker payloads before FFmpeg', () => {
    const manifest = {
      projectId: 'p',
      revision: 1,
      width: 64,
      height: 36,
      frameRate: 30,
      durationUs: 100_000,
      preset: 'reels-1080' as const,
    };
    expect(() =>
      exportJobPayload({
        schemaVersion: 1,
        producer: 'browser-staged-preview-export',
        frameCount: 2,
        manifest,
      }),
    ).toThrow(/frameCount/);
    expect(() =>
      exportJobPayload({
        schemaVersion: 1,
        producer: 'browser-staged-preview-export',
        frameCount: 3,
        manifest: { ...manifest, preset: 'unknown' },
      }),
    ).toThrow(/preset/);
    expect(
      exportJobPayload({
        schemaVersion: 1,
        producer: 'browser-staged-preview-export',
        frameCount: 3,
        manifest,
      }),
    ).toMatchObject({ frameCount: 3, manifest });
  });

  it('OF-121: fails deterministically with ExportDiskSpaceError on low headroom without removing original source or destination', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-export-enospc-'));
    const source = join(directory, 'source.mp4');
    const output = join(directory, 'out.mp4');
    const manifest = {
      projectId: 'p',
      revision: 1,
      width: 64,
      height: 36,
      frameRate: 30,
      durationUs: 100_000,
      preset: 'reels-1080' as const,
    };
    renderFixture(manifest, source);
    const originalBytes = readFileSync(source);
    const fakeLowStatFs = (() => ({
      type: 0n,
      bsize: 4096n,
      blocks: 1000n,
      bfree: 4n,
      bavail: 4n,
      files: 100n,
      ffree: 100n,
    })) as never;

    expect(() => assertExportDiskHeadroom(directory, 1024 * 1024, fakeLowStatFs)).toThrow(
      ExportDiskSpaceError,
    );
    const classified = classifyExportDiskSpaceError(
      Object.assign(new Error('write failed'), { code: 'ENOSPC' }),
    );
    expect(classified).toBeInstanceOf(ExportDiskSpaceError);
    expect((classified as ExportDiskSpaceError).code).toBe('ENOSPC');
    expect(classified.message).toMatch(/^ENOSPC:/);

    return expect(
      executeLeasedExportAsync(
        { complete: vi.fn() },
        'worker-1',
        'job-low-disk',
        {
          sourcePath: source,
          payload: {
            schemaVersion: 1,
            frameCount: 3,
            producer: 'browser-staged-preview-export',
            manifest,
          },
        },
        output,
        undefined,
        { minFreeBytes: 64 * 1024 * 1024, statFs: fakeLowStatFs },
      ),
    )
      .rejects.toMatchObject({ code: 'ENOSPC' })
      .then(() => {
        expect(existsSync(output)).toBe(false);
        expect(readFileSync(source)).toEqual(originalBytes);
      });
  });

  it('OF-121: sync executeLeasedExport enforces headroom and unlinks unpublished destination if completion throws', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-sync-export-enospc-'));
    const source = join(directory, 'source.mp4');
    const output = join(directory, 'out.mp4');
    const manifest = {
      projectId: 'p',
      revision: 1,
      width: 64,
      height: 36,
      frameRate: 30,
      durationUs: 100_000,
      preset: 'reels-1080' as const,
    };
    renderFixture(manifest, source);
    const fakeLowStatFs = (() => ({
      type: 0n,
      bsize: 4096n,
      blocks: 1000n,
      bfree: 4n,
      bavail: 4n,
      files: 100n,
      ffree: 100n,
    })) as never;

    expect(() =>
      executeLeasedExport(
        { complete: vi.fn() },
        'worker-1',
        'job-sync-low-disk',
        {
          sourcePath: source,
          payload: {
            schemaVersion: 1,
            frameCount: 3,
            producer: 'browser-staged-preview-export',
            manifest,
          },
        },
        output,
        undefined,
        { minFreeBytes: 64 * 1024 * 1024, statFs: fakeLowStatFs },
      ),
    ).toThrow(/ENOSPC:/);
    expect(existsSync(output)).toBe(false);

    expect(() =>
      executeLeasedExport(
        {
          complete: () => {
            throw new Error('lease conflict during complete');
          },
        },
        'worker-1',
        'job-sync-complete-fail',
        {
          sourcePath: source,
          payload: {
            schemaVersion: 1,
            frameCount: 3,
            producer: 'browser-staged-preview-export',
            manifest,
          },
        },
        output,
      ),
    ).toThrow(/lease conflict during complete/);
    expect(existsSync(output)).toBe(false);
  });
});
