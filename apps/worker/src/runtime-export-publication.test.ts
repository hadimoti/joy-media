import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type * as NodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type * as ExportCore from '@joy-media/export-core';
import { WorkerRuntime } from './runtime.js';

vi.mock('node:fs', async (original) => ({
  ...(await original<typeof NodeFs>()),
  rmSync: vi.fn(),
}));
vi.mock('./export-job.js', () => ({
  exportJobPayload: () => ({ manifest: {} }),
  executeLeasedExportAsync: async (
    _c: unknown,
    _w: unknown,
    _j: unknown,
    _i: unknown,
    output: string,
  ) => {
    writeFileSync(output, 'synthetic export', { flag: 'wx' });
  },
}));
vi.mock('@joy-media/export-core', async (original) => ({
  ...(await original<typeof ExportCore>()),
  verifyExport: () => ({ width: 64, height: 36, durationUs: 100_000 }),
}));

const job = { id: 'synthetic', type: 'render.export', assetId: 'asset' };
const digest = createHash('sha256').update('synthetic export').digest('hex');

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'joy-runtime-export-'));
  const destination = join(directory, `export-synthetic-${digest.slice(0, 16)}.mp4`);
  const runtime = new WorkerRuntime(
    { workerId: 'worker', createdAt: '2026-01-01' },
    { ffmpeg: true, ffprobe: true, comfy: false, mlDenoise: false, aiBroker: false },
    { derivativeDirectory: directory, downloadJobAsset: async () => undefined },
  );
  return { runtime, destination };
}

describe('render.export derivative publication', () => {
  it('does not remove or replace an existing destination', async () => {
    const { runtime, destination } = fixture();
    writeFileSync(destination, 'synthetic existing', { flag: 'wx' });
    await expect(
      runtime.run(job, { cancelled: () => false, progress: async () => {} }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(destination, 'utf8')).toBe('synthetic existing');
    expect(rmSync).not.toHaveBeenCalled();
  });

  it('replays the same verified job result without replacing its publication', async () => {
    const { runtime, destination } = fixture();
    const first = await runtime.run(job, { cancelled: () => false, progress: async () => {} });
    const second = await runtime.run(job, { cancelled: () => false, progress: async () => {} });
    expect(second).toEqual(first);
    expect(readFileSync(destination, 'utf8')).toBe('synthetic export');
  });

  it('rejects a same-size collision even when the name has the expected hash prefix', async () => {
    const { runtime, destination } = fixture();
    writeFileSync(destination, 'synthetic exporX', { flag: 'wx' });
    await expect(
      runtime.run(job, { cancelled: () => false, progress: async () => {} }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(destination, 'utf8')).toBe('synthetic exporX');
  });

  it('refuses a symlink even if its target contains the expected bytes', async () => {
    const { runtime, destination } = fixture();
    const target = `${destination}.target`;
    writeFileSync(target, 'synthetic export', { flag: 'wx' });
    try {
      symlinkSync(target, destination, 'file');
    } catch (error) {
      // Windows without symlink privilege cannot construct this fixture.
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
      throw error;
    }
    await expect(
      runtime.run(job, { cancelled: () => false, progress: async () => {} }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(target, 'utf8')).toBe('synthetic export');
  });

  it('honors cancellation during replay verification and preserves the publication', async () => {
    const { runtime, destination } = fixture();
    writeFileSync(destination, 'synthetic export', { flag: 'wx' });
    let checks = 0;
    const result = await runtime.run(job, {
      cancelled: () => ++checks >= 4,
      progress: async () => {},
    });
    expect(result).toEqual({ state: 'canceled' });
    expect(checks).toBe(4); // First three checks occur before opening the existing publication.
    expect(readFileSync(destination, 'utf8')).toBe('synthetic export');
  });

  it('does not publish when cancellation arrives at the last progress update', async () => {
    const { runtime, destination } = fixture();
    let canceled = false;
    const result = await runtime.run(job, {
      cancelled: () => canceled,
      progress: async (value) => {
        if (value === 100) canceled = true;
      },
    });
    expect(result).toEqual({ state: 'canceled' });
    expect(existsSync(destination)).toBe(false);
    expect(rmSync).not.toHaveBeenCalled();
  });

  it('treats a successful fresh link as the publication commit point', async () => {
    const { runtime, destination } = fixture();
    let checks = 0;
    const result = await runtime.run(job, {
      cancelled: () => ++checks >= 4,
      progress: async () => {},
    });
    expect(result.state).toBe('completed');
    expect(checks).toBe(3);
    expect(readFileSync(destination, 'utf8')).toBe('synthetic export');
  });

  it('publishes the verified synthetic output and returns its receipt', async () => {
    const { runtime, destination } = fixture();
    const result = await runtime.run(job, { cancelled: () => false, progress: async () => {} });
    expect(result.state).toBe('completed');
    expect(readFileSync(destination, 'utf8')).toBe('synthetic export');
    expect(rmSync).not.toHaveBeenCalled();
  });

  it('preserves a destination created immediately before publication', async () => {
    const { runtime, destination } = fixture();
    await expect(
      runtime.run(job, {
        cancelled: () => false,
        progress: async (value) => {
          if (value === 100)
            writeFileSync(destination, 'synthetic concurrent file', { flag: 'wx' });
        },
      }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(destination, 'utf8')).toBe('synthetic concurrent file');
    expect(rmSync).not.toHaveBeenCalled();
  });

  it('preserves a destination created while cancellation is reported', async () => {
    const { runtime, destination } = fixture();
    let canceled = false;
    const result = await runtime.run(job, {
      cancelled: () => canceled,
      progress: async (value) => {
        if (value === 100) {
          writeFileSync(destination, 'synthetic concurrent file', { flag: 'wx' });
          canceled = true;
        }
      },
    });
    expect(result).toEqual({ state: 'canceled' });
    expect(readFileSync(destination, 'utf8')).toBe('synthetic concurrent file');
    expect(rmSync).not.toHaveBeenCalled();
  });
});
