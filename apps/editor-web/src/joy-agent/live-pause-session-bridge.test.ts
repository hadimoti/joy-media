import { describe, expect, it, vi } from 'vitest';
import { createAgentPresenceStore } from '../agent-presence.js';
import {
  createLivePauseSessionBridge,
  getLivePauseBridgeForStore,
} from './live-pause-session-bridge.js';
import { JoyComposerDraftStore } from './ui/composer-draft-store.js';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('CI-1..CI-4: LivePauseSessionBridge (WeakMap per-store authoritative pause & Send-and-Resume)', () => {
  it('isolates bridges per AgentPresenceStore, transitions running -> paused -> resumed, aborts cooperatively without cancelling, and invokes steering once', async () => {
    const storeA = createAgentPresenceStore();
    const storeB = createAgentPresenceStore();
    expect(getLivePauseBridgeForStore(storeA)).not.toBe(getLivePauseBridgeForStore(storeB));

    let clock = 10_000;
    const bridge = createLivePauseSessionBridge({ now: () => (clock += 25) });
    const draftStore = new JoyComposerDraftStore();
    const storage = memoryStorage();
    const onCooperativeAbort = vi.fn();
    const onResumeContinuation = vi.fn();

    bridge.syncActiveRun({
      projectId: 'proj-live',
      sessionId: 'sess-live',
      runId: 'run-live-1',
      revisionId: 'rev-1',
      workPhase: 'streaming',
      hasPendingApproval: false,
      playheadUs: 2_000_000,
      selectedClipIds: ['clip-intro'],
      activeSurface: 'timeline',
      taskSummary: 'Trim intro clip',
      draftStore,
      draftScopeKey: 'proj-live::sess-live',
      storage,
      providerId: 'deepseek',
      modelLabel: 'deepseek-reasoner',
      getLatestRevisionId: () => 'rev-1',
      getLatestPlayheadUs: () => 2_000_000,
      getLatestSelectedClipIds: () => ['clip-intro'],
      onCooperativeAbort,
      onResumeContinuation,
    });

    expect(bridge.getBinding()?.pauseStatus).toBe('running');

    // Request pause -> cooperatively aborts stream and reaches authoritative `paused`.
    bridge.getBinding()?.onRequestPause();
    await vi.waitFor(() => {
      expect(bridge.getBinding()?.pauseStatus).toBe('paused');
    });
    expect(onCooperativeAbort).toHaveBeenCalledWith('run-live-1');
    expect(bridge.getBinding()?.contextSummary).toContain('clip-intro');
    expect(bridge.getBinding()?.contextSummary).toContain('00:00:02:00');

    // Clearing non-paused runs while paused MUST keep the paused binding intact!
    bridge.clearIfNotPaused('run-live-1');
    expect(bridge.getBinding()?.pauseStatus).toBe('paused');

    // Send-and-Resume passes steering instruction once and clears binding cleanly.
    bridge.getBinding()?.onResume('Keep the opening title visible');
    await vi.waitFor(() => {
      expect(onResumeContinuation).toHaveBeenCalledTimes(1);
    });
    expect(onResumeContinuation).toHaveBeenCalledWith('Keep the opening title visible');
    expect(bridge.getBinding()).toBeUndefined();
  });

  it('captures distinct nested user selection vs agent target and verified retimed sourceTime on pause (CI-2-01, CI-2-04)', async () => {
    let clock = 20_000;
    const bridge = createLivePauseSessionBridge({ now: () => (clock += 20) });
    const draftStore = new JoyComposerDraftStore();
    const storage = memoryStorage();
    const onResumeContinuation = vi.fn();

    bridge.syncActiveRun({
      projectId: 'proj-nested',
      sessionId: 'sess-nested',
      runId: 'run-nested-1',
      revisionId: 'rev-10',
      workPhase: 'reading',
      hasPendingApproval: false,
      playheadUs: 3_500_000,
      selectedClipIds: ['clip-user-selected'],
      activeSurface: 'timeline',
      taskSummary: 'Inspect retimed B-roll clip',
      draftStore,
      draftScopeKey: 'proj-nested::sess-nested',
      storage,
      getLatestRevisionId: () => 'rev-10',
      getLatestPlayheadUs: () => 3_500_000,
      getLatestSelectedClipIds: () => ['clip-user-selected'],
      getLatestCompositionId: () => 'comp-nested-01',
      getLatestFps: () => ({ num: 30000, den: 1001 }),
      getLatestUserSelectionTargets: () => [
        {
          objectId: 'clip-user-selected',
          kind: 'clip',
          occurrencePath: ['comp-nested-01', 'track-v2', 'clip-user-selected'],
        },
      ],
      getLatestSourceTimeSample: () => ({
        available: true,
        sourceTimeUs: 7_000_000,
        mappingConfidence: 'verified-retimed',
        mediaAssetId: 'asset-broll-4k',
      }),
      getLatestAgentTargetIds: () => ['clip-agent-target'],
      getLatestAgentTargetOccurrencePath: () => [
        'comp-nested-01',
        'timeline',
        'track-v1',
        'clip-agent-target',
      ],
      getLatestKnownReceiptIds: () => ['exec-receipt-9'],
      getLatestTargetStatuses: () => [
        { targetId: 'clip-user-selected', exists: true, locked: false },
      ],
      onCooperativeAbort: vi.fn(),
      onResumeContinuation,
    });

    bridge.getBinding()?.onRequestPause();
    await vi.waitFor(() => {
      expect(bridge.getBinding()?.pauseStatus).toBe('paused');
    });

    const rawJson = bridge.getBinding()?.pauseContextJson;
    expect(rawJson).toBeTruthy();
    const snap = JSON.parse(rawJson!);
    expect(snap.compositionId).toBe('comp-nested-01');
    expect(snap.playhead.fpsNumerator).toBe(30000);
    expect(snap.playhead.fpsDenominator).toBe(1001);
    expect(snap.sourceTime.status).toBe('available');
    expect(snap.sourceTime.sourceTimeUs).toBe(7_000_000);
    expect(snap.sourceTime.mappingConfidence).toBe('verified-retimed');
    expect(snap.userSelection.primaryTarget.objectId).toBe('clip-user-selected');
    expect(snap.userSelection.primaryTarget.occurrencePath).toEqual([
      'comp-nested-01',
      'track-v2',
      'clip-user-selected',
    ]);
    expect(snap.interruptedWork.agentTargetIds).toEqual(['clip-agent-target']);
    expect(snap.interruptedWork.agentTargetOccurrencePath).toEqual([
      'comp-nested-01',
      'timeline',
      'track-v1',
      'clip-agent-target',
    ]);
    expect(snap.interruptedWork.knownReceiptIds).toEqual(['exec-receipt-9']);

    // Empty Resume completes cleanly without creating an empty steering turn (CI-2-03)
    bridge.getBinding()?.onResume('   ');
    await vi.waitFor(() => {
      expect(bridge.getBinding()).toBeUndefined();
    });
    expect(onResumeContinuation).toHaveBeenCalledWith('');
  });
});
