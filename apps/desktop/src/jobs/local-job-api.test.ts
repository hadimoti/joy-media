import { createHash } from 'node:crypto';
import { get as httpGet, request as httpRequest } from 'node:http';
import { connect, Server } from 'node:net';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemorySecretStore } from '@joy-media/provider-sdk';
import { AI_JOB_CANCELLED } from '@joy-media/job-protocol';
import { createProviderBroker, endpointBindingDigest } from '../main/providers/provider-broker.js';
import { createWorkerCompletion } from '../main/providers/worker-completion.js';
import { LocalDatabase } from '../store/local-database.js';
import type { DispatchJob } from './job-dispatch.js';
import { createJobOrchestrator, type JobOrchestrator } from './job-orchestrator.js';
import {
  MAX_AI_REQUEST_BYTES,
  MAX_AI_RESPONSE_BYTES,
  MAX_LOCAL_SOURCE_BYTES,
  startLocalJobApi,
  type LocalAiRequest,
  type LocalAiResult,
  type LocalJobApi,
} from './local-job-api.js';

const WORKER = 'worker-http';
const TOKEN = 'test-token-0123456789';
const SOURCE = Buffer.from('source-bytes');
const CONTENT_REFERENCE = `joylib-${createHash('sha256').update(SOURCE).digest('hex')}`;
const DERIVATIVE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

