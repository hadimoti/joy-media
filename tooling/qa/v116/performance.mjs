/* global document, window, PerformanceObserver, HTMLVideoElement */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const budgets = {
  shellReadyMs: 8_000,
  rendererReadyMs: 5_000,
  firstDecodedFrameMs: 1_500,
  wheelResponseMs: 125,
  scrubResponseMs: 125,
  longestRendererTaskMs: 150,
  droppedFramePercent: 5,
  peakConcurrentDecoders: 2,
  rssGrowthMiB: 96,
  listenerGrowth: 20,
};

export async function beginPerformance(page) {
  await page.evaluate(() => {
    const samples = [];
    const observer = new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) samples.push(entry.duration);
    });
    observer.observe({ type: 'longtask', buffered: true });
    window.__joyV116Perf = { samples, observer };
  });
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable');
  return session;
}

export async function samplePerformance(app, session) {
  const { metrics } = await session.send('Performance.getMetrics');
  const processes = await app.evaluate(({ app }) => app.getAppMetrics());
  return {
    heapBytes: metrics.find(({ name }) => name === 'JSHeapUsedSize')?.value ?? null,
    listeners: metrics.find(({ name }) => name === 'JSEventListeners')?.value ?? null,
    rssMiB: processes.every(({ memory }) => typeof memory?.workingSetSize === 'number')
      ? processes.reduce((total, { memory }) => total + memory.workingSetSize, 0) / 1024
      : null,
    processTypes: processes.map(({ type }) => type),
  };
}

export async function measureInputs(page) {
  const monitor = page.locator('[data-monitor-stage]').first();
  await monitor.hover();
  const priorZoom = await monitor.getAttribute('data-monitor-zoom');
  const wheelStart = performance.now();
  await page.mouse.wheel(0, -180);
  await page.waitForFunction(
    (initial) =>
      document.querySelector('[data-monitor-stage]')?.getAttribute('data-monitor-zoom') !== initial,
    priorZoom,
    { timeout: 1_000, polling: 'raf' },
  );
  const wheelResponseMs = performance.now() - wheelStart;

  const playhead = page.getByRole('slider', { name: 'Playhead', exact: true });
  const ruler = page.locator('.timeline-ruler').first();
  const start = await playhead.boundingBox();
  const bounds = await ruler.boundingBox();
  if (!start || !bounds) throw Error('Timeline playhead and ruler must be visible');
  const position = await playhead.getAttribute('aria-valuenow');
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  const dragStart = performance.now();
  try {
    await page.mouse.move(bounds.x + Math.min(bounds.width / 3, 110), bounds.y + bounds.height / 2);
    await page.waitForFunction(
      (initial) =>
        document
          .querySelector('[role=slider][aria-label=Playhead]')
          ?.getAttribute('aria-valuenow') !== initial,
      position,
      { timeout: 1_000, polling: 'raf' },
    );
    return { wheelResponseMs, scrubResponseMs: performance.now() - dragStart };
  } finally {
    await page.mouse.up();
  }
}

export async function measurePlayback(page, { targetFrames = 6, timeoutMs = 5500 } = {}) {
  const monitor = page.locator('.monitor-panel');
  const play = monitor.getByRole('button', {
    name: 'Play forward, press again to go faster (L)',
    exact: true,
  });
  const stop = monitor.getByRole('button', { name: 'Stop (K)', exact: true });
  await play.waitFor({ state: 'visible', timeout: 5000 });
  await stop.waitFor({ state: 'visible', timeout: 5000 });
  if ((await play.count()) !== 1 || (await stop.count()) !== 1)
    throw Error('Expected one Monitor forward and stop control');
  if ((await play.getAttribute('aria-pressed')) !== 'false')
    throw Error('Monitor must be stopped before playback measurement');
  await page.evaluate(() => {
    const callbacks = [];
    const ids = new WeakMap();
    let nextId = 0;
    const prototype = HTMLVideoElement.prototype;
    const original = prototype.requestVideoFrameCallback;
    if (typeof original !== 'function') throw Error('Chromium has no video-frame callback');
    let clickedAt;
    const capture = () => {
      clickedAt = performance.now();
    };
    document.addEventListener('click', capture, { once: true, capture: true });
    prototype.requestVideoFrameCallback = function (callback) {
      return original.call(this, (now, frame) => {
        if (clickedAt !== undefined) {
          if (!ids.has(this)) ids.set(this, ++nextId);
          const quality = this.getVideoPlaybackQuality();
          callbacks.push({
            id: ids.get(this),
            elapsedMs: now - clickedAt,
            presented: frame.presentedFrames,
            mediaTime: frame.mediaTime,
            totalVideoFrames: quality.totalVideoFrames,
            droppedVideoFrames: quality.droppedVideoFrames,
          });
        }
        callback(now, frame);
      });
    };
    window.__joyV116Playback = {
      callbacks,
      stop: () => {
        prototype.requestVideoFrameCallback = original;
      },
    };
  });
  try {
    await play.click();
    await page
      .waitForFunction(
        (target) => window.__joyV116Playback.callbacks.some((sample) => sample.presented >= target),
        targetFrames,
        { timeout: timeoutMs },
      )
      .catch(() => undefined);
  } finally {
    await page.evaluate(() => window.__joyV116Playback.stop());
    await stop.click();
  }
  return page.evaluate(() => window.__joyV116Playback.callbacks);
}

