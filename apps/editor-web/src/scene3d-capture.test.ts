// @vitest-environment jsdom
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureAuthored3DFrame,
  resolveAuthored3DCaptureSize,
} from './scene3d-capture.js';

interface RecordedRender {
  readonly target: THREE.WebGLRenderTarget | null;
  readonly aspect: number;
  readonly helpersVisible: readonly boolean[];
}

function createFakeRenderer(options: {
  readonly contextLost?: () => boolean;
  readonly maxTextureSize?: number;
  readonly throwOnRender?: boolean;
  readonly fillRgba?: readonly [number, number, number, number];
} = {}) {
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  let clearAlpha = 1;
  const clearColor = new THREE.Color(0x151515);
  const renders: RecordedRender[] = [];
  const disposedTargets: THREE.WebGLRenderTarget[] = [];

  const renderer = {
    domElement: document.createElement('canvas'),
    capabilities: { maxTextureSize: options.maxTextureSize ?? 4096 },
    getContext: () => ({
      isContextLost: () => options.contextLost?.() ?? false,
    }),
    getRenderTarget: () => currentTarget,
    setRenderTarget: (target: THREE.WebGLRenderTarget | null) => {
      currentTarget = target;
      if (target !== null) {
        const origDispose = target.dispose.bind(target);
        target.dispose = () => {
          disposedTargets.push(target);
          origDispose();
        };
      }
    },
    getClearColor: (out: THREE.Color) => out.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: (color: THREE.ColorRepresentation, alpha?: number) => {
      clearColor.set(color);
      if (alpha !== undefined) clearAlpha = alpha;
    },
    setClearAlpha: (alpha: number) => {
      clearAlpha = alpha;
    },
    clear: vi.fn(),
    render: vi.fn((scene: THREE.Scene, camera: THREE.Camera) => {
      if (options.throwOnRender && currentTarget !== null) {
        throw new Error('Simulated GPU render error');
      }
      const aspect =
        camera instanceof THREE.PerspectiveCamera
          ? camera.aspect
          : camera instanceof THREE.OrthographicCamera
            ? (camera.right - camera.left) / (camera.top - camera.bottom)
            : 0;
      renders.push({
        target: currentTarget,
        aspect,
        helpersVisible: scene.children
          .filter((c) => c instanceof THREE.GridHelper)
          .map((c) => c.visible),
      });
    }),
    readRenderTargetPixels: vi.fn(
      (
        _rt: THREE.WebGLRenderTarget,
        _x: number,
        _y: number,
        width: number,
        height: number,
        buffer: Uint8Array,
      ) => {
        const [r, g, b, a] = options.fillRgba ?? [200, 120, 40, 0];
        for (let i = 0; i < width * height * 4; i += 4) {
          buffer[i] = r;
          buffer[i + 1] = g;
          buffer[i + 2] = b;
          buffer[i + 3] = a;
        }
      },
    ),
  };

  return {
    renderer: renderer as unknown as THREE.WebGLRenderer,
    renders,
    disposedTargets,
    getCurrentTarget: () => currentTarget,
    getClearAlpha: () => clearAlpha,
  };
}

