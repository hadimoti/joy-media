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
