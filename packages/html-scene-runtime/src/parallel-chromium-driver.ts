/**
 * WP-2.3 Parallel Chromium Scene Pool implementing `AsyncHeadlessSceneDriver`.
 *
 * - Discovers local Chrome / Windows Edge (`msedge`) / Electron Chromium first (zero extra installer MB).
 * - Launches Playwright Chromium with strict offline DNS (`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`)
 *   and CDP route blocking on all non-`127.0.0.1` / non-`data:` / non-`blob:` origins.
 * - Uses vendored OpenFilm `prepareInOrder` (`render-ahead.ts`) so parallel worker frames are
 *   always delivered to `onFrameInOrder` in strictly ascending frame order.
 * - Dynamically throttles active workers (`4 -> 1`) when Windows commit headroom (`windowsCommitAvailable()`)
 *   or free memory drops below `1 GiB` (`WINDOWS_COMMIT_SHORT_BYTES`).
 * - Guards per-browser working set via vendored `browser-memory.ts` (`BrowserMemoryError` watchdog).
 * - Keeps legacy sync `chromium-driver.ts` 100% untouched.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cpus, freemem } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { chromium, type Browser } from 'playwright-core';
import { OPENFILM_CHROMIUM_OFFLINE_ARGS } from './csp.js';
import type {
  AsyncHeadlessSceneDriver,
  ParallelScenePoolMetrics,
  ParallelSceneRenderRequest,
  RenderedSceneSurface,
} from './headless.js';
import {
  BrowserMemoryError,
  guard as guardBrowserMemory,
  MEMORY_MAX_MB,
  memoryError,
  type BrowserMemoryGuardHandle,
} from './vendor/openfilm/browser-memory.js';
import { FilmPage } from './vendor/openfilm/host.js';
import { prepareInOrder } from './vendor/openfilm/render-ahead.js';
import {
  watchWindowsMemory,
  WINDOWS_COMMIT_SHORT_BYTES,
  windowsCommitAvailable,
  type WindowsMemorySnapshot,
} from './vendor/openfilm/windows-memory.js';

const MAX_ACTIVE_WEBGL_CONTEXTS = 12;

export interface ParallelChromiumDriverOptions {
  /** Explicit Chromium/Chrome/Edge binary path. */
  readonly executablePath?: string | undefined;
  /** Maximum parallel pooled `FilmPage` workers (default `clamp(1, floor(cpus/2), 4)`). */
  readonly maxWorkers?: number | undefined;
  /** Per-frame seek timeout in ms (default `8_000` for export, `5_000` for preview). */
  readonly frameTimeoutMs?: number | undefined;
  /** Per-browser working set ceiling in MB (default `MEMORY_MAX_MB`). */
  readonly memoryMaxMb?: number | undefined;
  /** Memory watchdog poll interval in ms (default `500`). */
  readonly memoryPollMs?: number | undefined;
  /** Windows commit headroom threshold in bytes below which pool shrinks to 1 worker (default `1 GiB`). */
  readonly commitThresholdBytes?: number | undefined;
  /** Optional injectable Windows memory reader (for deterministic unit tests). */
  readonly readWindowsMemory?: (() => WindowsMemorySnapshot) | undefined;
  /** Optional injectable browser memory footprint reader (for deterministic unit tests). */
  readonly readBrowserMemoryMb?: ((marker: string) => Promise<number[]>) | undefined;
  /** Optional custom frame renderer hook (allows unit-testing pool scheduling/throttling without spawning Chromium). */
  readonly customFrameRenderer?:
    | ((
        request: ParallelSceneRenderRequest,
        workerSlot: number,
        signal?: AbortSignal,
      ) => Promise<RenderedSceneSurface>)
    | undefined;
}

/**
 * Discovers a local Chromium-based browser executable in priority order:
 * 1. `JOY_SCENE_CHROME_PATH` / `JOY_CHROMIUM_PATH`
 * 2. Local Google Chrome
 * 3. Local Microsoft Edge (`msedge` on Windows 10/11, macOS, Linux)
 * 4. Local Chromium
 * 5. Playwright's bundled headless shell (if installed)
 */