function stubCanvas2DAndToBlob(onToBlob?: (canvas: HTMLCanvasElement, cb: BlobCallback) => void) {
  const putImageData = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((type: string) => {
    if (type !== '2d') return null;
    return {
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      putImageData,
    } as unknown as CanvasRenderingContext2D;
  }) as unknown as typeof HTMLCanvasElement.prototype.getContext);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
    this: HTMLCanvasElement,
    callback: BlobCallback,
  ) {
    if (onToBlob) onToBlob(this, callback);
    else callback(new Blob([`png:${this.width}x${this.height}`], { type: 'image/png' }));
  });
  return { putImageData };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('scene3d-capture (3C-04)', () => {
  it('resolves bounded authored output dimensions preserving aspect ratio independently of viewer size/DPR', () => {
    expect(resolveAuthored3DCaptureSize({ width: 1080, height: 1920 })).toEqual({
      width: 1080,
      height: 1920,
      aspect: 1080 / 1920,
      bounded: false,
    });
    const bounded = resolveAuthored3DCaptureSize({ width: 7680, height: 4320 }, 4096);
    expect(bounded.width).toBe(4096);
    expect(bounded.height).toBe(2304);
    expect(bounded.aspect).toBeCloseTo(16 / 9, 5);
    expect(bounded.bounded).toBe(true);
  });

  it('produces identical authored framing and raster size across different dock widths, display scales, and camera projections', async () => {
    stubCanvas2DAndToBlob();
    const scene = new THREE.Scene();
    const grid = new THREE.GridHelper(10, 10);
    scene.add(grid);

    // Narrow dock perspective camera (aspect 0.6) vs wide dock perspective camera (aspect 2.4)
    const narrowCamera = new THREE.PerspectiveCamera(50, 0.6, 0.1, 100);
    const wideCamera = new THREE.PerspectiveCamera(50, 2.4, 0.1, 100);
    const orthoCamera = new THREE.OrthographicCamera(-1.5, 1.5, 2.5, -2.5, 0.1, 100);

    const authoredSize = { width: 1080, height: 1920 }; // 9:16 portrait project
    const expectedAspect = 1080 / 1920;

    for (const camera of [narrowCamera, wideCamera, orthoCamera]) {
      const fake = createFakeRenderer();
      const result = await captureAuthored3DFrame({
        renderer: fake.renderer,
        scene,
        camera,
        editorHelpers: [grid],
        outputSize: authoredSize,
      });

      expect(result.usedOffscreenTarget).toBe(true);
      expect(result.width).toBe(1080);
      expect(result.height).toBe(1920);
      expect(result.aspect).toBeCloseTo(expectedAspect, 6);

      // Offscreen render used exact authored aspect with grid hidden.
      const offscreenPass = fake.renders[0]!;
      expect(offscreenPass.target).not.toBeNull();
      expect(offscreenPass.aspect).toBeCloseTo(expectedAspect, 6);
      expect(offscreenPass.helpersVisible).toEqual([false]);

      // Live viewer restored immediately with original aspect, null render target, visible grid, and disposed RT.
      expect(fake.getCurrentTarget()).toBeNull();
      expect(fake.disposedTargets).toHaveLength(1);
      expect(grid.visible).toBe(true);
      expect(fake.getClearAlpha()).toBe(1);
    }

    // Verify original viewer camera projections were completely restored.
    expect(narrowCamera.aspect).toBeCloseTo(0.6, 6);
    expect(wideCamera.aspect).toBeCloseTo(2.4, 6);
    expect(orthoCamera.left).toBeCloseTo(-1.5, 6);
    expect(orthoCamera.right).toBeCloseTo(1.5, 6);
  });

  it('restores camera, viewport, render target, and helpers even when offscreen render throws', async () => {
    stubCanvas2DAndToBlob();
    const scene = new THREE.Scene();
    const grid = new THREE.GridHelper(10, 10);
    scene.add(grid);
    const camera = new THREE.PerspectiveCamera(50, 1.33, 0.1, 100);
    const fake = createFakeRenderer({ throwOnRender: true });

    await expect(
      captureAuthored3DFrame({
        renderer: fake.renderer,
        scene,
        camera,
        editorHelpers: [grid],
        outputSize: { width: 1920, height: 1080 },
      }),
    ).rejects.toThrow(/Simulated GPU render error/);

    expect(camera.aspect).toBeCloseTo(1.33, 6);
    expect(grid.visible).toBe(true);
    expect(fake.getCurrentTarget()).toBeNull();
    expect(fake.disposedTargets).toHaveLength(1);
    expect(fake.getClearAlpha()).toBe(1);
  });

  it('rejects stale completion when draft/project changes or WebGL context is lost mid-encode', async () => {
    let completeBlob: BlobCallback | undefined;
    stubCanvas2DAndToBlob((_canvas, cb) => {
      completeBlob = cb;
    });

    const scene = new THREE.Scene();
    const grid = new THREE.GridHelper(10, 10);
    scene.add(grid);
    const camera = new THREE.PerspectiveCamera(50, 1.5, 0.1, 100);

    // Case 1: Draft/project switches while PNG encoding is still in flight.
    let current = true;
    const fakeDraft = createFakeRenderer();
    const draftPromise = captureAuthored3DFrame({
      renderer: fakeDraft.renderer,
      scene,
      camera,
      editorHelpers: [grid],
      outputSize: { width: 1280, height: 720 },
      isCaptureCurrent: () => current,
    });
    current = false;
    completeBlob!(new Blob(['stale-png'], { type: 'image/png' }));
    await expect(draftPromise).rejects.toThrow(/project changed/i);

    // Case 2: WebGL context lost mid-encode must never publish a blank image.
    let contextLost = false;
    const fakeLost = createFakeRenderer({ contextLost: () => contextLost });
    const lostPromise = captureAuthored3DFrame({
      renderer: fakeLost.renderer,
      scene,
      camera,
      editorHelpers: [grid],
      outputSize: { width: 1280, height: 720 },
      isCaptureCurrent: () => true,
    });
    contextLost = true;
    completeBlob!(new Blob(['blank-png'], { type: 'image/png' }));
    await expect(lostPromise).rejects.toThrow(/WebGL context was lost/i);
  });
});
