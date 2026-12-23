import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { rational } from '@joy-media/project-schema';
import {
  buildChromiumCaptureArgs,
  captureDocument,
  createChromiumSceneDriver,
  findChromiumExecutable,
} from './chromium-driver.js';
import { captureSceneSurface } from './headless.js';
import { createSandboxedReactScene } from './runtime.js';

describe('buildChromiumCaptureArgs', () => {
  const baseRequest = {
    markup: '<div></div>',
    width: 1080,
    height: 1920,
    transparent: true,
    timeUs: 1_000_000,
    frameRate: rational(30, 1),
    locale: 'en',
    seed: 'joy.firstparty.spotlight-quote@1.0.0',
  };
  const paths = {
    profileDirectory: join('/tmp', 'joy-scene-capture-1', 'chrome-profile'),
    documentPath: join('/tmp', 'joy-scene-capture-1', 'scene.html'),
    screenshotPath: join('/tmp', 'joy-scene-capture-1', 'scene.png'),
  };

  it('includes the deterministic compositor barrier, isolated profile, offline restrictions, and transparent background', () => {
    const args = buildChromiumCaptureArgs(baseRequest, paths);
    expect(args).toContain('--headless=new');
    expect(args).toContain('--disable-gpu');
    expect(args).toContain('--run-all-compositor-stages-before-draw');
    expect(args).toContain(`--user-data-dir=${paths.profileDirectory}`);
    expect(args).toContain('--host-resolver-rules=MAP * 0.0.0.0, EXCLUDE localhost');
    expect(args).toContain('--disable-background-networking');
    expect(args).toContain('--force-device-scale-factor=1');
    expect(args).toContain('--default-background-color=00000000');
    expect(args).toContain('--window-size=1080,1920');
    expect(args).toContain(`--screenshot=${paths.screenshotPath}`);
    expect(args[args.length - 1]).toBe(pathToFileURL(paths.documentPath).href);
  });

  it('sets an opaque black default background when transparent is false', () => {
    const args = buildChromiumCaptureArgs({ ...baseRequest, transparent: false }, paths);
    expect(args).toContain('--run-all-compositor-stages-before-draw');
    expect(args).toContain('--default-background-color=000000ff');
  });
});

describe('captureDocument', () => {
  const baseRequest = {
    markup: '<div>Roll 04 · 35mm — یادداشت‌های سفر</div>',
    width: 1080,
    height: 1920,
    transparent: true,
    timeUs: 1_000_000,
    frameRate: rational(30, 1),
    locale: 'en',
    seed: 'joy.firstparty.photo-stack@1.0.0',
  };

  it('declares UTF-8 immediately inside head within the first 1024 bytes while preserving CSP and markup', () => {
    const doc = captureDocument(baseRequest);
    const prefix = '<!doctype html><html><head><meta charset="utf-8">';
    expect(doc.startsWith(prefix)).toBe(true);
    expect(Buffer.byteLength(prefix, 'utf8')).toBeLessThanOrEqual(1024);
    expect(doc).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; font-src data: blob:; style-src 'unsafe-inline'; script-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'">`,
    );
    expect(doc).toContain('width:1080px;height:1920px;overflow:hidden;background:transparent;');
    expect(doc).toContain('<div id="joy-scene-root">' + baseRequest.markup + '</div>');
    expect(captureDocument({ ...baseRequest, transparent: false })).toContain('background:#000;');
  });
});

const chromiumAvailable = findChromiumExecutable() !== undefined;
// A cold headless Chrome can take well over the driver's 15 s default on a shared CI runner.
const CHROMIUM_TIMEOUT_MS = 90_000;
// The driver's spawn is synchronous, so under load a single capture can stall the test worker (defect 229). One
// retry covers that stall; a capture that keeps failing still fails the run.