export function findParallelChromiumExecutable(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
): string | undefined {
  const candidates: Array<string | undefined> = [env.JOY_SCENE_CHROME_PATH, env.JOY_CHROMIUM_PATH];

  if (platform === 'win32') {
    const pf = env.ProgramFiles;
    const pf86 = env['ProgramFiles(x86)'];
    const localApp = env.LOCALAPPDATA;
    candidates.push(
      pf && join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      pf86 && join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      localApp && join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      pf && join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      pf86 && join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      localApp && join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    );
  }

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0 && existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const pwExe = chromium.executablePath();
    if (pwExe && existsSync(pwExe)) return pwExe;
  } catch {
    /* playwright browser not installed */
  }
  return undefined;
}

/** Computes default pool concurrency: `clamp(1, min(4, floor(cpuCount / 2)), 4)`. */
export function defaultParallelWorkerCount(cpuCount = cpus().length): number {
  return Math.max(1, Math.min(4, Math.floor(Math.max(1, cpuCount) / 2)));
}

/**
 * Computes effective worker target given current Windows commit / free memory headroom.
 * Shrinks dynamically to `1` worker whenever headroom drops below `thresholdBytes` (default 1 GiB).
 */
export function computeTargetWorkerCount(input: {
  readonly maxWorkers: number;
  readonly commitAvailableBytes: number | null | undefined;
  readonly freeMemoryBytes?: number | undefined;
  readonly commitThresholdBytes?: number | undefined;
}): { readonly targetWorkers: number; readonly throttledByMemory: boolean } {
  const maxWorkers = Math.max(1, Math.trunc(input.maxWorkers));
  const threshold = input.commitThresholdBytes ?? WINDOWS_COMMIT_SHORT_BYTES;
  const commitLow =
    input.commitAvailableBytes != null &&
    Number.isFinite(input.commitAvailableBytes) &&
    input.commitAvailableBytes < threshold;
  const freeLow =
    input.freeMemoryBytes != null &&
    Number.isFinite(input.freeMemoryBytes) &&
    input.freeMemoryBytes < threshold;
  if (commitLow || freeLow) {
    return { targetWorkers: 1, throttledByMemory: maxWorkers > 1 || commitLow || freeLow };
  }
  return { targetWorkers: maxWorkers, throttledByMemory: false };
}

/**
 * Pure-Node non-interlaced 8-bit PNG -> RGBA decoder (zero subprocess spawn overhead).
 * Supports color types 0 (gray), 2 (RGB), 3 (indexed PLTE), 4 (gray+alpha), and 6 (RGBA)
 * with all 5 PNG scanline filters (None, Sub, Up, Average, Paeth).
 */
