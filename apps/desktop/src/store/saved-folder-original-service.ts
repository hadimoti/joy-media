import { createHash } from 'node:crypto';
import { MAX_FOLDER_ORIGINAL_BYTES } from '@joy-media/project-persistence/desktop';
import { parseByteRange } from '../main/local-media-response.js';
import {
  SAVED_ORIGINAL_BLOCK_BYTES,
  SAVED_ORIGINAL_TOKEN,
  type SavedOriginalRequest,
} from './saved-folder-original.js';
import type { ProjectFolderWorkerClient } from './project-folder-service.js';

interface Handle extends SavedOriginalRequest {
  readonly projectId: string;
  readonly token: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
  readers: number;
}

const unavailable = { kind: 'unavailable' } as const;
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function createSavedFolderOriginalControl(
  client: Pick<ProjectFolderWorkerClient, 'request'>,
) {
  const handles = new Map<string, Handle>();
  const pending = new Set<{ projectId: string; cancelled: boolean }>();
  const release = async (projectId: string, token: string) => {
    const handle = handles.get(token);
    if (handle === undefined || handle.projectId !== projectId) return;
    handles.delete(token);
    // Revocation takes effect synchronously. The worker also cleans up on close/shutdown.
    await client
      .request(projectId, 'media.export.original.release', { token })
      .catch(() => undefined);
  };
  const checkLive = async (projectId: string, token: string) => {
    const handle = handles.get(token);
    if (handle === undefined || handle.projectId !== projectId) return unavailable;
    const reply = await client
      .request(projectId, 'media.export.original.live', { token })
      .catch(() => undefined);
    if (
      handles.get(token) !== handle ||
      !reply?.ok ||
      !object(reply.value) ||
      reply.value.kind !== 'bound'
    )
      return unavailable;
    const value = reply.value.value;
    if (
      !object(value) ||
      value.revision !== handle.revision ||
      (value.kind !== 'current' && value.kind !== 'changed')
    )
      return unavailable;
    return { kind: value.kind, revision: handle.revision } as const;
  };
  const revoke = (projectId?: string) => {
    for (const open of pending)
      if (projectId === undefined || open.projectId === projectId) open.cancelled = true;
    for (const handle of handles.values())
      if (projectId === undefined || handle.projectId === projectId)
        void release(handle.projectId, handle.token);
  };
  const open = async (projectId: string, request: SavedOriginalRequest, detailed = false) => {
    if (pending.size >= 16) return { kind: 'busy' } as const;
    const attempt = { projectId, cancelled: false };
    pending.add(attempt);
    try {
      const reply = await client.request(projectId, 'media.export.original', request);
      if (!reply.ok || !object(reply.value)) return unavailable;
      if (reply.value.kind === 'unbound')
        return attempt.cancelled
          ? unavailable
          : ({ kind: detailed ? 'missing' : 'unbound' } as const);
      const value = reply.value.kind === 'bound' ? reply.value.value : undefined;
      if (!object(value)) return unavailable;
      if (detailed && (value.kind === 'stale' || value.kind === 'missing'))
        return attempt.cancelled ? unavailable : { kind: value.kind };
      if (value.kind === 'busy' || value.kind === 'unsupported-size')
        return attempt.cancelled ? unavailable : { kind: value.kind };
      if (
        value.kind !== 'opened' ||
        typeof value.token !== 'string' ||
        !SAVED_ORIGINAL_TOKEN.test(value.token)
      )
        return unavailable;
      const { token, sha256, bytes, mimeType } = value;
      if (
        attempt.cancelled ||
        value.projectId !== projectId ||
        value.revision !== request.revision ||
        value.assetId !== request.assetId ||
        typeof sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(sha256) ||
        typeof bytes !== 'number' ||
        !Number.isSafeInteger(bytes) ||
        bytes < 1 ||
        bytes > MAX_FOLDER_ORIGINAL_BYTES ||
        typeof mimeType !== 'string' ||
        mimeType.length > 255 ||
        !/^[a-z]+\/[a-z0-9.+-]+$/u.test(mimeType)
      ) {
        void client
          .request(projectId, 'media.export.original.release', { token })
          .catch(() => undefined);
        return unavailable;
      }
      const identity = { ...request, projectId, token, sha256, bytes, mimeType };
      handles.set(token, { ...identity, readers: 0 });
      return { kind: 'opened', ...identity } as const;
    } catch {
      return unavailable;
    } finally {
      pending.delete(attempt);
    }
  };

  const serve = async (request: Request): Promise<Response> => {
    const missing = () =>
      new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
    const url = new URL(request.url);
    const token = /^\/_joy-saved-folder-original\/([a-f0-9]{48})$/u.exec(url.pathname)?.[1];
    if (
      url.protocol !== 'joy-media-app:' ||
      url.hostname !== 'renderer' ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      token === undefined
    )
      return missing();
    const handle = handles.get(token);
    if (handle === undefined || request.signal.aborted) return missing();
    if (request.method !== 'HEAD' && request.method !== 'GET')
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
    if (handle.readers >= 8) return new Response(null, { status: 429 });
    handle.readers++;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      handle.readers--;
      request.signal.removeEventListener('abort', finish);
    };
    request.signal.addEventListener('abort', finish, { once: true });
    const access = async (offset?: number) => {
      if (done || handles.get(token) !== handle) return;
      const reply = await client.request(handle.projectId, 'media.export.original.access', {
        token,
        ...(offset === undefined ? {} : { offset }),
      });
      if (done || handles.get(token) !== handle) return;
      const value =
        reply.ok && object(reply.value) && reply.value.kind === 'bound'
          ? reply.value.value
          : undefined;
      if (object(value) && value.revision === handle.revision) return value;
      void release(handle.projectId, token);
    };
    try {
      if ((await access())?.kind !== 'current') {
        finish();
        return missing();
      }
      const headers = new Headers({
        'content-type': handle.mimeType,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      });
      if (request.method === 'HEAD') {
        finish();
        headers.set('content-length', String(handle.bytes));
        return new Response(null, { headers });
      }
      const rangeHeader = request.headers.get('range');
      const range =
        rangeHeader === null
          ? { start: 0, end: handle.bytes - 1 }
          : parseByteRange(rangeHeader, handle.bytes);
      if (range === undefined) {
        finish();
        headers.set('content-range', `bytes */${handle.bytes}`);
        return new Response(null, { status: 416, headers });
      }
      const { start, end } = range;
      headers.set('content-length', String(end - start + 1));
      if (rangeHeader !== null)
        headers.set('content-range', `bytes ${start}-${end}/${handle.bytes}`);
      let offset = start;
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const block = await access(offset);
              const expected = Math.min(
                SAVED_ORIGINAL_BLOCK_BYTES - (offset % SAVED_ORIGINAL_BLOCK_BYTES),
                handle.bytes - offset,
              );
              if (
                done ||
                block?.kind !== 'block' ||
                block.offset !== offset ||
                !(block.data instanceof Uint8Array) ||
                block.data.byteLength !== expected
              )
                throw new Error('Saved original is unavailable');
              const chunk = block.data.subarray(0, end - offset + 1);
              controller.enqueue(chunk);
              offset += chunk.byteLength;
              if (offset > end) {
                finish();
                controller.close();
              }
            } catch {
              finish();
              controller.error(new Error('Saved original is unavailable'));
            }
          },
          cancel: finish,
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: rangeHeader === null ? 200 : 206, headers });
    } catch {
      finish();
      return missing();
    }
  };
  /** Private staging prerequisite. The sink must discard partial bytes on failure,
   * and must not dispatch them until this returns and it holds its own descriptor.
   * This transfer is not an attestation of worker input or transcript output. */
  const copyForSpeech = async (
    projectId: string,
    request: SavedOriginalRequest,
    signal: AbortSignal,
    write: (block: Uint8Array) => Promise<void>,
  ) => {
    const failure = () => new Error('Saved speech source is unavailable');
    signal.throwIfAborted();
    const opened = await open(projectId, request);
    if (opened.kind !== 'opened' || !('token' in opened)) throw failure();
    const { token, bytes, sha256, mimeType, revision, assetId } = opened;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      signal.throwIfAborted();
      // Match the descriptor limit in the speech worker and reject unknown media types.
      if (bytes > 128 * 1024 * 1024 || !/^(audio|video)\//u.test(mimeType)) throw failure();
      const url = 'joy-media-app://renderer/_joy-saved-folder-original/' + token;
      const response = await serve(new Request(url, { signal }));
      if (!response.ok || response.body === null) throw failure();
      reader = response.body.getReader();
      const hash = createHash('sha256');
      let total = 0;
      for (;;) {
        signal.throwIfAborted();
        const part = await reader.read();
        signal.throwIfAborted();
        if (part.done) break;
        if (
          part.value.byteLength < 1 ||
          part.value.byteLength > SAVED_ORIGINAL_BLOCK_BYTES ||
          total + part.value.byteLength > bytes
        )
          throw failure();
        hash.update(part.value);
        total += part.value.byteLength;
        await write(part.value);
        signal.throwIfAborted();
      }
      if (total !== bytes || hash.digest('hex') !== sha256) throw failure();
      // A save, close, trash/restore or rebinding after the last block also invalidates the transfer.
      const current = await serve(new Request(url, { method: 'HEAD', signal }));
      signal.throwIfAborted();
      if (!current.ok) throw failure();
      return { projectId, revision, assetId, bytes, sha256, mimeType };
    } finally {
      await reader?.cancel().catch(() => undefined);
      await release(projectId, token);
    }
  };
  return { open, release, revoke, serve, copyForSpeech, checkLive };
}
