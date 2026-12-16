import type { VideoClip } from '@joy-media/project-schema';
import { sampleTimelineMediaSource } from './timeline-media.js';

export interface FilmstripSourceIdentity {
  readonly sha256: string;
  readonly bytes: number;
  readonly streamIndex: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: 0 | 90 | 180 | 270;
  readonly crop: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly durationUs: number;
}
export interface ClipTile {
  readonly index: number;
  readonly leftPx: number;
  readonly widthPx: number;
  readonly localUs: number;
  readonly sourceUs: number;
  readonly ptsUs: number;
  readonly cacheKey: string;
}

export interface FilmstripTileGeometry {
  readonly effectiveAspect: number;
  readonly tileWidthPx: number;
  readonly totalTileCount: number;
}

/**
 * Derives aspect-aware tile width and total tile count from clip extent and verified
 * source crop/rotation geometry (zero fixed 26px stamp or 24-tile cap).
 */
export function describeFilmstripTileGeometry(
  clipWidthPx: number,
  tileHeightPx: number,
  identity: Pick<FilmstripSourceIdentity, 'rotation' | 'crop'>,
): FilmstripTileGeometry {
  if (
    !Number.isFinite(clipWidthPx) ||
    clipWidthPx <= 0 ||
    !Number.isFinite(tileHeightPx) ||
    tileHeightPx <= 0 ||
    !([0, 90, 180, 270] as number[]).includes(identity.rotation) ||
    identity.crop.width < 1 ||
    identity.crop.height < 1
  ) {
    throw new RangeError('Invalid filmstrip geometry');
  }
  const rotated = identity.rotation === 90 || identity.rotation === 270;
  const effectiveAspect = rotated
    ? identity.crop.height / identity.crop.width
    : identity.crop.width / identity.crop.height;
  const tileWidthPx = tileHeightPx * effectiveAspect;
  if (!Number.isFinite(tileWidthPx) || tileWidthPx <= 0) {
    throw new RangeError('Invalid filmstrip aspect');
  }
  const totalTileCount = Math.ceil(clipWidthPx / tileWidthPx);
  if (!Number.isSafeInteger(totalTileCount)) {
    throw new RangeError('Invalid filmstrip count');
  }
  return { effectiveAspect, tileWidthPx, totalTileCount };
}
/** Verified PTS list is supplied by the decoder, never inferred from nominal frame rate. */
export function planClipFilmstripTiles(
  clip: VideoClip,
  identity: FilmstripSourceIdentity,
  pts: readonly number[],
  options: {
    readonly clipWidthPx: number;
    readonly tileHeightPx: number;
    readonly viewportStartPx: number;
    readonly viewportEndPx: number;
    readonly overscan: number;
  },
): readonly ClipTile[] {
  const { clipWidthPx, tileHeightPx, viewportStartPx, viewportEndPx, overscan } = options;
  const crop = identity.crop;
  if (
    !/^[a-f0-9]{64}$/.test(identity.sha256) ||
    ![
      identity.bytes,
      identity.streamIndex,
      identity.durationUs,
      identity.width,
      identity.height,
      clip.startUs,
      clip.durationUs,
      clip.startUs + clip.durationUs,
    ].every(Number.isSafeInteger) ||
    identity.bytes < 1 ||
    identity.streamIndex < 0 ||
    identity.width < 1 ||
    identity.height < 1 ||
    identity.durationUs < 1 ||
    clip.startUs < 0 ||
    clip.durationUs < 1 ||
    !([0, 90, 180, 270] as number[]).includes(identity.rotation) ||
    ![crop.x, crop.y, crop.width, crop.height].every(Number.isSafeInteger) ||
    crop.x < 0 ||
    crop.y < 0 ||
    crop.width < 1 ||
    crop.height < 1 ||
    crop.x + crop.width > identity.width ||
    crop.y + crop.height > identity.height ||
    ![clipWidthPx, tileHeightPx, viewportStartPx, viewportEndPx].every(Number.isFinite) ||
    clipWidthPx <= 0 ||
    tileHeightPx <= 0 ||
    viewportEndPx < viewportStartPx ||
    !Number.isSafeInteger(overscan) ||
    overscan < 0 ||
    overscan > 16
  )
    throw new RangeError('Invalid filmstrip geometry');
  if (pts.length === 0 || pts.length > 1_000_000)
    throw new RangeError('Invalid presentation timestamps');
  let prior = -1;
  for (const value of pts) {
    if (!Number.isSafeInteger(value) || value <= prior || value >= identity.durationUs)
      throw new RangeError('Invalid presentation timestamps');
    prior = value;
  }
  if (viewportEndPx <= 0 || viewportStartPx >= clipWidthPx || viewportEndPx === viewportStartPx)
    return [];
  const rotated = identity.rotation === 90 || identity.rotation === 270;
  const aspect = rotated ? crop.height / crop.width : crop.width / crop.height;
  const tileWidth = tileHeightPx * aspect;
  if (!Number.isFinite(tileWidth) || tileWidth <= 0)
    throw new RangeError('Invalid filmstrip aspect');
  const count = Math.ceil(clipWidthPx / tileWidth);
  if (!Number.isSafeInteger(count)) throw new RangeError('Invalid filmstrip count');
  const start = Math.max(0, Math.min(count, Math.floor(viewportStartPx / tileWidth) - overscan));
  const end = Math.max(start, Math.min(count, Math.ceil(viewportEndPx / tileWidth) + overscan));
  if (end - start > 4096) throw new RangeError('Filmstrip viewport too large');
  const result: ClipTile[] = [];
  for (let index = start; index < end; index++) {
    const leftPx = index * tileWidth,
      widthPx = Math.min(tileWidth, clipWidthPx - leftPx);
    if (widthPx <= 0) break;
    const center = leftPx + widthPx / 2;
    const localUs = Math.min(
      clip.durationUs - 1,
      Math.max(0, Math.floor((center / clipWidthPx) * clip.durationUs)),
    );
    const sourceUs = sampleTimelineMediaSource({ ...clip, mappingClip: clip }, localUs);
    if (!Number.isSafeInteger(sourceUs) || sourceUs < 0 || sourceUs >= identity.durationUs)
      throw new RangeError('Filmstrip source outside verified duration');
    let low = 0,
      high = pts.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (pts[mid]! <= sourceUs) low = mid + 1;
      else high = mid;
    }
    if (low === 0) throw new RangeError('No verified frame for source time');
    const ptsUs = pts[low - 1]!;
    const cacheKey = JSON.stringify([
      identity.sha256,
      identity.bytes,
      identity.streamIndex,
      identity.durationUs,
      identity.width,
      identity.height,
      identity.rotation,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      ptsUs,
      tileHeightPx,
    ]);
    result.push({ index, leftPx, widthPx, localUs, sourceUs, ptsUs, cacheKey });
  }
  return result;
}
