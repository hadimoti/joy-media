import { describe, expect, it } from 'vitest';
import {
  RetimePreviewTransportController,
  type CompositionAudioMapEntry,
} from './retime-preview-transport.js';

function makeCurvedEntry(
  overrides: Partial<CompositionAudioMapEntry> = {},
): CompositionAudioMapEntry {
  return {
    clipId: 'curved-1',
    assetId: 'asset-v1',
    revision: 'rev-1',
    startUs: 1_000_000,
    durationUs: 2_000_000,
    muted: false,
    // Non-linear quadratic ramp: sourceTime = (local/duration)^2 * 4_000_000
    evaluateAtCompositionUs: (timeUs) => {
      const local = timeUs - 1_000_000;
      if (local < 0 || local >= 2_000_000) return undefined;
      const u = local / 2_000_000;
      return {
        sourceTimeUs: Math.round(u * u * 4_000_000),
        localRate: Math.max(0.25, 4 * u),
        direction: 1,
      };
    },
    ...overrides,
  };
}

describe('composition-map preview transport & seek controller (4C.3-09)', () => {
  it('evaluates seek, continuous play, loop restart, and nested projection from the exact same map', () => {
    const entry = makeCurvedEntry();
    const transport = new RetimePreviewTransportController('rev-1', [entry]);

    const seekStep = transport.seek(2_000_000); // u = 0.5 -> sourceTimeUs = 1_000_000, rate = 2
    const playStep = transport.advancePlay(2_000_000);
    expect(seekStep.activeClips).toEqual(playStep.activeClips);
    expect(seekStep.activeClips[0]).toMatchObject({
      sourceTimeUs: 1_000_000,
      localRate: 2,
      direction: 1,
      silent: false,
    });

    // Loop restart back to start uses the exact same map and advances generation cleanly.
    const loopStep = transport.loopRestart(1_500_000); // u = 0.25 -> sourceTimeUs = 250_000
    expect(loopStep.mode).toBe('loop-restart');
    expect(loopStep.activeClips[0]!.sourceTimeUs).toBe(250_000);

    // Nested occurrence offset shifts into the exact same composition map.
    const nestedTransport = new RetimePreviewTransportController('rev-1', [
      makeCurvedEntry({ startUs: 0, durationUs: 1_000_000, nestedOffsetUs: 1_500_000 }),
    ]);
    const nestedStep = nestedTransport.seek(500_000); // maps to 2_000_000 -> sourceTimeUs 1_000_000
    expect(nestedStep.activeClips[0]!.sourceTimeUs).toBe(1_000_000);
  });

  it('retires stale consumers on rapid mute/seek/backward-seek/revision change and blocks late revival after close', async () => {
    const transport = new RetimePreviewTransportController('rev-1', [makeCurvedEntry()]);
    transport.seek(2_000_000);

    // Start a slow consumer on rev-1 at t=2s.
    let resolveStale!: (v: { sourceTimeUs: number }) => void;
    let staleSignal!: AbortSignal;
    const stalePromise = transport.scheduleDecodeConsumer('curved-1', (req) => {
      staleSignal = req.signal;
      return new Promise((resolve) => {
        resolveStale = resolve;
      });
    });
    expect(transport.pendingConsumerCount).toBe(1);

    // Backward seek + revision change + mute retires the pending consumer immediately!
    const backward = transport.advancePlay(1_500_000);
    expect(backward.retiredConsumerCount).toBe(1);
    expect(staleSignal.aborted).toBe(true);

    // Resolving the stale consumer late must NOT publish output!
    resolveStale({ sourceTimeUs: 1_000_000 });
    const staleResult = await stalePromise;
    expect(staleResult.admitted).toBe(false);
    expect(transport.published).toHaveLength(0);

    // Revision update with replaced source retires old leases and admits fresh decode.
    transport.updateRevision('rev-2', [
      makeCurvedEntry({ assetId: 'asset-v2', revision: 'rev-2' }),
    ]);
    const freshResult = await transport.scheduleDecodeConsumer('curved-1', async (req) => {
      expect(req.assetId).toBe('asset-v2');
      expect(req.revision).toBe('rev-2');
      return { sourceTimeUs: req.sourceTimeUs };
    });
    expect(freshResult.admitted).toBe(true);
    expect(transport.published).toHaveLength(1);

    // Muting skips scheduling avoidable decode.
    transport.setClipMuted('curved-1', true);
    const mutedResult = await transport.scheduleDecodeConsumer('curved-1', async () => ({
      sourceTimeUs: 0,
    }));
    expect(mutedResult.admitted).toBe(false);

    // Project close aborts pending consumers and prevents any late output from reviving playback.
    transport.setClipMuted('curved-1', false);
    let resolveAfterClose!: (v: { sourceTimeUs: number }) => void;
    let closeSignal!: AbortSignal;
    const closingPromise = transport.scheduleDecodeConsumer('curved-1', (req) => {
      closeSignal = req.signal;
      return new Promise((resolve) => {
        resolveAfterClose = resolve;
      });
    });
    const released = transport.close();
    expect(released).toBe(1);
    expect(closeSignal.aborted).toBe(true);
    expect(transport.isClosed).toBe(true);
    resolveAfterClose({ sourceTimeUs: 999 });
    expect((await closingPromise).admitted).toBe(false);
    expect(transport.published).toHaveLength(1);
  });
});
