import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';
import { getFrameCountMismatch, isVerificationReport } from './verify-export-cmd.js';

const appRoot = resolve('apps/desktop');
const fixturePath = fileURLToPath(
  new URL('../../../../packages/test-fixtures/media/video.mp4', import.meta.url),
);
const electronExecutable = join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const unpackedRenderer = join(appRoot, 'dist', 'renderer', 'headless-render.html');
const canRunOffscreenVerifier =
  process.platform === 'win32' && exists(electronExecutable) && exists(unpackedRenderer);
let temporaryDirectory: { path: string; root: string; dev: number; ino: number } | undefined;

function createTemporaryDirectory(prefix: string): string {
  const root = realpathSync(tmpdir());
  const path = realpathSync(mkdtempSync(join(root, prefix)));
  const identity = lstatSync(path);
  temporaryDirectory = { path, root, dev: identity.dev, ino: identity.ino };
  return path;
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (temporaryDirectory !== undefined) {
    const { path, root, dev, ino } = temporaryDirectory;
    const identity = lstatSync(path);
    const child = relative(realpathSync(root), realpathSync(path));
    if (
      !identity.isDirectory() ||
      identity.isSymbolicLink() ||
      identity.dev !== dev ||
      identity.ino !== ino ||
      realpathSync(path) !== path ||
      child === '' ||
      child.startsWith('..') ||
      isAbsolute(child)
    )
      throw new Error('Refusing unsafe test directory cleanup');
    rmSync(path, { recursive: true });
  }
  temporaryDirectory = undefined;
});

describe('verify export command', () => {
  it.each(['0', '1.5', '9007199254740992'])(
    'rejects invalid expected frame count %s before opening the MP4',
    async (expectedFrames) => {
      const result = await invoke([
        'verify',
        'export',
        'missing.mp4',
        '--expected-frames',
        expectedFrames,
        '--json',
      ]);

      expect(result.code).toBe(2);
      expect(result.value).toMatchObject({ version: 1, kind: 'error', code: 'usage' });
    },
  );

  it('reports actual and expected decoded frame counts when they differ', () => {
    expect(getFrameCountMismatch(119, 120)).toEqual({ actual: 119, expected: 120 });
    expect(getFrameCountMismatch(120, 120)).toBeUndefined();
  });

  it('accepts decoded first-frame dimensions and rejects malformed evidence', () => {
    const report = {
      container: 'mp4',
      durationUs: 1_000_000,
      videoTrackCount: 1,
      decodedVideoFrames: 1,
      videoTracks: [
        {
          codec: 'h264',
          width: 640,
          height: 360,
          decodedFrames: 1,
          frameRate: 1,
          firstDecodedFrame: { width: 320, height: 180 },
        },
      ],
      audioTrackCount: 0,
      decodedAudioFrames: 0,
      audioTracks: [],
    };
    expect(isVerificationReport(report)).toBe(true);
    expect(
      isVerificationReport({
        ...report,
        videoTracks: [{ ...report.videoTracks[0], firstDecodedFrame: { width: 0, height: 180 } }],
      }),
    ).toBe(false);
    expect(
      isVerificationReport({
        ...report,
        videoTracks: [{ codec: 'h264', width: 640, height: 360, decodedFrames: 1, frameRate: 1 }],
      }),
    ).toBe(true);
  });

  it('accepts only a fully decoded alpha ProRes MOV with positive stereo PCM samples', () => {
    const report = {
      container: 'mov',
      durationUs: 200_200,
      videoTrackCount: 1,
      decodedVideoFrames: 6,
      videoTracks: [
        {
          codec: 'prores',
          codecTag: 'ap4h',
          pixelFormat: 'yuva444p12le',
          alphaDecoded: true,
          width: 320,
          height: 180,
          decodedFrames: 6,
          frameRate: 30000 / 1001,
        },
      ],
      audioTrackCount: 1,
      decodedAudioFrames: 9610,
      audioTracks: [{ codec: 'pcm_s24le', sampleRate: 48000, channels: 2, decodedFrames: 9610 }],
    };
    expect(isVerificationReport(report)).toBe(true);
    expect(
      isVerificationReport({
        ...report,
        videoTracks: [{ ...report.videoTracks[0], alphaDecoded: false }],
      }),
    ).toBe(false);
    expect(
      isVerificationReport({
        ...report,
        decodedAudioFrames: 0,
        audioTracks: [{ ...report.audioTracks[0], decodedFrames: 0 }],
      }),
    ).toBe(false);
  });

  it('rejects a synthetic report with an audio track that decoded no samples', () => {
    const report = {
      container: 'mp4',
      durationUs: 1_000_000,
      videoTrackCount: 1,
      decodedVideoFrames: 30,
      videoTracks: [{ codec: 'h264', width: 16, height: 16, decodedFrames: 30, frameRate: 30 }],
      audioTrackCount: 1,
      decodedAudioFrames: 0,
      audioTracks: [{ codec: 'aac', sampleRate: 48000, channels: 2, decodedFrames: 0 }],
    };
    expect(isVerificationReport(report)).toBe(false);
    expect(isVerificationReport({ ...report, audioTrackCount: 0, audioTracks: [] })).toBe(true);
    expect(
      isVerificationReport({
        ...report,
        decodedAudioFrames: 48000,
        audioTracks: [{ ...report.audioTracks[0], decodedFrames: 48000 }],
      }),
    ).toBe(true);
    expect(
      isVerificationReport({
        ...report,
        audioTrackCount: 2,
        decodedAudioFrames: 48000,
        audioTracks: [{ ...report.audioTracks[0], decodedFrames: 48000 }, report.audioTracks[0]],
      }),
    ).toBe(false);
  });
  it('reports an MP4 signature failure as typed JSON without launching the renderer', async () => {
    const directory = createTemporaryDirectory('joy-verify-signature-');
    const path = join(directory, 'not-a-movie.mp4');
    writeFileSync(path, 'not an MP4 container');

    const result = await invoke(['verify', 'export', path, '--json']);

    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ version: 1, kind: 'error', code: 'invalid_signature' });
  });

  it.skipIf(!canRunOffscreenVerifier)(
    'independently decodes all streams and returns stable file facts',
    async () => {
      const path = fixturePath;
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
        firstDecodedFrame: { width: 320, height: 180 },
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
    const directory = createTemporaryDirectory('joy-verify-tail-cut-');
    const tailCut = join(directory, 'tail cut.mp4');
    const valid = readFileSync(fixturePath);
    writeFileSync(tailCut, valid.subarray(0, valid.length - 37));
    const result = await invoke(['verify', 'export', tailCut, '--json']);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ version: 1, kind: 'error', code: 'decode_failed' });
  });

  it.skipIf(!canRunOffscreenVerifier)(
    'rejects an MP4 with a valid signature but truncated media data',
    async () => {
      const directory = createTemporaryDirectory('joy-verify-truncated-');
      const valid = readFileSync(fixturePath);
      const truncatedPath = join(directory, 'truncated.mp4');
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
