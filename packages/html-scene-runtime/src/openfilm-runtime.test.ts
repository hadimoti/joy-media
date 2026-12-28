import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { AgentHtmlSceneRecordV1, HtmlSceneDomOverrideV1 } from '@joy-media/project-schema';
import {
  generateOpenFilmOfflineCsp,
  isAllowedOfflineSceneUrl,
  OPENFILM_CHROMIUM_OFFLINE_ARGS,
  OPENFILM_OFFLINE_LOOPBACK_CSP,
} from './csp.js';
import { validateSceneManifest } from './manifest.js';
import {
  createOpenFilmSceneServer,
  OpenFilmSceneAdapter,
  resolveJoyVirtualAsset,
} from './openfilm-scene-adapter.js';
import {
  BrowserMemoryError,
  computeTargetWorkerCount,
  createParallelChromiumSceneDriver,
  findParallelChromiumExecutable,
} from './parallel-chromium-driver.js';
import {
  createOpenFilmIframeDescriptor,
  validateScenePreviewEvent,
  validateScenePreviewMessage,
} from './preview-protocol.js';
import {
  guard as guardBrowserMemory,
  memoryError,
  memoryExceeded,
} from './vendor/openfilm/browser-memory.js';
import {
  fromHtmlSceneDomOverrides,
  mergeStyle,
  nextOverrides,
  tidy,
} from './vendor/openfilm/film-overrides.js';
import {
  collectOrphanedOverrideSelectors,
  createOverrideState,
  override,
  restore,
  type DomDocumentLike,
  type DomElementLike,
  type DomNodeLike,
  type DomStyleLike,
  type DomWindowLike,
} from './vendor/openfilm/overrides.js';
import { prepareInOrder } from './vendor/openfilm/render-ahead.js';
import {
  WINDOWS_COMMIT_SHORT_BYTES,
  windowsCommitAvailable,
} from './vendor/openfilm/windows-memory.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = THIS_DIR;

/** Minimal in-memory DOM fake for unit-testing vendored `overrides.ts` without jsdom. */
function createFakeDom(): {
  win: DomWindowLike;
  titleEl: DomElementLike;
  subtitleEl: DomElementLike;
  styleMapOf: (el: DomElementLike) => Map<string, [string, string]>;
} {
  const styles = new WeakMap<DomElementLike, Map<string, [string, string]>>();

  const makeTextNode = (text: string): DomNodeLike => ({
    nodeType: 3,
    data: text,
    get textContent() {
      return this.data ?? '';
    },
    set textContent(v: string | null) {
      this.data = v ?? '';
    },
  });

  const makeElement = (
    tag: string,
    initialText?: string,
    initialStyles?: Record<string, string>,
  ): DomElementLike => {
    const map = new Map<string, [string, string]>();
    for (const [k, v] of Object.entries(initialStyles ?? {})) {
      map.set(k, [v, '']);
    }
    const attrs = new Map<string, string>();
    let childNodes: DomNodeLike[] = initialText !== undefined ? [makeTextNode(initialText)] : [];
    const style: DomStyleLike = {
      getPropertyValue: (prop) => map.get(prop)?.[0] ?? '',
      getPropertyPriority: (prop) => map.get(prop)?.[1] ?? '',
      setProperty: (prop, value, priority = '') => {
        map.set(prop, [value, priority]);
      },
      removeProperty: (prop) => {
        const prev = map.get(prop)?.[0] ?? '';
        map.delete(prop);
        return prev;
      },
    };
    const el: DomElementLike = {
      nodeType: 1,
      localName: tag.toLowerCase(),
      style,
      get ownerDocument() {
        return doc;
      },
      get children() {
        return childNodes.filter((n): n is DomElementLike => n.nodeType === 1);
      },
      get childNodes() {
        return childNodes;
      },
      get textContent() {
        return childNodes.map((n) => n.textContent ?? '').join('');
      },
      set textContent(v: string | null) {
        childNodes = v ? [makeTextNode(v)] : [];
      },
      setAttribute: (name, value) => {
        attrs.set(name, value);
      },
      hasAttribute: (name) => attrs.has(name),
      replaceChildren: (...nodes) => {
        childNodes = [...nodes];
      },
      normalize: () => {},
      querySelectorAll: () => [],
    };
    styles.set(el, map);
    return el;
  };

  const titleEl = makeElement('h1', 'Original Title', { color: '#ffffff' });
  const subtitleEl = makeElement('p', 'Subtitle', { opacity: '1' });
  const registry: Record<string, DomElementLike[]> = {
    '.hero-title': [titleEl],
    '.subtitle': [subtitleEl],
    '.item': [titleEl, subtitleEl],
  };

  const doc: DomDocumentLike = {
    querySelector: () => null,
    querySelectorAll: (selector) => registry[selector] ?? [],
    createElement: (tag) => makeElement(tag),
    createTextNode: (text) => makeTextNode(text),
  };

  const win: DomWindowLike = {
    document: doc,
    getComputedStyle: () => ({ display: 'block' }),
  };

  return {
    win,
    titleEl,
    subtitleEl,
    styleMapOf: (el) => styles.get(el)!,
  };
}

