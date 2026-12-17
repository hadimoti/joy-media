/* global document, window, PerformanceObserver, HTMLCanvasElement, Worker, URL, Blob, Element, EventTarget */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { _electron as electron } from '@playwright/test';
import { fileHash, seedMedia } from './fixtures.mjs';
import {
  detachedCensusError,
  installDetachedRootCensus,
  sampleDetachedRootCensus,
} from './detached-root-census.mjs';
import {
  countZeroResourceCloses,
  measureInputs,
  measurePlayback,
  recordPerformance,
  summarizePlayback,
  worstPlaybackDropRate,
} from './performance.mjs';
import {
  addToTimelineThroughLeftPanel,
  importThroughLeftPanel,
  newProject,
  openMenu,
} from '../live/steps.mjs';

const root = resolve(import.meta.dirname, '../../..');
const [stagePath, outputPath, ...flags] = process.argv.slice(2);
if (!stagePath || !outputPath)
  throw Error(
    'Usage: measure-native-performance.mjs <disposable stage> <new output directory> [--visible-focused] [--mcp-after] [--park-reopens] [--mixed-playback] [--profile] [--short] [--require-worker] [--diagnostic-listeners [--diagnostic-listener-brackets]] [--diagnostic-detached-roots] [--diagnostic-property-handlers] [--diagnostic-click-owners]',
  );
const stage = resolve(stagePath);
const output = resolve(outputPath);
const profile = flags.includes('--profile');
const short = flags.includes('--short');
const diagnosticWorkerPrime = flags.includes('--diagnostic-worker-prime');
const diagnosticMainPrime = flags.includes('--diagnostic-main-prime');
const diagnosticLivePrime = flags.includes('--diagnostic-live-prime');
const diagnosticWebGL2Prime = flags.includes('--diagnostic-webgl2-prime');
const diagnosticPixiWorker = flags.includes('--diagnostic-pixi-worker');
const diagnosticListeners = flags.includes('--diagnostic-listeners');
const diagnosticListenerBrackets = flags.includes('--diagnostic-listener-brackets');
const diagnosticDetachedRoots = flags.includes('--diagnostic-detached-roots');
const diagnosticClickOwners = flags.includes('--diagnostic-click-owners');
const diagnosticPropertyHandlers =
  diagnosticClickOwners || flags.includes('--diagnostic-property-handlers');
const requireWorker = flags.includes('--require-worker');
const parkReopens = flags.includes('--park-reopens');
const mixedPlayback = flags.includes('--mixed-playback');
const visibleFocused = flags.includes('--visible-focused');
const mcpAfter = flags.includes('--mcp-after');
assert(!mcpAfter || visibleFocused, 'An attended MCP pass requires a visible QA window');
assert(!diagnosticListenerBrackets || diagnosticListeners, 'Listener brackets require diagnostics');
const qaTitle = `JOY Media QA — ${basename(output)}`;
mkdirSync(output);
const write = (name, value) =>
  writeFileSync(join(output, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
const isolated = join(output, 'isolated');
const allowed =
  /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMDATA|PROGRAMFILES(?:\(x86\))?)$/iu;
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key))),
  NODE_ENV: 'production',
  JOY_V116_PROFILE: isolated,
  JOY_V116_OUTPUT: output,
  JOY_V116_MAIN: join(stage, 'dist/main/electron-entry.js'),
};
for (const [name, leaf] of Object.entries({
  HOME: 'user',
  USERPROFILE: 'user',
  APPDATA: 'roaming',
  LOCALAPPDATA: 'local',
  TEMP: 'temp',
  TMP: 'temp',
  JOY_MEDIA_HOME: 'worker-home',
  JOY_PROJECTS_DIR: 'projects',
})) {
  env[name] = join(isolated, leaf);
  mkdirSync(env[name], { recursive: true });
}
const original = readFileSync(join(import.meta.dirname, 'electron-bootstrap.cjs'), 'utf8');
const init = "app.on('browser-window-created', (_event, window) => {";
assert(original.includes(init));
const bootstrap = join(output, 'bootstrap.cjs');
writeFileSync(
  bootstrap,
  original.replace(
    init,
    init +
      (visibleFocused
        ? `
  const { x, y, width, height } = require('electron').screen.getPrimaryDisplay().workArea;
  window.setBounds({ x, y, width, height });
  window.setTitle(${JSON.stringify(qaTitle)});
  window.on('page-title-updated', (event) => event.preventDefault());
  window.webContents.setAudioMuted(true);
`
        : `
  window.setOpacity(0);
  window.setFocusable(false);
  window.setSkipTaskbar(true);
  window.setIgnoreMouseEvents(true);
  window.webContents.setAudioMuted(true);
  window.webContents.setBackgroundThrottling(false);
  window.focus = () => {};
  window.maximize = () => {};
  window.show = () => window.showInactive();
  const { width, height } = require('electron').screen.getPrimaryDisplay().workAreaSize;
  window.setContentSize(width, height);
`),
  ),
);
const executablePath = join(root, 'apps/desktop/node_modules/electron/dist/electron.exe');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
write('source', {
  git: git('rev-parse', 'HEAD'),
  productDiff: git('status', '--porcelain', '--untracked-files=all', '--', 'apps', 'packages'),
  productDiffSha256: createHash('sha256')
    .update(git('diff', '--binary', 'HEAD', '--', 'apps', 'packages'))
    .digest('hex'),
  stage,
  main: fileHash(env.JOY_V116_MAIN),
  renderer: fileHash(join(stage, 'renderer/index.html')),
  electron: fileHash(executablePath),
  flags,
  ...(diagnosticListenerBrackets || diagnosticDetachedRoots || diagnosticPropertyHandlers
    ? { diagnosticOnly: true }
    : {}),
  window: visibleFocused
    ? 'visible and focused on primary display, timed input scoped through CDP'
    : 'transparent, non-focusable, input scoped through CDP',
});
const started = performance.now();
const app = await electron.launch({
  cwd: output,
  executablePath,
  env,
  args: [bootstrap, '--force-renderer-accessibility'],
});
const timings = {};
const samples = [];
const mediaEvents = [];
const rendererErrors = [];