describe('local job API', () => {
  let dir: string;
  let database: LocalDatabase;
  let api: LocalJobApi;
  let derivativeDirectory: string;
  let orchestrator: JobOrchestrator;

  it('force closes an owned stalled HTTP connection', async () => {
    const address = new URL(api.url);
    const socket = connect(Number(address.port), address.hostname);
    await once(socket, 'connect');
    const socketClosed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.on('error', () => undefined);
    socket.write('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 999\r\n');
    try {
      await Promise.race([
        api.close({ force: true }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('close timed out')), 1000),
        ),
      ]);
      await socketClosed;
      expect(socket.destroyed).toBe(true);
    } finally {
      socket.destroy();
    }
  });

  let reportedSourceSize: number;
  let sourceContent: Buffer;
  let mutateSourceChunk: boolean;
  let holdSource: (() => Promise<void>) | undefined;
  let holdSize: (() => Promise<void>) | undefined;
  let sourceFactory: (() => Readable) | undefined;
  let extraReference: string | undefined;
  let aiRequests: LocalAiRequest[];
  let aiReply: LocalAiResult;
  let holdAi: ((request: LocalAiRequest) => Promise<void>) | undefined;
  let aiCompletionFixture: ((request: LocalAiRequest) => Promise<LocalAiResult>) | undefined;
  let currentWorkerRunNonce: string | undefined;
  let verifiedHellos: number;
  let folderSource:
    | ((job: DispatchJob) => Promise<{ stream: Readable; bytes: number; release: () => void }>)
    | undefined;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'joy-job-api-'));
    derivativeDirectory = join(dir, 'derivatives');
    database = new LocalDatabase({ filePath: join(dir, 'jobs.sqlite') });
    reportedSourceSize = SOURCE.length;
    sourceContent = Buffer.from(SOURCE);
    mutateSourceChunk = false;
    holdSource = undefined;
    holdSize = undefined;
    sourceFactory = undefined;
    extraReference = undefined;
    aiRequests = [];
    aiReply = { ok: true, text: '{"choices":[]}' };
    holdAi = undefined;
    aiCompletionFixture = undefined;
    currentWorkerRunNonce = undefined;
    verifiedHellos = 0;
    folderSource = undefined;
    orchestrator = createJobOrchestrator({ store: database.jobDispatch });
    api = await startLocalJobApi({
      orchestrator,
      currentWorkerRunNonce: () => currentWorkerRunNonce,
      onCurrentWorkerHello: () => {
        verifiedHellos += 1;
      },
      derivativeDirectory,
      openFolderSpeechSource: async (job) => {
        if (folderSource === undefined) throw new Error('folder source unavailable');
        return folderSource(job);
      },
      sourceSize: async () => {
        await holdSize?.();
        return reportedSourceSize;
      },
      openSource: (refId) => {
        if (
          refId !== 'ref-1' &&
          refId !== 'voice-reference' &&
          refId !== CONTENT_REFERENCE &&
          refId !== extraReference
        )
          throw new Error('unknown ref');
        if (sourceFactory !== undefined) return sourceFactory();
        if (holdSource !== undefined)
          return Readable.from(
            (async function* () {
              await holdSource?.();
              yield Buffer.from(sourceContent);
            })(),
          );
        if (mutateSourceChunk)
          return Readable.from(
            (async function* () {
              const shared = Buffer.from(sourceContent);
              yield shared;
              shared.fill(0);
            })(),
          );
        return Readable.from([Buffer.from(sourceContent)]);
      },
      completeAi: async (request) => {
        aiRequests.push(request);
        if (aiCompletionFixture !== undefined) return aiCompletionFixture(request);
        await holdAi?.(request);
        return aiReply;
      },
      token: TOKEN,
    });
  });

  afterEach(async () => {
    await api.close();
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function call(path: string, init: RequestInit = {}, token = TOKEN): Promise<Response> {
    return fetch(`${api.url}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  }

  it('closes a Fetch-blocked loopback port and advertises a reachable replacement', async () => {
    const address = Server.prototype.address;
    const reported = vi.spyOn(Server.prototype, 'address').mockImplementationOnce(function (
      this: Server,
    ) {
      const actual = address.call(this);
      if (!actual || typeof actual === 'string') throw new Error('test server did not bind');
      return { ...actual, port: 10080 };
    });
    const closed = vi.spyOn(Server.prototype, 'close');
    let replacement: LocalJobApi | undefined;
    try {
      replacement = await startLocalJobApi({
        orchestrator,
        derivativeDirectory,
        sourceSize: async () => SOURCE.length,
        openSource: () => Readable.from([SOURCE]),
        token: TOKEN,
      });
      expect(closed).toHaveBeenCalled();
      expect(replacement.workerEnv.JOY_MEDIA_API_URL).toBe(replacement.url);
      const response = await fetch(`${replacement.url}/v1/workers/${WORKER}/leases`, {
        method: 'POST',
      });
      expect(response.status).toBe(401);
    } finally {
      reported.mockRestore();
      closed.mockRestore();
      await replacement?.close({ force: true });
    }
  });

  it('cleans up every rejected listener if the OS keeps assigning blocked ports', async () => {
    const listeners = new Set<Server>();
    const reported = vi.spyOn(Server.prototype, 'address').mockImplementation(function (
      this: Server,
    ) {
      listeners.add(this);
      return { address: '127.0.0.1', family: 'IPv4', port: 10080 };
    });
    try {
      await expect(
        startLocalJobApi({
          orchestrator,
          derivativeDirectory,
          sourceSize: async () => SOURCE.length,
          openSource: () => Readable.from([SOURCE]),
          token: TOKEN,
        }),
      ).rejects.toThrow('could not bind to a port allowed by Fetch');
      expect(reported).toHaveBeenCalledTimes(8);
      expect([...listeners].every((server) => !server.listening)).toBe(true);
    } finally {
      reported.mockRestore();
      for (const server of listeners) {
        if (server.listening) server.close();
      }
    }
  });

  function postJson(path: string, body: unknown): Promise<Response> {
    return call(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function queueThumbnailAndLease(
    profileId?: string,
  ): Promise<{ id: string; leaseToken: string }> {
    await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: ['asset.thumbnail'],
      assetIds: [],
    });
    database.jobDispatch.insert({
      id: 'job-http',
      kind: 'derivative:thumbnail',
      jobType: 'asset.thumbnail',
      refId: 'ref-1',
      status: 'queued',
      createdAt: '2026-10-21T00:00:00.000Z',
      updatedAt: '2026-10-21T00:00:00.000Z',
      error: undefined,
      progress: 0,
      attempts: 0,
      workerId: undefined,
      leaseToken: undefined,
      leaseExpiresAt: undefined,
      cancelRequested: false,
      derivative: undefined,
      resultJson: undefined,
      profileId,
    });
    const response = await postJson(`/v1/workers/${WORKER}/leases`, { durationMs: 30_000 });
    const body = (await response.json()) as { data: { id: string; leaseToken: string } };
    return body.data;
  }

  async function queueSpeechAndLease(
    jobType: 'speech.transcribe' | 'speech.synthesize',
    referenceId?: string,
  ): Promise<{ jobId: string; leaseToken: string; payload: Record<string, unknown> }> {
    const payload: Record<string, unknown> =
      jobType === 'speech.transcribe'
        ? { schemaVersion: 1, language: 'en-US', modelId: 'faster-whisper-large-v3-turbo' }
        : { schemaVersion: 1, language: 'en-US', modelId: 'kokoro-82m', text: 'Hello' };
    const modelId = String(payload.modelId);
    await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: [jobType, `speech.model.${modelId}`],
      assetIds: [],
    });
    const submitted = orchestrator.submit({
      jobType,
      refId: jobType === 'speech.synthesize' ? (referenceId ?? 'speech-output') : 'ref-1',
      kind: jobType,
      payload,
    });
    if (!submitted.ok) throw new Error(`expected a speech job, got ${submitted.code}`);
    const response = await postJson(`/v1/workers/${WORKER}/leases`, { durationMs: 30_000 });
    const body = (await response.json()) as { data: { id: string; leaseToken: string } };
    return { jobId: body.data.id, leaseToken: body.data.leaseToken, payload };
  }

  async function uploadSpeechDerivative(
    jobId: string,
    leaseToken: string,
    mimeType: string,
    bytes: Buffer,
  ): Promise<{ response: Response; sha256: string }> {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const response = await call(`/v1/workers/${WORKER}/jobs/${jobId}/derivative`, {
      method: 'POST',
      headers: {
        'content-type': mimeType,
        'x-joy-lease-token': leaseToken,
        'x-joy-sha256': sha256,
        'x-joy-bytes': String(bytes.length),
      },
      body: bytes,
    });
    return { response, sha256 };
  }

  it('binds only to the loopback address on a random port', () => {
    expect(api.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(api.workerEnv).toEqual({
      JOY_MEDIA_API_URL: api.url,
      JOY_MEDIA_WORKER_LOCAL_TOKEN: TOKEN,
    });
  });

  it('refuses every request without the per-run token', async () => {
    const response = await call(
      `/v1/workers/${WORKER}/hello`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capabilities: [], assetIds: [] }),
      },
      'wrong-token',
    );
    expect(response.status).toBe(401);
    const missing = await fetch(`${api.url}/v1/workers/${WORKER}/leases`, { method: 'POST' });
    expect(missing.status).toBe(401);
  });

  it('persists the optional supervisor run nonce from a Worker hello', async () => {
    const runNonce = '123e4567-e89b-42d3-a456-426614174000';
    currentWorkerRunNonce = runNonce;
    const response = await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: ['speech.transcribe'],
      assetIds: [],
      runNonce,
    });
    expect(response.status).toBe(200);
    expect(database.jobDispatch.presence()).toMatchObject({ runNonce });
  });

  it('records only a hello matching the currently supervised run', async () => {
    currentWorkerRunNonce = '123e4567-e89b-42d3-a456-426614174000';
    await postJson(`/v1/workers/${WORKER}/hello`, { capabilities: [], assetIds: [] });
    await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: [],
      assetIds: [],
      runNonce: '223e4567-e89b-42d3-a456-426614174000',
    });
    expect(verifiedHellos).toBe(0);
    await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: [],
      assetIds: [],
      runNonce: currentWorkerRunNonce,
    });
    expect(verifiedHellos).toBe(1);
  });

  it('rejects malformed run nonce values while accepting legacy hello bodies without one', async () => {
    const invalid = await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: ['speech.transcribe'],
      assetIds: [],
      runNonce: 'not-a-uuid',
    });
    expect(invalid.status).toBe(422);
    const legacy = await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: ['speech.transcribe'],
      assetIds: [],
    });
    expect(legacy.status).toBe(200);
    expect(database.jobDispatch.presence()).toMatchObject({ capabilities: ['speech.transcribe'] });
    expect(database.jobDispatch.presence()).not.toHaveProperty('runNonce');
  });

  it('ignores an obsolete hello after the current Worker has announced speech capability', async () => {
    currentWorkerRunNonce = '123e4567-e89b-42d3-a456-426614174000';
    const current = await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: ['speech.transcribe'],
      assetIds: [],
      runNonce: currentWorkerRunNonce,
    });
    expect(current.status).toBe(200);

    const obsolete = await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: [],
      assetIds: [],
      runNonce: '223e4567-e89b-42d3-a456-426614174000',
    });
    expect(obsolete.status).toBe(200);
    expect(database.jobDispatch.presence()).toMatchObject({
      capabilities: ['speech.transcribe'],
      runNonce: currentWorkerRunNonce,
    });

    const queued = orchestrator.submit({
      jobType: 'speech.transcribe',
      refId: 'ref-1',
      kind: 'speech.transcribe',
      payload: {
        schemaVersion: 1,
        language: 'en-US',
        modelId: 'faster-whisper-large-v3-turbo',
      },
    });
    expect(queued).toMatchObject({ ok: true });
    expect(orchestrator.lease(WORKER)).toMatchObject({ jobType: 'speech.transcribe' });
  });

  it('does not let a legacy hello clear the current child run binding', async () => {
    currentWorkerRunNonce = '123e4567-e89b-42d3-a456-426614174000';
    await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: ['speech.transcribe'],
      assetIds: [],
      runNonce: currentWorkerRunNonce,
    });
    const legacy = await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: [],
      assetIds: [],
    });
    expect(legacy.status).toBe(200);
    expect(database.jobDispatch.presence()).toMatchObject({
      capabilities: ['speech.transcribe'],
      runNonce: currentWorkerRunNonce,
    });
  });

  it('answers in the { data } envelope the Worker client parses, and leases a queued thumbnail', async () => {
    const leased = await queueThumbnailAndLease();
    expect(leased).toMatchObject({ id: 'job-http', leaseToken: expect.any(String) });
  });

  it('returns null from lease when nothing is queued', async () => {
    await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: ['asset.thumbnail'],
      assetIds: [],
    });
    const response = await postJson(`/v1/workers/${WORKER}/leases`, { durationMs: 30_000 });
    expect(await response.json()).toEqual({ data: null });
  });

  it('sends a queued render export its payload with the lease', async () => {
    await postJson(`/v1/workers/${WORKER}/hello`, {
      capabilities: ['render.export'],
      assetIds: [],
    });
    database.jobDispatch.insert({
      id: 'job-export',
      kind: 'render',
      jobType: 'render.export',
      refId: 'project-1',
      status: 'queued',
      createdAt: '2026-10-21T00:00:00.000Z',
      updatedAt: '2026-10-21T00:00:00.000Z',
      error: undefined,
      progress: 0,
      attempts: 0,
      workerId: undefined,
      leaseToken: undefined,
      leaseExpiresAt: undefined,
      cancelRequested: false,
      derivative: undefined,
      resultJson: undefined,
      payloadJson: JSON.stringify({ schemaVersion: 1, frameCount: 3 }),
    });
    const response = await postJson(`/v1/workers/${WORKER}/leases`, { durationMs: 30_000 });
    const body = (await response.json()) as { data: { type: string; payload: unknown } };
    expect(body.data).toMatchObject({
      type: 'render.export',
      payload: { schemaVersion: 1, frameCount: 3 },
    });
  });

  it('serves the source bytes only to the Worker holding the lease', async () => {
    const leased = await queueThumbnailAndLease();
    const owner = await call(`/v1/workers/${WORKER}/jobs/job-http/source`, {
      headers: { 'x-joy-lease-token': leased.leaseToken },
    });
    expect(owner.status).toBe(200);
    expect(Buffer.from(await owner.arrayBuffer())).toEqual(SOURCE);

    const stranger = await call(`/v1/workers/${WORKER}/jobs/job-http/source`, {
      headers: { 'x-joy-lease-token': 'not-the-lease' },
    });
    expect(stranger.status).toBe(409);
  });

  it('refuses to read a source larger than the local route limit, before reading it', async () => {
    const leased = await queueThumbnailAndLease();
    reportedSourceSize = MAX_LOCAL_SOURCE_BYTES + 1;
    const response = await call(`/v1/workers/${WORKER}/jobs/job-http/source`, {
      headers: { 'x-joy-lease-token': leased.leaseToken },
    });
    expect(response.status).toBe(413);
  });

  it('serves a source of exactly the local route limit, the largest original that registers', async () => {
    const leased = await queueThumbnailAndLease();
    reportedSourceSize = MAX_LOCAL_SOURCE_BYTES;
    const response = await call(`/v1/workers/${WORKER}/jobs/job-http/source`, {
      headers: { 'x-joy-lease-token': leased.leaseToken },
    });
    // The route streams the bytes it has, and announces the registered size. This test's reported
    // size is larger than the test bytes, so it checks the announced length, not the body.
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(MAX_LOCAL_SOURCE_BYTES));
    await response.body?.cancel();
  });

  it('rejects a derivative whose bytes do not match the reported digest and stores nothing', async () => {
    const leased = await queueThumbnailAndLease();
    const response = await call(`/v1/workers/${WORKER}/jobs/job-http/derivative`, {
      method: 'POST',
      headers: {
        'content-type': 'image/jpeg',
        'x-joy-lease-token': leased.leaseToken,
        'x-joy-sha256': 'deadbeef',
        'x-joy-bytes': String(DERIVATIVE.length),
      },
      body: DERIVATIVE,
    });
    expect(response.status).toBe(422);
    expect(existsSync(derivativeDirectory) ? readdirSync(derivativeDirectory) : []).toEqual([]);
  });

  it('accepts a verified derivative, stores it, and completes the job only with a matching digest', async () => {
    const leased = await queueThumbnailAndLease();
    const sha256 = createHash('sha256').update(DERIVATIVE).digest('hex');
    const upload = await call(`/v1/workers/${WORKER}/jobs/job-http/derivative`, {
      method: 'POST',
      headers: {
        'content-type': 'image/jpeg',
        'x-joy-lease-token': leased.leaseToken,
        'x-joy-sha256': sha256,
        'x-joy-bytes': String(DERIVATIVE.length),
      },
      body: DERIVATIVE,
    });
    expect(upload.status).toBe(200);
    const [stored] = readdirSync(derivativeDirectory);
    expect(stored).toBeDefined();
    expect(readFileSync(join(derivativeDirectory, stored ?? ''))).toEqual(DERIVATIVE);

    const completed = await postJson(`/v1/workers/${WORKER}/jobs/job-http/complete`, {
      result: { kind: 'asset.thumbnail', assetId: 'ref-1', sha256, bytes: DERIVATIVE.length },
      leaseToken: leased.leaseToken,
    });
    expect(completed.status).toBe(200);
    expect(database.jobDispatch.get('job-http')).toMatchObject({ status: 'done', progress: 100 });
  });

  it('stores a VP9 WebM matte as a derivative so a video mask can be completed', async () => {
    const leased = await queueThumbnailAndLease();
    const sha256 = createHash('sha256').update(DERIVATIVE).digest('hex');
    const upload = await call(`/v1/workers/${WORKER}/jobs/job-http/derivative`, {
      method: 'POST',
      headers: {
        'content-type': 'video/webm',
        'x-joy-lease-token': leased.leaseToken,
        'x-joy-sha256': sha256,
        'x-joy-bytes': String(DERIVATIVE.length),
      },
      body: DERIVATIVE,
    });
    expect(upload.status).toBe(200);
    const [stored] = readdirSync(derivativeDirectory);
    expect(stored).toMatch(/\.webm$/);
  });

  describe('speech transfers', () => {
    const transcript = {
      language: 'en-US',
      words: [{ text: 'Hello', startUs: 0, endUs: 500_000, confidence: 0.9 }],
      speakers: [],
      provenance: {
        providerId: 'local',
        modelId: 'faster-whisper-large-v3-turbo',
        createdAt: '2026-11-22T00:00:00.000Z',
      },
    };

    it('serves transcription source bytes but refuses a built-in synthesis source read', async () => {
      const transcription = await queueSpeechAndLease('speech.transcribe');
      const source = await call(`/v1/workers/${WORKER}/jobs/${transcription.jobId}/source`, {
        headers: { 'x-joy-lease-token': transcription.leaseToken },
      });
      expect(source.status).toBe(200);
      expect(Buffer.from(await source.arrayBuffer())).toEqual(SOURCE);
      orchestrator.fail(WORKER, transcription.jobId, transcription.leaseToken, 'stopped');

      const synthesis = await queueSpeechAndLease('speech.synthesize');
      const builtIn = await call(`/v1/workers/${WORKER}/jobs/${synthesis.jobId}/source`, {
        headers: { 'x-joy-lease-token': synthesis.leaseToken },
      });
      expect(builtIn.status).toBe(409);
    });

    it('verifies content-addressed speech reference bytes before sending any to the worker', async () => {
      const synthesis = await queueSpeechAndLease('speech.synthesize', CONTENT_REFERENCE);
      const path = `/v1/workers/${WORKER}/jobs/${synthesis.jobId}/source`;
      const init = { headers: { 'x-joy-lease-token': synthesis.leaseToken } };
      const valid = await call(path, init);
      expect(valid.status).toBe(200);
      expect(Buffer.from(await valid.arrayBuffer())).toEqual(SOURCE);
      mutateSourceChunk = true;
      const mutable = await call(path, init);
      if (mutable.status === 200) expect(Buffer.from(await mutable.arrayBuffer())).toEqual(SOURCE);
      else expect(mutable.status).toBe(409);
      mutateSourceChunk = false;
      sourceContent = Buffer.from(SOURCE);
      sourceContent[0] = sourceContent[0]! ^ 1;
      const changed = await call(path, init);
      expect(changed.status).toBe(409);
      expect(await changed.text()).not.toContain(sourceContent.toString());
    });

    it('does not release buffered speech reference bytes after cancellation during source reading', async () => {
      const synthesis = await queueSpeechAndLease('speech.synthesize', CONTENT_REFERENCE);
      let release!: () => void;
      let started!: () => void;
      const reading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      holdSource = async () => {
        started();
        await waiting;
      };
      const pending = call(`/v1/workers/${WORKER}/jobs/${synthesis.jobId}/source`, {
        headers: { 'x-joy-lease-token': synthesis.leaseToken },
      });
      await reading;
      expect(orchestrator.requestCancel(synthesis.jobId).ok).toBe(true);
      release();
      const response = await pending;
      expect(response.status).toBe(409);
      expect(await response.text()).not.toContain(SOURCE.toString());
    });

    it('does not release buffered speech reference bytes after the lease expires during reading', async () => {
      const synthesis = await queueSpeechAndLease('speech.synthesize', CONTENT_REFERENCE);
      let release!: () => void;
      let started!: () => void;
      const reading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      holdSource = async () => {
        started();
        await waiting;
      };
      const pending = call(`/v1/workers/${WORKER}/jobs/${synthesis.jobId}/source`, {
        headers: { 'x-joy-lease-token': synthesis.leaseToken },
      });
      await reading;
      const current = database.jobDispatch.get(synthesis.jobId)!;
      database.jobDispatch.save({ ...current, leaseExpiresAt: '2000-01-01T00:00:00.000Z' });
      release();
      const response = await pending;
      expect(response.status).toBe(409);
      expect(await response.text()).not.toContain(SOURCE.toString());
    });

    it.each(['cancel', 'expire'])(
      'refuses speech source after %s during size lookup',
      async (action) => {
        const job = await queueSpeechAndLease('speech.transcribe');
        let release!: () => void;
        let started!: () => void;
        const reading = new Promise<void>((resolve) => {
          started = resolve;
        });
        const waiting = new Promise<void>((resolve) => {
          release = resolve;
        });
        holdSize = async () => {
          started();
          await waiting;
        };
        const pending = call(`/v1/workers/${WORKER}/jobs/${job.jobId}/source`, {
          headers: { 'x-joy-lease-token': job.leaseToken },
        });
        await reading;
        if (action === 'cancel') expect(orchestrator.requestCancel(job.jobId).ok).toBe(true);
        else
          database.jobDispatch.save({
            ...database.jobDispatch.get(job.jobId)!,
            leaseExpiresAt: '2000-01-01T00:00:00.000Z',
          });
        release();
        const response = await pending;
        expect(response.status).toBe(409);
        expect(await response.text()).not.toContain(SOURCE.toString());
      },
    );

    it('stops later speech source chunks after cancellation', async () => {
      const job = await queueSpeechAndLease('speech.transcribe');
      let release!: () => void;
      let started!: () => void;
      const reading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      sourceFactory = () =>
        Readable.from(
          (async function* () {
            yield SOURCE.subarray(0, 3);
            started();
            await waiting;
            yield SOURCE.subarray(3);
          })(),
        );
      const response = await call(`/v1/workers/${WORKER}/jobs/${job.jobId}/source`, {
        headers: { 'x-joy-lease-token': job.leaseToken },
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(Buffer.from(first.value!)).toEqual(SOURCE.subarray(0, 3));
      await reading;
      expect(orchestrator.requestCancel(job.jobId).ok).toBe(true);
      release();
      await expect(reader.read()).rejects.toThrow();
    });

    it('stops a backpressured verified library reference after cancellation', async () => {
      sourceContent = Buffer.alloc(16 * 1024 * 1024, 0x71);
      reportedSourceSize = sourceContent.length;
      extraReference = `joylib-${createHash('sha256').update(sourceContent).digest('hex')}`;
      const job = await queueSpeechAndLease('speech.synthesize', extraReference);
      let received = 0;
      let cancelled = false;
      await new Promise<void>((resolve, reject) => {
        const request = httpGet(
          `${api.url}/v1/workers/${WORKER}/jobs/${job.jobId}/source`,
          {
            headers: { authorization: `Bearer ${TOKEN}`, 'x-joy-lease-token': job.leaseToken },
          },
          (response) => {
            if (response.statusCode !== 200) {
              reject(new Error(`unexpected HTTP ${response.statusCode}`));
              return;
            }
            response.on('data', (chunk: Buffer) => {
              received += chunk.length;
              if (!cancelled) {
                cancelled = true;
                response.pause();
                expect(orchestrator.requestCancel(job.jobId).ok).toBe(true);
                response.resume();
              }
            });
            response.on('aborted', resolve);
            response.on('end', resolve);
            response.on('error', () => resolve());
          },
        );
        request.on('error', reject);
      });
      expect(cancelled).toBe(true);
      expect(received).toBeGreaterThan(0);
      expect(received).toBeLessThan(sourceContent.length);
    });

    it('serves the selected reference bytes for English synthesis', async () => {
      const synthesis = await queueSpeechAndLease('speech.synthesize', 'voice-reference');
      const source = await call(`/v1/workers/${WORKER}/jobs/${synthesis.jobId}/source`, {
        headers: { 'x-joy-lease-token': synthesis.leaseToken },
      });
      expect(source.status).toBe(200);
      expect(Buffer.from(await source.arrayBuffer())).toEqual(SOURCE);
    });

    it('deletes a failed speech derivative from the desktop after upload', async () => {
      const synthesis = await queueSpeechAndLease('speech.synthesize');
      const { response } = await uploadSpeechDerivative(
        synthesis.jobId,
        synthesis.leaseToken,
        'audio/wav',
        Buffer.from('wav bytes'),
      );
      expect(response.status).toBe(200);
      expect(readdirSync(derivativeDirectory)).toHaveLength(1);
      const failed = await postJson(`/v1/workers/${WORKER}/jobs/${synthesis.jobId}/fail`, {
        error: 'runner failed after upload',
        leaseToken: synthesis.leaseToken,
      });
      expect(failed.status).toBe(200);
      expect(readdirSync(derivativeDirectory)).toEqual([]);
    });

    it('preserves an accepted derivative when a duplicate upload is cancelled while streaming', async () => {
      const job = await queueSpeechAndLease('speech.synthesize');
      const bytes = Buffer.from('previously accepted speech audio');
      const first = await uploadSpeechDerivative(job.jobId, job.leaseToken, 'audio/wav', bytes);
      expect(first.response.status).toBe(200);
      const prior = database.jobDispatch.get(job.jobId)!.derivative!;
      expect(readFileSync(prior.path)).toEqual(bytes);
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const watcher = watch(derivativeDirectory, (_event, name) => {
        if (name?.toString().endsWith('.tmp')) signalStarted();
      });
      let resolveResponse!: (status: number | undefined) => void;
      let rejectResponse!: (error: Error) => void;
      const response = new Promise<number | undefined>((resolve, reject) => {
        resolveResponse = resolve;
        rejectResponse = reject;
      });
      const upload = httpRequest(
        `${api.url}/v1/workers/${WORKER}/jobs/${job.jobId}/derivative`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${TOKEN}`,
            'content-type': 'audio/wav',
            'x-joy-lease-token': job.leaseToken,
            'x-joy-sha256': first.sha256,
            'x-joy-bytes': String(bytes.length),
            'content-length': String(bytes.length),
          },
        },
        (result) => {
          result.resume();
          result.on('end', () => resolveResponse(result.statusCode));
        },
      );
      upload.on('error', rejectResponse);
      upload.write(bytes.subarray(0, 1));
      try {
        await started;
        expect(orchestrator.requestCancel(job.jobId).ok).toBe(true);
        upload.end(bytes.subarray(1));
        expect(await response).toBe(409);
        expect(readFileSync(prior.path)).toEqual(bytes);
        expect(readdirSync(derivativeDirectory)).toEqual([basename(prior.path)]);
        expect(database.jobDispatch.get(job.jobId)?.derivative?.path).toBe(prior.path);
      } finally {
        watcher.close();
        upload.destroy();
      }
    });

    it('reuses an identical validated derivative and refuses a conflicting or changed original', async () => {
      const job = await queueSpeechAndLease('speech.synthesize');
      const bytes = Buffer.from('first accepted reference audio');
      expect(
        (await uploadSpeechDerivative(job.jobId, job.leaseToken, 'audio/wav', bytes)).response
          .status,
      ).toBe(200);
      const prior = database.jobDispatch.get(job.jobId)!.derivative!;
      expect(
        (await uploadSpeechDerivative(job.jobId, job.leaseToken, 'audio/wav', bytes)).response
          .status,
      ).toBe(200);
      expect(database.jobDispatch.get(job.jobId)!.derivative).toEqual(prior);
      expect(readdirSync(derivativeDirectory)).toEqual([basename(prior.path)]);
      expect(
        (
          await uploadSpeechDerivative(
            job.jobId,
            job.leaseToken,
            'audio/wav',
            Buffer.from('conflicting audio'),
          )
        ).response.status,
      ).toBe(409);
      expect(readFileSync(prior.path)).toEqual(bytes);
      expect(database.jobDispatch.get(job.jobId)!.derivative).toEqual(prior);
      expect(readdirSync(derivativeDirectory)).toEqual([basename(prior.path)]);
      writeFileSync(prior.path, Buffer.alloc(bytes.length, 0));
      expect(
        (await uploadSpeechDerivative(job.jobId, job.leaseToken, 'audio/wav', bytes)).response
          .status,
      ).toBe(409);
      expect(readFileSync(prior.path)).toEqual(Buffer.alloc(bytes.length, 0));
      expect(database.jobDispatch.get(job.jobId)!.derivative).toEqual(prior);
      expect(readdirSync(derivativeDirectory)).toEqual([basename(prior.path)]);
    });

    it.each(['identical', 'conflicting'])(
      'allows only one retained receipt for concurrent %s uploads',
      async (mode) => {
        const job = await queueSpeechAndLease('speech.synthesize');
        const first = Buffer.from('one audio sample');
        const second = mode === 'identical' ? first : Buffer.from('two audio sample');
        const [a, b] = await Promise.all([
          uploadSpeechDerivative(job.jobId, job.leaseToken, 'audio/wav', first),
          uploadSpeechDerivative(job.jobId, job.leaseToken, 'audio/wav', second),
        ]);
        expect([a.response.status, b.response.status].sort()).toEqual(
          mode === 'identical' ? [200, 200] : [200, 409],
        );
        const accepted = database.jobDispatch.get(job.jobId)!.derivative!;
        expect(readdirSync(derivativeDirectory)).toEqual([basename(accepted.path)]);
        expect(createHash('sha256').update(readFileSync(accepted.path)).digest('hex')).toBe(
          accepted.sha256,
        );
      },
    );

    it('streams only the leased job-bound folder source and releases it', async () => {
      let released = 0;
      folderSource = async (job) => {
        expect(job.refId).toBe('folder-asset');
        expect(JSON.parse(job.payloadJson!).folderSource).toEqual({
          projectId: 'project-1',
          revision: 'rev-1',
        });
        return {
          stream: Readable.from([Buffer.from('folder-source')]),
          bytes: 13,
          release: () => {
            released++;
          },
        };
      };
      await postJson(`/v1/workers/${WORKER}/hello`, {
        capabilities: ['speech.transcribe'],
        assetIds: [],
      });
      const submitted = orchestrator.submit({
        jobType: 'speech.transcribe',
        refId: 'folder-asset',
        kind: 'speech.transcribe',
        payload: {
          schemaVersion: 1,
          language: 'en-US',
          modelId: 'faster-whisper-large-v3-turbo',
          folderSource: { projectId: 'project-1', revision: 'rev-1' },
        },
      });
      if (!submitted.ok) throw new Error('submit failed');
      const leasedResponse = await postJson(`/v1/workers/${WORKER}/leases`, { durationMs: 30_000 });
      const leased = ((await leasedResponse.json()) as { data: { id: string; leaseToken: string } })
        .data;
      const denied = await call(`/v1/workers/${WORKER}/jobs/${leased.id}/source`, {
        headers: { 'x-joy-lease-token': 'wrong' },
      });
      expect(denied.status).toBe(409);
      const response = await call(`/v1/workers/${WORKER}/jobs/${leased.id}/source`, {
        headers: { 'x-joy-lease-token': leased.leaseToken },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('folder-source');
      expect(released).toBe(1);
    });

    it('releases a folder source if its job is cancelled while opening', async () => {
      let unblock!: () => void;
      let opening!: () => void;
      const opened = new Promise<void>((resolve) => {
        opening = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      let released = 0;
      folderSource = async () => {
        opening();
        await wait;
        return {
          stream: Readable.from(['data']),
          bytes: 4,
          release: () => {
            released++;
          },
        };
      };
      await postJson(`/v1/workers/${WORKER}/hello`, {
        capabilities: ['speech.transcribe'],
        assetIds: [],
      });
      const submitted = orchestrator.submit({
        jobType: 'speech.transcribe',
        refId: 'folder-asset',
        kind: 'speech.transcribe',
        payload: {
          schemaVersion: 1,
          language: 'en-US',
          modelId: 'faster-whisper-large-v3-turbo',
          folderSource: { projectId: 'p', revision: 'r' },
        },
      });
      if (!submitted.ok) throw new Error('submit failed');
      const leaseResponse = await postJson(`/v1/workers/${WORKER}/leases`, { durationMs: 30_000 });
      const lease = ((await leaseResponse.json()) as { data: { id: string; leaseToken: string } })
        .data;
      const pending = call(`/v1/workers/${WORKER}/jobs/${lease.id}/source`, {
        headers: { 'x-joy-lease-token': lease.leaseToken },
      });
      await opened;
      orchestrator.requestCancel(lease.id);
      unblock();
      expect((await pending).status).toBe(409);
      expect(released).toBe(1);
    });

    it.each(['match', 'mismatch', 'missing'])(
      'checks folder receipt bytes at completion: %s',
      async (mode) => {
        await postJson(`/v1/workers/${WORKER}/hello`, {
          capabilities: ['speech.transcribe'],
          assetIds: [],
        });
        const submitted = orchestrator.submit({
          jobType: 'speech.transcribe',
          refId: 'folder-asset',
          kind: 'speech.transcribe',
          payload: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'faster-whisper-large-v3-turbo',
            folderSource: {
              projectId: 'project-1',
              revision: 'rev-1',
              assetId: 'folder-asset',
              sha256: 'a'.repeat(64),
              bytes: 123,
            },
          },
        });
        if (!submitted.ok) throw new Error('submit failed');
        const response = await postJson(`/v1/workers/${WORKER}/leases`, { durationMs: 30_000 });
        const leased = ((await response.json()) as { data: { id: string; leaseToken: string } })
          .data;
        const input = {
          version: 1,
          jobId: leased.id,
          assetId: 'folder-asset',
          sha256: mode === 'mismatch' ? 'b'.repeat(64) : 'a'.repeat(64),
          bytes: 123,
        };
        const bytes = Buffer.from(
          JSON.stringify({ ...transcript, ...(mode === 'missing' ? {} : { sourceInput: input }) }),
        );
        const uploaded = await uploadSpeechDerivative(
          leased.id,
          leased.leaseToken,
          'application/json',
          bytes,
        );
        const completed = await postJson(`/v1/workers/${WORKER}/jobs/${leased.id}/complete`, {
          leaseToken: leased.leaseToken,
          result: {
            kind: 'speech.transcribe',
            sha256: uploaded.sha256,
            bytes: bytes.length,
            mimeType: 'application/json',
          },
        });
        expect(completed.status).toBe(mode === 'match' ? 200 : 422);
      },
    );

    it('accepts JSON only for transcription and WAV only for synthesis', async () => {
      const transcription = await queueSpeechAndLease('speech.transcribe');
      expect(
        (
          await uploadSpeechDerivative(
            transcription.jobId,
            transcription.leaseToken,
            'audio/wav',
            Buffer.from('wav'),
          )
        ).response.status,
      ).toBe(422);
      orchestrator.fail(WORKER, transcription.jobId, transcription.leaseToken, 'stopped');

      const synthesis = await queueSpeechAndLease('speech.synthesize');
      expect(
        (
          await uploadSpeechDerivative(
            synthesis.jobId,
            synthesis.leaseToken,
            'application/json',
            Buffer.from('{}'),
          )
        ).response.status,
      ).toBe(422);
    });

    it('completes transcription only with matching kind, MIME, bytes and digest', async () => {
      const leased = await queueSpeechAndLease('speech.transcribe');
      const jobId = leased.jobId;
      const bytes = Buffer.from(JSON.stringify(transcript));
      const uploaded = await uploadSpeechDerivative(
        jobId,
        leased.leaseToken,
        'application/json',
        bytes,
      );
      expect(uploaded.response.status).toBe(200);

      const wrongKind = await postJson(`/v1/workers/${WORKER}/jobs/${jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          kind: 'speech.synthesize',
          sha256: uploaded.sha256,
          bytes: bytes.length,
          mimeType: 'application/json',
        },
      });
      expect(wrongKind.status).toBe(422);
      const wrongDigest = await postJson(`/v1/workers/${WORKER}/jobs/${jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          kind: 'speech.transcribe',
          sha256: '0'.repeat(64),
          bytes: bytes.length,
          mimeType: 'application/json',
        },
      });
      expect(wrongDigest.status).toBe(422);
      const wrongMime = await postJson(`/v1/workers/${WORKER}/jobs/${jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          kind: 'speech.transcribe',
          sha256: uploaded.sha256,
          bytes: bytes.length,
          mimeType: 'audio/wav',
        },
      });
      expect(wrongMime.status).toBe(422);
      const complete = await postJson(`/v1/workers/${WORKER}/jobs/${jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          kind: 'speech.transcribe',
          sha256: uploaded.sha256,
          bytes: bytes.length,
          mimeType: 'application/json',
        },
      });
      expect(complete.status).toBe(200);
      expect(database.jobDispatch.get(jobId)).toMatchObject({ status: 'done' });
    });

    it.each([
      'valid',
      'missing',
      'wrong-job',
      'wrong-asset',
      'bad-digest',
      'bad-size',
      'bad-version',
    ])('checks an optional transcription source receipt on completion: %s', async (mode) => {
      const leased = await queueSpeechAndLease('speech.transcribe');
      const sourceInput = {
        version: mode === 'bad-version' ? 2 : 1,
        jobId: mode === 'wrong-job' ? 'other-job' : leased.jobId,
        assetId: mode === 'wrong-asset' ? 'other-asset' : 'ref-1',
        sha256: mode === 'bad-digest' ? 'bad' : 'a'.repeat(64),
        bytes: mode === 'bad-size' ? 0 : 123,
      };
      const bytes = Buffer.from(
        JSON.stringify({ ...transcript, ...(mode === 'missing' ? {} : { sourceInput }) }),
      );
      const uploaded = await uploadSpeechDerivative(
        leased.jobId,
        leased.leaseToken,
        'application/json',
        bytes,
      );
      expect(uploaded.response.status).toBe(200);
      const complete = await postJson(`/v1/workers/${WORKER}/jobs/${leased.jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          kind: 'speech.transcribe',
          sha256: uploaded.sha256,
          bytes: bytes.length,
          mimeType: 'application/json',
        },
      });
      expect(complete.status).toBe(mode === 'valid' || mode === 'missing' ? 200 : 422);
      if (mode !== 'valid' && mode !== 'missing')
        expect(database.jobDispatch.get(leased.jobId)).toMatchObject({
          status: 'running',
          leaseToken: leased.leaseToken,
        });
    });

    it('requires valid synthesis timing metadata before completion', async () => {
      const leased = await queueSpeechAndLease('speech.synthesize');
      const audio = Buffer.from('RIFF-wav-data');
      const uploaded = await uploadSpeechDerivative(
        leased.jobId,
        leased.leaseToken,
        'audio/wav',
        audio,
      );
      expect(uploaded.response.status).toBe(200);
      const result = {
        kind: 'speech.synthesize',
        sha256: uploaded.sha256,
        bytes: audio.length,
        mimeType: 'audio/wav',
      };
      const invalidTiming = await postJson(`/v1/workers/${WORKER}/jobs/${leased.jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          ...result,
          speech: {
            durationUs: 800_000,
            timingSource: 'unavailable',
            words: [{ text: 'Hello', startUs: 0, endUs: 1 }],
          },
        },
      });
      expect(invalidTiming.status).toBe(422);
      expect(database.jobDispatch.get(leased.jobId)).toMatchObject({ status: 'running' });
      const complete = await postJson(`/v1/workers/${WORKER}/jobs/${leased.jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          ...result,
          speech: { durationUs: 800_000, timingSource: 'unavailable', words: [] },
        },
      });
      expect(complete.status).toBe(200);
      expect(database.jobDispatch.get(leased.jobId)).toMatchObject({ status: 'done' });
    });

    it('completes with the receipt shape the real Worker sends (derivative type nested in descriptor)', async () => {
      const leased = await queueSpeechAndLease('speech.synthesize');
      const audio = Buffer.from('RIFF-wav-data');
      const uploaded = await uploadSpeechDerivative(
        leased.jobId,
        leased.leaseToken,
        'audio/wav',
        audio,
      );
      expect(uploaded.response.status).toBe(200);
      // Exactly the fields of apps/worker SpeechWorkerDerivative: no top-level mimeType.
      const complete = await postJson(`/v1/workers/${WORKER}/jobs/${leased.jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          kind: 'speech.synthesize',
          sha256: uploaded.sha256,
          bytes: audio.length,
          localRef: 'speech-local-ref',
          descriptor: { mimeType: 'audio/wav', durationUs: 800_000 },
          speech: { durationUs: 800_000, timingSource: 'unavailable', words: [] },
        },
      });
      expect(complete.status).toBe(200);
      expect(database.jobDispatch.get(leased.jobId)).toMatchObject({ status: 'done' });
    });

    it('rejects a receipt that reports two different derivative types', async () => {
      const leased = await queueSpeechAndLease('speech.synthesize');
      const audio = Buffer.from('RIFF-wav-data');
      const uploaded = await uploadSpeechDerivative(
        leased.jobId,
        leased.leaseToken,
        'audio/wav',
        audio,
      );
      expect(uploaded.response.status).toBe(200);
      // Top-level says WAV (what the job expects), the nested descriptor says JSON: one of them is wrong.
      const complete = await postJson(`/v1/workers/${WORKER}/jobs/${leased.jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          kind: 'speech.synthesize',
          sha256: uploaded.sha256,
          bytes: audio.length,
          mimeType: 'audio/wav',
          descriptor: { mimeType: 'application/json' },
          speech: { durationUs: 800_000, timingSource: 'unavailable', words: [] },
        },
      });
      expect(complete.status).toBe(422);
      expect(database.jobDispatch.get(leased.jobId)).toMatchObject({ status: 'running' });
    });

    it('still rejects a receipt whose nested type does not match the job', async () => {
      const leased = await queueSpeechAndLease('speech.synthesize');
      const audio = Buffer.from('RIFF-wav-data');
      const uploaded = await uploadSpeechDerivative(
        leased.jobId,
        leased.leaseToken,
        'audio/wav',
        audio,
      );
      expect(uploaded.response.status).toBe(200);
      const complete = await postJson(`/v1/workers/${WORKER}/jobs/${leased.jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          kind: 'speech.synthesize',
          sha256: uploaded.sha256,
          bytes: audio.length,
          descriptor: { mimeType: 'application/json' },
          speech: { durationUs: 800_000, timingSource: 'unavailable', words: [] },
        },
      });
      expect(complete.status).toBe(422);
      expect(database.jobDispatch.get(leased.jobId)).toMatchObject({ status: 'running' });
    });

    it('requires valid synthesis timing and rejects speech writes after cancellation', async () => {
      const leased = await queueSpeechAndLease('speech.synthesize');
      const jobId = leased.jobId;
      const audio = Buffer.from('RIFF-wav-data');
      const uploaded = await uploadSpeechDerivative(jobId, leased.leaseToken, 'audio/wav', audio);
      expect(uploaded.response.status).toBe(200);
      orchestrator.requestCancel(jobId);
      const lateWrite = await uploadSpeechDerivative(jobId, leased.leaseToken, 'audio/wav', audio);
      expect(lateWrite.response.status).toBe(409);
      const completion = await postJson(`/v1/workers/${WORKER}/jobs/${jobId}/complete`, {
        leaseToken: leased.leaseToken,
        result: {
          kind: 'speech.synthesize',
          sha256: uploaded.sha256,
          bytes: audio.length,
          mimeType: 'audio/wav',
          speech: { durationUs: 800_000, timingSource: 'unavailable', words: [] },
        },
      });
      expect(completion.status).toBe(409);
      orchestrator.fail(WORKER, jobId, leased.leaseToken, 'canceled');
      expect(database.jobDispatch.get(jobId)).toMatchObject({
        status: 'cancelled',
        derivative: undefined,
      });
    });
  });

  describe('media.qc report on the complete route', () => {
    async function queueQcAndLease(id: string): Promise<{ leaseToken: string }> {
      await postJson(`/v1/workers/${WORKER}/hello`, { capabilities: ['media.qc'], assetIds: [] });
      database.jobDispatch.insert({
        id,
        kind: 'media.qc',
        jobType: 'media.qc',
        refId: 'ref-1',
        status: 'queued',
        createdAt: '2026-11-14T00:00:00.000Z',
        updatedAt: '2026-11-14T00:00:00.000Z',
        error: undefined,
        progress: 0,
        attempts: 0,
        workerId: undefined,
        leaseToken: undefined,
        leaseExpiresAt: undefined,
        cancelRequested: false,
        derivative: undefined,
        resultJson: undefined,
        profileId: undefined,
      });
      const response = await postJson(`/v1/workers/${WORKER}/leases`, { durationMs: 30_000 });
      return ((await response.json()) as { data: { leaseToken: string } }).data;
    }

    /** A report of about `bytes` JSON bytes, with the shape the Worker writes, padded with hard-cut findings. */
    function reportOfAtLeast(bytes: number): Record<string, unknown> {
      const findings: unknown[] = [];
      const report = {
        version: 1,
        reportId: 'qc-report-job-qc',
        createdAt: '2026-11-14T00:00:00.000Z',
        target: { kind: 'file', assetId: 'ref-1' },
        findings,
        notes: [],
        modelComprehensionGuaranteed: false,
      };
      while (Buffer.byteLength(JSON.stringify(report)) < bytes) {
        const index = findings.length + 1;
        findings.push({
          id: `qc-finding-${index}`,
          type: 'scene-cut',
          state: 'measured',
          severity: 'minor',
          startUs: index * 1000,
          endUs: index * 1000,
          label: 'Hard cut at 00:01.',
          measured: { score: 21.5 },
          fixable: false,
          evidenceIds: [],
        });
      }
      return report;
    }

    it('takes a report at the Worker size cap through the complete route and stores it', async () => {
      const leased = await queueQcAndLease('job-qc');
      // The Worker caps the report at 48 KB (MAX_QC_REPORT_BYTES in media-qc.ts); this is just under it.
      const body = {
        leaseToken: leased.leaseToken,
        result: { kind: 'media.qc', assetId: 'ref-1', report: reportOfAtLeast(47 * 1024) },
      };
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(64 * 1024);
      const completed = await postJson(`/v1/workers/${WORKER}/jobs/job-qc/complete`, body);
      expect(completed.status).toBe(200);
      expect(database.jobDispatch.get('job-qc')).toMatchObject({ status: 'done' });
    });

    it('refuses a complete body over the 64 KiB JSON limit, and the job stays running', async () => {
      const leased = await queueQcAndLease('job-qc');
      const completed = await postJson(`/v1/workers/${WORKER}/jobs/job-qc/complete`, {
        leaseToken: leased.leaseToken,
        result: { kind: 'media.qc', assetId: 'ref-1', report: reportOfAtLeast(65 * 1024) },
      });
      expect(completed.status).toBe(422);
      expect(database.jobDispatch.get('job-qc')).toMatchObject({ status: 'running' });
    });
  });

  it('turns a Worker-reported failure into a failed job with its message', async () => {
    const leased = await queueThumbnailAndLease();
    const response = await postJson(`/v1/workers/${WORKER}/jobs/job-http/fail`, {
      error: 'ffmpeg exited 1',
      leaseToken: leased.leaseToken,
    });
    expect(response.status).toBe(200);
    expect(database.jobDispatch.get('job-http')).toMatchObject({
      status: 'failed',
      error: 'ffmpeg exited 1',
    });
  });

  describe('AI completion route (PLAN-v4 §6b)', () => {
    const aiPath = `/v1/workers/${WORKER}/ai/complete`;
    const messages = [{ role: 'user', content: 'hi' }];
    let leaseToken = '';
    async function leaseForAi(profileId?: string): Promise<void> {
      leaseToken = (await queueThumbnailAndLease(profileId)).leaseToken;
    }

    it('refuses a wrong token before reading the body', async () => {
      const response = await call(aiPath, { method: 'POST', body: '{}' }, 'wrong-token');
      expect(response.status).toBe(401);
      expect(aiRequests).toEqual([]);
    });

    it('completes for the profile attached to the job, and ignores a profile named in the body', async () => {
      await leaseForAi('prof-saved');
      const response = await postJson(aiPath, {
        jobId: 'job-http',
        leaseToken,
        profileId: 'attacker-profile',
        messages,
        params: { temperature: 0.1, profileId: 'attacker-profile', model: 'attacker-model' },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: { text: '{"choices":[]}' } });
      expect(aiRequests).toHaveLength(1);
      expect(aiRequests[0]).toMatchObject({
        workerId: WORKER,
        jobId: 'job-http',
        profileId: 'prof-saved',
      });
      expect(aiRequests[0]?.body).toMatchObject({ messages, temperature: 0.1 });
      expect(JSON.stringify(aiRequests[0]?.body)).not.toContain('attacker');
    });

    it("refuses a request whose lease token is not the job's, with 409", async () => {
      await leaseForAi('prof-saved');
      const response = await postJson(aiPath, {
        jobId: 'job-http',
        leaseToken: 'not-the-lease',
        messages,
      });
      expect(response.status).toBe(409);
      expect(aiRequests).toEqual([]);
    });

    it('answers 403 when the job is leased to another Worker', async () => {
      await leaseForAi('prof-saved');
      const response = await postJson('/v1/workers/worker-other/ai/complete', {
        jobId: 'job-http',
        messages,
      });
      expect(response.status).toBe(403);
      expect(aiRequests).toEqual([]);
    });

    it('answers 409 once the job has finished, and never calls a provider', async () => {
      await leaseForAi('prof-saved');
      await postJson(`/v1/workers/${WORKER}/jobs/job-http/fail`, {
        error: 'stopped',
        leaseToken,
      });
      const response = await postJson(aiPath, { jobId: 'job-http', leaseToken, messages });
      expect(response.status).toBe(409);
      expect(aiRequests).toEqual([]);
    });

    it('answers 409 for a job that has no AI profile', async () => {
      await leaseForAi();
      const response = await postJson(aiPath, { jobId: 'job-http', leaseToken, messages });
      expect(response.status).toBe(409);
      expect(aiRequests).toEqual([]);
    });

    it('answers 404 for an unknown job and 422 for a malformed job id', async () => {
      await leaseForAi('prof-saved');
      expect((await postJson(aiPath, { jobId: 'missing-job', messages })).status).toBe(404);
      expect((await postJson(aiPath, { jobId: 'bad/id', messages })).status).toBe(422);
      expect(aiRequests).toEqual([]);
    });

    it('answers 413 for a request over the AI size limit, before any provider call', async () => {
      await leaseForAi('prof-saved');
      const oversized = JSON.stringify({
        jobId: 'job-http',
        messages: [{ role: 'user', content: 'x'.repeat(MAX_AI_REQUEST_BYTES) }],
      });
      const response = await call(aiPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversized,
      });
      expect(response.status).toBe(413);
      expect(aiRequests).toEqual([]);
    });

    it('passes the broker failure status and message through, with no credential', async () => {
      await leaseForAi('prof-saved');
      aiReply = { ok: false, status: 502, message: 'The provider could not be reached.' };
      const response = await postJson(aiPath, { jobId: 'job-http', leaseToken, messages });
      expect(response.status).toBe(502);
      const text = await response.text();
      expect(text).toContain('The provider could not be reached.');
      expect(text).not.toContain(TOKEN);
    });

    it('answers 409 for a cancelled job, and for a job whose lease has expired', async () => {
      await leaseForAi('prof-saved');
      const held = database.jobDispatch.get('job-http');
      if (held === undefined) throw new Error('expected the leased job');
      database.jobDispatch.save({ ...held, cancelRequested: true });
      expect((await postJson(aiPath, { jobId: 'job-http', leaseToken, messages })).status).toBe(
        409,
      );
      database.jobDispatch.save({
        ...held,
        cancelRequested: false,
        leaseExpiresAt: '2000-01-01T00:00:00.000Z',
      });
      expect((await postJson(aiPath, { jobId: 'job-http', leaseToken, messages })).status).toBe(
        409,
      );
      expect(aiRequests).toEqual([]);
    });

    it('answers 502 for a reply too large once its JSON envelope is counted', async () => {
      await leaseForAi('prof-saved');
      // Each backslash takes two bytes once the reply is written as JSON, so this text is under the
      // limit on its own and over it inside the envelope.
      aiReply = { ok: true, text: '\\'.repeat(MAX_AI_RESPONSE_BYTES / 2 + 1024) };
      expect((await postJson(aiPath, { jobId: 'job-http', leaseToken, messages })).status).toBe(
        502,
      );
    });

    it('answers a reply whose envelope is within the limit', async () => {
      await leaseForAi('prof-saved');
      aiReply = { ok: true, text: '\\'.repeat(MAX_AI_RESPONSE_BYTES / 2 - 1024) };
      expect((await postJson(aiPath, { jobId: 'job-http', leaseToken, messages })).status).toBe(
        200,
      );
    });

    it('stops the provider call when the Worker drops its connection', async () => {
      await leaseForAi('prof-saved');
      let providerCallEnded = false;
      holdAi = (request) =>
        new Promise<void>((resolve) => {
          request.signal?.addEventListener(
            'abort',
            () => {
              providerCallEnded = true;
              resolve();
            },
            { once: true },
          );
        });
      const dropped = new AbortController();
      const pending = call(aiPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId: 'job-http', leaseToken, messages }),
        signal: dropped.signal,
      });
      for (let attempt = 0; aiRequests.length === 0 && attempt < 200; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(aiRequests).toHaveLength(1);

      dropped.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      for (let attempt = 0; !providerCallEnded && attempt < 200; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(providerCallEnded).toBe(true);
    });

    it('dispatches the HTTP abort for an in-flight job cancel before durable settlement', async () => {
      await leaseForAi('prof-saved');
      const base = new URL('http://127.0.0.1:1234/v1');
      const profile = {
        id: 'prof-saved',
        provider: 'openai-compatible',
        modelId: 'local',
        baseUrl: base.href,
        secretHandleId: 'fixture-key',
        bindingDigest: endpointBindingDigest('prof-saved', base.origin, base.pathname),
        bindingSecretDigest: 'fixture-empty',
      };
      let abortAt = -1;
      let releaseHeaders: (() => void) | undefined;
      const providerFetch = vi.fn(async (_url: string, init: RequestInit) => {
        init.signal?.addEventListener(
          'abort',
          () => {
            abortAt = performance.now();
          },
          { once: true },
        );
        await new Promise<void>((resolve) => {
          releaseHeaders = resolve;
        });
        return new Response(JSON.stringify({ choices: [{ message: { content: 'late result' } }] }));
      });
      aiCompletionFixture = createWorkerCompletion(
        createProviderBroker({
          secrets: createMemorySecretStore(),
          store: {
            getProfile: (id) => (id === profile.id ? profile : undefined),
            isDisabledLegacy: () => false,
            secretVersion: () => 'fixture-empty',
            markCredentialUnavailable: () => undefined,
          },
          fetch: providerFetch,
        }),
      );
      const jobId = 'job-http';
      const pending = postJson(aiPath, { jobId, leaseToken, messages });
      try {
        await vi.waitFor(() => expect(releaseHeaders).toBeDefined());
        const requestedAt = performance.now();
        const ack = orchestrator.requestCancel(jobId);
        const acknowledgedAt = performance.now();
        expect(ack).toMatchObject({ ok: true, job: { cancelRequested: true, status: 'running' } });
        expect(abortAt).toBeGreaterThanOrEqual(requestedAt);
        expect(abortAt - requestedAt).toBeLessThan(500);
        expect(acknowledgedAt - requestedAt).toBeLessThan(500);
        console.info('worker job cancellation timing ms', {
          localAck: acknowledgedAt - requestedAt,
          httpAbort: abortAt - requestedAt,
        });
        releaseHeaders?.();
        const response = await pending;
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: AI_JOB_CANCELLED } });
        expect(orchestrator.get(jobId)).toMatchObject({ status: 'running', cancelRequested: true });
        orchestrator.fail(WORKER, jobId, leaseToken, 'canceled');
        expect(orchestrator.get(jobId)).toMatchObject({ status: 'cancelled' });
        expect(providerFetch).toHaveBeenCalledTimes(1);
      } finally {
        releaseHeaders?.();
      }
    });

    it('atomically aborts trackAiCompletion when cancelRequested is already set, eliminating the check-then-register race (6A-05)', async () => {
      await leaseForAi('prof-saved');
      const jobId = 'job-http';
      expect(orchestrator.requestCancel(jobId).ok).toBe(true);
      const controller = new AbortController();
      const dispose = orchestrator.trackAiCompletion(jobId, controller);
      try {
        expect(controller.signal.aborted).toBe(true);
      } finally {
        dispose();
      }
      const completeSpy = vi.fn(async () => ({ ok: true as const, text: 'should-not-run' }));
      aiCompletionFixture = completeSpy;
      const response = await postJson(aiPath, { jobId, leaseToken, messages });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: AI_JOB_CANCELLED } });
      expect(completeSpy).not.toHaveBeenCalled();
    });
  });
});