describe('WP-2.1 manifest, offline CSP, and browser-safe boundary', () => {
  it('accepts openfilm-0.1 manifests with .html entry alongside joy-html-scene-1', () => {
    const diagnostics = validateSceneManifest({
      formatVersion: 1,
      id: 'joy.agent.kinetic-title',
      version: '1.0.0',
      runtime: 'openfilm-0.1',
      entry: 'index.html',
      viewport: { width: 1920, height: 1080 },
      transparent: true,
      durationUs: 5_000_000,
      permissions: { network: [], storage: 'none' },
      determinism: { seededRandom: true, wallClock: false },
    });
    expect(diagnostics).toEqual([]);

    const wrongExt = validateSceneManifest({
      formatVersion: 1,
      id: 'joy.agent.bad-ext',
      version: '1.0.0',
      runtime: 'openfilm-0.1',
      entry: 'index.js',
      viewport: { width: 1920, height: 1080 },
      transparent: true,
      durationUs: 5_000_000,
      permissions: { network: [], storage: 'none' },
      determinism: { seededRandom: true, wallClock: false },
    });
    expect(wrongExt.map((d) => d.code)).toContain('SCENE_MANIFEST_ENTRY');
  });

  it('enforces strict offline loopback CSP, Chromium host resolver block, and non-local URL rejection', () => {
    expect(OPENFILM_OFFLINE_LOOPBACK_CSP).toContain("connect-src 'self' data: blob:");
    expect(OPENFILM_OFFLINE_LOOPBACK_CSP).toContain("object-src 'none'");
    expect(OPENFILM_CHROMIUM_OFFLINE_ARGS).toContain(
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    );
    expect(generateOpenFilmOfflineCsp({ frameAncestors: "'none'" })).toContain(
      "frame-ancestors 'none'",
    );

    const origin = 'http://127.0.0.1:43210';
    expect(isAllowedOfflineSceneUrl('http://127.0.0.1:43210/index.html', origin)).toBe(true);
    expect(
      isAllowedOfflineSceneUrl('http://127.0.0.1:43210/__joy/fonts/vazirmatn.css', origin),
    ).toBe(true);
    expect(isAllowedOfflineSceneUrl('data:image/png;base64,AAAA', origin)).toBe(true);
    expect(isAllowedOfflineSceneUrl('blob:http://127.0.0.1:43210/abc', origin)).toBe(true);

    // Every non-local or cross-port origin must fail closed
    expect(isAllowedOfflineSceneUrl('https://fonts.googleapis.com/css2', origin)).toBe(false);
    expect(isAllowedOfflineSceneUrl('http://127.0.0.1:9999/other.js', origin)).toBe(false);
    expect(isAllowedOfflineSceneUrl('http://localhost:43210/index.html', origin)).toBe(false);
    expect(isAllowedOfflineSceneUrl('wss://example.com/socket', origin)).toBe(false);
    expect(isAllowedOfflineSceneUrl('file:///C:/Windows/win.ini', origin)).toBe(false);
  });

  it('serves openfilm-0.1 scenes over 127.0.0.1 with offline CSP, prelude, /__joy/* mounts, and traversal blocking', async () => {
    const server = await createOpenFilmSceneServer({
      sceneId: 'test-loopback-scene',
      entryPath: 'index.html',
      inlineFiles: {
        'index.html':
          '<!doctype html><html><head><title>Scene</title></head><body><div id="app">ok</div></body></html>',
      },
    });
    try {
      expect(server.url.startsWith('http://127.0.0.1:')).toBe(true);

      const res = await fetch(server.entryUrl);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-security-policy')).toContain(
        "connect-src 'self' data: blob:",
      );
      const html = await res.text();
      expect(html).toContain("name:'joy-media'");
      expect(html).toContain('window.__joyOverrides');
      expect(html).not.toContain('OpenFilm');

      // Backslash traversal attempt must be rejected with 400
      const traversal = await fetch(`${server.url}/%5Cetc%5Cpasswd`);
      expect(traversal.status).toBe(400);

      // Missing asset is recorded in getMissedAssets()
      const missing = await fetch(`${server.url}/missing-texture.png`);
      expect(missing.status).toBe(404);
      expect(server.getMissedAssets()).toContain('missing-texture.png');

      // Bundled offline Vazirmatn CSS & Three.js resolve cleanly when present in workspace
      const vazirmatn = resolveJoyVirtualAsset('/__joy/fonts/vazirmatn.css');
      if (vazirmatn) {
        const fontRes = await fetch(`${server.url}/__joy/fonts/vazirmatn.css`);
        expect(fontRes.status).toBe(200);
        expect(await fontRes.text()).toContain('/__joy/fonts/vazirmatn/files/');
      }
      const threeLib = resolveJoyVirtualAsset('/__joy/libs/three.module.js');
      if (threeLib) {
        const libRes = await fetch(`${server.url}/__joy/libs/three.module.js`);
        expect(libRes.status).toBe(200);
      }

      // Built-in offline /__joy/libs/beat-reactive.js virtual mount + aliases
      for (const mountPath of [
        '/__joy/libs/beat-reactive.js',
        '/__joy/libs/beat-reactive.mjs',
        '/__joy/libs/beat-reactive/index.js',
      ]) {
        const resolved = resolveJoyVirtualAsset(mountPath);
        expect(resolved).not.toBeNull();
        expect(resolved?.contentType).toBe('text/javascript; charset=utf-8');

        const beatRes = await fetch(`${server.url}${mountPath}`);
        expect(beatRes.status).toBe(200);
        expect(beatRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
        expect(beatRes.headers.get('content-security-policy')).toContain(
          "connect-src 'self' data: blob:",
        );
        const body = await beatRes.text();
        expect(body).toContain('export function sampleBeatReaction');
        expect(body).toContain('export function beatTimesUsToSeconds');
      }

      // Traversal paths under /__joy/libs/ are rejected
      expect(resolveJoyVirtualAsset('/__joy/libs/../beat-reactive.js')).toBeNull();
      expect(resolveJoyVirtualAsset('/__joy/libs/beat-reactive/..\\index.js')).toBeNull();

      // Requesting beat-reactive mounts must not add any entry to getMissedAssets()
      expect(server.getMissedAssets()).toEqual(['missing-texture.png']);
    } finally {
      await server.close();
    }
  });

  it('serves /__joy/libs/beat-reactive.js with zero missedAssets and respects extraLibFiles precedence', async () => {
    const customOverridePath = join(SRC_DIR, 'index.ts');
    const overridden = resolveJoyVirtualAsset('/__joy/libs/beat-reactive.js', {
      extraLibFiles: { 'beat-reactive.js': customOverridePath },
    });
    expect(overridden?.filePath).toBe(customOverridePath);

    const server = await createOpenFilmSceneServer({
      sceneId: 'beat-reactive-mount-scene',
      entryPath: 'index.html',
      inlineFiles: {
        'index.html': '<!doctype html><html><head></head><body></body></html>',
      },
    });
    try {
      const res = await fetch(`${server.url}/__joy/libs/beat-reactive.js`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-security-policy')).toContain(
        "connect-src 'self' data: blob:",
      );
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const code = await res.text();
      const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
      const mod = (await import(dataUrl)) as {
        sampleBeatReaction: (
          t: number,
          cues: number[],
          opts?: { unit?: 'sec' | 'us' },
        ) => {
          pulse: number;
          beatIndex: number;
        };
      };
      const sample = mod.sampleBeatReaction(0.5, [500_000, 1_000_000], { unit: 'us' });
      expect(sample.beatIndex).toBe(0);
      expect(sample.pulse).toBeCloseTo(1, 10);
      expect(server.getMissedAssets()).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('keeps browser-preview.ts and its transitive preview imports 100% free of node:* and playwright-core', () => {
    const browserFiles = [
      'browser-preview.ts',
      'preview-protocol.ts',
      'csp.ts',
      'vendor/openfilm/prelude.ts',
      'vendor/openfilm/overrides.ts',
      'vendor/openfilm/film-overrides.ts',
    ];
    for (const rel of browserFiles) {
      const content = readFileSync(join(SRC_DIR, rel), 'utf8');
      expect(content, `${rel} must not import node:*`).not.toMatch(/from\s+['"]node:/);
      expect(content, `${rel} must not import playwright-core`).not.toMatch(
        /from\s+['"]playwright-core['"]/,
      );
    }

    const descriptor = createOpenFilmIframeDescriptor(
      '<!doctype html><html><head></head><body><div class="t">Hi</div></body></html>',
    );
    expect(descriptor.sandbox).toBe('allow-scripts');
    expect(descriptor.srcDoc).toContain("name:'joy-media'");
    expect(descriptor.srcDoc).toContain('window.__joyOverrides');
    expect(descriptor.srcDoc).toContain('joy.scene.orphans.v1');

    expect(
      validateScenePreviewMessage({
        type: 'joy.scene.update.v1',
        instanceId: 's1',
        timeUs: 500_000,
        variables: {},
        mode: 'scrub',
        domOverrides: [{ at: '.t', text: 'سلام' }],
      }),
    ).toMatchObject({ mode: 'scrub' });
    expect(
      validateScenePreviewEvent({
        type: 'joy.scene.orphans.v1',
        instanceId: 's1',
        selectors: ['.gone'],
      }),
    ).toEqual({ type: 'joy.scene.orphans.v1', instanceId: 's1', selectors: ['.gone'] });
  });
});

describe('WP-2.2 non-destructive domOverrides apply/restore & orphaned selector reporting', () => {
  it('applies translatePx, style, Persian text + runs, reports orphaned selectors, and restores cleanly', () => {
    const { win, titleEl, subtitleEl, styleMapOf } = createFakeDom();
    const state = createOverrideState(win);

    const joyOverrides: HtmlSceneDomOverrideV1[] = [
      {
        at: '.hero-title',
        translatePx: [30, -10],
        scale: 1.25,
        rotateDeg: 4,
        style: { color: '#ffd568', fontWeight: '800' },
        text: 'عنوان فارسی',
        runs: [{ from: 0, to: 5, style: { color: '#ff4444' } }],
      },
      {
        at: '.subtitle',
        hidden: true,
      },
      {
        at: '.renamed-missing-layer',
        translatePx: [5, 5],
      },
    ];

    const filmOverrides = fromHtmlSceneDomOverrides(joyOverrides);
    override(state, filmOverrides);

    expect(styleMapOf(titleEl).get('translate')?.[0]).toBe('30px -10px');
    expect(styleMapOf(titleEl).get('scale')?.[0]).toBe('1.25');
    expect(styleMapOf(titleEl).get('rotate')?.[0]).toBe('4deg');
    expect(styleMapOf(titleEl).get('color')?.[0]).toBe('#ffd568');
    expect(titleEl.textContent).toBe('عنوان فارسی');
    expect(styleMapOf(subtitleEl).get('display')?.[0]).toBe('none');

    // Orphaned selector reporting
    const orphaned = collectOrphanedOverrideSelectors(filmOverrides, state.found);
    expect(orphaned).toEqual(['.renamed-missing-layer']);

    // Restore reverts every inline property & original DOM text
    restore(state);
    expect(styleMapOf(titleEl).get('color')?.[0]).toBe('#ffffff');
    expect(styleMapOf(titleEl).has('translate')).toBe(false);
    expect(styleMapOf(titleEl).has('scale')).toBe(false);
    expect(styleMapOf(subtitleEl).has('display')).toBe(false);
    expect(titleEl.textContent).toBe('Original Title');
    expect(state.found).toEqual([]);
  });

  it('merges and tidies override arrays cleanly via nextOverrides', () => {
    const first = nextOverrides(
      undefined,
      { at: '.hero' },
      { t: [10, 20], style: { color: '#fff' } },
    );
    expect(first).toEqual([{ at: '.hero', t: [10, 20], style: { color: '#fff' } }]);

    const second = nextOverrides(first ?? undefined, { at: '.hero' }, { style: { fontSize: 48 } });
    expect(second).toEqual([{ at: '.hero', t: [10, 20], style: { color: '#fff', fontSize: 48 } }]);

    // Removing all overrides collapses array to null (no no-op stubs left behind)
    const cleared = nextOverrides(second ?? undefined, { at: '.hero' }, null);
    expect(cleared).toBeNull();
    expect(tidy({ at: '.hero', t: [0, 0], s: 1, r: 0 })).toBeNull();
    expect(mergeStyle({ color: '#fff', fontSize: 20 }, { color: null })).toEqual({ fontSize: 20 });
  });
});

describe('WP-2.3 prepareInOrder sequencing, Windows < 1 GiB commit throttling, and BrowserMemoryError guard', () => {
  it('delivers out-of-order parallel frames in strictly ascending order via prepareInOrder', async () => {
    const completionOrder: number[] = [];
    const deliveredOrder: number[] = [];

    const driver = createParallelChromiumSceneDriver({
      maxWorkers: 4,
      readWindowsMemory: () => ({ free: 8 * 2 ** 30, commit: 8 * 2 ** 30 }),
      customFrameRenderer: async (req) => {
        // Reverse delay so later frames in each batch finish before earlier ones
        const delayMs = (3 - (req.frameIndex % 4)) * 15;
        await new Promise((r) => setTimeout(r, delayMs));
        completionOrder.push(req.frameIndex);
        return {
          sceneId: req.sceneId,
          frameIndex: req.frameIndex,
          timeSeconds: req.timeSeconds,
          width: req.width,
          height: req.height,
          hasAlpha: req.transparentBackground,
          rgba: new Uint8Array(req.width * req.height * 4),
          sha256: `hash-${req.frameIndex}`,
          consoleErrors: [],
          missingAssets: [],
          orphanedOverrideSelectors: [],
        };
      },
    });

    const requests = Array.from({ length: 8 }, (_, i) => ({
      sceneId: 'seq-scene',
      entryUrl: 'http://127.0.0.1:12345/index.html',
      width: 4,
      height: 4,
      frameIndex: i,
      timeSeconds: i / 30,
      transparentBackground: true,
    }));

    const metrics = await driver.renderSequence(requests, async (surface, index) => {
      expect(surface.frameIndex).toBe(index);
      deliveredOrder.push(index);
    });

    expect(deliveredOrder).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // Confirm out-of-order execution actually occurred inside batches
    expect(completionOrder).not.toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(metrics.activeWorkers).toBeGreaterThan(1);
    expect(metrics.throttledByMemory).toBe(false);
    await driver.dispose();
  });

  it('throttles pool concurrency from 4 -> 1 when Windows commit headroom drops below 1 GiB', async () => {
    expect(
      windowsCommitAvailable({
        platform: 'win32',
        getSystemMemoryInfo: () => ({ swapFree: 512 * 1024 }), // 512 MiB in KiB
      }),
    ).toBe(512 * 1024 * 1024);

    const lowTarget = computeTargetWorkerCount({
      maxWorkers: 4,
      commitAvailableBytes: 512 * 1024 * 1024, // < 1 GiB
      freeMemoryBytes: 4 * 2 ** 30,
    });
    expect(lowTarget).toEqual({ targetWorkers: 1, throttledByMemory: true });

    let concurrent = 0;
    let peakConcurrent = 0;
    const delivered: number[] = [];

    const driver = createParallelChromiumSceneDriver({
      maxWorkers: 4,
      commitThresholdBytes: WINDOWS_COMMIT_SHORT_BYTES,
      readWindowsMemory: () => ({
        free: 4 * 2 ** 30,
        commit: 512 * 1024 * 1024, // Simulated < 1 GiB Windows commit free
      }),
      customFrameRenderer: async (req) => {
        concurrent += 1;
        if (concurrent > peakConcurrent) peakConcurrent = concurrent;
        await new Promise((r) => setTimeout(r, 10));
        concurrent -= 1;
        return {
          sceneId: req.sceneId,
          frameIndex: req.frameIndex,
          timeSeconds: req.timeSeconds,
          width: req.width,
          height: req.height,
          hasAlpha: true,
          rgba: new Uint8Array(req.width * req.height * 4),
          sha256: `low-${req.frameIndex}`,
          consoleErrors: [],
          missingAssets: [],
          orphanedOverrideSelectors: [],
        };
      },
    });

    const requests = Array.from({ length: 4 }, (_, i) => ({
      sceneId: 'low-mem-scene',
      entryUrl: 'http://127.0.0.1:12345/index.html',
      width: 2,
      height: 2,
      frameIndex: i,
      timeSeconds: i / 30,
      transparentBackground: true,
    }));

    const metrics = await driver.renderSequence(requests, async (surface) => {
      delivered.push(surface.frameIndex);
    });

    expect(delivered).toEqual([0, 1, 2, 3]);
    expect(peakConcurrent).toBe(1);
    expect(metrics.activeWorkers).toBe(1);
    expect(metrics.throttledByMemory).toBe(true);
    expect(metrics.windowsCommitFreeBytes).toBe(512 * 1024 * 1024);
    await driver.dispose();
  });

  it('prepareInOrder promotes urgent out-of-order file requests ahead of the queue', async () => {
    const processed: string[][] = [];
    const handle = prepareInOrder(
      new Map([
        ['a', 0],
        ['b', 1],
        ['c', 2],
        ['d', 3],
        ['e', 4],
      ]),
      async (batch) => {
        await new Promise((r) => setTimeout(r, 5));
        processed.push(batch);
      },
    );
    await handle.file('e');
    await handle.at(4);
    await handle.close();
    expect(processed.flat()).toContain('e');
    expect(processed.length).toBe(3);
  });

  it('fires BrowserMemoryError and closes browser when memory watchdog threshold is exceeded', async () => {
    let closed = false;
    let disconnectListener: (() => void) | undefined;
    let caughtError: BrowserMemoryError | undefined;

    const fakeBrowser = {
      on(_event: 'disconnected', listener: () => void) {
        disconnectListener = listener;
      },
      async close() {
        closed = true;
        disconnectListener?.();
      },
    };

    const handle = guardBrowserMemory(fakeBrowser, 'test-marker', {
      max: 100,
      every: 10,
      read: async () => [256],
      onExceeded: (err) => {
        caughtError = err;
      },
    });

    await new Promise((r) => setTimeout(r, 80));
    handle.stop();

    expect(closed).toBe(true);
    expect(caughtError).toBeInstanceOf(BrowserMemoryError);
    expect(memoryExceeded(fakeBrowser)).toBe(256);
    expect(memoryError(fakeBrowser)).toBeInstanceOf(BrowserMemoryError);
  });

  it('single-flights concurrent chromium.launch calls and closes browser/page if disposed mid-open', async () => {
    const { chromium } = await import('playwright-core');
    const { FilmPage } = await import('./vendor/openfilm/host.js');

    let resolveLaunch!: (browser: Awaited<ReturnType<typeof chromium.launch>>) => void;
    let closeCount = 0;
    const fakeBrowser = {
      isConnected: () => true,
      on: () => undefined,
      close: async () => {
        closeCount += 1;
      },
    } as unknown as Awaited<ReturnType<typeof chromium.launch>>;
    const launchSpy = vi.spyOn(chromium, 'launch').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLaunch = resolve;
        }) as ReturnType<typeof chromium.launch>,
    );

    let activeOpens = 0;
    let peakOpens = 0;
    let pageCloseCount = 0;
    const openSpy = vi.spyOn(FilmPage, 'open').mockImplementation(async () => {
      activeOpens += 1;
      peakOpens = Math.max(peakOpens, activeOpens);
      await new Promise((r) => setTimeout(r, 10));
      activeOpens -= 1;
      return {
        glContextCount: async () => 0,
        seek: async () => ({ orphanedOverrideSelectors: [] }),
        capture: async () => Buffer.from([]),
        collectDiagnostics: () => ({ consoleErrors: [], missingAssets: [] }),
        close: async () => {
          pageCloseCount += 1;
        },
      } as unknown as InstanceType<typeof FilmPage>;
    });

    try {
      const driver = createParallelChromiumSceneDriver({
        executablePath: process.execPath,
        maxWorkers: 4,
        readWindowsMemory: () => ({ free: 8 * 2 ** 30, commit: 8 * 2 ** 30 }),
        readBrowserMemoryMb: async () => [10],
      });
      const req = (i: number) => ({
        sceneId: `s-${i}`,
        entryUrl: `http://127.0.0.1:12345/scene-${i}.html`,
        width: 4,
        height: 4,
        frameIndex: i,
        timeSeconds: 0,
        transparentBackground: true,
      });

      const pending = [0, 1, 2, 3].map((i) => driver.renderFrame(req(i)).catch((e) => e));
      await new Promise((r) => setTimeout(r, 15));
      expect(launchSpy).toHaveBeenCalledTimes(1);

      resolveLaunch(fakeBrowser);
      await Promise.all(pending);
      expect(launchSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).toHaveBeenCalledTimes(4);
      expect(peakOpens).toBeGreaterThanOrEqual(2);
      await driver.dispose();
      expect(closeCount).toBe(1);
      expect(pageCloseCount).toBe(4);

      // Verify disposing while chromium.launch is in flight closes the browser immediately
      closeCount = 0;
      launchSpy.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLaunch = resolve;
          }) as ReturnType<typeof chromium.launch>,
      );
      const driver2 = createParallelChromiumSceneDriver({
        executablePath: process.execPath,
        maxWorkers: 2,
        readWindowsMemory: () => ({ free: 8 * 2 ** 30, commit: 8 * 2 ** 30 }),
        readBrowserMemoryMb: async () => [10],
      });
      const inflight = driver2.renderFrame(req(0)).catch((e) => e);
      await new Promise((r) => setTimeout(r, 10));
      const disposing = driver2.dispose();
      resolveLaunch(fakeBrowser);
      const outcome = await inflight;
      await disposing;
      expect(outcome).toBeInstanceOf(Error);
      expect(closeCount).toBeGreaterThanOrEqual(1);
    } finally {
      launchSpy.mockRestore();
      openSpy.mockRestore();
    }
  });
});

