import {
  createReadStream,
  constants,
  lstatSync,
  existsSync,
  linkSync,
  mkdirSync,
  rmSync,
  readFileSync,
  renameSync,
  writeFileSync,
  mkdtempSync,
} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { DerivativeFile } from './control-plane-client.js';
import { setTimeout as sleep } from 'node:timers/promises';
import type { WorkerCapability, WorkerHello, WorkerModelInventory } from '@joy-media/job-protocol';
import { WORKER_PROTOCOL_VERSION } from '@joy-media/job-protocol';
import { getJoyMediaHome } from '@joy-media/project-persistence/joy-media-home';
import {
  readGpuDerivative,
  runAudioMlDenoiseJob,
  runImageComfyJob,
  type LocalGpuReceipt,
} from './local-gpu.js';
import {
  runBrokerTextJob,
  WorkerAiCancelledError,
  type BrokerCompletion,
  type LocalAiReceipt,
} from './local-ai.js';
import {
  maskingAvailabilityFromEnvironment,
  readMaskDerivative,
  runMaskingJob,
  type MaskingAvailability,
  type MaskWorkerDerivative,
} from './local-masking.js';
import {
  readUpscaleDerivative,
  runUpscaleJob,
  upscalingAvailabilityFromEnvironment,
  type UpscaleWorkerDerivative,
  type UpscalingAvailability,
} from './local-upscaling.js';
import { executeLeasedExportAsync, exportJobPayload } from './export-job.js';
import { classifyExportDiskSpaceError, isDiskSpaceError } from './disk-space.js';
import { runMediaQc, type MediaQcReceipt } from './media-qc.js';
import { verifyExport } from '@joy-media/export-core';
import type { SpeechConsentRequest } from '@joy-media/job-protocol';
import {
  readSpeechDerivative,
  runSpeechJob,
  speechAvailabilityFromEnvironment,
  SpeechWorkerError,
  type SpeechAvailability,
  type SpeechWorkerDerivative,
} from './local-speech.js';
import {
  readSceneReconstructionDerivative,
  runSceneReconstructionJob,
  type SceneReconstructionReceipt,
} from './scene-reconstruction-runner.js';

export interface DeviceIdentity {
  readonly workerId: string;
  readonly createdAt: string;
}
export interface IdentityStore {
  load(): DeviceIdentity | undefined;
  save(identity: DeviceIdentity): void;
}

/**
 * The Worker's identity is the only thing this file is read for. A Worker under the desktop app
 * authenticates with its per-run token alone, so no session token is read or written here. Pairing and
 * session fields that older builds stored are neither read nor deleted: `save` carries them over unchanged.
 */
export class JsonFileWorkerStore implements IdentityStore {
  constructor(private readonly path = join(getJoyMediaHome(), 'worker-state.json')) {}

  load(): DeviceIdentity | undefined {
    const identity = this.read().identity;
    return isDeviceIdentity(identity) ? identity : undefined;
  }

  save(identity: DeviceIdentity): void {
    this.write({ ...this.read(), identity });
  }

  private read(): Record<string, unknown> {
    if (!existsSync(this.path)) return {};
    try {
      const value: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    } catch {
      // Missing, locked, or malformed state legitimately reads as "no state".
      return {};
    }
  }