export function summarizePlayback(samples) {
  const previous = new Map();
  let total = 0;
  let dropped = 0;
  let counterResets = 0;
  for (const sample of samples) {
    const prior = previous.get(sample.id);
    previous.set(sample.id, sample);
    if (prior === undefined) continue;
    const frames = sample.totalVideoFrames - prior.totalVideoFrames;
    const lost = sample.droppedVideoFrames - prior.droppedVideoFrames;
    // The same HTML video element can switch sources and restart its counters.
    if (sample.presented < prior.presented || lost < 0 || frames < lost) {
      counterResets += 1;
      continue;
    }
    total += frames;
    dropped += lost;
  }
  return {
    total,
    dropped,
    counterResets,
    droppedFramePercent: total > 0 ? (100 * dropped) / total : undefined,
  };
}

/** Require sustained evidence for every requested playback scenario. */
export function worstPlaybackDropRate(qualities, minimumFrames = 60) {
  if (
    qualities.length === 0 ||
    qualities.some(
      ({ total, droppedFramePercent }) =>
        total < minimumFrames || !Number.isFinite(droppedFramePercent),
    )
  )
    return undefined;
  return Math.max(...qualities.map(({ droppedFramePercent }) => droppedFramePercent));
}

export function recordPerformance(outDir, values, unavailable = {}) {
  const results = Object.entries(budgets).map(([metric, budget]) => {
    const observed = values[metric];
    return {
      metric,
      budget,
      observed: observed ?? null,
      status: Number.isFinite(observed)
        ? observed <= budget
          ? 'within-budget'
          : 'over-budget'
        : 'unmeasured',
      ...(unavailable[metric] ? { detail: unavailable[metric] } : {}),
    };
  });
  writeFileSync(join(outDir, 'performance.json'), JSON.stringify(results, null, 2) + '\n');
  return results;
}

const HEX_SHA_PATTERN = /^[a-f0-9]{7,64}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

/**
 * Qualify a sustained worker + playback baseline capture against the original
 * 0A-04 budgets without relaxing thresholds or relabelling historical captures.
 */
