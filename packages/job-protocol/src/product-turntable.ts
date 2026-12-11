import {
  validateSceneDocumentV1,
  type SceneDocumentV1,
  type SceneMaterialV1,
  type SceneMeshGeometryV1,
  type SceneVector3,
} from '@joy-media/project-schema';

export interface ProductTurntableReconstructionInput {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array | Uint8ClampedArray;
  readonly alphaThreshold: number;
  readonly maxInputPixels: number;
  readonly sourceAssetId: string;
  readonly sceneId?: string;
  readonly depthScale?: number;
  readonly backBulgeRatio?: number;
  readonly rimThicknessRatio?: number;
  readonly gridResolution?: number;
  readonly atlasMaxEdge?: number;
}

export interface ProductSideProfileAdjustment {
  readonly nodeId?: string;
  readonly depthScale?: number;
  readonly backBulgeRatio?: number;
  readonly rimThicknessRatio?: number;
}

export interface ProductTurntableReconstructionResult {
  readonly scene: SceneDocumentV1 & {
    readonly reconstructionMetadata: Record<string, unknown>;
    readonly embeddedTextures: Readonly<
      Record<
        string,
        { readonly width: number; readonly height: number; readonly rgbaBase64: string }
      >
    >;
  };
  readonly albedoTexture: {
    readonly path: string;
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
  };
  readonly metallicRoughnessTexture: {
    readonly path: string;
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
  };
  readonly observedFrontRegion: {
    readonly width: number;
    readonly height: number;
    readonly foregroundPixels: number;
    readonly bboxPixels: {
      readonly minX: number;
      readonly minY: number;
      readonly maxX: number;
      readonly maxY: number;
    };
    readonly bboxNormalized: {
      readonly minX: number;
      readonly minY: number;
      readonly maxX: number;
      readonly maxY: number;
    };
  };
  readonly unseenFaceIndices: readonly number[];
  readonly frontFaceCount: number;
  readonly sideFaceCount: number;
  readonly backFaceCount: number;
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function encodeUint8ArrayBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += B64_CHARS[(triplet >> 18) & 63]!;
    out += B64_CHARS[(triplet >> 12) & 63]!;
    out += has1 ? B64_CHARS[(triplet >> 6) & 63]! : '=';
    out += has2 ? B64_CHARS[triplet & 63]! : '=';
  }
  return out;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function recomputeRangeVertexNormals(
  positions: number[],
  normals: number[],
  indices: readonly number[],
  triStart: number,
  triCount: number,
  vertStart: number,
  vertCount: number,
  fallbackNormal: SceneVector3,
): void {
  for (let v = vertStart; v < vertStart + vertCount; v += 1) {
    normals[v * 3] = 0;
    normals[v * 3 + 1] = 0;
    normals[v * 3 + 2] = 0;
  }
  for (let t = triStart; t < triStart + triCount; t += 1) {
    const i0 = indices[t * 3]!;
    const i1 = indices[t * 3 + 1]!;
    const i2 = indices[t * 3 + 2]!;
    const x0 = positions[i0 * 3]!,
      y0 = positions[i0 * 3 + 1]!,
      z0 = positions[i0 * 3 + 2]!;
    const x1 = positions[i1 * 3]!,
      y1 = positions[i1 * 3 + 1]!,
      z1 = positions[i1 * 3 + 2]!;
    const x2 = positions[i2 * 3]!,
      y2 = positions[i2 * 3 + 1]!,
      z2 = positions[i2 * 3 + 2]!;
    const e1x = x1 - x0,
      e1y = y1 - y0,
      e1z = z1 - z0;
    const e2x = x2 - x0,
      e2y = y2 - y0,
      e2z = z2 - z0;
    const fx = e1y * e2z - e1z * e2y;
    const fy = e1z * e2x - e1x * e2z;
    const fz = e1x * e2y - e1y * e2x;
    for (const idx of [i0, i1, i2]) {
      normals[idx * 3] = normals[idx * 3]! + fx;
      normals[idx * 3 + 1] = normals[idx * 3 + 1]! + fy;
      normals[idx * 3 + 2] = normals[idx * 3 + 2]! + fz;
    }
  }
  for (let v = vertStart; v < vertStart + vertCount; v += 1) {
    const o = v * 3;
    const nx = normals[o]!,
      ny = normals[o + 1]!,
      nz = normals[o + 2]!;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-9) {
      normals[o] = nx / len;
      normals[o + 1] = ny / len;
      normals[o + 2] = nz / len;
    } else {
      normals[o] = fallbackNormal[0];
      normals[o + 1] = fallbackNormal[1];
      normals[o + 2] = fallbackNormal[2];
    }
  }
}