const LOCAL_CHROME_OR_EDGE = findParallelChromiumExecutable();

describe.skipIf(!LOCAL_CHROME_OR_EDGE)(
  'WP-2.1/2.2/2.3 live Chromium/Edge deterministic 2-frame window.film.frame(t) capture',
  () => {
    it('captures 2 deterministic RGBA frames with straight alpha, domOverrides, orphaned selector diagnostics, and offline blocking', async () => {
      const sceneRecord: AgentHtmlSceneRecordV1 = {
        id: 'live-deterministic-scene',
        title: 'Deterministic Alpha Test',
        runtime: 'openfilm-0.1',
        entryPath: 'index.html',
        inlineFiles: {
          'index.html': `<!doctype html>
<html dir="rtl" lang="fa">
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: 160px; height: 90px; background: transparent; overflow: hidden; }
  #stage { position: relative; width: 160px; height: 90px; }
  #bar { position: absolute; top: 20px; left: 0; width: 40px; height: 30px; background: #e9b949; }
  .hero-title { position: absolute; bottom: 8px; right: 12px; margin: 0; font: 700 18px sans-serif; color: #ffffff; }
</style>
</head>
<body>
  <div id="stage">
    <div id="bar"></div>
    <h1 class="hero-title">تیتر اصلی</h1>
  </div>
  <script>
    // Attempt a forbidden external fetch that must be blocked offline
    fetch('https://example.invalid/forbidden.json').catch(() => {});
    window.film = {
      width: 160,
      height: 90,
      duration: 2,
      ready: () => Promise.resolve(),
      frame(t) {
        const bar = document.getElementById('bar');
        // Deterministic position + seeded Math.random() from FILM_CLOCK
        const jitter = Math.floor(Math.random() * 4);
        bar.style.left = Math.round(10 + t * 50 + jitter) + 'px';
      }
    };
  </script>
</body>
</html>`,
        },
        width: 160,
        height: 90,
        fps: 30,
        durationUs: 2_000_000,
        transparentBackground: true,
        contentRevision: 1,
        updatedAtIso: '2026-12-18T00:00:00.000Z',
      };

      const driver = createParallelChromiumSceneDriver({
        executablePath: LOCAL_CHROME_OR_EDGE,
        maxWorkers: 2,
        frameTimeoutMs: 30_000,
      });
      const adapter = new OpenFilmSceneAdapter({ record: sceneRecord, driver });

      const overrides: HtmlSceneDomOverrideV1[] = [
        {
          at: '.hero-title',
          translatePx: [-6, -4],
          style: { color: '#00ff88' },
          text: 'سلام جوی',
        },
        {
          at: '.orphaned-selector-not-found',
          style: { opacity: '0.5' },
        },
      ];

      try {
        // Render out of order: t=0, t=1.5, then repeat t=0, t=1.5 to prove determinism
        const f0a = await adapter.renderFrame({ timeSeconds: 0, domOverrides: overrides });
        const f1a = await adapter.renderFrame({ timeSeconds: 1.5, domOverrides: overrides });
        const f0b = await adapter.renderFrame({ timeSeconds: 0, domOverrides: overrides });
        const f1b = await adapter.renderFrame({ timeSeconds: 1.5, domOverrides: overrides });

        expect(f0a.width).toBe(160);
        expect(f0a.height).toBe(90);
        expect(f0a.surface.rgba.length).toBe(160 * 90 * 4);
        expect(f0a.surface.sha256).toBe(f0b.surface.sha256);
        expect(f1a.surface.sha256).toBe(f1b.surface.sha256);
        expect(f0a.surface.sha256).not.toBe(f1a.surface.sha256);

        // Non-trivial straight alpha transparency (corner pixel transparent, bar opaque)
        expect(f0a.surface.rgba[3]).toBe(0);
        let opaqueCount = 0;
        for (let i = 3; i < f0a.surface.rgba.length; i += 4) {
          if (f0a.surface.rgba[i] === 255) opaqueCount++;
        }
        expect(opaqueCount).toBeGreaterThan(100);

        // Orphaned selector diagnostic reported cleanly
        expect(f0a.orphanedOverrideSelectors).toEqual(['.orphaned-selector-not-found']);

        // Remote https://example.invalid fetch was blocked offline and surfaced in missingAssets
        expect(f0a.missingAssets.some((asset) => asset.includes('example.invalid'))).toBe(true);
      } finally {
        await adapter.dispose();
        await driver.dispose();
      }
    }, 90_000);
  },
);
