/* global OffscreenCanvas */
import {
  Container,
  DOMAdapter,
  Graphics,
  RendererType,
  WebGLRenderer,
  WebWorkerAdapter,
} from '../../../packages/renderer-pixi/node_modules/pixi.js/lib/index.mjs';
import { createBrowserPixiRenderer } from '../../../packages/renderer-pixi/src/browser.ts';
import { createGlTransitionFilter } from '../../../packages/renderer-pixi/src/gl-transition-filter.ts';

DOMAdapter.set(WebWorkerAdapter);
const results = {};
const probe = async (label, action) => {
  const start = performance.now();
  globalThis.postMessage({ progress: label });
  let timeout;
  try {
    const value = await Promise.race([
      action(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Probe operation timed out')), 2000);
      }),
    ]);
    results[label] = { ok: true, elapsedMs: performance.now() - start, value };
  } catch (error) {
    results[label] = {
      ok: false,
      elapsedMs: performance.now() - start,
      error: error?.stack ?? String(error),
    };
  } finally {
    clearTimeout(timeout);
  }
};

async function run() {
  await probe('direct-worker-webgl', async () => {
    const renderer = new WebGLRenderer();
    const canvas = new OffscreenCanvas(64, 64);
    const container = new Container();
    const shape = new Graphics().rect(0, 0, 64, 64).fill(0xff0000);
    container.addChild(shape);
    await renderer.init({ canvas, width: 64, height: 64, preserveDrawingBuffer: true });
    try {
      renderer.render({ container });
      const copy = new OffscreenCanvas(1, 1).getContext('2d');
      copy.drawImage(canvas, 20, 20, 1, 1, 0, 0, 1, 1);
      const rgba = [...copy.getImageData(0, 0, 1, 1).data];
      if (rgba.join(',') !== '255,0,0,255') throw new Error(`Unexpected rendered pixel ${rgba}`);
      return { type: renderer.type, rgba };
    } finally {
      container.destroy({ children: true });
      renderer.destroy();
    }
  });

  await probe('transition-backend-capability', () => {
    const transition = createGlTransitionFilter('gl:Directional');
    if (transition === undefined) throw new Error('Production transition shader is missing');
    try {
      const types = transition.filter.compatibleRenderers;
      return {
        webgl: Boolean(types & RendererType.WEBGL),
        webgpu: Boolean(types & RendererType.WEBGPU),
        canvas: Boolean(types & RendererType.CANVAS),
      };
    } finally {
      transition.destroy();
    }
  });

  const frame = {
    version: 1,
    compositionId: 'probe',
    timeUs: 0,
    viewport: { width: 64, height: 64, dpr: 1 },
    background: { r: 0, g: 0, b: 0, a: 255 },
    nodes: [],
  };
  let renderer;
  await probe('initialize', async () => {
    renderer = await createBrowserPixiRenderer({ width: 64, height: 64 });
    return renderer.canvas instanceof OffscreenCanvas;
  });
  if (renderer !== undefined) {
    await probe('draw-frame', () => renderer.render(frame));
    await probe('read-pixels', () => renderer.readPixels(64, 64)?.data?.byteLength ?? 0);
    await probe('video-texture', () => {
      const node = {
        id: 'media-probe',
        kind: 'video-frame',
        zIndex: 0,
        opacity: 1,
        transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
        width: 2,
        height: 2,
        sourceTimeUs: 0,
        color: { r: 0, g: 0, b: 0, a: 0 },
      };
      const bitmap = { width: 2, height: 2, data: new Uint8ClampedArray(16).fill(255) };
      return renderer.render({ ...frame, nodes: [node] }, new Map([[node.id, bitmap]]));
    });
    await probe('interactive-view', () => {
      renderer.setView({ zoom: 2, panX: 0, panY: 0 }, { width: 128, height: 96 }, 1.75);
      return { width: renderer.canvas.width, height: renderer.canvas.height };
    });
    await probe('close', () => renderer.destroy());
  }
  globalThis.postMessage(results);
}

// Finish module evaluation before Pixi loads extensions that share this chunk.
void run();
