import type { SettingsEntryPoint } from './settings-routes.js';
import { humanRuntimeLabel, humanRuntimeStatusLabel } from './settings-labels.js';

export const LOCAL_RUNTIME_IDS = [
  'whisper',
  'voices',
  'audio-enhance',
  'video-upscale',
  'mask-track',
] as const;

export type LocalRuntimeId = (typeof LOCAL_RUNTIME_IDS)[number];

export type LocalRuntimeStatus =
  | 'ready'
  | 'setup-required'
  | 'installing'
  | 'running'
  | 'error'
  | 'unavailable';

export type LocalRuntimeHardwareRequirement = 'cpu-or-gpu' | 'gpu-preferred' | 'gpu-required';

export interface LocalRuntimeDescriptor {
  readonly id: LocalRuntimeId;
  readonly label: string;
  readonly engineName: string;
  readonly entryPoint: SettingsEntryPoint;
  readonly hardwareRequirement: LocalRuntimeHardwareRequirement;
  /** Local runtimes execute strictly on-device; configuring one never implies a remote/provider trial. */
  readonly impliesRemoteProviderTrial: false;
}

export interface LocalRuntimeState {
  readonly id: LocalRuntimeId;
  readonly status: LocalRuntimeStatus;
  readonly hardwareSupported: boolean;
  readonly hardwareSummary: string;
  readonly cachePath?: string | undefined;
  readonly activeJobId?: string | undefined;
  /** Actionable reason shown when status is `unavailable`, `error`, or `setup-required`. */
  readonly reason?: string | undefined;
  readonly canInstall: boolean;
  readonly canRecover: boolean;
  readonly canCancel: boolean;
}

export interface LocalRuntimeCancelOutcome {
  readonly jobId: string;
  readonly runtimeId: LocalRuntimeId;
  readonly cancelled: boolean;
  readonly status: 'cancelled' | 'settled' | 'unknown';
}

/**
 * Backend authority interface for local runtimes (`7C-02`).
 * All runtime checks, installs, recovery retries, and job cancellations are
 * delegated to real desktop/worker authorities — never executed inside React UI.
 */
export interface LocalRuntimeBackendAuthority {
  readonly inspectAll: () => Promise<readonly LocalRuntimeState[]>;
  readonly startSetup?: (runtimeId: LocalRuntimeId) => Promise<LocalRuntimeState>;
  readonly recoverRuntime?: (runtimeId: LocalRuntimeId) => Promise<LocalRuntimeState>;
  readonly cancelJob?: (
    runtimeId: LocalRuntimeId,
    jobId: string,
  ) => Promise<LocalRuntimeCancelOutcome>;
}

export const LOCAL_RUNTIME_CATALOG: readonly LocalRuntimeDescriptor[] = Object.freeze([
  {
    id: 'whisper',
    label: 'Speech & Captions (Whisper)',
    engineName: 'Whisper Local ASR',
    entryPoint: 'runtime-whisper',
    hardwareRequirement: 'cpu-or-gpu',
    impliesRemoteProviderTrial: false,
  },
  {
    id: 'voices',
    label: 'Voices (Local TTS)',
    engineName: 'Kokoro / Piper / Coqui Local TTS',
    entryPoint: 'runtime-voices',
    hardwareRequirement: 'cpu-or-gpu',
    impliesRemoteProviderTrial: false,
  },
  {
    id: 'audio-enhance',
    label: 'Audio Enhancement (Demucs / DeepFilterNet)',
    engineName: 'DeepFilterNet / Demucs / RNNoise',
    entryPoint: 'runtime-audio-enhance',
    hardwareRequirement: 'gpu-preferred',
    impliesRemoteProviderTrial: false,
  },
  {
    id: 'video-upscale',
    label: 'Video Upscaling (Real-ESRGAN)',
    engineName: 'Real-ESRGAN Local Worker',
    entryPoint: 'runtime-upscale',
    hardwareRequirement: 'gpu-required',
    impliesRemoteProviderTrial: false,
  },
  {
    id: 'mask-track',
    label: 'Masking & Tracking (SAM 2)',
    engineName: 'SAM 2 Local Worker',
    entryPoint: 'runtime-mask',
    hardwareRequirement: 'gpu-required',
    impliesRemoteProviderTrial: false,
  },
]);

export function localRuntimeDescriptor(id: LocalRuntimeId): LocalRuntimeDescriptor {
  return LOCAL_RUNTIME_CATALOG.find((item) => item.id === id) ?? LOCAL_RUNTIME_CATALOG[0]!;
}

/**
 * Builds truthful default runtime states when no desktop worker backend is
 * connected (e.g. browser preview or offline host): marks capabilities
 * unavailable with an explicit actionable reason rather than showing fake
 * install/download invitations.
 */
