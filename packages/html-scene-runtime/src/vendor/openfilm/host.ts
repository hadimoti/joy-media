/*
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Adapted from OpenFilm commit da6c2f0 (`plugins/film/lib/host.mjs`).
 * Headless Playwright `FilmPage` host with strict offline loopback route blocking,
 * `whileMoving` progress-aware timeouts, deterministic clock/font/seek prelude,
 * post-frame `domOverrides` + orphan reporting, and CDP RGBA screenshot capture.
 */

import type { Browser, BrowserContext, CDPSession, Page, Request } from 'playwright-core';
import type { HtmlSceneDomOverrideV1 } from '@joy-media/project-schema';
import { OVERRIDES_PAGE_SCRIPT } from './overrides.js';
import {
  FILM_CLOCK,
  FONT_GRID,
  GL_COUNT,
  HOST_FLAG,
  SEEK_INSIDE_FRAME,
  SEEK_NUDGE_SECONDS,
  createHostFlag,
  holdPages,
  injectFirst,
} from './prelude.js';

export {
  FILM_CLOCK,
  FONT_GRID,
  GL_COUNT,
  HOST_FLAG,
  SEEK_INSIDE_FRAME,
  SEEK_NUDGE_SECONDS,
  createHostFlag,
  holdPages,
  injectFirst,
};
export { listenLocal } from './listen-local.js';

const READY_MS = 30_000;
const OPEN_TRIES = 3;
const SETTLE_MS = 5_000;
const SETTLE_POLL_MS = 50;
const CAPTURE_MS = 30_000;
const CAPTURE_TRIES = 4;

export interface FilmPageProblem {
  readonly kind: 'error' | 'console' | 'request';
  readonly message: string;
  readonly missingPath?: string | undefined;
}

export class FrameError extends Error {
  missingFiles: string[] = [];
  readonly code: string;

  constructor(message: string, code = 'SCENE_FRAME_ERROR') {
    super(message);
    this.name = 'FrameError';
    this.code = code;
  }
}

export class PageFrameError extends FrameError {
  constructor(message: string) {
    super(message, 'SCENE_PAGE_FRAME_ERROR');
    this.name = 'PageFrameError';
  }
}

export class PagePlanningTimeout extends FrameError {
  constructor(message: string) {
    super(message, 'SCENE_FRAME_TIMEOUT');
    this.name = 'PagePlanningTimeout';
  }
}

function inTime<T>(
  work: Promise<T>,
  ms: number,
  why: string,
  code = 'SCENE_FRAME_TIMEOUT',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new FrameError(why, code)), ms);
  });
  work.catch(() => {});
  return Promise.race([work, late]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

const loadingProgress = (): number | null => {
  const w = globalThis as unknown as {
    __filmProgress?: () => number | null;
    filmHost?: { progressed?: () => number };
  };
  const loaded = w.__filmProgress?.();
  const said = w.filmHost?.progressed?.() ?? 0;
  return loaded == null && !said ? null : (loaded ?? 0) + said;
};

const drawingProgress = (): number | null => {
  const w = globalThis as unknown as {
    filmHost?: { progressed?: () => number };
  };
  return w.filmHost?.progressed?.() || null;
};

export async function whileMoving<T>(
  page: Page,
  work: Promise<T>,
  ms: number,
  why: string,
  {
    progress = loadingProgress,
    stopped = `film.ready stopped: nothing more loaded in ${ms / 1000} s`,
  }: {
    readonly progress?: (() => number | string | null) | undefined;
    readonly stopped?: string | undefined;
  } = {},
): Promise<T> {
  work.catch(() => {});
  let since = Date.now();
  let last: number | string | null = null;
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = new Promise<void>((done) => {
      timer = setTimeout(done, Math.min(1000, ms));
    });
    const finished = await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      tick.then(() => false),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (finished) return work;
    const now = await inTime(page.evaluate(progress), 1000, '').catch(() => null);
    if (now != null && now !== last) {
      last = now;
      since = Date.now();
    }
    if (Date.now() - since >= ms) {
      throw new FrameError(last == null ? why : stopped, 'SCENE_FRAME_TIMEOUT');
    }
  }
}