export function evaluateSustainedPlaybackBaseline({
  candidateSha,
  buildIdentity,
  runs = [],
  workerSelection,
  fallbackObserved = false,
  resizeVerified = false,
  metrics = {},
  trackOutcomes = [],
  minimumFrames = 60,
}) {
  const failures = [];
  if (typeof candidateSha !== 'string' || !HEX_SHA_PATTERN.test(candidateSha)) {
    failures.push('missing-or-invalid-candidate-sha');
  }
  if (typeof buildIdentity !== 'string' || !SHA256_PATTERN.test(buildIdentity)) {
    failures.push('missing-or-invalid-build-identity');
  }

  if (
    !workerSelection ||
    (workerSelection.mode !== 'worker' && workerSelection.mode !== 'fallback') ||
    typeof workerSelection.actualRenderer !== 'string' ||
    workerSelection.actualRenderer.trim().length === 0
  ) {
    failures.push('missing-worker-selection-provenance');
  } else {
    if (workerSelection.coldEntryVerified !== true) failures.push('cold-entry-unverified');
    if (workerSelection.videoAndTransitionVerified !== true) {
      failures.push('video-transition-unverified');
    }
  }
  if (fallbackObserved !== true) failures.push('worker-fallback-unverified');
  if (resizeVerified !== true) failures.push('resize-presentation-unverified');

  if (!Array.isArray(runs) || runs.length === 0) {
    failures.push('missing-sustained-playback-runs');
  }
  const normalizedRuns = [];
  for (const run of runs) {
    if (run.candidateSha !== candidateSha || run.buildIdentity !== buildIdentity) {
      failures.push(`stale-or-relabelled-run:${run.scenario ?? 'unknown'}`);
      continue;
    }
    const summary = Array.isArray(run.samples)
      ? summarizePlayback(run.samples)
      : {
          total: run.total,
          dropped: run.dropped ?? 0,
          counterResets: run.counterResets ?? 0,
          droppedFramePercent: run.droppedFramePercent,
        };
    if (!Number.isFinite(summary.total) || summary.total < minimumFrames) {
      failures.push(`insufficient-sample-duration:${run.scenario ?? 'unknown'}`);
    }
    normalizedRuns.push({
      scenario: run.scenario ?? 'unnamed',
      candidateSha: run.candidateSha,
      buildIdentity: run.buildIdentity,
      ...summary,
    });
  }

  const worstDropRate = worstPlaybackDropRate(normalizedRuns, minimumFrames);
  if (worstDropRate === undefined) {
    failures.push('missing-qualified-drop-rate');
  } else if (worstDropRate > budgets.droppedFramePercent) {
    failures.push(`dropped-frame-over-budget:${worstDropRate.toFixed(2)}`);
  }

  const enforcedMetrics = [
    'firstDecodedFrameMs',
    'longestRendererTaskMs',
    'peakConcurrentDecoders',
    'rssGrowthMiB',
    'listenerGrowth',
  ];
  const metricVerdicts = {};
  for (const key of enforcedMetrics) {
    const value = metrics[key];
    const limit = budgets[key];
    if (!Number.isFinite(value)) {
      metricVerdicts[key] = { observed: null, budget: limit, status: 'unmeasured' };
      failures.push(`unmeasured-metric:${key}`);
    } else if (value > limit) {
      metricVerdicts[key] = { observed: value, budget: limit, status: 'over-budget' };
      failures.push(`over-budget:${key}:${value}>${limit}`);
    } else {
      metricVerdicts[key] = { observed: value, budget: limit, status: 'within-budget' };
    }
  }

  const retainedTrackOutcomes = trackOutcomes.map((outcome) => {
    const stale =
      outcome.candidateSha !== candidateSha ||
      (outcome.buildIdentity !== undefined && outcome.buildIdentity !== buildIdentity);
    if (stale) failures.push(`stale-track-outcome:${outcome.action ?? 'unknown'}`);
    if (outcome.status !== 'passed') {
      failures.push(`track-outcome-failed:${outcome.action ?? 'unknown'}`);
    }
    return {
      action: outcome.action,
      status: outcome.status,
      candidateSha: outcome.candidateSha,
      ...(outcome.buildIdentity !== undefined ? { buildIdentity: outcome.buildIdentity } : {}),
      ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
    };
  });

  return {
    candidateSha,
    buildIdentity,
    status: failures.length === 0 ? 'pass' : 'fail',
    worstDropRate: worstDropRate ?? null,
    budgets: { ...budgets },
    metrics: metricVerdicts,
    workerSelection: workerSelection ?? null,
    fallbackObserved,
    resizeVerified,
    runs: normalizedRuns,
    trackOutcomes: retainedTrackOutcomes,
    failures,
  };
}

const RESOURCE_KEYS = Object.freeze([
  'primary-decoder',
  'partner-decoder',
  'audio-context',
  'pixi-renderer',
  'gpu-frame-url',
]);

/**
 * Verify that session-owned resources (decoders, audio contexts, Pixi renderers, GPU URLs)
 * drop to zero at least once per close cycle in `resourceEvents`.
 */
export function countZeroResourceCloses(resourceEvents = []) {
  let zeroStates = 0;
  let wasNonZero = false;
  for (const event of resourceEvents) {
    const allZero = RESOURCE_KEYS.every((key) => (event?.[key] ?? 0) === 0);
    if (!allZero) {
      wasNonZero = true;
    } else if (wasNonZero) {
      zeroStates += 1;
      wasNonZero = false;
    }
  }
  return zeroStates;
}

