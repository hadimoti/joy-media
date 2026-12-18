import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countZeroResourceCloses,
  evaluateLifecycleCycles,
  evaluateSustainedPlaybackBaseline,
  measurePlayback,
  summarizePlayback,
  worstPlaybackDropRate,
} from './performance.mjs';

test('excludes source changes from decoded playback deltas', () => {
  const sample = (id, presented, totalVideoFrames, droppedVideoFrames) => ({
    id,
    presented,
    totalVideoFrames,
    droppedVideoFrames,
  });
  assert.deepEqual(
    summarizePlayback([
      sample(1, 3, 6, 1),
      sample(1, 4, 8, 1),
      sample(1, 3, 9, 0),
      sample(2, 1, 1, 0),
      sample(1, 5, 11, 0),
      sample(2, 4, 7, 1),
    ]),
    { total: 10, dropped: 1, counterResets: 1, droppedFramePercent: 10 },
  );
  assert.equal(summarizePlayback([sample(1, 1, 1, 1)]).droppedFramePercent, undefined);
});

test('requires a long enough sample for each scenario and keeps the worst drop rate', () => {
  const showcase = { total: 209, droppedFramePercent: (100 * 4) / 209 };
  const shortMixed = { total: 6, droppedFramePercent: 0 };
  const sustainedMixed = { total: 215, droppedFramePercent: 0 };
  assert.equal(worstPlaybackDropRate([showcase, shortMixed]), undefined);
  assert.equal(worstPlaybackDropRate([showcase, sustainedMixed]), showcase.droppedFramePercent);
  assert.equal(worstPlaybackDropRate([{ total: 210, droppedFramePercent: undefined }]), undefined);
});

test('measures with the unique stopped Monitor forward control and always stops', async () => {
  const calls = [];
  const button = (name) => ({
    waitFor: async () => calls.push(`visible:${name}`),
    count: async () => 1,
    getAttribute: async () => 'false',
    click: async () => calls.push(`click:${name}`),
  });
  const page = {
    locator: (selector) => {
      assert.equal(selector, '.monitor-panel');
      return {
        getByRole: (role, options) => {
          assert.equal(role, 'button');
          assert.equal(options.exact, true);
          return button(options.name);
        },
      };
    },
    evaluate: async () => {
      calls.push('evaluate');
      return [];
    },
    waitForFunction: async (_fn, target, options) => {
      assert.equal(target, 6);
      assert.equal(options.timeout, 5500);
      calls.push('wait');
    },
  };
  assert.deepEqual(await measurePlayback(page), []);
  assert.deepEqual(calls, [
    'visible:Play forward, press again to go faster (L)',
    'visible:Stop (K)',
    'evaluate',
    'click:Play forward, press again to go faster (L)',
    'wait',
    'evaluate',
    'click:Stop (K)',
    'evaluate',
  ]);
});

test('refuses to start an already playing Monitor', async () => {
  const control = {
    waitFor: async () => {},
    count: async () => 1,
    getAttribute: async () => 'true',
  };
  const page = { locator: () => ({ getByRole: () => control }) };
  await assert.rejects(measurePlayback(page), /must be stopped/);
});

const SAMPLE_SHA = 'bfbdb687412135ba6eeadc27e7cd896041985c9a';
const SAMPLE_BUILD = 'a'.repeat(64);

function validBaselineInput(overrides = {}) {
  return {
    candidateSha: SAMPLE_SHA,
    buildIdentity: SAMPLE_BUILD,
    workerSelection: {
      mode: 'worker',
      actualRenderer: 'pixi-offscreen-worker',
      coldEntryVerified: true,
      videoAndTransitionVerified: true,
    },
    fallbackObserved: true,
    resizeVerified: true,
    runs: [
      {
        scenario: 'sustained-video-transition',
        candidateSha: SAMPLE_SHA,
        buildIdentity: SAMPLE_BUILD,
        total: 180,
        dropped: 3,
        droppedFramePercent: (100 * 3) / 180,
      },
      {
        scenario: 'sustained-mixed-fps-resize',
        candidateSha: SAMPLE_SHA,
        buildIdentity: SAMPLE_BUILD,
        total: 120,
        dropped: 2,
        droppedFramePercent: (100 * 2) / 120,
      },
    ],
    metrics: {
      firstDecodedFrameMs: 420,
      longestRendererTaskMs: 84,
      peakConcurrentDecoders: 2,
      rssGrowthMiB: 28,
      listenerGrowth: 4,
    },
    trackOutcomes: [
      {
        action: 'track.mute',
        status: 'passed',
        candidateSha: SAMPLE_SHA,
        buildIdentity: SAMPLE_BUILD,
      },
      {
        action: 'track.solo',
        status: 'passed',
        candidateSha: SAMPLE_SHA,
        buildIdentity: SAMPLE_BUILD,
      },
      {
        action: 'track.hide',
        status: 'passed',
        candidateSha: SAMPLE_SHA,
        buildIdentity: SAMPLE_BUILD,
      },
      {
        action: 'transport.playhead',
        status: 'passed',
        candidateSha: SAMPLE_SHA,
        buildIdentity: SAMPLE_BUILD,
      },
    ],
    ...overrides,
  };
}

