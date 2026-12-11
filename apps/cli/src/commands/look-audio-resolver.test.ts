import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type * as Motion from '@joy-media/motion-core';
import type * as Persistence from '@joy-media/project-persistence/desktop';
import type { ProjectHead } from '@joy-media/project-persistence/desktop';
import type { NativeLookOperation } from './look-edit.js';
import { verifyNativeLookAudio } from './look-audio-native.js';

const state = vi.hoisted(() => ({ native: vi.fn() }));
vi.mock('@joy-media/motion-core', async (original) => ({
  ...(await original<typeof Motion>()),
  selectCompositionAudioClip: () => ({
    clipId: 'clip',
    assetId: 'audio',
    startUs: 0,
    durationUs: 1000000,
    sourceInUs: 0,
  }),
}));
vi.mock('@joy-media/project-persistence/desktop', async (original) => ({
  ...(await original<typeof Persistence>()),
  resolveNativeProjectOriginal: state.native,
}));
const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const p of fixtures.splice(0)) rmSync(p, { recursive: true, force: true });
});

function buildStereo48kWav(durationSeconds = 3): Buffer {
  const sampleRate = 48_000;
  const channels = 2;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const totalFrames = sampleRate * durationSeconds;
  const dataBytes = totalFrames * blockAlign;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * blockAlign, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(bitsPerSample, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const left = Math.round(9000 * Math.sin((2 * Math.PI * 440 * frame) / sampleRate));
    const right = Math.round(9000 * Math.sin((2 * Math.PI * 660 * frame) / sampleRate));
    const offset = 44 + frame * blockAlign;
    wav.writeInt16LE(left, offset);
    wav.writeInt16LE(right, offset + 2);
  }
  return wav;
}

it('verifies Look audio through the supplied resolver without opening a native catalog', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-look-resolver-'));
  fixtures.push(root);
  const file = join(root, 'audio.wav');
  const wavBytes = buildStereo48kWav(3);
  writeFileSync(file, wavBytes);
  const sha256 = createHash('sha256').update(wavBytes).digest('hex'),
    bytes = wavBytes.byteLength;
  const head = {
    bundle: {
      visual: {
        assets: { audio: { id: 'audio', kind: 'audio', displayName: 'audio', sha256, bytes } },
        universalTimeline: { items: [{ id: 'clip' }] },
      },
    },
  } as unknown as ProjectHead;
  const operation = {
    kind: 'look.apply',
    bakeFromAudio: true,
    audioAuthority: {
      clipId: 'clip',
      assetId: 'audio',
      sha256,
      bytes,
      startUs: 0,
      durationUs: 1000000,
      sourceInUs: 0,
      bakeDigest: 'fixture',
    },
  } as NativeLookOperation;
  state.native.mockImplementation(() => {
    throw new Error('native resolver must not run');
  });
  const resolver = vi.fn(() => ({ status: 'ready' as const, path: file, sha256, bytes }));
  expect(() => verifyNativeLookAudio('', head, operation, resolver)).not.toThrow();
  expect(resolver).toHaveBeenCalledOnce();
  expect(state.native).not.toHaveBeenCalled();
});
