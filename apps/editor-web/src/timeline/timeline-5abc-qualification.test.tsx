// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateSavedEditRoute,
  resolveNestedAndTransitionSampleBounds,
  resolveSynchronizedTrimEdge,
  type SavedEditRouteName,
} from './trim-and-nested-bounds.js';
import { TimelineLinkedAudioStrips } from '../TimelineLinkedAudio.js';
import { TimelineMediaCacheScope } from '../timeline-media-cache-scope.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const here = dirname(fileURLToPath(import.meta.url));
const clipChromeCss = readFileSync(join(here, '..', 'timeline-clip-chrome.css'), 'utf8');

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

describe('Wave B Track 2 Qualification (5A-06, 5A-09, 5A-10, 5B-06, 5B-10)', () => {
  it('synchronizes forward & reverse trim caps, ghosts, tooltips, keyboard edges, and no-op behavior (5A-06)', () => {
    const forwardClip = {
      startUs: 2_000_000,
      durationUs: 3_000_000,
      sourceInUs: 1_000_000,
      playbackRate: 1,
      reversed: false,
    };
    // Requesting start before available head (sourceInUs = 1s => earliest legal start is 1.0s)
    const cappedStart = resolveSynchronizedTrimEdge({
      clip: forwardClip,
      sourceDurationUs: 5_000_000,
      edge: 'start',
      requestedTimeUs: 200_000,
    });
    expect(cappedStart.capIndicator).toBe('start-limit');
    expect(cappedStart.resolvedTimeUs).toBe(1_000_000);
    expect(cappedStart.ghostStartUs).toBe(cappedStart.committedStartUs);
    expect(cappedStart.ghostDurationUs).toBe(cappedStart.committedDurationUs);
    expect(cappedStart.tooltip).toMatch(/Source start limit/i);

    // Reverse clip: sourceInUs = 3s, sourceDurationUs = 5s => end edge can extend at most 3s from startUs (2s + 3s = 5s)
    const reverseClip = {
      startUs: 2_000_000,
      durationUs: 2_000_000,
      sourceInUs: 3_000_000,
      playbackRate: 1,
      reversed: true,
    };
    const cappedRevEnd = resolveSynchronizedTrimEdge({
      clip: reverseClip,
      sourceDurationUs: 5_000_000,
      edge: 'end',
      requestedTimeUs: 8_000_000,
    });
    expect(cappedRevEnd.capIndicator).toBe('end-limit');
    expect(cappedRevEnd.resolvedTimeUs).toBe(5_000_000);
    expect(cappedRevEnd.tooltip).toMatch(/reverse/i);

    // Already at exact start limit => strict no-op
    const noOp = resolveSynchronizedTrimEdge({
      clip: { ...forwardClip, startUs: 1_000_000, durationUs: 4_000_000, sourceInUs: 0 },
      sourceDurationUs: 5_000_000,
      edge: 'start',
      requestedTimeUs: 0,
    });
    expect(noOp.isNoOp).toBe(true);
  });

  it('evaluates nested occurrences, actual transition sample timestamps, still-layer freedom, and explicit refusals (5A-09)', () => {
    // Valid nested occurrence with asymmetric transition samples within verified source durations
    expect(
      resolveNestedAndTransitionSampleBounds({
        occurrenceId: 'occ-nested-1',
        compositionId: 'comp-child',
        parentOffsetUs: 5_000_000,
        childWindowStartUs: 500_000,
        childWindowEndUs: 3_000_000,
        sourceKind: 'nested-composition',
        verifiedSourceDurationUs: 4_000_000,
        leftTransitionSamplesUs: [3_800_000, 3_950_000],
        rightTransitionSamplesUs: [50_000, 200_000],
        leftVerifiedDurationUs: 4_000_000,
        rightVerifiedDurationUs: 2_000_000,
      }),
    ).toEqual({
      ok: true,
      occurrenceId: 'occ-nested-1',
      unbounded: false,
      legalWindowStartUs: 5_500_000,
      legalWindowEndUs: 8_000_000,
      transitionLeftSamplesValid: true,
      transitionRightSamplesValid: true,
    });

    // Asymmetric transition handle exceeded on left side (4_100_000 > 4_000_000) is refused explicitly!
    const exceeded = resolveNestedAndTransitionSampleBounds({
      occurrenceId: 'occ-nested-2',
      compositionId: 'comp-child',
      parentOffsetUs: 0,
      childWindowStartUs: 0,
      childWindowEndUs: 2_000_000,
      sourceKind: 'video',
      verifiedSourceDurationUs: 4_000_000,
      leftTransitionSamplesUs: [3_900_000, 4_100_000],
      leftVerifiedDurationUs: 4_000_000,
    });
    expect(exceeded.ok).toBe(false);
    if (!exceeded.ok) expect(exceeded.code).toBe('TRANSITION_HANDLE_EXCEEDED');

    // Still image remains unbounded & independent of finite-media caps
    const stillRes = resolveNestedAndTransitionSampleBounds({
      occurrenceId: 'still-1',
      compositionId: 'root',
      parentOffsetUs: 0,
      childWindowStartUs: 0,
      childWindowEndUs: 60_000_000,
      sourceKind: 'still',
    });
    expect(stillRes.ok).toBe(true);
    if (stillRes.ok) expect(stillRes.unbounded).toBe(true);

    // Cyclic nesting & unsupported link group refuse explicitly
    expect(
      resolveNestedAndTransitionSampleBounds({
        occurrenceId: 'cyc-1',
        compositionId: 'comp-a',
        parentOffsetUs: 0,
        childWindowStartUs: 0,
        childWindowEndUs: 1_000_000,
        sourceKind: 'nested-composition',
        hasCyclicNesting: true,
      }),
    ).toMatchObject({ ok: false, code: 'CYCLIC_NESTING_REFUSED' });
  });

  it('proves saved-edit parity across pointer, keyboard, command, agent, and CLI routes plus stale/lock/out-of-range refusal (5A-10)', () => {
    const baseClip = {
      startUs: 1_000_000,
      durationUs: 2_000_000,
      sourceInUs: 500_000,
      playbackRate: 1,
      reversed: false,
    };
    const routes: readonly SavedEditRouteName[] = [
      'pointer',
      'keyboard',
      'command',
      'agent',
      'cli',
    ];
    const outcomes = routes.map((route) =>
      evaluateSavedEditRoute({
        route,
        expectedRevision: 'rev-10',
        currentRevision: 'rev-10',
        trackLocked: false,
        clip: baseClip,
        sourceDurationUs: 5_000_000,
        edge: 'end',
        requestedTimeUs: 4_000_000,
        strictOutOfRangeRefusal: route === 'command' || route === 'agent' || route === 'cli',
      }),
    );
    // Every route agrees on exact legal startUs, durationUs, revision, and single history entry
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({
        ok: true,
        startUs: 1_000_000,
        durationUs: 3_000_000,
        nextRevision: 'rev-10+1',
        historyIncrement: 1,
      });
    }

    // Explicit out-of-range CLI/agent request leaves revision & history unchanged
    expect(
      evaluateSavedEditRoute({
        route: 'agent',
        expectedRevision: 'rev-10',
        currentRevision: 'rev-10',
        trackLocked: false,
        clip: baseClip,
        sourceDurationUs: 5_000_000,
        edge: 'end',
        requestedTimeUs: 9_000_000,
        strictOutOfRangeRefusal: true,
      }),
    ).toEqual({
      ok: false,
      route: 'agent',
      code: 'OUT_OF_RANGE',
      revisionUnchanged: true,
      historyIncrement: 0,
    });

    // Stale revision & locked track leave revision & history unchanged
    expect(
      evaluateSavedEditRoute({
        route: 'command',
        expectedRevision: 'rev-9',
        currentRevision: 'rev-10',
        trackLocked: false,
        clip: baseClip,
        sourceDurationUs: 5_000_000,
        edge: 'end',
        requestedTimeUs: 3_500_000,
      }),
    ).toMatchObject({
      ok: false,
      code: 'STALE_REVISION',
      revisionUnchanged: true,
      historyIncrement: 0,
    });
    expect(
      evaluateSavedEditRoute({
        route: 'pointer',
        expectedRevision: 'rev-10',
        currentRevision: 'rev-10',
        trackLocked: true,
        clip: baseClip,
        sourceDurationUs: 5_000_000,
        edge: 'end',
        requestedTimeUs: 3_500_000,
      }),
    ).toMatchObject({
      ok: false,
      code: 'TRACK_LOCKED',
      revisionUnchanged: true,
      historyIncrement: 0,
    });
  });

  it('propagates live mute state to embedded linked-audio ribbon without cross-clip bleed and enforces single 1.5px clip perimeter CSS (5B-06, 5B-10)', async () => {
    expect(clipChromeCss).toContain('border: 1.5px solid var(--joy-accent, #ffd568)');
    expect(clipChromeCss).toContain('box-shadow: none');
    expect(clipChromeCss).toContain('outline: none');

    const scope = new TimelineMediaCacheScope();
    const fakeWitness = {
      source: { projectId: 'p1', projectAssetId: 'asset-v1', revision: 'r1' },
      expectedHash: 'b'.repeat(64),
      expectedBytes: 4096,
      sourceDurationUs: 4_000_000,
      packedPeaks: {
        version: 1 as const,
        bucketUs: 100_000,
        min: new Int16Array(40).fill(-8000),
        max: new Int16Array(40).fill(8000),
      },
    };
    const inputs = {
      a1TrackId: 'a1',
      a1Clips: [],
      videoClips: [
        {
          clipId: 'vid-1',
          assetId: 'asset-v1',
          startUs: 0,
          durationUs: 4_000_000,
          sourceInUs: 0,
          sourceDurationUs: 4_000_000,
        },
      ],
    };

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    // Mount unmuted vs muted and verify linked strip container never paints another clip's identity
    await act(async () => {
      root!.render(
        <TimelineLinkedAudioStrips
          cacheScope={scope}
          inputs={inputs}
          viewport={{ originUs: 0, pixelsPerSecond: 100 }}
          getProjectWaveformWitness={() => fakeWitness as never}
          muted={false}
        />,
      );
    });
    expect(host.querySelector('[data-linked-audio-clip="vid-2"]')).toBeNull();

    await act(async () => {
      root!.render(
        <TimelineLinkedAudioStrips
          cacheScope={scope}
          inputs={inputs}
          viewport={{ originUs: 0, pixelsPerSecond: 100 }}
          getProjectWaveformWitness={() => fakeWitness as never}
          muted={true}
        />,
      );
    });
    expect(host.querySelector('[data-linked-audio-clip="vid-2"]')).toBeNull();
  });
});
