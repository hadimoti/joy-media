import type { AudioState } from '@joy-media/commands';
import type { BrowserControlPlaneClient } from '../control-plane-client.js';
import {
  cancelDesktopPersonalGenerationJob,
  discoverDesktopPersonalGeneration,
  getDesktopLocalBridges,
  isDesktopHost,
  listDesktopPersonalGenerationJobs,
  quoteDesktopPersonalGeneration,
  submitDesktopPersonalGeneration,
} from '../desktop-client.js';
import { isLoopbackOrLocalHost } from './transfer-controls.js';
import type { EditorSession } from '../editor-session.js';
import { attachGeneratedJob, type AttachableGenerationJob } from '../generation-attach.js';
import type { MediaImportOptions } from '../media-import.js';
import { revokeDetachedObjectUrl } from '../media-object-url.js';
import type { JoyCodeMediaPartsProps } from '../joy-code-media-parts.js';
import type {
  JoyAgentAttachGeneratedMediaRequest,
  JoyAgentGenerateMediaRequest,
  JoyAgentGenerationToolAdapter,
} from './tool-bridge.js';

type GenerationState =
  | 'queued'
  | 'running'
  | 'downloading'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'abandoned-locally'
  | 'timed-out';

interface DesktopGenerationJob extends AttachableGenerationJob {
  readonly state: GenerationState;
  readonly error?: string;
}

interface DesktopGenerationBytes {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly fileName: string;
  readonly job: DesktopGenerationJob;
}

export interface DesktopGenerationHostOptions {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly session: EditorSession;
  readonly audioState: AudioState;
  readonly client: Pick<
    BrowserControlPlaneClient,
    'ensureProject' | 'registerAsset' | 'assets' | 'uploadAssetOriginal'
  >;
  readonly getPlayheadUs: () => number;
  readonly onAudioState: (audio: AudioState) => void;
  readonly originalAssetCache?: MediaImportOptions['originalAssetCache'];
  readonly describeMedia?: MediaImportOptions['describeMedia'];
  readonly pollIntervalMs?: number;
}

export interface DesktopLocalVisualToolHost {
  getLocalVisualTarget(): Promise<
    | {
        readonly isLanBridge: boolean;
        readonly dataLeavesDevice: boolean;
      }
    | undefined
  >;
  listLocalVisualModels(
    input: {
      readonly kind?: 'all' | 'image' | 'video' | undefined;
      readonly query?: string | undefined;
    },
    signal: AbortSignal,
  ): Promise<unknown>;
  generateLocalVisual(
    input: {
      readonly mediaKind: 'image' | 'video';
      readonly prompt: string;
      readonly modelId?: string | undefined;
      readonly templateId?: string | undefined;
      readonly aspectRatio?: string | undefined;
      readonly resolution?: string | undefined;
      readonly durationSeconds?: number | undefined;
      readonly fps?: number | undefined;
      readonly seed?: number | undefined;
      readonly negativePrompt?: string | undefined;
      readonly steps?: number | undefined;
      readonly startAssetId?: string | undefined;
      readonly endAssetId?: string | undefined;
      readonly referenceAssetIds?: readonly string[] | undefined;
    },
    signal: AbortSignal,
  ): Promise<unknown>;
  getLocalVisualStatus(
    input: {
      readonly jobId?: string | undefined;
      readonly action?: 'status' | 'list' | 'cancel' | undefined;
    },
    signal: AbortSignal,
  ): Promise<unknown>;
}

/**
 * Reads live WanGP bridge egress metadata so `local-only` privacy mode blocks
 * `allowLan: true` or non-loopback WanGP bridges in the Worker tool loop.
 */
export async function readDesktopLocalVisualTarget(): Promise<
  | {
      readonly isLanBridge: boolean;
      readonly dataLeavesDevice: boolean;
    }
  | undefined
> {
  if (!isDesktopHost()) return undefined;
  try {
    const snap = await getDesktopLocalBridges();
    const allowLan = snap.config.wangp.allowLan === true;
    let hostIsLoopback = false;
    try {
      hostIsLoopback = isLoopbackOrLocalHost(new URL(snap.config.wangp.mcpUrl).host);
    } catch {
      hostIsLoopback = false;
    }
    const isLanBridge = allowLan || !hostIsLoopback;
    return { isLanBridge, dataLeavesDevice: isLanBridge };
  } catch {
    return undefined;
  }
}