describe.runIf(chromiumAvailable)('Chromium scene capture driver', () => {
  it(
    'captures deterministic, alpha-aware RGBA pixels from the real browser',
    () => {
      const driver = createChromiumSceneDriver({ timeoutMs: CHROMIUM_TIMEOUT_MS });
      const request = {
        markup: '<div style="width:100%;height:100%;background:rgb(3,4,5)"></div>',
        width: 6,
        height: 4,
        transparent: true,
        timeUs: 0,
        frameRate: rational(30, 1),
        locale: 'en',
        seed: 'fixed',
      };
      const first = driver.capture(request);
      const second = driver.capture(request);
      expect(first.rgba).toHaveLength(6 * 4 * 4);
      expect([...first.rgba.subarray(0, 4)]).toEqual([3, 4, 5, 255]);
      expect(first.rgba).toEqual(second.rgba);
    },
    { timeout: 2 * CHROMIUM_TIMEOUT_MS + 30_000, retry: 1 },
  );

  it(
    'applies scene variable edits in the headless browser render',
    () => {
      const scene = createSandboxedReactScene(
        {
          formatVersion: 1,
          id: 'browser-variable-scene',
          version: '1.0.0',
          runtime: 'joy-html-scene-1',
          viewport: { width: 4, height: 4 },
          transparent: true,
          durationUs: 1_000_000,
          permissions: { network: [], storage: 'none' },
          determinism: { seededRandom: true, wallClock: false },
        },
        `globalThis.__joyScene = (ctx) => React.createElement('div', {
        style: { width: '100%', height: '100%', background: ctx.variables.color }
      });`,
      );
      const driver = createChromiumSceneDriver({ timeoutMs: CHROMIUM_TIMEOUT_MS });
      const request = {
        timeUs: 0,
        frameRate: rational(30, 1),
        seed: 'fixed',
        locale: 'en',
      };
      const amber = captureSceneSurface(scene, driver, {
        ...request,
        variables: { color: '#e9b949' },
      });
      const violet = captureSceneSurface(scene, driver, {
        ...request,
        variables: { color: '#5138ee' },
      });
      expect(amber.sha256).not.toBe(violet.sha256);
      expect([...amber.rgba.subarray(0, 3)]).toEqual([233, 185, 73]);
      expect([...violet.rgba.subarray(0, 3)]).toEqual([81, 56, 238]);
    },
    { timeout: 2 * CHROMIUM_TIMEOUT_MS + 30_000, retry: 1 },
  );

  it(
    'renders raw UTF-8 middle dot and mixed Persian/English ZWNJ text identically to ASCII numeric character references',
    () => {
      const toAsciiNumericRefs = (text: string): string =>
        Array.from(text, (ch) => {
          const cp = ch.codePointAt(0)!;
          return cp > 0x7f ? `&#${cp};` : ch;
        }).join('');
      const wrap = (text: string): string =>
        `<div style="width:100%;height:100%;background:#111;color:#fff;font-family:sans-serif;font-size:28px;line-height:40px;padding:16px;box-sizing:border-box">${text}</div>`;
      const driver = createChromiumSceneDriver({ timeoutMs: CHROMIUM_TIMEOUT_MS });
      const base = {
        // Keep viewport >= 640x200 so Linux Chrome --headless=new does not clip
        // the text band out of frame below the minimum browser window height.
        width: 640,
        height: 200,
        transparent: false,
        timeUs: 0,
        frameRate: rational(30, 1),
        locale: 'en',
        seed: 'utf8-parity',
      };

      const dotSample = 'Roll 04 · 35mm';
      const dotNumeric = toAsciiNumericRefs(dotSample);
      const dotMojibake = 'Roll 04 &#194;&#183; 35mm';
      expect(Array.from(dotNumeric).every((ch) => ch.codePointAt(0)! <= 0x7f)).toBe(true);
      const dotRaw = driver.capture({ ...base, markup: wrap(dotSample) });
      const dotRef = driver.capture({ ...base, markup: wrap(dotNumeric) });
      const dotBad = driver.capture({ ...base, markup: wrap(dotMojibake) });
      expect(dotRaw.rgba).toEqual(dotRef.rgba);
      expect(dotRaw.rgba).not.toEqual(dotBad.rgba);

      const mixedSample = 'یادداشت\u200cهای سفر · ۱۴۰۵ — Clip 04';
      const mixedNumeric = toAsciiNumericRefs(mixedSample);
      expect(Array.from(mixedNumeric).every((ch) => ch.codePointAt(0)! <= 0x7f)).toBe(true);
      const mixedRaw = driver.capture({ ...base, markup: wrap(mixedSample) });
      const mixedRef = driver.capture({ ...base, markup: wrap(mixedNumeric) });
      expect(mixedRaw.rgba).toEqual(mixedRef.rgba);
    },
    { timeout: 5 * CHROMIUM_TIMEOUT_MS + 30_000 },
  );
});
