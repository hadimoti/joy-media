/* global document, WebGLRenderingContext, WebGL2RenderingContext, HTMLCanvasElement */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { fileHash } from './fixtures.mjs';

const [origin, output] = process.argv.slice(2);
if (!origin || !output)
  throw Error('Usage: node measure-clamped-surface.mjs <loopback Vite origin> <output.json>');
const url = new URL(origin);
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.protocol, 'http:');
assert.equal(url.origin, origin);
const root = resolve(import.meta.dirname, '../../..');
const file = resolve(root, 'packages/renderer-pixi/src/browser.ts');
const entry = `/@fs/${file.replaceAll('\\', '/')}`;
const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', (route) => {
    const request = new URL(route.request().url());
    if (request.origin !== origin) return route.abort();
    if (request.pathname === '/local-clamped-surface') {
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><title>Local clamped renderer sample</title>',
      });
    }
    return route.continue();
  });
  const trials = [];
  for (let index = 0; index < 3; index += 1) {
    const page = await context.newPage();
    await page.goto(`${origin}/local-clamped-surface`);
    trials.push(
      await page.evaluate(async (entry) => {
        const { createBrowserPixiRenderer } = await import(entry);
        const host = document.createElement('div');
        document.body.append(host);
        const contextPrototype = WebGL2RenderingContext.prototype;
        const gpu = document.createElement('canvas').getContext('webgl2');
        const debugRenderer = gpu?.getExtension('WEBGL_debug_renderer_info');
        const gpuRenderer = gpu?.getParameter(
          debugRenderer?.UNMASKED_RENDERER_WEBGL ?? gpu.RENDERER,
        );
        gpu?.getExtension('WEBGL_lose_context')?.loseContext();
        const maximumReportedSide = 2048;
        let watchedCanvas;
        const restore = [];
        for (const prototype of [WebGLRenderingContext.prototype, contextPrototype]) {
          for (const key of ['drawingBufferWidth', 'drawingBufferHeight']) {
            const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
            if (!descriptor?.get) continue;
            Object.defineProperty(prototype, key, {
              ...descriptor,
              get() {
                const observed = descriptor.get.call(this);
                return this.canvas === watchedCanvas
                  ? Math.min(observed, maximumReportedSide)
                  : observed;
              },
            });
            restore.push(() => Object.defineProperty(prototype, key, descriptor));
          }
        }
        let backingWrites = 0;
        for (const key of ['width', 'height']) {
          const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, key);
          Object.defineProperty(HTMLCanvasElement.prototype, key, {
            ...descriptor,
            set(value) {
              if (this === watchedCanvas) backingWrites += 1;
              descriptor.set.call(this, value);
            },
          });
          restore.push(() => Object.defineProperty(HTMLCanvasElement.prototype, key, descriptor));
        }
        let renderer;
        try {
          renderer = await createBrowserPixiRenderer({ parent: host });
          watchedCanvas = renderer.canvas;
          const frame = {
            version: 1,
            compositionId: 'v116-clamped-fixture',
            timeUs: 0,
            viewport: { width: 1920, height: 1080, dpr: 1 },
            background: { r: 43, g: 96, b: 154, a: 255 },
            nodes: [],
          };
          renderer.render(frame);
          renderer.setPixelScale(3);
          const before = backingWrites;
          const start = performance.now();
          for (let index = 1; index <= 8; index += 1)
            renderer.render({ ...frame, timeUs: index * 40_000 });
          const elapsedMs = performance.now() - start;
          const sample = renderer.readPixels(64, 36);
          return {
            gpuRenderer,
            maximumReportedSide,
            frames: 8,
            backingWrites: backingWrites - before,
            elapsedMs,
            width: renderer.canvas.width,
            height: renderer.canvas.height,
            resolution: renderer.resolution,
            rgba: sample ? [...sample.data.subarray(0, 4)] : null,
          };
        } finally {
          renderer?.destroy();
          restore.reverse().forEach((fn) => fn());
        }
      }, entry),
    );
    await page.close();
  }
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  writeFileSync(
    output,
    `${JSON.stringify({ sha, browserSourceSha256: fileHash(file), renderer: 'headless Chromium / SwiftShader', simulatedLimit: true, trials }, null, 2)}\n`,
  );
  console.log(trials);
} finally {
  await browser.close();
}
