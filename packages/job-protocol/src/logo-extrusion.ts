import {
  validateSceneDocumentV1,
  type SceneDocumentV1,
  type SceneMaterialV1,
  type SceneMeshGeometryV1,
  type SceneVector3,
} from '@joy-media/project-schema';

export type Vec2 = readonly [number, number];

export interface LogoLoop2D {
  readonly id: string;
  readonly kind: 'outer' | 'hole';
  readonly parentOuterId?: string;
  /** Ordered 2D points in normalized XY scene coordinates (longest image edge = 1.0). */
  readonly points: readonly Vec2[];
}

export interface EditableLogoContour2D {
  readonly schemaVersion: 1;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly alphaThreshold: number;
  readonly extrusionDepth: number;
  readonly bevelSize: number;
  readonly loops: readonly LogoLoop2D[];
}

export interface ExtrudedLogoMeshResult {
  readonly mesh: SceneMeshGeometryV1;
  readonly outerLoopCount: number;
  readonly holeLoopCount: number;
  readonly triangleCount: number;
  readonly vertexCount: number;
  readonly effectiveBevelInset: number;
  readonly boundingBox: {
    readonly min: SceneVector3;
    readonly max: SceneVector3;
  };
}

interface DirectedGridEdge {
  readonly sx: number;
  readonly sy: number;
  readonly ex: number;
  readonly ey: number;
  used: boolean;
}

function signedArea2D(points: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function pointInPolygon2D(px: number, py: number, polygon: readonly Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i]![0];
    const yi = polygon[i]![1];
    const xj = polygon[j]![0];
    const yj = polygon[j]![1];
    const intersects = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 0) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function interiorSamplePoint(points: readonly Vec2[]): Vec2 {
  const n = points.length;
  for (let i = 0; i < n; i += 1) {
    const prev = points[(i - 1 + n) % n]!;
    const curr = points[i]!;
    const next = points[(i + 1) % n]!;
    const mx = (prev[0] + curr[0] + next[0]) / 3;
    const my = (prev[1] + curr[1] + next[1]) / 3;
    if (pointInPolygon2D(mx, my, points)) return [mx, my];
  }
  return points[0]!;
}

function removeCollinearLoopPoints(points: readonly [number, number][]): [number, number][] {
  if (points.length <= 3) return points.slice();
  const filtered: [number, number][] = [];
  for (let i = 0; i < points.length; i += 1) {
    const prev = points[(i - 1 + points.length) % points.length]!;
    const curr = points[i]!;
    const next = points[(i + 1) % points.length]!;
    const dx1 = curr[0] - prev[0];
    const dy1 = curr[1] - prev[1];
    const dx2 = next[0] - curr[0];
    const dy2 = next[1] - curr[1];
    const cross = dx1 * dy2 - dy1 * dx2;
    const dot = dx1 * dx2 + dy1 * dy2;
    if (Math.abs(cross) <= 1e-10 && dot >= 0) continue;
    filtered.push(curr);
  }
  return filtered.length >= 3 ? filtered : points.slice();
}

function pointSegmentDistance(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function rdpOpenRange(
  points: readonly Vec2[],
  startIdx: number,
  endIdx: number,
  epsilon: number,
  keep: Uint8Array,
): void {
  if (endIdx <= startIdx + 1) return;
  let maxDist = -1;
  let maxIdx = -1;
  const a = points[startIdx]!;
  const b = points[endIdx]!;
  for (let i = startIdx + 1; i < endIdx; i += 1) {
    const d = pointSegmentDistance(points[i]!, a, b);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist > epsilon && maxIdx !== -1) {
    keep[maxIdx] = 1;
    rdpOpenRange(points, startIdx, maxIdx, epsilon, keep);
    rdpOpenRange(points, maxIdx, endIdx, epsilon, keep);
  }
}

function simplifyClosedLoop(
  points: readonly [number, number][],
  epsilon: number,
): [number, number][] {
  if (points.length <= 4 || epsilon <= 0) return points.slice();
  const n = points.length;
  // Anchor on two antipodal/extremal vertices so closed-loop simplification stays symmetric.
  let minIdx = 0;
  let maxIdx = 0;
  for (let i = 1; i < n; i += 1) {
    const p = points[i]!;
    const pMin = points[minIdx]!;
    const pMax = points[maxIdx]!;
    if (p[0] < pMin[0] || (p[0] === pMin[0] && p[1] < pMin[1])) minIdx = i;
    if (p[0] > pMax[0] || (p[0] === pMax[0] && p[1] > pMax[1])) maxIdx = i;
  }
  if (minIdx === maxIdx) return points.slice();

  const rotated: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    rotated.push(points[(minIdx + i) % n]!);
  }
  const splitIdx = (maxIdx - minIdx + n) % n;
  const closed = [...rotated, rotated[0]!];
  const keep = new Uint8Array(closed.length);
  keep[0] = 1;
  keep[splitIdx] = 1;
  keep[closed.length - 1] = 1;
  rdpOpenRange(closed, 0, splitIdx, epsilon, keep);
  rdpOpenRange(closed, splitIdx, closed.length - 1, epsilon, keep);
  const out: [number, number][] = [];
  for (let i = 0; i < rotated.length; i += 1) {
    if (keep[i] === 1) out.push([rotated[i]![0], rotated[i]![1]]);
  }
  return out.length >= 3 ? out : points.slice();
}

