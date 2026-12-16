import type { WaveformBucket } from '@joy-media/audio-core';

export type RecorderSessionStatus =
  | 'idle'
  | 'recording'
  | 'paused'
  | 'saving'
  | 'saved'
  | 'cancelled'
  | 'failed';

export interface VerifiedSavedRecordingIdentity {
  readonly projectId: string;
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly durationUs: number;
  readonly sampleRate: number;
}

export interface RecoverableRecordingDraft {
  readonly sessionId: string;
  readonly projectId: string;
  readonly peaks: readonly WaveformBucket[];
  readonly durationUs: number;
  readonly reason: string;
}

export interface RecorderPublishOutcome {
  readonly status: 'published' | 'recoverable-draft' | 'discarded-project-switched' | 'failed';
  readonly cacheKey?: string;
  readonly projectBinEntryCount: 0 | 1;
  readonly identity?: VerifiedSavedRecordingIdentity;
  readonly recoverableDraft?: RecoverableRecordingDraft;
  readonly error?: string;
}

export function verifiedRecordingPeakCacheKey(
  identity: Pick<VerifiedSavedRecordingIdentity, 'projectId' | 'assetId' | 'sha256' | 'bytes'>,
): string {
  return JSON.stringify([identity.projectId, identity.assetId, identity.sha256, identity.bytes]);
}

export interface VoiceRecorderSessionController {
  getState(): {
    readonly sessionId: string;
    readonly projectId: string;
    readonly status: RecorderSessionStatus;
    readonly peaks: readonly WaveformBucket[];
    readonly currentLevel: number;
    readonly durationUs: number;
    readonly resourcesClosed: boolean;
    readonly recoverableDraft?: RecoverableRecordingDraft;
  };
  start(): void;
  pushSamples(samples: Float32Array, sampleRate: number): void;
  pause(): void;
  resume(): void;
  cancel(): { readonly resourcesClosed: true; readonly published: false };
  failDevice(reason: string): RecoverableRecordingDraft;
  stopAndVerifySave(options: {
    readonly activeProjectId: string;
    readonly saveWav: (
      peaks: readonly WaveformBucket[],
      durationUs: number,
    ) => Promise<VerifiedSavedRecordingIdentity | undefined>;
    readonly publishToPeakCache: (
      cacheKey: string,
      peaks: readonly WaveformBucket[],
      identity: VerifiedSavedRecordingIdentity,
    ) => void;
    readonly addOnceToProjectBin: (identity: VerifiedSavedRecordingIdentity) => void;
  }): Promise<RecorderPublishOutcome>;
}

/**
 * Connects live microphone recorder peaks to the final verified saved WAV asset identity (1C.2-06):
 * - Live buffer drives waveform & meter display during recording.
 * - Pause/stop/cancel release mic/audio resources cleanly (`resourcesClosed: true`).
 * - Temporary recorder peaks are NEVER published into the shared cache until the saved WAV
 *   identity (`projectId`, `assetId`, `sha256`, `bytes`, `durationUs`) is verified, preventing
 *   cross-file peak aliasing.
 * - Interrupted save, project switch, or device failure preserves a recoverable draft or explicit
 *   failure without publishing a stale card into the wrong project.
 */
