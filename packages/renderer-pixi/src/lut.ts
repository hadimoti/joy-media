export interface ParsedCubeLut {
  readonly size: number;
  readonly domainMin: readonly [number, number, number];
  readonly domainMax: readonly [number, number, number];
  readonly data: Float32Array;
}

export const MAX_CUBE_LUT_BYTES = 32 * 1024 * 1024;
const MIN_SIZE = 2;
const MAX_SIZE = 65;

/** Strict, bounded parser for 3D .cube LUT files. */
export function parseCubeLut(source: string | Uint8Array): ParsedCubeLut {
  const text = typeof source === 'string' ? source : new TextDecoder().decode(source);
  if (new TextEncoder().encode(text).byteLength > MAX_CUBE_LUT_BYTES)
    throw new Error('LUT exceeds the 32 MiB limit');
  let size: number | undefined;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  const rows: number[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, '').trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const keyword = parts[0];
    if (keyword === 'TITLE') continue;
    if (keyword === 'LUT_1D_SIZE') throw new Error('1D LUTs are not supported');
    if (keyword === 'LUT_3D_SIZE') {
      if (size !== undefined || parts.length !== 2) throw new Error('invalid LUT_3D_SIZE');
      size = integer(parts[1], 'LUT_3D_SIZE');
      if (size < MIN_SIZE || size > MAX_SIZE) throw new Error('LUT_3D_SIZE is out of range');
      continue;
    }
    if (keyword === 'DOMAIN_MIN' || keyword === 'DOMAIN_MAX') {
      const values = triple(parts.slice(1), keyword);
      if (keyword === 'DOMAIN_MIN') domainMin = values;
      else domainMax = values;
      continue;
    }
    if (parts.length !== 3) throw new Error(`invalid LUT row: ${keyword}`);
    for (const part of parts) rows.push(finite(part, 'LUT row'));
  }
  if (size === undefined) throw new Error('LUT_3D_SIZE is required');
  const expected = size * size * size * 3;
  if (rows.length !== expected)
    throw new Error(`expected ${expected / 3} LUT rows, got ${rows.length / 3}`);
  if (domainMin.some((value, index) => value >= domainMax[index]!))
    throw new Error('LUT domain is invalid');
  // Adobe .cube lists red fastest; CPU sampling and the GPU atlas use blue fastest.
  // Normalize once on import so both consumers retain the same internal layout.
  const data = new Float32Array(rows.length);
  for (let r = 0; r < size; r++)
    for (let g = 0; g < size; g++)
      for (let b = 0; b < size; b++) {
        const source = (b * size * size + g * size + r) * 3;
        const target = (r * size * size + g * size + b) * 3;
        data[target] = rows[source]!;
        data[target + 1] = rows[source + 1]!;
        data[target + 2] = rows[source + 2]!;
      }
  return { size, domainMin, domainMax, data };
}

function finite(value: string | undefined, label: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${label} contains a non-finite value`);
  return parsed;
}

function integer(value: string | undefined, label: string): number {
  const parsed = finite(value, label);
  if (!Number.isInteger(parsed)) throw new Error(`${label} must be an integer`);
  return parsed;
}

function triple(parts: string[], label: string): [number, number, number] {
  if (parts.length !== 3) throw new Error(`${label} requires three values`);
  return [finite(parts[0], label), finite(parts[1], label), finite(parts[2], label)];
}

/** Zero-allocation trilinear 3D LUT lookup writing `[r, g, b]` into `out`. */
export function sampleCubeLutInto(
  lut: ParsedCubeLut,
  r: number,
  g: number,
  b: number,
  out: Float64Array | [number, number, number],
): void {
  const minR = lut.domainMin[0]!;
  const minG = lut.domainMin[1]!;
  const minB = lut.domainMin[2]!;
  let cr = (r - minR) / (lut.domainMax[0]! - minR);
  let cg = (g - minG) / (lut.domainMax[1]! - minG);
  let cb = (b - minB) / (lut.domainMax[2]! - minB);
  cr = cr < 0 ? 0 : cr > 1 ? 1 : cr;
  cg = cg < 0 ? 0 : cg > 1 ? 1 : cg;
  cb = cb < 0 ? 0 : cb > 1 ? 1 : cb;

  const size = lut.size;
  const scale = size - 1;
  const x = cr * scale;
  const y = cg * scale;
  const z = cb * scale;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const z0 = Math.floor(z);
  const x1 = x0 + 1 < scale ? x0 + 1 : scale;
  const y1 = y0 + 1 < scale ? y0 + 1 : scale;
  const z1 = z0 + 1 < scale ? z0 + 1 : scale;
  const tx = x - x0;
  const ty = y - y0;
  const tz = z - z0;

  const data = lut.data;
  const strideY = size * 3;
  const strideX = size * strideY;
  const base000 = x0 * strideX + y0 * strideY + z0 * 3;
  const base100 = x1 * strideX + y0 * strideY + z0 * 3;
  const base010 = x0 * strideX + y1 * strideY + z0 * 3;
  const base110 = x1 * strideX + y1 * strideY + z0 * 3;
  const base001 = x0 * strideX + y0 * strideY + z1 * 3;
  const base101 = x1 * strideX + y0 * strideY + z1 * 3;
  const base011 = x0 * strideX + y1 * strideY + z1 * 3;
  const base111 = x1 * strideX + y1 * strideY + z1 * 3;

  for (let channel = 0; channel < 3; channel++) {
    const c000 = data[base000 + channel]!;
    const c100 = data[base100 + channel]!;
    const c010 = data[base010 + channel]!;
    const c110 = data[base110 + channel]!;
    const c001 = data[base001 + channel]!;
    const c101 = data[base101 + channel]!;
    const c011 = data[base011 + channel]!;
    const c111 = data[base111 + channel]!;
    const c00 = c000 + (c100 - c000) * tx;
    const c10 = c010 + (c110 - c010) * tx;
    const c01 = c001 + (c101 - c001) * tx;
    const c11 = c011 + (c111 - c011) * tx;
    const c0 = c00 + (c10 - c00) * ty;
    const c1 = c01 + (c11 - c01) * ty;
    out[channel] = c0 + (c1 - c0) * tz;
  }
}

export function sampleCubeLut(
  lut: ParsedCubeLut,
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  const out: [number, number, number] = [0, 0, 0];
  sampleCubeLutInto(lut, r, g, b, out);
  return out;
}
