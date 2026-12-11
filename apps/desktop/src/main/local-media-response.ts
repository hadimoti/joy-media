import { createReadStream, statSync } from 'node:fs';
import { Readable } from 'node:stream';

export function parseByteRange(
  header: string,
  size: number,
): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header);
  if (match === null || size === 0) return undefined;
  const [, first, last] = match;
  if (first === '') {
    const length = Number(last);
    if (!Number.isSafeInteger(length) || length <= 0) return undefined;
    return { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return undefined;
  return { start, end };
}

/** Serve a local media representation with the byte ranges Chromium requests for metadata and seeks. */
export function localMediaResponse(
  filePath: string,
  mimeType: string,
  method: string,
  rangeHeader: string | null,
  options?: {
    readonly expectedBytes: number;
    readonly signal: AbortSignal;
    readonly onReader?: (closed: Promise<void>) => void;
  },
): Response {
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  const file = statSync(filePath, { throwIfNoEntry: false });
  if (file === undefined || !file.isFile()) return new Response(null, { status: 404 });

  const size = file.size;
  if (options !== undefined && (options.signal.aborted || size !== options.expectedBytes))
    return new Response(null, { status: 404 });
  const headers = new Headers({
    'content-type': mimeType,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  });
  if (options !== undefined) {
    headers.set('x-content-type-options', 'nosniff');
    headers.set('content-security-policy', "default-src 'none'; sandbox");
  }
  if (method === 'HEAD' || (rangeHeader === null && size === 0)) {
    headers.set('content-length', String(size));
    return new Response(null, { headers });
  }

  const range =
    rangeHeader === null ? { start: 0, end: size - 1 } : parseByteRange(rangeHeader, size);
  if (range === undefined) {
    headers.set('content-range', `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }

  const { start, end } = range;
  headers.set('content-length', String(end - start + 1));
  if (rangeHeader !== null) headers.set('content-range', `bytes ${start}-${end}/${size}`);
  const reader = createReadStream(filePath, {
    ...range,
    ...(options === undefined ? {} : { signal: options.signal }),
  });
  options?.onReader?.(new Promise<void>((resolve) => reader.once('close', resolve)));
  return new Response(Readable.toWeb(reader) as ReadableStream, {
    status: rangeHeader === null ? 200 : 206,
    headers,
  });
}
