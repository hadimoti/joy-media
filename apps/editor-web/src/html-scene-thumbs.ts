/**
 * Versioned 16:9 card stills and shared focus-fit framing for HTML-scene templates.
 * Ensures the authored title/focus rectangle remains legible before any cover crop,
 * still and hover framing agree, old portrait caches are invalidated, and late captures
 * cannot populate the wrong template.
 */

import {
  createScenePreviewHost,
  defaultVariablesForScene,
  findFirstPartyScene,
  viewportForScene,
} from '@joy-media/html-scene-runtime/browser';
import type { ScenePreviewFocus } from '@joy-media/html-scene-runtime/first-party';

/** Mid-progress still for template cards. */
const THUMB_PROGRESS = 0.45;

/** Cache format version; invalidates pre-1B-07 portrait (`9:16`) captures. */
export const TEMPLATE_THUMB_CACHE_VERSION = '16x9-v2';

/** Canonical 16:9 card thumbnail dimensions (`320×180`). */
export const TEMPLATE_THUMB_WIDTH = 320;
export const TEMPLATE_THUMB_HEIGHT = 180;
export const TEMPLATE_THUMB_ASPECT = 16 / 9;

/** Default safe margin ratio around the authored focus rectangle before cropping. */
export const TEMPLATE_THUMB_SAFE_MARGIN = 0.04;

export interface SceneThumbDimensions {
  readonly width: number;
  readonly height: number;
}

export interface SceneThumbTransform {
  readonly scale: number;
  readonly tx: number;
  readonly ty: number;
}

export interface SceneThumbCacheEntry {
  readonly cacheKey: string;
  readonly version: typeof TEMPLATE_THUMB_CACHE_VERSION;
  readonly sceneId: string;
  readonly width: number;
  readonly height: number;
  readonly aspectRatio: number;
  readonly focusSignature: string;
  readonly url: string;
  readonly capturedAt: number;
}

const STILL_CACHE = new Map<string, SceneThumbCacheEntry>();
const STILL_INFLIGHT = new Map<string, Promise<SceneThumbCacheEntry | undefined>>();
let cacheGeneration = 0;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function normalizeFocus(focus: ScenePreviewFocus): ScenePreviewFocus {
  const x = clamp01(focus.x);
  const y = clamp01(focus.y);
  const w = Math.max(0.01, Math.min(1 - x, clamp01(focus.w)));
  const h = Math.max(0.01, Math.min(1 - y, clamp01(focus.h)));
  return { x, y, w, h };
}

export function sceneFocusSignature(focus: ScenePreviewFocus): string {
  const normalized = normalizeFocus(focus);
  return `${normalized.x.toFixed(4)},${normalized.y.toFixed(4)},${normalized.w.toFixed(4)},${normalized.h.toFixed(4)}`;
}

/** True 16:9 card dimensions for a given height (default `320×180`). */
export function templateThumbDimensions(height = TEMPLATE_THUMB_HEIGHT): SceneThumbDimensions {
  const safeHeight = Math.max(
    1,
    Math.round(Number.isFinite(height) ? height : TEMPLATE_THUMB_HEIGHT),
  );
  const width = Math.max(1, Math.round((safeHeight * 16) / 9));
  return { width, height: safeHeight };
}

/**
 * Versioned cache key that binds scene ID, 16:9 target dimensions, and focus signature.
 * Legacy unversioned portrait keys (`${sceneId}@${height}`) never match.
 */
export function templateThumbCacheKey(
  sceneId: string,
  height = TEMPLATE_THUMB_HEIGHT,
  focus?: ScenePreviewFocus,
): string {
  const { width, height: targetHeight } = templateThumbDimensions(height);
  const focusPart = focus === undefined ? 'default' : sceneFocusSignature(focus);
  return `${TEMPLATE_THUMB_CACHE_VERSION}:${sceneId}:${width}x${targetHeight}:${focusPart}`;
}

/** Checks whether a cache key belongs to the current 16:9 versioned format. */
export function isCurrentTemplateThumbCacheKey(cacheKey: string): boolean {
  return cacheKey.startsWith(`${TEMPLATE_THUMB_CACHE_VERSION}:`);
}

/**
 * Computes a scale + translation that fits the ENTIRE authored `focus` rectangle inside
 * `(tileW, tileH)` (with `safeMarginRatio` breathing room) so horizontal titles and badges
 * are never cut off, while expanding to fill the surrounding scene canvas whenever possible.
 *
 * Scale-invariant across full viewport and downsampled capture bitmaps so still thumbnails
 * and live hover iframes share identical framing.
 */