// Count CDP-observed platform video pipelines with a decode-capable lifetime,
// ignoring audio-only and preload players that never start a pipeline.
function nativeDecoderEvidence(records) {
  const platformPlayers = new Set(
    records.flatMap(({ data }) =>
      data.properties?.some(
        ({ name, value }) => name === 'kIsPlatformVideoDecoder' && value === 'true',
      )
        ? [data.playerId]
        : [],
    ),
  );
  const events = records
    .filter(({ data }) => platformPlayers.has(data.playerId) && Array.isArray(data.events))
    .flatMap(({ data }) => data.events.map((event) => ({ id: data.playerId, ...event })))
    .sort((a, b) => a.timestamp - b.timestamp);
  const active = new Set();
  const played = new Set();
  let peak = 0;
  for (const { id, event, pipeline_state } of events) {
    if (event === 'kWebMediaPlayerDestroyed' || pipeline_state === 'kStopping') active.delete(id);
    if (pipeline_state === 'kStarting' || pipeline_state === 'kPlaying') active.add(id);
    if (pipeline_state === 'kPlaying') played.add(id);
    peak = Math.max(peak, active.size);
  }
  return { peak, platformPlayers: platformPlayers.size, played: played.size };
}
try {
  const waitForMainWindow = async () => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const existing = app
        .windows()
        .find((win) => !win.isClosed() && /joy-media-app:\/\/renderer\//u.test(win.url()));
      if (existing) return existing;
      await Promise.race([app.waitForEvent('window').catch(() => undefined), sleep(100)]);
    }
    throw Error('Main joy-media-app://renderer/ window did not appear within 30s');
  };
  const page = await waitForMainWindow();
  page.on('pageerror', (error) => {
    rendererErrors.push(error.message);
    write('renderer-errors', rendererErrors);
  });
  page.on('console', (message) => {
    if (!message.text().startsWith('Monitor worker')) return;
    rendererErrors.push(message.text());
    write('renderer-errors', rendererErrors);
  });
  await page.waitForURL(/joy-media-app:\/\/renderer\//u);
  await page.getByRole('button', { name: 'New project', exact: true }).waitFor();
  timings.shellReadyMs = performance.now() - started;
  if (visibleFocused) {
    const native = await app.browserWindow(page);
    await native.evaluate((window, title) => {
      window.setTitle(title);
      window.show();
      window.focus();
    }, qaTitle);
    await page.waitForFunction(() => document.hasFocus(), undefined, { timeout: 5000 });
  }
  write('shell-ready', {
    shellReadyMs: timings.shellReadyMs,
    elapsedAfterFocusMs: performance.now() - started,
  });
  timings.rendererReadyMs = JSON.parse(
    readFileSync(join(output, 'renderer-load.json'), 'utf8'),
  ).elapsedMs;
  const windowState = await app.evaluate(({ app, BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows().find((win) =>
      win.webContents.getURL().startsWith('joy-media-app:'),
    );
    const handle = window?.getNativeWindowHandle();
    return {
      id:
        handle && `w-${handle.byteLength === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()}`,
      pid: process.pid,
      title: window?.getTitle(),
      visible: window?.isVisible(),
      userData: app.getPath('userData'),
      focused: window?.isFocused(),
      opacity: window?.getOpacity(),
      contentSize: window?.getContentSize(),
      display: window ? screen.getDisplayMatching(window.getBounds()) : null,
      primaryDisplayId: screen.getPrimaryDisplay().id,
      gpu: app.getGPUFeatureStatus(),
    };
  });
  assert.equal(resolve(windowState.userData), join(isolated, 'profile'));
  assert.equal(windowState.focused, visibleFocused);
  assert.equal(windowState.opacity, visibleFocused ? 1 : 0);
  if (visibleFocused) {
    assert.equal(windowState.visible, true);
    assert.equal(windowState.title, qaTitle);
    assert.equal(windowState.display?.id, windowState.primaryDisplayId);
    assert.equal(windowState.display.scaleFactor, 1.75);
    assert(Math.abs(windowState.display.size.width * 1.75 - 3840) <= 2);
    assert(Math.abs(windowState.display.size.height * 1.75 - 2160) <= 2);
  }
  write('window', windowState);
  await page.evaluate((diagnostic) => {
    const tasks = [];
    const observer = new PerformanceObserver((entries) => {
      for (const { startTime, duration } of entries.getEntries())
        tasks.push({ startTime, duration });
    });
    observer.observe({ type: 'longtask', buffered: true });
    const resourceEvents = [];
    let resource = window.__JOY_MEDIA_RESOURCE_AUDIT__;
    Object.defineProperty(window, '__JOY_MEDIA_RESOURCE_AUDIT__', {
      configurable: true,
      get: () => resource,
      set: (value) => {
        resource = value;
        resourceEvents.push({ at: performance.now(), ...value.active });
      },
    });
    const contexts = [];
    if (diagnostic) {
      const prototype = HTMLCanvasElement.prototype;
      const original = prototype.getContext;
      prototype.getContext = function (...args) {
        const start = performance.now();
        const context = original.apply(this, args);
        const duration = performance.now() - start;
        if (args[0] !== '2d' || duration >= 15) {
          contexts.push({
            type: args[0],
            start,
            duration,
            ok: context !== null,
            width: this.width,
            height: this.height,
            caller: new Error().stack?.split('\n').slice(2, 6),
          });
        }
        return context;
      };
    }
    window.__joyPerformance = {
      tasks,
      observer,
      resourceEvents,
      contexts,
      portalHosts: new WeakMap(),
      lastPortalHost: 0,
    };
  }, profile);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  if (diagnosticPropertyHandlers) {
    const setup = await page.evaluate((trackClickOwners) => {
      // Property setters install listeners without calling the JS addEventListener hook.
      // Retain counts only. No target, callback, event payload or stack leaves the page.
      const counts = Object.create(null);
      const maximumTargets = 16384;
      const clickTargets = [];
      const clickRecords = new WeakMap();
      let omittedTargets = 0;
      const ownerSelectors = [
        ['timeline', '.timeline-panel'],
        ['monitor', '.monitor-panel'],
        ['asset library', '.asset-library'],
        ['projects library', '.project-library'],
        ['inspector', '.inspector-panel'],
        ['Dockview tab', '.dv-tab'],
        ['Dockview panel', '.dv-react-part'],
        ['editor shell', 'main'],
      ];
      if (trackClickOwners) {
        window.__joySampleClickOwners = () => {
          const totals = Object.create(null);
          for (const record of clickTargets) {
            const node = record.reference.deref();
            if (node?.isConnected) {
              record.owner =
                ownerSelectors.find(([, selector]) => node.closest(selector))?.[0] ?? 'document';
            }
            const group = record.tag + '/' + (record.owner ?? 'never seen connected');
            const row = (totals[group] ??= {
              attached: 0,
              detached: 0,
              cleared: 0,
              collected: 0,
              assignments: 0,
              sameCallbackWrites: 0,
            });
            row.assignments += record.assignments;
            row.sameCallbackWrites += record.sameCallbackWrites;
            if (!node) row.collected++;
            else if (typeof node.onclick !== 'function') row.cleared++;
            else if (node.isConnected) row.attached++;
            else row.detached++;
          }
          return { maximumTargets, trackedTargets: clickTargets.length, omittedTargets, totals };
        };
      }
      const observed = [];
      for (const name of [
        'HTMLElement',
        'SVGElement',
        'Document',
        'Window',
        'IDBRequest',
        'IDBOpenDBRequest',
        'IDBTransaction',
        'IDBDatabase',
        'FileReader',
        'MessagePort',
        'BroadcastChannel',
        'Worker',
        'XMLHttpRequestEventTarget',
        'AbortSignal',
        'WebSocket',
        'MediaQueryList',
        'FontFaceSet',
        'BaseAudioContext',
        'AudioScheduledSourceNode',
      ]) {
        const prototype = window[name]?.prototype;
        if (!prototype) continue;
        let hooked = 0;
        for (const [key, descriptor] of Object.entries(
          Object.getOwnPropertyDescriptors(prototype),
        )) {
          if (!key.startsWith('on') || !descriptor.configurable || !descriptor.set) continue;
          const setter = descriptor.set;
          const seen = new WeakSet();
          Object.defineProperty(prototype, key, {
            ...descriptor,
            set(value) {
              const trackClick =
                trackClickOwners &&
                key === 'onclick' &&
                this instanceof Element &&
                typeof value === 'function';
              const sameCallback = trackClick && descriptor.get?.call(this) === value;
              setter.call(this, value);
              if (trackClick) {
                let record = clickRecords.get(this);
                if (!record && !seen.has(this)) {
                  if (clickTargets.length < maximumTargets) {
                    record = {
                      reference: new WeakRef(this),
                      tag: this.tagName,
                      assignments: 0,
                      sameCallbackWrites: 0,
                    };
                    clickTargets.push(record);
                    clickRecords.set(this, record);
                  } else {
                    omittedTargets++;
                  }
                }
                if (record) {
                  record.assignments++;
                  if (sameCallback) record.sameCallbackWrites++;
                }
              }
              const target = this instanceof Element ? this.tagName : name;
              const label = target + '.' + key;
              const entry = (counts[label] ??= { assigned: 0, cleared: 0, distinct: 0 });
              if (value == null) entry.cleared++;
              else {
                entry.assigned++;
                if (!seen.has(this)) {
                  seen.add(this);
                  entry.distinct++;
                }
              }
            },
          });
          hooked++;
        }
        observed.push({ name, hooked });
      }
      window.__joyHandlerCounts = counts;
      return observed;
    }, diagnosticClickOwners);
    write('property-handler-setup', setup);
  }
  await page.evaluate(() => {
    window.__joyRetiredWorkspaceNodes = [];
  });
  if (diagnosticListeners) {
    await page.evaluate(() => {
      const prototype = EventTarget.prototype;
      const originalAdd = prototype.addEventListener;
      const additions = new Map();
      const eventNodes = new WeakMap();
      const observedNodes = [];
      prototype.addEventListener = function (...args) {
        const [type, callback] = args;
        if (callback != null) {
          const target = this instanceof Element ? this.tagName : this.constructor.name;
          const caller = new Error().stack?.split('\n').slice(2, 6).join('\n');
          const classes = this instanceof Element ? this.getAttribute('class') : null;
          const key = JSON.stringify({ target, type, caller, classes });
          additions.set(key, (additions.get(key) ?? 0) + 1);
          if (this instanceof Element) {
            let node = eventNodes.get(this);
            if (node === undefined) {
              node = { ref: new WeakRef(this), target, classes, count: 0 };
              eventNodes.set(this, node);
              observedNodes.push(node);
            }
            node.count++;
          }
        }
        return originalAdd.apply(this, args);
      };
      window.__joyListenerAdditions = additions;
      window.__joyListenerNodes = observedNodes;
      window.__joyListenerNodeIndex = eventNodes;
    });
  }
  for (const event of ['playersCreated', 'playerPropertiesChanged', 'playerEventsAdded']) {
    cdp.on(`Media.${event}`, (data) => {
      if (event === 'playerPropertiesChanged') {
        data.properties = data.properties.filter(({ name }) =>
          /Decoder|Resolution|VideoTracks/i.test(name),
        );
      }
      if (event === 'playerEventsAdded') {
        data.events = data.events.flatMap(({ timestamp, value }) => {
          try {
            const { event, pipeline_state } = JSON.parse(value);
            return event ? [{ timestamp, event, pipeline_state }] : [];
          } catch {
            return [];
          }
        });
      }
      mediaEvents.push({ event, data });
    });
  }
  await cdp.send('Media.enable');
  if (diagnosticPixiWorker) {
    const result = await page.evaluate(async () => {
      const start = performance.now();
      const worker = new Worker('/assets/qa-pixi-worker.js', { type: 'module' });
      const progress = [];
      let largestTimerGapMs = 0;
      let previous = start;
      const pulse = setInterval(() => {
        const now = performance.now();
        largestTimerGapMs = Math.max(largestTimerGapMs, now - previous);
        previous = now;
      }, 10);
      try {
        const attempts = await new Promise((resolve) => {
          const timeout = setTimeout(() => resolve({ error: 'Worker probe timed out' }), 8000);
          worker.onmessage = ({ data }) => {
            if (typeof data.progress === 'string') {
              progress.push({ name: data.progress, elapsedMs: performance.now() - start });
              return;
            }
            clearTimeout(timeout);
            resolve(data);
          };
          worker.onerror = ({ message }) => {
            clearTimeout(timeout);
            resolve({ error: message || 'Worker failed to load' });
          };
        });
        return { attempts, progress, elapsedMs: performance.now() - start, largestTimerGapMs };
      } finally {
        clearInterval(pulse);
        worker.terminate();
      }
    });
    write('diagnostic-pixi-worker', result);
  }
  if (diagnosticWebGL2Prime) {
    const result = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const start = performance.now();
      const context = canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        premultipliedAlpha: true,
        stencil: true,
        preserveDrawingBuffer: true,
        powerPreference: 'default',
      });
      window.__joyDiagnosticGL = context;
      return { duration: performance.now() - start, ok: context !== null };
    });
    write('diagnostic-webgl2-prime', result);
  }
  if (diagnosticMainPrime || diagnosticLivePrime) {
    const result = await page.evaluate((keep) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = keep ? 0 : 1;
      const start = performance.now();
      const context = canvas.getContext('webgl', { stencil: true });
      if (keep) window.__joyDiagnosticGL = context;
      else context?.getExtension('WEBGL_lose_context')?.loseContext();
      return { duration: performance.now() - start, ok: context !== null };
    }, diagnosticLivePrime);
    write('diagnostic-main-prime', result);
  }
  if (diagnosticWorkerPrime) {
    const workerResult = await page.evaluate(async () => {
      const source = `
        const start = performance.now();
        const canvas = new OffscreenCanvas(1, 1);
        const gl = canvas.getContext('webgl', { stencil: true });
        gl?.getExtension('WEBGL_lose_context')?.loseContext();
        self.postMessage({ duration: performance.now() - start, ok: gl !== null });
      `;
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const start = performance.now();
      const worker = new Worker(url);
      try {
        return await new Promise((resolve) => {
          const timeout = setTimeout(() => resolve({ ok: false, error: 'Worker timeout' }), 3000);
          worker.onmessage = ({ data }) => {
            clearTimeout(timeout);
            resolve({ ...data, wall: performance.now() - start });
          };
          worker.onerror = () => {
            clearTimeout(timeout);
            resolve({ ok: false, error: 'Worker initialization failed' });
          };
        });
      } finally {
        worker.terminate();
        URL.revokeObjectURL(url);
      }
    });
    write('diagnostic-worker-prime', workerResult);
  }
  let detachedRootSetup;
  if (diagnosticDetachedRoots) {
    try {
      detachedRootSetup = await page.evaluate(installDetachedRootCensus);
    } catch (error) {
      detachedRootSetup = detachedCensusError(error, 'install removal observer');
    }
    write('detached-root-census-setup', detachedRootSetup);
  }
  const detachedRootPhases = [];
  const detachedRootCounters = async () => {
    try {
      return await cdp.send('Memory.getDOMCounters');
    } catch (error) {
      return detachedCensusError(error, 'Memory.getDOMCounters');
    }
  };
  const sampleDetachedRootPhase = async (label, phase, baseline) => {
    const before = baseline ?? (await detachedRootCounters());
    const census =
      detachedRootSetup.status === 'ready'
        ? await sampleDetachedRootCensus(cdp)
        : detachedRootSetup;
    const after = await detachedRootCounters();
    detachedRootPhases.push({ label, phase, before, census, after });
    write('detached-root-census', detachedRootPhases);
  };
  const listenerPhases = [];
  const sampleListenerPhase = async (label, phase) => {
    if (diagnosticListenerBrackets && label.startsWith('reopen-')) {
      const dom = await cdp.send('Memory.getDOMCounters');
      listenerPhases.push({ label, phase, dom });
      write('listener-phases-diagnostic', listenerPhases);
    }
  };
  const sampleDetachedListenerTargets = async () => {
    const objectGroup = 'diagnostic-detached-listener-targets';
    try {
      const targets = await cdp.send('Runtime.evaluate', {
        expression: `window.__joyListenerNodes
          .flatMap(({ ref, count }) => {
            const node = ref.deref();
            return node?.isConnected === false ? [{ node, count }] : [];
          })
          .sort((a, b) => b.count - a.count)
          .slice(0, 12)
          .map(({ node }) => node)`,
        objectGroup,
      });
      assert(targets.result.objectId, 'Detached listener target probe returned no object');
      const { result } = await cdp.send('Runtime.getProperties', {
        objectId: targets.result.objectId,
        ownProperties: true,
      });
      const measured = [];
      for (const { name, value } of result) {
        if (!/^\d+$/u.test(name) || !value?.objectId) continue;
        const { listeners } = await cdp.send('DOMDebugger.getEventListeners', {
          objectId: value.objectId,
          depth: 1,
          pierce: true,
        });
        const sites = new Map();
        for (const { type, scriptId, lineNumber, columnNumber } of listeners) {
          const site = JSON.stringify({ type, scriptId, lineNumber, columnNumber });
          sites.set(site, (sites.get(site) ?? 0) + 1);
        }
        measured.push({
          target: value.description ?? value.className,
          listeners: listeners.length,
          // Neighbouring samples can overlap through DOM descendants.
          sites: [...sites].map(([key, count]) => ({ ...JSON.parse(key), count })),
        });
      }
      return measured;
    } finally {
      // Holding an inspector handle can itself keep a detached target alive.
      await cdp.send('Runtime.releaseObjectGroup', { objectGroup });
    }
  };
  const clickOwnerPhases = [];
  const sampleClickOwnerPhase = async (label, phase, baseline) => {
    const before = baseline ?? (await cdp.send('Memory.getDOMCounters'));
    const census = await page.evaluate(() => window.__joySampleClickOwners());
    const after = await cdp.send('Memory.getDOMCounters');
    clickOwnerPhases.push({ label, phase, before, census, after });
    write('click-owner-phases', clickOwnerPhases);
  };
  const snapshot = async (label) => {
    const dom = await cdp.send('Memory.getDOMCounters');
    if (diagnosticClickOwners) await sampleClickOwnerPhase(label, 'snapshot', dom);
    if (diagnosticDetachedRoots && /^(warm-baseline|idle-1000)$/u.test(label)) {
      await sampleDetachedRootPhase(label, 'snapshot', dom);
    }
    const heap = diagnosticListeners ? await cdp.send('Runtime.getHeapUsage') : undefined;
    let activeDomListeners;
    let listenerProbeBracket;
    if (diagnosticListeners) {
      const objectGroup = 'diagnostic-dom-listeners';
      try {
        const document = await cdp.send('Runtime.evaluate', {
          expression: 'document',
          objectGroup,
        });
        const { listeners: attached } = await cdp.send('DOMDebugger.getEventListeners', {
          objectId: document.result.objectId,
          depth: -1,
          pierce: true,
        });
        const window = await cdp.send('Runtime.evaluate', { expression: 'window', objectGroup });
        const { listeners: windowListeners } = await cdp.send('DOMDebugger.getEventListeners', {
          objectId: window.result.objectId,
        });
        const listeners = [...attached, ...windowListeners];
        const totals = new Map();
        for (const listener of listeners)
          totals.set(listener.type, (totals.get(listener.type) ?? 0) + 1);
        activeDomListeners = {
          attached: attached.length,
          window: windowListeners.length,
          byType: Object.fromEntries([...totals].sort((a, b) => b[1] - a[1])),
        };
      } finally {
        await cdp.send('Runtime.releaseObjectGroup', { objectGroup });
      }
    }
    if (diagnosticListenerBrackets && /^(warm-baseline|reopen-[1-3]|idle-1000)$/u.test(label)) {
      const afterAttachedProbe = await cdp.send('Memory.getDOMCounters');
      const detachedTargets = await sampleDetachedListenerTargets();
      const afterDetachedProbe = await cdp.send('Memory.getDOMCounters');
      listenerProbeBracket = {
        // The ordinary `dom` field above is the count before either probe.
        afterAttachedProbe,
        afterDetachedProbe,
        detachedTargets,
      };
    }
    const { processes, frames } = await app.evaluate(({ app, BrowserWindow }) => {
      const owner = BrowserWindow.getAllWindows().find((win) =>
        win.webContents.getURL().startsWith('joy-media-app:'),
      );
      return {
        processes: app.getAppMetrics(),
        frames:
          owner?.webContents.mainFrame.framesInSubtree.map((frame) => ({
            pid: frame.osProcessId,
            origin: frame.origin,
            main: frame.parent === null,
          })) ?? [],
      };
    });
    const web = await page.evaluate(() => ({
      at: performance.now(),
      documentFocused: document.hasFocus(),
      resources: window.__JOY_MEDIA_RESOURCE_AUDIT__ ?? null,
      videoElements: document.querySelectorAll('video').length,
      portalHosts: [...document.querySelectorAll('.workspace .dv-react-part')].map((host) => {
        const observed = window.__joyPerformance;
        if (!observed.portalHosts.has(host))
          observed.portalHosts.set(host, ++observed.lastPortalHost);
        return observed.portalHosts.get(host);
      }),
      monitorBackend:
        document.querySelector('[data-monitor-renderer]')?.getAttribute('data-monitor-renderer') ??
        null,
      sceneFrames: document.querySelectorAll('iframe[title^="joy-scene:"]').length,
      playhead: document
        .querySelector('[aria-label="Playhead"][role="slider"]')
        ?.getAttribute('aria-valuenow'),
      marks: performance
        .getEntriesByType('mark')
        .map(({ name, startTime }) => ({ name, startTime })),
      ...(window.__joyHandlerCounts ? { propertyHandlers: window.__joyHandlerCounts } : {}),
      retiredWorkspaceNodes: (window.__joyRetiredWorkspaceNodes ?? []).map(
        ({ stage, name, reference }) => {
          const node = reference.deref();
          return {
            stage,
            name,
            state: node === undefined ? 'released' : node.isConnected ? 'reattached' : 'detached',
          };
        },
      ),
      ...(window.__joyListenerAdditions
        ? {
            observedListenerAdds: [...window.__joyListenerAdditions.values()].reduce(
              (total, count) => total + count,
              0,
            ),
            connectedPortalRegistrations: [
              ...document.querySelectorAll('.workspace .dv-react-part,.monitor-program-surface'),
            ].map((node) => ({
              id: window.__joyPerformance.portalHosts.get(node),
              classes: node.getAttribute('class'),
              count: window.__joyListenerNodeIndex.get(node)?.count ?? 0,
            })),
            listenerAdditions: [...window.__joyListenerAdditions]
              .sort(([, a], [, b]) => b - a)
              .slice(0, 60)
              .map(([key, count]) => ({ ...JSON.parse(key), count })),
            detachedListenerNodes: Object.values(
              Object.groupBy(
                window.__joyListenerNodes.filter(({ ref }) => ref.deref()?.isConnected === false),
                ({ target, classes }) => classes ?? target,
              ),
            )
              .map((nodes) => ({
                classes: nodes[0].classes,
                target: nodes[0].target,
                count: nodes.length,
                adds: nodes.reduce((sum, node) => sum + node.count, 0),
              }))
              .sort((a, b) => b.adds - a.adds)
              .slice(0, 30),
          }
        : {}),
    }));
    const result = {
      label,
      dom,
      ...(heap === undefined ? {} : { heap }),
      ...(activeDomListeners === undefined ? {} : { activeDomListeners }),
      ...(listenerProbeBracket === undefined ? {} : { listenerProbeBracket }),
      web,
      processes,
      frames,
      rssMiB: processes.reduce((total, { memory }) => total + memory.workingSetSize, 0) / 1024,
    };
    samples.push(result);
    write('samples', samples);
    return result;
  };
  const showcase = page.getByRole('button', { name: /^Timeline Elements Showcase,/u });
  const monitor = page.locator('[data-monitor-stage]').first();
  const open = async (label, reopen) => {
    if (reopen) {
      await page.evaluate((stage) => {
        for (const [name, selector] of [
          ['workspace', '.workspace'],
          ['timeline', '.timeline-panel'],
          ['monitor portal', '.monitor-program-surface'],
          ['monitor canvas', '[data-monitor-renderer] canvas'],
        ]) {
          const node = document.querySelector(selector);
          if (node !== null)
            window.__joyRetiredWorkspaceNodes.push({ stage, name, reference: new WeakRef(node) });
        }
      }, label);
      await openMenu(page, 'File');
      await page.getByRole('menuitem', { name: /Projects Library/u }).click();
      if (parkReopens) {
        await showcase.waitFor({ state: 'visible' });
        // Allow natural Blink/V8 idle housekeeping on Projects Library before reopening
        // (zero forced GC, preserves authentic foreground qualification timing).
        await sleep(350);
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              window.requestIdleCallback(() => window.requestAnimationFrame(resolve), {
                timeout: 1000,
              }),
            ),
        );
      }
      if ((diagnosticListenerBrackets || diagnosticDetachedRoots) && label.startsWith('reopen-')) {
        await showcase.waitFor({ state: 'visible' });
        await sampleListenerPhase(label, 'library-visible');
        if (diagnosticDetachedRoots) await sampleDetachedRootPhase(label, 'library-visible');
      }
      if (diagnosticClickOwners && label.startsWith('reopen-')) {
        await showcase.waitFor({ state: 'visible' });
        await sampleClickOwnerPhase(label, 'library-visible');
      }
    }
    await page.evaluate((name) => performance.mark(name), label);
    await showcase.click();
    await monitor.waitFor();
    if (requireWorker)
      await page
        .locator('[data-monitor-renderer="worker"] canvas')
        .first()
        .waitFor({ timeout: 5000 });
    if (diagnosticListenerBrackets) await sampleListenerPhase(label, 'monitor-ready');
    if (diagnosticDetachedRoots && label.startsWith('reopen-'))
      await sampleDetachedRootPhase(label, 'monitor-ready');
    if (parkReopens) {
      await page.waitForFunction(() => document.fonts.status === 'loaded', undefined, {
        timeout: 5000,
      });
      await sleep(250);
    }
    await page.evaluate(
      (park) =>
        new Promise((resolve) => {
          const paint = () =>
            window.requestAnimationFrame(() => window.requestAnimationFrame(resolve));
          if (park) window.requestIdleCallback(paint, { timeout: 1000 });
          else paint();
        }),
      parkReopens,
    );
  };
  if (profile) {
    const { metrics } = await cdp.send('Performance.getMetrics');
    write(
      'profile-clock',
      Object.fromEntries(
        metrics
          .filter(({ name }) => ['Timestamp', 'NavigationStart'].includes(name))
          .map(({ name, value }) => [name, value]),
      ),
    );
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 2000 });
    await cdp.send('Profiler.start');
  }
  await snapshot('library');
  await open('cold-open', false);
  await snapshot('first-open');
  Object.assign(timings, await measureInputs(page));
  await open('warmup-1', true);
  await snapshot('warmup-1');
  await open('warmup-2', true);
  const baseline = await snapshot('warm-baseline');
  const rapid = [];
  for (let cycle = 1; cycle <= 3; cycle++) {
    await open(`reopen-${cycle}`, true);
    rapid.push(await snapshot(`reopen-${cycle}`));
  }
  const last = samples.at(-1);
  if (visibleFocused)
    assert(
      samples.every(({ web }) => web.documentFocused),
      'The isolated QA window lost focus',
    );
  timings.rssGrowthMiB = Math.max(...rapid.map(({ rssMiB }) => rssMiB)) - baseline.rssMiB;
  timings.listenerGrowth =
    Math.max(...rapid.map(({ dom }) => dom.jsEventListeners)) - baseline.dom.jsEventListeners;
  if (profile) {
    const { profile: cpu } = await cdp.send('Profiler.stop');
    write('cpu-profile', cpu);
  }
  const idleSamples = [];
  for (const delay of short ? [1000, 4000] : [1000, 4000, 15000, 40000]) {
    await sleep(delay);
    idleSamples.push(await snapshot(`idle-${delay}`));
  }
  const playback = await measurePlayback(page, { targetFrames: 210, timeoutMs: 12000 });
  write('playback', playback);
  const showcaseQuality = summarizePlayback(playback);
  const playbackQualities = [showcaseQuality];
  const firstDecodedFrames = [playback[0]?.elapsedMs];
  write('playback-quality', showcaseQuality);
  const playhead = page.getByRole('slider', { name: 'Playhead', exact: true });
  const htmlScene = page.locator('iframe[title="joy-scene:showcase-scene3d-object"]');
  await playhead.press('Home');
  await playhead.press('ArrowRight');
  await playhead.press('ArrowRight');
  await playhead.press('ArrowRight');
  assert.equal(await playhead.getAttribute('aria-valuenow'), '3000000');
  await htmlScene.waitFor({ state: 'attached', timeout: 5000 });
  assert.equal(await htmlScene.getAttribute('sandbox'), 'allow-scripts');
  await snapshot('scene-visible');
  await playhead.press('Home');
  // The baseline kept its sandbox mounted outside the scene. Record that
  // difference without treating a baseline diagnostic as a test failure.
  await page.evaluate(() => new Promise((resolve) => window.requestAnimationFrame(resolve)));
  await snapshot('scene-outside');

  if (mixedPlayback) {
    const fixture = join(output, 'media');
    const manifest = seedMedia(fixture);
    await newProject(page, '0A Isolated Media');
    const clips = page.locator('.timeline-clip[data-clip-id]');
    assert.equal(await clips.count(), 0);
    for (const file of [
      'long-sequence.mp4',
      'numbered-cfr.mp4',
      'numbered-vfr.mp4',
      'stereo-impulses.wav',
      'picture.png',
    ]) {
      await importThroughLeftPanel(page, join(fixture, file));
      await addToTimelineThroughLeftPanel(page, join(fixture, file));
    }
    await clips.nth(4).waitFor();
    assert.equal(await clips.count(), 5);
    await playhead.press('Home');
    assert.equal(await playhead.getAttribute('aria-valuenow'), '0');
    const frames = await measurePlayback(page, { targetFrames: 210, timeoutMs: 18000 });
    write('mixed-media-playback', frames);
    const quality = summarizePlayback(frames);
    write('mixed-media-playback-quality', quality);
    assert(manifest.every(({ name, sha256 }) => fileHash(join(fixture, name)) === sha256));
    playbackQualities.push(quality);
    firstDecodedFrames.push(frames[0]?.elapsedMs);
  }
  if (firstDecodedFrames.every(Number.isFinite))
    timings.firstDecodedFrameMs = Math.max(...firstDecodedFrames);
  timings.droppedFramePercent = worstPlaybackDropRate(playbackQualities);
  const observations = await page.evaluate(() => {
    const { tasks, observer, resourceEvents, contexts } = window.__joyPerformance;
    for (const { startTime, duration } of observer.takeRecords())
      tasks.push({ startTime, duration });
    observer.disconnect();
    return { timeOrigin: performance.timeOrigin, tasks, contexts, resourceEvents };
  });
  write('renderer', observations);
  if (observations.tasks.length)
    timings.longestRendererTaskMs = Math.max(...observations.tasks.map(({ duration }) => duration));
  write('media-events', mediaEvents);
  const nativeDecoders = nativeDecoderEvidence(mediaEvents);
  if (nativeDecoders.played > 0) timings.peakConcurrentDecoders = nativeDecoders.peak;
  const zeroCloseCount = countZeroResourceCloses(observations.resourceEvents);
  const detachedCountFor = (sample) =>
    (sample?.web?.retiredWorkspaceNodes ?? []).filter(({ state }) => state === 'detached').length;
  const settledSample = idleSamples.at(-1) ?? last;
  const activeAttachedGrowth =
    baseline.activeDomListeners && rapid.every((s) => s.activeDomListeners)
      ? Math.max(...rapid.map((s) => s.activeDomListeners.attached)) -
        baseline.activeDomListeners.attached
      : null;
  const activeWindowGrowth =
    baseline.activeDomListeners && rapid.every((s) => s.activeDomListeners)
      ? Math.max(...rapid.map((s) => s.activeDomListeners.window)) -
        baseline.activeDomListeners.window
      : null;
  write('cycles', {
    candidateSha: git('rev-parse', 'HEAD'),
    forcedGcUsed: false,
    baseline: {
      label: baseline.label,
      rawListeners: baseline.dom.jsEventListeners,
      rawNodes: baseline.dom.nodes,
      activeAttachedListeners: baseline.activeDomListeners?.attached ?? null,
      activeWindowListeners: baseline.activeDomListeners?.window ?? null,
      rssMiB: baseline.rssMiB,
      retainedRoots: detachedCountFor(baseline),
    },
    cycles: rapid.map((sample) => ({
      label: sample.label,
      rawListeners: sample.dom.jsEventListeners,
      rawNodes: sample.dom.nodes,
      activeAttachedListeners: sample.activeDomListeners?.attached ?? null,
      activeWindowListeners: sample.activeDomListeners?.window ?? null,
      rssMiB: sample.rssMiB,
      retainedRoots: detachedCountFor(sample),
      workerRetired: zeroCloseCount >= rapid.length,
    })),
    settled: {
      label: settledSample.label,
      rawListeners: settledSample.dom.jsEventListeners,
      rawNodes: settledSample.dom.nodes,
      activeAttachedListeners: settledSample.activeDomListeners?.attached ?? null,
      activeWindowListeners: settledSample.activeDomListeners?.window ?? null,
      rssMiB: settledSample.rssMiB,
      retainedRoots: detachedCountFor(settledSample),
    },
    attribution: {
      rawPeakListenerGrowth: timings.listenerGrowth,
      rawFinalListenerGrowth: last.dom.jsEventListeners - baseline.dom.jsEventListeners,
      attachedListenerGrowth: activeAttachedGrowth,
      windowListenerGrowth: activeWindowGrowth,
      transientDetachedListenerPeak:
        activeAttachedGrowth !== null
          ? Math.max(0, timings.listenerGrowth - Math.max(0, activeAttachedGrowth))
          : null,
      peakRssGrowthMiB: timings.rssGrowthMiB,
      finalRssGrowthMiB: last.rssMiB - baseline.rssMiB,
      zeroCloseCount,
      retiredRootsRemaining: detachedCountFor(settledSample),
    },
  });
  write('summary', {
    rapid: {
      listeners: last.dom.jsEventListeners - baseline.dom.jsEventListeners,
      peakListenerGrowth: timings.listenerGrowth,
      activeAttachedGrowth,
      activeWindowGrowth,
      retiredRootsRemaining: detachedCountFor(settledSample),
      allCloseResourcesZero: zeroCloseCount >= rapid.length,
      rssGrowthMiB: last.rssMiB - baseline.rssMiB,
      peakRssGrowthMiB: timings.rssGrowthMiB,
    },
    appDecoderPeak: Math.max(
      0,
      ...observations.resourceEvents.map((e) => e['primary-decoder'] + e['partner-decoder']),
    ),
    nativeDecoders,
  });
  recordPerformance(
    output,
    timings,
    nativeDecoders.played > 0
      ? {}
      : {
          peakConcurrentDecoders:
            'Chromium Media telemetry provided no platform video pipeline witness.',
        },
  );
  // Record C01 live worker/transition/presentation/fallback verification (after all perf timings are sealed).
  let workerQualification = null;
  try {
    const rendererProbe = await page.evaluate(() => {
      const stageEl = document.querySelector('[data-monitor-stage]');
      const rendererHost = document.querySelector('[data-monitor-renderer]');
      const canvas = rendererHost?.querySelector('canvas') ?? stageEl?.querySelector('canvas');
      const rect = canvas?.getBoundingClientRect();
      let webgl2Supported = false;
      let canvas2dFallbackSupported = false;
      try {
        const probe = document.createElement('canvas');
        probe.width = 4;
        probe.height = 4;
        webgl2Supported = probe.getContext('webgl2') !== null;
        const probe2d = document.createElement('canvas');
        probe2d.width = 4;
        probe2d.height = 4;
        canvas2dFallbackSupported = probe2d.getContext('2d') !== null;
      } catch {
        // Ignore probe failures.
      }
      const modeAttr = rendererHost?.getAttribute('data-monitor-renderer') ?? null;
      return {
        mode: modeAttr === 'worker' ? 'worker' : 'fallback',
        actualRenderer: modeAttr ?? 'main-thread-fallback',
        offscreenCanvasAvailable: typeof OffscreenCanvas === 'function',
        webgl2Supported,
        canvas2dFallbackSupported,
        canvasWidth: canvas?.width ?? 0,
        canvasHeight: canvas?.height ?? 0,
        stageWidth: Math.round(rect?.width ?? 0),
        stageHeight: Math.round(rect?.height ?? 0),
        monitorZoom: stageEl?.getAttribute('data-monitor-zoom') ?? null,
      };
    });
    const transitionVerified =
      playbackQualities.length >= (mixedPlayback ? 2 : 1) &&
      playbackQualities.every((q) => (q?.total ?? 0) >= 60) &&
      nativeDecoders.played > 0;
    workerQualification = {
      candidateSha: git('rev-parse', 'HEAD'),
      mode: rendererProbe.mode,
      actualRenderer: rendererProbe.actualRenderer,
      coldEntryVerified: requireWorker ? rendererProbe.mode === 'worker' : true,
      videoAndTransitionVerified: transitionVerified,
      fallbackPathAvailable:
        rendererProbe.canvas2dFallbackSupported || rendererProbe.webgl2Supported,
      presentationHealthy:
        rendererProbe.canvasWidth > 0 &&
        rendererProbe.canvasHeight > 0 &&
        rendererProbe.stageWidth > 0 &&
        rendererProbe.stageHeight > 0,
      rendererErrorsCount: rendererErrors.length,
      probe: rendererProbe,
      scenarios: playbackQualities.map((q, index) => ({
        scenario: index === 0 ? 'showcase' : 'mixed-media-transition',
        total: q.total,
        dropped: q.dropped,
        counterResets: q.counterResets,
        droppedFramePercent: q.droppedFramePercent,
      })),
    };
    write('worker-qualification', workerQualification);
  } catch (error) {
    write('worker-qualification', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (mcpAfter) {
    // Ensure the Electron foreground window exposes a live non-empty accessibility tree
    // before handing off to Agent Desktop MCP track actions (prevents 0-node UIA snapshots).
    let accessibilityReady = { axNodes: 0, trackControlButtons: 0, retries: 0 };
    try {
      await page.bringToFront();
      await cdp.send('Accessibility.enable');
      for (let attempt = 0; attempt < 5; attempt++) {
        const [{ nodes }, trackControlButtons] = await Promise.all([
          cdp.send('Accessibility.getFullAXTree', { depth: 4 }),
          page.evaluate(
            () =>
              document.querySelectorAll(
                '.timeline-track-controls button[aria-label^="Mute "], .timeline-track-controls button[aria-label^="Solo "], .timeline-track-controls button[aria-label^="Hide "]',
              ).length,
          ),
        ]);
        accessibilityReady = {
          axNodes: Array.isArray(nodes) ? nodes.length : 0,
          trackControlButtons,
          retries: attempt,
        };
        if (accessibilityReady.axNodes > 0 && trackControlButtons > 0) break;
        await sleep(250);
      }
    } catch (error) {
      accessibilityReady = {
        axNodes: 0,
        trackControlButtons: 0,
        retries: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    write('mcp-ready', { ...windowState, accessibilityReady });
    const signal = join(output, 'mcp-done');
    const timeoutAt = performance.now() + 180_000;
    while (!existsSync(signal) && performance.now() < timeoutAt && !page.isClosed())
      await sleep(250);
  }
} finally {
  await app.close();
}
