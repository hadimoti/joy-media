import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createWriteStream } from 'node:fs';
import { link, lstat, mkdir, open, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { Readable, Transform } from 'node:stream';
import { basename, dirname, join, resolve } from 'node:path';
import type { DerivativeReceipt, DispatchJob } from './job-dispatch.js';
import { isUnresolvedImportAssetId } from '@joy-media/project-schema';
import {
  BUILTIN_SPEECH_OUTPUT_REF_ID,
  JobProtocolError,
  type JobOrchestrator,
} from './job-orchestrator.js';
import {
  AI_JOB_CANCELLED,
  parseSpeechTranscript,
  parseSpeechTranscribeV1,
} from '@joy-media/job-protocol';
import { MAX_LOCAL_ORIGINAL_BYTES } from '../main/local-originals.js';

/**
 * Loopback HTTP API that the local Worker process speaks to. It implements the same
 * `/v1/workers/:workerId/...` endpoints the Worker's control-plane client already uses, so the
 * Worker runs unchanged. It binds only to 127.0.0.1 on a random port and every request needs the
 * per-run bearer token, which is handed to the Worker through its environment, never its argv.
 */

const MAX_JSON_BYTES = 64 * 1024;
/** Largest AI request a Worker may send (PLAN-v4 §6b). */
export const MAX_AI_REQUEST_BYTES = 1024 * 1024;
/** Largest reply the Worker route returns, with its JSON envelope counted (PLAN-v4 §6b). */
export const MAX_AI_RESPONSE_BYTES = 4 * 1024 * 1024;
/** The finished export comes back through this route, so it gets the same ceiling as an original. */
const MAX_DERIVATIVE_BYTES = MAX_LOCAL_ORIGINAL_BYTES;
const MAX_SPEECH_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const MAX_SPEECH_WAV_BYTES = 32 * 1024 * 1024;
/**
 * Largest source served over the loopback route. It is the registration limit, so every original
 * that registers can render. The source is read into memory on both sides, so a large file is a
 * real load on the desktop process. Streaming is the follow-up.
 */
export const MAX_LOCAL_SOURCE_BYTES = MAX_LOCAL_ORIGINAL_BYTES;
const MAX_CAPABILITIES = 64;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const CAPABILITY_PATTERN = /^[a-z0-9._-]{1,64}$/;
const WORKER_RUN_NONCE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DERIVATIVE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'video/mp4': 'mp4',
  // A tracked video mask: VP9 with alpha.
  'video/webm': 'webm',
  'application/json': 'json',
  'audio/wav': 'wav',
};

export interface LocalJobApiOptions {
  readonly orchestrator: JobOrchestrator;
  /** Nonce of the currently supervised child; stale hellos cannot replace its capabilities. */
  readonly currentWorkerRunNonce?: () => string | undefined;
  readonly onCurrentWorkerHello?: () => void;
  /** Where accepted derivatives are written. Created on first use. */
  readonly derivativeDirectory: string;
  /** Size in bytes of a registered local file, checked before any read. */
  readonly sourceSize: (refId: string) => Promise<number>;
  /**
   * Opens a registered local file as a stream, so the bytes go to the Worker as they are read and
   * the whole file is never held in memory. The main process resolves the path, never the Worker.
   */
  readonly openSource: (refId: string) => Readable;
  /** Opens only a main-admitted, job-bound folder original. */
  readonly openFolderSpeechSource?: (
    job: DispatchJob,
  ) => Promise<{ readonly stream: Readable; readonly bytes: number; readonly release: () => void }>;
  readonly maxSourceBytes?: number;
  readonly onWarning?: (message: string) => void;
  /**
   * Runs one AI request for a job the Worker holds. The main process supplies it; the profile comes
   * from the job, never from the Worker (PLAN-v4 §6b). Absent means the route answers 404.
   */
  readonly completeAi?: (request: LocalAiRequest) => Promise<LocalAiResult>;
  /** Fixed token for tests. Production always uses a fresh random token per app run. */
  readonly token?: string;
}

