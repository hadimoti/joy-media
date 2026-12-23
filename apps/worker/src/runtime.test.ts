import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type * as nodeFs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BoundedLog,
  JsonFileWorkerStore,
  StaticLocalAssetSourceRegistry,
  WorkerRuntime,
  detectMediaTools,
  getDeviceIdentity,
  localAssetSourcesFromEnvironment,
} from './runtime.js';
import type {
  RealThumbnailReceipt,
  SceneReconstructionReceipt,
  UnsupportedWorkerJobError,
} from './runtime.js';
import type { SpeechAvailability, SpeechModelRunner } from './local-speech.js';
import { ffmpegFilterPath, gpuDerivativeLocalRef, rnnoiseFilter } from './local-gpu.js';
import { encodeRgbaToPng } from './png-rgba.js';
import {
  adjustProductSideProfile,
  updateLogoContourAndRebuildScene,
  updateLogoContourVertex,
  type EditableLogoContour2D,
} from '@joy-media/job-protocol';
import {
  addPrimitiveNodeToScene,
  createDefaultEditableSceneDocument,
  exportSceneDocumentToGlb,
  importGlbToSceneDocument,
  updateSceneLight,
  updateSceneNodeTransform,
  validateSceneDocumentV1,
  type SceneDocumentV1,
} from '@joy-media/project-schema';
import { orbitCameraPose } from '@joy-media/camera-core';
import { renderHeadlessScene3D } from '@joy-media/renderer-headless';
import { renderFixture } from '@joy-media/export-core';

// Counts reads of the legacy provider file, which the Worker must never open. Every call passes through unchanged.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof nodeFs>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