function normalizeClosedLoop(points: readonly Vec2[]): [number, number][] {
  const dedup: [number, number][] = [];
  for (const pt of points) {
    const prev = dedup[dedup.length - 1];
    if (prev !== undefined && Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) <= 1e-9) continue;
    dedup.push([pt[0], pt[1]]);
  }
  if (
    dedup.length > 1 &&
    Math.hypot(
      dedup[0]![0] - dedup[dedup.length - 1]![0],
      dedup[0]![1] - dedup[dedup.length - 1]![1],
    ) <= 1e-9
  ) {
    dedup.pop();
  }
  return removeCollinearLoopPoints(dedup);
}

/**
 * Extract closed outer & interior hole contour loops from a decoded RGBA image
 * buffer completely offline. Enforces `maxInputPixels` before allocation.
 */
export function extractLogoContoursFromRgba(input: {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array | Uint8ClampedArray;
  readonly alphaThreshold: number;
  readonly maxInputPixels: number;
  readonly extrusionDepth: number;
  readonly bevelSize: number;
  readonly simplifyTolerancePx?: number;
}): EditableLogoContour2D {
  const { width, height, rgba, alphaThreshold, maxInputPixels, extrusionDepth, bevelSize } = input;
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new RangeError(`Invalid RGBA dimensions ${width}x${height}.`);
  }
  const totalPixels = width * height;
  if (!Number.isSafeInteger(maxInputPixels) || maxInputPixels < 1 || totalPixels > maxInputPixels) {
    throw new RangeError(
      `Image pixel count ${totalPixels} exceeds maxInputPixels (${maxInputPixels}).`,
    );
  }
  if (rgba.byteLength < totalPixels * 4) {
    throw new RangeError('RGBA buffer is smaller than width * height * 4.');
  }

  const fg = new Uint8Array(totalPixels);
  let fgCount = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    if ((rgba[i * 4 + 3] ?? 0) >= alphaThreshold) {
      fg[i] = 1;
      fgCount += 1;
    }
  }
  if (fgCount === 0) {
    throw new RangeError('No foreground pixels exceed alphaThreshold in the source image.');
  }

  const isFg = (x: number, y: number): boolean =>
    x >= 0 && x < width && y >= 0 && y < height && fg[y * width + x] === 1;

  // Directed crack edges keeping foreground on the left (CCW outer, CW hole in Y-up).
  const edges: DirectedGridEdge[] = [];
  const outgoingByKey = new Map<number, DirectedGridEdge[]>();
  const vertKey = (x: number, y: number): number => y * (width + 1) + x;
  const pushEdge = (sx: number, sy: number, ex: number, ey: number): void => {
    const edge: DirectedGridEdge = { sx, sy, ex, ey, used: false };
    edges.push(edge);
    const key = vertKey(sx, sy);
    const list = outgoingByKey.get(key);
    if (list === undefined) outgoingByKey.set(key, [edge]);
    else list.push(edge);
  };

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!isFg(x, y)) continue;
      if (!isFg(x, y + 1)) pushEdge(x, y + 1, x + 1, y + 1);
      if (!isFg(x + 1, y)) pushEdge(x + 1, y + 1, x + 1, y);
      if (!isFg(x, y - 1)) pushEdge(x + 1, y, x, y);
      if (!isFg(x - 1, y)) pushEdge(x, y, x, y + 1);
    }
  }

  const rawLoops: [number, number][][] = [];
  // Saddle resolution: at diagonal touch vertices, turn sharply left in Y-up (around foreground)
  // so every loop remains strictly simple without figure-8 crossings.
  const pickNextEdge = (
    cur: DirectedGridEdge,
    candidates: readonly DirectedGridEdge[],
  ): DirectedGridEdge | undefined => {
    const dx = cur.ex - cur.sx;
    const dy = cur.ey - cur.sy; // image space (Y down)
    // In image coords, "turn left around foreground" means prefer (dy, -dx) -> (-dx,-dy)?
    // Wait: let's map image direction (dx, dy) to Y-up (dx, -dy):
    // Turning left (CCW +90 deg) in Y-up: (ux, uy) -> (-uy, ux), which in image coords (ux, -uy) -> (dy, -dx).
    // Check: arriving right (1,0) along bottom of pixel (x-1, y-1) -> prefer up (0, -1) = (dy=0, -dx=-1)!
    const leftTurnDx = dy;
    const leftTurnDy = -dx;
    let fallback: DirectedGridEdge | undefined;
    for (const cand of candidates) {
      if (cand.used) continue;
      const cdx = cand.ex - cand.sx;
      const cdy = cand.ey - cand.sy;
      if (cdx === leftTurnDx && cdy === leftTurnDy) return cand;
      if (fallback === undefined) fallback = cand;
    }
    return fallback;
  };

  for (const startEdge of edges) {
    if (startEdge.used) continue;
    const loopPts: [number, number][] = [];
    let current: DirectedGridEdge | undefined = startEdge;
    while (current !== undefined && !current.used) {
      current.used = true;
      loopPts.push([current.sx, current.sy]);
      if (current.ex === startEdge.sx && current.ey === startEdge.sy) break;
      const candidates = outgoingByKey.get(vertKey(current.ex, current.ey)) ?? [];
      current = pickNextEdge(current, candidates);
    }
    if (loopPts.length >= 4) {
      rawLoops.push(loopPts);
    }
  }

  // Clamp simplification tolerance <= 0.45 px so distinct orthogonal features never cross.
  const tolerancePx = Math.max(0, Math.min(0.45, input.simplifyTolerancePx ?? 0.42));
  const longestEdge = Math.max(width, height);
  const scale = 1 / longestEdge;

  const classified: {
    readonly loop: [number, number][];
    readonly area: number;
    readonly isOuter: boolean;
  }[] = [];

  for (const raw of rawLoops) {
    const noCollinear = removeCollinearLoopPoints(raw);
    const simplified = simplifyClosedLoop(noCollinear, tolerancePx);
    const normalized: [number, number][] = simplified.map(([gx, gy]) => [
      (gx - width / 2) * scale,
      (height / 2 - gy) * scale,
    ]);
    const cleaned = normalizeClosedLoop(normalized);
    if (cleaned.length < 3) continue;
    const area = signedArea2D(cleaned);
    if (Math.abs(area) <= 1e-12) continue;
    classified.push({
      loop: cleaned,
      area,
      isOuter: area > 0,
    });
  }

  return classifyLogoLoopHierarchy({
    imageWidth: width,
    imageHeight: height,
    alphaThreshold,
    extrusionDepth,
    bevelSize,
    loopsWithArea: classified,
  });
}