  private write(state: Record<string, unknown>): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const temporaryPath = `${this.path}.tmp-${randomUUID()}`;
    writeFileSync(temporaryPath, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporaryPath, this.path);
  }
}
export function getDeviceIdentity(store: IdentityStore, now = new Date()): DeviceIdentity {
  const existing = store.load();
  if (existing !== undefined) return existing;
  const identity = { workerId: `worker-${randomUUID()}`, createdAt: now.toISOString() };
  store.save(identity);
  return identity;
}
export class BoundedLog {
  readonly #lines: string[] = [];
  constructor(private readonly limit = 200) {}
  write(line: string): void {
    this.#lines.push(line);
    if (this.#lines.length > this.limit) this.#lines.splice(0, this.#lines.length - this.limit);
  }
  lines(): readonly string[] {
    return [...this.#lines];
  }
}
export interface ToolAvailability {
  readonly ffmpeg: boolean;
  readonly ffprobe: boolean;
  /** Local ComfyUI (or JOY_MEDIA_LOCAL_COMFY_URL) on the Worker PC — ADR-0018. */
  readonly comfy: boolean;
  /** Local ML denoise tool/env on the Worker PC — ADR-0018. */
  readonly mlDenoise: boolean;
  /** Whether the desktop app broker relays AI text jobs for this Worker (PLAN-v4 §6b). */
  readonly aiBroker: boolean;
  /** Explicit local model runners; omitted means masking is unavailable. */
  readonly masking?: MaskingAvailability;
  /** Explicit image/video upscaling runners; omitted means enhancement is unavailable. */
  readonly upscaling?: UpscalingAvailability;
  /** Preinstalled offline speech models; absent means speech is unavailable. */
  readonly speech?: SpeechAvailability;
}

/** A queued provider job cannot run until the API can durably verify its result. */
export class UnsupportedWorkerJobError extends Error {
  readonly code = 'JOB_TYPE_UNSUPPORTED';

  constructor(readonly jobType: string) {
    super(`${jobType} is unavailable until its durable Worker result contract is implemented`);
    this.name = 'UnsupportedWorkerJobError';
  }
}

const UNSUPPORTED_PROVIDER_JOB_TYPES = new Set(['text.openrouter']);

/** Private mapping held only by the Worker; it is never serialized to the API. */
export interface LocalAssetSourceRegistry {
  assetIds(): readonly string[];
  resolve(assetId: string): string | undefined;
}

export class StaticLocalAssetSourceRegistry implements LocalAssetSourceRegistry {
  readonly #paths = new Map<string, string>();

  constructor(entries: Readonly<Record<string, string>>) {
    for (const [assetId, sourcePath] of Object.entries(entries))
      this.#paths.set(assetId, sourcePath);
  }
  assetIds(): readonly string[] {
    return [...this.#paths.keys()].sort();
  }
  resolve(assetId: string): string | undefined {
    return this.#paths.get(assetId);
  }
}

/**
 * Parses the Worker-only `JOY_MEDIA_LOCAL_ASSETS_JSON` map. Paths stay in this
 * process: hello advertises only the opaque IDs and the API never receives a
 * value from this map. Invalid or missing local files fail closed instead of
 * advertising an asset the Worker cannot actually process.
 */
export function localAssetSourcesFromEnvironment(
  value: string | undefined,
  exists: (path: string) => boolean = existsSync,
): LocalAssetSourceRegistry | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('JOY_MEDIA_LOCAL_ASSETS_JSON must be a JSON object');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('JOY_MEDIA_LOCAL_ASSETS_JSON must be a JSON object');
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 1_000)
    throw new Error('JOY_MEDIA_LOCAL_ASSETS_JSON must contain 1–1000 assets');
  const sources: Record<string, string> = {};
  for (const [assetId, sourcePath] of entries) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(assetId))
      throw new Error('JOY_MEDIA_LOCAL_ASSETS_JSON has an invalid asset ID');
    if (typeof sourcePath !== 'string' || sourcePath.length === 0 || !exists(sourcePath))
      throw new Error(`Worker source is unavailable for asset ${assetId}`);
    sources[assetId] = sourcePath;
  }
  return new StaticLocalAssetSourceRegistry(sources);
}
/**
 * What this Worker can run. A Worker under the desktop app holds no provider key. Its AI text jobs go
 * through the desktop broker, which the app's local token enables (PLAN-v4 §6b).
 */
export function detectMediaTools(
  run: (tool: string) => boolean = canRun,
  options: { readonly aiBroker?: boolean } = {},
): ToolAvailability {
  const comfyUrl = (process.env.JOY_MEDIA_LOCAL_COMFY_URL ?? '').trim();
  return {
    ffmpeg: run('ffmpeg'),
    ffprobe: run('ffprobe'),
    // Opt-in: owner PC has ComfyUI listening locally (never the VPS).
    comfy: comfyUrl.length > 0,
    // Opt-in: owner PC has ML denoise tooling installed.
    mlDenoise: (process.env.JOY_MEDIA_LOCAL_ML_DENOISE ?? '').trim() === '1',
    aiBroker: options.aiBroker === true,
    masking: maskingAvailabilityFromEnvironment(),
    upscaling: upscalingAvailabilityFromEnvironment(),
    speech: speechAvailabilityFromEnvironment(process.env),
  };
}

function canRun(tool: string): boolean {
  const result = spawnSync(tool, ['-version'], { shell: false, stdio: 'ignore' });
  return result.status === 0;
}