/**
 * Reconstruct an editable volumetric 3D product `SceneDocumentV1` from a single
 * front RGBA image completely offline, with explicit metadata distinguishing
 * observed front geometry from estimated unseen side/back surfaces.
 */
export function buildProductTurntableReconstruction(
  input: ProductTurntableReconstructionInput,
): ProductTurntableReconstructionResult {
  const { width, height, rgba, alphaThreshold, maxInputPixels } = input;
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new RangeError(`Invalid product image dimensions ${width}x${height}.`);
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
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      if ((rgba[idx * 4 + 3] ?? 0) >= alphaThreshold) {
        fg[idx] = 1;
        fgCount += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (fgCount === 0) {
    throw new RangeError('No foreground pixels exceed alphaThreshold in product PNG.');
  }

  const fgWidth = maxX - minX + 1;
  const fgHeight = maxY - minY + 1;

  // 2-pass Chamfer Euclidean distance transform inside foreground silhouette
  const dist = new Float32Array(totalPixels);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      if (fg[idx] === 0) {
        dist[idx] = 0;
      } else {
        const atBorder = x === 0 || y === 0 || x === width - 1 || y === height - 1;
        if (atBorder) {
          dist[idx] = 1;
        } else {
          const left = dist[idx - 1]!;
          const up = dist[idx - width]!;
          const upLeft = dist[idx - width - 1]!;
          const upRight = dist[idx - width + 1]!;
          dist[idx] = Math.min(left + 1, up + 1, upLeft + 1.41421356, upRight + 1.41421356);
        }
      }
    }
  }
  let maxDist = 1;
  for (let y = height - 1; y >= 0; y -= 1) {
    for (let x = width - 1; x >= 0; x -= 1) {
      const idx = y * width + x;
      if (fg[idx] === 0) continue;
      let d = dist[idx]!;
      if (x + 1 < width) d = Math.min(d, dist[idx + 1]! + 1);
      if (y + 1 < height) d = Math.min(d, dist[idx + width]! + 1);
      if (x + 1 < width && y + 1 < height) d = Math.min(d, dist[idx + width + 1]! + 1.41421356);
      if (x - 1 >= 0 && y + 1 < height) d = Math.min(d, dist[idx + width - 1]! + 1.41421356);
      dist[idx] = d;
      if (d > maxDist) maxDist = d;
    }
  }

  // Normalized luminance buffer for subtle surface relief
  const lum = new Float32Array(totalPixels);
  for (let i = 0; i < totalPixels; i += 1) {
    const o = i * 4;
    lum[i] = (0.299 * rgba[o]! + 0.587 * rgba[o + 1]! + 0.114 * rgba[o + 2]!) / 255;
  }

  const sampleBilinearScalar = (buf: Float32Array, px: number, py: number): number => {
    const fx = clamp(px, 0, width - 1);
    const fy = clamp(py, 0, height - 1);
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(width - 1, x0 + 1);
    const y1 = Math.min(height - 1, y0 + 1);
    const tx = fx - x0;
    const ty = fy - y0;
    const a = buf[y0 * width + x0]! * (1 - tx) + buf[y0 * width + x1]! * tx;
    const b = buf[y1 * width + x0]! * (1 - tx) + buf[y1 * width + x1]! * tx;
    return a * (1 - ty) + b * ty;
  };

  const depthScale = input.depthScale ?? 0.36;
  const backBulgeRatio = input.backBulgeRatio ?? 0.92;
  const rimThicknessRatio = input.rimThicknessRatio ?? 0.08;
  const maxGrid = Math.max(8, Math.min(40, input.gridResolution ?? 28));
  const cols = Math.max(6, Math.min(maxGrid, fgWidth));
  const rows = Math.max(6, Math.min(maxGrid, fgHeight));

  const cellFg = new Uint8Array(cols * rows);
  for (let cy = 0; cy < rows; cy += 1) {
    for (let cx = 0; cx < cols; cx += 1) {
      // Sample 2x2 sub-points inside the cell so thin silhouette regions stay connected
      let hits = 0;
      for (const oy of [0.25, 0.75]) {
        for (const ox of [0.25, 0.75]) {
          const sx = Math.round(clamp(minX - 0.5 + ((cx + ox) / cols) * fgWidth, 0, width - 1));
          const sy = Math.round(clamp(minY - 0.5 + ((cy + oy) / rows) * fgHeight, 0, height - 1));
          if (fg[sy * width + sx] === 1) hits += 1;
        }
      }
      if (hits >= 2) cellFg[cy * cols + cx] = 1;
    }
  }
  const isCellFg = (cx: number, cy: number): boolean =>
    cx >= 0 && cx < cols && cy >= 0 && cy < rows && cellFg[cy * cols + cx] === 1;

  // Fallback if small silhouette missed 2-of-4 threshold
  if (!cellFg.some((v) => v === 1)) {
    for (let cy = 0; cy < rows; cy += 1) {
      for (let cx = 0; cx < cols; cx += 1) {
        const sx = Math.round(clamp(minX - 0.5 + ((cx + 0.5) / cols) * fgWidth, 0, width - 1));
        const sy = Math.round(clamp(minY - 0.5 + ((cy + 0.5) / rows) * fgHeight, 0, height - 1));
        if (fg[sy * width + sx] === 1) cellFg[cy * cols + cx] = 1;
      }
    }
  }

  const longestEdge = Math.max(width, height);
  const rimHalf = depthScale * rimThicknessRatio;
  const gridVertexIndex = new Int32Array((cols + 1) * (rows + 1)).fill(-1);
  const gridPts: {
    readonly gx: number;
    readonly gy: number;
    readonly nx: number;
    readonly ny: number;
    readonly uRaw: number;
    readonly vRaw: number;
    readonly zFront: number;
    readonly zBack: number;
  }[] = [];

  for (let gy = 0; gy <= rows; gy += 1) {
    for (let gx = 0; gx <= cols; gx += 1) {
      const adj = [
        isCellFg(gx - 1, gy - 1),
        isCellFg(gx, gy - 1),
        isCellFg(gx - 1, gy),
        isCellFg(gx, gy),
      ];
      const fgNeighbors = adj.filter(Boolean).length;
      if (fgNeighbors === 0) continue;
      const isBoundary = fgNeighbors < 4;
      const px = minX - 0.5 + (gx / cols) * fgWidth;
      const py = minY - 0.5 + (gy / rows) * fgHeight;
      const nx = (px - width / 2) / longestEdge;
      const ny = (height / 2 - py) / longestEdge;
      const uRaw = clamp((px - minX + 0.5) / fgWidth, 0, 1);
      const vRaw = clamp(1 - (py - minY + 0.5) / fgHeight, 0, 1);
      let zProfile = 0;
      if (!isBoundary) {
        const dNorm = clamp(sampleBilinearScalar(dist, px, py) / maxDist, 0, 1);
        const lumSample = sampleBilinearScalar(lum, px, py);
        const bulge = Math.sqrt(Math.max(0, 1 - Math.pow(1 - dNorm, 2)));
        zProfile = (0.86 * bulge + 0.14 * lumSample) * (depthScale * 0.5);
      }
      gridVertexIndex[gy * (cols + 1) + gx] = gridPts.length;
      gridPts.push({
        gx,
        gy,
        nx,
        ny,
        uRaw,
        vRaw,
        zFront: rimHalf + zProfile,
        zBack: -(rimHalf + zProfile * backBulgeRatio),
      });
    }
  }

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const pushVertex = (p: SceneVector3, n: SceneVector3, uv: readonly [number, number]): number => {
    const idx = positions.length / 3;
    positions.push(p[0], p[1], p[2]);
    normals.push(n[0], n[1], n[2]);
    uvs.push(uv[0], uv[1]);
    return idx;
  };

  // UV islands across [0..1] width: Front [0.004..0.329], Side [0.337..0.662], Back [0.671..0.996]
  const frontUv = (u: number, v: number): readonly [number, number] => [
    0.004 + u * 0.325,
    0.004 + v * 0.992,
  ];
  const sideUv = (u: number, v: number): readonly [number, number] => [
    0.337 + u * 0.325,
    0.004 + v * 0.992,
  ];
  const backUv = (u: number, v: number): readonly [number, number] => [
    0.671 + (1 - u) * 0.325,
    0.004 + v * 0.992,
  ];

  // 1. Observed Front Shell vertices & faces
  const frontVertexStart = 0;
  for (const pt of gridPts) {
    pushVertex([pt.nx, pt.ny, pt.zFront], [0, 0, 1], frontUv(pt.uRaw, pt.vRaw));
  }
  const frontVertexCount = gridPts.length;
  for (let cy = 0; cy < rows; cy += 1) {
    for (let cx = 0; cx < cols; cx += 1) {
      if (!isCellFg(cx, cy)) continue;
      const vTL = gridVertexIndex[cy * (cols + 1) + cx]!;
      const vTR = gridVertexIndex[cy * (cols + 1) + cx + 1]!;
      const vBL = gridVertexIndex[(cy + 1) * (cols + 1) + cx]!;
      const vBR = gridVertexIndex[(cy + 1) * (cols + 1) + cx + 1]!;
      indices.push(vTL, vBL, vBR, vTL, vBR, vTR);
    }
  }
  const frontTriStart = 0;
  const frontTriCount = indices.length / 3;
  recomputeRangeVertexNormals(
    positions,
    normals,
    indices,
    frontTriStart,
    frontTriCount,
    frontVertexStart,
    frontVertexCount,
    [0, 0, 1],
  );

  // 2. Estimated Unseen Side Rim Wall vertices & faces
  const sideVertexStart = positions.length / 3;
  const sideTriStart = indices.length / 3;
  const emitSideQuad = (ga: number, gb: number, outNormal: SceneVector3): void => {
    const a = gridPts[ga]!;
    const b = gridPts[gb]!;
    const vAf = pushVertex([a.nx, a.ny, a.zFront], outNormal, sideUv(a.uRaw, a.vRaw));
    const vAb = pushVertex([a.nx, a.ny, a.zBack], outNormal, sideUv(a.uRaw, a.vRaw));
    const vBb = pushVertex([b.nx, b.ny, b.zBack], outNormal, sideUv(b.uRaw, b.vRaw));
    const vBf = pushVertex([b.nx, b.ny, b.zFront], outNormal, sideUv(b.uRaw, b.vRaw));
    indices.push(vAf, vAb, vBb, vAf, vBb, vBf);
  };

  for (let cy = 0; cy < rows; cy += 1) {
    for (let cx = 0; cx < cols; cx += 1) {
      if (!isCellFg(cx, cy)) continue;
      const vTL = gridVertexIndex[cy * (cols + 1) + cx]!;
      const vTR = gridVertexIndex[cy * (cols + 1) + cx + 1]!;
      const vBL = gridVertexIndex[(cy + 1) * (cols + 1) + cx]!;
      const vBR = gridVertexIndex[(cy + 1) * (cols + 1) + cx + 1]!;
      if (!isCellFg(cx - 1, cy)) emitSideQuad(vTL, vBL, [-1, 0, 0]);
      if (!isCellFg(cx, cy + 1)) emitSideQuad(vBL, vBR, [0, -1, 0]);
      if (!isCellFg(cx + 1, cy)) emitSideQuad(vBR, vTR, [1, 0, 0]);
      if (!isCellFg(cx, cy - 1)) emitSideQuad(vTR, vTL, [0, 1, 0]);
    }
  }
  const sideVertexCount = positions.length / 3 - sideVertexStart;
  const sideTriCount = indices.length / 3 - sideTriStart;

  // 3. Estimated Unseen Back Shell vertices & faces
  const backVertexStart = positions.length / 3;
  const backTriStart = indices.length / 3;
  for (const pt of gridPts) {
    pushVertex([pt.nx, pt.ny, pt.zBack], [0, 0, -1], backUv(pt.uRaw, pt.vRaw));
  }
  const backVertexCount = gridPts.length;
  for (let cy = 0; cy < rows; cy += 1) {
    for (let cx = 0; cx < cols; cx += 1) {
      if (!isCellFg(cx, cy)) continue;
      const vTL = backVertexStart + gridVertexIndex[cy * (cols + 1) + cx]!;
      const vTR = backVertexStart + gridVertexIndex[cy * (cols + 1) + cx + 1]!;
      const vBL = backVertexStart + gridVertexIndex[(cy + 1) * (cols + 1) + cx]!;
      const vBR = backVertexStart + gridVertexIndex[(cy + 1) * (cols + 1) + cx + 1]!;
      indices.push(vTL, vBR, vBL, vTL, vTR, vBR);
    }
  }
  const backTriCount = indices.length / 3 - backTriStart;
  recomputeRangeVertexNormals(
    positions,
    normals,
    indices,
    backTriStart,
    backTriCount,
    backVertexStart,
    backVertexCount,
    [0, 0, -1],
  );

  // Build 3-island PBR textures (Front | Side | Back)
  const islandCap = Math.max(16, Math.min(96, input.atlasMaxEdge ?? 64));
  const scaleAtlas = Math.min(1, islandCap / Math.max(fgWidth, fgHeight));
  const islandW = Math.max(8, Math.round(fgWidth * scaleAtlas));
  const islandH = Math.max(8, Math.round(fgHeight * scaleAtlas));
  const atlasW = islandW * 3;
  const atlasH = islandH;
  const albedoRgba = new Uint8Array(atlasW * atlasH * 4);
  const mrRgba = new Uint8Array(atlasW * atlasH * 4);

  // Precompute foreground color lookup with nearest-foreground border dilation
  const fgR = new Uint8Array(fgWidth * fgHeight);
  const fgG = new Uint8Array(fgWidth * fgHeight);
  const fgB = new Uint8Array(fgWidth * fgHeight);
  const fgMask = new Uint8Array(fgWidth * fgHeight);
  let meanR = 0,
    meanG = 0,
    meanB = 0;
  for (let y = 0; y < fgHeight; y += 1) {
    for (let x = 0; x < fgWidth; x += 1) {
      const srcIdx = (minY + y) * width + (minX + x);
      const dstIdx = y * fgWidth + x;
      if (fg[srcIdx] === 1) {
        fgMask[dstIdx] = 1;
        const r = rgba[srcIdx * 4]!;
        const g = rgba[srcIdx * 4 + 1]!;
        const b = rgba[srcIdx * 4 + 2]!;
        fgR[dstIdx] = r;
        fgG[dstIdx] = g;
        fgB[dstIdx] = b;
        meanR += r;
        meanG += g;
        meanB += b;
      }
    }
  }
  const avgR = Math.round(meanR / fgCount);
  const avgG = Math.round(meanG / fgCount);
  const avgB = Math.round(meanB / fgCount);

  // Dilate foreground colors outward into transparent box margins to avoid texture border fringes
  for (let y = 0; y < fgHeight; y += 1) {
    for (let x = 0; x < fgWidth; x += 1) {
      const i = y * fgWidth + x;
      if (fgMask[i] === 1) continue;
      let bestR = avgR,
        bestG = avgG,
        bestB = avgB;
      let bestDist = Infinity;
      for (let rad = 1; rad <= 6; rad += 1) {
        let found = false;
        for (let dy = -rad; dy <= rad; dy += 1) {
          const ny = y + dy;
          if (ny < 0 || ny >= fgHeight) continue;
          for (let dx = -rad; dx <= rad; dx += 1) {
            const nx = x + dx;
            if (nx < 0 || nx >= fgWidth) continue;
            const ni = ny * fgWidth + nx;
            if (fgMask[ni] === 1) {
              const d = dx * dx + dy * dy;
              if (d < bestDist) {
                bestDist = d;
                bestR = fgR[ni]!;
                bestG = fgG[ni]!;
                bestB = fgB[ni]!;
                found = true;
              }
            }
          }
        }
        if (found) break;
      }
      fgR[i] = bestR;
      fgG[i] = bestG;
      fgB[i] = bestB;
    }
  }

  for (let ay = 0; ay < islandH; ay += 1) {
    const sy = Math.min(fgHeight - 1, Math.floor(((ay + 0.5) / islandH) * fgHeight));
    // Row boundary colors for side-island extrapolation
    let leftColor: readonly [number, number, number] = [avgR, avgG, avgB];
    let rightColor: readonly [number, number, number] = [avgR, avgG, avgB];
    for (let lx = 0; lx < fgWidth; lx += 1) {
      if (fgMask[sy * fgWidth + lx] === 1) {
        leftColor = [fgR[sy * fgWidth + lx]!, fgG[sy * fgWidth + lx]!, fgB[sy * fgWidth + lx]!];
        break;
      }
    }
    for (let rx = fgWidth - 1; rx >= 0; rx -= 1) {
      if (fgMask[sy * fgWidth + rx] === 1) {
        rightColor = [fgR[sy * fgWidth + rx]!, fgG[sy * fgWidth + rx]!, fgB[sy * fgWidth + rx]!];
        break;
      }
    }

    for (let ax = 0; ax < islandW; ax += 1) {
      const sx = Math.min(fgWidth - 1, Math.floor(((ax + 0.5) / islandW) * fgWidth));
      const srcOff = sy * fgWidth + sx;
      const r = fgR[srcOff]!;
      const g = fgG[srcOff]!;
      const b = fgB[srcOff]!;

      // Glossy studio estimate: bright highlights & saturated regions get crisp specular response
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
      const lumNorm = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      const roughByte = Math.round(clamp(0.48 - lumNorm * 0.18 - sat * 0.08, 0.22, 0.72) * 255);
      const metalByte = Math.round(clamp(0.18 + (1 - sat) * 0.22 * lumNorm, 0.08, 0.45) * 255);

      // 1) Front island
      const fOff = (ay * atlasW + ax) * 4;
      albedoRgba[fOff] = r;
      albedoRgba[fOff + 1] = g;
      albedoRgba[fOff + 2] = b;
      albedoRgba[fOff + 3] = 255;
      mrRgba[fOff] = 0;
      mrRgba[fOff + 1] = roughByte;
      mrRgba[fOff + 2] = metalByte;
      mrRgba[fOff + 3] = 255;

      // 2) Side rim island (blended edge color from silhouette sides)
      const sideBlend = ax / Math.max(1, islandW - 1);
      const sOff = (ay * atlasW + (islandW + ax)) * 4;
      albedoRgba[sOff] = Math.round(leftColor[0] * (1 - sideBlend) + rightColor[0] * sideBlend);
      albedoRgba[sOff + 1] = Math.round(leftColor[1] * (1 - sideBlend) + rightColor[1] * sideBlend);
      albedoRgba[sOff + 2] = Math.round(leftColor[2] * (1 - sideBlend) + rightColor[2] * sideBlend);
      albedoRgba[sOff + 3] = 255;
      mrRgba[sOff] = 0;
      mrRgba[sOff + 1] = Math.round(clamp(roughByte * 1.05, 64, 210));
      mrRgba[sOff + 2] = metalByte;
      mrRgba[sOff + 3] = 255;

      // 3) Back island (horizontally mirrored estimated albedo)
      const backSrcX = fgWidth - 1 - sx;
      const backOffSrc = sy * fgWidth + backSrcX;
      const bOff = (ay * atlasW + (islandW * 2 + ax)) * 4;
      albedoRgba[bOff] = fgR[backOffSrc]!;
      albedoRgba[bOff + 1] = fgG[backOffSrc]!;
      albedoRgba[bOff + 2] = fgB[backOffSrc]!;
      albedoRgba[bOff + 3] = 255;
      mrRgba[bOff] = 0;
      mrRgba[bOff + 1] = Math.round(clamp(roughByte * 1.1, 64, 215));
      mrRgba[bOff + 2] = metalByte;
      mrRgba[bOff + 3] = 255;
    }
  }

  const totalTriangles = indices.length / 3;
  const unseenFaceIndices: number[] = [];
  for (let f = frontTriCount; f < totalTriangles; f += 1) unseenFaceIndices.push(f);

  const observedFrontRegion = {
    width,
    height,
    foregroundPixels: fgCount,
    bboxPixels: { minX, minY, maxX, maxY },
    bboxNormalized: {
      minX: (minX - width / 2) / longestEdge,
      minY: (height / 2 - (maxY + 1)) / longestEdge,
      maxX: (maxX + 1 - width / 2) / longestEdge,
      maxY: (height / 2 - minY) / longestEdge,
    },
  };

  const reconstructionMetadata: Record<string, unknown> = {
    schemaVersion: 1,
    mode: 'product-turntable',
    sourceAssetId: input.sourceAssetId,
    observedFrontRegion,
    estimatedUnseenSurfaces: true,
    surfaceConfidence: 'estimated-unseen',
    artistReviewRequired: true,
    unseenSurfaceNotice:
      'Side and back geometry and textures are single-view estimates inferred from the front PNG; artist review is required.',
    unseenFaceIndices,
    surfaceRegions: {
      observedFront: {
        faceStart: frontTriStart,
        faceCount: frontTriCount,
        confidence: 'observed-front',
        uvIsland: { uMin: 0.004, uMax: 0.329, vMin: 0.004, vMax: 0.996 },
      },
      estimatedSide: {
        faceStart: sideTriStart,
        faceCount: sideTriCount,
        confidence: 'estimated-unseen',
        uvIsland: { uMin: 0.337, uMax: 0.662, vMin: 0.004, vMax: 0.996 },
      },
      estimatedBack: {
        faceStart: backTriStart,
        faceCount: backTriCount,
        confidence: 'estimated-unseen',
        uvIsland: { uMin: 0.671, uMax: 0.996, vMin: 0.004, vMax: 0.996 },
      },
    },
    vertexRegions: {
      frontVertexStart,
      frontVertexCount,
      sideVertexStart,
      sideVertexCount,
      backVertexStart,
      backVertexCount,
    },
    sideProfileControls: {
      depthScale,
      backBulgeRatio,
      rimThicknessRatio,
    },
  };

  const albedoPath = 'textures/product-albedo.png';
  const mrPath = 'textures/product-mr.png';
  const productMaterial: SceneMaterialV1 = {
    name: 'Product Studio PBR',
    color: [1, 1, 1],
    metallicFactor: 1,
    roughnessFactor: 1,
    emissiveFactor: [0, 0, 0],
    texture: albedoPath,
    baseColorTexture: albedoPath,
    metallicRoughnessTexture: mrPath,
  };

  const mesh: SceneMeshGeometryV1 = {
    id: 'product-mesh',
    name: 'Reconstructed Product Mesh',
    positions,
    normals,
    uvs,
    indices,
    primitiveMode: 'triangles',
  };

  const sceneId = input.sceneId ?? 'product-turntable-scene';
  const embeddedTextures = {
    [albedoPath]: {
      width: atlasW,
      height: atlasH,
      rgbaBase64: encodeUint8ArrayBase64(albedoRgba),
    },
    [mrPath]: {
      width: atlasW,
      height: atlasH,
      rgbaBase64: encodeUint8ArrayBase64(mrRgba),
    },
  };

  const scene = {
    version: 1 as const,
    id: sceneId,
    activeCameraNodeId: 'main-camera',
    nodes: {
      'main-camera': {
        id: 'main-camera',
        parentId: null,
        name: 'Turntable Camera',
        translation: [0, 0, 1.4521] as const,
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
        light: { kind: 'ambient' as const, color: [1, 1, 1] as const, intensity: 0.36 },
      },
      'key-light': {
        id: 'key-light',
        parentId: null,
        name: 'Studio Key Light',
        translation: [3.2, 4.5, 4.8] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
        light: { kind: 'directional' as const, color: [1, 0.97, 0.92] as const, intensity: 1.45 },
      },
      'fill-light': {
        id: 'fill-light',
        parentId: null,
        name: 'Studio Fill Light',
        translation: [-3.5, 1.5, 3.2] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
        light: { kind: 'point' as const, color: [0.82, 0.9, 1] as const, intensity: 1.5 },
      },
      'rim-light': {
        id: 'rim-light',
        parentId: null,
        name: 'Studio Rim Light',
        translation: [0.6, 3.8, -4.2] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
        light: { kind: 'point' as const, color: [1, 0.98, 0.94] as const, intensity: 1.9 },
      },
      'product-node': {
        id: 'product-node',
        parentId: null,
        name: 'Product Model',
        translation: [0, 0, 0] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
        meshId: 'product-mesh',
        materialId: 'product-material',
        reconstructionMetadata,
      },
    },
    materials: {
      'product-material': productMaterial,
    },
    meshes: {
      'product-mesh': mesh,
    },
    reconstructionMetadata,
    embeddedTextures,
  };

  if (!validateSceneDocumentV1(scene)) {
    throw new RangeError('Constructed product turntable SceneDocumentV1 failed validation.');
  }

  return {
    scene,
    albedoTexture: { path: albedoPath, width: atlasW, height: atlasH, rgba: albedoRgba },
    metallicRoughnessTexture: { path: mrPath, width: atlasW, height: atlasH, rgba: mrRgba },
    observedFrontRegion,
    unseenFaceIndices,
    frontFaceCount: frontTriCount,
    sideFaceCount: sideTriCount,
    backFaceCount: backTriCount,
  };
}