function classifyLogoLoopHierarchy(options: {
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly alphaThreshold: number;
  readonly extrusionDepth: number;
  readonly bevelSize: number;
  readonly loopsWithArea: readonly {
    readonly loop: [number, number][];
    readonly area: number;
    readonly isOuter: boolean;
  }[];
}): EditableLogoContour2D {
  const outers = options.loopsWithArea
    .filter((entry) => entry.isOuter)
    .sort((a, b) => b.area - a.area)
    .map((entry, idx) => ({ ...entry, id: `outer-${idx + 1}` }));
  const holes = options.loopsWithArea
    .filter((entry) => !entry.isOuter)
    .sort((a, b) => Math.abs(b.area) - Math.abs(a.area));

  const loops: LogoLoop2D[] = outers.map((outer) => ({
    id: outer.id,
    kind: 'outer' as const,
    points: outer.loop,
  }));

  holes.forEach((hole, idx) => {
    const sample = interiorSamplePoint(hole.loop);
    // Find smallest-area outer polygon strictly containing this hole.
    let parentOuterId: string | undefined;
    let bestArea = Number.POSITIVE_INFINITY;
    for (const outer of outers) {
      if (outer.area > Math.abs(hole.area) && pointInPolygon2D(sample[0], sample[1], outer.loop)) {
        if (outer.area < bestArea) {
          bestArea = outer.area;
          parentOuterId = outer.id;
        }
      }
    }
    if (parentOuterId !== undefined) {
      loops.push({
        id: `hole-${idx + 1}`,
        kind: 'hole',
        parentOuterId,
        points: hole.loop,
      });
    }
  });

  return {
    schemaVersion: 1,
    imageWidth: options.imageWidth,
    imageHeight: options.imageHeight,
    alphaThreshold: options.alphaThreshold,
    extrusionDepth: options.extrusionDepth,
    bevelSize: options.bevelSize,
    loops,
  };
}

/**
 * Parse a simple offline SVG path (`M/m/L/l/H/h/V/v/Q/q/C/c/Z/z`) into normalized
 * `EditableLogoContour2D` loops with automatic outer/hole orientation.
 */