/**
 * Evaluate repeated open/close workspace lifecycle cycles for `0A-03` without relaxing
 * any original budget or substituting forced GC for foreground qualification.
 *
 * Records BOTH raw peak/final CDP listener & RSS counters AND live attached/window
 * listener growth, transient uncollected-DOM attribution, retained detached roots,
 * and session-owned worker/resource retirement across cycles.
 */
export function evaluateLifecycleCycles({
  candidateSha,
  buildIdentity,
  baseline,
  cycles = [],
  settledSample,
  resourceEvents = [],
  forcedGcUsed = false,
  diagnosticOnly = false,
  minimumCycles = 3,
}) {
  const failures = [];
  if (typeof candidateSha !== 'string' || !HEX_SHA_PATTERN.test(candidateSha)) {
    failures.push('missing-or-invalid-candidate-sha');
  }
  if (typeof buildIdentity !== 'string' || !SHA256_PATTERN.test(buildIdentity)) {
    failures.push('missing-or-invalid-build-identity');
  }
  if (forcedGcUsed === true) failures.push('forced-gc-prohibited');
  if (diagnosticOnly === true) failures.push('diagnostic-only-prohibited');

  if (!baseline || !Number.isFinite(baseline.rawListeners) || !Number.isFinite(baseline.rssMiB)) {
    failures.push('missing-warm-baseline');
  }
  if (!Array.isArray(cycles) || cycles.length < minimumCycles) {
    failures.push(
      `insufficient-reopen-cycles:${Array.isArray(cycles) ? cycles.length : 0}<${minimumCycles}`,
    );
  }

  const validCycles = Array.isArray(cycles) ? cycles : [];
  const hasBaseline =
    baseline && Number.isFinite(baseline.rawListeners) && Number.isFinite(baseline.rssMiB);
  const rawPeakListeners =
    validCycles.length > 0 ? Math.max(...validCycles.map((c) => c.rawListeners)) : null;
  const rawFinalListeners =
    validCycles.length > 0 ? validCycles[validCycles.length - 1].rawListeners : null;
  const rawPeakListenerGrowth =
    hasBaseline && Number.isFinite(rawPeakListeners)
      ? rawPeakListeners - baseline.rawListeners
      : null;
  const rawFinalListenerGrowth =
    hasBaseline && Number.isFinite(rawFinalListeners)
      ? rawFinalListeners - baseline.rawListeners
      : null;

  const settledListenerDelta =
    hasBaseline && settledSample && Number.isFinite(settledSample.rawListeners)
      ? settledSample.rawListeners - baseline.rawListeners
      : null;

  const hasAttached =
    baseline &&
    Number.isFinite(baseline.activeAttachedListeners) &&
    validCycles.length > 0 &&
    validCycles.every((c) => Number.isFinite(c.activeAttachedListeners));
  const attachedListenerGrowth = hasAttached
    ? Math.max(...validCycles.map((c) => c.activeAttachedListeners)) -
      baseline.activeAttachedListeners
    : null;

  const hasWindow =
    baseline &&
    Number.isFinite(baseline.activeWindowListeners) &&
    validCycles.length > 0 &&
    validCycles.every((c) => Number.isFinite(c.activeWindowListeners));
  const windowListenerGrowth = hasWindow
    ? Math.max(...validCycles.map((c) => c.activeWindowListeners)) - baseline.activeWindowListeners
    : null;

  const transientDetachedListenerPeak =
    Number.isFinite(rawPeakListenerGrowth) && Number.isFinite(attachedListenerGrowth)
      ? Math.max(0, rawPeakListenerGrowth - Math.max(0, attachedListenerGrowth))
      : null;

  const peakRssMiB = validCycles.length > 0 ? Math.max(...validCycles.map((c) => c.rssMiB)) : null;
  const finalRssMiB = validCycles.length > 0 ? validCycles[validCycles.length - 1].rssMiB : null;
  const peakRssGrowthMiB =
    hasBaseline && Number.isFinite(peakRssMiB) ? peakRssMiB - baseline.rssMiB : null;
  const finalRssGrowthMiB =
    hasBaseline && Number.isFinite(finalRssMiB) ? finalRssMiB - baseline.rssMiB : null;

  const retainedDetachedRootsAfterSettle =
    settledSample && Number.isInteger(settledSample.retainedRoots)
      ? settledSample.retainedRoots
      : validCycles.length > 0 &&
          Number.isInteger(validCycles[validCycles.length - 1].retainedRoots)
        ? validCycles[validCycles.length - 1].retainedRoots
        : null;

  const zeroCloseCount = countZeroResourceCloses(resourceEvents);
  const workerRetiredAllCycles =
    validCycles.length >= minimumCycles &&
    validCycles.every((c) => c.workerRetired === true) &&
    (resourceEvents.length === 0 || zeroCloseCount >= validCycles.length);

  if (!Number.isFinite(rawPeakListenerGrowth)) {
    failures.push('unmeasured-raw-peak-listener-growth');
  } else if (rawPeakListenerGrowth > budgets.listenerGrowth) {
    failures.push(
      `over-budget:rawPeakListenerGrowth:${rawPeakListenerGrowth}>${budgets.listenerGrowth}`,
    );
  }
  if (!Number.isFinite(rawFinalListenerGrowth)) {
    failures.push('unmeasured-raw-final-listener-growth');
  } else if (rawFinalListenerGrowth > budgets.listenerGrowth) {
    failures.push(
      `over-budget:rawFinalListenerGrowth:${rawFinalListenerGrowth}>${budgets.listenerGrowth}`,
    );
  }
  if (Number.isFinite(attachedListenerGrowth) && attachedListenerGrowth > budgets.listenerGrowth) {
    failures.push(
      `over-budget:attachedListenerGrowth:${attachedListenerGrowth}>${budgets.listenerGrowth}`,
    );
  }
  if (Number.isFinite(windowListenerGrowth) && windowListenerGrowth > budgets.listenerGrowth) {
    failures.push(
      `over-budget:windowListenerGrowth:${windowListenerGrowth}>${budgets.listenerGrowth}`,
    );
  }
  if (!Number.isFinite(peakRssGrowthMiB)) {
    failures.push('unmeasured-peak-rss-growth');
  } else if (peakRssGrowthMiB > budgets.rssGrowthMiB) {
    failures.push(
      `over-budget:rssGrowthMiB:${peakRssGrowthMiB.toFixed(2)}>${budgets.rssGrowthMiB}`,
    );
  }
  if (retainedDetachedRootsAfterSettle === null) {
    failures.push('unmeasured-retained-detached-roots');
  } else if (retainedDetachedRootsAfterSettle > 0) {
    failures.push(`retained-detached-roots:${retainedDetachedRootsAfterSettle}`);
  }
  if (!workerRetiredAllCycles) {
    failures.push('session-resources-not-retired');
  }

  const transientOnlyAttribution =
    Number.isFinite(attachedListenerGrowth) &&
    attachedListenerGrowth <= budgets.listenerGrowth &&
    (!Number.isFinite(windowListenerGrowth) || windowListenerGrowth <= budgets.listenerGrowth) &&
    Number.isFinite(rawFinalListenerGrowth) &&
    rawFinalListenerGrowth <= budgets.listenerGrowth &&
    retainedDetachedRootsAfterSettle === 0 &&
    workerRetiredAllCycles;

  return {
    candidateSha,
    buildIdentity,
    status: failures.length === 0 ? 'pass' : 'fail',
    forcedGcUsed: Boolean(forcedGcUsed),
    diagnosticOnly: Boolean(diagnosticOnly),
    budgets: {
      listenerGrowth: budgets.listenerGrowth,
      rssGrowthMiB: budgets.rssGrowthMiB,
    },
    counters: {
      rawPeakListenerGrowth,
      rawFinalListenerGrowth,
      settledListenerDelta,
      attachedListenerGrowth,
      windowListenerGrowth,
      transientDetachedListenerPeak,
      peakRssGrowthMiB,
      finalRssGrowthMiB,
      retainedDetachedRootsAfterSettle,
      zeroCloseCount,
      workerRetiredAllCycles,
    },
    attribution: {
      transientOnlyUncollectedDomPeak:
        transientOnlyAttribution &&
        Number.isFinite(rawPeakListenerGrowth) &&
        rawPeakListenerGrowth > budgets.listenerGrowth,
      zeroRetainedActiveListeners:
        Number.isFinite(attachedListenerGrowth) &&
        attachedListenerGrowth <= 0 &&
        (!Number.isFinite(windowListenerGrowth) || windowListenerGrowth <= 0),
    },
    failures,
  };
}