const stuck = async (page: Page): Promise<string> =>
  (await inTime(
    page.evaluate(() => 0),
    1000,
    '',
  ).then(
    () => false,
    () => true,
  ))
    ? ' (the page is still running code: a loop that never ends?)'
    : '';

export interface FilmPageOpenOptions {
  readonly scale?: number | undefined;
  readonly size?: { readonly w: number; readonly h: number } | null | undefined;
  readonly transparent?: boolean | undefined;
  readonly black?: boolean | undefined;
  readonly offline?: boolean | undefined;
  readonly waitMs?: number | undefined;
  readonly readyMs?: number | undefined;
  readonly extraInitScript?: string | undefined;
}

export interface FilmPageMeta {
  readonly duration: number | null;
  readonly width: number;
  readonly height: number;
  readonly sized: boolean;
}

export interface FilmPageSeekOptions {
  readonly timeoutMs?: number | undefined;
  readonly sample?: number | undefined;
  readonly samples?: number | undefined;
  readonly mode?: 'render' | 'scrub' | undefined;
  readonly domOverrides?: readonly HtmlSceneDomOverrideV1[] | undefined;
}

export interface FilmPageSeekResult {
  readonly orphanedOverrideSelectors: readonly string[];
  readonly asked: boolean;
  readonly late: boolean;
  readonly lateFile: boolean;
}

/** Returns true iff `rawUrl` is strictly allowed under JOY's offline loopback scene policy. */
export function isAllowedOfflineLoopbackUrl(rawUrl: string, origin: string): boolean {
  if (/^(?:data|blob):/i.test(rawUrl)) return true;
  if (rawUrl === 'about:blank') return true;
  try {
    const parsed = new URL(rawUrl);
    const allowedOrigin = new URL(origin);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') return false;
    return parsed.origin === allowedOrigin.origin;
  } catch {
    return false;
  }
}

/** One `openfilm-0.1` HTML scene hosted in a dedicated Playwright page + CDP session. */
export class FilmPage {
  browser!: Browser;
  context!: BrowserContext;
  page!: Page;
  cdp!: CDPSession;
  origin!: string;
  entry!: string;
  scale = 1;
  meta!: FilmPageMeta;
  problems: FilmPageProblem[] = [];
  externalRequests = new Set<string>();
  loading = new Map<Request, number>();
  asked = 0;
  redrawn: Array<{ t: number; font: boolean; file: boolean }> = [];
  lastOrphanedSelectors: string[] = [];

