import { BufferGeometry, Float32BufferAttribute } from 'three';

/** A bounded, pixel-aligned solid. The caller owns and must dispose the geometry. */
export function buildAlphaLogoGeometry(input: {
  width: number;
  height: number;
  rgba: Uint8Array | Uint8ClampedArray;
  alphaThreshold: number;
  extrusionDepth: number;
  bevelSize?: number;
}): BufferGeometry {
  const { width, height, rgba, alphaThreshold, extrusionDepth, bevelSize = 0 } = input;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 128 ||
    height > 128
  )
    throw new Error('Image dimensions must be 1..128 pixels');
  if (
    !(rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray) ||
    rgba.length !== width * height * 4
  )
    throw new Error('Invalid RGBA buffer');
  if (
    !Number.isInteger(alphaThreshold) ||
    alphaThreshold < 1 ||
    alphaThreshold > 255 ||
    !Number.isFinite(extrusionDepth) ||
    extrusionDepth <= 0 ||
    extrusionDepth > 4 ||
    bevelSize !== 0
  )
    throw new Error('Invalid options or unsupported bevel');

  const filled = (x: number, y: number): boolean =>
    x >= 0 && x < width && y >= 0 && y < height && rgba[(y * width + x) * 4 + 3]! >= alphaThreshold;

  // Diagonal contacts create non-manifold edges, including touching holes.
  for (let y = 0; y < height - 1; y++) {
    for (let x = 0; x < width - 1; x++) {
      const a = filled(x, y),
        b = filled(x + 1, y);
      const c = filled(x, y + 1),
        d = filled(x + 1, y + 1);
      if ((a && d && !b && !c) || (b && c && !a && !d)) {
        throw new Error('Unsupported ambiguous diagonal topology');
      }
    }
  }

  const vertices: number[] = [];
  type Point = [number, number, number];
  const quad = (a: Point, b: Point, c: Point, d: Point): void => {
    vertices.push(...a, ...b, ...c, ...a, ...c, ...d);
  };
  const scale = 1 / Math.max(width, height);
  let count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!filled(x, y)) continue;
      count++;
      const l = (x - width / 2) * scale,
        r = (x + 1 - width / 2) * scale;
      const t = (height / 2 - y) * scale,
        b = (height / 2 - y - 1) * scale;
      const z = extrusionDepth / 2;
      quad([l, b, z], [r, b, z], [r, t, z], [l, t, z]);
      quad([r, b, -z], [l, b, -z], [l, t, -z], [r, t, -z]);
      const side = (ax: number, ay: number, bx: number, by: number): void => {
        quad([ax, ay, -z], [bx, by, -z], [bx, by, z], [ax, ay, z]);
      };
      if (!filled(x, y + 1)) side(l, b, r, b);
      if (!filled(x + 1, y)) side(r, b, r, t);
      if (!filled(x, y - 1)) side(r, t, l, t);
      if (!filled(x - 1, y)) side(l, t, l, b);
    }
  }
  if (count === 0) throw new Error('Alpha mask is empty');
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(vertices, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  return geometry;
}