// Independent of `process.cwd()` (which is `apps/worker` under `pnpm --filter @joy-media/worker
// test`, not the repo root) so this fixture resolves the same way from any invocation.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
describe('Worker runtime', () => {
  const originalJoyMediaHome = process.env.JOY_MEDIA_HOME;
  let isolatedJoyMediaHome = '';

  beforeEach(() => {
    isolatedJoyMediaHome = mkdtempSync(join(tmpdir(), 'joy-worker-home-'));
    process.env.JOY_MEDIA_HOME = isolatedJoyMediaHome;
  });

  afterEach(() => {
    if (originalJoyMediaHome === undefined) delete process.env.JOY_MEDIA_HOME;
    else process.env.JOY_MEDIA_HOME = originalJoyMediaHome;
    rmSync(isolatedJoyMediaHome, { recursive: true, force: true });
  });

  it('uses JOY_MEDIA_HOME for default state and derivative paths', () => {
    const identity = { workerId: 'home-worker', createdAt: '2026-01-01T00:00:00.000Z' };
    new JsonFileWorkerStore().save(identity);
    expect(existsSync(join(isolatedJoyMediaHome, 'worker-state.json'))).toBe(true);

    const derivativeDirectory = join(isolatedJoyMediaHome, 'derivatives');
    const localRef = 'thumb-home-worker';
    const bytes = Buffer.from('test thumbnail bytes');
    mkdirSync(derivativeDirectory, { recursive: true });
    writeFileSync(join(derivativeDirectory, `${localRef}.jpg`), bytes);
    const receipt: RealThumbnailReceipt = {
      kind: 'asset.thumbnail',
      assetId: 'asset-home-worker',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      localRef,
      descriptor: { mimeType: 'image/jpeg', width: 1, height: 1 },
    };
    const runtime = new WorkerRuntime(identity, {
      ffmpeg: false,
      ffprobe: false,
      comfy: false,
      mlDenoise: false,
      aiBroker: false,
    });

    expect(runtime.readDerivative(receipt)).toEqual(bytes);
  });

  it('fails closed before invoking the unsupported OpenRouter text job', async () => {
    const runtime = new WorkerRuntime(
      { workerId: 'provider-worker', createdAt: '2026-01-01T00:00:00.000Z' },
      { ffmpeg: false, ffprobe: false, comfy: false, mlDenoise: false, aiBroker: true },
    );

    await expect(
      runtime.run(
        {
          id: 'job-text.openrouter',
          type: 'text.openrouter',
          payload: { prompt: 'must not reach a provider' },
        },
        { cancelled: () => false, progress: async () => undefined },
      ),
    ).rejects.toMatchObject({
      name: 'UnsupportedWorkerJobError',
      code: 'JOB_TYPE_UNSUPPORTED',
      jobType: 'text.openrouter',
    } satisfies Partial<UnsupportedWorkerJobError>);
  });

  it.each(['video.runway', 'edit.higgsfield'])(
    'refuses the retired AI video job type %s as an unknown type',
    async (type) => {
      const runtime = new WorkerRuntime(
        { workerId: 'provider-worker', createdAt: '2026-01-01T00:00:00.000Z' },
        { ffmpeg: false, ffprobe: false, comfy: false, mlDenoise: false, aiBroker: true },
      );

      await expect(
        runtime.run(
          { id: `job-${type}`, type, payload: { prompt: 'must not reach a provider' } },
          { cancelled: () => false, progress: async () => undefined },
        ),
      ).rejects.toThrow(`unsupported Worker job ${type}`);
    },
  );

  it('advertises no retired AI video capability and keeps the core render export', () => {
    const runtime = new WorkerRuntime(
      { workerId: 'provider-worker', createdAt: '2026-01-01T00:00:00.000Z' },
      detectMediaTools(() => true, { aiBroker: true }),
      { downloadJobAsset: async () => undefined },
    );
    const capabilities = runtime.hello('win32', 'x64').capabilities;
    expect(capabilities).not.toContain('video.runway');
    expect(capabilities).not.toContain('edit.higgsfield');
    expect(capabilities).toContain('render.export');
    expect(capabilities).toContain('asset.thumbnail');
  });

  it('advertises GPU preview only while the local GPU preview host exists', () => {
    const identity = { workerId: 'gpu-preview-worker', createdAt: '2026-01-01T00:00:00.000Z' };
    const withHost = new WorkerRuntime(
      identity,
      detectMediaTools(() => false),
      {
        gpuPreviewAvailable: true,
      },
    );
    const withoutHost = new WorkerRuntime(
      identity,
      detectMediaTools(() => false),
      {
        gpuPreviewAvailable: false,
      },
    );
    expect(withHost.hello('win32', 'x64').capabilities).toContain('render.preview.gpu');
    expect(withoutHost.hello('win32', 'x64').capabilities).not.toContain('render.preview.gpu');
  });

  it('escapes a Windows RNNoise path for ffmpeg filter syntax', () => {
    const path = 'D:\\Users\\Example User\\models\\rnnoise\\mp.rnnn';
    expect(ffmpegFilterPath(path)).toBe("'D\\:/Users/Example User/models/rnnoise/mp.rnnn'");
    expect(rnnoiseFilter(path)).toBe("arnndn=m='D\\:/Users/Example User/models/rnnoise/mp.rnnn'");
  });

  it('bounds retained GPU references for project-scoped job IDs', () => {
    const jobId = `audio-denoise-${'project'.repeat(12)}-${'asset'.repeat(20)}`;
    const localRef = gpuDerivativeLocalRef(jobId, 'a'.repeat(64));
    expect(localRef).toMatch(/^gpu-[a-f0-9]{32}-[a-f0-9]{16}$/);
    expect(localRef.slice('gpu-'.length).length).toBeLessThanOrEqual(110);
  });

  it('persists device identity and advertises only detected capabilities', () => {
    const controlledEnvKeys = [
      'JOY_MEDIA_LOCAL_COMFY_URL',
      'JOY_MEDIA_LOCAL_ML_DENOISE',
      ...Object.keys(process.env).filter((key) => key.startsWith('JOY_MEDIA_SPEECH_')),
    ];
    const savedEnv = new Map<string, string | undefined>();
    for (const key of controlledEnvKeys) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    try {
      let saved: ReturnType<typeof getDeviceIdentity> | undefined;
      const store = {
        load: () => saved,
        save: (value: ReturnType<typeof getDeviceIdentity>) => {
          saved = value;
        },
      };
      const first = getDeviceIdentity(store, new Date('2026-01-01'));
      expect(getDeviceIdentity(store)).toEqual(first);
      const runtime = new WorkerRuntime(
        first,
        detectMediaTools((tool) => tool === 'ffmpeg' || tool === 'ffprobe'),
      );
      expect(runtime.hello('win32', 'x64').capabilities).toEqual(['asset.thumbnail', 'media.qc']);
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  it('bounds logs and cooperatively cancels jobs', async () => {
    const log = new BoundedLog(2);
    log.write('a');
    log.write('b');
    log.write('c');
    expect(log.lines()).toEqual(['b', 'c']);
    const runtime = new WorkerRuntime(
      { workerId: 'w', createdAt: 'now' },
      { ffmpeg: true, ffprobe: true, comfy: false, mlDenoise: false, aiBroker: false },
    );
    expect(
      (
        await runtime.run(
          { id: 'j', type: 'asset.thumbnail', assetId: 'asset-1' },
          { cancelled: () => true, progress: async () => undefined },
        )
      ).state,
    ).toBe('canceled');
  });
  it('creates a real bounded JPEG thumbnail and retains only an opaque local reference', async () => {
    const derivativeDirectory = mkdtempSync(join(tmpdir(), 'joy-media-derivatives-'));
    const source = join(
      repoRoot,
      'apps',
      'editor-web',
      'public',
      'media',
      'reference',
      'asset-intro.mp4',
    );
    const runtime = new WorkerRuntime(
      { workerId: 'worker-1', createdAt: '2026-07-22T00:00:00.000Z' },
      { ffmpeg: true, ffprobe: true, comfy: false, mlDenoise: false, aiBroker: false },
      {
        sources: new StaticLocalAssetSourceRegistry({ 'asset-intro': source }),
        derivativeDirectory,
      },
    );
    try {
      const updates: number[] = [];
      const result = await runtime.run(
        { id: 'job-real', type: 'asset.thumbnail', assetId: 'asset-intro' },
        {
          cancelled: () => false,
          progress: async (progress) => {
            updates.push(progress);
          },
        },
      );
      expect(result).toMatchObject({
        state: 'completed',
        result: {
          kind: 'asset.thumbnail',
          assetId: 'asset-intro',
          // asset-intro.mp4 is 1080x1920 (9:16, regenerated in T-R01), so scale=640:-2 gives 640x1138.
          descriptor: { mimeType: 'image/jpeg', width: 640, height: 1138 },
        },
      });
      if (result.state !== 'completed') throw new Error('real thumbnail was unexpectedly canceled');
      if (result.result.kind !== 'asset.thumbnail')
        throw new Error('real thumbnail returned the wrong receipt kind');
      expect(result.result.bytes).toBeGreaterThan(100);
      expect(result.result.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(result.result.localRef).toMatch(/^thumb-job-real-[a-f0-9]{16}$/);
      expect(existsSync(join(derivativeDirectory, `${result.result.localRef}.jpg`))).toBe(true);
      expect(JSON.stringify(result)).not.toContain(source);
      expect(updates).toEqual([5, 25, 75, 90, 100]);
    } finally {
      rmSync(derivativeDirectory, { recursive: true, force: true });
    }
  });
  it('cancels an in-flight real thumbnail and leaves no derivative behind', async () => {
    const derivativeDirectory = mkdtempSync(join(tmpdir(), 'joy-media-canceled-'));
    const source = join(
      repoRoot,
      'apps',
      'editor-web',
      'public',
      'media',
      'reference',
      'asset-intro.mp4',
    );
    const runtime = new WorkerRuntime(
      { workerId: 'worker-1', createdAt: '2026-07-22T00:00:00.000Z' },
      { ffmpeg: true, ffprobe: true, comfy: false, mlDenoise: false, aiBroker: false },
      {
        sources: new StaticLocalAssetSourceRegistry({ 'asset-intro': source }),
        derivativeDirectory,
      },
    );
    let canceled = false;
    try {
      await expect(
        runtime.run(
          { id: 'job-canceled', type: 'asset.thumbnail', assetId: 'asset-intro' },
          {
            cancelled: () => canceled,
            progress: async (progress) => {
              if (progress === 25) canceled = true;
            },
          },
        ),
      ).resolves.toEqual({ state: 'canceled' });
      expect(existsSync(derivativeDirectory)).toBe(true);
      expect(readdirSync(derivativeDirectory)).toEqual([]);
    } finally {
      rmSync(derivativeDirectory, { recursive: true, force: true });
    }
  });

  it('returns canceled, not completed, when a cancel lands after the export is encoded', async () => {
    const derivativeDirectory = mkdtempSync(join(tmpdir(), 'joy-media-late-cancel-'));
    const stagingDirectory = mkdtempSync(join(tmpdir(), 'joy-media-late-cancel-stage-'));
    const stagedSource = join(stagingDirectory, 'staged.mp4');
    const manifest = {
      projectId: 'project-late-cancel',
      revision: 1,
      width: 64,
      height: 36,
      frameRate: 30,
      durationUs: 100_000,
      preset: 'social-h264-aac',
    } as const;
    renderFixture(manifest, stagedSource);
    const runtime = new WorkerRuntime(
      { workerId: 'worker-1', createdAt: '2026-07-22T00:00:00.000Z' },
      { ffmpeg: true, ffprobe: true, comfy: false, mlDenoise: false, aiBroker: false },
      {
        derivativeDirectory,
        downloadJobAsset: async (_jobId, _leaseToken, destinationPath) => {
          copyFileSync(stagedSource, destinationPath);
        },
      },
    );
    // The export payload is typed loosely on the runtime job, so it is cast once here.
    const job = {
      id: 'job-late-cancel',
      type: 'render.export',
      assetId: 'asset-export',
      payload: {
        schemaVersion: 1,
        producer: 'browser-staged-preview-export',
        frameCount: 3,
        manifest,
      },
    } as unknown as Parameters<WorkerRuntime['run']>[0];
    let canceled = false;
    try {
      const result = await runtime.run(job, {
        cancelled: () => canceled,
        // Progress 80 is reported right after FFmpeg returns, before hashing and staging.
        progress: async (progress) => {
          if (progress === 80) canceled = true;
        },
      });
      expect(result).toEqual({ state: 'canceled' });
      expect(
        readdirSync(derivativeDirectory).filter(
          (entry) => !entry.startsWith('.joy-render-export-'),
        ),
      ).toEqual([]);
    } finally {
      rmSync(derivativeDirectory, { recursive: true, force: true });
      rmSync(stagingDirectory, { recursive: true, force: true });
    }
  }, 30_000);

  it('runs the Jobs-panel fixture thumbnail without FFmpeg or a local asset', async () => {
    const runtime = new WorkerRuntime(
      { workerId: 'worker-fixture', createdAt: '2026-08-16T00:00:00.000Z' },
      { ffmpeg: false, ffprobe: false, comfy: false, mlDenoise: false, aiBroker: false },
    );
    const updates: number[] = [];
    const result = await runtime.run(
      { id: 'job-fixture', type: 'fixture.thumbnail' },
      {
        cancelled: () => false,
        progress: async (progress) => {
          updates.push(progress);
        },
      },
    );
    expect(result).toEqual({
      state: 'completed',
      result: {
        kind: 'fixture.thumbnail',
        sha256: '78bf4c43aa7ab3a14c9f1e34f3333f9f612a08191affba3fb9c3e6de88378735',
        bytes: 14,
      },
    });
    expect(updates).toEqual([5, 50, 90, 100]);
  });
  it('keeps the Worker identity and carries older pairing fields over without reading them', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'joy-media-worker-')), 'state.json');
    writeFileSync(
      path,
      JSON.stringify({
        sessionToken: 'older-session',
        pendingPairing: { code: 'older-code', expiresAt: Date.now() + 60_000 },
      }),
    );
    const store = new JsonFileWorkerStore(path);
    const identity = getDeviceIdentity(store, new Date('2026-07-22T00:00:00.000Z'));

    const restarted = new JsonFileWorkerStore(path);
    expect(restarted.load()).toEqual(identity);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      identity,
      sessionToken: 'older-session',
      pendingPairing: { code: 'older-code' },
    });
  });

  it('treats a malformed or missing state file as having no identity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-media-worker-malformed-'));
    const path = join(dir, 'state.json');
    writeFileSync(path, '{ not json');
    expect(new JsonFileWorkerStore(path).load()).toBeUndefined();
    expect(new JsonFileWorkerStore(join(dir, 'missing.json')).load()).toBeUndefined();
  });

  it('keeps source paths local while advertising configured opaque IDs only', () => {
    const registry = localAssetSourcesFromEnvironment(
      JSON.stringify({ 'asset-campaign': 'D:\\private\\campaign.mp4' }),
      (sourcePath) => sourcePath === 'D:\\private\\campaign.mp4',
    );
    expect(registry?.assetIds()).toEqual(['asset-campaign']);
    expect(registry?.resolve('asset-campaign')).toBe('D:\\private\\campaign.mp4');
    expect(() => localAssetSourcesFromEnvironment('{"bad/id":"x"}', () => true)).toThrow(
      'invalid asset ID',
    );
    expect(() => localAssetSourcesFromEnvironment('{"asset-a":"x"}', () => false)).toThrow(
      'asset-a',
    );
  });

  it.runIf(
    existsSync(
      process.env.JOY_MEDIA_RNNOISE_MODEL?.trim() || '/opt/joy-media/data/rnnoise/cb.rnnn',
    ),
  )('runs audio.ml-denoise via ffmpeg arnndn when the licensed model is provisioned', async () => {
    const previous = process.env.JOY_MEDIA_LOCAL_ML_DENOISE;
    const previousModel = process.env.JOY_MEDIA_RNNOISE_MODEL;
    process.env.JOY_MEDIA_LOCAL_ML_DENOISE = '1';
    process.env.JOY_MEDIA_RNNOISE_MODEL = '/opt/joy-media/data/rnnoise/cb.rnnn';
    const derivativeDirectory = mkdtempSync(join(tmpdir(), 'joy-media-ml-'));
    const runtime = new WorkerRuntime(
      { workerId: 'worker-ml', createdAt: '2026-07-24T00:00:00.000Z' },
      { ffmpeg: true, ffprobe: true, comfy: false, mlDenoise: true, aiBroker: false },
      { derivativeDirectory },
    );
    try {
      const result = await runtime.run(
        { id: 'job-ml', type: 'audio.ml-denoise', payload: { fixture: true } },
        { cancelled: () => false, progress: async () => undefined },
      );
      expect(result.state).toBe('completed');
      if (result.state !== 'completed') return;
      expect(result.result.kind).toBe('audio.ml-denoise');
      if (result.result.kind !== 'audio.ml-denoise')
        throw new Error('expected the denoised audio receipt');
      expect(result.result.bytes).toBeGreaterThan(100);
      expect(runtime.readDerivative(result.result).byteLength).toBe(result.result.bytes);
    } finally {
      rmSync(derivativeDirectory, { recursive: true, force: true });
      if (previous === undefined) delete process.env.JOY_MEDIA_LOCAL_ML_DENOISE;
      else process.env.JOY_MEDIA_LOCAL_ML_DENOISE = previous;
      if (previousModel === undefined) delete process.env.JOY_MEDIA_RNNOISE_MODEL;
      else process.env.JOY_MEDIA_RNNOISE_MODEL = previousModel;
    }
  });

  it('fails closed instead of synthesizing audio when a selected source is unavailable', async () => {
    const runtime = new WorkerRuntime(
      { workerId: 'worker-audio-source', createdAt: '2026-07-24T00:00:00.000Z' },
      { ffmpeg: true, ffprobe: true, comfy: false, mlDenoise: true, aiBroker: false },
    );
    await expect(
      runtime.run(
        { id: 'job-missing-source', type: 'audio.ml-denoise', assetId: 'asset-private' },
        { cancelled: () => false, progress: async () => undefined },
      ),
    ).rejects.toThrow('local source unavailable');
  });

  it('advertises media.qc only with FFmpeg and FFprobe, and refuses it without them or an asset', async () => {
    const identity = { workerId: 'worker-qc', createdAt: '2026-11-14T00:00:00.000Z' };
    const without = new WorkerRuntime(identity, {
      ffmpeg: true,
      ffprobe: false,
      comfy: false,
      mlDenoise: false,
      aiBroker: false,
    });
    expect(without.hello('win32', 'x64').capabilities).not.toContain('media.qc');
    await expect(
      without.run(
        { id: 'job-qc-1', type: 'media.qc', assetId: 'asset-1' },
        { cancelled: () => false, progress: async () => undefined },
      ),
    ).rejects.toThrow('FFmpeg and FFprobe are required for media.qc');

    const withTools = new WorkerRuntime(identity, {
      ffmpeg: true,
      ffprobe: true,
      comfy: false,
      mlDenoise: false,
      aiBroker: false,
    });
    expect(withTools.hello('win32', 'x64').capabilities).toContain('media.qc');
    await expect(
      withTools.run(
        { id: 'job-qc-2', type: 'media.qc' },
        { cancelled: () => false, progress: async () => undefined },
      ),
    ).rejects.toThrow('media.qc requires an input asset');
    await expect(
      withTools.run(
        { id: 'job-qc-3', type: 'media.qc', assetId: 'asset-1' },
        { cancelled: () => false, progress: async () => undefined },
      ),
    ).rejects.toThrow('asset asset-1 is not available on this Worker');
  });

  it('advertises only configured ready speech models and reads a verified speech derivative', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-worker-speech-'));
    const runner: SpeechModelRunner = {
      runner: { command: process.execPath, prefixArgs: [] },
      modelPath: root,
      scriptPath: join(root, 'runner.py'),
    };
    const speech: SpeechAvailability = {
      transcribe: runner,
      synthesis: { 'kokoro-82m': runner, 'chatterbox-fa': runner },
    };
    const runtime = new WorkerRuntime(
      { workerId: 'speech-worker', createdAt: '2026-11-22T00:00:00.000Z' },
      { ffmpeg: false, ffprobe: false, comfy: false, mlDenoise: false, aiBroker: false, speech },
      { derivativeDirectory: root },
    );
    try {
      const capabilities = runtime.hello('win32', 'x64').capabilities;
      expect(capabilities).toContain('speech.transcribe');
      expect(capabilities).toContain('speech.synthesize');
      expect(capabilities).toContain('speech.model.kokoro-82m');
      expect(capabilities).toContain('speech.model.chatterbox-fa');
      const bytes = Buffer.from('{"transcript":true}');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const localRef = `speech-job-${sha256.slice(0, 16)}`;
      writeFileSync(join(root, `${localRef}.json`), bytes);
      expect(
        runtime.readDerivative({
          kind: 'speech.transcribe',
          sha256,
          bytes: bytes.length,
          localRef,
          descriptor: { mimeType: 'application/json' },
        }),
      ).toEqual(bytes);
      expect(() =>
        runtime.readDerivative({
          kind: 'speech.transcribe',
          sha256: '0'.repeat(64),
          bytes: bytes.length,
          localRef,
          descriptor: { mimeType: 'application/json' },
        }),
      ).toThrow('integrity check failed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses the desktop-validated consent envelope and skips source reads for built-in synthesis', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-worker-speech-consent-'));
    const runner: SpeechModelRunner = {
      runner: { command: process.execPath, prefixArgs: ['-e', 'process.exit(1)'] },
      modelPath: root,
      scriptPath: join(root, 'runner.py'),
    };
    const downloadJobAsset = vi.fn(async () => {
      throw new Error('built-in synthesis must not read a source');
    });
    const runtime = new WorkerRuntime(
      { workerId: 'speech-consent-worker', createdAt: '2026-11-22T00:00:00.000Z' },
      {
        ffmpeg: false,
        ffprobe: false,
        comfy: false,
        mlDenoise: false,
        aiBroker: false,
        speech: { synthesis: { 'kokoro-82m': runner } },
      },
      { derivativeDirectory: root, downloadJobAsset },
    );
    const base = {
      id: 'speech-consent',
      type: 'speech.synthesize',
      assetId: 'speech-output',
      leaseToken: 'lease-speech-consent',
      payload: {
        schemaVersion: 1,
        language: 'en-US',
        modelId: 'kokoro-82m',
        text: 'Hello',
        purpose: 'general',
      },
    } as const;
    const options = { cancelled: () => false, progress: async () => undefined };
    await expect(runtime.run(base, options)).rejects.toThrow(
      'Speech synthesis consent is required',
    );
    let acceptedError: unknown;
    try {
      await runtime.run(
        {
          ...base,
          payload: {
            ...base.payload,
            worker: { consent: { acknowledged: true, purpose: 'general' } },
          },
        },
        options,
      );
    } catch (error) {
      acceptedError = error;
    }
    expect(acceptedError).toBeInstanceOf(Error);
    expect((acceptedError as Error).message).not.toContain('consent');
    expect(downloadJobAsset).not.toHaveBeenCalled();
    rmSync(root, { recursive: true, force: true });
  });

  it('asks the desktop for a mask job source that is not in its own registry, before the runner starts', async () => {
    const staged: string[] = [];
    const runtime = new WorkerRuntime(
      { workerId: 'worker-mask', createdAt: '2026-11-22T00:00:00.000Z' },
      { ffmpeg: true, ffprobe: true, comfy: false, mlDenoise: false, aiBroker: false },
      {
        downloadJobAsset: async (jobId, leaseToken, destinationPath) => {
          staged.push(`${jobId}:${leaseToken}`);
          writeFileSync(destinationPath, Buffer.from('source'));
        },
      },
    );
    // Reach the private tools bag so the runner is a command that fails at once.
    (runtime as unknown as { tools: Record<string, unknown> }).tools['masking'] = {
      image: { command: process.execPath, prefixArgs: ['-e', 'process.exit(3)'] },
    };
    const job = {
      id: 'job-mask-1',
      type: 'mask.image',
      assetId: 'asset-1',
      leaseToken: 'lease-1',
      payload: { mode: 'subject' },
    } as unknown as Parameters<WorkerRuntime['run']>[0];
    await expect(
      runtime.run(job, { cancelled: () => false, progress: async () => undefined }),
    ).rejects.toThrow();
    expect(staged).toEqual(['job-mask-1:lease-1']);
  }, 30_000);

  it('uses and cleans a short masking staging directory for a long logical job ID', async () => {
    let stagingDirectory = '';
    const runtime = new WorkerRuntime(
      { workerId: 'worker-mask-long', createdAt: '2026-11-22T00:00:00.000Z' },
      {
        ffmpeg: true,
        ffprobe: true,
        comfy: false,
        mlDenoise: false,
        aiBroker: false,
        masking: { image: { command: process.execPath, prefixArgs: [] } },
      },
      {
        downloadJobAsset: async (_jobId, _leaseToken, destinationPath) => {
          stagingDirectory = dirname(destinationPath);
          throw new Error('fixture staging stopped');
        },
      },
    );
    const job = {
      id: `job-${'long-'.repeat(30)}`,
      type: 'mask.image',
      assetId: 'asset-1',
      leaseToken: 'lease-1',
      payload: { mode: 'subject' },
    } as unknown as Parameters<WorkerRuntime['run']>[0];
    await expect(
      runtime.run(job, { cancelled: () => false, progress: async () => undefined }),
    ).rejects.toThrow('fixture staging stopped');
    expect(stagingDirectory).not.toBe('');
    expect(existsSync(stagingDirectory)).toBe(false);
    expect(basename(stagingDirectory)).toMatch(/^joy-media-mask-[A-Za-z0-9]{6}$/);
  });

  it('cancels a media.qc job before it runs anything', async () => {
    const runtime = new WorkerRuntime(
      { workerId: 'worker-qc-cancel', createdAt: '2026-11-14T00:00:00.000Z' },
      { ffmpeg: true, ffprobe: true, comfy: false, mlDenoise: false, aiBroker: false },
      { sources: new StaticLocalAssetSourceRegistry({ 'asset-1': 'unused-source.mp4' }) },
    );
    await expect(
      runtime.run(
        { id: 'job-qc-4', type: 'media.qc', assetId: 'asset-1' },
        { cancelled: () => true, progress: async () => undefined },
      ),
    ).resolves.toEqual({ state: 'canceled' });
  });

  it('advertises GPU capabilities only when local env is set', () => {
    const previous = process.env.JOY_MEDIA_LOCAL_ML_DENOISE;
    const previousModel = process.env.JOY_MEDIA_RNNOISE_MODEL;
    delete process.env.JOY_MEDIA_LOCAL_ML_DENOISE;
    delete process.env.JOY_MEDIA_RNNOISE_MODEL;
    const runtime = new WorkerRuntime(
      { workerId: 'w', createdAt: 'now' },
      { ffmpeg: true, ffprobe: true, comfy: true, mlDenoise: true, aiBroker: false },
    );
    try {
      expect(runtime.hello('linux', 'x64').capabilities).toEqual([
        'asset.thumbnail',
        'media.qc',
        'image.comfy',
      ]);
    } finally {
      if (previous === undefined) delete process.env.JOY_MEDIA_LOCAL_ML_DENOISE;
      else process.env.JOY_MEDIA_LOCAL_ML_DENOISE = previous;
      if (previousModel === undefined) delete process.env.JOY_MEDIA_RNNOISE_MODEL;
      else process.env.JOY_MEDIA_RNNOISE_MODEL = previousModel;
    }
  });
});