  static async open(
    browser: Browser,
    origin: string,
    entry: string,
    {
      scale = 1,
      size = null,
      transparent = false,
      black = false,
      offline = true,
      waitMs = 10_000,
      readyMs = READY_MS,
      extraInitScript,
    }: FilmPageOpenOptions = {},
  ): Promise<FilmPage> {
    const film = new FilmPage();
    film.browser = browser;
    film.origin = origin;
    film.entry = entry;
    film.scale = scale;

    const laid =
      size && size.w > 0 && size.h > 0
        ? { width: Math.round(size.w), height: Math.round(size.h) }
        : { width: 1920, height: 1080 };

    film.context = await browser.newContext({ viewport: laid, deviceScaleFactor: scale });
    film.context.on('request', (r) => {
      const url = r.url();
      if (!isAllowedOfflineLoopbackUrl(url, origin)) {
        film.externalRequests.add(url);
      }
    });

    await film.context.addInitScript(
      `${HOST_FLAG}${OVERRIDES_PAGE_SCRIPT}(()=>{const blocked=[];window.__joyCspBlocked=blocked;window.addEventListener('securitypolicyviolation',(e)=>{if(e&&e.blockedURI)blocked.push(String(e.blockedURI));});})();`,
    );
    if (extraInitScript) {
      await film.context.addInitScript(extraInitScript);
    }

    film.page = await film.context.newPage();
    const problems = film.problems;

    const resourceName = (raw: string): string => {
      try {
        const url = new URL(raw);
        if (url.origin === origin) return raw;
        if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin + url.pathname;
      } catch {
        /* ignore malformed URL */
      }
      return raw;
    };

    film.page.on('pageerror', (e) => problems.push({ kind: 'error', message: e.message }));
    film.page.on('console', (m) => {
      const message = m.text();
      const font = /^Failed to decode downloaded font: (\S+)/.exec(message);
      if (font?.[1]) {
        const name = resourceName(font[1]);
        const path = name.startsWith(origin + '/') ? new URL(name).pathname.slice(1) : name;
        if (path)
          problems.push({ kind: 'request', message: `font-decode ${path}`, missingPath: path });
        return;
      }
      const cspBlocked =
        /(?:Refused to (?:connect to|load the [^']+?|frame)|(?:Connecting to|Loading(?: the)? [^']+?)) '([^']+)' (?:because it )?violates the following Content Security Policy/i.exec(
          message,
        );
      if (cspBlocked?.[1]) {
        const blocked = resourceName(cspBlocked[1]);
        problems.push({
          kind: 'request',
          message: `blocked by offline CSP: ${blocked}`,
          missingPath: blocked,
        });
        return;
      }
      if (m.type() === 'error' && !/status of 404/.test(message)) {
        problems.push({ kind: 'console', message });
      }
    });
    film.page.on('requestfailed', (r) => {
      const why = r.failure()?.errorText ?? 'failed';
      if (why === 'net::ERR_ABORTED' && (r.resourceType() === 'media' || r.method() === 'HEAD'))
        return;
      if (why === 'net::ERR_BLOCKED_BY_CLIENT') return;
      problems.push({ kind: 'request', message: `${why} ${resourceName(r.url())}` });
    });
    film.page.on('response', (r) => {
      if (r.status() < 400 || r.url().endsWith('/favicon.ico')) return;
      let missingPath: string | undefined;
      if (r.status() === 404 && r.url().startsWith(origin + '/')) {
        try {
          missingPath = decodeURIComponent(new URL(r.url()).pathname.slice(1));
        } catch {
          /* ignore */
        }
      }
      problems.push({
        kind: 'request',
        message: `${r.status()} ${resourceName(r.url())}`,
        ...(missingPath !== undefined ? { missingPath } : {}),
      });
    });

    film.page.on('request', (r) => {
      const url = r.url();
      if (r.resourceType() === 'media' || /^(?:data|blob):/i.test(url)) return;
      film.loading.set(r, ++film.asked);
    });
    const loaded = (r: Request): void => {
      film.loading.delete(r);
    };
    film.page.on('requestfinished', loaded);
    film.page.on('requestfailed', loaded);

    if (offline) {
      await film.context.route('**/*', async (route) => {
        const url = route.request().url();
        if (isAllowedOfflineLoopbackUrl(url, origin)) {
          await route.continue();
          return;
        }
        film.externalRequests.add(url);
        problems.push({
          kind: 'request',
          message: `blocked non-local request: ${resourceName(url)}`,
          missingPath: resourceName(url),
        });
        await route.abort('blockedbyclient');
      });
    }

    const failed = (said = ''): string => {
      const req = [
        ...new Set(
          problems
            .filter((p) => p.kind === 'request')
            .map((p) => p.message.replace(`${origin}/`, '')),
        ),
      ].filter((m) => !said.includes(m.slice(m.indexOf(' ') + 1)));
      const err = problems
        .filter((p) => p.kind === 'error')
        .map((p) => p.message.replace(/^Error: /, ''))
        .filter((m) => !said.includes(m.split('\n')[0] ?? ''));
      return `${err.length ? `; the page threw: ${err.join(' | ')}` : ''}${req.length ? `; failed to load: ${req.join(', ')}` : ''}`;
    };

    for (let tries = 1; ; tries++) {
      problems.length = 0;
      try {
        await film.page.goto(new URL(entry, origin + '/').href, {
          waitUntil: 'load',
          timeout: Math.max(readyMs, 15_000),
        });
        try {
          await film.page.waitForFunction(
            () => {
              const w = globalThis as unknown as { film?: { frame?: unknown } };
              return Boolean(w.film && typeof w.film.frame === 'function');
            },
            null,
            { timeout: waitMs, polling: 50 },
          );
        } catch (e) {
          if (!(e instanceof Error && e.name === 'TimeoutError')) throw e;
          throw new FrameError(
            `window.film with a frame() function did not appear within ${waitMs / 1000} s${failed()}`,
            'SCENE_CONTRACT_MISSING',
          );
        }
        break;
      } catch (e) {
        if (
          tries === OPEN_TRIES ||
          !/net::ERR_NO_BUFFER_SPACE/.test(String((e as Error)?.message))
        ) {
          await film.context.close().catch(() => {});
          throw e;
        }
        await new Promise((r) => setTimeout(r, 500 * tries));
      }
    }

    film.meta = await whileMoving(
      film.page,
      film.page.evaluate(async (laidSize) => {
        const w = globalThis as unknown as {
          film: {
            ready?: (() => unknown) | Promise<unknown>;
            duration?: number;
            width?: number;
            height?: number;
          };
          document?: { fonts?: { ready?: Promise<unknown> } };
        };
        const a = w.film;
        await (typeof a.ready === 'function' ? a.ready() : a.ready);
        await w.document?.fonts?.ready;
        const sized = a.width != null || a.height != null;
        return {
          duration: typeof a.duration === 'number' ? a.duration : null,
          width: sized && typeof a.width === 'number' ? a.width : laidSize.width,
          height: sized && typeof a.height === 'number' ? a.height : laidSize.height,
          sized,
        };
      }, laid),
      readyMs,
      `film.ready did not finish within ${readyMs / 1000} s`,
    ).catch(async (e: unknown) => {
      const late = e instanceof FrameError ? await stuck(film.page) : '';
      await film.context.close().catch(() => {});
      const rawMessage = e instanceof Error ? e.message : String(e);
      const message =
        e instanceof FrameError
          ? `${entry}: ${rawMessage}${late}${failed(rawMessage)}`
          : `film.ready failed: ${
              rawMessage
                .replace(/^page\.evaluate: /, '')
                .split('\n')[0]
                ?.replace(/^Error: /, '') ?? rawMessage
            }${failed(rawMessage)}`;
      const error = new FrameError(message, e instanceof FrameError ? e.code : 'SCENE_READY_ERROR');
      error.missingFiles = problems.flatMap((p) => (p.missingPath ? [p.missingPath] : []));
      throw error;
    });

    const width = film.meta.width > 0 ? film.meta.width : laid.width;
    const height = film.meta.height > 0 ? film.meta.height : laid.height;
    await film.page.setViewportSize({ width, height });
    film.cdp = await film.context.newCDPSession(film.page);
    await film.cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: scale,
      mobile: false,
      screenWidth: width,
      screenHeight: height,
    });
    if (transparent || black) {
      await film.cdp.send('Emulation.setDefaultBackgroundColorOverride', {
        color: { r: 0, g: 0, b: 0, a: transparent ? 0 : 1 },
      });
    }
    return film;
  }

  /**
   * Executes one deterministic frame pass:
   * 1. `restore()` prior frame's DOM overrides (unless `window.film.frameReadsOverrides === true`),
   * 2. `filmHost.time(t, sample)` -> `await window.film.frame(t, mode)` -> `filmHost.settle(t)`,
   * 3. `override(state, domOverrides)` and reports `orphanedOverrideSelectors`.
   */
  async drawOnce(
    t: number,
    {
      timeoutMs = 8_000,
      sample = 0,
      samples = 1,
      mode = 'render',
      domOverrides,
    }: FilmPageSeekOptions = {},
  ): Promise<FilmPageSeekResult> {
    const frameLabel = `frame(${Number(t.toFixed(3))}${samples > 1 ? `, sample ${sample} of ${samples}` : ''})`;
    const describe = (message: string): string => {
      const why =
        String(message)
          .replace(/^page\.evaluate: /, '')
          .split('\n')[0]
          ?.replace(/^Error: /, '') ?? String(message);
      const failed = [
        ...new Set(
          this.problems
            .filter((p) => p.kind === 'request')
            .map((p) => p.message.replace(`${this.origin}/`, '')),
        ),
      ].filter((m) => !/^net::ERR_ABORTED /.test(m) && !why.includes(m.slice(m.indexOf(' ') + 1)));
      return `${frameLabel} threw: ${why}${failed.length ? ` (failed to load: ${failed.join(', ')})` : ''}`;
    };

    const drawn = this.page
      .evaluate(
        async ([timeSec, sampleIdx, frameMode, overrides]) => {
          const w = globalThis as unknown as {
            film?: {
              frame?: (t: number, mode?: string) => unknown;
              frameReadsOverrides?: boolean;
            };
            filmHost?: {
              time?: (t: number, sample?: number) => void;
              settle?: (t: number) => void;
              now?: () => number;
            };
            __joyOverrides?: {
              restoreAll: () => void;
              applyDomOverrides: (list: readonly HtmlSceneDomOverrideV1[] | undefined) => string[];
            };
            __joyCspBlocked?: string[];
            document?: { fonts?: { status?: string } };
            performance: {
              now: () => number;
              getEntriesByType?: (
                type: string,
              ) => Array<{ startTime: number; responseEnd: number; initiatorType?: string }>;
            };
            requestAnimationFrame: (cb: () => void) => number;
          };

          if (!w.film || typeof w.film.frame !== 'function') {
            throw new Error('window.film.frame is gone (the page reloaded or replaced it)');
          }

          if (w.film.frameReadsOverrides !== true) {
            w.__joyOverrides?.restoreAll();
          }

          w.filmHost?.time?.(timeSec, sampleIdx);
          const realNow = (): number =>
            (w.filmHost?.now ?? w.performance.now.bind(w.performance))();
          const startedAt = realNow();
          try {
            await w.film.frame(timeSec, frameMode);
          } catch (error) {
            return {
              frameError: String((error as Error)?.message ?? error),
              orphaned: [] as string[],
              cspBlocked: Array.isArray(w.__joyCspBlocked)
                ? [...w.__joyCspBlocked]
                : ([] as string[]),
              asked: false,
              late: false,
              lateFile: false,
            };
          }
          const endedAt = realNow();
          const asked = w.document?.fonts?.status === 'loading';
          w.filmHost?.settle?.(timeSec);

          const orphaned =
            overrides && overrides.length > 0
              ? (w.__joyOverrides?.applyDomOverrides(overrides) ?? [])
              : [];

          await new Promise<void>((r) =>
            w.requestAnimationFrame(() => w.requestAnimationFrame(() => r())),
          );

          const entries = w.performance.getEntriesByType?.('resource') ?? [];
          const lateEntries = entries.filter(
            (entry) => entry.startTime >= startedAt && entry.responseEnd > endedAt,
          );
          return {
            frameError: null as string | null,
            orphaned,
            cspBlocked: Array.isArray(w.__joyCspBlocked)
              ? [...w.__joyCspBlocked]
              : ([] as string[]),
            asked,
            late: lateEntries.length > 0,
            lateFile: lateEntries.some((entry) => entry.initiatorType !== 'css'),
          };
        },
        [t, sample, mode, domOverrides ?? null] as const,
      )
      .catch((e: unknown) => {
        throw new FrameError(describe(e instanceof Error ? e.message : String(e)));
      });

    const why = `${frameLabel} did not finish within ${timeoutMs / 1000} s`;
    const stopped = `${why} of its last filmHost.progress()`;
    const result = await whileMoving(this.page, drawn, timeoutMs, why, {
      progress: drawingProgress,
      stopped,
    }).catch(async (e: unknown) => {
      if (e instanceof FrameError && (e.message === why || e.message === stopped)) {
        throw new FrameError(`${e.message}${await stuck(this.page)}`, 'SCENE_FRAME_TIMEOUT');
      }
      throw e;
    });

    if (typeof result.frameError === 'string') {
      throw new PageFrameError(describe(result.frameError));
    }
    for (const uri of result.cspBlocked) {
      let clean = uri;
      try {
        const parsed = new URL(uri);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          clean = parsed.origin + parsed.pathname;
        }
      } catch {
        /* keep raw blockedURI */
      }
      if (!this.problems.some((p) => p.kind === 'request' && p.missingPath === clean)) {
        this.problems.push({
          kind: 'request',
          message: `blocked by offline CSP: ${clean}`,
          missingPath: clean,
        });
      }
    }
    this.lastOrphanedSelectors = [...result.orphaned];
    return {
      orphanedOverrideSelectors: this.lastOrphanedSelectors,
      asked: result.asked,
      late: result.late,
      lateFile: result.lateFile,
    };
  }

  async seek(t: number, options: FilmPageSeekOptions = {}): Promise<FilmPageSeekResult> {
    for (let round = 0; ; round++) {
      const before = this.asked;
      const result = await this.drawOnce(t, options);
      const onItsWay = [...this.loading.entries()].filter(([, ordinal]) => ordinal > before);
      if (round >= 1 || !(result.asked || result.late || onItsWay.length > 0)) {
        return result;
      }
      if (round === 0) {
        this.redrawn.push({
          t,
          font: result.asked,
          file: result.lateFile || onItsWay.some(([r]) => r.resourceType() !== 'font'),
        });
      }
      if (!(await this.settle(before))) return result;
    }
  }

  async settle(since = 0): Promise<boolean> {
    const until = Date.now() + SETTLE_MS;
    for (;;) {
      const fonts = await this.page
        .evaluate(() => {
          const w = globalThis as unknown as { document?: { fonts?: { status?: string } } };
          return w.document?.fonts?.status === 'loading';
        })
        .catch(() => false);
      const pending = [...this.loading.values()].some((ordinal) => ordinal > since);
      if (!fonts && !pending) return true;
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
    }
  }

  async capture({
    format = 'png',
    quality,
    width,
  }: {
    readonly format?: 'png' | 'jpeg' | 'webp' | undefined;
    readonly quality?: number | undefined;
    readonly width?: number | undefined;
  } = {}): Promise<Buffer> {
    const clip = {
      x: 0,
      y: 0,
      width: this.meta.width,
      height: this.meta.height,
      scale: width && width > 0 ? width / (this.meta.width * this.scale) : 1,
    };
    const nextPicture = (): Promise<void> =>
      inTime(
        this.page.evaluate(
          () =>
            new Promise<void>((r) => {
              const raf = (
                globalThis as unknown as { requestAnimationFrame: (cb: () => void) => number }
              ).requestAnimationFrame;
              raf(() => raf(() => r()));
            }),
        ),
        CAPTURE_MS,
        `the picture did not come within ${CAPTURE_MS / 1000} s`,
      );

    for (let tries = 1; ; tries++) {
      try {
        const { data } = await inTime(
          this.cdp.send('Page.captureScreenshot', {
            format,
            ...(quality !== undefined ? { quality } : {}),
            clip,
            fromSurface: true,
            optimizeForSpeed: true,
          }),
          CAPTURE_MS,
          `the picture did not come within ${CAPTURE_MS / 1000} s`,
        );
        if ((process.platform === 'darwin' || process.platform === 'win32') && data === '') {
          throw new Error('Unable to capture screenshot: Chromium returned an empty picture');
        }
        return Buffer.from(data, 'base64');
      } catch (e) {
        if (
          tries >= CAPTURE_TRIES ||
          !/Unable to capture screenshot/i.test(e instanceof Error ? e.message : '')
        ) {
          throw e;
        }
        await nextPicture();
      }
    }
  }

  async ground(clear: boolean): Promise<void> {
    await this.cdp.send('Emulation.setDefaultBackgroundColorOverride', {
      color: { r: 0, g: 0, b: 0, a: clear ? 0 : 1 },
    });
  }

  async glContextCount(): Promise<number> {
    return this.page
      .evaluate(() => {
        const w = globalThis as unknown as { filmHost?: { gl?: number } };
        return typeof w.filmHost?.gl === 'number' ? w.filmHost.gl : 0;
      })
      .catch(() => 0);
  }

  collectDiagnostics(): {
    readonly consoleErrors: readonly string[];
    readonly missingAssets: readonly string[];
    readonly orphanedOverrideSelectors: readonly string[];
  } {
    const consoleErrors = [
      ...new Set(
        this.problems
          .filter((p) => p.kind === 'error' || p.kind === 'console')
          .map((p) => p.message),
      ),
    ];
    const missingAssets = [
      ...new Set(
        this.problems.filter((p) => p.kind === 'request').map((p) => p.missingPath ?? p.message),
      ),
    ];
    return {
      consoleErrors,
      missingAssets,
      orphanedOverrideSelectors: [...this.lastOrphanedSelectors],
    };
  }

  async close(): Promise<void> {
    await this.context.close();
  }
}