export interface LocalAiRequest {
  readonly workerId: string;
  readonly jobId: string;
  readonly profileId: string;
  readonly body: Readonly<Record<string, unknown>>;
  /** Ends the provider call when the Worker has gone (PLAN-v4 §6b). */
  readonly signal?: AbortSignal | undefined;
}

export type LocalAiResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly status: number; readonly message: string };

export interface LocalJobApi {
  readonly url: string;
  /** Environment the supervisor gives the Worker. The token never goes in argv. */
  readonly workerEnv: Readonly<Record<string, string>>;
  close(options?: { force?: boolean }): Promise<void>;
}

export async function startLocalJobApi(options: LocalJobApiOptions): Promise<LocalJobApi> {
  const token = options.token ?? randomBytes(32).toString('base64url');
  const tokenBuffer = Buffer.from(token);
  const warn = options.onWarning ?? (() => undefined);
  const { orchestrator } = options;
  orchestrator.configureDerivativeCleanup(options.derivativeDirectory, options.onWarning);

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof JobProtocolError) {
        sendError(response, error.status, error.message);
        return;
      }
      warn(
        `local job API request failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      sendError(response, 500, 'internal error');
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!isAuthorized(request.headers.authorization, tokenBuffer)) {
      sendError(response, 401, 'unauthorized');
      return;
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const route = /^\/v1\/workers\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (route === null) {
      sendError(response, 404, 'not found');
      return;
    }
    const workerId = decodeId(route[1]);
    const rest = route[2] ?? '';
    const method = request.method ?? 'GET';

    if (rest === 'hello' && method === 'POST') {
      const body = await readJson(request);
      const capabilities = body.capabilities;
      if (
        !Array.isArray(capabilities) ||
        capabilities.length > MAX_CAPABILITIES ||
        !capabilities.every((item) => typeof item === 'string' && CAPABILITY_PATTERN.test(item))
      )
        throw new JobProtocolError(422, 'invalid capabilities');
      const runNonce = body.runNonce;
      if (
        runNonce !== undefined &&
        (typeof runNonce !== 'string' || !WORKER_RUN_NONCE_PATTERN.test(runNonce))
      )
        throw new JobProtocolError(422, 'invalid run nonce');
      const currentNonce = options.currentWorkerRunNonce?.();
      orchestrator.hello(
        workerId,
        capabilities as string[],
        runNonce as string | undefined,
        currentNonce,
      );
      if (currentNonce !== undefined && runNonce === currentNonce) {
        try {
          options.onCurrentWorkerHello?.();
        } catch {
          /* Diagnostics cannot disrupt the API. */
        }
      }
      sendData(response, null);
      return;
    }
    if (rest === 'leases' && method === 'POST') {
      const body = await readJson(request);
      const durationMs = typeof body.durationMs === 'number' ? body.durationMs : undefined;
      const leased = orchestrator.lease(workerId, durationMs);
      sendData(
        response,
        leased === undefined
          ? null
          : {
              id: leased.id,
              projectId: 'local',
              type: leased.jobType,
              assetId: leased.refId,
              leaseToken: leased.leaseToken,
              ...(leased.payload === undefined ? {} : { payload: leased.payload }),
            },
      );
      return;
    }
    if (rest === 'preview/next' && method === 'POST') {
      // GPU preview is not part of the local job route; the Worker treats null as "nothing queued".
      sendData(response, null);
      return;
    }
    if (rest === 'ai/complete' && method === 'POST') {
      await completeAi(request, response, workerId);
      return;
    }
    const jobRoute = /^jobs\/([^/]+)\/(heartbeat|complete|fail|source|derivative)$/.exec(rest);
    if (jobRoute === null) {
      sendError(response, 404, 'not found');
      return;
    }
    const jobId = decodeId(jobRoute[1]);
    const action = jobRoute[2];

    if (action === 'source' && method === 'GET') {
      const leaseToken = headerValue(request, 'x-joy-lease-token');
      const job = orchestrator.assertLeaseHolder(workerId, jobId, leaseToken);
      // Jobs carry a source ID with no project scope. An unresolved import may
      // use this ID in a document but can never borrow a shared original.
      if (isUnresolvedImportAssetId(job.refId))
        throw new JobProtocolError(409, 'source is unavailable');
      if (job.jobType === 'speech.synthesize' && job.refId === BUILTIN_SPEECH_OUTPUT_REF_ID)
        throw new JobProtocolError(409, 'built-in speech output does not have a source file');
      const limit = options.maxSourceBytes ?? MAX_LOCAL_SOURCE_BYTES;
      const speechSource = job.jobType.startsWith('speech.');
      const assertSpeechLease = () => {
        const current = orchestrator.assertLeaseHolder(workerId, jobId, leaseToken);
        if (current.cancelRequested)
          throw new JobProtocolError(409, 'the speech job was cancelled');
      };
      const pipeSpeechSource = (source: Readable, sourceBytes: number) => {
        assertSpeechLease();
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': sourceBytes,
          'cache-control': 'no-store',
        });
        const guard = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            try {
              assertSpeechLease();
              callback(null, chunk);
            } catch (error) {
              callback(error as Error);
            }
          },
        });
        source.on('error', () => {
          guard.destroy();
          response.destroy();
        });
        guard.on('error', () => {
          source.destroy();
          response.destroy();
        });
        response.on('close', () => {
          source.destroy();
          guard.destroy();
        });
        source.pipe(guard).pipe(response);
      };
      let payload: unknown;
      try {
        payload = job.payloadJson === undefined ? undefined : JSON.parse(job.payloadJson);
      } catch {
        payload = undefined;
      }
      const hasFolderSource = isRecord(payload) && payload.folderSource !== undefined;
      if (hasFolderSource) {
        if (job.jobType !== 'speech.transcribe' || options.openFolderSpeechSource === undefined)
          throw new JobProtocolError(409, 'source is unavailable');
        assertSpeechLease();
        const opened = await options.openFolderSpeechSource(job);
        let released = false;
        const release = () => {
          if (!released) {
            released = true;
            opened.release();
          }
        };
        try {
          assertSpeechLease();
          if (response.destroyed) throw new JobProtocolError(409, 'source request closed');
          if (!Number.isSafeInteger(opened.bytes) || opened.bytes < 1 || opened.bytes > limit)
            throw new JobProtocolError(409, 'source is unavailable');
          opened.stream.once('close', release);
          opened.stream.once('end', release);
          opened.stream.once('error', release);
          response.once('close', () => {
            opened.stream.destroy();
            release();
          });
          pipeSpeechSource(opened.stream, opened.bytes);
        } catch (error) {
          opened.stream.destroy();
          release();
          throw error;
        }
        return;
      }
      const size = await options.sourceSize(job.refId);
      if (size > limit)
        throw new JobProtocolError(413, 'source is larger than the local route allows');
      if (job.jobType === 'speech.synthesize' && job.refId.startsWith('joylib-')) {
        const match = /^joylib-([a-f0-9]{64})$/u.exec(job.refId);
        if (
          match === null ||
          !Number.isSafeInteger(size) ||
          size < 1 ||
          size > MAX_SPEECH_WAV_BYTES
        )
          throw new JobProtocolError(409, 'speech reference is invalid');
        const hash = createHash('sha256');
        const chunks: Buffer[] = [];
        let read = 0;
        try {
          for await (const chunk of options.openSource(job.refId)) {
            // Own the checked bytes: a stream may reuse or mutate its source buffer.
            const bytes = Buffer.from(chunk as Uint8Array);
            read += bytes.length;
            if (read > size) throw new Error('source is larger than its registration');
            hash.update(bytes);
            chunks.push(bytes);
          }
        } catch {
          throw new JobProtocolError(409, 'speech reference is unavailable or changed');
        }
        if (read !== size || hash.digest('hex') !== match[1])
          throw new JobProtocolError(409, 'speech reference is unavailable or changed');
        // The generator exposes only the owned, preverified snapshot in bounded pieces.
        // Stream backpressure limits already-authorized bytes queued ahead of the client.
        const verified = Buffer.concat(chunks, read);
        const source = Readable.from(
          (function* () {
            const chunkBytes = 64 * 1024;
            for (let offset = 0; offset < verified.length; offset += chunkBytes)
              yield verified.subarray(offset, Math.min(offset + chunkBytes, verified.length));
          })(),
        );
        pipeSpeechSource(source, read);
        return;
      }
      if (speechSource) assertSpeechLease();
      const source = options.openSource(job.refId);
      if (speechSource) {
        pipeSpeechSource(source, size);
      } else {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': size,
          'cache-control': 'no-store',
        });
        source.on('error', () => response.destroy());
        source.pipe(response);
      }
      return;
    }
    if (action === 'derivative' && method === 'POST') {
      await acceptDerivative(request, response, workerId, jobId);
      return;
    }
    if (method !== 'POST') {
      sendError(response, 404, 'not found');
      return;
    }
    const body = await readJson(request);
    const leaseToken = typeof body.leaseToken === 'string' ? body.leaseToken : '';
    if (action === 'heartbeat') {
      const progress = typeof body.progress === 'number' ? body.progress : 0;
      sendData(response, orchestrator.heartbeat(workerId, jobId, leaseToken, progress));
      return;
    }
    if (action === 'complete') {
      const result = isRecord(body.result) ? body.result : undefined;
      if (result === undefined || typeof result.kind !== 'string')
        throw new JobProtocolError(422, 'invalid result');
      const completing = orchestrator.get(jobId);
      if (completing?.jobType === 'speech.transcribe') {
        orchestrator.assertLeaseHolder(workerId, jobId, leaseToken);
        const derivative = completing.derivative;
        if (derivative === undefined || derivative.mimeType !== 'application/json')
          throw new JobProtocolError(422, 'transcription JSON derivative is missing');
        let jobPayload: unknown;
        try {
          jobPayload = JSON.parse(completing.payloadJson ?? 'null');
        } catch {
          throw new JobProtocolError(422, 'transcription request payload is invalid');
        }
        const requestPayload = parseSpeechTranscribeV1(jobPayload);
        if (requestPayload === undefined)
          throw new JobProtocolError(422, 'transcription request payload is invalid');
        let decoded: unknown;
        try {
          decoded = JSON.parse((await readFile(derivative.path)).toString('utf8')) as unknown;
        } catch {
          throw new JobProtocolError(422, 'transcription JSON derivative is invalid');
        }
        // Optional legacy transcripts remain valid, but a claimed receipt must belong to
        // this exact leased job and source reference. This does not verify original bytes.
        if (isRecord(decoded) && decoded.sourceInput !== undefined) {
          const source = decoded.sourceInput;
          if (
            !isRecord(source) ||
            source.version !== 1 ||
            source.jobId !== jobId ||
            source.assetId !== completing.refId ||
            typeof source.sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/u.test(source.sha256) ||
            !Number.isSafeInteger(source.bytes) ||
            (source.bytes as number) < 1
          ) {
            throw new JobProtocolError(422, 'transcription source receipt does not match its job');
          }
        }
        const binding = isRecord(jobPayload) ? jobPayload.folderSource : undefined;
        if (binding !== undefined) {
          if (
            !isRecord(binding) ||
            !isRecord(decoded) ||
            !isRecord(decoded.sourceInput) ||
            binding.sha256 !== decoded.sourceInput.sha256 ||
            binding.bytes !== decoded.sourceInput.bytes
          )
            throw new JobProtocolError(
              422,
              'transcription source receipt is missing or does not match its original',
            );
        }
        const transcript = parseSpeechTranscript(decoded);
        if (
          transcript === undefined ||
          transcript.language !== requestPayload.language ||
          transcript.provenance.modelId !== requestPayload.modelId
        ) {
          throw new JobProtocolError(422, 'transcription JSON does not match its request');
        }
      }
      // The Worker's receipt carries the derivative type nested as descriptor.mimeType; accept that real shape
      // (and a top-level mimeType). Reading only the top-level field made every real speech job fail here.
      const descriptor = isRecord(result.descriptor) ? result.descriptor : undefined;
      const topLevelMimeType = typeof result.mimeType === 'string' ? result.mimeType : undefined;
      const nestedMimeType =
        typeof descriptor?.mimeType === 'string' ? descriptor.mimeType : undefined;
      // Two different types in one receipt is a malformed or forged receipt: refuse it instead of picking one.
      if (
        topLevelMimeType !== undefined &&
        nestedMimeType !== undefined &&
        topLevelMimeType !== nestedMimeType
      ) {
        throw new JobProtocolError(422, 'receipt reports conflicting derivative types');
      }
      const reportedMimeType = topLevelMimeType ?? nestedMimeType;
      orchestrator.complete(workerId, jobId, leaseToken, {
        kind: result.kind,
        ...(typeof result.sha256 === 'string' ? { sha256: result.sha256 } : {}),
        ...(typeof result.bytes === 'number' ? { bytes: result.bytes } : {}),
        ...(reportedMimeType === undefined ? {} : { mimeType: reportedMimeType }),
        ...(result.speech === undefined ? {} : { speech: result.speech }),
        resultJson: JSON.stringify(result),
      });
      sendData(response, null);
      return;
    }
    if (action === 'fail') {
      const error = typeof body.error === 'string' ? body.error : 'unknown Worker failure';
      orchestrator.fail(workerId, jobId, leaseToken, error);
      sendData(response, null);
      return;
    }
    sendError(response, 404, 'not found');
  }

  /**
   * The Worker asks for one AI completion on a job it holds. The job must be leased to this Worker
   * and running, and it must carry a profile that the main process attached at dispatch.
   */
  async function completeAi(
    request: IncomingMessage,
    response: ServerResponse,
    workerId: string,
  ): Promise<void> {
    const complete = options.completeAi;
    if (complete === undefined) throw new JobProtocolError(404, 'not found');
    const body = await readJson(request, MAX_AI_REQUEST_BYTES, 413);
    const jobId = typeof body.jobId === 'string' ? body.jobId : '';
    if (!ID_PATTERN.test(jobId)) throw new JobProtocolError(422, 'invalid job id');
    const leaseToken = typeof body.leaseToken === 'string' ? body.leaseToken : '';
    const job = orchestrator.get(jobId);
    if (job === undefined) throw new JobProtocolError(404, 'unknown job');
    if (job.workerId !== workerId) {
      throw new JobProtocolError(403, 'the job is not leased to this Worker');
    }
    // The lease token, the running status and the expiry are checked exactly as the other job
    // routes check them. A stale or cancelled lease is refused here too (PLAN-v4 §6b item 2).
    orchestrator.assertLeaseHolder(workerId, jobId, leaseToken);
    if (job.profileId === undefined) throw new JobProtocolError(409, 'the job has no AI profile');
    // Register the controller BEFORE checking cancelRequested so no cancel can slip between
    // check and registration (6A-05). trackAiCompletion aborts immediately if already cancelled.
    const active = new AbortController();
    const onClose = (): void => {
      if (!response.writableFinished) active.abort();
    };
    if (response.destroyed) return;
    response.once('close', onClose);
    const dispose = orchestrator.trackAiCompletion(jobId, active);
    if (active.signal.aborted) {
      dispose();
      response.removeListener('close', onClose);
      sendError(response, 409, 'the job was cancelled', AI_JOB_CANCELLED);
      return;
    }
    let result: LocalAiResult;
    try {
      result = await complete({
        workerId,
        jobId,
        profileId: job.profileId,
        body: { messages: body.messages, ...samplingParams(body.params) },
        signal: active.signal,
      });
    } catch (error) {
      if (!active.signal.aborted) throw error;
      if (!response.destroyed) sendError(response, 409, 'the job was cancelled', AI_JOB_CANCELLED);
      return;
    } finally {
      dispose();
      response.removeListener('close', onClose);
    }
    if (response.destroyed) return;
    if (active.signal.aborted) {
      sendError(response, 409, 'the job was cancelled', AI_JOB_CANCELLED);
      return;
    }
    if (!result.ok) {
      if (result.status === 409) {
        sendError(response, 409, result.message, AI_JOB_CANCELLED);
        return;
      }
      sendError(response, result.status, result.message);
      return;
    }
    // JSON escaping can grow a reply well past its text length, so the envelope is counted.
    if (
      Buffer.byteLength(JSON.stringify({ data: { text: result.text } })) > MAX_AI_RESPONSE_BYTES
    ) {
      throw new JobProtocolError(502, 'the reply is too large');
    }
    sendData(response, { text: result.text });
  }

  async function verifyAcceptedDerivative(
    jobId: string,
    receipt: DerivativeReceipt,
    extension: string,
  ): Promise<boolean> {
    const prefix = `${jobId}-${receipt.sha256.slice(0, 16)}`;
    const name = basename(receipt.path);
    const suffix = name.slice(prefix.length);
    if (
      resolve(dirname(receipt.path)) !== resolve(options.derivativeDirectory) ||
      !name.startsWith(prefix) ||
      (suffix !== `.${extension}` && !new RegExp(`^-[a-f0-9]{24}\\.${extension}$`).test(suffix))
    )
      return false;
    try {
      const before = await lstat(receipt.path);
      if (!before.isFile() || before.isSymbolicLink() || before.size !== receipt.bytes)
        return false;
      const handle = await open(receipt.path, 'r');
      try {
        const opened = await handle.stat();
        if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== receipt.bytes)
          return false;
        const hash = createHash('sha256');
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
        const after = await lstat(receipt.path);
        return (
          after.isFile() &&
          !after.isSymbolicLink() &&
          after.dev === opened.dev &&
          after.ino === opened.ino &&
          after.size === receipt.bytes &&
          hash.digest('hex') === receipt.sha256
        );
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      return false;
    }
  }

  function sameDerivative(left: DerivativeReceipt | undefined, right: DerivativeReceipt): boolean {
    return (
      left !== undefined &&
      left.sha256 === right.sha256 &&
      left.bytes === right.bytes &&
      left.mimeType === right.mimeType &&
      left.path === right.path
    );
  }

  async function acceptDerivative(
    request: IncomingMessage,
    response: ServerResponse,
    workerId: string,
    jobId: string,
  ): Promise<void> {
    const leaseToken = headerValue(request, 'x-joy-lease-token');
    const job = orchestrator.assertLeaseHolder(workerId, jobId, leaseToken);
    if (job.jobType.startsWith('speech.') && job.cancelRequested)
      throw new JobProtocolError(409, 'the speech job was cancelled');
    const mimeType = (request.headers['content-type'] ?? '').split(';')[0]?.trim() ?? '';
    const extension = DERIVATIVE_EXTENSIONS[mimeType];
    if (extension === undefined) throw new JobProtocolError(422, 'unsupported derivative type');
    let maxBytes = MAX_DERIVATIVE_BYTES;
    if (job.jobType === 'speech.transcribe') {
      if (mimeType !== 'application/json')
        throw new JobProtocolError(422, 'transcription requires application/json');
      maxBytes = MAX_SPEECH_TRANSCRIPT_BYTES;
    } else if (job.jobType === 'speech.synthesize') {
      if (mimeType !== 'audio/wav') throw new JobProtocolError(422, 'synthesis requires audio/wav');
      maxBytes = MAX_SPEECH_WAV_BYTES;
    } else if (mimeType === 'application/json' || mimeType === 'audio/wav') {
      throw new JobProtocolError(422, 'speech derivative MIME type is not valid for this job');
    }
    const expectedSha = headerValue(request, 'x-joy-sha256');
    const expectedBytes = Number(headerValue(request, 'x-joy-bytes'));
    await mkdir(options.derivativeDirectory, { recursive: true });
    // The body is written to a file as it arrives, so a long export is never held in memory.
    const temporary = join(
      options.derivativeDirectory,
      `${jobId}-${randomBytes(6).toString('hex')}.tmp`,
    );
    const speechDerivative =
      job.jobType === 'speech.transcribe' || job.jobType === 'speech.synthesize';
    const received = await receiveDerivative(
      request,
      temporary,
      maxBytes,
      speechDerivative ? 413 : 422,
    );
    if (received.bytes < 1 || received.bytes !== expectedBytes || received.sha256 !== expectedSha) {
      await rm(temporary, { force: true });
      throw new JobProtocolError(422, 'derivative bytes do not match their digest');
    }
    const { sha256 } = received;
    // Each upload owns a unique destination; failure cleanup must never unlink a previous receipt.
    const path = join(
      options.derivativeDirectory,
      `${jobId}-${sha256.slice(0, 16)}-${randomBytes(12).toString('hex')}.${extension}`,
    );
    let published = false;
    try {
      // A hard link fails if the destination exists instead of replacing another upload's file.
      await link(temporary, path);
      published = true;
      await rm(temporary, { force: true });
      const current = orchestrator.assertLeaseHolder(workerId, jobId, leaseToken);
      if (current.jobType.startsWith('speech.') && current.cancelRequested)
        throw new JobProtocolError(409, 'the speech job was cancelled');
      const accepted = current.derivative;
      if (accepted !== undefined) {
        if (
          accepted.sha256 !== sha256 ||
          accepted.bytes !== received.bytes ||
          accepted.mimeType !== mimeType ||
          !(await verifyAcceptedDerivative(jobId, accepted, extension))
        )
          throw new JobProtocolError(409, 'a different or invalid derivative is already accepted');
        const checked = orchestrator.assertLeaseHolder(workerId, jobId, leaseToken);
        if (
          (checked.jobType.startsWith('speech.') && checked.cancelRequested) ||
          !sameDerivative(checked.derivative, accepted)
        )
          throw new JobProtocolError(409, 'the accepted derivative or lease changed');
        // Only this attempt's unpublished receipt is removed; the accepted file stays untouched.
        await rm(path);
        published = false;
        const latest = orchestrator.assertLeaseHolder(workerId, jobId, leaseToken);
        if (
          (latest.jobType.startsWith('speech.') && latest.cancelRequested) ||
          !sameDerivative(latest.derivative, accepted)
        )
          throw new JobProtocolError(409, 'the accepted derivative or lease changed');
      } else {
        // The check and receipt update are synchronous, so concurrent uploads cannot both win.
        orchestrator.recordDerivative(workerId, jobId, leaseToken, {
          sha256,
          bytes: received.bytes,
          mimeType,
          path,
        });
      }
    } catch (error) {
      await rm(temporary, { force: true });
      if (published) await rm(path, { force: true });
      throw error;
    }
    sendData(response, null);
  }

  const url = await listenForWorkerFetch(server);

  // Expired leases are swept on a timer so a Worker that died mid-job never leaves a job "running".
  const sweeper = setInterval(() => {
    try {
      orchestrator.expireLeases();
    } catch (error) {
      warn(`lease sweep failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }, 1_000);
  sweeper.unref();

  let closePromise: Promise<void> | undefined;
  return {
    url,
    workerEnv: {
      JOY_MEDIA_API_URL: url,
      JOY_MEDIA_WORKER_LOCAL_TOKEN: token,
    },
    close: (closeOptions) => {
      if (!closePromise) {
        clearInterval(sweeper);
        closePromise = new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
      if (closeOptions?.force) server.closeAllConnections();
      return closePromise;
    },
  };
}