/**
 * Desktop IPC adapter for JoyCode native local visual generation tools
 * (`local_visual_models`, `local_visual_generate`, `local_visual_status`).
 * Always targets the 0-credit loopback/LAN WanGP bridge and stays permitted in local-only privacy mode
 * only when the bridge is strictly loopback (`allowLan: false`).
 */
export function createDesktopLocalVisualToolHost(options: {
  readonly projectId: string;
  readonly approvedRootId?: string | undefined;
}): DesktopLocalVisualToolHost {
  return {
    getLocalVisualTarget: readDesktopLocalVisualTarget,
    async listLocalVisualModels(input, signal) {
      signal.throwIfAborted();
      if (!isDesktopHost()) {
        return { ok: false, error: 'Desktop WanGP bridge is unavailable outside Desktop.' };
      }
      const snap = await discoverDesktopPersonalGeneration('wangp');
      signal.throwIfAborted();
      const q = input.query?.trim().toLowerCase() ?? '';
      const models = snap.models.filter((m) => {
        if (input.kind && input.kind !== 'all' && m.mediaKind !== input.kind) return false;
        if (!q) return true;
        return m.modelId.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q);
      });
      return {
        ok: true,
        providerId: 'wangp',
        pricingSource: 'free-local',
        models,
      };
    },
    async generateLocalVisual(input, signal) {
      signal.throwIfAborted();
      if (!isDesktopHost()) {
        return { ok: false, error: 'Desktop WanGP bridge is unavailable outside Desktop.' };
      }
      const modelId =
        input.modelId?.trim() || (input.mediaKind === 'video' ? 'wan2.1-t2v' : 'flux');
      const quoted = await quoteDesktopPersonalGeneration({
        projectId: options.projectId,
        ...(options.approvedRootId ? { approvedRootId: options.approvedRootId } : {}),
        providerId: 'wangp',
        modelId,
        mediaKind: input.mediaKind,
        prompt: input.prompt,
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.resolution ? { resolution: input.resolution } : {}),
        ...(input.fps !== undefined ? { fps: input.fps } : {}),
        ...(input.seed !== undefined ? { seed: input.seed } : {}),
        ...(input.templateId ? { templateId: input.templateId } : {}),
        ...(input.steps !== undefined ? { steps: input.steps } : {}),
        ...(input.negativePrompt !== undefined ? { negativePrompt: input.negativePrompt } : {}),
        ...(input.startAssetId ? { startImageRef: input.startAssetId } : {}),
        ...(input.endAssetId ? { endImageRef: input.endAssetId } : {}),
        ...(input.referenceAssetIds ? { referenceAssetRefs: input.referenceAssetIds } : {}),
      });
      signal.throwIfAborted();
      if (!quoted.quote.known || quoted.quote.blocksCharge) {
        return {
          ok: false,
          error: quoted.quote.known
            ? 'Local generation preflight refused the request.'
            : quoted.quote.reason,
        };
      }
      const job = await submitDesktopPersonalGeneration({
        durableJobId: quoted.durableJobId,
        projectId: options.projectId,
        approvedRootId: quoted.approvedRootId ?? options.approvedRootId ?? 'default-library',
        providerId: 'wangp',
        accountRefId: quoted.accountRefId,
        connectionGeneration: quoted.connectionGeneration,
        modelId: quoted.modelId,
        mediaKind: quoted.mediaKind,
        prompt: quoted.prompt,
        ...(quoted.durationSeconds !== undefined
          ? { durationSeconds: quoted.durationSeconds }
          : {}),
        ...(quoted.aspectRatio ? { aspectRatio: quoted.aspectRatio } : {}),
        ...(quoted.resolution ? { resolution: quoted.resolution } : {}),
        ...(quoted.fps !== undefined ? { fps: quoted.fps } : {}),
        ...(quoted.seed !== undefined ? { seed: quoted.seed } : {}),
        ...(quoted.templateId ? { templateId: quoted.templateId } : {}),
        ...(quoted.steps !== undefined ? { steps: quoted.steps } : {}),
        ...(quoted.negativePrompt !== undefined ? { negativePrompt: quoted.negativePrompt } : {}),
        ...(quoted.startImageRef ? { startImageRef: quoted.startImageRef } : {}),
        ...(quoted.endImageRef ? { endImageRef: quoted.endImageRef } : {}),
        ...(quoted.referenceAssetRefs ? { referenceAssetRefs: quoted.referenceAssetRefs } : {}),
        quoteId: quoted.quote.quoteId,
        estimatedCredits: 0,
        pricingSource: 'free-local',
        blocksCharge: false,
        approvalDigest: quoted.approvalDigest,
      });
      return {
        ok: true,
        durableJobId: job.durableJobId,
        phase: job.phase,
        progressPercent: job.progressPercent,
        importedOutputs: job.importedOutputs,
      };
    },
    async getLocalVisualStatus(input, signal) {
      signal.throwIfAborted();
      if (!isDesktopHost()) {
        return { ok: false, error: 'Desktop WanGP bridge is unavailable outside Desktop.' };
      }
      const action = input.action ?? (input.jobId ? 'status' : 'list');
      if (action === 'cancel') {
        if (!input.jobId) return { ok: false, error: 'jobId is required to cancel a job.' };
        const cancelled = await cancelDesktopPersonalGenerationJob(input.jobId, 'cancel');
        return { ok: true, job: cancelled };
      }
      const all = await listDesktopPersonalGenerationJobs();
      const localJobs = all.filter((j) => j.providerId === 'wangp');
      if (action === 'status' && input.jobId) {
        const match = localJobs.find((j) => j.durableJobId === input.jobId);
        return match
          ? { ok: true, job: match }
          : { ok: false, error: 'Local visual job not found.' };
      }
      return { ok: true, jobs: localJobs };
    },
  };
}

