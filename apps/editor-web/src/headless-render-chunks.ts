export const HEADLESS_RENDER_CHUNK_BYTES = 1024 * 1024;

export async function appendBlobInChunks(
  blob: Blob,
  append: (chunk: ArrayBuffer) => Promise<void>,
): Promise<void> {
  for (let start = 0; start < blob.size; start += HEADLESS_RENDER_CHUNK_BYTES) {
    const end = Math.min(start + HEADLESS_RENDER_CHUNK_BYTES, blob.size);
    const chunk = await blob.slice(start, end).arrayBuffer();
    if (chunk.byteLength !== end - start)
      throw new Error('The offscreen renderer could not read a complete output chunk.');
    await append(chunk);
  }
}

export function shouldUseNativeAacFallback(
  capability: { ok: boolean; reason?: string },
  nativeAacAvailable: boolean,
): boolean {
  return (
    nativeAacAvailable &&
    !capability.ok &&
    (capability.reason ===
      'This browser cannot encode AAC audio, so it cannot export MP4 with audio.' ||
      capability.reason ===
        'This browser has no WebCodecs audio encoder, so it cannot export MP4 with audio.')
  );
}

/** Stream bounded stereo float32 PCM in the little-endian interleaving expected by FFmpeg. */
export async function appendInterleavedPcm(
  channels: readonly Float32Array[],
  append: (chunk: ArrayBuffer) => Promise<void>,
  frames = channels[0]?.length ?? 0,
): Promise<void> {
  if (
    channels.length !== 2 ||
    channels[0]!.length < 1 ||
    channels[0]!.length !== channels[1]!.length ||
    !Number.isSafeInteger(frames) ||
    frames < channels[0]!.length ||
    frames > channels[0]!.length + 1
  )
    throw new Error('Invalid stereo PCM channels');
  const framesPerChunk = HEADLESS_RENDER_CHUNK_BYTES / 8;
  for (let start = 0; start < frames; start += framesPerChunk) {
    const count = Math.min(framesPerChunk, frames - start);
    const bytes = new ArrayBuffer(count * 8);
    const view = new DataView(bytes);
    for (let index = 0; index < count; index++) {
      view.setFloat32(index * 8, channels[0]![start + index] ?? 0, true);
      view.setFloat32(index * 8 + 4, channels[1]![start + index] ?? 0, true);
    }
    await append(bytes);
  }
}

export async function appendArrayBufferInChunks(
  bytes: ArrayBuffer,
  append: (chunk: ArrayBuffer) => Promise<void>,
): Promise<void> {
  for (let start = 0; start < bytes.byteLength; start += HEADLESS_RENDER_CHUNK_BYTES) {
    const end = Math.min(start + HEADLESS_RENDER_CHUNK_BYTES, bytes.byteLength);
    const chunk = bytes.slice(start, end);
    if (chunk.byteLength !== end - start)
      throw new Error('The offscreen renderer could not read a complete output chunk.');
    await append(chunk);
  }
}
