import {
  inspectWavWaveformSource,
  MAX_WAVEFORM_WAV_CHUNK_BYTES,
  readVerifiedWavWindow,
  WaveformWavError,
  type WaveformWavWitness,
} from '@joy-media/audio-core';

async function* chunks(blob: Blob) {
  const step = MAX_WAVEFORM_WAV_CHUNK_BYTES;
  for (let offset = 0; offset < blob.size; offset += step) {
    yield new Uint8Array(await blob.slice(offset, offset + step).arrayBuffer());
  }
}
function fail(error: unknown) {
  globalThis.postMessage({
    kind: 'error',
    code: error instanceof WaveformWavError ? error.code : 'WAV_INVALID',
  });
}

// Each worker owns a single immutable Blob. Verify the source once, then slice
// only the byte ranges needed for subsequent zoom and remap requests.
globalThis.onmessage = ({
  data: { blob, witness },
}: MessageEvent<{ blob: Blob; witness: WaveformWavWitness }>) => {
  globalThis.onmessage = null;
  void inspectWavWaveformSource(witness, chunks(blob))
    .then((scan) => {
      globalThis.onmessage = ({
        data: { startFrame, endFrame },
      }: MessageEvent<{ startFrame: number; endFrame: number }>) => {
        void readVerifiedWavWindow(
          scan,
          startFrame,
          endFrame,
          async (offset, length) =>
            new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
        )
          .then((channels) => {
            globalThis.postMessage(
              { kind: 'pcm', channels },
              { transfer: channels.map((c) => c.buffer as ArrayBuffer) },
            );
          })
          .catch(fail);
      };
      globalThis.postMessage({ kind: 'verified', identity: scan.identity });
    })
    .catch(fail);
};