export interface DesktopGenerationHost {
  readonly adapter: JoyAgentGenerationToolAdapter;
  readonly generatedMedia: Omit<JoyCodeMediaPartsProps, 'parts'>;
  readonly localVisual: DesktopLocalVisualToolHost;
}

/** Main-thread desktop adapter. Job records and media bytes never enter Worker messages. */
export function createDesktopGenerationHost(
  options: DesktopGenerationHostOptions,
): DesktopGenerationHost {
  const approvalUnavailableMessage =
    'Generation is unavailable until per-request cost approval is supported. No job was started.';
  const approvalUnavailable = () => {
    const error = new Error(approvalUnavailableMessage);
    error.name = 'GENERATION_APPROVAL_UNAVAILABLE';
    return error;
  };
  const invoke = async <T>(channel: string, payload?: unknown): Promise<T | undefined> => {
    const bridge = typeof window === 'undefined' ? undefined : window.joyDesktop;
    if (bridge === undefined) throw new Error('Desktop generation is unavailable.');
    let response: unknown;
    try {
      response = await bridge.invoke(channel, payload);
    } catch (error) {
      // Preload converts a refused IPC result to an Error and preserves its message.
      if (
        channel === 'desktop.generation.start' &&
        isRecord(error) &&
        error.message === approvalUnavailableMessage
      ) {
        throw approvalUnavailable();
      }
      throw error;
    }
    if (isRecord(response) && typeof response.ok === 'boolean') {
      if (!response.ok) {
        if (
          channel === 'desktop.generation.start' &&
          response.code === 'GENERATION_APPROVAL_UNAVAILABLE'
        ) {
          throw approvalUnavailable();
        }
        return undefined;
      }
      return response.data as T;
    }
    return response as T | undefined;
  };

  const status = (jobId: string) =>
    invoke<DesktopGenerationJob>('desktop.generation.status', { jobId });
  const bytes = (jobId: string) =>
    invoke<DesktopGenerationBytes>('desktop.generation.bytes', { jobId });
  const cancel = async (jobId: string): Promise<void> => {
    await invoke('desktop.generation.cancel', { jobId });
  };
  const attach = async (input: JoyAgentAttachGeneratedMediaRequest) => {
    const [job, generated] = await Promise.all([status(input.jobId), bytes(input.jobId)]);
    if (job?.state !== 'completed' || generated === undefined)
      throw new Error('The generation job is not ready to attach.');
    const fileBytes = new Uint8Array(generated.bytes).buffer.slice(0) as ArrayBuffer;
    const file = new File([fileBytes], generated.fileName, { type: generated.mimeType });
    const jobRecord = { ...job, ...generated.job, id: job.id, state: job.state };
    const baseAttachOptions = {
      projectId: options.projectId,
      projectTitle: options.projectTitle,
      job: jobRecord,
      file,
      session: options.session,
      audioState: options.audioState,
      ...(options.originalAssetCache === undefined
        ? {}
        : { originalAssetCache: options.originalAssetCache }),
      placeOnTimeline: input.target === 'timeline',
      playheadUs:
        input.atSeconds !== undefined
          ? Math.round(input.atSeconds * 1_000_000)
          : options.getPlayheadUs(),
      ...(options.describeMedia === undefined ? {} : { describeMedia: options.describeMedia }),
    };
    let attached: Awaited<ReturnType<typeof attachGeneratedJob>>;
    try {
      attached = await attachGeneratedJob({ ...baseAttachOptions, client: options.client });
    } catch {
      // Desktop offline sessions may not have a running HTTP control-plane server;
      // fall back to local OPFS cache + project registration so library/timeline attach still works.
      const sha = jobRecord.sha256 ?? '';
      const offlineClient: typeof options.client = {
        ensureProject: async () =>
          ({ id: options.projectId, title: options.projectTitle }) as never,
        registerAsset: async (_projectId, reg) =>
          ({ ...reg, projectId: options.projectId }) as never,
        assets: async () => [],
        uploadAssetOriginal: async (_projectId, assetId, uploadedFile) =>
          ({ assetId, sha256: sha, bytes: uploadedFile.size }) as never,
      };
      attached = await attachGeneratedJob({ ...baseAttachOptions, client: offlineClient });
    }
    options.onAudioState(attached.audioState);
    return { assetId: attached.assetId, placed: attached.clipId !== undefined };
  };

  const adapter: JoyAgentGenerationToolAdapter = {
    unavailableReason: approvalUnavailableMessage,
    enqueue: () => `generation-request-${crypto.randomUUID()}`,
    status,
    list: async () =>
      (await invoke<readonly DesktopGenerationJob[]>('desktop.generation.list')) ?? [],
    cancel: async (jobId) => {
      await cancel(jobId);
      return status(jobId);
    },
    requestApproval: async () => false,
    start: async (request: JoyAgentGenerateMediaRequest) => {
      const slots = await invoke<
        readonly {
          readonly id: string;
          readonly profileId?: string | null;
          readonly ready?: boolean;
        }[]
      >('desktop.agent-slots.list');
      const workhorse = slots?.find((slot) => slot.id === 'workhorse' && slot.ready !== false);
      if (workhorse?.profileId == null)
        throw new Error('Connect a Workhorse provider before generating media.');
      const job = await invoke<DesktopGenerationJob>('desktop.generation.start', {
        profileId: workhorse.profileId,
        kind: request.kind,
        prompt: request.prompt,
      });
      if (job?.id === undefined) throw new Error('The generation job could not be started.');
      return job.id;
    },
    awaitJob: async (jobId, context) => {
      const signal = context?.signal;
      const pollMs = options.pollIntervalMs ?? 750;
      const abortError = (): Error =>
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException('Generation polling aborted', 'AbortError');
      for (;;) {
        if (signal?.aborted) throw abortError();
        const job = await status(jobId);
        if (signal?.aborted) throw abortError();
        if (job === undefined) throw new Error('The generation job is unavailable.');
        if (isTerminal(job.state))
          return {
            jobId,
            kind: job.kind,
            status:
              job.state === 'completed'
                ? 'completed'
                : job.state === 'cancelled'
                  ? 'cancelled'
                  : 'failed',
          };
        await new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          }, pollMs);
          const onAbort = () => {
            window.clearTimeout(timer);
            reject(abortError());
          };
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
    },
    canAttachCompletedJob: async (jobId) => (await status(jobId))?.state === 'completed',
    attach,
  };

  return {
    adapter,
    localVisual: createDesktopLocalVisualToolHost({
      projectId: options.projectId,
    }),
    generatedMedia: {
      readMedia: async (jobId) => {
        const result = await bytes(jobId);
        return result === undefined
          ? undefined
          : { bytes: result.bytes, mimeType: result.mimeType };
      },
      onCancel: (jobId) => void cancel(jobId),
      onAddToLibrary: (jobId) => {
        void attach({ jobId, target: 'library' }).catch((error) => {
          console.error('[joy-generation] Add to library failed:', error);
        });
      },
      onPlaceOnTimeline: (jobId) => {
        void attach({ jobId, target: 'timeline' }).catch((error) => {
          console.error('[joy-generation] Place on timeline failed:', error);
        });
      },
      onSaveAs: (jobId) => {
        void bytes(jobId)
          .then((generated) => {
            if (generated === undefined || typeof document === 'undefined') return;
            const blob = new Blob([new Uint8Array(generated.bytes)], { type: generated.mimeType });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = generated.fileName;
            document.body.appendChild(link);
            link.click();
            link.remove();
            window.setTimeout(() => revokeDetachedObjectUrl(url), 10_000);
          })
          .catch((error) => {
            console.error('[joy-generation] Save as failed:', error);
          });
      },
    },
  };
}

function isTerminal(state: GenerationState): boolean {
  return (
    state === 'completed' ||
    state === 'failed' ||
    state === 'cancelled' ||
    state === 'abandoned-locally' ||
    state === 'timed-out'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
