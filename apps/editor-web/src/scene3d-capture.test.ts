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
  readonly background: THREE.Color | THREE.Texture | THREE.CubeTexture | null;
  readonly clearAlpha: number;
  readonly pixelRatio: number;
  readonly viewport: readonly [number, number, number, number];
  readonly scissorTest: boolean;
}

function createFakeRenderer(options: {
  readonly contextLost?: () => boolean;
  readonly maxTextureSize?: number;
  readonly throwOnRender?: boolean;
  readonly fillRgba?: readonly [number, number, number, number];
  readonly initialPixelRatio?: number;
  readonly initialViewport?: readonly [number, number, number, number];
  readonly initialScissorTest?: boolean;
} = {}) {
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  let clearAlpha = 1;
  let pixelRatio = options.initialPixelRatio ?? 2;
  let scissorTest = options.initialScissorTest ?? true;
  const viewport = new THREE.Vector4(...(options.initialViewport ?? [10, 20, 480, 320]));
  const scissor = new THREE.Vector4(10, 20, 480, 320);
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
    getViewport: (out: THREE.Vector4) => out.copy(viewport),
    setViewport: (
      x: number | THREE.Vector4,
      y?: number,
      width?: number,
      height?: number,
    ) => {
      if (x instanceof THREE.Vector4) viewport.copy(x);
      else viewport.set(x, y ?? 0, width ?? 0, height ?? 0);
    },
    getScissor: (out: THREE.Vector4) => out.copy(scissor),
    setScissor: (
      x: number | THREE.Vector4,
      y?: number,
      width?: number,
      height?: number,
    ) => {
      if (x instanceof THREE.Vector4) scissor.copy(x);
      else scissor.set(x, y ?? 0, width ?? 0, height ?? 0);
    },
    getScissorTest: () => scissorTest,
    setScissorTest: (enable: boolean) => {
      scissorTest = enable;
    },
    getPixelRatio: () => pixelRatio,
    setPixelRatio: (ratio: number) => {
      pixelRatio = ratio;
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
        background: scene.background,
        clearAlpha,
        pixelRatio,
        viewport: [viewport.x, viewport.y, viewport.z, viewport.w],
        scissorTest,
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
    getPixelRatio: () => pixelRatio,
    getViewport: () => [viewport.x, viewport.y, viewport.z, viewport.w] as const,
    getScissorTest: () => scissorTest,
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
    const studioBg = new THREE.Color(0x18181b);
    scene.background = studioBg;
    const grid = new THREE.GridHelper(10, 10);
    scene.add(grid);

    // Narrow dock perspective camera (aspect 0.6) vs wide dock perspective camera (aspect 2.4)
    const narrowCamera = new THREE.PerspectiveCamera(50, 0.6, 0.1, 100);
    const wideCamera = new THREE.PerspectiveCamera(50, 2.4, 0.1, 100);
    const orthoCamera = new THREE.OrthographicCamera(-1.5, 1.5, 2.5, -2.5, 0.1, 100);

    const authoredSize = { width: 1080, height: 1920 }; // 9:16 portrait project
    const expectedAspect = 1080 / 1920;

    for (const [index, camera] of [narrowCamera, wideCamera, orthoCamera].entries()) {
      const initialPixelRatio = index === 0 ? 1 : index === 1 ? 2.5 : 1.5;
      const fake = createFakeRenderer({
        initialPixelRatio,
        initialViewport: [4, 8, 320 + index * 200, 240],
        initialScissorTest: true,
      });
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

      // Offscreen render used exact authored aspect, transparent matte, DPR=1, full target viewport, and hidden helpers.
      const offscreenPass = fake.renders[0]!;
      expect(offscreenPass.target).not.toBeNull();
      expect(offscreenPass.aspect).toBeCloseTo(expectedAspect, 6);
      expect(offscreenPass.helpersVisible).toEqual([false]);
      expect(offscreenPass.background).toBeNull();
      expect(offscreenPass.clearAlpha).toBe(0);
      expect(offscreenPass.pixelRatio).toBe(1);
      expect(offscreenPass.viewport).toEqual([0, 0, 1080, 1920]);
      expect(offscreenPass.scissorTest).toBe(false);

      // Live viewer restored immediately with original aspect, background, viewport, DPR, scissor, null RT, visible grid, and disposed RT.
      expect(fake.getCurrentTarget()).toBeNull();
      expect(fake.disposedTargets).toHaveLength(1);
      expect(grid.visible).toBe(true);
      expect(scene.background).toBe(studioBg);
      expect(fake.getClearAlpha()).toBe(1);
      expect(fake.getPixelRatio()).toBe(initialPixelRatio);
      expect(fake.getViewport()).toEqual([4, 8, 320 + index * 200, 240]);
      expect(fake.getScissorTest()).toBe(true);
    }

    // Verify original viewer camera projections were completely restored.
    expect(narrowCamera.aspect).toBeCloseTo(0.6, 6);
    expect(wideCamera.aspect).toBeCloseTo(2.4, 6);
    expect(orthoCamera.left).toBeCloseTo(-1.5, 6);
    expect(orthoCamera.right).toBeCloseTo(1.5, 6);
  });

  it('restores camera, viewport, DPR, scissor, background, render target, and helpers even when offscreen render throws', async () => {
    stubCanvas2DAndToBlob();
    const scene = new THREE.Scene();
    const studioBg = new THREE.Color(0x202024);
    scene.background = studioBg;
    const grid = new THREE.GridHelper(10, 10);
    scene.add(grid);
    const camera = new THREE.PerspectiveCamera(50, 1.33, 0.1, 100);
    const fake = createFakeRenderer({
      throwOnRender: true,
      initialPixelRatio: 2,
      initialViewport: [0, 0, 640, 360],
      initialScissorTest: true,
    });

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
    expect(scene.background).toBe(studioBg);
    expect(fake.getCurrentTarget()).toBeNull();
    expect(fake.disposedTargets).toHaveLength(1);
    expect(fake.getClearAlpha()).toBe(1);
    expect(fake.getPixelRatio()).toBe(2);
    expect(fake.getViewport()).toEqual([0, 0, 640, 360]);
    expect(fake.getScissorTest()).toBe(true);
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

  it('samples transparent matte cornerAlpha === 0, rejects empty blobs, and records telemetry', async () => {
    const win = window as unknown as { __joy3DCaptureTelemetry?: unknown[] };
    win.__joy3DCaptureTelemetry = [];
    stubCanvas2DAndToBlob();
    const scene = new THREE.Scene();
    const grid = new THREE.GridHelper(10, 10);
    scene.add(grid);
    const camera = new THREE.PerspectiveCamera(50, 1.5, 0.1, 100);
    const fake = createFakeRenderer({ fillRgba: [0, 0, 0, 0] });

    const okResult = await captureAuthored3DFrame({
      renderer: fake.renderer,
      scene,
      camera,
      editorHelpers: [grid],
      outputSize: { width: 1920, height: 1080 },
    });
    expect(okResult.cornerAlpha).toBe(0);
    expect(win.__joy3DCaptureTelemetry).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ok: true,
          width: 1920,
          height: 1080,
          cornerAlpha: 0,
          cameraKind: 'perspective',
          helpersRestored: true,
        }),
      ]),
    );

    vi.restoreAllMocks();
    stubCanvas2DAndToBlob((_canvas, cb) => cb(new Blob([], { type: 'image/png' })));
    await expect(
      captureAuthored3DFrame({
        renderer: fake.renderer,
        scene,
        camera,
        editorHelpers: [grid],
        outputSize: { width: 1920, height: 1080 },
      }),
    ).rejects.toThrow(/empty image/i);
  });
});