export function defaultUnavailableRuntimeStates(
  reason = 'Local desktop worker is not running on this host.',
): readonly LocalRuntimeState[] {
  return Object.freeze(
    LOCAL_RUNTIME_CATALOG.map((item) =>
      Object.freeze({
        id: item.id,
        status: 'unavailable' as const,
        hardwareSupported: false,
        hardwareSummary: 'Local worker required',
        reason,
        canInstall: false,
        canRecover: false,
        canCancel: false,
      }),
    ),
  );
}

export interface RuntimeDeepLinkDescriptor {
  readonly runtimeId: LocalRuntimeId;
  readonly entryPoint: SettingsEntryPoint;
  readonly statusLabel: string;
  readonly linkLabel: string;
  readonly pendingTaskIntent?: string | undefined;
  readonly actionableReason?: string | undefined;
}

/**
 * Builds a concise status + deep link for Create, Enhance, or Inspector panels
 * so old setup cards can be retired without losing pending task intent.
 */
export function buildRuntimeDeepLink(
  state: LocalRuntimeState,
  pendingTaskIntent?: string,
): RuntimeDeepLinkDescriptor {
  const descriptor = localRuntimeDescriptor(state.id);
  const statusLabel = `${humanRuntimeLabel(state.id)}: ${humanRuntimeStatusLabel(state.status)}`;
  const linkLabel =
    state.status === 'ready'
      ? 'Runtime settings'
      : state.status === 'error'
        ? 'Fix runtime'
        : state.status === 'running' || state.status === 'installing'
          ? 'View active job'
          : 'Open runtime setup';
  return Object.freeze({
    runtimeId: state.id,
    entryPoint: descriptor.entryPoint,
    statusLabel,
    linkLabel,
    ...(pendingTaskIntent !== undefined && pendingTaskIntent.trim().length > 0
      ? { pendingTaskIntent: pendingTaskIntent.trim() }
      : {}),
    ...(state.reason === undefined ? {} : { actionableReason: state.reason }),
  });
}

export interface TrackedLocalRuntimeJob {
  readonly jobId: string;
  readonly runtimeId: LocalRuntimeId;
  readonly startedAt: string;
  readonly status: 'running' | 'cancelling' | 'cancelled' | 'completed' | 'failed';
  readonly originPanel?: string | undefined;
}

/**
 * Tracks active local runtime jobs independently of panel mount lifetimes so
 * removing or closing Create/Enhance/Inspector cards never abandons active jobs
 * or loses cancellation authority (`7C-02`).
 */
export class LocalRuntimeJobTracker {
  private readonly jobs = new Map<string, TrackedLocalRuntimeJob>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  registerJob(input: {
    readonly jobId: string;
    readonly runtimeId: LocalRuntimeId;
    readonly originPanel?: string | undefined;
    readonly startedAt?: string | undefined;
  }): TrackedLocalRuntimeJob {
    const job: TrackedLocalRuntimeJob = Object.freeze({
      jobId: input.jobId,
      runtimeId: input.runtimeId,
      startedAt: input.startedAt ?? new Date().toISOString(),
      status: 'running',
      ...(input.originPanel === undefined ? {} : { originPanel: input.originPanel }),
    });
    this.jobs.set(job.jobId, job);
    this.notify();
    return job;
  }

  listActive(): readonly TrackedLocalRuntimeJob[] {
    return Object.freeze(
      [...this.jobs.values()].filter(
        (job) => job.status === 'running' || job.status === 'cancelling',
      ),
    );
  }

  getJob(jobId: string): TrackedLocalRuntimeJob | undefined {
    return this.jobs.get(jobId);
  }

  async cancelJob(
    jobId: string,
    authority: Pick<LocalRuntimeBackendAuthority, 'cancelJob'> | undefined,
  ): Promise<LocalRuntimeCancelOutcome> {
    const current = this.jobs.get(jobId);
    if (current === undefined) {
      return Object.freeze({
        jobId,
        runtimeId: 'whisper' as const,
        cancelled: false,
        status: 'unknown' as const,
      });
    }
    if (current.status !== 'running' && current.status !== 'cancelling') {
      return Object.freeze({
        jobId,
        runtimeId: current.runtimeId,
        cancelled: false,
        status: 'settled' as const,
      });
    }
    this.jobs.set(jobId, Object.freeze({ ...current, status: 'cancelling' }));
    this.notify();
    if (authority?.cancelJob === undefined) {
      return Object.freeze({
        jobId,
        runtimeId: current.runtimeId,
        cancelled: false,
        status: 'unknown' as const,
      });
    }
    const outcome = await authority.cancelJob(current.runtimeId, jobId);
    if (outcome.cancelled) {
      this.jobs.set(jobId, Object.freeze({ ...current, status: 'cancelled' }));
      this.notify();
    }
    return outcome;
  }

  markSettled(jobId: string, status: 'completed' | 'failed' | 'cancelled'): void {
    const current = this.jobs.get(jobId);
    if (current === undefined) return;
    this.jobs.set(jobId, Object.freeze({ ...current, status }));
    this.notify();
  }
}
