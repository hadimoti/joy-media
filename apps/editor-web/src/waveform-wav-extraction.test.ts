import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { decodeWaveformPeakFile, type WaveformWavWorkerReply } from '@joy-media/audio-core';
import { extractBrowserWavWaveformPeaks } from './waveform-wav-extraction.js';

function fixture() {
  const bytes = Buffer.alloc(60);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(52, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(48_000, 24);
  bytes.writeUInt32LE(192_000, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(16, 40);
  bytes.writeInt16LE(-32_768, 48);
  bytes.writeInt16LE(16_384, 54);
  return {
    blob: new Blob([new Uint8Array(bytes)]),
    witness: {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sourceBytes: bytes.length,
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

it('the browser worker transfers a verified stereo peak record at the WAV sample rate', async () => {
  const { blob, witness } = fixture();
  vi.stubGlobal('onmessage', undefined);
  let resolve: ((response: WaveformWavWorkerReply) => void) | undefined;
  const transfer = vi.fn((reply: WaveformWavWorkerReply) => resolve?.(reply));
  vi.stubGlobal('postMessage', transfer);
  await import('./waveform-wav.worker.js');
  const received = new Promise<WaveformWavWorkerReply>((done) => {
    resolve = done;
  });
  const receive: ((message: MessageEvent) => void) | null = globalThis.onmessage;
  expect(receive).toBeTypeOf('function');
  receive?.(new MessageEvent('message', { data: { blob, witness } }));
  const reply = await received;
  expect(reply.ok).toBe(true);
  if (!reply.ok) return;
  expect(transfer).toHaveBeenCalledExactlyOnceWith(reply, { transfer: [reply.peaks.bytes.buffer] });
  expect(reply.peaks.identity).toMatchObject({
    ...witness,
    sampleCount: 4,
    channels: 2,
    sampleRate: 48_000,
  });
  const { levels } = decodeWaveformPeakFile(reply.peaks.bytes, reply.peaks.identity);
  expect(levels[0]!.channels[0]![0]!.min).toBe(-1);
  expect(levels[0]!.channels[1]![0]!.max).toBeCloseTo(0.5, 4);
});

it('cancellation terminates the browser worker and refuses a late reply', async () => {
  const { blob, witness } = fixture();
  const terminate = vi.fn();
  const postMessage = vi.fn();
  const created: WorkerStub[] = [];
  class WorkerStub {
    onmessage: ((event: MessageEvent<WaveformWavWorkerReply>) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onmessageerror: ((event: MessageEvent) => void) | null = null;
    constructor() {
      created.push(this);
    }
    readonly postMessage = postMessage;
    readonly terminate = terminate;
  }
  vi.stubGlobal('Worker', WorkerStub);
  const abort = new AbortController();
  const pending = extractBrowserWavWaveformPeaks(blob, witness, abort.signal);
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ blob, witness });
  abort.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(terminate).toHaveBeenCalledTimes(1);
  expect(created[0]?.onmessage).toBeNull();
  expect(created[0]?.onerror).toBeNull();
  expect(created[0]?.onmessageerror).toBeNull();
  created[0]?.onmessage?.(
    new MessageEvent('message', { data: { ok: false, code: 'WAV_INVALID' } }),
  );
});