// Fetch Standard §2.9. A host's dynamic port range can include blocked ports.
const FETCH_BLOCKED_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

async function listenForWorkerFetch(server: Server): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (address && typeof address !== 'string' && !FETCH_BLOCKED_PORTS.has(address.port)) {
      return `http://127.0.0.1:${address.port}`;
    }

    // Close the rejected listener before rebinding and before handing anything to the worker.
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    server.closeAllConnections();
    await closed;
    if (!address || typeof address === 'string') {
      throw new Error('local job API did not bind to a TCP port');
    }
  }
  throw new Error('local job API could not bind to a port allowed by Fetch');
}

function isAuthorized(header: string | undefined, expected: Buffer): boolean {
  if (header === undefined || !header.startsWith('Bearer ')) return false;
  const presented = Buffer.from(header.slice('Bearer '.length));
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function decodeId(raw: string | undefined): string {
  const value = decodeURIComponent(raw ?? '');
  if (!ID_PATTERN.test(value)) throw new JobProtocolError(422, 'invalid identifier');
  return value;
}

function headerValue(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  return typeof value === 'string' ? value : '';
}

/**
 * Writes a derivative body to `path` as it arrives, hashing it on the way, so the whole file never
 * sits in memory. The caller checks the length and digest, and removes the file if they differ.
 */
async function receiveDerivative(
  request: IncomingMessage,
  path: string,
  maxBytes = MAX_DERIVATIVE_BYTES,
  tooLargeStatus: 413 | 422 = 422,
): Promise<{ readonly sha256: string; readonly bytes: number }> {
  const hash = createHash('sha256');
  const file = createWriteStream(path, { mode: 0o600, flags: 'wx' });
  let total = 0;
  let owned = false;
  try {
    await once(file, 'open');
    owned = true;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buffer.length;
      if (total > maxBytes) throw new JobProtocolError(tooLargeStatus, 'payload is too large');
      hash.update(buffer);
      if (!file.write(buffer)) await once(file, 'drain');
    }
    file.end();
    await once(file, 'finish');
  } catch (error) {
    file.destroy();
    if (owned) {
      if (!file.closed) await once(file, 'close').catch(() => undefined);
      await rm(path, { force: true }).catch(() => undefined);
    }
    throw error;
  }
  return { sha256: hash.digest('hex'), bytes: total };
}

async function readBytes(
  request: IncomingMessage,
  limit: number,
  tooLargeStatus: 413 | 422 = 422,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > limit) throw new JobProtocolError(tooLargeStatus, 'payload is too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(
  request: IncomingMessage,
  limit = MAX_JSON_BYTES,
  tooLargeStatus: 413 | 422 = 422,
): Promise<Record<string, unknown>> {
  const text = (await readBytes(request, limit, tooLargeStatus)).toString('utf8');
  if (text.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new JobProtocolError(422, 'body is not JSON');
  }
  if (!isRecord(parsed)) throw new JobProtocolError(422, 'body must be a JSON object');
  return parsed;
}

/** The sampling fields a Worker may set, and nothing else. */
function samplingParams(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const picked: Record<string, unknown> = {};
  for (const key of ['temperature', 'max_tokens', 'tools', 'tool_choice']) {
    if (value[key] !== undefined) picked[key] = value[key];
  }
  return picked;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The Worker client reads `data` from every JSON envelope, so responses use that shape. */
function sendData(response: ServerResponse, data: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ data }));
}

function sendError(response: ServerResponse, status: number, message: string, code?: string): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ error: { message, ...(code === undefined ? {} : { code }) } }));
}
