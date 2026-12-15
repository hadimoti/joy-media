import { open } from 'node:fs/promises';
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import {
  extractWavWaveformPeaks,
  MAX_WAVEFORM_WAV_CHUNK_BYTES,
  WaveformWavError,
  type WaveformWavWitness,
  type WaveformWavWorkerReply,
} from '@joy-media/audio-core';

const port = parentPort;
if (port === null) throw new Error('Expected waveform extraction worker');

async function extract(port: MessagePort): Promise<void> {
  const { sourcePath, witness } = workerData as {
    readonly sourcePath: string;
    readonly witness: WaveformWavWitness;
  };
  try {
    const file = await open(sourcePath, 'r');
    let reply: WaveformWavWorkerReply;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== witness.sourceBytes)
        throw new WaveformWavError('WAV_SOURCE_CHANGED');
      const source = file.createReadStream({
        highWaterMark: MAX_WAVEFORM_WAV_CHUNK_BYTES,
        autoClose: false,
      });
      reply = { ok: true, peaks: await extractWavWaveformPeaks(witness, source) };
    } finally {
      await file.close();
    }
    const buffer = reply.peaks.bytes.buffer;
    if (!(buffer instanceof ArrayBuffer)) throw new WaveformWavError('WAV_INVALID');
    port.postMessage(reply, [buffer]);
  } catch (error) {
    port.postMessage({
      ok: false,
      code: error instanceof WaveformWavError ? error.code : 'WAV_INVALID',
    } satisfies WaveformWavWorkerReply);
  }
}

void extract(port);