function isDeviceIdentity(value: unknown): value is DeviceIdentity {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Record<string, unknown>).workerId === 'string' &&
    typeof (value as Record<string, unknown>).createdAt === 'string'
  );
}
export class WorkerRuntime {
  readonly log = new BoundedLog();
  constructor(
    readonly identity: DeviceIdentity,
    readonly tools: ToolAvailability,
    private readonly options: {
      readonly sources?: LocalAssetSourceRegistry;
      readonly derivativeDirectory?: string;
      readonly gpuPreviewAvailable?: boolean;
      readonly sceneReconstructionAvailable?: boolean;
      readonly downloadJobAsset?: (
        jobId: string,
        leaseToken: string | undefined,
        destinationPath: string,
      ) => Promise<void>;
      readonly completeAi?: BrokerCompletion;
    } = {},
  ) {}
  hello(platform: string, architecture: string): WorkerHello {
    const capabilities: WorkerCapability[] = [];
    const inventory = modelInventory(this.tools.upscaling, this.tools.masking);
    if (this.tools.ffmpeg && this.tools.ffprobe) capabilities.push('asset.thumbnail');
    if (this.tools.ffmpeg && this.tools.ffprobe && this.options.downloadJobAsset !== undefined)
      capabilities.push('render.export');
    if (this.tools.ffmpeg && this.tools.ffprobe) capabilities.push('media.qc');
    if (this.options.gpuPreviewAvailable === true) capabilities.push('render.preview.gpu');
    if (this.options.sceneReconstructionAvailable === true)
      capabilities.push('scene.reconstructFromImage');
    if (this.tools.comfy) capabilities.push('image.comfy');
    if (this.tools.ffprobe && this.tools.upscaling?.image?.modelReady === true)
      capabilities.push('upscale.image');
    if (this.tools.ffprobe && this.tools.upscaling?.image !== undefined)
      capabilities.push('model.manage');
    if (this.tools.ffprobe && this.tools.masking?.image !== undefined)
      capabilities.push('mask.image');
    if (this.tools.ffprobe && this.tools.masking?.video !== undefined)
      capabilities.push('mask.video');
    if (this.tools.mlDenoise && mlDenoiseRunnable()) capabilities.push('audio.ml-denoise');
    if (this.tools.aiBroker) capabilities.push('text.lm-studio');
    if (
      this.tools.speech?.transcribe !== undefined ||
      this.tools.speech?.transcribeFa !== undefined
    )
      capabilities.push('speech.transcribe');
    const synthesis = this.tools.speech?.synthesis ?? {};
    if (Object.keys(synthesis).length > 0) capabilities.push('speech.synthesize');
    for (const modelId of Object.keys(synthesis))
      capabilities.push(`speech.model.${modelId}` as WorkerCapability);
    return {
      protocolVersion: WORKER_PROTOCOL_VERSION,
      workerId: this.identity.workerId,
      workerVersion: '0.1.0',
      platform,
      architecture,
      capabilities,
      localAssetIds: this.localAssetIds(),
      maxConcurrentJobs: 1,
      ...(inventory === undefined ? {} : { modelInventory: inventory }),
    };
  }
  async run(
    job: {
      readonly id: string;
      readonly type: string;
      readonly assetId?: string;
      readonly leaseToken?: string;
      readonly payload?: {
        readonly prompt?: string;
        readonly model?: string;
        readonly negativePrompt?: string;
        readonly imageAssetId?: string;
        readonly mode?: 'alpha-logo' | 'product-turntable' | 'rigged-humanoid';
        readonly imageConsentGranted?: boolean;
        readonly alphaThreshold?: number;
        readonly extrusionDepth?: number;
        readonly bevelSize?: number;
        readonly maxInputPixels?: number;
        readonly bevelSegments?: number;
        readonly depthScale?: number;
        readonly turntableFrames?: number;
        readonly turntableDurationSec?: number;
        readonly cameraElevationDeg?: number;
        readonly seed?: number;
        readonly fixture?: boolean;
        readonly schemaVersion?: number;
        readonly language?: 'fa-IR' | 'en-US';
        readonly modelId?: string;
        readonly text?: string;
        readonly purpose?: 'general' | 'personal-noncommercial';
        readonly voiceId?: string;
        readonly worker?: { readonly consent?: SpeechConsentRequest };
        readonly params?: Record<string, unknown>;
      };
    },
    options: {
      readonly cancelled: () => boolean;
      readonly progress: (progress: number) => Promise<void>;
    },
  ): Promise<
    | {
        readonly state: 'completed';
        readonly result: WorkerDerivativeReceipt;
      }
    | { readonly state: 'canceled' }
  > {
    if (UNSUPPORTED_PROVIDER_JOB_TYPES.has(job.type)) throw new UnsupportedWorkerJobError(job.type);
    if (job.type === 'fixture.thumbnail') return this.runFixtureThumbnail(job.id, options);
    if (job.type === 'scene.reconstructFromImage') {
      if (options.cancelled()) return { state: 'canceled' };
      const payloadAssetId =
        typeof job.payload?.imageAssetId === 'string' ? job.payload.imageAssetId : undefined;
      if (
        job.assetId !== undefined &&
        payloadAssetId !== undefined &&
        job.assetId !== payloadAssetId
      ) {
        throw new Error('scene.reconstructFromImage assetId does not match payload.imageAssetId');
      }
      const resolvedAssetId = payloadAssetId ?? job.assetId;
      if (resolvedAssetId === undefined) {
        throw new Error('scene.reconstructFromImage requires an input image asset');
      }
      const registeredSource = this.options.sources?.resolve(resolvedAssetId);
      if (registeredSource === undefined && this.options.downloadJobAsset === undefined) {
        throw new Error(`local source unavailable for asset ${resolvedAssetId}`);
      }
      const derivativeDirectory =
        this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      const tempDir = mkdtempSync(join(tmpdir(), 'joy-scene-recon-'));
      this.log.write(`job ${job.id} started (scene.reconstructFromImage)`);
      try {
        const sourcePath =
          registeredSource ?? (await this.stageDownloadedSource(job.id, job.leaseToken, tempDir));
        const result = await runSceneReconstructionJob({
          jobId: job.id,
          assetId: resolvedAssetId,
          sourcePath,
          payload: job.payload,
          derivativeDirectory,
          cancelled: options.cancelled,
          progress: options.progress,
        });
        this.log.write(`job ${job.id} completed`);
        return { state: 'completed', result };
      } catch (error) {
        if (error instanceof Error && error.message === 'canceled') {
          this.log.write(`job ${job.id} canceled`);
          return { state: 'canceled' };
        }
        throw error;
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
    if (job.type === 'speech.transcribe' || job.type === 'speech.synthesize') {
      if (this.tools.speech === undefined)
        throw new SpeechWorkerError(
          'SETUP_REQUIRED',
          'Local speech setup is required on this Worker',
        );
      const derivativeDirectory =
        this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      this.log.write(`job ${job.id} started (${job.type})`);
      try {
        const result = await runSpeechJob({
          jobId: job.id,
          jobType: job.type,
          payload: job.payload,
          availability: this.tools.speech,
          derivativeDirectory,
          cancelled: options.cancelled,
          progress: options.progress,
          ...(job.assetId === undefined || job.assetId === 'speech-output'
            ? {}
            : { assetId: job.assetId }),
          ...(job.leaseToken === undefined ? {} : { leaseToken: job.leaseToken }),
          ...(job.payload?.worker?.consent === undefined
            ? {}
            : { consent: job.payload.worker.consent }),
          ...(this.options.downloadJobAsset === undefined
            ? {}
            : { downloadJobAsset: this.options.downloadJobAsset }),
        });
        this.log.write(`job ${job.id} completed`);
        return { state: 'completed', result };
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'CANCELED') {
          this.log.write(`job ${job.id} canceled`);
          return { state: 'canceled' };
        }
        throw error;
      }
    }
    if (job.type === 'render.export') {
      if (!this.tools.ffmpeg || !this.tools.ffprobe)
        throw new Error('FFmpeg and FFprobe are required for render.export');
      if (job.assetId === undefined) throw new Error('render.export requires a staged input asset');
      if (this.options.downloadJobAsset === undefined)
        throw new Error('render.export requires a staged source downloader');
      if (options.cancelled()) return { state: 'canceled' };
      const payload = exportJobPayload(job.payload);
      const derivativeDirectory =
        this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      mkdirSync(derivativeDirectory, { recursive: true });
      const tempDir = mkdtempSync(join(derivativeDirectory, '.joy-render-export-'));
      const sourcePath = join(tempDir, 'source.mp4');
      const outputPath = join(tempDir, 'export.mp4');
      this.log.write(`job ${job.id} started (render.export)`);
      try {
        await options.progress(5);
        await this.options.downloadJobAsset(job.id, job.leaseToken, sourcePath);
        await options.progress(40);
        await executeLeasedExportAsync(
          { complete: () => undefined },
          this.identity.workerId,
          job.id,
          { sourcePath, payload },
          outputPath,
          job.leaseToken,
          { cancelled: options.cancelled },
        );
        await options.progress(80);
        // The export returning does not mean the job is still wanted: a cancel can land during the encode's tail.
        if (options.cancelled()) {
          this.log.write(`job ${job.id} canceled`);
          return { state: 'canceled' };
        }
        const { sha256, bytes } = await hashFile(outputPath);
        if (bytes < 1) throw new Error('render.export output is empty');
        const localRef = `export-${job.id}-${sha256.slice(0, 16)}`;
        const finalOutput = join(derivativeDirectory, `${localRef}.mp4`);
        await options.progress(90);
        const verified = verifyExport(outputPath, payload.manifest.videoCodec);
        await options.progress(100);
        if (options.cancelled()) {
          this.log.write(`job ${job.id} canceled`);
          return { state: 'canceled' };
        }
        // Publish without replacing any existing entry; retain staging until cleanup ownership is safe.
        try {
          linkSync(outputPath, finalOutput);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          if (!(await matchesExistingExport(finalOutput, bytes, sha256, options.cancelled)))
            throw error;
          if (options.cancelled()) return { state: 'canceled' };
        }
        this.log.write(`job ${job.id} completed`);
        return {
          state: 'completed',
          result: {
            kind: 'render.export',
            assetId: job.assetId,
            sha256,
            bytes,
            localRef,
            descriptor: {
              mimeType: 'video/mp4',
              width: verified.width,
              height: verified.height,
              durationUs: verified.durationUs,
            },
          },
        };
      } catch (error) {
        if (error instanceof Error && error.message === 'canceled') {
          this.log.write(`job ${job.id} canceled`);
          return { state: 'canceled' };
        }
        if (isDiskSpaceError(error)) {
          rmSync(tempDir, { recursive: true, force: true });
          const diskError = classifyExportDiskSpaceError(error);
          this.log.write(`job ${job.id} failed (ENOSPC)`);
          throw diskError;
        }
        throw error;
      }
    }
    if (job.type === 'media.qc') {
      if (!this.tools.ffmpeg || !this.tools.ffprobe)
        throw new Error('FFmpeg and FFprobe are required for media.qc');
      if (job.assetId === undefined) throw new Error('media.qc requires an input asset');
      if (options.cancelled()) return { state: 'canceled' };
      const registeredSource = this.options.sources?.resolve(job.assetId);
      if (registeredSource === undefined && this.options.downloadJobAsset === undefined)
        throw new Error(`asset ${job.assetId} is not available on this Worker`);
      const tempDir = mkdtempSync(join(tmpdir(), `joy-media-qc-${job.id}-`));
      this.log.write(`job ${job.id} started (media.qc)`);
      try {
        // A local-route job's source is not in this Worker's registry, so the desktop serves its bytes.
        const sourcePath =
          registeredSource ?? (await this.stageDownloadedSource(job.id, job.leaseToken, tempDir));
        const result = await runMediaQc({
          jobId: job.id,
          assetId: job.assetId,
          sourcePath,
          payload: job.payload,
          cancelled: options.cancelled,
          progress: options.progress,
        });
        this.log.write(`job ${job.id} completed`);
        return { state: 'completed', result };
      } catch (error) {
        if (error instanceof Error && error.message === 'canceled') {
          this.log.write(`job ${job.id} canceled`);
          return { state: 'canceled' };
        }
        throw error;
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
    if (job.type === 'upscale.image' || job.type === 'upscale.video') {
      if (!this.tools.ffprobe) throw new Error('FFprobe is required for upscaling outputs');
      if (job.assetId === undefined) throw new Error(job.type + ' requires an input asset');
      const sourcePath = this.options.sources?.resolve(job.assetId);
      if (sourcePath === undefined)
        throw new Error('local source unavailable for asset ' + job.assetId);
      const derivativeDirectory =
        this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      this.log.write('job ' + job.id + ' started (' + job.type + ')');
      try {
        const result = await runUpscaleJob({
          jobId: job.id,
          type: job.type,
          assetId: job.assetId,
          sourcePath,
          payload: job.payload,
          availability: this.tools.upscaling ?? {},
          derivativeDirectory,
          cancelled: options.cancelled,
          progress: options.progress,
        });
        this.log.write('job ' + job.id + ' completed');
        return { state: 'completed', result };
      } catch (error) {
        if (error instanceof Error && error.message === 'canceled') {
          this.log.write('job ' + job.id + ' canceled');
          return { state: 'canceled' };
        }
        throw error;
      }
    }
    if (job.type === 'mask.image' || job.type === 'mask.video') {
      if (!this.tools.ffprobe) throw new Error('FFprobe is required for masking outputs');
      const runner =
        job.type === 'mask.image' ? this.tools.masking?.image : this.tools.masking?.video;
      if (runner === undefined) throw new Error(`${job.type} is not enabled on this Worker`);
      if (job.assetId === undefined) throw new Error(`${job.type} requires an input asset`);
      const registeredSource = this.options.sources?.resolve(job.assetId);
      if (registeredSource === undefined && this.options.downloadJobAsset === undefined)
        throw new Error(`local source unavailable for asset ${job.assetId}`);
      if (options.cancelled()) return { state: 'canceled' };
      const derivativeDirectory =
        this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      const tempDir = mkdtempSync(join(tmpdir(), 'joy-media-mask-'));
      this.log.write(`job ${job.id} started (${job.type})`);
      try {
        // A local-route job's source is not in this Worker's registry, so the desktop serves its bytes.
        const sourcePath =
          registeredSource ?? (await this.stageDownloadedSource(job.id, job.leaseToken, tempDir));
        const result = await runMaskingJob({
          jobId: job.id,
          type: job.type,
          assetId: job.assetId,
          sourcePath,
          payload: job.payload,
          runner,
          derivativeDirectory,
          cancelled: options.cancelled,
          progress: options.progress,
        });
        this.log.write(`job ${job.id} completed`);
        return { state: 'completed', result };
      } catch (error) {
        if (error instanceof Error && error.message === 'canceled') {
          this.log.write(`job ${job.id} canceled`);
          return { state: 'canceled' };
        }
        throw error;
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
    if (job.type === 'image.comfy') {
      if (!this.tools.comfy) throw new Error('ComfyUI is not enabled on this Worker');
      if (options.cancelled()) return { state: 'canceled' };
      const derivativeDirectory =
        this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      this.log.write(`job ${job.id} started (image.comfy)`);
      try {
        const sourcePath =
          job.assetId === undefined ? undefined : this.options.sources?.resolve(job.assetId);
        const result = await runImageComfyJob({
          jobId: job.id,
          ...(job.assetId === undefined ? {} : { assetId: job.assetId }),
          ...(sourcePath === undefined ? {} : { sourcePath }),
          derivativeDirectory,
          cancelled: options.cancelled,
          progress: options.progress,
        });
        this.log.write(`job ${job.id} completed`);
        return { state: 'completed', result };
      } catch (error) {
        if (error instanceof Error && error.message === 'canceled') {
          this.log.write(`job ${job.id} canceled`);
          return { state: 'canceled' };
        }
        throw error;
      }
    }
    if (job.type === 'audio.ml-denoise') {
      if (!this.tools.mlDenoise) throw new Error('ML denoise is not enabled on this Worker');
      if (options.cancelled()) return { state: 'canceled' };
      const derivativeDirectory =
        this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      this.log.write(`job ${job.id} started (audio.ml-denoise)`);
      try {
        const sourcePath =
          job.assetId === undefined ? undefined : this.options.sources?.resolve(job.assetId);
        if (job.assetId !== undefined && sourcePath === undefined)
          throw new Error(`local source unavailable for asset ${job.assetId}`);
        if (job.assetId === undefined && job.payload?.fixture !== true)
          throw new Error('audio.ml-denoise requires a selected local asset');
        const result = await runAudioMlDenoiseJob({
          jobId: job.id,
          ...(job.assetId === undefined ? {} : { assetId: job.assetId }),
          ...(sourcePath === undefined ? {} : { sourcePath }),
          derivativeDirectory,
          cancelled: options.cancelled,
          progress: options.progress,
        });
        this.log.write(`job ${job.id} completed`);
        return { state: 'completed', result };
      } catch (error) {
        if (error instanceof Error && error.message === 'canceled') {
          this.log.write(`job ${job.id} canceled`);
          return { state: 'canceled' };
        }
        throw error;
      }
    }
    // AI text jobs go through the desktop broker, which holds the job's profile and its key (PLAN-v4 §6b).
    if (job.type === 'text.lm-studio') {
      const complete = this.options.completeAi;
      if (!this.tools.aiBroker || complete === undefined || job.leaseToken === undefined)
        throw new Error('AI text jobs need the desktop app broker on this Worker');
      if (options.cancelled()) return { state: 'canceled' };
      this.log.write(`job ${job.id} started (${job.type})`);
      try {
        const result = await runBrokerTextJob({
          jobId: job.id,
          leaseToken: job.leaseToken,
          prompt: job.payload?.prompt ?? '',
          ...(job.payload?.params === undefined ? {} : { params: job.payload.params }),
          complete,
          progress: options.progress,
        });
        if (options.cancelled()) return { state: 'canceled' };
        this.log.write(`job ${job.id} completed`);
        return { state: 'completed', result };
      } catch (error) {
        if (error instanceof WorkerAiCancelledError) return { state: 'canceled' };
        throw error;
      }
    }
    if (job.type !== 'asset.thumbnail' || job.assetId === undefined)
      throw new Error(`unsupported Worker job ${job.type}`);
    if (!this.tools.ffmpeg || !this.tools.ffprobe)
      throw new Error('FFmpeg and FFprobe are required');
    if (options.cancelled()) return { state: 'canceled' };
    const registeredSource = this.options.sources?.resolve(job.assetId);
    if (registeredSource === undefined && this.options.downloadJobAsset === undefined)
      throw new Error(`asset ${job.assetId} is not available on this Worker`);
    const tempDir = mkdtempSync(join(tmpdir(), `joy-media-${job.id}-`));
    const temporaryOutput = join(tempDir, 'thumbnail.jpg');
    this.log.write(`job ${job.id} started`);
    try {
      if (options.cancelled()) return { state: 'canceled' };
      await options.progress(5);
      // A local-route job's source is not in this Worker's registry, so the desktop serves its bytes.
      const sourcePath =
        registeredSource ?? (await this.stageDownloadedSource(job.id, job.leaseToken, tempDir));
      await options.progress(25);
      const outcome = await runBounded(
        'ffmpeg',
        [
          '-y',
          '-nostdin',
          '-v',
          'error',
          '-ss',
          '0',
          '-i',
          sourcePath,
          '-frames:v',
          '1',
          '-vf',
          'scale=640:-2:force_original_aspect_ratio=decrease',
          '-q:v',
          '3',
          temporaryOutput,
        ],
        options.cancelled,
      );
      if (outcome.state === 'cancelled' || options.cancelled()) {
        this.log.write(`job ${job.id} canceled`);
        return { state: 'canceled' };
      }
      if (outcome.state === 'failed')
        throw new Error(
          `ffmpeg could not create a thumbnail (exit ${outcome.exitCode ?? 'signal'})`,
        );
      await options.progress(75);
      const descriptor = probeThumbnail(temporaryOutput);
      await options.progress(90);
      const bytes = readFileSync(temporaryOutput);
      if (bytes.length < 1) throw new Error('thumbnail output is empty');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const localRef = `thumb-${job.id}-${sha256.slice(0, 16)}`;
      const derivativeDirectory =
        this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      mkdirSync(derivativeDirectory, { recursive: true });
      const finalOutput = join(derivativeDirectory, `${localRef}.jpg`);
      rmSync(finalOutput, { force: true });
      renameSync(temporaryOutput, finalOutput);
      await options.progress(100);
      this.log.write(`job ${job.id} completed`);
      return {
        state: 'completed',
        result: {
          kind: 'asset.thumbnail',
          assetId: job.assetId,
          sha256,
          bytes: bytes.length,
          localRef,
          descriptor,
        },
      };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  private async stageDownloadedSource(
    jobId: string,
    leaseToken: string | undefined,
    tempDir: string,
  ): Promise<string> {
    const download = this.options.downloadJobAsset;
    if (download === undefined) throw new Error('no source downloader is configured');
    const path = join(tempDir, 'source');
    await download(jobId, leaseToken, path);
    return path;
  }

  private async runFixtureThumbnail(
    jobId: string,
    options: {
      readonly cancelled: () => boolean;
      readonly progress: (progress: number) => Promise<void>;
    },
  ): Promise<
    | { readonly state: 'completed'; readonly result: FixtureThumbnailReceipt }
    | { readonly state: 'canceled' }
  > {
    if (options.cancelled()) return { state: 'canceled' };
    const bytes = Buffer.from('P6\n1 1\n255\n\x20\x80\xe0', 'binary');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const tempDir = mkdtempSync(join(tmpdir(), `joy-media-fixture-${jobId}-`));
    try {
      const output = join(tempDir, 'thumbnail.ppm');
      writeFileSync(output, bytes, { mode: 0o600 });
      await options.progress(5);
      if (options.cancelled()) return { state: 'canceled' };
      await options.progress(50);
      await options.progress(90);
      if (options.cancelled()) return { state: 'canceled' };
      await options.progress(100);
      this.log.write(`job ${jobId} completed (fixture.thumbnail)`);
      return {
        state: 'completed',
        result: { kind: 'fixture.thumbnail', sha256, bytes: bytes.length },
      };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  localAssetIds(): readonly string[] {
    return this.options.sources?.assetIds() ?? [];
  }

  /**
   * Re-checks a retained export by reading it in pieces, and returns its path for upload. An export
   * can be far larger than memory, so it is never read into a single buffer here.
   */
  async derivativeFile(result: WorkerDerivativeReceipt): Promise<DerivativeFile> {
    if (result.kind !== 'render.export')
      throw new Error('only export derivatives are sent from a file');
    const directory = this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
    const path = join(directory, `${result.localRef}.mp4`);
    const hashed = await hashFile(path);
    if (hashed.bytes !== result.bytes || hashed.sha256 !== result.sha256)
      throw new Error('retained export derivative integrity check failed');
    return { path, bytes: hashed.bytes };
  }

  /** Reads a retained derivative only after re-checking its receipt integrity. */
  readDerivative(result: WorkerDerivativeReceipt): Uint8Array {
    if (result.kind === 'scene.reconstructFromImage') {
      const directory = this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      return readSceneReconstructionDerivative(directory, result);
    }
    if (result.kind === 'mask.image' || result.kind === 'mask.video') {
      const directory = this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      return readMaskDerivative(directory, result);
    }
    if (result.kind === 'speech.transcribe' || result.kind === 'speech.synthesize') {
      const directory = this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      return readSpeechDerivative(directory, result);
    }
    if (result.kind === 'upscale.image' || result.kind === 'upscale.video') {
      const directory = this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      return readUpscaleDerivative(directory, result);
    }
    if (result.kind === 'image.comfy' || result.kind === 'audio.ml-denoise') {
      const directory = this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      return readGpuDerivative(directory, result);
    }
    if (result.kind === 'render.export') {
      const directory = this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
      const bytes = readFileSync(join(directory, `${result.localRef}.mp4`));
      if (
        bytes.length !== result.bytes ||
        createHash('sha256').update(bytes).digest('hex') !== result.sha256
      )
        throw new Error('retained export derivative integrity check failed');
      return bytes;
    }
    if (result.kind === 'text') throw new Error('AI text results have no retained derivative');
    if (result.kind === 'media.qc') throw new Error('QC reports have no retained derivative');
    if (result.kind === 'fixture.thumbnail') {
      throw new Error('fixture thumbnail has no retained derivative');
    }
    if (!/^thumb-[A-Za-z0-9._-]{1,110}$/.test(result.localRef!))
      throw new Error('derivative local reference is invalid');
    const directory = this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
    const bytes = readFileSync(join(directory, `${result.localRef!}.jpg`));
    if (
      bytes.length !== result.bytes ||
      createHash('sha256').update(bytes).digest('hex') !== result.sha256
    )
      throw new Error('retained derivative integrity check failed');
    return bytes;
  }

  removeDerivative(result: WorkerDerivativeReceipt): void {
    if (result.kind !== 'speech.transcribe' && result.kind !== 'speech.synthesize') return;
    const localRef = result.localRef;
    if (!/^speech-[A-Za-z0-9._-]{1,110}$/.test(localRef)) return;
    const directory = this.options.derivativeDirectory ?? join(getJoyMediaHome(), 'derivatives');
    rmSync(join(directory, `${localRef}.${result.kind === 'speech.transcribe' ? 'json' : 'wav'}`), {
      force: true,
    });
  }
}

/** Accept an existing publication only while its path and opened file retain the same identity. */
async function matchesExistingExport(
  path: string,
  expectedBytes: number,
  expectedHash: string,
  cancelled: () => boolean,
): Promise<boolean> {
  let file: FileHandle | undefined;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.size !== BigInt(expectedBytes))
      return false;
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await file.stat({ bigint: true });
    const sameFile = (a: typeof before, b: typeof before) =>
      a.isFile() &&
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.size === b.size &&
      a.mtimeNs === b.mtimeNs &&
      a.ctimeNs === b.ctimeNs;
    if (!sameFile(before, opened)) return false;
    const hash = createHash('sha256');
    let bytes = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (cancelled()) throw new Error('canceled');
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
    }
    if (cancelled()) throw new Error('canceled');
    const after = lstatSync(path, { bigint: true });
    return (
      !after.isSymbolicLink() &&
      sameFile(opened, await file.stat({ bigint: true })) &&
      sameFile(opened, after) &&
      bytes === expectedBytes &&
      hash.digest('hex') === expectedHash
    );
  } catch (error) {
    if (error instanceof Error && error.message === 'canceled') throw error;
    return false;
  } finally {
    if (file !== undefined) await file.close();
  }
}

/** SHA-256 and length of a file, read in pieces so a long export is never held in memory. */
async function hashFile(
  path: string,
): Promise<{ readonly sha256: string; readonly bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

function mlDenoiseRunnable(): boolean {
  if ((process.env.JOY_MEDIA_LOCAL_ML_DENOISE ?? '').trim() !== '1') return false;
  if ((process.env.JOY_MEDIA_ML_DENOISE_CMD ?? '').trim().length > 0) return true;
  const model =
    process.env.JOY_MEDIA_RNNOISE_MODEL?.trim() || '/opt/joy-media/data/rnnoise/cb.rnnn';
  return existsSync(model);
}

export type WorkerDerivativeReceipt =
  | RealThumbnailReceipt
  | FixtureThumbnailReceipt
  | RenderExportReceipt
  | LocalGpuReceipt
  | LocalAiReceipt
  | MediaQcReceipt
  | MaskWorkerDerivative
  | UpscaleWorkerDerivative
  | SpeechWorkerDerivative
  | SceneReconstructionReceipt;

export type { SceneReconstructionReceipt };

function modelInventory(
  upscaling: UpscalingAvailability | undefined,
  masking: MaskingAvailability | undefined,
): WorkerModelInventory | undefined {
  if (
    upscaling?.image === undefined &&
    masking?.image === undefined &&
    masking?.video === undefined
  )
    return undefined;
  const maskingModelRoot = process.env.JOY_MEDIA_BIREFNET_MODEL_DIR?.trim() ?? '';
  const birefnetReady =
    maskingModelRoot.length > 0 &&
    existsSync(join(maskingModelRoot, 'BiRefNet-general-epoch_244.onnx')) &&
    existsSync(join(maskingModelRoot, 'BiRefNet-portrait-epoch_150.onnx'));
  const sam2Ready =
    (process.env.JOY_MEDIA_SAM2_RUNTIME_READY ?? '').trim() === '1' &&
    existsSync(process.env.JOY_MEDIA_SAM2_MODEL?.trim() ?? '') &&
    existsSync(process.env.JOY_MEDIA_GROUNDING_MODEL?.trim() ?? '');
  const models = [
    ...(upscaling?.image === undefined
      ? []
      : [
          {
            modelId: upscaling.image.modelId,
            version: upscaling.image.modelVersion,
            state: upscaling.image.modelReady ? ('ready' as const) : ('not-installed' as const),
          },
        ]),
    ...(masking?.image === undefined && masking?.video === undefined
      ? []
      : [
          {
            modelId: 'birefnet',
            version: 'local-onnx',
            state: birefnetReady ? ('ready' as const) : ('not-installed' as const),
          },
          {
            modelId: 'sam2-grounded',
            version: '2.1-local',
            state: sam2Ready ? ('ready' as const) : ('not-installed' as const),
          },
          {
            modelId: 'sam3',
            version: '3.1-external',
            state: 'not-installed' as const,
          },
        ]),
  ];
  return {
    managerVersion: '0.1.0',
    cacheStatus: 'ready',
    models,
  };
}

export interface RealThumbnailReceipt {
  readonly kind: 'asset.thumbnail';
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly localRef: string;
  readonly descriptor: {
    readonly mimeType: 'image/jpeg';
    readonly width: number;
    readonly height: number;
  };
}

export interface FixtureThumbnailReceipt {
  readonly kind: 'fixture.thumbnail';
  readonly sha256: string;
  readonly bytes: number;
}

export interface RenderExportReceipt {
  readonly kind: 'render.export';
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly localRef: string;
  readonly descriptor: {
    readonly mimeType: 'video/mp4';
    readonly width: number;
    readonly height: number;
    readonly durationUs: number;
  };
}

/** How a bounded child process ended. A non-zero exit is a failure, never a cancellation. */
type BoundedOutcome =
  | { readonly state: 'completed' }
  | { readonly state: 'cancelled' }
  | { readonly state: 'failed'; readonly exitCode: number | null };

async function runBounded(
  command: string,
  args: readonly string[],
  cancelled: () => boolean,
): Promise<BoundedOutcome> {
  const child = spawn(command, args, { shell: false, stdio: 'ignore' });
  const completed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  while (child.exitCode === null) {
    if (cancelled()) {
      child.kill();
      await completed.catch(() => undefined);
      return { state: 'cancelled' };
    }
    await sleep(20);
  }
  const exitCode = await completed;
  return exitCode === 0 ? { state: 'completed' } : { state: 'failed', exitCode };
}

function probeThumbnail(path: string): RealThumbnailReceipt['descriptor'] {
  const probe = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,width,height',
      '-of',
      'json',
      path,
    ],
    { shell: false, encoding: 'utf8' },
  );
  if (probe.status !== 0) throw new Error('FFprobe could not inspect thumbnail output');
  const value: unknown = JSON.parse(probe.stdout);
  const stream =
    value !== null &&
    typeof value === 'object' &&
    Array.isArray((value as { streams?: unknown }).streams)
      ? (value as { streams: readonly unknown[] }).streams[0]
      : undefined;
  if (stream === null || typeof stream !== 'object' || Array.isArray(stream))
    throw new Error('FFprobe thumbnail stream is missing');
  const fields = stream as Record<string, unknown>;
  if (
    fields.codec_name !== 'mjpeg' ||
    !Number.isSafeInteger(fields.width) ||
    !Number.isSafeInteger(fields.height) ||
    (fields.width as number) < 1 ||
    (fields.height as number) < 1
  ) {
    throw new Error('FFprobe thumbnail descriptor is invalid');
  }
  return { mimeType: 'image/jpeg', width: fields.width as number, height: fields.height as number };
}