export function focusCardTransform(
  sceneW: number,
  sceneH: number,
  tileW: number,
  tileH: number,
  focus: ScenePreviewFocus,
  safeMarginRatio = TEMPLATE_THUMB_SAFE_MARGIN,
): SceneThumbTransform {
  const safeSceneW = Math.max(1, sceneW);
  const safeSceneH = Math.max(1, sceneH);
  const safeTileW = Math.max(1, tileW);
  const safeTileH = Math.max(1, tileH);
  const marginRatio = Math.min(0.25, Math.max(0, safeMarginRatio));
  const innerW = Math.max(1, safeTileW * (1 - 2 * marginRatio));
  const innerH = Math.max(1, safeTileH * (1 - 2 * marginRatio));
  const marginX = (safeTileW - innerW) / 2;
  const marginY = (safeTileH - innerH) / 2;

  const norm = normalizeFocus(focus);
  const fx = norm.x * safeSceneW;
  const fy = norm.y * safeSceneH;
  const fw = Math.max(1, norm.w * safeSceneW);
  const fh = Math.max(1, norm.h * safeSceneH);

  // Contain the full authored focus rect first so titles are never cropped.
  const scale = Math.min(innerW / fw, innerH / fh);
  let tx = (safeTileW - fw * scale) / 2 - fx * scale;
  let ty = (safeTileH - fh * scale) / 2 - fy * scale;

  // When the scaled scene is larger than the tile along an axis, clamp within the
  // intersection of "no empty canvas edge" and "entire focus rect stays inside safe bounds".
  const scaledSceneW = safeSceneW * scale;
  const scaledSceneH = safeSceneH * scale;
  if (scaledSceneW >= safeTileW) {
    const minTx = Math.max(safeTileW - scaledSceneW, marginX - fx * scale);
    const maxTx = Math.min(0, safeTileW - marginX - (fx + fw) * scale);
    if (minTx <= maxTx) tx = Math.min(maxTx, Math.max(minTx, tx));
  }
  if (scaledSceneH >= safeTileH) {
    const minTy = Math.max(safeTileH - scaledSceneH, marginY - fy * scale);
    const maxTy = Math.min(0, safeTileH - marginY - (fy + fh) * scale);
    if (minTy <= maxTy) ty = Math.min(maxTy, Math.max(minTy, ty));
  }

  return { scale, tx, ty };
}

/** Legacy cover transform kept for existing MotionPanel callers until 2A retirement. */
export function focusCoverTransform(
  sceneW: number,
  sceneH: number,
  tileW: number,
  tileH: number,
  focus: ScenePreviewFocus,
): SceneThumbTransform {
  return focusCardTransform(sceneW, sceneH, tileW, tileH, focus, 0);
}

