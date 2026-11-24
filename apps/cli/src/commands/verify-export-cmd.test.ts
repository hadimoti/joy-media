import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';

const appRoot = resolve('apps/desktop');
const electronExecutable = join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const unpackedRenderer = join(appRoot, 'dist', 'renderer', 'headless-render.html');
const canRunOffscreenVerifier =
  process.platform === 'win32' && exists(electronExecutable) && exists(unpackedRenderer);
let temporaryDirectory: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  if (temporaryDirectory !== undefined)
    rmSync(temporaryDirectory, { recursive: true, force: true });
  temporaryDirectory = undefined;
});

describe('verify export command', () => {
  it('reports an MP4 signature failure as typed JSON without launching the renderer', async () => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), 'joy-verify-signature-'));
    const path = join(temporaryDirectory, 'not-a-movie.mp4');
    writeFileSync(path, 'not an MP4 container');

    const result = await invoke(['verify', 'export', path, '--json']);

    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ version: 1, kind: 'error', code: 'invalid_signature' });
  });

  it.skipIf(!canRunOffscreenVerifier)(
    'independently decodes all streams and returns stable file facts',
    async () => {
      const path = resolve('packages/test-fixtures/media/video.mp4');
      configureOffscreenVerifier();

      const result = await invoke(['verify', 'export', path, '--json']);

      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({
        version: 1,
        kind: 'verified-export',
        file: basename(path),
        signature: 'ftyp',
      });
      expect(result.value.bytes).toBeGreaterThan(0);
      expect(result.value.sha256).toBe(
        createHash('sha256').update(readFileSync(path)).digest('hex'),
      );
      expect(result.value.verification).toMatchObject({ container: 'mp4' });
      expect(result.value.verification.videoTrackCount).toBeGreaterThan(0);
      expect(result.value.verification.decodedVideoFrames).toBeGreaterThan(0);
      expect(result.value.verification.videoTracks[0]).toMatchObject({
        codec: 'h264',
        width: 320,
        height: 180,
        frameRate: 30,
      });
      expect(result.value.verification.audioTrackCount).toBe(1);
      expect(result.value.verification.decodedAudioFrames).toBeGreaterThan(0);
      expect(
        result.value.verification.audioTracks.reduce(
          (total: number, track: { decodedFrames: number }) => total + track.decodedFrames,
          0,
        ),
      ).toBe(result.value.verification.decodedAudioFrames);
    },
    120_000,
  );

  it('rejects an MP4 with intact headers and a truncated declared media or metadata box', async () => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), 'joy-verify-tail-cut-'));
    const valid = readFileSync(resolve('packages/test-fixtures/media/video.mp4'));
    const tailCut = join(temporaryDirectory, 'tail cut.mp4');
    writeFileSync(tailCut, valid.subarray(0, valid.length - 37));
    const result = await invoke(['verify', 'export', tailCut, '--json']);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ version: 1, kind: 'error', code: 'decode_failed' });
  });

  it.skipIf(!canRunOffscreenVerifier)(
    'rejects an MP4 with a valid signature but truncated media data',
    async () => {
      temporaryDirectory = mkdtempSync(join(tmpdir(), 'joy-verify-truncated-'));
      const valid = readFileSync(resolve('packages/test-fixtures/media/video.mp4'));
      const truncatedPath = join(temporaryDirectory, 'truncated.mp4');
      writeFileSync(truncatedPath, valid.subarray(0, 256));
      configureOffscreenVerifier();

      const result = await invoke(['verify', 'export', truncatedPath, '--json']);

      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({ version: 1, kind: 'error', code: 'decode_failed' });
    },
    120_000,
  );
});

async function invoke(argv: string[]) {
  const writes: string[] = [];
  const stdout = vi.spyOn(console, 'log').mockImplementation((...values) => {
    writes.push(values.map(String).join(' '));
  });
  try {
    const code = await runCli(argv);
    expect(writes).toHaveLength(1);
    return { code, value: JSON.parse(writes[0] ?? 'null') };
  } finally {
    stdout.mockRestore();
  }
}

function configureOffscreenVerifier(): void {
  vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', appRoot);
  vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', electronExecutable);
}

function exists(path: string): boolean {
  return existsSync(path);
}