test('0A-04: passes sustained worker, transition, resize, fallback and track outcomes within original budgets', () => {
  const result = evaluateSustainedPlaybackBaseline(validBaselineInput());
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.failures, []);
  assert.equal(result.trackOutcomes.length, 4);
  assert.ok(result.worstDropRate <= 5);
});

test('0A-04: rejects relabelled historical runs or mismatched build identities', () => {
  const result = evaluateSustainedPlaybackBaseline(
    validBaselineInput({
      runs: [
        {
          scenario: 'historical-capture',
          candidateSha: 'c85f154c00000000000000000000000000000000',
          buildIdentity: SAMPLE_BUILD,
          total: 240,
          dropped: 0,
          droppedFramePercent: 0,
        },
      ],
    }),
  );
  assert.equal(result.status, 'fail');
  assert.ok(result.failures.includes('stale-or-relabelled-run:historical-capture'));
});

test('0A-04: fails on short samples, over-budget drops/longtasks, or missing fallback/resize', () => {
  const result = evaluateSustainedPlaybackBaseline(
    validBaselineInput({
      fallbackObserved: false,
      resizeVerified: false,
      runs: [
        {
          scenario: 'short-burst',
          candidateSha: SAMPLE_SHA,
          buildIdentity: SAMPLE_BUILD,
          total: 12,
          dropped: 1,
          droppedFramePercent: 8.33,
        },
      ],
      metrics: {
        firstDecodedFrameMs: 1800,
        longestRendererTaskMs: 210,
        peakConcurrentDecoders: 3,
        rssGrowthMiB: 120,
        listenerGrowth: 35,
      },
    }),
  );
  assert.equal(result.status, 'fail');
  assert.ok(result.failures.includes('worker-fallback-unverified'));
  assert.ok(result.failures.includes('resize-presentation-unverified'));
  assert.ok(result.failures.includes('insufficient-sample-duration:short-burst'));
  assert.ok(result.failures.includes('over-budget:longestRendererTaskMs:210>150'));
  assert.ok(result.failures.includes('over-budget:listenerGrowth:35>20'));
});

test('0A-04: retains failing mute/solo/hide/playhead outcomes truthfully with candidate provenance', () => {
  const result = evaluateSustainedPlaybackBaseline(
    validBaselineInput({
      trackOutcomes: [
        {
          action: 'track.mute',
          status: 'failed',
          candidateSha: SAMPLE_SHA,
          buildIdentity: SAMPLE_BUILD,
          detail: 'Audio remained audible while track muted',
        },
      ],
    }),
  );
  assert.equal(result.status, 'fail');
  assert.ok(result.failures.includes('track-outcome-failed:track.mute'));
  assert.equal(result.trackOutcomes[0].status, 'failed');
  assert.equal(result.trackOutcomes[0].candidateSha, SAMPLE_SHA);
});

function makeCloseEvents(closeCount) {
  const events = [];
  for (let i = 0; i < closeCount; i++) {
    events.push({
      at: i * 1000 + 100,
      'primary-decoder': 1,
      'partner-decoder': 0,
      'audio-context': 1,
      'pixi-renderer': 1,
      'gpu-frame-url': 0,
    });
    events.push({
      at: i * 1000 + 500,
      'primary-decoder': 0,
      'partner-decoder': 0,
      'audio-context': 0,
      'pixi-renderer': 0,
      'gpu-frame-url': 0,
    });
  }
  return events;
}

test('0A-03: passes clean 3-cycle foreground open/close within original listener & RSS budgets with 0 retained roots', () => {
  const result = evaluateLifecycleCycles({
    candidateSha: SAMPLE_SHA,
    buildIdentity: SAMPLE_BUILD,
    baseline: {
      rawListeners: 3860,
      activeAttachedListeners: 3796,
      activeWindowListeners: 39,
      rssMiB: 1340,
    },
    cycles: [
      {
        label: 'reopen-1',
        rawListeners: 3872,
        activeAttachedListeners: 3796,
        activeWindowListeners: 39,
        rssMiB: 1360,
        retainedRoots: 0,
        workerRetired: true,
      },
      {
        label: 'reopen-2',
        rawListeners: 3868,
        activeAttachedListeners: 3796,
        activeWindowListeners: 39,
        rssMiB: 1390,
        retainedRoots: 0,
        workerRetired: true,
      },
      {
        label: 'reopen-3',
        rawListeners: 3861,
        activeAttachedListeners: 3796,
        activeWindowListeners: 39,
        rssMiB: 1395,
        retainedRoots: 0,
        workerRetired: true,
      },
    ],
    settledSample: { rawListeners: 3861, retainedRoots: 0 },
    resourceEvents: makeCloseEvents(3),
    forcedGcUsed: false,
    diagnosticOnly: false,
  });

  assert.equal(result.status, 'pass');
  assert.deepEqual(result.failures, []);
  assert.equal(result.budgets.listenerGrowth, 20);
  assert.equal(result.budgets.rssGrowthMiB, 96);
  assert.equal(result.counters.rawPeakListenerGrowth, 12);
  assert.equal(result.counters.rawFinalListenerGrowth, 1);
  assert.equal(result.counters.attachedListenerGrowth, 0);
  assert.equal(result.counters.windowListenerGrowth, 0);
  assert.equal(result.counters.retainedDetachedRootsAfterSettle, 0);
  assert.equal(result.counters.zeroCloseCount, 3);
  assert.equal(result.attribution.zeroRetainedActiveListeners, true);
});