export function logoContoursFromSvgPath(
  svgPathData: string,
  options: {
    readonly extrusionDepth?: number;
    readonly bevelSize?: number;
    readonly curveSteps?: number;
  } = {},
): EditableLogoContour2D {
  const tokens = svgPathData.match(/[A-Za-z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  const subpaths: [number, number][][] = [];
  let current: [number, number][] = [];
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let idx = 0;
  let cmd = '';
  const curveSteps = Math.max(2, Math.min(24, options.curveSteps ?? 8));
  const nextNum = (): number => {
    const raw = tokens[idx++];
    const val = raw !== undefined ? Number(raw) : Number.NaN;
    if (!Number.isFinite(val)) throw new RangeError('Invalid numeric coordinate in SVG path');
    return val;
  };
  const isCmd = (tok: string | undefined): tok is string =>
    tok !== undefined && /^[A-Za-z]$/.test(tok);

  while (idx < tokens.length) {
    if (isCmd(tokens[idx])) {
      cmd = tokens[idx++]!;
    } else if (cmd === '') {
      throw new RangeError('SVG path must begin with a command');
    }
    const rel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();
    if (upper === 'Z') {
      if (current.length >= 3) subpaths.push(current);
      current = [];
      cx = sx;
      cy = sy;
      cmd = '';
      continue;
    }
    if (upper === 'M') {
      if (current.length >= 3) subpaths.push(current);
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      cx = x;
      cy = y;
      sx = x;
      sy = y;
      current = [[x, -y]];
      cmd = rel ? 'l' : 'L';
      continue;
    }
    if (upper === 'L') {
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      cx = x;
      cy = y;
      current.push([x, -y]);
      continue;
    }
    if (upper === 'H') {
      const x = nextNum() + (rel ? cx : 0);
      cx = x;
      current.push([x, -cy]);
      continue;
    }
    if (upper === 'V') {
      const y = nextNum() + (rel ? cy : 0);
      cy = y;
      current.push([cx, -y]);
      continue;
    }
    if (upper === 'Q') {
      const x1 = nextNum() + (rel ? cx : 0);
      const y1 = nextNum() + (rel ? cy : 0);
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      for (let s = 1; s <= curveSteps; s += 1) {
        const t = s / curveSteps;
        const omt = 1 - t;
        const px = omt * omt * cx + 2 * omt * t * x1 + t * t * x;
        const py = omt * omt * cy + 2 * omt * t * y1 + t * t * y;
        current.push([px, -py]);
      }
      cx = x;
      cy = y;
      continue;
    }
    if (upper === 'C') {
      const x1 = nextNum() + (rel ? cx : 0);
      const y1 = nextNum() + (rel ? cy : 0);
      const x2 = nextNum() + (rel ? cx : 0);
      const y2 = nextNum() + (rel ? cy : 0);
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      for (let s = 1; s <= curveSteps; s += 1) {
        const t = s / curveSteps;
        const omt = 1 - t;
        const px =
          omt * omt * omt * cx + 3 * omt * omt * t * x1 + 3 * omt * t * t * x2 + t * t * t * x;
        const py =
          omt * omt * omt * cy + 3 * omt * omt * t * y1 + 3 * omt * t * t * y2 + t * t * t * y;
        current.push([px, -py]);
      }
      cx = x;
      cy = y;
      continue;
    }
    throw new RangeError(`Unsupported SVG path command "${cmd}"`);
  }
  if (current.length >= 3) subpaths.push(current);
  if (subpaths.length === 0) throw new RangeError('SVG path produced no closed polygon contours');

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const poly of subpaths) {
    for (const [x, y] of poly) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const span = Math.max(1e-6, maxX - minX, maxY - minY);
  const midX = (minX + maxX) * 0.5;
  const midY = (minY + maxY) * 0.5;
  const normalizedPolys = subpaths
    .map((poly) =>
      normalizeClosedLoop(poly.map(([x, y]) => [(x - midX) / span, (y - midY) / span])),
    )
    .filter((poly) => poly.length >= 3 && Math.abs(signedArea2D(poly)) > 1e-10);

  // Determine even-odd nesting depth to assign CCW outer vs CW hole winding.
  const absAreas = normalizedPolys.map((poly) => Math.abs(signedArea2D(poly)));
  const loopsWithArea = normalizedPolys.map((poly, i) => {
    const sample = interiorSamplePoint(poly);
    const myArea = absAreas[i]!;
    let depth = 0;
    for (let j = 0; j < normalizedPolys.length; j += 1) {
      if (
        i !== j &&
        absAreas[j]! > myArea &&
        pointInPolygon2D(sample[0], sample[1], normalizedPolys[j]!)
      ) {
        depth += 1;
      }
    }
    const wantOuter = depth % 2 === 0;
    const area = signedArea2D(poly);
    const oriented =
      (wantOuter && area < 0) || (!wantOuter && area > 0) ? poly.slice().reverse() : poly;
    return {
      loop: oriented,
      area: signedArea2D(oriented),
      isOuter: wantOuter,
    };
  });

  return classifyLogoLoopHierarchy({
    imageWidth: 1000,
    imageHeight: 1000,
    alphaThreshold: 128,
    extrusionDepth: options.extrusionDepth ?? 0.2,
    bevelSize: options.bevelSize ?? 0.02,
    loopsWithArea,
  });
}

/** Immutably move one vertex in an editable logo contour loop. */
export function updateLogoContourVertex(
  contour: EditableLogoContour2D,
  loopId: string,
  vertexIndex: number,
  point: Vec2,
): EditableLogoContour2D {
  if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
    throw new RangeError('Logo contour vertex coordinates must be finite.');
  }
  let found = false;
  const loops = contour.loops.map((loop) => {
    if (loop.id !== loopId) return loop;
    found = true;
    if (
      !Number.isSafeInteger(vertexIndex) ||
      vertexIndex < 0 ||
      vertexIndex >= loop.points.length
    ) {
      throw new RangeError(`Vertex index ${vertexIndex} out of range for loop "${loopId}".`);
    }
    const nextPoints = loop.points.map((pt, idx) =>
      idx === vertexIndex ? ([point[0], point[1]] as const) : pt,
    );
    return { ...loop, points: nextPoints };
  });
  if (!found) {
    throw new RangeError(`Unknown logo contour loop "${loopId}".`);
  }
  return { ...contour, loops };
}

function segmentsIntersectProperly(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const orient = (p: Vec2, q: Vec2, r: Vec2) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return (
    ((o1 > 1e-11 && o2 < -1e-11) || (o1 < -1e-11 && o2 > 1e-11)) &&
    ((o3 > 1e-11 && o4 < -1e-11) || (o3 < -1e-11 && o4 > 1e-11))
  );
}

function pointInTri2D(p: Vec2, a: Vec2, b: Vec2, c: Vec2): boolean {
  const c1 = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const c2 = (c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0]);
  const c3 = (a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0]);
  return c1 >= -1e-11 && c2 >= -1e-11 && c3 >= -1e-11;
}

