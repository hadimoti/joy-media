import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import type { VideoClip } from '@joy-media/project-schema';
import { prepareSavedRemappedAudio } from './export-saved-remapped-audio.js';
import type { ExportMediaSource } from './project-media-resolver.js';

const rate = 48_000;
const source: ExportMediaSource = {
  url: 'https://synthetic.invalid/source.wav',
  mimeType: 'audio/wav',
  source: 'desktop',
  provenance: 'project-folder-original',
  savedRevision: 'synthetic-revision',
};

function syntheticWav(): Blob {
  const frames = rate * 2;
  const bytes = Buffer.alloc(44 + frames * 2);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++)
    bytes.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 437.3 * i) / rate)), 44 + i * 2);
  return new Blob([bytes], { type: 'audio/wav' });
}

function clip(direction: 'forward' | 'reverse'): VideoClip {
  const reverse = direction === 'reverse';
  return {
    id: 'synthetic',
    kind: 'video',
    assetId: 'synthetic',
    startUs: 0,
    sourceInUs: 0,
    durationUs: 1_000_000,
    timeRemap: {
      version: 2,
      direction,
      keyframes: [
        { timeUs: 0, sourceTimeUs: reverse ? 1_250_000 : 250_000, interpolation: 'linear' },
        { timeUs: 500_000, sourceTimeUs: 750_000, interpolation: 'hold' },
        { timeUs: 750_000, sourceTimeUs: reverse ? 500_000 : 1_000_000, interpolation: 'linear' },
        { timeUs: 1_000_000, sourceTimeUs: reverse ? 250_000 : 1_250_000, interpolation: 'linear' },
      ],
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['forward', 'reverse'] as const)(
  'prepares real WAV and independently encodes and decodes %s remapped audio',
  async (direction) => {
    const scratch = await mkdtemp(join(tmpdir(), 'joy-edit01-audio-'));
    try {
      const wav = syntheticWav();
      await writeFile(join(scratch, 'source.wav'), new Uint8Array(await wav.arrayBuffer()));
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(wav)),
      );
      const assertCurrent = vi.fn(async () => {});
      const channels = await prepareSavedRemappedAudio({
        clip: clip(direction),
        source,
        revision: 'synthetic-revision',
        replacementAssetId: undefined,
        outputSampleRate: rate,
        signal: new AbortController().signal,
        assertCurrent,
      });
      expect(assertCurrent).toHaveBeenCalledTimes(2);
      expect(channels[0]).toHaveLength(rate);
      for (const time of [0.1, 0.3, 0.6, 0.85]) {
        const sourceTime =
          time < 0.5
            ? direction === 'forward'
              ? 0.25 + time
              : 1.25 - time
            : time < 0.75
              ? 0.75
              : direction === 'forward'
                ? 1 + time - 0.75
                : 0.5 - time + 0.75;
        const expected = Math.round(12000 * Math.sin(2 * Math.PI * 437.3 * sourceTime)) / 32768;
        expect(channels[0]![time * rate]).toBeCloseTo(expected, 3);
      }
      const input = Buffer.alloc(rate * 4);
      channels[0]!.forEach((value, index) => input.writeFloatLE(value, index * 4));
      const raw = join(scratch, 'rendered.f32');
      const mp4 = join(scratch, 'encoded.mp4');
      const decoded = join(scratch, 'decoded.f32');
      await writeFile(raw, input);
      const env = {
        ...process.env,
        HOME: scratch,
        USERPROFILE: scratch,
        TEMP: scratch,
        TMP: scratch,
      };
      const encode = spawnSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=black:s=64x64:r=10:d=1',
          '-f',
          'f32le',
          '-ar',
          String(rate),
          '-ac',
          '1',
          '-i',
          raw,
          '-c:v',
          'libx264',
          '-c:a',
          'aac',
          '-t',
          '1',
          '-y',
          mp4,
        ],
        { encoding: 'utf8', env },
      );
      expect(encode.stderr, 'FFmpeg encode').toBe('');
      expect(encode.status, 'FFmpeg encode exit').toBe(0);
      const decode = spawnSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          mp4,
          '-map',
          '0:a:0',
          '-ac',
          '1',
          '-ar',
          String(rate),
          '-f',
          'f32le',
          '-y',
          decoded,
        ],
        { encoding: 'utf8', env },
      );
      expect(decode.status, decode.stderr).toBe(0);
      const pcm = await readFile(decoded);
      expect(pcm.length).toBeGreaterThanOrEqual(rate * 4);
      const correlations: number[] = [];
      for (const [start, end] of [
        [0.05, 0.45],
        [0.8, 0.95],
      ] as const) {
        let xy = 0,
          xx = 0,
          yy = 0;
        for (let i = start * rate; i < end * rate; i++) {
          const x = channels[0]![i]!,
            y = pcm.readFloatLE(i * 4);
          xy += x * y;
          xx += x * x;
          yy += y * y;
        }
        const correlation = xy / Math.sqrt(xx * yy);
        correlations.push(correlation);
        expect(correlation).toBeGreaterThan(0.95);
      }
      const held = channels[0]!.slice(rate * 0.55, rate * 0.7);
      expect(Math.max(...held) - Math.min(...held)).toBeLessThan(1e-6);
      let holdMean = 0;
      for (let i = Math.round(rate * 0.55); i < Math.round(rate * 0.7); i++)
        holdMean += pcm.readFloatLE(i * 4);
      holdMean /= held.length;
      expect(Math.abs(holdMean - held[0]!)).toBeLessThan(0.04);
      console.info(
        JSON.stringify({
          direction,
          correlations,
          renderedHold: held[0],
          decodedHoldMean: holdMean,
        }),
      );
    } finally {
      const root = await realpath(tmpdir());
      const target = await realpath(scratch);
      const inside = relative(root, target);
      if (
        inside &&
        inside !== '..' &&
        !inside.startsWith(`..${sep}`) &&
        !isAbsolute(inside) &&
        basename(target).startsWith('joy-edit01-audio-')
      ) {
        await rm(target, { recursive: true, force: true });
      }
    }
  },
  30_000,
);
