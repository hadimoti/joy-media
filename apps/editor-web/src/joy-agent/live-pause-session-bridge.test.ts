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
});
