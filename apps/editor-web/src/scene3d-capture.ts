import * as THREE from 'three';

export interface Authored3DOutputSize {
  readonly width: number;
  readonly height: number;
}

export interface Resolved3DCaptureDimensions {
  readonly width: number;
  readonly height: number;
  readonly aspect: number;
  readonly bounded: boolean;
}

export interface Authored3DCaptureResult {
  readonly blob: Blob;
  readonly width: number;
  readonly height: number;
  readonly aspect: number;
  readonly usedOffscreenTarget: boolean;
  /** Top-left corner alpha sampled from offscreen readback (0 = transparent matte). */
  readonly cornerAlpha?: number;
}

export interface ThreeDCaptureTelemetryEntry {
  readonly ok: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly aspect?: number;
  readonly usedOffscreenTarget?: boolean;
  readonly cornerAlpha?: number;
  readonly cameraKind: 'perspective' | 'orthographic' | 'other';
  readonly helperCount: number;
  readonly helpersRestored: boolean;
  readonly error?: string;
  readonly at: number;
}

function record3DCaptureTelemetry(entry: ThreeDCaptureTelemetryEntry): void {
  if (typeof window === 'undefined') return;
  const host = window as unknown as { __joy3DCaptureTelemetry?: ThreeDCaptureTelemetryEntry[] };
  const list = host.__joy3DCaptureTelemetry ?? [];
  list.push(entry);
  if (list.length > 16) list.splice(0, list.length - 16);
  host.__joy3DCaptureTelemetry = list;
}

export interface CaptureAuthored3DFrameOptions {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  readonly editorHelpers: readonly THREE.Object3D[];
  readonly outputSize?: Authored3DOutputSize;
  readonly maxDimension?: number;
  readonly isCaptureCurrent?: () => boolean;
}

export const DEFAULT_AUTHORED_3D_SIZE: Authored3DOutputSize = Object.freeze({
  width: 1920,
  height: 1080,
});

export const MAX_OFFSCREEN_3D_CAPTURE_DIM = 4096;

/**
 * Resolves bounded authored output raster dimensions independent of viewer DOM width/height
 * and display pixel ratio, preserving the authored aspect ratio when scaled to GPU limits.
 */
export function resolveAuthored3DCaptureSize(
  outputSize?: Authored3DOutputSize,
  maxDimension = MAX_OFFSCREEN_3D_CAPTURE_DIM,
): Resolved3DCaptureDimensions {
  const rawW =
    outputSize !== undefined && Number.isFinite(outputSize.width) && outputSize.width >= 2
      ? Math.round(outputSize.width)
      : DEFAULT_AUTHORED_3D_SIZE.width;
  const rawH =
    outputSize !== undefined && Number.isFinite(outputSize.height) && outputSize.height >= 2
      ? Math.round(outputSize.height)
      : DEFAULT_AUTHORED_3D_SIZE.height;

  const limit = Math.max(64, Math.min(MAX_OFFSCREEN_3D_CAPTURE_DIM, Math.floor(maxDimension)));
  const longest = Math.max(rawW, rawH);
  if (longest <= limit) {
    return {
      width: rawW,
      height: rawH,
      aspect: rawW / rawH,
      bounded: false,
    };
  }

  const scale = limit / longest;
  const width = Math.max(2, Math.round(rawW * scale));
  const height = Math.max(2, Math.round(rawH * scale));
  return {
    width,
    height,
    aspect: rawW / rawH,
    bounded: true,
  };
}

export function isRendererContextLost(renderer: THREE.WebGLRenderer): boolean {
  const maybeGetContext = (renderer as unknown as { getContext?: () => WebGLRenderingContext | null })
    .getContext;
  if (typeof maybeGetContext !== 'function') return false;
  try {
    const gl = maybeGetContext.call(renderer);
    return gl !== null && typeof gl.isContextLost === 'function' && gl.isContextLost() === true;
  } catch {
    return false;
  }
}

interface SavedCameraFrustum {
  readonly kind: 'perspective' | 'orthographic' | 'other';
  readonly aspect?: number;
  readonly left?: number;
  readonly right?: number;
  readonly top?: number;
  readonly bottom?: number;
}

