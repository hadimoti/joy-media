import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { DispatchJob } from './job-dispatch.js';
import { parseSavedOriginalRequest, SAVED_ORIGINAL_TOKEN } from '../store/saved-folder-original.js';

/** Open the saved revision again for this admitted job; never fall back to the shared asset store. */
export function createFolderSpeechSource(control: {
  openSavedOriginal(
    projectId: string,
    request: { assetId: string; revision: string },
  ): Promise<unknown>;
  releaseSavedOriginal(projectId: string, token: string): Promise<void>;
  serveSavedOriginal(request: Request): Promise<Response>;
}) {
  return async (
    job: DispatchJob,
  ): Promise<{ stream: Readable; bytes: number; release: () => void }> => {
    const fail = () => new Error('Saved speech source is unavailable');
    let payload: unknown;
    try {
      payload = JSON.parse(job.payloadJson ?? 'null');
    } catch {
      throw fail();
    }
    if (
      job.jobType !== 'speech.transcribe' ||
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload)
    )
      throw fail();
    const binding = (payload as Record<string, unknown>).folderSource;
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) throw fail();
    const value = binding as Record<string, unknown>;
    const projectId = value.projectId;
    const request = parseSavedOriginalRequest({ assetId: value.assetId, revision: value.revision });
    if (
      typeof projectId !== 'string' ||
      projectId.length < 1 ||
      projectId.length > 256 ||
      request === undefined ||
      request.assetId !== job.refId ||
      typeof value.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.sha256) ||
      typeof value.bytes !== 'number' ||
      !Number.isSafeInteger(value.bytes) ||
      value.bytes < 1
    )
      throw fail();
    const opened = await control.openSavedOriginal(projectId, request).catch(() => undefined);
    if (!opened || typeof opened !== 'object' || Array.isArray(opened)) throw fail();
    const original = opened as Record<string, unknown>;
    if (typeof original.token !== 'string' || !SAVED_ORIGINAL_TOKEN.test(original.token))
      throw fail();
    const token = original.token;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        void control.releaseSavedOriginal(projectId, token).catch(() => undefined);
      }
    };
    try {
      if (
        original.kind !== 'opened' ||
        original.projectId !== projectId ||
        original.assetId !== request.assetId ||
        original.revision !== request.revision ||
        original.sha256 !== value.sha256 ||
        original.bytes !== value.bytes ||
        typeof original.mimeType !== 'string' ||
        !/^(audio|video)\/[a-z0-9.+-]+$/u.test(original.mimeType)
      )
        throw fail();
      const response = await control.serveSavedOriginal(
        new Request('joy-media-app://renderer/_joy-saved-folder-original/' + token),
      );
      if (
        !response.ok ||
        response.body === null ||
        response.headers.get('content-length') !== String(value.bytes)
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw fail();
      }
      return {
        stream: Readable.fromWeb(response.body as unknown as NodeReadableStream),
        bytes: value.bytes,
        release,
      };
    } catch {
      release();
      throw fail();
    }
  };
}
