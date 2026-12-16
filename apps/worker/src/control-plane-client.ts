import { createReadStream, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DeviceIdentity } from './runtime.js';
import { AI_JOB_CANCELLED } from '@joy-media/job-protocol';
import { WorkerAiCancelledError } from './local-ai.js';
import type {
  GpuPreviewFrameRequest,
  GpuPreviewFrameResponse,
  SpeechSynthesisTiming,
} from '@joy-media/job-protocol';

export interface WorkerSessionStore {
  loadWorkerSession(): string | undefined;
  clearWorkerSession(): void;
}

/** A finished derivative that is sent from its file, so it is never held in memory whole. */
export interface DerivativeFile {
  readonly path: string;
  readonly bytes: number;
}

export interface LeasedJob {
  readonly id: string;
  readonly projectId: string;
  readonly type: string;
  readonly assetId?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly leaseToken: string;
}
export interface WorkerJobResult {
  readonly kind:
    | 'asset.thumbnail'
    | 'fixture.thumbnail'
    | 'render.export'
    | 'image.comfy'
    | 'upscale.image'
    | 'upscale.video'
    | 'audio.ml-denoise'
    | 'mask.image'
    | 'mask.video'
    | 'text'
    | 'image'
    | 'media.qc'
    | 'speech.transcribe'
    | 'speech.synthesize'
    | 'scene.reconstructFromImage';
  readonly mode?: 'alpha-logo' | 'product-turntable' | 'rigged-humanoid';
  readonly speech?: SpeechSynthesisTiming;
  readonly assetId?: string;
  /** The QC report of a `media.qc` job (ADR-0045). It travels in the result, not as a derivative file. */
  readonly report?: unknown;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly localRef?: string;
  readonly descriptor?: {
    readonly mimeType: string;
    readonly width?: number;
    readonly height?: number;
    readonly durationUs?: number;
  };
  readonly provider?: string;
  readonly text?: string;
  readonly model?: string;
  readonly modelId?: string;
  readonly modelVersion?: string;
}

export interface WorkerControlPlaneClientOptions {
  readonly apiUrl: string;
  readonly identity: DeviceIdentity;
  readonly sessionStore: WorkerSessionStore;
  readonly fetch?: typeof fetch;
  /** Maximum time a control-plane HTTP request may remain in flight. */
  readonly requestTimeoutMs?: number;
  /** Optional desktop-owned binding for capability hello; absent on older standalone workers. */
  readonly runNonce?: string;
}

/**
 * Signals that the Worker's session token was refused. The daemon must stop, so
 * the desktop app's supervisor can start it again with a fresh token instead of
 * polling forever with a rejected one.
 */
export class WorkerSessionExpiredError extends Error {
  constructor() {
    super('Worker session expired or was revoked');
    this.name = 'WorkerSessionExpiredError';
  }
}

/**
 * A refused control-plane request. The local job API answers with a short fixed reason ({error:{message}}), for
 * example "synthesis requires audio/wav"; keep it (single line, bounded) so a failure says why, not just the status.
 */
/**
 * Plain words only: no backslashes, drive letters, URLs, quotes or long token-like runs. A single slash is allowed
 * (media types such as "audio/wav"); two or more look like a path and are dropped.
 */