function snapshotAndApplyCameraAspect(camera: THREE.Camera, aspect: number): SavedCameraFrustum {
  if (camera instanceof THREE.PerspectiveCamera) {
    const saved: SavedCameraFrustum = { kind: 'perspective', aspect: camera.aspect };
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    return saved;
  }
  if (camera instanceof THREE.OrthographicCamera) {
    const saved: SavedCameraFrustum = {
      kind: 'orthographic',
      left: camera.left,
      right: camera.right,
      top: camera.top,
      bottom: camera.bottom,
    };
    const halfH = (camera.top - camera.bottom) / 2 || 2.5;
    camera.left = -halfH * aspect;
    camera.right = halfH * aspect;
    camera.updateProjectionMatrix();
    return saved;
  }
  return { kind: 'other' };
}

function restoreCameraFrustum(camera: THREE.Camera, saved: SavedCameraFrustum): void {
  if (saved.kind === 'perspective' && camera instanceof THREE.PerspectiveCamera) {
    if (saved.aspect !== undefined) {
      camera.aspect = saved.aspect;
      camera.updateProjectionMatrix();
    }
    return;
  }
  if (saved.kind === 'orthographic' && camera instanceof THREE.OrthographicCamera) {
    if (
      saved.left !== undefined &&
      saved.right !== undefined &&
      saved.top !== undefined &&
      saved.bottom !== undefined
    ) {
      camera.left = saved.left;
      camera.right = saved.right;
      camera.top = saved.top;
      camera.bottom = saved.bottom;
      camera.updateProjectionMatrix();
    }
  }
}

function supportsOffscreenRenderTarget(renderer: THREE.WebGLRenderer): boolean {
  const candidate = renderer as unknown as Record<string, unknown>;
  return (
    typeof candidate.setRenderTarget === 'function' &&
    typeof candidate.getRenderTarget === 'function' &&
    typeof candidate.readRenderTargetPixels === 'function'
  );
}