/** Merge CW holes into a CCW outer loop using mutually-visible horizontal ray bridges. */
function bridgeHolesIntoOuter(outer: readonly Vec2[], holes: readonly (readonly Vec2[])[]): Vec2[] {
  let merged = outer.slice();
  const sortedHoles = holes
    .slice()
    .map((hole) => {
      let maxIdx = 0;
      for (let i = 1; i < hole.length; i += 1) {
        if (hole[i]![0] > hole[maxIdx]![0]) maxIdx = i;
      }
      return { hole, maxIdx, maxX: hole[maxIdx]![0] };
    })
    .sort((a, b) => b.maxX - a.maxX);

  for (const { hole, maxIdx } of sortedHoles) {
    const M = hole[maxIdx]!;
    let bestT = Number.POSITIVE_INFINITY;
    let bestEdgeIdx = -1;
    let bestIx = M[0];
    for (let i = 0; i < merged.length; i += 1) {
      const a = merged[i]!;
      const b = merged[(i + 1) % merged.length]!;
      const minY = Math.min(a[1], b[1]);
      const maxY = Math.max(a[1], b[1]);
      if (M[1] < minY - 1e-11 || M[1] > maxY + 1e-11 || Math.abs(a[1] - b[1]) <= 1e-12) continue;
      // Only consider edges where interior is to the left (downward-crossing or upward-crossing from left)
      const u = (M[1] - a[1]) / (b[1] - a[1]);
      if (u < -1e-9 || u > 1 + 1e-9) continue;
      const ix = a[0] + u * (b[0] - a[0]);
      if (ix >= M[0] - 1e-9 && ix - M[0] < bestT) {
        bestT = ix - M[0];
        bestEdgeIdx = i;
        bestIx = ix;
      }
    }

    let bridgeIdx = 0;
    if (bestEdgeIdx >= 0) {
      const a = merged[bestEdgeIdx]!;
      const b = merged[(bestEdgeIdx + 1) % merged.length]!;
      const P = a[0] >= b[0] ? a : b;
      let pIdx = a[0] >= b[0] ? bestEdgeIdx : (bestEdgeIdx + 1) % merged.length;
      const I: Vec2 = [bestIx, M[1]];
      let minAngle = Number.POSITIVE_INFINITY;
      let reflexIdx = -1;
      for (let i = 0; i < merged.length; i += 1) {
        const V = merged[i]!;
        if (V[0] < M[0] - 1e-9) continue;
        // Check strictly inside triangle (M, I, P)
        const areaMip = (I[0] - M[0]) * (P[1] - M[1]) - (I[1] - M[1]) * (P[0] - M[0]);
        const inside = areaMip >= 0 ? pointInTri2D(V, M, I, P) : pointInTri2D(V, M, P, I);
        if (inside && i !== pIdx) {
          const ang = Math.atan2(Math.abs(V[1] - M[1]), Math.max(1e-12, V[0] - M[0]));
          if (ang < minAngle) {
            minAngle = ang;
            reflexIdx = i;
          }
        }
      }
      if (reflexIdx >= 0) pIdx = reflexIdx;
      bridgeIdx = pIdx;
    } else {
      // Fallback: nearest visible outer vertex
      let minDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < merged.length; i += 1) {
        const d = Math.hypot(merged[i]![0] - M[0], merged[i]![1] - M[1]);
        if (d < minDist) {
          minDist = d;
          bridgeIdx = i;
        }
      }
    }

    const rotatedHole: Vec2[] = [];
    for (let k = 0; k < hole.length; k += 1) {
      rotatedHole.push(hole[(maxIdx + k) % hole.length]!);
    }
    const bridgePt = merged[bridgeIdx]!;
    merged = [
      ...merged.slice(0, bridgeIdx + 1),
      ...rotatedHole,
      M,
      bridgePt,
      ...merged.slice(bridgeIdx + 1),
    ];
  }
  return merged;
}

/** Deterministic ear-clipping triangulation of a simple CCW 2D polygon (may include hole bridges). */
function triangulatePolygonCCW(vertices: readonly Vec2[]): [number, number, number][] {
  const n = vertices.length;
  if (n < 3) return [];
  const active = Array.from({ length: n }, (_, i) => i);
  const tris: [number, number, number][] = [];
  let guard = 0;
  const maxSteps = n * n + 100;

  while (active.length > 3 && guard < maxSteps) {
    guard += 1;
    let clipped = false;
    const len = active.length;
    for (let i = 0; i < len; i += 1) {
      const iPrev = active[(i - 1 + len) % len]!;
      const iCurr = active[i]!;
      const iNext = active[(i + 1) % len]!;
      const a = vertices[iPrev]!;
      const b = vertices[iCurr]!;
      const c = vertices[iNext]!;
      const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (cross <= 1e-12) continue;

      let containsOther = false;
      for (let j = 0; j < len; j += 1) {
        const idx = active[j]!;
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        const p = vertices[idx]!;
        // Ignore bridge-coincident vertices
        if (
          (Math.abs(p[0] - a[0]) <= 1e-11 && Math.abs(p[1] - a[1]) <= 1e-11) ||
          (Math.abs(p[0] - b[0]) <= 1e-11 && Math.abs(p[1] - b[1]) <= 1e-11) ||
          (Math.abs(p[0] - c[0]) <= 1e-11 && Math.abs(p[1] - c[1]) <= 1e-11)
        ) {
          continue;
        }
        if (pointInTri2D(p, a, b, c)) {
          containsOther = true;
          break;
        }
      }
      if (!containsOther) {
        tris.push([iPrev, iCurr, iNext]);
        active.splice(i, 1);
        clipped = true;
        break;
      }
    }
    if (!clipped) {
      // Relaxed ear fallback for near-collinear bridge edges
      let bestIdx = -1;
      let bestCross = -Infinity;
      for (let i = 0; i < len; i += 1) {
        const a = vertices[active[(i - 1 + len) % len]!]!;
        const b = vertices[active[i]!]!;
        const c = vertices[active[(i + 1) % len]!]!;
        const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if (cross > bestCross) {
          bestCross = cross;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      tris.push([
        active[(bestIdx - 1 + len) % len]!,
        active[bestIdx]!,
        active[(bestIdx + 1) % len]!,
      ]);
      active.splice(bestIdx, 1);
    }
  }
  if (active.length === 3) {
    const a = vertices[active[0]!]!;
    const b = vertices[active[1]!]!;
    const c = vertices[active[2]!]!;
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(cross) > 1e-14) {
      tris.push(
        cross > 0 ? [active[0]!, active[1]!, active[2]!] : [active[0]!, active[2]!, active[1]!],
      );
    }
  }
  return tris;
}

function computeInsetLoopPoints(
  loop: readonly Vec2[],
  inset: number,
): {
  readonly points: Vec2[];
  readonly valid: boolean;
} {
  if (inset <= 1e-9) return { points: loop.slice(), valid: true };
  const n = loop.length;
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const pPrev = loop[(i - 1 + n) % n]!;
    const pCurr = loop[i]!;
    const pNext = loop[(i + 1) % n]!;
    const e1x = pCurr[0] - pPrev[0];
    const e1y = pCurr[1] - pPrev[1];
    const l1 = Math.hypot(e1x, e1y) || 1;
    const n1x = -e1y / l1;
    const n1y = e1x / l1;

    const e2x = pNext[0] - pCurr[0];
    const e2y = pNext[1] - pCurr[1];
    const l2 = Math.hypot(e2x, e2y) || 1;
    const n2x = -e2y / l2;
    const n2y = e2x / l2;

    const bx = n1x + n2x;
    const by = n1y + n2y;
    const bLen = Math.hypot(bx, by);
    if (bLen < 1e-6) {
      out.push([pCurr[0] + n1x * inset, pCurr[1] + n1y * inset]);
    } else {
      const ux = bx / bLen;
      const uy = by / bLen;
      const denom = Math.max(0.4, ux * n1x + uy * n1y);
      const miter = Math.min(inset * 1.8, inset / denom);
      out.push([pCurr[0] + ux * miter, pCurr[1] + uy * miter]);
    }
  }

  // Verify no edge flips and no self-intersections
  const origArea = signedArea2D(loop);
  const newArea = signedArea2D(out);
  if (origArea * newArea <= 0 || Math.abs(newArea) < Math.abs(origArea) * 0.2) {
    return { points: loop.slice(), valid: false };
  }
  for (let i = 0; i < n; i += 1) {
    const a = loop[i]!;
    const b = loop[(i + 1) % n]!;
    const ia = out[i]!;
    const ib = out[(i + 1) % n]!;
    if ((b[0] - a[0]) * (ib[0] - ia[0]) + (b[1] - a[1]) * (ib[1] - ia[1]) <= 0) {
      return { points: loop.slice(), valid: false };
    }
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsIntersectProperly(ia, ib, out[j]!, out[(j + 1) % n]!)) {
        return { points: loop.slice(), valid: false };
      }
    }
  }
  return { points: out, valid: true };
}

