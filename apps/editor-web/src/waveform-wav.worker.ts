import {
  extractWavWaveformPeaks,
  MAX_WAVEFORM_WAV_CHUNK_BYTES,
  WaveformWavError,
  type WaveformWavWorkerReply,
  type WaveformWavWitness,
} from '@joy-media/audio-core';

async function* readBlob(blob: Blob): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < blob.size; offset += MAX_WAVEFORM_WAV_CHUNK_BYTES) {
    yield new Uint8Array(
      await blob.slice(offset, offset + MAX_WAVEFORM_WAV_CHUNK_BYTES).arrayBuffer(),
    );
  }
}

globalThis.onmessage = (event: MessageEvent<{ blob: Blob; witness: WaveformWavWitness }>) => {
  const { blob, witness } = event.data;
  void extractWavWaveformPeaks(witness, readBlob(blob))
    .then((peaks) => {
      if (!(peaks.bytes.buffer instanceof ArrayBuffer)) throw new WaveformWavError('WAV_INVALID');
      globalThis.postMessage({ ok: true, peaks } satisfies WaveformWavWorkerReply, {
        transfer: [peaks.bytes.buffer],
      });
    })
    .catch((error: unknown) => {
      globalThis.postMessage({
        ok: false,
        code: error instanceof WaveformWavError ? error.code : 'WAV_INVALID',
      } satisfies WaveformWavWorkerReply);
    });
};
