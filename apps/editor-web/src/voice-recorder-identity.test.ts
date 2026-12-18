import { describe, expect, it, vi } from 'vitest';
import {
  createVoiceRecorderSession,
  verifiedRecordingPeakCacheKey,
} from './voice-recorder-identity.js';

describe('1C.2-06: Connect live recorder peaks to final saved asset identity', () => {
  it('streams live peaks, releases resources cleanly, and publishes peaks ONLY after verified WAV identity', async () => {
    const onReleaseResources = vi.fn();
    const publishToPeakCache = vi.fn();
    const addOnceToProjectBin = vi.fn();

    const session = createVoiceRecorderSession({
      sessionId: 'rec-1',
      projectId: 'proj-rec',
      onReleaseResources,
    });
    session.start();
    session.pushSamples(new Float32Array([0.2, -0.5, 0.8]), 48_000);
    expect(session.getState().peaks).toHaveLength(1);
    expect(session.getState().currentLevel).toBeCloseTo(0.8);

    // Pausing silences live meter and ignores samples while paused.
    session.pause();
    expect(session.getState().currentLevel).toBe(0);
    session.pushSamples(new Float32Array([0.9]), 48_000);
    expect(session.getState().peaks).toHaveLength(1);

    session.resume();
    session.pushSamples(new Float32Array([-0.3, 0.4]), 48_000);
    expect(session.getState().peaks).toHaveLength(2);

    const verifiedIdentity = {
      projectId: 'proj-rec',
      assetId: 'wav-asset-1',
      sha256: 'f'.repeat(64),
      bytes: 12_800,
      durationUs: 1_500_000,
      sampleRate: 48_000,
    };

    const outcome = await session.stopAndVerifySave({
      activeProjectId: 'proj-rec',
      saveWav: async () => verifiedIdentity,
      publishToPeakCache,
      addOnceToProjectBin,
    });

    expect(onReleaseResources).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe('published');
    expect(outcome.projectBinEntryCount).toBe(1);
    expect(outcome.cacheKey).toBe(verifiedRecordingPeakCacheKey(verifiedIdentity));
    // Cache key distinguishes different file identities cleanly.
    expect(outcome.cacheKey).not.toBe(
      verifiedRecordingPeakCacheKey({ ...verifiedIdentity, sha256: 'e'.repeat(64) }),
    );
    expect(publishToPeakCache).toHaveBeenCalledTimes(1);
    expect(addOnceToProjectBin).toHaveBeenCalledTimes(1);
  });

  it('preserves a recoverable draft on interrupted save or project switch without publishing a stale card, and closes resources on cancel/failure', async () => {
    const releaseA = vi.fn();
    const publishA = vi.fn();
    const binA = vi.fn();
    const switched = createVoiceRecorderSession({
      sessionId: 'rec-switch',
      projectId: 'proj-a',
      onReleaseResources: releaseA,
    });
    switched.start();
    switched.pushSamples(new Float32Array([0.5, -0.5]), 48_000);

    const switchOutcome = await switched.stopAndVerifySave({
      activeProjectId: 'proj-b',
      saveWav: async () => undefined,
      publishToPeakCache: publishA,
      addOnceToProjectBin: binA,
    });
    expect(releaseA).toHaveBeenCalledTimes(1);
    expect(switchOutcome.status).toBe('discarded-project-switched');
    expect(switchOutcome.projectBinEntryCount).toBe(0);
    expect(switchOutcome.recoverableDraft?.peaks).toHaveLength(1);
    expect(publishA).not.toHaveBeenCalled();
    expect(binA).not.toHaveBeenCalled();

    // Device failure preserves recoverable draft and releases resources.
    const releaseB = vi.fn();
    const failed = createVoiceRecorderSession({
      sessionId: 'rec-fail',
      projectId: 'proj-a',
      onReleaseResources: releaseB,
    });
    failed.start();
    failed.pushSamples(new Float32Array([0.4]), 48_000);
    const draft = failed.failDevice('Microphone disconnected');
    expect(releaseB).toHaveBeenCalledTimes(1);
    expect(draft.reason).toBe('Microphone disconnected');
    expect(draft.peaks).toHaveLength(1);

    // Cancel clears temporary buffer and releases resources without publishing.
    const releaseC = vi.fn();
    const cancelled = createVoiceRecorderSession({
      sessionId: 'rec-cancel',
      projectId: 'proj-a',
      onReleaseResources: releaseC,
    });
    cancelled.start();
    cancelled.pushSamples(new Float32Array([0.6]), 48_000);
    expect(cancelled.cancel()).toEqual({ resourcesClosed: true, published: false });
    expect(releaseC).toHaveBeenCalledTimes(1);
  });
});
