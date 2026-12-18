import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import {
  extractWavWaveformPeaks,
  inspectWavWaveformSource,
  MAX_WAVEFORM_WAV_CHUNK_BYTES,
  WaveformWavError,
  type WaveformWavWitness,
} from '@joy-media/audio-core';
import type { DesktopWaveformWavReply } from './waveform-wav-extraction.js';

const port = parentPort;
if (port === null) throw new Error('Expected waveform extraction worker');

async function extract(port: MessagePort): Promise<void> {
  const { operation, sourcePath, witness } = workerData as {
    readonly operation: 'peaks' | 'scan';
    readonly sourcePath: string;
    readonly witness: WaveformWavWitness;
  };
  try {
    const file = await open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let reply: Exclude<DesktopWaveformWavReply, { kind: 'failure' }>;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== witness.sourceBytes)
        throw new WaveformWavError('WAV_SOURCE_CHANGED');
      const source = file.createReadStream({
        highWaterMark: MAX_WAVEFORM_WAV_CHUNK_BYTES,
        autoClose: false,
      });
      reply =
        operation === 'scan'
          ? { kind: 'scan', scan: await inspectWavWaveformSource(witness, source) }
          : { kind: 'peaks', peaks: await extractWavWaveformPeaks(witness, source) };
    } finally {
      await file.close();
    }
    if (reply.kind === 'scan') port.postMessage(reply);
    else {
      const buffer = reply.peaks.bytes.buffer;
      if (!(buffer instanceof ArrayBuffer)) throw new WaveformWavError('WAV_INVALID');
      port.postMessage(reply, [buffer]);
    }
  } catch (error) {
    port.postMessage({
      kind: 'failure',
      code: error instanceof WaveformWavError ? error.code : 'WAV_INVALID',
    } satisfies DesktopWaveformWavReply);
  }
}

void extract(port);
