import {
  createAnimatedImageFrameSource,
  type AnimatedImageFrameSource,
} from './animated-image-decoder.js';
import { inspectImageAnimation, type ImageAnimationDescriptor } from './animated-image-metadata.js';

/**
 * Loads sticker / image VisualObject pixels from OPFS originals (or File blobs)
 * into BrowserVideoFrameBitmap-compatible RGBA buffers for Monitor/export.
 */

export interface StickerBitmap {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export interface CropInsets {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

type CacheEntry = {
  readonly assetId: string;
  readonly matteAssetId?: string;
  readonly cropKey: string;
  readonly bitmap: StickerBitmap;
  readonly crop: CropInsets;
  readonly matte?: StickerBitmap;
  readonly animated?: AnimatedImageFrameSource;
  readonly estimatedBytes: number;
  lastUsed: number;
};

export const MAX_ANIMATED_CACHE_BYTES = 256 * 1024 * 1024;

/** In-memory RGBA cache keyed by visual object id. */
export class StickerImageCache {
  private readonly byObjectId = new Map<string, CacheEntry>();
  private readonly assetBlobs = new Map<string, Blob>();
  private readonly generations = new Map<string, number>();
  private useSequence = 0;

  constructor(private readonly maxAnimatedBytes = MAX_ANIMATED_CACHE_BYTES) {}

  rememberBlob(assetId: string, blob: Blob): void {
    this.assetBlobs.set(assetId, blob);
  }

  /** The same cached original the live cache would prefer when preparing an image. */
  rememberedBlob(assetId: string): Blob | undefined {
    return this.assetBlobs.get(assetId);
  }

  hasBlob(assetId: string): boolean {
    return this.assetBlobs.has(assetId);
  }

  get(objectId: string): StickerBitmap | undefined {
    const entry = this.byObjectId.get(objectId);
    if (entry === undefined) return undefined;
    entry.lastUsed = ++this.useSequence;
    return entry.bitmap;
  }

  bitmaps(timeUs = 0): ReadonlyMap<string, StickerBitmap> {
    const out = new Map<string, StickerBitmap>();
    for (const [id, entry] of this.byObjectId) {
      entry.lastUsed = ++this.useSequence;
      if (entry.animated === undefined) {
        out.set(id, entry.bitmap);
        continue;
      }
      let bitmap = entry.animated.frameAt(timeUs).bitmap;
      if (entry.matte !== undefined) bitmap = applyMatteAlpha(bitmap, entry.matte);
      out.set(id, bitmap);
    }
    return out;
  }

  clear(): void {
    for (const objectId of this.generations.keys()) this.bumpGeneration(objectId);
    for (const entry of this.byObjectId.values()) entry.animated?.dispose();
    this.byObjectId.clear();
    this.assetBlobs.clear();
  }

  async syncObject(options: {
    readonly objectId: string;
    readonly assetId: string;
    readonly matteAssetId?: string;
    readonly crop: CropInsets;
    readonly animation?: ImageAnimationDescriptor;
    readonly mimeType?: string;
    readonly signal?: AbortSignal;
    readonly loadBlob: (assetId: string, signal?: AbortSignal) => Promise<Blob | undefined>;
  }): Promise<StickerBitmap | undefined> {
    options.signal?.throwIfAborted();
    const cropKey = cropSignature(options.crop);
    const existing = this.byObjectId.get(options.objectId);
    if (
      existing !== undefined &&
      existing.assetId === options.assetId &&
      existing.matteAssetId === options.matteAssetId
    )
      return existing.bitmap;
    const generation = this.bumpGeneration(options.objectId);
    const current = () => {
      options.signal?.throwIfAborted();
      return this.isCurrent(options.objectId, generation);
    };
    let animated: AnimatedImageFrameSource | undefined;
    try {
      let blob = this.assetBlobs.get(options.assetId);
      if (blob === undefined) {
        blob = await options.loadBlob(options.assetId, options.signal);
        if (!current() || blob === undefined) return undefined;
        this.assetBlobs.set(options.assetId, blob);
      }
      let animation = options.animation;
      if (
        animation === undefined &&
        (options.mimeType === 'image/gif' || options.mimeType === 'image/webp')
      ) {
        try {
          animation = inspectImageAnimation(await blob.arrayBuffer());
          if (!current()) return undefined;
        } catch {
          options.signal?.throwIfAborted();
          animation = undefined;
        }
      }
      if (animation !== undefined) {
        try {
          animated = await createAnimatedImageFrameSource(blob, animation, options.signal);
          if (!current()) return undefined;
        } catch {
          options.signal?.throwIfAborted();
          if (!current()) return undefined;
          // Keep the poster usable when deterministic animation decoding is unavailable.
        }
      }
      let rgba = animated?.frameAt(0).bitmap ?? (await decodeBlobToRgba(blob, options.signal));
      if (!current()) return undefined;
      let matte: StickerBitmap | undefined;
      if (options.matteAssetId !== undefined) {
        let matteBlob = this.assetBlobs.get(options.matteAssetId);
        if (matteBlob === undefined) {
          matteBlob = await options.loadBlob(options.matteAssetId, options.signal);
          if (!current()) return undefined;
          if (matteBlob !== undefined) this.assetBlobs.set(options.matteAssetId, matteBlob);
        }
        if (matteBlob !== undefined) {
          matte = await decodeBlobToRgba(matteBlob, options.signal);
          if (!current()) return undefined;
          rgba = applyMatteAlpha(rgba, matte);
        }
      }
      if (!current()) return undefined;
      // The renderer applies crop once to the drawn box, not to the cached pixels.
      this.byObjectId.get(options.objectId)?.animated?.dispose();
      this.byObjectId.set(options.objectId, {
        assetId: options.assetId,
        ...(options.matteAssetId !== undefined ? { matteAssetId: options.matteAssetId } : {}),
        cropKey,
        bitmap: rgba,
        crop: options.crop,
        ...(matte !== undefined ? { matte } : {}),
        ...(animated !== undefined ? { animated } : {}),
        estimatedBytes:
          animated === undefined
            ? 0
            : animated.frames.reduce((sum, frame) => sum + frame.bitmap.data.byteLength, 0),
        lastUsed: ++this.useSequence,
      });
      animated = undefined; // Ownership transferred to the cache, including eviction cleanup.
      this.pruneAnimatedBudget();
      this.pruneUnusedAssetBlobs();
      return rgba;
    } finally {
      animated?.dispose();
    }
  }

