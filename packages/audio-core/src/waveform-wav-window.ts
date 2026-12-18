import {
  MAX_WAVEFORM_WAV_CHUNK_BYTES,
  WaveformWavError,
  parseFormat,
  type VerifiedWaveformWavScan,
} from './waveform-wav.js';

/** Read only a verified source's requested half-open frame window; caller must preserve the verified source lease. */
export async function readVerifiedWavWindow(
  scan: VerifiedWaveformWavScan,
  startFrame: number,
  endFrame: number,
  readAt: (offset: number, length: number) => Promise<Uint8Array>,
  signal?: AbortSignal,
): Promise<readonly Float32Array[]> {
  signal?.throwIfAborted();
  const format = parseFormat(scan.format);
  const identity = scan.identity;
  if (
    !Number.isSafeInteger(startFrame) ||
    !Number.isSafeInteger(endFrame) ||
    startFrame < 0 ||
    endFrame <= startFrame ||
    endFrame > identity.sampleCount ||
    endFrame - startFrame > 65536
  )
    throw new WaveformWavError('WAV_LIMIT');
  if (
    !Number.isSafeInteger(scan.dataOffset) ||
    scan.dataOffset < 0 ||
    !Number.isSafeInteger(scan.dataLength) ||
    scan.dataLength < 0 ||
    !Number.isSafeInteger(identity.sourceBytes) ||
    !Number.isSafeInteger(identity.sampleCount) ||
    identity.sampleCount <= 0 ||
    format.channels !== identity.channels ||
    format.sampleRate !== identity.sampleRate ||
    scan.dataLength !== identity.sampleCount * format.blockAlign ||
    !Number.isSafeInteger(scan.dataOffset + scan.dataLength) ||
    scan.dataOffset + scan.dataLength > identity.sourceBytes
  )
    throw new WaveformWavError('WAV_SOURCE_CHANGED');
  const output = Array.from(
    { length: format.channels },
    () => new Float32Array(endFrame - startFrame),
  );
  const perRead = Math.floor(MAX_WAVEFORM_WAV_CHUNK_BYTES / format.blockAlign);
  if (perRead < 1) throw new WaveformWavError('WAV_LIMIT');
  for (let frame = startFrame; frame < endFrame;) {
    signal?.throwIfAborted();
    const count = Math.min(perRead, endFrame - frame),
      length = count * format.blockAlign,
      offset = scan.dataOffset + frame * format.blockAlign;
    const bytes = await readAt(offset, length);
    signal?.throwIfAborted();
    if (!(bytes instanceof Uint8Array) || bytes.length !== length)
      throw new WaveformWavError('WAV_SOURCE_CHANGED');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < count; i++)
      for (let c = 0; c < format.channels; c++) {
        const value = format.readSample(view, i * format.blockAlign + c * format.bytesPerSample);
        if (!Number.isFinite(value) || value < -1 || value > 1)
          throw new WaveformWavError('WAV_INVALID');
        output[c]![frame - startFrame + i] = value;
      }
    frame += count;
  }
  signal?.throwIfAborted();
  return output;
}
