import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const MAX_INPUT_BYTES = 1_048_576;
const INVALID_INPUT = 'Input must be a regular JSON file no larger than 1 MiB.';

/** Read at most the limit plus one byte from the same handle that was checked. */
export function readInterchangeInput(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_INPUT_BYTES) throw new Error(INVALID_INPUT);
    const buffer = Buffer.allocUnsafe(MAX_INPUT_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytesRead = readSync(fd, buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_INPUT_BYTES) throw new Error(INVALID_INPUT);
    return buffer.toString('utf8', 0, length);
  } finally {
    closeSync(fd);
  }
}
