import { describe, expect, it, vi } from 'vitest';
import {
  PlaybackOperationGate,
  playMediaWhenCurrent,
  shouldAdvanceReadyMediaAtEof,
} from './playback-operation.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('PlaybackOperationGate', () => {
  it('lazily shares one signal per epoch and aborts stale work synchronously on play or pause', () => {
    const gate = new PlaybackOperationGate();
    const first = gate.begin(true);
    const signal = gate.signalFor(first);
    expect(gate.signalFor(first)).toBe(signal);
    let invalidatedBeforeAbort = false;
    signal.addEventListener('abort', () => {
      invalidatedBeforeAbort = !gate.isCurrent(first);
    });
    const next = gate.begin(true);
    expect(invalidatedBeforeAbort).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(gate.signalFor(first).aborted).toBe(true);
    const nextSignal = gate.signalFor(next);
    expect(nextSignal.aborted).toBe(false);
    gate.begin(false);
    expect(nextSignal.aborted).toBe(true);
  });

  it('does not overwrite a newer epoch created reentrantly by an abort handler', () => {
    const gate = new PlaybackOperationGate();
    const first = gate.begin(true);
    let reentrant = -1;
    let reentrantSignal: AbortSignal | undefined;
    gate.signalFor(first).addEventListener('abort', () => {
      reentrant = gate.begin(true);
      reentrantSignal = gate.signalFor(reentrant);
    });
    const supersededPause = gate.begin(false);
    expect(gate.isCurrent(supersededPause)).toBe(false);
    expect(gate.isCurrent(reentrant)).toBe(true);
    expect(gate.intendsToPlay).toBe(true);
    expect(gate.signalFor(reentrant)).toBe(reentrantSignal);
    expect(reentrantSignal?.aborted).toBe(false);
    expect(gate.signalFor(supersededPause).aborted).toBe(true);
    gate.begin(false);
    expect(reentrantSignal?.aborted).toBe(true);
  });
  it('cannot advance a newly selected overlapping board card using the old live clock while media resolves', async () => {
    const gate = new PlaybackOperationGate();
    const oldEpoch = gate.begin(true);
    expect(gate.prepareMedia(oldEpoch, undefined) && gate.markMediaReady(oldEpoch)).toBe(true);
    const oldClockUs = 15_000_000;
    let playheadUs = 5_000_000;
    let selected = 'A';
    const advance = vi.fn();
    const capture = (epoch: number, clockUs: number) => {
      if (gate.liveMediaEpoch !== epoch) return;
      if (selected === 'B' && clockUs >= 2_000_000) {
        advance();
        gate.begin(true);
      } else if (selected === 'B') {
        playheadUs = 2_000_000 + clockUs;
      }
    };
    const pending = deferred();
    const seekEpoch = gate.begin(true);
    selected = 'B';
    playheadUs = 2_000_000;
    const ready = pending.promise.then(
      () => gate.prepareMedia(seekEpoch, undefined) && gate.markMediaReady(seekEpoch),
    );
    capture(oldEpoch, oldClockUs);
    expect(advance).not.toHaveBeenCalled();
    expect(playheadUs).toBe(2_000_000);
    expect(gate.isCurrent(seekEpoch)).toBe(true);
    expect(gate.liveMediaEpoch).toBeUndefined();
    pending.resolve();
    await expect(ready).resolves.toBe(true);
    capture(oldEpoch, oldClockUs);
    capture(seekEpoch, 100_000);
    expect(playheadUs).toBe(2_100_000);
    expect(advance).not.toHaveBeenCalled();
    expect(gate.isCurrent(seekEpoch)).toBe(true);
  });
  it('invalidates live media on pause and rejects stale readiness', () => {
    const gate = new PlaybackOperationGate();
    const first = gate.begin(true);
    expect(gate.prepareMedia(first, undefined) && gate.markMediaReady(first)).toBe(true);
    const paused = gate.begin(false);
    expect(gate.liveMediaEpoch).toBeUndefined();
    expect(gate.prepareMedia(first, undefined) && gate.markMediaReady(first)).toBe(false);
    expect(gate.prepareMedia(paused, undefined) && gate.markMediaReady(paused)).toBe(false);
    const next = gate.begin(true);
    expect(gate.prepareMedia(next, undefined) && gate.markMediaReady(next)).toBe(true);
    expect(gate.liveMediaEpoch).toBe(next);
  });
  it('retains the exact nested clip and playback mode when Back changes selection during live playback', () => {
    const root = {
      id: 'A',
      compositionPath: ['A'],
      startUs: 0,
      durationUs: 10_000_000,
      sourceInUs: 0,
    };
    const nested = {
      id: 'B',
      compositionPath: ['compound', 'B'],
      startUs: 2_000_000,
      durationUs: 2_000_000,
      sourceInUs: 15_000_000,
    };
    const gate = new PlaybackOperationGate<{ clip: typeof nested; mode: 'forward' }>();
    const epoch = gate.begin(true);
    expect(
      gate.prepareMedia(epoch, { clip: nested, mode: 'forward' }) && gate.markMediaReady(epoch),
    ).toBe(true);
    // Back changes the active timeline view and root lookup to A, not the media epoch.
    const selectedAfterBack = root;
    const live = gate.liveMedia!;
    expect(live.owner.clip).toBe(nested);
    expect(live.owner.clip.compositionPath).toEqual(['compound', 'B']);
    expect(live.owner.clip).not.toBe(selectedAfterBack);
    const sourceClockUs = 15_300_000;
    const rootClockUs = live.owner.clip.startUs + sourceClockUs - live.owner.clip.sourceInUs;
    expect(rootClockUs).toBe(2_300_000);
    expect(rootClockUs).toBeLessThan(live.owner.clip.startUs + live.owner.clip.durationUs);
    expect(live.owner.mode).toBe('forward');
    const newEpoch = gate.begin(true);
    expect(gate.liveMedia).toBeUndefined();
    expect(
      gate.prepareMedia(epoch, { clip: nested, mode: 'forward' }) && gate.markMediaReady(epoch),
    ).toBe(false);
    expect(
      gate.prepareMedia(newEpoch, { clip: root, mode: 'forward' }) && gate.markMediaReady(newEpoch),
    ).toBe(true);
    expect(gate.liveMedia?.owner.clip).toBe(root);
  });
  it('reconciles a forward EOF that occurred after primary playback starts but before readiness', async () => {
    const gate = new PlaybackOperationGate<{ mode: 'forward' }>();
    const epoch = gate.begin(true);
    expect(gate.prepareMedia(epoch, { mode: 'forward' })).toBe(true);
    expect(gate.mediaOwner?.mode).toBe('forward');
    expect(gate.liveMedia).toBeUndefined();
    const audio = deferred();
    const primary = { seeking: false, ended: false };
    const advance = vi.fn();
    const onReadyOrEnded = () => {
      const live = gate.liveMedia;
      if (live && shouldAdvanceReadyMediaAtEof(live.owner.mode, primary)) {
        advance(live.epoch);
        gate.begin(true);
      }
    };
    const ready = playMediaWhenCurrent(gate, epoch, () => audio.promise, vi.fn()).then(
      (started) => {
        if (started && gate.markMediaReady(epoch)) onReadyOrEnded();
      },
    );
    primary.ended = true;
    onReadyOrEnded(); // EOF arrives before replacement audio is ready.
    expect(advance).not.toHaveBeenCalled();
    audio.resolve();
    await ready;
    expect(advance).toHaveBeenCalledExactlyOnceWith(epoch);
    onReadyOrEnded();
    expect(advance).toHaveBeenCalledOnce();
    expect(shouldAdvanceReadyMediaAtEof('freeze', primary)).toBe(false);
    expect(shouldAdvanceReadyMediaAtEof('reverse', primary)).toBe(false);
    expect(shouldAdvanceReadyMediaAtEof('forward', { seeking: true, ended: true })).toBe(false);
    expect(shouldAdvanceReadyMediaAtEof('forward', { seeking: false, ended: false })).toBe(false);
  });
  it('does not start media after Space paused a pending load', async () => {
    const gate = new PlaybackOperationGate();
    const staleEpoch = gate.begin(true);
    gate.begin(false);
    const play = vi.fn(async () => undefined);

    await expect(playMediaWhenCurrent(gate, staleEpoch, play, vi.fn())).resolves.toBe(false);
    expect(play).not.toHaveBeenCalled();
  });

  it('re-pauses when Space wins while video.play is pending', async () => {
    const gate = new PlaybackOperationGate();
    const epoch = gate.begin(true);
    const pending = deferred();
    const pause = vi.fn();
    const result = playMediaWhenCurrent(gate, epoch, () => pending.promise, pause);

    gate.begin(false);
    pending.resolve();

    await expect(result).resolves.toBe(false);
    expect(pause).toHaveBeenCalledOnce();
  });

  it('does not let an old completion pause a newer Play operation', async () => {
    const gate = new PlaybackOperationGate();
    const oldEpoch = gate.begin(true);
    const pending = deferred();
    const pause = vi.fn();
    const result = playMediaWhenCurrent(gate, oldEpoch, () => pending.promise, pause);

    gate.begin(true);
    pending.resolve();

    await expect(result).resolves.toBe(false);
    expect(pause).not.toHaveBeenCalled();
  });
});