/**
 * Build an indexed, watertight, beveled and extruded 3D mesh from `EditableLogoContour2D`.
 */
export function buildExtrudedLogoMeshFromContours(
  contour: EditableLogoContour2D,
  options: { readonly meshId?: string; readonly name?: string } = {},
): ExtrudedLogoMeshResult {
  const meshId = options.meshId ?? 'logo-mesh';
  const depth = contour.extrusionDepth;
  const bevel = Math.min(contour.bevelSize, depth / 2);
  const halfDepth = depth / 2;
  const wallHalfDepth = Math.max(0, halfDepth - bevel);

  const outers = contour.loops.filter((l) => l.kind === 'outer');
  if (outers.length === 0) {
    throw new RangeError('Logo contour requires at least one outer loop.');
  }
  const holesByOuter = new Map<string, LogoLoop2D[]>();
  for (const loop of contour.loops) {
    if (loop.kind === 'hole' && loop.parentOuterId !== undefined) {
      const arr = holesByOuter.get(loop.parentOuterId) ?? [];
      arr.push(loop);
      holesByOuter.set(loop.parentOuterId, arr);
    }
  }

  // Choose maximum safe bevel XY inset shared uniformly across all loops so nothing collapses.
  let minEdge = Number.POSITIVE_INFINITY;
  for (const loop of contour.loops) {
    for (let i = 0; i < loop.points.length; i += 1) {
      const a = loop.points[i]!;
      const b = loop.points[(i + 1) % loop.points.length]!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len > 1e-8 && len < minEdge) minEdge = len;
    }
  }
  let candidateInset = bevel > 0 ? Math.min(bevel, minEdge * 0.32) : 0;
  let insetLoops = new Map<string, Vec2[]>();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    insetLoops = new Map<string, Vec2[]>();
    let allValid = true;
    for (const loop of contour.loops) {
      const res = computeInsetLoopPoints(loop.points, candidateInset);
      if (!res.valid) {
        allValid = false;
        break;
      }
      insetLoops.set(loop.id, res.points);
    }
    if (allValid) break;
    candidateInset *= 0.45;
    if (attempt === 4) {
      candidateInset = 0;
      for (const loop of contour.loops) insetLoops.set(loop.id, loop.points.slice());
    }
  }

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const pushVert = (p: SceneVector3, n: SceneVector3, uv: Vec2): number => {
    const idx = positions.length / 3;
    positions.push(p[0], p[1], p[2]);
    const nl = Math.hypot(n[0], n[1], n[2]) || 1;
    normals.push(n[0] / nl, n[1] / nl, n[2] / nl);
    uvs.push(uv[0], uv[1]);
    return idx;
  };
  const capUv = (p: Vec2): Vec2 => [p[0] + 0.5, p[1] + 0.5];

  const emitQuad = (
    p0: SceneVector3,
    p1: SceneVector3,
    p2: SceneVector3,
    p3: SceneVector3,
    uv0: Vec2,
    uv1: Vec2,
    uv2: Vec2,
    uv3: Vec2,
  ): void => {
    // Outward normal for CCW quad (p0, p1, p2, p3)
    const e1x = p1[0] - p0[0],
      e1y = p1[1] - p0[1],
      e1z = p1[2] - p0[2];
    const e2x = p2[0] - p0[0],
      e2y = p2[1] - p0[1],
      e2z = p2[2] - p0[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const n: SceneVector3 = [nx, ny, nz];
    const v0 = pushVert(p0, n, uv0);
    const v1 = pushVert(p1, n, uv1);
    const v2 = pushVert(p2, n, uv2);
    const v3 = pushVert(p3, n, uv3);
    indices.push(v0, v1, v2, v0, v2, v3);
  };

  let holeCount = 0;
  for (const outer of outers) {
    const childHoles = holesByOuter.get(outer.id) ?? [];
    holeCount += childHoles.length;
    const capOuter = insetLoops.get(outer.id) ?? outer.points;
    const capHoles = childHoles.map((h) => insetLoops.get(h.id) ?? h.points);
    const mergedCap = bridgeHolesIntoOuter(capOuter, capHoles);
    const capTris = triangulatePolygonCCW(mergedCap);

    // Front cap (+Z)
    const frontStart = positions.length / 3;
    for (const pt of mergedCap) {
      pushVert([pt[0], pt[1], halfDepth], [0, 0, 1], capUv(pt));
    }
    for (const [a, b, c] of capTris) {
      indices.push(frontStart + a, frontStart + b, frontStart + c);
    }

    // Back cap (-Z)
    const backStart = positions.length / 3;
    for (const pt of mergedCap) {
      pushVert([pt[0], pt[1], -halfDepth], [0, 0, -1], capUv(pt));
    }
    for (const [a, b, c] of capTris) {
      indices.push(backStart + a, backStart + c, backStart + b);
    }

    // Side walls & bevel rims for outer + its holes
    const componentLoops = [outer, ...childHoles];
    for (const loop of componentLoops) {
      const mainPts = loop.points;
      const capPts = insetLoops.get(loop.id) ?? mainPts;
      const m = mainPts.length;
      for (let i = 0; i < m; i += 1) {
        const next = (i + 1) % m;
        const m0 = mainPts[i]!;
        const m1 = mainPts[next]!;
        const c0 = capPts[i]!;
        const c1 = capPts[next]!;
        const u0 = i / m;
        const u1 = (i + 1) / m;

        if (bevel > 1e-9) {
          // Front bevel: (m0, m1) @ +wallHalfDepth -> (c1, c0) @ +halfDepth
          emitQuad(
            [m0[0], m0[1], wallHalfDepth],
            [m1[0], m1[1], wallHalfDepth],
            [c1[0], c1[1], halfDepth],
            [c0[0], c0[1], halfDepth],
            [u0, 0.75],
            [u1, 0.75],
            [u1, 1],
            [u0, 1],
          );
          // Back bevel: (c0, c1) @ -halfDepth -> (m1, m0) @ -wallHalfDepth
          emitQuad(
            [c0[0], c0[1], -halfDepth],
            [c1[0], c1[1], -halfDepth],
            [m1[0], m1[1], -wallHalfDepth],
            [m0[0], m0[1], -wallHalfDepth],
            [u0, 0],
            [u1, 0],
            [u1, 0.25],
            [u0, 0.25],
          );
        }

        if (wallHalfDepth > 1e-9) {
          // Extruded side wall: (m0, m1) @ -wallHalfDepth -> (m1, m0) @ +wallHalfDepth
          emitQuad(
            [m0[0], m0[1], -wallHalfDepth],
            [m1[0], m1[1], -wallHalfDepth],
            [m1[0], m1[1], wallHalfDepth],
            [m0[0], m0[1], wallHalfDepth],
            [u0, 0.25],
            [u1, 0.25],
            [u1, 0.75],
            [u0, 0.75],
          );
        }
      }
    }
  }

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!,
      y = positions[i + 1]!,
      z = positions[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  return {
    mesh: {
      id: meshId,
      name: options.name ?? 'Extruded Logo Mesh',
      positions,
      normals,
      uvs,
      indices,
      primitiveMode: 'triangles',
    },
    outerLoopCount: outers.length,
    holeLoopCount: holeCount,
    triangleCount: indices.length / 3,
    vertexCount: positions.length / 3,
    effectiveBevelInset: candidateInset,
    boundingBox: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    },
  };
}

