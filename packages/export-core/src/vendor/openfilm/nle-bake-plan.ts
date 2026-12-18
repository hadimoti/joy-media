/*
 * Adapted from OpenFilm (commit da6c2f0, v0.5.7) — plugins/film/server/nle.mjs & plugins/film/lib/film-doc.mjs
 *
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

export interface FilmBox {
  readonly x: number;
  readonly y: number;
  readonly w?: number | undefined;
  readonly h?: number | undefined;
  readonly r?: number | undefined;
}

export interface NleStage {
  readonly w: number;
  readonly h: number;
}

export interface NleRate {
  readonly timebase: number;
  readonly ntsc: boolean;
  readonly fps: number;
}

export interface BasicMotion {
  readonly scale: number;
  readonly center: { readonly h: number; readonly v: number };
}

export type MotionPlanResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'motion'; readonly motion: BasicMotion }
  | { readonly kind: 'bake' };

/** Standard NLE sequence frame rates; 23.976, 29.97, and 59.94 map to NTSC timebases. */
export const NLE_FPS: readonly number[] = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];

/** Nearest standard NLE frame rate for `fps`. */
export const nleFps = (fps: number): number =>
  NLE_FPS.reduce((best, f) => (Math.abs(f - fps) < Math.abs(best - fps) ? f : best), 30);

/** Compute an exact integer or NTSC NLE rate (29.97 -> 30000/1001). */
export function nleRate(fps: number): NleRate {
  const base = Math.max(1, Math.round(fps));
  const ntsc =
    (base === 24 || base === 30 || base === 60) && Math.abs(fps - (base * 1000) / 1001) < 0.01;
  return ntsc
    ? { timebase: base, ntsc: true, fps: (base * 1000) / 1001 }
    : { timebase: base, ntsc: false, fps: base };
}

/** Seconds -> sequence frame index. */
export const toFrame = (sec: number, rate: NleRate): number => Math.round(sec * rate.fps);

/** Film seconds [at, end) as integer frames; back-to-back clips compute the exact same cut frame. */
export const frameSpan = (
  at: number,
  end: number,
  rate: NleRate,
): { readonly start: number; readonly end: number } => ({
  start: toFrame(at, rate),
  end: toFrame(end, rate),
});

/**
 * Spread overlapping items over non-overlapping lanes (by start frame, returning each item's
 * lane index in the input order). Back-to-back clips (`end === next.start`) share one lane.
 */
export function allocateLanes(
  items: readonly { readonly start: number; readonly end: number }[],
): number[] {
  const order = items.map((_, i) => i).sort((a, b) => items[a]!.start - items[b]!.start || a - b);
  const ends: number[] = [];
  const out = new Array<number>(items.length).fill(0);
  for (const i of order) {
    const item = items[i]!;
    let lane = ends.findIndex((end) => end <= item.start);
    if (lane < 0) {
      lane = ends.length;
      ends.push(item.end);
    } else {
      ends[lane] = item.end;
    }
    out[i] = lane;
  }
  return out;
}

