// Run with node --test after compiling desktop. Exercises a real worker thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeWaveformPeakFile } from '@joy-media/audio-core';
import { WaveformPeakCache } from '../../dist/main/waveform-peak-cache.js';
import { readDesktopWaveformPeaks } from '../../dist/main/waveform-peaks.js';

test('verified WAV worker publishes only full matching content and cache hits survive across owners', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'joy-worker-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const frames = 48001;
  const wav = Buffer.alloc(44 + frames * 4);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(192000, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(frames * 4, 40);
  wav.writeInt16LE(32767, wav.length - 4);
  wav.writeInt16LE(-32768, wav.length - 2);
  const identity = {
    sha256: createHash('sha256').update(wav).digest('hex'),
    sourceBytes: wav.length,
    streamIndex: 0,
    decoderVersion: 1,
    sampleRate: 48000,
    channels: 2,
    sampleCount: frames,
    durationUs: 1000021,
  };
  const source = { path: join(dir, 'test.wav'), identity, isCurrent: () => true };
  await writeFile(source.path, wav);
  const open = () => new WaveformPeakCache(dir, 0, 100000);
  const load = (owner, signal = new globalThis.AbortController().signal) =>
    readDesktopWaveformPeaks(open(), owner, signal);
  await assert.rejects(load({ ...source, identity: { ...identity, sha256: 'ff'.repeat(32) } }), {
    code: 'WAV_SOURCE_CHANGED',
  });
  await assert.rejects(load({ ...source, identity: { ...identity, channels: 1 } }), RangeError);
  const cancel = new globalThis.AbortController();
  const started = load(source, cancel.signal);
  setTimeout(() => cancel.abort(), 2);
  await assert.rejects(started, { name: 'AbortError' });
  assert.deepEqual(await readdir(dir), ['test.wav']);
  const result = await load(source);
  // Same 48,001-frame stereo fixture as the independently run Chromium Worker.
  assert.equal(
    createHash('sha256').update(result.bytes).digest('hex'),
    'ac65556d4388ebf12f51bd61e926a5fd4064e201c8e9c62d224a643207f51d42',
  );
  const decoded = decodeWaveformPeakFile(result.bytes, identity);
  for (const level of decoded.levels) {
    assert(level.channels[0].at(-1).max > 0.99);
    assert.equal(level.channels[1].at(-1).min, -1);
  }
  assert.equal((await readdir(dir)).filter((n) => n.endsWith('.jwpk')).length, 1);
  assert.deepEqual(await load({ ...source, path: join(dir, 'unused.wav') }), result);
  await assert.rejects(load({ ...source, isCurrent: () => false }), { name: 'AbortError' });
});
