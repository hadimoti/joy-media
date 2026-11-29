import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { muxNativeAac, NATIVE_AAC_UNAVAILABLE } from './native-aac-mux.js';

const originalPath = process.env.PATH;
const roots: string[] = [];
afterEach(() => {
  process.env.PATH = originalPath;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'joy-aac-mux-'));
  roots.push(root);
  return root;
}

describe.skipIf(process.platform !== 'linux')('native AAC subprocess', () => {
  it('refuses a missing FFmpeg with actionable guidance and no output', async () => {
    const root = fixture();
    process.env.PATH = root;
    const output = join(root, 'out.mp4');
    await expect(
      muxNativeAac(
        join(root, 'v'),
        join(root, 'a'),
        output,
        48000,
        128000,
        new AbortController().signal,
      ),
    ).rejects.toThrow(NATIVE_AAC_UNAVAILABLE);
    expect(existsSync(output)).toBe(false);
  });

  it('refuses an existing private output without changing it', async () => {
    const root = fixture();
    process.env.PATH = root;
    const output = join(root, 'out.mp4');
    writeFileSync(output, 'existing');
    await expect(
      muxNativeAac(
        join(root, 'v'),
        join(root, 'a'),
        output,
        48000,
        128000,
        new AbortController().signal,
      ),
    ).rejects.toThrow('Native AAC output already exists.');
    expect(readFileSync(output, 'utf8')).toBe('existing');
  });

  it('kills its owned child process group when cancelled', async () => {
    const root = fixture();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const marker = join(root, 'pid');
    writeFileSync(
      join(bin, 'ffmpeg'),
      `#!/bin/sh\necho $$ > "${marker}"\nexec /usr/bin/sleep 60\n`,
      { mode: 0o700 },
    );
    process.env.PATH = bin;
    const controller = new AbortController();
    const output = join(root, 'out.mp4');
    const pending = muxNativeAac(
      join(root, 'v'),
      join(root, 'a'),
      output,
      48000,
      128000,
      controller.signal,
    );
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(marker) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(existsSync(marker)).toBe(true);
      const pid = Number(readFileSync(marker, 'utf8').trim());
      controller.abort();
      await expect(pending).rejects.toThrow(/stopped/);
      expect(() => process.kill(-pid, 0)).toThrow();
      expect(existsSync(output)).toBe(false);
    } finally {
      controller.abort();
      await pending.catch(() => undefined);
    }
  });
});