/** Build a complete editable `SceneDocumentV1` containing an extruded logo mesh and studio lighting. */
export function buildLogoSceneDocumentFromContours(
  contour: EditableLogoContour2D,
  options: {
    readonly sceneId?: string;
    readonly sourceAssetId?: string;
    readonly material?: Partial<SceneMaterialV1>;
    readonly cameraPosition?: SceneVector3;
  } = {},
): SceneDocumentV1 & { readonly reconstructionMetadata: Record<string, unknown> } {
  const sceneId = options.sceneId ?? 'logo-scene-1';
  const built = buildExtrudedLogoMeshFromContours(contour, {
    meshId: 'logo-mesh',
    name: 'Extruded Logo',
  });
  const camPos: SceneVector3 = options.cameraPosition ?? [0, 0, 1.85];
  const logoMaterial: SceneMaterialV1 = {
    name: options.material?.name ?? 'Logo Metallic Gold',
    color: options.material?.color ?? [0.88, 0.68, 0.26],
    metallicFactor: options.material?.metallicFactor ?? 0.65,
    roughnessFactor: options.material?.roughnessFactor ?? 0.28,
    emissiveFactor: options.material?.emissiveFactor ?? [0, 0, 0],
  };
  const doc = {
    version: 1 as const,
    id: sceneId,
    activeCameraNodeId: 'main-camera',
    nodes: {
      'main-camera': {
        id: 'main-camera',
        parentId: null,
        name: 'Main Camera',
        translation: camPos,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
        camera: {
          projection: 'perspective' as const,
          verticalFovDeg: 38,
          near: 0.05,
          far: 100,
          target: [0, 0, 0] as const,
        },
      },
      'ambient-light': {
        id: 'ambient-light',
        parentId: null,
        name: 'Studio Ambient',
        translation: [0, 0, 0] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
        light: { kind: 'ambient' as const, color: [1, 1, 1] as const, intensity: 0.35 },
      },
      'key-light': {
        id: 'key-light',
        parentId: null,
        name: 'Studio Key Light',
        translation: [3, 4, 5] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
        light: { kind: 'directional' as const, color: [1, 0.97, 0.92] as const, intensity: 1.45 },
      },
      'rim-light': {
        id: 'rim-light',
        parentId: null,
        name: 'Studio Rim Light',
        translation: [-3, 1.5, -2.5] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
        light: { kind: 'point' as const, color: [0.85, 0.92, 1] as const, intensity: 1.6 },
      },
      'logo-node': {
        id: 'logo-node',
        parentId: null,
        name: 'Logo Mesh',
        translation: [0, 0, 0] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
        meshId: 'logo-mesh',
        materialId: 'logo-material',
        reconstructionMetadata: {
          schemaVersion: 1,
          mode: 'alpha-logo',
          ...(options.sourceAssetId === undefined ? {} : { sourceAssetId: options.sourceAssetId }),
          outerLoopCount: built.outerLoopCount,
          holeLoopCount: built.holeLoopCount,
          triangleCount: built.triangleCount,
          vertexCount: built.vertexCount,
          effectiveBevelInset: built.effectiveBevelInset,
        },
      },
    },
    materials: {
      'logo-material': logoMaterial,
    },
    meshes: {
      'logo-mesh': built.mesh,
    },
    reconstructionMetadata: {
      schemaVersion: 1,
      mode: 'alpha-logo',
      ...(options.sourceAssetId === undefined ? {} : { sourceAssetId: options.sourceAssetId }),
      contour,
      outerLoopCount: built.outerLoopCount,
      holeLoopCount: built.holeLoopCount,
      triangleCount: built.triangleCount,
      vertexCount: built.vertexCount,
      effectiveBevelInset: built.effectiveBevelInset,
    },
  };
  if (!validateSceneDocumentV1(doc)) {
    throw new RangeError('Constructed logo SceneDocumentV1 failed validation.');
  }
  return doc;
}