const round6 = (n: number): number => {
  const r = Math.round(n * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
};

/** A tenth of a pixel: an edge within EDGE_PX of the frame boundary counts as flush. */
const EDGE_PX = 0.1;

/**
 * Where a clip's picture lands on the stage before rotation.
 * Videos and stills occupy their box (or full stage); pages fit whole inside their box centered.
 */
export function pictureRect(
  kind: 'page' | 'video' | 'still',
  own: { readonly w?: number | undefined; readonly h?: number | undefined } | null | undefined,
  stage: NleStage,
  box?: FilmBox,
): {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly r: number;
} {
  const ow = own?.w && own.w > 0 ? own.w : stage.w;
  const oh = own?.h && own.h > 0 ? own.h : stage.h;
  const b: FilmBox =
    box ??
    (kind === 'page'
      ? { x: (stage.w - ow) / 2, y: (stage.h - oh) / 2 }
      : { x: 0, y: 0, w: stage.w, h: stage.h });
  const bw = b.w ?? (b.h != null ? (b.h * ow) / oh : ow);
  const bh = b.h ?? (b.w != null ? (b.w * oh) / ow : oh);
  if (kind !== 'page') return { x: b.x, y: b.y, w: bw, h: bh, r: b.r ?? 0 };
  const k = Math.min(bw / ow, bh / oh);
  const w = ow * k;
  const h = oh * k;
  return { x: b.x + (bw - w) / 2, y: b.y + (bh - h) / 2, w, h, r: b.r ?? 0 };
}

function objectOffset(
  position: string | undefined,
  roomX: number,
  roomY: number,
): { readonly x: number; readonly y: number } | null {
  const parts = String(position ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length > 2) return null;
  const x = parts[0] ?? '50%';
  const y = parts[1] ?? '50%';
  const along = (v: string, room: number): number | null => {
    const m = /^(-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(%|px)?$/i.exec(v);
    if (!m || (!m[2] && Number(m[1]) !== 0)) return null;
    return m[2] === '%' ? (room * Number(m[1])) / 100 : Number(m[1]);
  };
  const dx = along(x, roomX);
  const dy = along(y, roomY);
  return dx == null || dy == null ? null : { x: dx, y: dy };
}

/**
 * Plan whether a footage or still clip's placement can be expressed as NLE Basic Motion
 * (uniform scale + normalized center offset) or must be baked into a rendered alpha MOV.
 * Rotations, unknown dimensions, non-contain/cover fits, or cropped inset covers return `'bake'`.
 */
export function containMotion(
  natural: { readonly w?: number | undefined; readonly h?: number | undefined },
  stage: NleStage,
  box?: FilmBox,
  look: { readonly fit?: string | undefined; readonly position?: string | undefined } = {},
): MotionPlanResult {
  const nw = natural.w ?? 0;
  const nh = natural.h ?? 0;
  const fit = look.fit ?? 'contain';
  if (
    !(nw > 0 && nh > 0) ||
    Math.abs(box?.r ?? 0) > 1e-6 ||
    (fit !== 'contain' && fit !== 'cover')
  ) {
    return { kind: 'bake' };
  }
  const rect = pictureRect('video', { w: nw, h: nh }, stage, box);
  const k = (fit === 'cover' ? Math.max : Math.min)(rect.w / nw, rect.h / nh);
  const pw = nw * k;
  const ph = nh * k;
  const offset = objectOffset(look.position, rect.w - pw, rect.h - ph);
  if (!offset) return { kind: 'bake' };
  const spills = pw > rect.w + EDGE_PX || ph > rect.h + EDGE_PX;
  const overFrame =
    rect.x <= EDGE_PX &&
    rect.y <= EDGE_PX &&
    rect.x + rect.w >= stage.w - EDGE_PX &&
    rect.y + rect.h >= stage.h - EDGE_PX;
  if (spills && !overFrame) return { kind: 'bake' };
  const cx = rect.x + offset.x + pw / 2;
  const cy = rect.y + offset.y + ph / 2;
  const scale = round6(k * 100);
  const center = {
    h: round6((cx - stage.w / 2) / stage.w),
    v: round6((cy - stage.h / 2) / stage.h),
  };
  if (Math.abs(scale - 100) < 1e-4 && center.h === 0 && center.v === 0) return { kind: 'none' };
  return { kind: 'motion', motion: { scale, center } };
}

/**
 * Plan where an HTML scene / nested page of dimensions `own` lands on `stage` as Basic Motion,
 * or `'bake'` when rotated or sized invalidly.
 */
export function pageMotion(
  own: { readonly w: number; readonly h: number },
  stage: NleStage,
  box?: FilmBox,
): MotionPlanResult {
  if (!(own.w > 0 && own.h > 0) || Math.abs(box?.r ?? 0) > 1e-6) return { kind: 'bake' };
  const rect = pictureRect('page', own, stage, box);
  const scale = round6((rect.w / own.w) * 100);
  const center = {
    h: round6((rect.x + rect.w / 2 - stage.w / 2) / stage.w),
    v: round6((rect.y + rect.h / 2 - stage.h / 2) / stage.h),
  };
  if (Math.abs(scale - 100) < 1e-4 && center.h === 0 && center.v === 0) return { kind: 'none' };
  return { kind: 'motion', motion: { scale, center } };
}

/**
 * Sanitize an export filename stem within an 80-UTF-16-unit budget without splitting
 * supplementary surrogate pairs (preventing disk/JSON filename mismatches).
 */
export function exportStem(name: string): string {
  return (
    name
      // eslint-disable-next-line no-control-regex
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
      .replace(/[\uD800-\uDFFF]/gu, '')
  );
}

/**
 * Case-folding key that prevents collisions on case-insensitive macOS/Windows volumes
 * (including combining marks and sharp-s / ligatures).
 */
export function exportNameKey(name: string): string {
  return name.normalize('NFD').toLowerCase().toUpperCase().normalize('NFC');
}