function flipPixelsVerticallyIntoCanvas(
  pixels: Uint8Array,
  width: number,
  height: number,
): HTMLCanvasElement | undefined {
  if (typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return undefined;
  const imageData = ctx.createImageData(width, height);
  const rowBytes = width * 4;
  for (let y = 0; y < height; y += 1) {
    const srcOffset = (height - 1 - y) * rowBytes;
    const dstOffset = y * rowBytes;
    imageData.data.set(pixels.subarray(srcOffset, srcOffset + rowBytes), dstOffset);
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

/**
 * Captures the active 3D scene at exact authored output dimensions and aspect ratio
 * using a temporary bounded offscreen WebGLRenderTarget on the existing renderer,
 * hiding editor helpers and guaranteeing full restoration on success or failure.
 *
 * Rejects stale completions if the project/draft/generation changes or WebGL context is lost.
 */
export async function captureAuthored3DFrame(
  options: CaptureAuthored3DFrameOptions,
): Promise<Authored3DCaptureResult> {
  const { renderer, scene, camera, editorHelpers, outputSize, isCaptureCurrent } = options;

  const cameraKind: ThreeDCaptureTelemetryEntry['cameraKind'] =
    camera instanceof THREE.PerspectiveCamera
      ? 'perspective'
      : camera instanceof THREE.OrthographicCamera
        ? 'orthographic'
        : 'other';

  if (isRendererContextLost(renderer)) {
    const error = 'WebGL context is lost; 3D capture aborted.';
    record3DCaptureTelemetry({
      ok: false,
      cameraKind,
      helperCount: editorHelpers.length,
      helpersRestored: true,
      error,
      at: Date.now(),
    });
    throw new Error(error);
  }
  if (isCaptureCurrent?.() === false) {
    const error = 'The project changed while capturing the 3D render.';
    record3DCaptureTelemetry({
      ok: false,
      cameraKind,
      helperCount: editorHelpers.length,
      helpersRestored: true,
      error,
      at: Date.now(),
    });
    throw new Error(error);
  }

  const rendererMaxTex = (
    renderer as unknown as { capabilities?: { maxTextureSize?: number } }
  ).capabilities?.maxTextureSize;
  const maxDimension =
    options.maxDimension ??
    (typeof rendererMaxTex === 'number' && rendererMaxTex > 0
      ? Math.min(MAX_OFFSCREEN_3D_CAPTURE_DIM, rendererMaxTex)
      : MAX_OFFSCREEN_3D_CAPTURE_DIM);
  const dims = resolveAuthored3DCaptureSize(outputSize, maxDimension);

  const savedHelpers = editorHelpers.map((object) => ({
    object,
    visible: object.visible,
  }));
  const savedCamera = snapshotAndApplyCameraAspect(camera, dims.aspect);

  let usedOffscreenTarget = false;
  let cornerAlpha: number | undefined;
  let offscreenTarget: THREE.WebGLRenderTarget | undefined;
  const rendererExt = renderer as unknown as {
    getRenderTarget?: () => THREE.WebGLRenderTarget | null;
    setRenderTarget?: (target: THREE.WebGLRenderTarget | null) => void;
    readRenderTargetPixels?: (
      renderTarget: THREE.WebGLRenderTarget,
      x: number,
      y: number,
      width: number,
      height: number,
      buffer: Uint8Array,
    ) => void;
    getClearColor?: (target: THREE.Color) => THREE.Color;
    getClearAlpha?: () => number;
    setClearColor?: (color: THREE.ColorRepresentation, alpha?: number) => void;
    setClearAlpha?: (alpha: number) => void;
    getViewport?: (target: THREE.Vector4) => THREE.Vector4;
    setViewport?: (
      x: number | THREE.Vector4,
      y?: number,
      width?: number,
      height?: number,
    ) => void;
    getScissor?: (target: THREE.Vector4) => THREE.Vector4;
    setScissor?: (
      x: number | THREE.Vector4,
      y?: number,
      width?: number,
      height?: number,
    ) => void;
    getScissorTest?: () => boolean;
    setScissorTest?: (enable: boolean) => void;
    getPixelRatio?: () => number;
    setPixelRatio?: (ratio: number) => void;
    clear?: (color?: boolean, depth?: boolean, stencil?: boolean) => void;
  };

  const prevSceneBackground = scene.background;
  const prevRenderTarget =
    typeof rendererExt.getRenderTarget === 'function' ? rendererExt.getRenderTarget() : null;
  const prevClearColor =
    typeof rendererExt.getClearColor === 'function'
      ? rendererExt.getClearColor(new THREE.Color())
      : undefined;
  const prevClearAlpha =
    typeof rendererExt.getClearAlpha === 'function' ? rendererExt.getClearAlpha() : undefined;
  const prevViewport =
    typeof rendererExt.getViewport === 'function'
      ? rendererExt.getViewport(new THREE.Vector4())
      : undefined;
  const prevScissor =
    typeof rendererExt.getScissor === 'function'
      ? rendererExt.getScissor(new THREE.Vector4())
      : undefined;
  const prevScissorTest =
    typeof rendererExt.getScissorTest === 'function' ? rendererExt.getScissorTest() : undefined;
  const prevPixelRatio =
    typeof rendererExt.getPixelRatio === 'function' ? rendererExt.getPixelRatio() : undefined;

  let blobPromise: Promise<Blob>;

  try {
    for (const { object } of savedHelpers) object.visible = false;
    // Always capture with a transparent matte so the viewer backdrop never leaks into the PNG.
    scene.background = null;

    if (supportsOffscreenRenderTarget(renderer)) {
      offscreenTarget = new THREE.WebGLRenderTarget(dims.width, dims.height, {
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        depthBuffer: true,
        stencilBuffer: false,
      });
      rendererExt.setPixelRatio?.(1);
      rendererExt.setScissorTest?.(false);
      rendererExt.setRenderTarget!(offscreenTarget);
      rendererExt.setViewport?.(0, 0, dims.width, dims.height);
      rendererExt.setClearColor?.(0x000000, 0);
      rendererExt.setClearAlpha?.(0);
      rendererExt.clear?.(true, true, true);
      renderer.render(scene, camera);

      if (isRendererContextLost(renderer)) {
        throw new Error('WebGL context was lost during 3D capture.');
      }
      if (isCaptureCurrent?.() === false) {
        throw new Error('The project changed while capturing the 3D render.');
      }

      const pixels = new Uint8Array(dims.width * dims.height * 4);
      rendererExt.readRenderTargetPixels!(offscreenTarget, 0, 0, dims.width, dims.height, pixels);
      // WebGL readPixels origin is bottom-left; top-left pixel is row (height - 1), col 0.
      const topLeftOffset = (dims.height - 1) * dims.width * 4;
      cornerAlpha = pixels[topLeftOffset + 3];
      const offscreenCanvas = flipPixelsVerticallyIntoCanvas(pixels, dims.width, dims.height);

      if (offscreenCanvas !== undefined) {
        usedOffscreenTarget = true;
        blobPromise = new Promise<Blob>((resolve, reject) => {
          offscreenCanvas.toBlob((value) => {
            if (value === null) reject(new Error('The 3D render could not be captured.'));
            else resolve(value);
          }, 'image/png');
        });
      } else {
        // Environment without 2D canvas readback (e.g., jsdom with stubbed getContext(null)):
        // fall back cleanly to synchronous renderer.domElement snapshot at authored aspect.
        rendererExt.setRenderTarget!(prevRenderTarget);
        renderer.render(scene, camera);
        blobPromise = new Promise<Blob>((resolve, reject) => {
          renderer.domElement.toBlob((value) => {
            if (value === null) reject(new Error('The 3D render could not be captured.'));
            else resolve(value);
          }, 'image/png');
        });
      }
    } else {
      rendererExt.setClearColor?.(0x000000, 0);
      rendererExt.setClearAlpha?.(0);
      rendererExt.clear?.(true, true, true);
      renderer.render(scene, camera);
      if (isRendererContextLost(renderer)) {
        throw new Error('WebGL context was lost during 3D capture.');
      }
      blobPromise = new Promise<Blob>((resolve, reject) => {
        renderer.domElement.toBlob((value) => {
          if (value === null) reject(new Error('The 3D render could not be captured.'));
          else resolve(value);
        }, 'image/png');
      });
    }
  } finally {
    scene.background = prevSceneBackground;
    if (offscreenTarget !== undefined) {
      rendererExt.setRenderTarget?.(prevRenderTarget);
      offscreenTarget.dispose();
    }
    if (prevPixelRatio !== undefined) {
      rendererExt.setPixelRatio?.(prevPixelRatio);
    }
    if (prevViewport !== undefined) {
      rendererExt.setViewport?.(prevViewport);
    }
    if (prevScissor !== undefined) {
      rendererExt.setScissor?.(prevScissor);
    }
    if (prevScissorTest !== undefined) {
      rendererExt.setScissorTest?.(prevScissorTest);
    }
    if (prevClearColor !== undefined) {
      rendererExt.setClearColor?.(prevClearColor, prevClearAlpha);
    } else if (prevClearAlpha !== undefined) {
      rendererExt.setClearAlpha?.(prevClearAlpha);
    }
    restoreCameraFrustum(camera, savedCamera);
    for (const { object, visible } of savedHelpers) object.visible = visible;
    if (!isRendererContextLost(renderer)) {
      renderer.render(scene, camera);
    }
  }

  const blob = await blobPromise;
  const helpersRestored = savedHelpers.every(({ object, visible }) => object.visible === visible);

  if (isRendererContextLost(renderer)) {
    const error = 'WebGL context was lost before 3D capture finished encoding.';
    record3DCaptureTelemetry({
      ok: false,
      width: dims.width,
      height: dims.height,
      aspect: dims.aspect,
      usedOffscreenTarget,
      cameraKind,
      helperCount: savedHelpers.length,
      helpersRestored,
      error,
      at: Date.now(),
    });
    throw new Error(error);
  }
  if (isCaptureCurrent?.() === false) {
    const error = 'The project changed while capturing the 3D render.';
    record3DCaptureTelemetry({
      ok: false,
      width: dims.width,
      height: dims.height,
      aspect: dims.aspect,
      usedOffscreenTarget,
      cameraKind,
      helperCount: savedHelpers.length,
      helpersRestored,
      error,
      at: Date.now(),
    });
    throw new Error(error);
  }
  if (blob.size === 0) {
    const error = 'The 3D render produced an empty image.';
    record3DCaptureTelemetry({
      ok: false,
      width: dims.width,
      height: dims.height,
      aspect: dims.aspect,
      usedOffscreenTarget,
      cameraKind,
      helperCount: savedHelpers.length,
      helpersRestored,
      error,
      at: Date.now(),
    });
    throw new Error(error);
  }

  record3DCaptureTelemetry({
    ok: true,
    width: dims.width,
    height: dims.height,
    aspect: dims.aspect,
    usedOffscreenTarget,
    ...(cornerAlpha === undefined ? {} : { cornerAlpha }),
    cameraKind,
    helperCount: savedHelpers.length,
    helpersRestored,
    at: Date.now(),
  });

  return {
    blob,
    width: dims.width,
    height: dims.height,
    aspect: dims.aspect,
    usedOffscreenTarget,
    ...(cornerAlpha === undefined ? {} : { cornerAlpha }),
  };
}