/**
 * Artist-adjustable side/depth geometry edit on a reconstructed product `SceneDocumentV1`.
 * Scales estimated front/back depth and side-wall thickness cleanly, recomputes smooth normals,
 * and preserves all unknown extra JSON fields.
 */
export function adjustProductSideProfile(
  scene: SceneDocumentV1,
  patch: ProductSideProfileAdjustment,
): SceneDocumentV1 {
  const nodeId = patch.nodeId ?? 'product-node';
  const node = scene.nodes[nodeId];
  if (
    node === undefined ||
    node.meshId === undefined ||
    scene.meshes?.[node.meshId] === undefined
  ) {
    throw new RangeError(`Product mesh node "${nodeId}" not found.`);
  }
  const mesh = scene.meshes[node.meshId]!;
  const sceneMeta = (scene as unknown as Record<string, unknown>).reconstructionMetadata as
    Record<string, unknown> | undefined;
  const nodeMeta = (node as unknown as Record<string, unknown>).reconstructionMetadata as
    Record<string, unknown> | undefined;
  const meta = nodeMeta ?? sceneMeta;
  if (meta === undefined || typeof meta !== 'object') {
    throw new RangeError('Product reconstructionMetadata is missing.');
  }
  const vertexRegions = meta.vertexRegions as Record<string, number> | undefined;
  const surfaceRegions = meta.surfaceRegions as Record<string, Record<string, number>> | undefined;
  const prevControls = meta.sideProfileControls as Record<string, number> | undefined;
  if (vertexRegions === undefined || surfaceRegions === undefined || prevControls === undefined) {
    throw new RangeError(
      'Product reconstructionMetadata lacks vertexRegions or sideProfileControls.',
    );
  }

  const prevDepth = prevControls.depthScale!;
  const prevBack = prevControls.backBulgeRatio!;
  const prevRim = prevControls.rimThicknessRatio!;

  const nextDepth = patch.depthScale ?? prevDepth;
  const nextBack = patch.backBulgeRatio ?? prevBack;
  const nextRim = patch.rimThicknessRatio ?? prevRim;
  if (
    !Number.isFinite(nextDepth) ||
    nextDepth <= 0.01 ||
    nextDepth > 4 ||
    !Number.isFinite(nextBack) ||
    nextBack <= 0.05 ||
    nextBack > 4 ||
    !Number.isFinite(nextRim) ||
    nextRim <= 0 ||
    nextRim > 1
  ) {
    throw new RangeError('Invalid product side profile adjustment parameters.');
  }

  const prevRimZ = prevDepth * prevRim;
  const nextRimZ = nextDepth * nextRim;
  const frontScale = nextDepth / prevDepth;
  const backScale = (nextDepth * nextBack) / (prevDepth * prevBack);

  const positions = mesh.positions.slice();
  const normals = mesh.normals ? mesh.normals.slice() : new Array<number>(positions.length).fill(0);

  const fStart = vertexRegions.frontVertexStart!;
  const fCount = vertexRegions.frontVertexCount!;
  const sStart = vertexRegions.sideVertexStart!;
  const sCount = vertexRegions.sideVertexCount!;
  const bStart = vertexRegions.backVertexStart!;
  const bCount = vertexRegions.backVertexCount!;

  const mapFrontZ = (z: number): number => nextRimZ + Math.max(0, z - prevRimZ) * frontScale;
  const mapBackZ = (z: number): number => -(nextRimZ + Math.max(0, -z - prevRimZ) * backScale);

  for (let v = fStart; v < fStart + fCount; v += 1) {
    positions[v * 3 + 2] = mapFrontZ(positions[v * 3 + 2]!);
  }
  for (let v = sStart; v < sStart + sCount; v += 1) {
    const z = positions[v * 3 + 2]!;
    positions[v * 3 + 2] = z >= 0 ? mapFrontZ(z) : mapBackZ(z);
  }
  for (let v = bStart; v < bStart + bCount; v += 1) {
    positions[v * 3 + 2] = mapBackZ(positions[v * 3 + 2]!);
  }

  if (mesh.indices !== undefined) {
    const obsFront = surfaceRegions.observedFront!;
    const estBack = surfaceRegions.estimatedBack!;
    recomputeRangeVertexNormals(
      positions,
      normals,
      mesh.indices,
      obsFront.faceStart!,
      obsFront.faceCount!,
      fStart,
      fCount,
      [0, 0, 1],
    );
    recomputeRangeVertexNormals(
      positions,
      normals,
      mesh.indices,
      estBack.faceStart!,
      estBack.faceCount!,
      bStart,
      bCount,
      [0, 0, -1],
    );
  }

  const nextControls = {
    depthScale: nextDepth,
    backBulgeRatio: nextBack,
    rimThicknessRatio: nextRim,
  };
  const nextNodeMeta = {
    ...(nodeMeta ?? {}),
    sideProfileControls: nextControls,
    artistEditedSideProfile: true,
    artistReviewRequired: true,
    estimatedUnseenSurfaces: true,
    surfaceConfidence: 'estimated-unseen',
  };
  const nextSceneMeta = {
    ...(sceneMeta ?? {}),
    sideProfileControls: nextControls,
    artistEditedSideProfile: true,
    artistReviewRequired: true,
    estimatedUnseenSurfaces: true,
    surfaceConfidence: 'estimated-unseen',
  };

  const nextScene = {
    ...scene,
    nodes: {
      ...scene.nodes,
      [nodeId]: {
        ...node,
        reconstructionMetadata: nextNodeMeta,
      } as SceneDocumentV1['nodes'][string],
    },
    meshes: {
      ...scene.meshes,
      [mesh.id]: {
        ...mesh,
        positions,
        normals,
      },
    },
    reconstructionMetadata: nextSceneMeta,
  } as SceneDocumentV1;
  if (!validateSceneDocumentV1(nextScene)) {
    throw new RangeError('Adjusting product side profile produced an invalid SceneDocumentV1.');
  }
  return nextScene;
}
