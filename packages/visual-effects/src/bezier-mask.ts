import { rectangleMaskGeometry } from './rectangle-mask.js';

/** Four cubic segments, flattened at a fixed grid shared by all renderers. */
export const BEZIER_MASK_POINTS = 32;
const DEFAULTS = [
  [0.5, 0, 0.22386, 0, 0.77614, 0],
  [1, 0.5, 1, 0.22386, 1, 0.77614],
  [0.5, 1, 0.77614, 1, 0.22386, 1],
  [0, 0.5, 0, 0.77614, 0, 0.22386],
] as const;
export const BEZIER_MASK_DEFAULTS = DEFAULTS;
export function bezierMaskGeometry(
  params: Readonly<Record<string, number>>,
  width: number,
  height: number,
) {
  const box = rectangleMaskGeometry(params, width, height);
  const left = box.centerX - box.halfWidth,
    top = box.centerY - box.halfHeight;
  const anchors = DEFAULTS.map((fallback, index) =>
    fallback.map((initial, field) => {
      const key = `p${index + 1}${['x', 'y', 'inX', 'inY', 'outX', 'outY'][field]}`;
      const raw = params[key];
      const value =
        raw !== undefined && Number.isFinite(raw) ? Math.max(-1, Math.min(2, raw)) : initial;
      return field % 2 === 0 ? left + value * box.halfWidth * 2 : top + value * box.halfHeight * 2;
    }),
  );
  const points = new Float32Array(BEZIER_MASK_POINTS * 2);
  for (let edge = 0; edge < 4; edge++) {
    const a = anchors[edge]!,
      b = anchors[(edge + 1) % 4]!;
    for (let step = 0; step < 8; step++) {
      const t = step / 8,
        s = 1 - t,
        at = (edge * 8 + step) * 2;
      points[at] = s ** 3 * a[0]! + 3 * s * s * t * a[4]! + 3 * s * t * t * b[2]! + t ** 3 * b[0]!;
      points[at + 1] =
        s ** 3 * a[1]! + 3 * s * s * t * a[5]! + 3 * s * t * t * b[3]! + t ** 3 * b[1]!;
    }
  }
  return { points, feather: box.feather };
}

/** Even-odd fill and the nearest polygon edge create an inward smooth feather. */
export function bezierMaskAlpha(
  geometry: ReturnType<typeof bezierMaskGeometry>,
  x: number,
  y: number,
): number {
  let inside = false,
    minimum = Infinity;
  const { points } = geometry;
  for (let index = 0; index < BEZIER_MASK_POINTS; index++) {
    const next = (index + 1) % BEZIER_MASK_POINTS;
    const ax = points[index * 2]!,
      ay = points[index * 2 + 1]!,
      bx = points[next * 2]!,
      by = points[next * 2 + 1]!;
    const dx = bx - ax,
      dy = by - ay,
      length = dx * dx + dy * dy;
    const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length));
    minimum = Math.min(minimum, Math.hypot(x - ax - t * dx, y - ay - t * dy));
    if (ay > y !== by > y && x < ax + ((y - ay) * dx) / dy) inside = !inside;
  }
  if (!inside || minimum === 0) return 0;
  if (geometry.feather <= 0) return 1;
  const t = Math.min(1, minimum / geometry.feather);
  return t * t * (3 - 2 * t);
}