export function decodePngBufferToRgba(png: Buffer): {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
} {
  if (
    png.length < 33 ||
    png[0] !== 0x89 ||
    png[1] !== 0x50 ||
    png[2] !== 0x4e ||
    png[3] !== 0x47 ||
    png[4] !== 0x0d ||
    png[5] !== 0x0a ||
    png[6] !== 0x1a ||
    png[7] !== 0x0a
  ) {
    throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let transparency: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.length) break;
    const chunk = png.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8] ?? 0;
      colorType = chunk[9] ?? 0;
      interlace = chunk[12] ?? 0;
    } else if (type === 'PLTE') {
      palette = chunk;
    } else if (type === 'tRNS') {
      transparency = chunk;
    } else if (type === 'IDAT') {
      idatChunks.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0) throw new Error('PNG missing valid IHDR dimensions');
  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, interlace=${interlace})`);
  }

  const channels =
    colorType === 6
      ? 4
      : colorType === 2
        ? 3
        : colorType === 4
          ? 2
          : colorType === 0 || colorType === 3
            ? 1
            : 0;
  if (channels === 0) throw new Error(`Unsupported PNG colorType=${colorType}`);

  const idatPayload = idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks);
  const raw = inflateSync(idatPayload);
  const bpp = channels;
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);
  const rawLen = raw.length;

  for (let y = 0; y < height; y++) {
    const srcRowStart = y * (stride + 1);
    const filter = srcRowStart < rawLen ? raw[srcRowStart]! : 0;
    const srcDataStart = srcRowStart + 1;
    const dstRowStart = y * stride;
    const prevRowStart = dstRowStart - stride;
    const rowLimit = srcDataStart + stride <= rawLen ? stride : Math.max(0, rawLen - srcDataStart);

    switch (filter) {
      case 0: {
        // Filter None: direct scanline copy.
        if (rowLimit > 0) {
          recon.set(raw.subarray(srcDataStart, srcDataStart + rowLimit), dstRowStart);
        }
        break;
      }
      case 1: {
        // Filter Sub: recon[x] = raw[x] + recon[x - bpp]
        const firstEnd = bpp < rowLimit ? bpp : rowLimit;
        for (let x = 0; x < firstEnd; x++) {
          recon[dstRowStart + x] = raw[srcDataStart + x]!;
        }
        for (let x = bpp; x < rowLimit; x++) {
          recon[dstRowStart + x] = (raw[srcDataStart + x]! + recon[dstRowStart + x - bpp]!) & 0xff;
        }
        for (let x = Math.max(bpp, rowLimit); x < stride; x++) {
          recon[dstRowStart + x] = recon[dstRowStart + x - bpp]!;
        }
        break;
      }
      case 2: {
        // Filter Up: recon[x] = raw[x] + prev[x] (row 0 has prev = 0)
        if (y === 0) {
          if (rowLimit > 0) {
            recon.set(raw.subarray(srcDataStart, srcDataStart + rowLimit), dstRowStart);
          }
        } else {
          for (let x = 0; x < rowLimit; x++) {
            recon[dstRowStart + x] = (raw[srcDataStart + x]! + recon[prevRowStart + x]!) & 0xff;
          }
          for (let x = rowLimit; x < stride; x++) {
            recon[dstRowStart + x] = recon[prevRowStart + x]!;
          }
        }
        break;
      }
      case 3: {
        // Filter Average: recon[x] = raw[x] + ((a + b) >> 1)
        const firstEnd = bpp < rowLimit ? bpp : rowLimit;
        if (y === 0) {
          for (let x = 0; x < firstEnd; x++) {
            recon[dstRowStart + x] = raw[srcDataStart + x]!;
          }
          for (let x = bpp; x < rowLimit; x++) {
            recon[dstRowStart + x] =
              (raw[srcDataStart + x]! + (recon[dstRowStart + x - bpp]! >> 1)) & 0xff;
          }
          for (let x = Math.max(bpp, rowLimit); x < stride; x++) {
            recon[dstRowStart + x] = recon[dstRowStart + x - bpp]! >> 1;
          }
        } else {
          for (let x = 0; x < firstEnd; x++) {
            recon[dstRowStart + x] =
              (raw[srcDataStart + x]! + (recon[prevRowStart + x]! >> 1)) & 0xff;
          }
          for (let x = firstEnd; x < bpp; x++) {
            recon[dstRowStart + x] = recon[prevRowStart + x]! >> 1;
          }
          for (let x = bpp; x < rowLimit; x++) {
            recon[dstRowStart + x] =
              (raw[srcDataStart + x]! +
                ((recon[dstRowStart + x - bpp]! + recon[prevRowStart + x]!) >> 1)) &
              0xff;
          }
          for (let x = Math.max(bpp, rowLimit); x < stride; x++) {
            recon[dstRowStart + x] =
              ((recon[dstRowStart + x - bpp]! + recon[prevRowStart + x]!) >> 1) & 0xff;
          }
        }
        break;
      }
      case 4: {
        // Filter Paeth: inline predictor without per-byte helper calls or Math.abs.
        const firstEnd = bpp < rowLimit ? bpp : rowLimit;
        if (y === 0) {
          // For y === 0, b = 0 and c = 0, so Paeth(a, 0, 0) === a.
          for (let x = 0; x < firstEnd; x++) {
            recon[dstRowStart + x] = raw[srcDataStart + x]!;
          }
          for (let x = bpp; x < rowLimit; x++) {
            recon[dstRowStart + x] =
              (raw[srcDataStart + x]! + recon[dstRowStart + x - bpp]!) & 0xff;
          }
          for (let x = Math.max(bpp, rowLimit); x < stride; x++) {
            recon[dstRowStart + x] = recon[dstRowStart + x - bpp]!;
          }
        } else {
          // For x < bpp, a = 0 and c = 0, so Paeth(0, b, 0) === b.
          for (let x = 0; x < firstEnd; x++) {
            recon[dstRowStart + x] = (raw[srcDataStart + x]! + recon[prevRowStart + x]!) & 0xff;
          }
          for (let x = firstEnd; x < bpp; x++) {
            recon[dstRowStart + x] = recon[prevRowStart + x]!;
          }
          for (let x = bpp; x < rowLimit; x++) {
            const a = recon[dstRowStart + x - bpp]!;
            const b = recon[prevRowStart + x]!;
            const c = recon[prevRowStart + x - bpp]!;
            const p = a + b - c;
            let pa = p - a;
            if (pa < 0) pa = -pa;
            let pb = p - b;
            if (pb < 0) pb = -pb;
            let pc = p - c;
            if (pc < 0) pc = -pc;
            const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            recon[dstRowStart + x] = (raw[srcDataStart + x]! + pr) & 0xff;
          }
          for (let x = Math.max(bpp, rowLimit); x < stride; x++) {
            const a = recon[dstRowStart + x - bpp]!;
            const b = recon[prevRowStart + x]!;
            const c = recon[prevRowStart + x - bpp]!;
            const p = a + b - c;
            let pa = p - a;
            if (pa < 0) pa = -pa;
            let pb = p - b;
            if (pb < 0) pb = -pb;
            let pc = p - c;
            if (pc < 0) pc = -pc;
            recon[dstRowStart + x] = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          }
        }
        break;
      }
      default:
        throw new Error(`Unsupported PNG filter type ${filter}`);
    }
  }

  // Zero-copy fast path for 8-bit RGBA (colorType 6): recon is already the exact output buffer.
  if (colorType === 6) {
    return { width, height, rgba: recon };
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 2) {
    for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
      rgba[j] = recon[i]!;
      rgba[j + 1] = recon[i + 1]!;
      rgba[j + 2] = recon[i + 2]!;
      rgba[j + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < recon.length; i += 2, j += 4) {
      const g = recon[i]!;
      rgba[j] = g;
      rgba[j + 1] = g;
      rgba[j + 2] = g;
      rgba[j + 3] = recon[i + 1]!;
    }
  } else if (colorType === 0) {
    for (let i = 0, j = 0; i < recon.length; i += 1, j += 4) {
      const g = recon[i]!;
      rgba[j] = g;
      rgba[j + 1] = g;
      rgba[j + 2] = g;
      rgba[j + 3] = 255;
    }
  } else if (colorType === 3) {
    if (!palette) throw new Error('Indexed PNG missing PLTE chunk');
    for (let i = 0, j = 0; i < recon.length; i += 1, j += 4) {
      const idx = recon[i]!;
      rgba[j] = palette[idx * 3] ?? 0;
      rgba[j + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[j + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[j + 3] = transparency && idx < transparency.length ? (transparency[idx] ?? 255) : 255;
    }
  }

  return { width, height, rgba };
}

interface PooledWorkerPage {
  readonly key: string;
  readonly filmPage: FilmPage;
  busy: boolean;
  lastUsedAt: number;
}

export class ParallelChromiumSceneDriver implements AsyncHeadlessSceneDriver {
  readonly #options: ParallelChromiumDriverOptions;
  readonly #maxWorkers: number;
  readonly #frameTimeoutMs: number;
  readonly #commitThresholdBytes: number;

  #browser: Browser | null = null;
  #browserLaunchPromise: Promise<Browser> | null = null;
  #memoryGuard: BrowserMemoryGuardHandle | null = null;
  #lastBrowserMemoryError: BrowserMemoryError | null = null;
  #browserWorkingSetMb = 0;
  #pool: PooledWorkerPage[] = [];
  #openingPages = 0;
  #pageReleaseWaiters: Array<() => void> = [];
  #disposed = false;

  constructor(options: ParallelChromiumDriverOptions = {}) {
    this.#options = options;
    this.#maxWorkers = Math.max(1, Math.trunc(options.maxWorkers ?? defaultParallelWorkerCount()));
    this.#frameTimeoutMs = options.frameTimeoutMs ?? 8_000;
    this.#commitThresholdBytes = options.commitThresholdBytes ?? WINDOWS_COMMIT_SHORT_BYTES;
  }

  get maxWorkers(): number {
    return this.#maxWorkers;
  }

  #readMemorySnapshot(): WindowsMemorySnapshot {
    if (this.#options.readWindowsMemory) return this.#options.readWindowsMemory();
    return { free: freemem(), commit: windowsCommitAvailable() };
  }

  async #ensureBrowser(): Promise<Browser> {
    if (this.#disposed) throw new Error('ParallelChromiumSceneDriver has been disposed');
    if (this.#browser && this.#browser.isConnected()) {
      const memErr = memoryError(this.#browser);
      if (memErr) {
        await this.#recycleBrowser();
        throw memErr;
      }
      return this.#browser;
    }

    if (this.#browserLaunchPromise !== null) {
      return this.#browserLaunchPromise;
    }

    const executablePath = this.#options.executablePath ?? findParallelChromiumExecutable();
    if (!executablePath) {
      throw new Error(
        'No local Chrome/Edge/Chromium executable found for parallel scene rendering (set JOY_SCENE_CHROME_PATH)',
      );
    }

    const launchPromise = (async () => {
      const marker = `joy-scene-pool-${randomUUID()}`;
      const browser = await chromium.launch({
        executablePath,
        headless: true,
        args: [...OPENFILM_CHROMIUM_OFFLINE_ARGS, `--joy-scene-marker=${marker}`],
      });

      if (this.#disposed) {
        await browser.close().catch(() => {});
        throw new Error('ParallelChromiumSceneDriver has been disposed');
      }

      this.#browser = browser;
      this.#lastBrowserMemoryError = null;
      this.#memoryGuard = guardBrowserMemory(browser, marker, {
        max: this.#options.memoryMaxMb ?? MEMORY_MAX_MB,
        every: this.#options.memoryPollMs ?? 500,
        ...(this.#options.readBrowserMemoryMb ? { read: this.#options.readBrowserMemoryMb } : {}),
        onSample: (mb) => {
          this.#browserWorkingSetMb = Math.round(mb);
        },
        onExceeded: (err) => {
          this.#lastBrowserMemoryError = err;
        },
      });

      if (this.#disposed) {
        this.#memoryGuard.stop();
        this.#memoryGuard = null;
        this.#browser = null;
        await browser.close().catch(() => {});
        throw new Error('ParallelChromiumSceneDriver has been disposed');
      }
      return browser;
    })();

    this.#browserLaunchPromise = launchPromise;
    try {
      return await launchPromise;
    } finally {
      if (this.#browserLaunchPromise === launchPromise) {
        this.#browserLaunchPromise = null;
      }
    }
  }

  #notifyPageAvailable(): void {
    const waiters = this.#pageReleaseWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  #waitForPageRelease(signal?: AbortSignal): Promise<void> {
    if (this.#disposed) {
      return Promise.reject(new Error('ParallelChromiumSceneDriver has been disposed'));
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = this.#pageReleaseWaiters.indexOf(wake);
        if (idx >= 0) this.#pageReleaseWaiters.splice(idx, 1);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      this.#pageReleaseWaiters.push(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async #recycleBrowser(): Promise<void> {
    this.#memoryGuard?.stop();
    this.#memoryGuard = null;
    const pages = this.#pool.splice(0);
    this.#notifyPageAvailable();
    await Promise.all(pages.map((entry) => entry.filmPage.close().catch(() => {})));
    const browser = this.#browser;
    this.#browser = null;
    if (browser) {
      await browser.close().catch(() => {});
    }
  }

  async #enforceWebGlBudget(): Promise<void> {
    let totalGl = 0;
    for (const entry of [...this.#pool]) {
      totalGl += await entry.filmPage.glContextCount();
    }
    if (totalGl < MAX_ACTIVE_WEBGL_CONTEXTS) return;
    // Re-filter synchronously after awaiting glContextCount so a concurrent
    // #acquirePage cannot lose a page it just marked busy.
    const idle = this.#pool
      .filter((entry) => !entry.busy)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    const victim = idle[0];
    if (victim) {
      victim.busy = true;
      const idx = this.#pool.indexOf(victim);
      if (idx >= 0) this.#pool.splice(idx, 1);
      await victim.filmPage.close().catch(() => {});
    }
  }

  async #acquirePage(
    req: ParallelSceneRenderRequest,
    maxPoolSize: number,
    signal?: AbortSignal,
  ): Promise<PooledWorkerPage> {
    const cap = Math.max(1, Math.trunc(maxPoolSize));
    const key = `${req.sceneId}|${req.entryUrl}|${req.width}x${req.height}|${req.transparentBackground ? 'alpha' : 'opaque'}`;
    while (true) {
      if (this.#disposed) throw new Error('ParallelChromiumSceneDriver has been disposed');
      signal?.throwIfAborted();
      const existing = this.#pool.find((entry) => !entry.busy && entry.key === key);
      if (existing) {
        existing.busy = true;
        existing.lastUsedAt = Date.now();
        return existing;
      }

      if (this.#pool.length + this.#openingPages >= cap) {
        const idle = this.#pool
          .filter((entry) => !entry.busy)
          .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
        const oldest = idle[0];
        if (oldest) {
          const idx = this.#pool.indexOf(oldest);
          if (idx >= 0) this.#pool.splice(idx, 1);
          await oldest.filmPage.close().catch(() => {});
          continue;
        }
        await this.#waitForPageRelease(signal);
        continue;
      }

      // Reserve slot before any async work so concurrent callers cannot exceed maxPoolSize.
      this.#openingPages += 1;
      try {
        await this.#enforceWebGlBudget();
        if (this.#disposed) throw new Error('ParallelChromiumSceneDriver has been disposed');
        signal?.throwIfAborted();
        const browser = await this.#ensureBrowser();
        if (this.#disposed) throw new Error('ParallelChromiumSceneDriver has been disposed');
        signal?.throwIfAborted();
        const parsed = new URL(req.entryUrl);
        const origin = parsed.origin;
        const entry = `${parsed.pathname.replace(/^\/+/, '')}${parsed.search}`;
        const filmPage = await FilmPage.open(browser, origin, entry, {
          size: { w: req.width, h: req.height },
          transparent: req.transparentBackground,
          black: !req.transparentBackground,
          offline: true,
          waitMs: this.#frameTimeoutMs,
          readyMs: Math.max(this.#frameTimeoutMs, 15_000),
        });
        if (this.#disposed) {
          await filmPage.close().catch(() => {});
          throw new Error('ParallelChromiumSceneDriver has been disposed');
        }
        const pooled: PooledWorkerPage = {
          key,
          filmPage,
          busy: true,
          lastUsedAt: Date.now(),
        };
        this.#pool.push(pooled);
        return pooled;
      } finally {
        this.#openingPages -= 1;
        this.#notifyPageAvailable();
      }
    }
  }

  async #renderWithBrowser(
    req: ParallelSceneRenderRequest,
    maxPoolSize: number,
    signal?: AbortSignal,
  ): Promise<RenderedSceneSurface> {
    signal?.throwIfAborted();
    let pooled: PooledWorkerPage | null = null;
    try {
      pooled = await this.#acquirePage(req, maxPoolSize, signal);
      signal?.throwIfAborted();

      const seekResult = await pooled.filmPage.seek(req.timeSeconds, {
        timeoutMs: this.#frameTimeoutMs,
        mode: req.mode ?? 'render',
        ...(req.domOverrides !== undefined ? { domOverrides: req.domOverrides } : {}),
      });
      signal?.throwIfAborted();

      const png = await pooled.filmPage.capture({ format: 'png' });
      const decoded = decodePngBufferToRgba(png);
      const diagnostics = pooled.filmPage.collectDiagnostics();

      return {
        sceneId: req.sceneId,
        frameIndex: req.frameIndex,
        timeSeconds: req.timeSeconds,
        width: decoded.width,
        height: decoded.height,
        hasAlpha: req.transparentBackground,
        rgba: decoded.rgba,
        png,
        sha256: createHash('sha256').update(decoded.rgba).digest('hex'),
        consoleErrors: diagnostics.consoleErrors,
        missingAssets: diagnostics.missingAssets,
        orphanedOverrideSelectors: seekResult.orphanedOverrideSelectors,
      };
    } catch (error) {
      const memErr =
        this.#lastBrowserMemoryError ?? (this.#browser ? memoryError(this.#browser) : null);
      if (memErr) {
        await this.#recycleBrowser();
        throw memErr;
      }
      if (pooled && (!this.#browser || !this.#browser.isConnected())) {
        await this.#recycleBrowser();
      }
      throw error;
    } finally {
      if (pooled) {
        pooled.busy = false;
        pooled.lastUsedAt = Date.now();
        this.#notifyPageAvailable();
      }
    }
  }

  async renderFrame(
    req: ParallelSceneRenderRequest,
    signal?: AbortSignal,
  ): Promise<RenderedSceneSurface> {
    signal?.throwIfAborted();
    if (this.#options.customFrameRenderer) {
      return this.#options.customFrameRenderer(req, 0, signal);
    }
    const snap = this.#readMemorySnapshot();
    const { targetWorkers } = computeTargetWorkerCount({
      maxWorkers: this.#maxWorkers,
      commitAvailableBytes: snap.commit,
      freeMemoryBytes: snap.free,
      commitThresholdBytes: this.#commitThresholdBytes,
    });
    return this.#renderWithBrowser(req, targetWorkers, signal);
  }

  /**
   * Renders a sequence of frames across up to `maxWorkers` parallel workers using vendored
   * OpenFilm `prepareInOrder`, dynamically throttling concurrency (`4 -> 1`) under low Windows
   * commit memory (< 1 GiB) and invoking `onFrameInOrder` strictly in ascending sequence order.
   */
  async renderSequence(
    requests: readonly ParallelSceneRenderRequest[],
    onFrameInOrder: (surface: RenderedSceneSurface, index: number) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<ParallelScenePoolMetrics> {
    signal?.throwIfAborted();
    const watcher = watchWindowsMemory({
      read: () => this.#readMemorySnapshot(),
      intervalMs: this.#options.memoryPollMs ?? 500,
    });

    const results = new Map<number, RenderedSceneSurface>();
    let peakActiveWorkers = 0;
    let currentInFlight = 0;
    let throttledByMemory = false;

    const currentLimit = (): number => {
      const snap = this.#readMemorySnapshot();
      const computed = computeTargetWorkerCount({
        maxWorkers: this.#maxWorkers,
        commitAvailableBytes: snap.commit,
        freeMemoryBytes: snap.free,
        commitThresholdBytes: this.#commitThresholdBytes,
      });
      if (computed.throttledByMemory || watcher.short()) {
        throttledByMemory = true;
        return 1;
      }
      return computed.targetWorkers;
    };

    const firstUse = new Map<string, number>();
    for (let i = 0; i < requests.length; i++) {
      firstUse.set(String(i), i);
    }

    const batchSize = Math.max(1, currentLimit());
    const scheduler = prepareInOrder(
      firstUse,
      async (keys, activeSignal) => {
        const limit = currentLimit();
        // Execute the batch up to the current dynamic concurrency limit (shrinking 4 -> 1 when commit < 1 GiB).
        for (let offset = 0; offset < keys.length; offset += limit) {
          const slice = keys.slice(offset, offset + limit);
          await Promise.all(
            slice.map(async (key, slot) => {
              const index = Number(key);
              const req = requests[index]!;
              currentInFlight += 1;
              if (currentInFlight > peakActiveWorkers) peakActiveWorkers = currentInFlight;
              try {
                const surface = this.#options.customFrameRenderer
                  ? await this.#options.customFrameRenderer(req, slot, activeSignal)
                  : await this.#renderWithBrowser(req, limit, activeSignal);
                results.set(index, surface);
              } finally {
                currentInFlight -= 1;
              }
            }),
          );
        }
      },
      signal,
      batchSize,
    );

    try {
      for (let i = 0; i < requests.length; i++) {
        signal?.throwIfAborted();
        await scheduler.at(i);
        const surface = results.get(i);
        if (!surface) {
          throw new Error(`Parallel scene pool did not produce frame index ${i}`);
        }
        results.delete(i);
        await onFrameInOrder(surface, i);
      }
    } finally {
      await scheduler.close().catch(() => {});
      watcher.stop();
    }

    const finalSnap = this.#readMemorySnapshot();
    const minCommit = watcher.stats.minCommitAvailableBytes ?? finalSnap.commit ?? null;
    if (minCommit !== null && minCommit < this.#commitThresholdBytes) {
      throttledByMemory = true;
    }

    return {
      activeWorkers: peakActiveWorkers,
      maxWorkers: this.#maxWorkers,
      browserWorkingSetMb: this.#browserWorkingSetMb,
      windowsCommitFreeBytes: minCommit,
      throttledByMemory,
    };
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#notifyPageAvailable();
    const pendingLaunch = this.#browserLaunchPromise;
    await this.#recycleBrowser();
    if (pendingLaunch) {
      await pendingLaunch.catch(() => {});
      await this.#recycleBrowser();
    }
  }
}

export function createParallelChromiumSceneDriver(
  options: ParallelChromiumDriverOptions = {},
): ParallelChromiumSceneDriver {
  return new ParallelChromiumSceneDriver(options);
}

export { BrowserMemoryError };