describe('Worker AI text jobs through the desktop broker', () => {
  const identity = { workerId: 'broker-worker', createdAt: '2026-01-01T00:00:00.000Z' };
  const progress = async () => undefined;

  beforeEach(() => {
    vi.mocked(readFileSync).mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('advertises the LM Studio text capability only when the desktop broker is available', () => {
    const withBroker = new WorkerRuntime(
      identity,
      detectMediaTools(() => false, { aiBroker: true }),
    );
    const withoutBroker = new WorkerRuntime(
      identity,
      detectMediaTools(() => false),
    );
    expect(withBroker.hello('win32', 'x64').capabilities).toContain('text.lm-studio');
    expect(withoutBroker.hello('win32', 'x64').capabilities).not.toContain('text.lm-studio');
  });

  it('sends the prompt through the broker and returns only the reply text', async () => {
    const calls: Array<{ jobId: string; leaseToken: string; input: unknown }> = [];
    const worker = new WorkerRuntime(
      identity,
      detectMediaTools(() => false, { aiBroker: true }),
      {
        completeAi: async (jobId, leaseToken, input) => {
          calls.push({ jobId, leaseToken, input });
          return 'reply from the desktop';
        },
      },
    );

    const outcome = await worker.run(
      {
        id: 'job-text-1',
        type: 'text.lm-studio',
        leaseToken: 'lease-1',
        payload: { prompt: 'hi', model: 'chosen-by-the-desktop' },
      },
      { cancelled: () => false, progress },
    );

    expect(outcome).toEqual({
      state: 'completed',
      result: {
        kind: 'text',
        jobId: 'job-text-1',
        provider: 'lm-studio',
        text: 'reply from the desktop',
      },
    });
    expect(calls).toEqual([
      {
        jobId: 'job-text-1',
        leaseToken: 'lease-1',
        input: { messages: [{ role: 'user', content: 'hi' }] },
      },
    ]);
    expect(JSON.stringify(calls)).not.toContain('chosen-by-the-desktop');
  });

  it('refuses an AI text job without the broker before any request is sent', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const worker = new WorkerRuntime(
      identity,
      detectMediaTools(() => false),
    );

    await expect(
      worker.run(
        {
          id: 'job-no-broker',
          type: 'text.lm-studio',
          leaseToken: 'lease-2',
          payload: { prompt: 'hi' },
        },
        { cancelled: () => false, progress },
      ),
    ).rejects.toThrow('AI text jobs need the desktop app broker on this Worker');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never reads the legacy provider file', async () => {
    const worker = new WorkerRuntime(
      identity,
      detectMediaTools(() => false, { aiBroker: true }),
      {
        completeAi: async () => 'ok',
      },
    );

    await worker.run(
      {
        id: 'job-no-file',
        type: 'text.lm-studio',
        leaseToken: 'lease-3',
        payload: { prompt: 'hi' },
      },
      { cancelled: () => false, progress },
    );

    const providerFileReads = vi
      .mocked(readFileSync)
      .mock.calls.filter(([path]) => String(path).endsWith('ai-providers.json'));
    expect(providerFileReads).toEqual([]);
  });
});

function silhouetteIoU(
  rgbaA: Uint8Array,
  rgbaB: Uint8Array,
  alphaThreshold = 128,
): {
  readonly iou: number;
  readonly countA: number;
  readonly countB: number;
  readonly widthPxA: number;
  readonly widthPxB: number;
} {
  let intersection = 0;
  let union = 0;
  let countA = 0;
  let countB = 0;
  const side = Math.round(Math.sqrt(rgbaA.length / 4));
  let minXA = side,
    maxXA = -1,
    minXB = side,
    maxXB = -1;
  for (let i = 0; i < rgbaA.length / 4; i += 1) {
    const x = i % side;
    const a = (rgbaA[i * 4 + 3] ?? 0) >= alphaThreshold;
    const b = (rgbaB[i * 4 + 3] ?? 0) >= alphaThreshold;
    if (a) {
      countA += 1;
      if (x < minXA) minXA = x;
      if (x > maxXA) maxXA = x;
    }
    if (b) {
      countB += 1;
      if (x < minXB) minXB = x;
      if (x > maxXB) maxXB = x;
    }
    if (a && b) intersection += 1;
    if (a || b) union += 1;
  }
  return {
    iou: union === 0 ? 0 : intersection / union,
    countA,
    countB,
    widthPxA: maxXA >= minXA ? maxXA - minXA + 1 : 0,
    widthPxB: maxXB >= minXB ? maxXB - minXB + 1 : 0,
  };
}

function buildSyntheticProductGroundTruth(): SceneDocumentV1 {
  let doc = createDefaultEditableSceneDocument('gt-product');
  doc = updateSceneLight(doc, 'ambient-light', { intensity: 0.45 });
  doc = updateSceneLight(doc, 'directional-light', { intensity: 1.5, translation: [3, 5, 5] });
  const body = addPrimitiveNodeToScene(doc, {
    spec: {
      kind: 'cylinder',
      radiusTop: 0.24,
      radiusBottom: 0.28,
      height: 0.62,
      radialSegments: 32,
    },
    nodeId: 'gt-body',
    meshId: 'gt-body-mesh',
    materialId: 'gt-body-mat',
    translation: [0, -0.06, 0],
    color: [0.08, 0.34, 0.88],
    metallicFactor: 0.25,
    roughnessFactor: 0.28,
  });
  doc = body.scene;
  const cap = addPrimitiveNodeToScene(doc, {
    spec: {
      kind: 'cylinder',
      radiusTop: 0.14,
      radiusBottom: 0.15,
      height: 0.18,
      radialSegments: 24,
    },
    nodeId: 'gt-cap',
    meshId: 'gt-cap-mesh',
    materialId: 'gt-cap-mat',
    translation: [0, 0.34, 0],
    color: [0.92, 0.72, 0.18],
    metallicFactor: 0.7,
    roughnessFactor: 0.22,
  });
  doc = cap.scene;
  doc = updateSceneNodeTransform(doc, 'main-camera', {
    translation: [0, 0, 2.15],
    rotation: [0, 0, 0],
  });
  return {
    ...doc,
    nodes: {
      ...doc.nodes,
      'main-camera': {
        ...doc.nodes['main-camera']!,
        camera: {
          projection: 'perspective',
          verticalFovDeg: 38,
          near: 0.05,
          far: 100,
          target: [0, 0, 0],
        },
      },
    },
  };
}

function makePersianLogoPng(): {
  readonly png: Buffer;
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
} {
  const width = 64;
  const height = 48;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const loopD = Math.hypot(x - 42, y - 22);
      const inLoop = loopD <= 10 && loopD >= 4;
      const inBowl =
        Math.hypot((x - 19) / 11, (y - 25) / 9) <= 1 &&
        Math.hypot((x - 19) / 11, (y - 25) / 9) >= 0.45 &&
        y >= 20;
      const inDot = Math.hypot(x - 19, y - 10) <= 2.5;
      if (inLoop || inBowl || inDot) {
        const o = (y * width + x) * 4;
        rgba[o] = 230;
        rgba[o + 1] = 175;
        rgba[o + 2] = 55;
        rgba[o + 3] = 255;
      }
    }
  }
  return { png: encodeRgbaToPng(rgba, width, height), rgba, width, height };
}

