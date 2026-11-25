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