/**
 * Rebuild an existing extruded logo mesh inside `SceneDocumentV1` from an edited
 * `EditableLogoContour2D`, preserving unknown extra JSON fields on the scene and nodes.
 */
export function updateLogoContourAndRebuildScene(
  scene: SceneDocumentV1,
  nextContour: EditableLogoContour2D,
  options: { readonly meshId?: string; readonly nodeId?: string } = {},
): SceneDocumentV1 {
  const meshId = options.meshId ?? 'logo-mesh';
  const nodeId = options.nodeId ?? 'logo-node';
  const built = buildExtrudedLogoMeshFromContours(nextContour, {
    meshId,
    name: scene.meshes?.[meshId]?.name ?? 'Extruded Logo',
  });
  const sceneRecord = scene as unknown as Record<string, unknown>;
  const prevMeta =
    sceneRecord.reconstructionMetadata !== null &&
    typeof sceneRecord.reconstructionMetadata === 'object' &&
    !Array.isArray(sceneRecord.reconstructionMetadata)
      ? (sceneRecord.reconstructionMetadata as Record<string, unknown>)
      : {};
  const existingNode = scene.nodes[nodeId];
  const nodeRecord = existingNode as unknown as Record<string, unknown> | undefined;
  const prevNodeMeta =
    nodeRecord?.reconstructionMetadata !== null &&
    typeof nodeRecord?.reconstructionMetadata === 'object' &&
    !Array.isArray(nodeRecord?.reconstructionMetadata)
      ? (nodeRecord?.reconstructionMetadata as Record<string, unknown>)
      : {};

  const nextScene = {
    ...scene,
    ...(existingNode === undefined
      ? {}
      : {
          nodes: {
            ...scene.nodes,
            [nodeId]: {
              ...existingNode,
              reconstructionMetadata: {
                ...prevNodeMeta,
                schemaVersion: 1,
                mode: 'alpha-logo',
                outerLoopCount: built.outerLoopCount,
                holeLoopCount: built.holeLoopCount,
                triangleCount: built.triangleCount,
                vertexCount: built.vertexCount,
                effectiveBevelInset: built.effectiveBevelInset,
              },
            } as SceneDocumentV1['nodes'][string],
          },
        }),
    meshes: {
      ...(scene.meshes ?? {}),
      [meshId]: built.mesh,
    },
    reconstructionMetadata: {
      ...prevMeta,
      schemaVersion: 1,
      mode: 'alpha-logo',
      contour: nextContour,
      outerLoopCount: built.outerLoopCount,
      holeLoopCount: built.holeLoopCount,
      triangleCount: built.triangleCount,
      vertexCount: built.vertexCount,
      effectiveBevelInset: built.effectiveBevelInset,
    },
  } as SceneDocumentV1;
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError('Rebuilt logo SceneDocumentV1 failed validation.');
  }
  return nextScene;
}