/** Renders a captured scene bitmap onto a true 16:9 card canvas honoring `focusCardTransform`. */
export function bitmapToCardDataUrl(
  bitmap: { readonly width: number; readonly height: number; readonly data: Uint8ClampedArray },
  height: number,
  focus: ScenePreviewFocus,
): { readonly url: string; readonly width: number; readonly height: number } {
  const source = document.createElement('canvas');
  source.width = bitmap.width;
  source.height = bitmap.height;
  const sourceCtx = source.getContext('2d');
  if (sourceCtx === null) throw new Error('2d context unavailable for scene thumb');
  sourceCtx.putImageData(
    new ImageData(new Uint8ClampedArray(bitmap.data), bitmap.width, bitmap.height),
    0,
    0,
  );

  const { width, height: targetHeight } = templateThumbDimensions(height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('2d context unavailable for scene thumb card');
  ctx.fillStyle = '#141416';
  ctx.fillRect(0, 0, width, targetHeight);

  const { scale, tx, ty } = focusCardTransform(
    bitmap.width,
    bitmap.height,
    width,
    targetHeight,
    focus,
  );
  ctx.drawImage(source, tx, ty, bitmap.width * scale, bitmap.height * scale);
  return { url: canvas.toDataURL('image/png'), width, height: targetHeight };
}

/** Computes crisp, aspect-preserving offscreen capture dimensions for a 16:9 card still. */
export function sceneCaptureDimensions(
  viewport: { readonly width: number; readonly height: number },
  height: number,
  focus: ScenePreviewFocus,
): SceneThumbDimensions {
  const target = templateThumbDimensions(height);
  const norm = normalizeFocus(focus);
  const minW = Math.min(viewport.width, Math.max(360, target.width));
  const desiredW = Math.ceil(target.width / Math.max(0.35, norm.w));
  const maxW = Math.min(viewport.width, 540);
  const clampedW = Math.max(1, Math.min(maxW, Math.max(minW, desiredW)));

  // Prefer an exact integer divisor of both viewport dimensions so the capture
  // aspect ratio matches the live scene viewport with zero rounding drift.
  for (const divisor of [2, 3, 4]) {
    if (viewport.width % divisor === 0 && viewport.height % divisor === 0) {
      const candidateW = viewport.width / divisor;
      if (candidateW >= minW && candidateW <= maxW && candidateW >= clampedW * 0.85) {
        return { width: candidateW, height: viewport.height / divisor };
      }
    }
  }
  const captureH = Math.max(
    1,
    Math.round((clampedW * viewport.height) / Math.max(1, viewport.width)),
  );
  return { width: clampedW, height: captureH };
}

async function waitTwoFrames(): Promise<void> {
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

async function captureSceneThumb(
  sceneId: string,
  height: number,
  cacheKey: string,
): Promise<SceneThumbCacheEntry | undefined> {
  const scene = findFirstPartyScene(sceneId);
  if (scene === undefined) return undefined;
  const host = createScenePreviewHost({
    instanceId: `thumb-still-${TEMPLATE_THUMB_CACHE_VERSION}-${sceneId}`,
    scene,
  });
  try {
    await host.ready;
    const durationUs = scene.manifest.durationUs;
    const timeUs = Math.max(0, Math.floor(durationUs * THUMB_PROGRESS));
    host.update(timeUs, defaultVariablesForScene(sceneId));
    await waitTwoFrames();
    const viewport = viewportForScene(sceneId);
    const capture = sceneCaptureDimensions(viewport, height, scene.previewFocus);
    const bitmap = await host.capture(capture.width, capture.height, 6_000);
    const rendered = bitmapToCardDataUrl(bitmap, height, scene.previewFocus);
    return {
      cacheKey,
      version: TEMPLATE_THUMB_CACHE_VERSION,
      sceneId,
      width: rendered.width,
      height: rendered.height,
      aspectRatio: rendered.width / rendered.height,
      focusSignature: sceneFocusSignature(scene.previewFocus),
      url: rendered.url,
      capturedAt: Date.now(),
    };
  } catch {
    return undefined;
  } finally {
    host.destroy();
  }
}

function isValidCachedEntry(
  entry: SceneThumbCacheEntry | undefined,
  expectedSceneId: string,
  expectedWidth: number,
  expectedHeight: number,
): entry is SceneThumbCacheEntry {
  return (
    entry !== undefined &&
    entry.version === TEMPLATE_THUMB_CACHE_VERSION &&
    entry.sceneId === expectedSceneId &&
    entry.width === expectedWidth &&
    entry.height === expectedHeight &&
    entry.width > entry.height
  );
}

/** Clears cached and in-flight template stills (bumping generation so late captures cannot commit). */
export function clearFirstPartySceneThumbCache(): void {
  cacheGeneration += 1;
  STILL_CACHE.clear();
  STILL_INFLIGHT.clear();
}

/** Inspects a cached entry for diagnostics/tests without triggering capture. */
export function peekFirstPartySceneThumbEntry(
  sceneId: string,
  height = TEMPLATE_THUMB_HEIGHT,
): SceneThumbCacheEntry | undefined {
  const scene = findFirstPartyScene(sceneId);
  const cacheKey = templateThumbCacheKey(sceneId, height, scene?.previewFocus);
  const target = templateThumbDimensions(height);
  const cached = STILL_CACHE.get(cacheKey);
  return isValidCachedEntry(cached, sceneId, target.width, target.height) ? cached : undefined;
}

/**
 * Cached versioned 16:9 still entry with provenance metadata.
 * Invalidates legacy portrait keys and drops late captures if cache generation rotated.
 */
export function getFirstPartySceneThumbEntry(
  sceneId: string,
  height = TEMPLATE_THUMB_HEIGHT,
): Promise<SceneThumbCacheEntry | undefined> {
  const scene = findFirstPartyScene(sceneId);
  if (scene === undefined) return Promise.resolve(undefined);
  const target = templateThumbDimensions(height);
  const cacheKey = templateThumbCacheKey(sceneId, target.height, scene.previewFocus);
  const cached = STILL_CACHE.get(cacheKey);
  if (isValidCachedEntry(cached, sceneId, target.width, target.height)) {
    return Promise.resolve(cached);
  }
  if (cached !== undefined) {
    STILL_CACHE.delete(cacheKey);
  }
  const existing = STILL_INFLIGHT.get(cacheKey);
  if (existing !== undefined) return existing;

  const generationAtStart = cacheGeneration;
  const pending = captureSceneThumb(sceneId, target.height, cacheKey).then((entry) => {
    if (STILL_INFLIGHT.get(cacheKey) === pending) {
      STILL_INFLIGHT.delete(cacheKey);
    }
    if (
      generationAtStart !== cacheGeneration ||
      !isValidCachedEntry(entry, sceneId, target.width, target.height)
    ) {
      return undefined;
    }
    STILL_CACHE.set(cacheKey, entry);
    return entry;
  });
  STILL_INFLIGHT.set(cacheKey, pending);
  return pending;
}

/** Cached mid-progress 16:9 still URL. `height` defaults to `180` (`320×180`). */
export function getFirstPartySceneThumbUrl(
  sceneId: string,
  height = TEMPLATE_THUMB_HEIGHT,
): Promise<string | undefined> {
  return getFirstPartySceneThumbEntry(sceneId, height).then((entry) => entry?.url);
}