test('0A-03: preserves original 20-listener budget and attributes C114 transient uncollected-DOM reopen-1 spike truthfully without masking', () => {
  // Exact C114 candidate-114-live-perf numbers: warm-baseline=6447, reopen-1=8778 (+2331), reopen-3=3997 (-2450),
  // activeAttached=3796 (+0 across all cycles), activeWindow=39 (+0), idle-40000=3861 with 0 retained roots.
  const c114 = evaluateLifecycleCycles({
    candidateSha: SAMPLE_SHA,
    buildIdentity: SAMPLE_BUILD,
    baseline: {
      rawListeners: 6447,
      activeAttachedListeners: 3796,
      activeWindowListeners: 39,
      rssMiB: 1344.7,
    },
    cycles: [
      {
        label: 'reopen-1',
        rawListeners: 8778,
        activeAttachedListeners: 3796,
        activeWindowListeners: 39,
        rssMiB: 1351.8,
        retainedRoots: 0,
        workerRetired: true,
      },
      {
        label: 'reopen-2',
        rawListeners: 6223,
        activeAttachedListeners: 3796,
        activeWindowListeners: 39,
        rssMiB: 1401.6,
        retainedRoots: 0,
        workerRetired: true,
      },
      {
        label: 'reopen-3',
        rawListeners: 3997,
        activeAttachedListeners: 3796,
        activeWindowListeners: 39,
        rssMiB: 1401.8,
        retainedRoots: 0,
        workerRetired: true,
      },
    ],
    settledSample: { rawListeners: 3861, retainedRoots: 0 },
    resourceEvents: makeCloseEvents(5),
    forcedGcUsed: false,
    diagnosticOnly: false,
  });

  // Fail-closed: raw peak 2331 > 20 still fails the raw budget gate (no threshold relaxation)...
  assert.equal(c114.status, 'fail');
  assert.ok(c114.failures.includes('over-budget:rawPeakListenerGrowth:2331>20'));
  // ...while transparently attributing the spike as transient uncollected DOM with 0 active listener growth and 0 retained roots.
  assert.equal(c114.counters.attachedListenerGrowth, 0);
  assert.equal(c114.counters.windowListenerGrowth, 0);
  assert.equal(c114.counters.rawFinalListenerGrowth, -2450);
  assert.equal(c114.counters.transientDetachedListenerPeak, 2331);
  assert.equal(c114.attribution.transientOnlyUncollectedDomPeak, true);
  assert.equal(c114.attribution.zeroRetainedActiveListeners, true);
});

test('0A-03: rejects forced GC, diagnosticOnly runs, retained detached roots, and unretired session resources', () => {
  const bad = evaluateLifecycleCycles({
    candidateSha: SAMPLE_SHA,
    buildIdentity: SAMPLE_BUILD,
    baseline: {
      rawListeners: 3860,
      activeAttachedListeners: 3796,
      activeWindowListeners: 39,
      rssMiB: 1340,
    },
    cycles: [
      {
        label: 'reopen-1',
        rawListeners: 3865,
        activeAttachedListeners: 3825,
        activeWindowListeners: 41,
        rssMiB: 1450,
        retainedRoots: 2,
        workerRetired: false,
      },
      {
        label: 'reopen-2',
        rawListeners: 3868,
        activeAttachedListeners: 3830,
        activeWindowListeners: 42,
        rssMiB: 1460,
        retainedRoots: 2,
        workerRetired: true,
      },
    ],
    settledSample: { rawListeners: 3868, retainedRoots: 2 },
    resourceEvents: [
      {
        at: 100,
        'primary-decoder': 1,
        'partner-decoder': 0,
        'audio-context': 1,
        'pixi-renderer': 1,
        'gpu-frame-url': 0,
      },
    ],
    forcedGcUsed: true,
    diagnosticOnly: true,
  });

  assert.equal(bad.status, 'fail');
  assert.ok(bad.failures.includes('forced-gc-prohibited'));
  assert.ok(bad.failures.includes('diagnostic-only-prohibited'));
  assert.ok(bad.failures.includes('insufficient-reopen-cycles:2<3'));
  assert.ok(bad.failures.includes('over-budget:attachedListenerGrowth:34>20'));
  assert.ok(bad.failures.includes('over-budget:rssGrowthMiB:120.00>96'));
  assert.ok(bad.failures.includes('retained-detached-roots:2'));
  assert.ok(bad.failures.includes('session-resources-not-retired'));
  assert.equal(countZeroResourceCloses(makeCloseEvents(4)), 4);
});