  clearObject(objectId: string): void {
    this.bumpGeneration(objectId);
    this.byObjectId.get(objectId)?.animated?.dispose();
    this.byObjectId.delete(objectId);
    this.pruneUnusedAssetBlobs();
  }

  clearMissing(objectIds: ReadonlySet<string>): void {
    for (const objectId of [...this.byObjectId.keys()]) {
      if (!objectIds.has(objectId)) {
        this.bumpGeneration(objectId);
        this.byObjectId.get(objectId)?.animated?.dispose();
        this.byObjectId.delete(objectId);
      }
    }
    this.pruneUnusedAssetBlobs();
  }

  private bumpGeneration(objectId: string): number {
    const generation = (this.generations.get(objectId) ?? 0) + 1;
    this.generations.set(objectId, generation);
    return generation;
  }

  private isCurrent(objectId: string, generation: number): boolean {
    return this.generations.get(objectId) === generation;
  }

  private pruneUnusedAssetBlobs(): void {
    const usedAssetIds = new Set<string>();
    for (const entry of this.byObjectId.values()) {
      usedAssetIds.add(entry.assetId);
      if (entry.matteAssetId !== undefined) usedAssetIds.add(entry.matteAssetId);
    }
    for (const assetId of [...this.assetBlobs.keys()]) {
      if (!usedAssetIds.has(assetId)) this.assetBlobs.delete(assetId);
    }
  }

  private pruneAnimatedBudget(): void {
    let total = [...this.byObjectId.values()].reduce((sum, entry) => sum + entry.estimatedBytes, 0);
    if (total <= this.maxAnimatedBytes) return;
    const candidates = [...this.byObjectId.entries()]
      .filter(([, entry]) => entry.animated !== undefined)
      .sort(([, left], [, right]) => left.lastUsed - right.lastUsed);
    for (const [objectId, entry] of candidates) {
      if (total <= this.maxAnimatedBytes) break;
      entry.animated?.dispose();
      this.byObjectId.delete(objectId);
      total -= entry.estimatedBytes;
    }
  }
}

/** Prepare an independent export lifetime, releasing partial work on failure or cancellation. */
export async function prepareExportStickerImageCache(
  prepare: (cache: StickerImageCache, signal: AbortSignal) => Promise<ReadonlySet<string>>,
  signal?: AbortSignal,
): Promise<{ readonly cache: StickerImageCache; readonly drawableIds: ReadonlySet<string> }> {
  const cache = new StickerImageCache();
  const preparation = new AbortController();
  let onAbort: (() => void) | undefined;
  try {
    signal?.throwIfAborted();
    const aborted =
      signal === undefined
        ? undefined
        : new Promise<never>((_resolve, reject) => {
            onAbort = () => {
              preparation.abort(signal.reason);
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          });
    // A synchronous preparation failure may happen before the race installs its handler.
    if (aborted !== undefined) void aborted.catch(() => undefined);
    const preparing = prepare(cache, preparation.signal);
    const drawableIds =
      aborted === undefined ? await preparing : await Promise.race([preparing, aborted]);
    signal?.throwIfAborted();
    return { cache, drawableIds };
  } catch (error) {
    preparation.abort(error);
    cache.clear();
    throw error;
  } finally {
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

function cropSignature(crop: CropInsets): string {
  return `${crop.left},${crop.top},${crop.right},${crop.bottom}`;
}

async function decodeBlobToRgba(blob: Blob, signal?: AbortSignal): Promise<StickerBitmap> {
  signal?.throwIfAborted();
  const bitmap = await createImageBitmap(blob);
  try {
    signal?.throwIfAborted();
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx === null) throw new Error('2d canvas unavailable for sticker decode');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0);
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return {
      width: image.width,
      height: image.height,
      data: image.data,
    };
  } finally {
    bitmap.close();
  }
}

function applyMatteAlpha(source: StickerBitmap, matte: StickerBitmap): StickerBitmap {
  const width = Math.min(source.width, matte.width);
  const height = Math.min(source.height, matte.height);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const si = (y * source.width + x) * 4;
      const mi = (y * matte.width + x) * 4;
      const di = (y * width + x) * 4;
      data[di] = source.data[si]!;
      data[di + 1] = source.data[si + 1]!;
      data[di + 2] = source.data[si + 2]!;
      // Use matte luminance as alpha (RemBG mask is typically white=keep).
      const m = matte.data[mi]!;
      data[di + 3] = Math.round((m / 255) * source.data[si + 3]!);
    }
  }
  return { width, height, data };
}