describe('SCENE-03-T2 offline scene.reconstructFromImage runner (OF-124 / OF-125)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('advertises scene.reconstructFromImage only when enabled and rejects oversize or symlinked PNGs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-scene-bounds-'));
    const smallPng = makePersianLogoPng();
    const pngPath = join(dir, 'logo.png');
    writeFileSync(pngPath, smallPng.png);
    const linkPath = join(dir, 'logo-link.png');
    let symlinkCreated = false;
    try {
      symlinkSync(pngPath, linkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const runtime = new WorkerRuntime(
      { workerId: 'worker-scene-cap', createdAt: '2026-12-10T00:00:00.000Z' },
      detectMediaTools(() => false),
      {
        sceneReconstructionAvailable: true,
        derivativeDirectory: join(dir, 'deriv'),
        sources: new StaticLocalAssetSourceRegistry({
          'logo-1': pngPath,
          ...(symlinkCreated ? { 'logo-link': linkPath } : {}),
        }),
      },
    );
    try {
      expect(runtime.hello('win32', 'x64').capabilities).toContain('scene.reconstructFromImage');
      // Reject oversize pixel count before allocation
      await expect(
        runtime.run(
          {
            id: 'job-too-big',
            type: 'scene.reconstructFromImage',
            assetId: 'logo-1',
            payload: {
              schemaVersion: 1,
              imageAssetId: 'logo-1',
              mode: 'alpha-logo',
              alphaThreshold: 128,
              extrusionDepth: 0.2,
              bevelSize: 0.02,
              maxInputPixels: 100,
            },
          },
          { cancelled: () => false, progress: async () => undefined },
        ),
      ).rejects.toThrow(/maxInputPixels/);
      if (symlinkCreated) {
        await expect(
          runtime.run(
            {
              id: 'job-symlink',
              type: 'scene.reconstructFromImage',
              assetId: 'logo-link',
              payload: {
                schemaVersion: 1,
                imageAssetId: 'logo-link',
                mode: 'alpha-logo',
                alphaThreshold: 128,
                extrusionDepth: 0.2,
                bevelSize: 0.02,
                maxInputPixels: 65_536,
              },
            },
            { cancelled: () => false, progress: async () => undefined },
          ),
        ).rejects.toThrow(/symlink|aliased/i);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes offline alpha-logo reconstruction from local PNG with contour edit & oblique relight parity', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('Network call forbidden');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const dir = mkdtempSync(join(tmpdir(), 'joy-scene-logo-'));
    const derivDir = join(dir, 'deriv');
    const logo = makePersianLogoPng();
    const logoPath = join(dir, 'persian-logo.png');
    writeFileSync(logoPath, logo.png);

    const runtime = new WorkerRuntime(
      { workerId: 'worker-logo', createdAt: '2026-12-10T00:00:00.000Z' },
      detectMediaTools(() => false),
      {
        sceneReconstructionAvailable: true,
        derivativeDirectory: derivDir,
        sources: new StaticLocalAssetSourceRegistry({ 'persian-logo': logoPath }),
      },
    );
    try {
      const outcome = await runtime.run(
        {
          id: 'job-logo-1',
          type: 'scene.reconstructFromImage',
          assetId: 'persian-logo',
          payload: {
            schemaVersion: 1,
            imageAssetId: 'persian-logo',
            mode: 'alpha-logo',
            alphaThreshold: 128,
            extrusionDepth: 0.22,
            bevelSize: 0.02,
            maxInputPixels: 262_144,
          },
        },
        { cancelled: () => false, progress: async () => undefined },
      );
      expect(outcome.state).toBe('completed');
      if (outcome.state !== 'completed') return;
      const receipt = outcome.result as SceneReconstructionReceipt;
      expect(receipt.kind).toBe('scene.reconstructFromImage');
      expect(receipt.mode).toBe('alpha-logo');
      expect(receipt.descriptor.outerLoopCount).toBeGreaterThanOrEqual(3);
      expect(receipt.descriptor.holeLoopCount).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(receipt)).not.toContain(logoPath);

      const scene = JSON.parse(
        Buffer.from(runtime.readDerivative(receipt)).toString('utf8'),
      ) as SceneDocumentV1;
      expect(validateSceneDocumentV1(scene)).toBe(true);

      // Verify front silhouette IoU matches source PNG mask before contour edit
      const logoLongest = Math.max(logo.width, logo.height);
      const frontDist = logo.height / logoLongest / (2 * Math.tan((38 * Math.PI) / 360)) + 0.22 / 2;
      const frontPose = orbitCameraPose({
        target: [0, 0, 0],
        azimuthRad: 0,
        elevationRad: 0,
        distance: frontDist,
      });
      const frontCamScene = updateSceneNodeTransform(scene, 'main-camera', {
        translation: frontPose.position,
        rotation: frontPose.rotationEuler,
      });
      const renderFrontLogo = renderHeadlessScene3D({
        scene: frontCamScene,
        width: logo.width,
        height: logo.height,
        background: { r: 0, g: 0, b: 0, a: 0 },
      });
      expect(silhouetteIoU(renderFrontLogo.pixels, logo.rgba).iou).toBeGreaterThan(0.75);

      // Render oblique shaded frame before and after contour edit + relight
      const obliquePose = orbitCameraPose({
        target: [0, 0, 0],
        azimuthRad: 0.55,
        elevationRad: 0.25,
        distance: 1.85,
      });
      const obliqueScene = updateSceneNodeTransform(scene, 'main-camera', {
        translation: obliquePose.position,
        rotation: obliquePose.rotationEuler,
      });
      const renderBefore = renderHeadlessScene3D({
        scene: obliqueScene,
        width: 96,
        height: 96,
        background: { r: 0, g: 0, b: 0, a: 0 },
      });
      const contour = (
        scene as unknown as { reconstructionMetadata: { contour: EditableLogoContour2D } }
      ).reconstructionMetadata.contour;
      const outer = contour.loops.find((l) => l.kind === 'outer')!;
      const editedContour = updateLogoContourVertex(contour, outer.id, 0, [
        outer.points[0]![0] + 0.1,
        outer.points[0]![1] + 0.08,
      ]);
      const editedScene = updateSceneLight(
        updateLogoContourAndRebuildScene(obliqueScene, editedContour),
        'key-light',
        { intensity: 2.8, translation: [-4, 4, 4] },
      );
      const renderAfter = renderHeadlessScene3D({
        scene: editedScene,
        width: 96,
        height: 96,
        background: { r: 0, g: 0, b: 0, a: 0 },
      });
      expect(renderAfter.pixels).not.toEqual(renderBefore.pixels);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconstructs product-turntable 3D scene offline, labels unseen surfaces, passes held-out silhouette checks, edits side profile, and exports GLB', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('Network call forbidden');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const httpSpy = vi.spyOn(http, 'request').mockImplementation(() => {
      throw new Error('HTTP egress forbidden');
    });
    const httpsSpy = vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error('HTTPS egress forbidden');
    });

    const dir = mkdtempSync(join(tmpdir(), 'joy-scene-product-'));
    const derivDir = join(dir, 'deriv');
    const gt = buildSyntheticProductGroundTruth();
    const renderView = (doc: SceneDocumentV1, azimuthRad: number) => {
      const camPos = doc.nodes['main-camera']!.translation;
      const distance = Math.hypot(camPos[0], camPos[1], camPos[2]) || 2.15;
      const pose = orbitCameraPose({ target: [0, 0, 0], azimuthRad, elevationRad: 0, distance });
      const staticDoc: SceneDocumentV1 = { ...doc, animations: [] };
      const viewDoc = updateSceneNodeTransform(staticDoc, 'main-camera', {
        translation: pose.position,
        rotation: pose.rotationEuler,
      });
      return renderHeadlessScene3D({
        scene: viewDoc,
        width: 96,
        height: 96,
        background: { r: 0, g: 0, b: 0, a: 0 },
      });
    };

    const gtFront = renderView(gt, 0);
    const gtSide = renderView(gt, Math.PI / 2);
    const gtBack = renderView(gt, Math.PI);
    const frontPngPath = join(dir, 'product-front.png');
    writeFileSync(frontPngPath, encodeRgbaToPng(gtFront.pixels, 96, 96));

    const runtime = new WorkerRuntime(
      { workerId: 'worker-product', createdAt: '2026-12-10T00:00:00.000Z' },
      detectMediaTools(() => false),
      {
        sceneReconstructionAvailable: true,
        derivativeDirectory: derivDir,
        sources: new StaticLocalAssetSourceRegistry({ 'product-front': frontPngPath }),
      },
    );

    try {
      const outcome = await runtime.run(
        {
          id: 'job-product-1',
          type: 'scene.reconstructFromImage',
          assetId: 'product-front',
          payload: {
            schemaVersion: 1,
            imageAssetId: 'product-front',
            mode: 'product-turntable',
            alphaThreshold: 128,
            maxInputPixels: 262_144,
            depthScale: 0.44,
            turntableFrames: 8,
            turntableDurationSec: 4,
            cameraElevationDeg: 10,
            seed: 7,
          },
        },
        { cancelled: () => false, progress: async () => undefined },
      );
      expect(outcome.state).toBe('completed');
      if (outcome.state !== 'completed') return;
      const receipt = outcome.result as SceneReconstructionReceipt;
      expect(receipt.mode).toBe('product-turntable');
      expect(receipt.descriptor.estimatedUnseenSurfaces).toBe(true);
      expect(receipt.descriptor.artistReviewRequired).toBe(true);

      const rawScene = JSON.parse(
        Buffer.from(runtime.readDerivative(receipt)).toString('utf8'),
      ) as SceneDocumentV1 & {
        futureProductField?: string;
      };
      const scene = { ...rawScene, futureProductField: 'kept' } as SceneDocumentV1;
      expect(validateSceneDocumentV1(scene)).toBe(true);

      const meta = (scene as unknown as { reconstructionMetadata: Record<string, unknown> })
        .reconstructionMetadata;
      const nodeMeta = (
        scene.nodes['product-node'] as unknown as {
          reconstructionMetadata: Record<string, unknown>;
        }
      ).reconstructionMetadata;
      expect(meta.estimatedUnseenSurfaces).toBe(true);
      expect(meta.surfaceConfidence).toBe('estimated-unseen');
      expect(meta.artistReviewRequired).toBe(true);
      expect(meta.observedFrontRegion).toMatchObject({ width: 96, height: 96 });
      expect((meta.unseenFaceIndices as number[]).length).toBeGreaterThan(0);
      expect(nodeMeta.surfaceConfidence).toBe('estimated-unseen');
      expect(scene.animations?.[0]?.id).toBe('turntable-orbit-360');
      expect(scene.nodes['key-light']).toBeDefined();
      expect(scene.nodes['fill-light']).toBeDefined();
      expect(scene.nodes['rim-light']).toBeDefined();

      // Assess reconstruction vs held-out synthetic front, side, and back silhouettes
      const reconFront = renderView(scene, 0);
      const reconSide = renderView(scene, Math.PI / 2);
      const reconBack = renderView(scene, Math.PI);
      const frontMetrics = silhouetteIoU(reconFront.pixels, gtFront.pixels);
      const sideMetrics = silhouetteIoU(reconSide.pixels, gtSide.pixels);
      const backMetrics = silhouetteIoU(reconBack.pixels, gtBack.pixels);
      expect(frontMetrics.iou).toBeGreaterThan(0.75);
      expect(sideMetrics.iou).toBeGreaterThan(0.35);
      expect(backMetrics.iou).toBeGreaterThan(0.7);

      // Verify animated turntable orbit frames show real PNG colors & specular highlights
      const anim0 = renderHeadlessScene3D({ scene, width: 96, height: 96, timeSec: 0 });
      const anim1 = renderHeadlessScene3D({ scene, width: 96, height: 96, timeSec: 1.0 });
      const anim2 = renderHeadlessScene3D({ scene, width: 96, height: 96, timeSec: 2.0 });
      expect(anim0.pixels).not.toEqual(anim1.pixels);
      expect(anim1.pixels).not.toEqual(anim2.pixels);
      let bluePixels = 0;
      let goldPixels = 0;
      for (let i = 0; i < reconFront.pixels.length; i += 4) {
        if (reconFront.pixels[i + 3]! < 128) continue;
        const r = reconFront.pixels[i]!;
        const g = reconFront.pixels[i + 1]!;
        const b = reconFront.pixels[i + 2]!;
        if (b > r + 40) bluePixels += 1;
        if (r > b + 40 && g > b + 20) goldPixels += 1;
      }
      expect(bluePixels).toBeGreaterThan(50);
      expect(goldPixels).toBeGreaterThan(15);

      // Artist-adjustable side/depth profile edit preserves unknown fields & updates side silhouette
      const thickened = adjustProductSideProfile(scene, {
        depthScale: 0.78,
        backBulgeRatio: 1.15,
      });
      expect((thickened as unknown as Record<string, unknown>).futureProductField).toBe('kept');
      const reconSideThick = renderView(thickened, Math.PI / 2);
      const thickSideMetrics = silhouetteIoU(reconSideThick.pixels, reconSide.pixels);
      expect(thickSideMetrics.widthPxA).toBeGreaterThan(thickSideMetrics.widthPxB);

      // GLB round-trip preserves reconstructionMetadata
      const glb = exportSceneDocumentToGlb(thickened);
      const reimported = importGlbToSceneDocument(glb);
      expect(reimported.parsedGlb.validationIssues).toEqual([]);
      expect(
        (reimported.scene as unknown as Record<string, unknown>).reconstructionMetadata,
      ).toBeDefined();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(httpSpy).not.toHaveBeenCalled();
      expect(httpsSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