const SAFE_SERVER_REASON = /^[A-Za-z0-9 ,.()/-]{1,160}$/u;
const looksLikePath = (text: string): boolean => (text.match(/\//gu)?.length ?? 0) > 1;

export function requestFailure(response: {
  readonly status: number;
  readonly body: unknown;
}): Error {
  let reason = '';
  const body = response.body;
  if (
    response.status === 409 &&
    isRecord(body) &&
    isRecord(body.error) &&
    body.error.code === AI_JOB_CANCELLED
  )
    return new WorkerAiCancelledError();
  if (typeof body === 'object' && body !== null) {
    const error = (body as { readonly error?: unknown }).error;
    const message =
      typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null
          ? (error as { readonly message?: unknown }).message
          : undefined;
    if (typeof message === 'string') {
      const normalized = message.replace(/\s+/gu, ' ').trim();
      // The local job API sends short fixed reasons. Anything else (a proxy page, a path, a credential-looking
      // string) is dropped, so the error never carries text we did not write.
      if (
        SAFE_SERVER_REASON.test(normalized) &&
        !looksLikePath(normalized) &&
        !/[A-Za-z0-9]{32,}/u.test(normalized)
      ) {
        reason = `: ${normalized}`;
      }
    }
  }
  return new Error(`Worker control-plane request failed (${response.status})${reason}`);
}

/** A bounded request protects the daemon from hanging sockets and proxies. */
export class WorkerRequestTimeoutError extends Error {
  constructor(
    readonly url: string,
    readonly timeoutMs: number,
  ) {
    super(`Worker request timed out after ${timeoutMs}ms: ${url}`);
    this.name = 'WorkerRequestTimeoutError';
  }
}

/**
 * The desktop allows a chat reply 120 s (the broker's own limit). The Worker waits a little longer, so
 * the desktop's timeout is the one that is reported, and the provider call is not left running.
 */
const AI_COMPLETE_TIMEOUT_MS = 130_000;
/** Source and derivative transfers of a long export can take many minutes. */
const TRANSFER_TIMEOUT_MS = 30 * 60_000;

/** Outbound-only Worker client. It never holds a JOY user session or password. */
export class WorkerControlPlaneClient {
  readonly #fetch: typeof fetch;
  readonly #requestTimeoutMs: number;

  constructor(private readonly options: WorkerControlPlaneClientOptions) {
    this.#fetch = options.fetch ?? fetch;
    const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 120_000)
      throw new Error('Worker request timeout must be between 100ms and 120000ms');
    this.#requestTimeoutMs = Math.round(requestTimeoutMs);
  }

  async lease(durationMs = 30_000): Promise<LeasedJob | undefined> {
    const result = await this.authenticatedRequest(
      `/v1/workers/${encodeURIComponent(this.options.identity.workerId)}/leases`,
      { durationMs },
    );
    if (result === null) return undefined;
    const assetId =
      isRecord(result) && typeof result.assetId === 'string' ? result.assetId : undefined;
    const payload = isRecord(result) && isRecord(result.payload) ? result.payload : undefined;
    const leaseToken = requiredString(result, 'leaseToken');
    return {
      id: requiredString(result, 'id'),
      projectId: requiredString(result, 'projectId'),
      type: requiredString(result, 'type'),
      ...(assetId === undefined ? {} : { assetId }),
      ...(payload === undefined ? {} : { payload }),
      leaseToken,
    };
  }

  async hello(capabilities: readonly string[], assetIds: readonly string[]): Promise<void> {
    await this.authenticatedRequest(
      `/v1/workers/${encodeURIComponent(this.options.identity.workerId)}/hello`,
      {
        capabilities,
        assetIds,
        ...(this.options.runNonce === undefined ? {} : { runNonce: this.options.runNonce }),
      },
    );
  }

  async nextGpuPreview(): Promise<GpuPreviewFrameRequest | undefined> {
    const result = await this.authenticatedRequest(
      `/v1/workers/${encodeURIComponent(this.options.identity.workerId)}/preview/next`,
      {},
    );
    return result === null || result === undefined ? undefined : (result as GpuPreviewFrameRequest);
  }

  async completeGpuPreview(response: GpuPreviewFrameResponse): Promise<void> {
    await this.authenticatedRequest(
      `/v1/workers/${encodeURIComponent(this.options.identity.workerId)}/preview/frames/${encodeURIComponent(response.sessionId)}/${response.requestId}`,
      {
        protocolVersion: response.protocolVersion,
        sessionId: response.sessionId,
        requestId: response.requestId,
        renderer: response.renderer,
        quality: response.quality,
        width: response.width,
        height: response.height,
        bytesBase64: Buffer.from(response.bytes).toString('base64'),
      },
    );
  }

  async heartbeat(
    jobId: string,
    progress: number,
    leaseToken?: string,
  ): Promise<{ readonly cancelRequested: boolean }> {
    const result = await this.authenticatedRequest(
      `/v1/workers/${encodeURIComponent(this.options.identity.workerId)}/jobs/${encodeURIComponent(jobId)}/heartbeat`,
      { progress, leaseToken: leaseToken ?? '' },
    );
    if (!isRecord(result) || typeof result.cancelRequested !== 'boolean')
      throw new Error('Invalid Worker response: cancelRequested');
    return { cancelRequested: result.cancelRequested };
  }

  async complete(jobId: string, result: WorkerJobResult, leaseToken?: string): Promise<void> {
    await this.authenticatedRequest(
      `/v1/workers/${encodeURIComponent(this.options.identity.workerId)}/jobs/${encodeURIComponent(jobId)}/complete`,
      { result, leaseToken: leaseToken ?? '' },
    );
  }

  /** Streams the staged source into `destinationPath`, so the whole file is never held in memory. */
  async downloadJobAsset(
    jobId: string,
    leaseToken: string | undefined,
    destinationPath: string,
  ): Promise<void> {
    const sessionToken = this.options.sessionStore.loadWorkerSession();
    if (sessionToken === undefined) throw new Error('Worker is not paired');
    const response = await this.runTimedRequest(
      `${this.options.apiUrl.replace(/\/$/, '')}/v1/workers/${encodeURIComponent(this.options.identity.workerId)}/jobs/${encodeURIComponent(jobId)}/source`,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${sessionToken}`,
          accept: 'application/octet-stream',
          'x-joy-lease-token': leaseToken ?? '',
          'user-agent': process.env.JOY_MEDIA_WORKER_USER_AGENT?.trim() || 'JOY-Media-Worker/0.1',
        },
      },
      async (result) => {
        if (result.ok && result.body !== null)
          await pipeline(
            Readable.fromWeb(result.body as unknown as Parameters<typeof Readable.fromWeb>[0]),
            createWriteStream(destinationPath, { mode: 0o600 }),
          );
        return result;
      },
      TRANSFER_TIMEOUT_MS,
    );
    if (response.status === 401) {
      this.options.sessionStore.clearWorkerSession();
      throw new WorkerSessionExpiredError();
    }
    if (!response.ok) throw new Error(`Worker source download failed (${response.status})`);
  }

  async uploadDerivative(
    jobId: string,
    result: WorkerJobResult,
    body: Uint8Array | DerivativeFile,
    leaseToken?: string,
  ): Promise<void> {
    const sessionToken = this.options.sessionStore.loadWorkerSession();
    if (sessionToken === undefined) throw new Error('Worker is not paired');
    const headers: Record<string, string> = {
      authorization: `Bearer ${sessionToken}`,
      accept: 'application/json',
      'content-type': result.descriptor?.mimeType ?? 'application/octet-stream',
      'user-agent': process.env.JOY_MEDIA_WORKER_USER_AGENT?.trim() || 'JOY-Media-Worker/0.1',
      'x-joy-asset-id': result.assetId ?? jobId,
      'x-joy-sha256': result.sha256 ?? '',
      'x-joy-bytes': String(result.bytes ?? 0),
      'x-joy-derivative-kind':
        result.kind === 'asset.thumbnail'
          ? 'thumbnail'
          : result.kind === 'render.export'
            ? 'proxy'
            : result.kind === 'mask.image' || result.kind === 'mask.video'
              ? 'mask'
              : result.kind === 'upscale.image' || result.kind === 'upscale.video'
                ? 'upscale'
                : 'audio',
      'x-joy-lease-token': leaseToken ?? '',
    };
    if (result.descriptor?.width !== undefined)
      headers['x-joy-width'] = String(result.descriptor.width);
    if (result.descriptor?.height !== undefined)
      headers['x-joy-height'] = String(result.descriptor.height);
    if (result.descriptor?.durationUs !== undefined)
      headers['x-joy-duration-us'] = String(result.descriptor.durationUs);
    // A file is streamed from disk with its length announced; in-memory bytes are sent as before.
    const payload =
      body instanceof Uint8Array
        ? (body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer)
        : (Readable.toWeb(createReadStream(body.path)) as unknown as RequestInit['body']);
    if (!(body instanceof Uint8Array)) headers['content-length'] = String(body.bytes);
    const response = await this.runTimedRequest(
      `${this.options.apiUrl.replace(/\/$/, '')}/v1/workers/${encodeURIComponent(this.options.identity.workerId)}/jobs/${encodeURIComponent(jobId)}/derivative`,
      { method: 'POST', headers, body: payload, duplex: 'half' } as RequestInit,
      async (result) => result,
      TRANSFER_TIMEOUT_MS,
    );
    if (response.status === 401) {
      this.options.sessionStore.clearWorkerSession();
      throw new WorkerSessionExpiredError();
    }
    if (!response.ok) throw new Error(`Worker derivative upload failed (${response.status})`);
  }

  /**
   * One AI completion on a job this Worker holds (PLAN-v4 §6b). The desktop takes the profile from
   * the job and returns only the reply text, so this Worker never sees a key, a URL or a profile.
   */
  async completeAi(
    jobId: string,
    leaseToken: string,
    input: {
      readonly messages: readonly unknown[];
      readonly params?: Readonly<Record<string, unknown>>;
      readonly signal?: AbortSignal | undefined;
    },
    signal?: AbortSignal,
  ): Promise<string> {
    const effectiveSignal = signal ?? input.signal;
    if (effectiveSignal?.aborted) throw new WorkerAiCancelledError();
    let result: unknown;
    try {
      result = await this.authenticatedRequest(
        `/v1/workers/${encodeURIComponent(this.options.identity.workerId)}/ai/complete`,
        { jobId, leaseToken, messages: input.messages, params: input.params ?? {} },
        AI_COMPLETE_TIMEOUT_MS,
        effectiveSignal,
      );
    } catch (error) {
      if (effectiveSignal?.aborted) throw new WorkerAiCancelledError();
      throw error;
    }
    const text = isRecord(result) ? result['text'] : undefined;
    if (typeof text !== 'string') throw new Error('The desktop returned an unreadable AI reply');
    return text;
  }

  async fail(jobId: string, error: string, leaseToken?: string): Promise<void> {
    await this.authenticatedRequest(
      `/v1/workers/${encodeURIComponent(this.options.identity.workerId)}/jobs/${encodeURIComponent(jobId)}/fail`,
      { error, leaseToken: leaseToken ?? '' },
    );
  }

  private async authenticatedRequest(
    pathname: string,
    body: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const sessionToken = this.options.sessionStore.loadWorkerSession();
    if (sessionToken === undefined) throw new Error('Worker is not paired');
    const response = await this.fetchJson(pathname, body, sessionToken, timeoutMs, signal);
    if (response.status === 401) {
      this.options.sessionStore.clearWorkerSession();
      throw new WorkerSessionExpiredError();
    }
    if (!response.ok) throw requestFailure(response);
    return response.body;
  }

  private async request(
    pathname: string,
    body: Record<string, unknown>,
    throwOnFailure = true,
  ): Promise<unknown | undefined> {
    const response = await this.fetchJson(pathname, body);
    if (!response.ok) {
      if (!throwOnFailure && response.status === 403) return undefined;
      throw requestFailure(response);
    }
    return response.body;
  }

  private async fetchJson(
    pathname: string,
    body: Record<string, unknown>,
    sessionToken?: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly body: unknown }> {
    const url = `${this.options.apiUrl.replace(/\/$/, '')}${pathname}`;
    const responseBody = await this.runTimedRequest(
      url,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          // Cloudflare bot checks sometimes challenge bare undici/Node UAs from
          // residential networks; identify as JOY Worker and prefer JSON.
          'user-agent': process.env.JOY_MEDIA_WORKER_USER_AGENT?.trim() || 'JOY-Media-Worker/0.1',
          ...(sessionToken === undefined ? {} : { authorization: `Bearer ${sessionToken}` }),
        },
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      },
      async (result) => {
        // Keep the response body read inside the same deadline as fetch(). A
        // proxy can deliver headers and then leave the stream open forever.
        if (result.status === 401) {
          await result.text();
          return { response: result, raw: undefined };
        }
        return { response: result, raw: await result.text() };
      },
      timeoutMs,
    );
    const response = responseBody.response;
    // Authentication failures are actionable even when an upstream proxy
    // returns an HTML/plain-text body instead of the JSON API envelope. Let
    // authenticatedRequest inspect the status so it can clear the session.
    if (response.status === 401) {
      return { ok: false, status: response.status, body: null };
    }
    const raw = responseBody.raw ?? '';
    let envelope: unknown;
    try {
      envelope = raw.length === 0 ? null : JSON.parse(raw);
    } catch {
      const prefix = raw.replace(/\s+/g, ' ').slice(0, 160);
      throw new Error(
        `Worker control-plane returned non-JSON (${response.status}) from ${url}: ${prefix}`,
      );
    }
    const bodyValue = isRecord(envelope) && 'data' in envelope ? envelope.data : envelope;
    return { ok: response.ok, status: response.status, body: bodyValue };
  }

  private async runTimedRequest<T>(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    consume: (response: Response) => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> {
    const url = String(input);
    const deadlineMs = timeoutMs ?? this.#requestTimeoutMs;
    const controller = new AbortController();
    const callerSignal = init?.signal ?? undefined;
    const abortFromCaller = (): void => controller.abort();
    if (callerSignal !== undefined) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener('abort', abortFromCaller, { once: true });
    }
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new WorkerRequestTimeoutError(url, deadlineMs));
          controller.abort();
        }, deadlineMs);
      });
      return await Promise.race([
        this.#fetch(input, { ...init, signal: controller.signal }).then(consume),
        timeout,
      ]);
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      callerSignal?.removeEventListener('abort', abortFromCaller);
    }
  }
}

function requiredString(value: unknown, field: string): string {
  if (!isRecord(value) || typeof value[field] !== 'string')
    throw new Error(`Invalid Worker response: ${field}`);
  return value[field];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