export function createVoiceRecorderSession(options: {
  readonly sessionId: string;
  readonly projectId: string;
  readonly onReleaseResources: () => void;
}): VoiceRecorderSessionController {
  let status: RecorderSessionStatus = 'idle';
  const peaks: WaveformBucket[] = [];
  let currentLevel = 0;
  let durationUs = 0;
  let resourcesClosed = false;
  let publishedOnce = false;
  let recoverableDraft: RecoverableRecordingDraft | undefined;

  const releaseOnce = (): void => {
    if (!resourcesClosed) {
      resourcesClosed = true;
      options.onReleaseResources();
    }
  };

  return {
    getState() {
      return {
        sessionId: options.sessionId,
        projectId: options.projectId,
        status,
        peaks: [...peaks],
        currentLevel,
        durationUs,
        resourcesClosed,
        ...(recoverableDraft === undefined ? {} : { recoverableDraft }),
      };
    },
    start() {
      status = 'recording';
      resourcesClosed = false;
      recoverableDraft = undefined;
    },
    pushSamples(samples: Float32Array, sampleRate: number) {
      if (status !== 'recording' || samples.length === 0 || sampleRate <= 0) return;
      let min = 0;
      let max = 0;
      for (let i = 0; i < samples.length; i += 1) {
        const s = samples[i]!;
        if (!Number.isFinite(s)) continue;
        if (s < min) min = s;
        if (s > max) max = s;
      }
      const clampedMin = Math.max(-1, Math.min(1, min));
      const clampedMax = Math.max(-1, Math.min(1, max));
      peaks.push({ min: clampedMin, max: clampedMax });
      currentLevel = Math.max(Math.abs(clampedMin), Math.abs(clampedMax));
      durationUs += Math.round((samples.length / sampleRate) * 1_000_000);
    },
    pause() {
      if (status === 'recording') {
        status = 'paused';
        currentLevel = 0;
      }
    },
    resume() {
      if (status === 'paused') {
        status = 'recording';
      }
    },
    cancel() {
      status = 'cancelled';
      currentLevel = 0;
      peaks.length = 0;
      durationUs = 0;
      releaseOnce();
      return { resourcesClosed: true, published: false };
    },
    failDevice(reason: string) {
      status = 'failed';
      currentLevel = 0;
      releaseOnce();
      recoverableDraft = {
        sessionId: options.sessionId,
        projectId: options.projectId,
        peaks: [...peaks],
        durationUs,
        reason,
      };
      return recoverableDraft;
    },
    async stopAndVerifySave({
      activeProjectId,
      saveWav,
      publishToPeakCache,
      addOnceToProjectBin,
    }): Promise<RecorderPublishOutcome> {
      releaseOnce();
      currentLevel = 0;
      if (status === 'cancelled' || publishedOnce) {
        return { status: 'failed', projectBinEntryCount: 0, error: 'Recording already closed' };
      }
      if (activeProjectId !== options.projectId) {
        status = 'failed';
        recoverableDraft = {
          sessionId: options.sessionId,
          projectId: options.projectId,
          peaks: [...peaks],
          durationUs,
          reason: 'Project switched before recording save completed',
        };
        return {
          status: 'discarded-project-switched',
          projectBinEntryCount: 0,
          recoverableDraft,
        };
      }
      status = 'saving';
      try {
        const verified = await saveWav([...peaks], durationUs);
        if (
          verified === undefined ||
          verified.projectId !== options.projectId ||
          !/^[a-f0-9]{64}$/u.test(verified.sha256) ||
          verified.bytes < 1 ||
          verified.durationUs < 1
        ) {
          status = 'failed';
          recoverableDraft = {
            sessionId: options.sessionId,
            projectId: options.projectId,
            peaks: [...peaks],
            durationUs,
            reason: 'Saved WAV identity verification failed',
          };
          return {
            status: 'recoverable-draft',
            projectBinEntryCount: 0,
            recoverableDraft,
          };
        }
        const cacheKey = verifiedRecordingPeakCacheKey(verified);
        publishToPeakCache(cacheKey, [...peaks], verified);
        addOnceToProjectBin(verified);
        publishedOnce = true;
        status = 'saved';
        return {
          status: 'published',
          cacheKey,
          projectBinEntryCount: 1,
          identity: verified,
        };
      } catch (error) {
        status = 'failed';
        const reason = error instanceof Error ? error.message : 'Interrupted recording save';
        recoverableDraft = {
          sessionId: options.sessionId,
          projectId: options.projectId,
          peaks: [...peaks],
          durationUs,
          reason,
        };
        return {
          status: 'recoverable-draft',
          projectBinEntryCount: 0,
          recoverableDraft,
          error: reason,
        };
      }
    },
  };
}
