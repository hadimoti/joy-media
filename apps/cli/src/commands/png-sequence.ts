import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { Zip, ZipPassThrough } from 'fflate';
import { MAX_PNG_INPUT_BYTES, probePng } from './probe-png.js';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const MAX_PNG_SEQUENCE_FRAMES = 1800;
export const MAX_PNG_SEQUENCE_DURATION_US = 60_100_000;
export const MAX_PNG_SEQUENCE_PIXELS = 1920 * 1080;
export const MAX_PNG_SEQUENCE_STREAM_BYTES = 512 * 1024 * 1024;
export const MAX_PNG_SEQUENCE_ARCHIVE_BYTES =
  MAX_PNG_SEQUENCE_STREAM_BYTES + MAX_PNG_SEQUENCE_FRAMES * 256 + 64 * 1024;

export interface PngSequencePlan {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
}

export interface PngSequenceArchive {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly sourceBytes: number;
  readonly sourceSha256: string;
  readonly archiveBytes: number;
  readonly entries: readonly string[];
}

/** Split the renderer's concatenated original PNG stream and ZIP its unchanged RGBA frames. */
export async function createPngSequenceZip(
  sourcePath: string,
  outputPath: string,
  plan: PngSequencePlan,
  signal?: AbortSignal,
): Promise<PngSequenceArchive> {
  if (
    !Number.isSafeInteger(plan.width) ||
    plan.width < 1 ||
    !Number.isSafeInteger(plan.height) ||
    plan.height < 1 ||
    plan.width * plan.height > MAX_PNG_SEQUENCE_PIXELS ||
    !Number.isSafeInteger(plan.frameCount) ||
    plan.frameCount < 1 ||
    plan.frameCount > MAX_PNG_SEQUENCE_FRAMES
  )
    throw new Error('The saved PNG sequence exceeds its frame or canvas limits.');

  const sourceInfo = await lstat(sourcePath);
  if (
    !sourceInfo.isFile() ||
    sourceInfo.nlink !== 1 ||
    sourceInfo.size < 1 ||
    sourceInfo.size > MAX_PNG_SEQUENCE_STREAM_BYTES
  )
    throw new Error('The staged PNG sequence is missing or exceeds its 512 MiB limit.');

  const source = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let sourceBefore: Awaited<ReturnType<typeof source.stat>>;
  let output: Awaited<ReturnType<typeof open>>;
  try {
    sourceBefore = await source.stat();
    if (
      !sourceBefore.isFile() ||
      sourceBefore.nlink !== 1 ||
      sourceBefore.size !== sourceInfo.size ||
      sourceBefore.dev !== sourceInfo.dev ||
      sourceBefore.ino !== sourceInfo.ino ||
      sourceBefore.mtimeMs !== sourceInfo.mtimeMs ||
      sourceBefore.ctimeMs !== sourceInfo.ctimeMs
    )
      throw new Error('The staged PNG sequence changed before verification.');
    output = await open(outputPath, 'wx');
  } catch (error) {
    await source.close().catch(() => undefined);
    throw error;
  }
  const entries: string[] = [];
  const rawHash = createHash('sha256');
  let sourceBytes = 0;
  let archiveBytes = 0;
  let writeFailure: Error | undefined;
  let writes = Promise.resolve();
  const writeChunk = async (data: Uint8Array) => {
    let written = 0;
    while (written < data.byteLength) {
      const result = await output.write(data, written, data.byteLength - written, null);
      if (result.bytesWritten <= 0) throw new Error('The ZIP staging file could not be written.');
      written += result.bytesWritten;
    }
  };
  const zip = new Zip((error, data) => {
    if (error !== null) {
      writeFailure ??= error;
      return;
    }
    if (data.byteLength === 0) return;
    archiveBytes += data.byteLength;
    if (archiveBytes > MAX_PNG_SEQUENCE_ARCHIVE_BYTES) {
      writeFailure ??= new Error('The PNG sequence ZIP exceeds its size limit.');
      return;
    }
    writes = writes
      .then(() => writeChunk(data))
      .catch((error: unknown) => {
        writeFailure ??=
          error instanceof Error ? error : new Error('The ZIP staging file could not be written.');
      });
  });

  const readExactly = async (length: number, position: number): Promise<Buffer> => {
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      signal?.throwIfAborted();
      const result = await source.read(buffer, read, length - read, position + read);
      if (result.bytesRead <= 0) throw new Error('The staged PNG sequence is truncated.');
      read += result.bytesRead;
    }
    return buffer;
  };

  try {
    let offset = 0;
    while (offset < sourceBefore.size) {
      signal?.throwIfAborted();
      if (entries.length >= plan.frameCount || entries.length >= MAX_PNG_SEQUENCE_FRAMES)
        throw new Error('The staged PNG sequence contains too many frames.');
      const frameStart = offset;
      if (!(await readExactly(PNG_SIGNATURE.length, offset)).equals(PNG_SIGNATURE))
        throw new Error('The staged PNG sequence contains an invalid frame signature.');
      offset += PNG_SIGNATURE.length;

      const ihdr = await readExactly(8, offset);
      const ihdrLength = ihdr.readUInt32BE(0);
      if (ihdrLength !== 13 || ihdr.toString('ascii', 4, 8) !== 'IHDR')
        throw new Error('The staged PNG frame has an invalid header.');
      const dimensionsAndFormat = await readExactly(13, offset + 8);
      if (
        dimensionsAndFormat.readUInt32BE(0) !== plan.width ||
        dimensionsAndFormat.readUInt32BE(4) !== plan.height ||
        dimensionsAndFormat[8] !== 8 ||
        dimensionsAndFormat[9] !== 6
      )
        throw new Error('Each sequence frame must be an 8-bit RGBA PNG at the saved canvas size.');
      offset += ihdrLength + 12;

      let complete = false;
      while (!complete) {
        signal?.throwIfAborted();
        if (offset + 8 > sourceBefore.size) throw new Error('The staged PNG frame is incomplete.');
        const header = await readExactly(8, offset);
        const length = header.readUInt32BE(0);
        const type = header.toString('ascii', 4, 8);
        if (
          !/^[A-Za-z]{2}[A-Z][A-Za-z]$/u.test(type) ||
          length > MAX_PNG_INPUT_BYTES ||
          offset + length + 12 > sourceBefore.size ||
          offset + length + 12 - frameStart > MAX_PNG_INPUT_BYTES
        )
          throw new Error('The staged PNG frame has an invalid or oversized chunk.');
        if (type === 'IEND') {
          if (length !== 0) throw new Error('The staged PNG frame has an invalid end chunk.');
          offset += 12;
          complete = true;
        } else {
          offset += length + 12;
        }
      }

      const frameBytes = offset - frameStart;
      if (
        frameBytes < 45 ||
        frameBytes > MAX_PNG_INPUT_BYTES ||
        sourceBytes + frameBytes > MAX_PNG_SEQUENCE_STREAM_BYTES
      )
        throw new Error('The staged PNG sequence exceeds its frame or stream byte limit.');
      const projectedArchive = sourceBytes + frameBytes + (entries.length + 1) * 256 + 64 * 1024;
      if (projectedArchive > MAX_PNG_SEQUENCE_ARCHIVE_BYTES)
        throw new Error('The PNG sequence ZIP exceeds its size limit.');

      const frame = await readExactly(frameBytes, frameStart);
      const descriptor = probePng(frame);
      if (
        descriptor.width !== plan.width ||
        descriptor.height !== plan.height ||
        frame[24] !== 8 ||
        frame[25] !== 6
      )
        throw new Error('A staged PNG frame failed full RGBA validation.');
      rawHash.update(frame);
      sourceBytes += frameBytes;
      const name = `frame-${String(entries.length + 1).padStart(6, '0')}.png`;
      entries.push(name);
      const entry = new ZipPassThrough(name);
      zip.add(entry);
      entry.push(frame, true);
      await writes;
      if (writeFailure !== undefined) throw writeFailure;
    }

    if (entries.length !== plan.frameCount || sourceBytes !== sourceBefore.size)
      throw new Error('The PNG frame count does not match the saved render plan.');
    zip.end();
    await writes;
    if (writeFailure !== undefined) throw writeFailure;
    if (archiveBytes < 22 || archiveBytes > MAX_PNG_SEQUENCE_ARCHIVE_BYTES)
      throw new Error('The PNG sequence ZIP is invalid or exceeds its size limit.');
    await output.sync();

    const sourceAfter = await source.stat();
    const sourcePathAfter = await lstat(sourcePath);
    if (
      sourceAfter.dev !== sourceBefore.dev ||
      sourceAfter.ino !== sourceBefore.ino ||
      sourceAfter.nlink !== sourceBefore.nlink ||
      sourceAfter.size !== sourceBefore.size ||
      sourceAfter.mtimeMs !== sourceBefore.mtimeMs ||
      sourceAfter.ctimeMs !== sourceBefore.ctimeMs ||
      !sourcePathAfter.isFile() ||
      sourcePathAfter.nlink !== sourceBefore.nlink ||
      sourcePathAfter.dev !== sourceBefore.dev ||
      sourcePathAfter.ino !== sourceBefore.ino ||
      sourcePathAfter.size !== sourceBefore.size ||
      sourcePathAfter.mtimeMs !== sourceBefore.mtimeMs ||
      sourcePathAfter.ctimeMs !== sourceBefore.ctimeMs
    )
      throw new Error('The staged PNG sequence changed during verification.');
    return {
      width: plan.width,
      height: plan.height,
      frameCount: entries.length,
      sourceBytes,
      sourceSha256: rawHash.digest('hex'),
      archiveBytes,
      entries,
    };
  } finally {
    await Promise.allSettled([source.close(), output.close()]);
  }
}
