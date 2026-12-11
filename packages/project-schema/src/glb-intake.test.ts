import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { GLB_INTAKE_CEILINGS } from './offline-3d-budget.js';
import { computeSceneWorldMatrices, createCubePrimitiveGeometry } from './scene-primitives.js';
import {
  applyDefaultSceneStaging,
  computeSceneWorldBounds,
  decomposeGltfMatrix4ToTrs,
  eulerXyzToQuaternion,
  exportSceneDocumentToGlb,
  exportSceneDocumentToStandaloneGltf,
  importGlbToSceneDocument,
  importGltfToSceneDocument,
  parseGlbBinary,
  preflightGlbIntake,
  sha256Hex,
} from './scene-interchange.js';
import { validateSceneDocumentV1, type SceneDocumentV1, type SceneVector3 } from './v1.js';

// ============================================================================
// Independent glTF 2.0 / GLB / PNG Synthetic Fixture Builders (Zero JOY Extras)
// ============================================================================

class BinPacker {
  private readonly parts: Uint8Array[] = [];
  private offset = 0;

  push(bytes: Uint8Array): { readonly byteOffset: number; readonly byteLength: number } {
    const pad = (4 - (this.offset % 4)) % 4;
    if (pad > 0) {
      this.parts.push(new Uint8Array(pad));
      this.offset += pad;
    }
    const byteOffset = this.offset;
    this.parts.push(bytes);
    this.offset += bytes.byteLength;
    return { byteOffset, byteLength: bytes.byteLength };
  }

  finish(): Uint8Array {
    const pad = (4 - (this.offset % 4)) % 4;
    const out = new Uint8Array(this.offset + pad);
    let cursor = 0;
    for (const p of this.parts) {
      out.set(p, cursor);
      cursor += p.byteLength;
    }
    return out;
  }
}

function f32(vals: readonly number[]): Uint8Array {
  const buf = new ArrayBuffer(vals.length * 4);
  const view = new DataView(buf);
  for (let i = 0; i < vals.length; i += 1) view.setFloat32(i * 4, vals[i]!, true);
  return new Uint8Array(buf);
}

function u16(vals: readonly number[]): Uint8Array {
  const buf = new ArrayBuffer(vals.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < vals.length; i += 1) view.setUint16(i * 2, vals[i]!, true);
  return new Uint8Array(buf);
}

function packGlb(gltf: Record<string, unknown>, bin: Uint8Array): Uint8Array {
  const rawJson = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (rawJson.byteLength % 4)) % 4;
  const jsonLen = rawJson.byteLength + jsonPad;
  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const binLen = bin.byteLength + binPad;
  const hasBin = binLen > 0;
  const totalLen = 12 + 8 + jsonLen + (hasBin ? 8 + binLen : 0);
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(rawJson, 20);
  for (let i = 0; i < jsonPad; i += 1) out[20 + rawJson.byteLength + i] = 0x20;
  if (hasBin) {
    const binOff = 20 + jsonLen;
    view.setUint32(binOff, binLen, true);
    view.setUint32(binOff + 4, 0x004e4942, true);
    out.set(bin, binOff + 8);
  }
  return out;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.byteLength));
  view.setUint32(8 + data.byteLength, crc, false);
  return chunk;
}

/** Synthesize a genuine valid uncompressed 2x2 RGBA PNG without external dependencies. */
function makeSynthetic2x2Png(): Uint8Array {
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, 2, false);
  ihdrView.setUint32(4, 2, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Raw scanlines: 2 rows x (1 filter byte + 2*4 RGBA bytes) = 18 bytes
  const raw = new Uint8Array([
    0, 235, 45, 45, 255, 35, 195, 70, 255, 0, 45, 110, 240, 255, 245, 210, 40, 255,
  ]);
  // Zlib stored block (header 78 01 + stored block 01 len nlen + raw + adler32)
  const zlib = new Uint8Array(2 + 5 + raw.byteLength + 4);
  const zView = new DataView(zlib.buffer);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  zlib[2] = 0x01;
  zView.setUint16(3, raw.byteLength, true);
  zView.setUint16(5, ~raw.byteLength & 0xffff, true);
  zlib.set(raw, 7);
  zView.setUint32(7 + raw.byteLength, adler32(raw), false);

  const cIhdr = makePngChunk('IHDR', ihdr);
  const cIdat = makePngChunk('IDAT', zlib);
  const cIend = makePngChunk('IEND', new Uint8Array(0));
  const out = new Uint8Array(signature.length + cIhdr.length + cIdat.length + cIend.length);
  let off = 0;
  for (const part of [signature, cIhdr, cIdat, cIend]) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

function makeSyntheticJpegStub(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
  ]);
}

function columnMajorTrsMatrix(t: SceneVector3, rotYRad: number, s: SceneVector3): number[] {
  const c = Math.cos(rotYRad);
  const sn = Math.sin(rotYRad);
  return [
    c * s[0],
    0,
    -sn * s[0],
    0,
    0,
    s[1],
    0,
    0,
    sn * s[2],
    0,
    c * s[2],
    0,
    t[0],
    t[1],
    t[2],
    1,
  ];
}

function projectPointWithActiveCamera(
  scene: SceneDocumentV1,
  point: SceneVector3,
  aspect = 16 / 9,
): { readonly ndcX: number; readonly ndcY: number; readonly ndcZ: number; readonly clipW: number } {
  const camId = scene.activeCameraNodeId!;
  const camNode = scene.nodes[camId]!;
  const cam = camNode.camera!;
  const worldMats = computeSceneWorldMatrices(scene);
  const camWorld = worldMats[camId]!.worldMatrix;

  // Invert rigid/TRS world matrix via 4x4 Gauss-Jordan or view basis:
  // camWorld = [xAxis, yAxis, zAxis, pos]
  const px = point[0] - camWorld[12]!;
  const py = point[1] - camWorld[13]!;
  const pz = point[2] - camWorld[14]!;
  const xScaleSq = camWorld[0]! ** 2 + camWorld[1]! ** 2 + camWorld[2]! ** 2;
  const yScaleSq = camWorld[4]! ** 2 + camWorld[5]! ** 2 + camWorld[6]! ** 2;
  const zScaleSq = camWorld[8]! ** 2 + camWorld[9]! ** 2 + camWorld[10]! ** 2;
  const vx = (camWorld[0]! * px + camWorld[1]! * py + camWorld[2]! * pz) / xScaleSq;
  const vy = (camWorld[4]! * px + camWorld[5]! * py + camWorld[6]! * pz) / yScaleSq;
  const vz = (camWorld[8]! * px + camWorld[9]! * py + camWorld[10]! * pz) / zScaleSq;

  const f = 1 / Math.tan((cam.verticalFovDeg * Math.PI) / 360);
  const nf = 1 / (cam.near - cam.far);
  const cx = (f / aspect) * vx;
  const cy = f * vy;
  const cz = (cam.far + cam.near) * nf * vz + 2 * cam.far * cam.near * nf;
  const cw = -vz;
  return {
    ndcX: cx / cw,
    ndcY: cy / cw,
    ndcZ: cz / cw,
    clipW: cw,
  };
}

function buildIndependentMultiPrimitiveGlb(): {
  readonly glbBytes: Uint8Array;
  readonly pngBytes: Uint8Array;
} {
  const pngBytes = makeSynthetic2x2Png();
  const packer = new BinPacker();
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];

  const pushAcc = (
    bytes: Uint8Array,
    componentType: number,
    type: string,
    count: number,
    target?: number,
    min?: number[],
    max?: number[],
  ): number => {
    const { byteOffset, byteLength } = packer.push(bytes);
    const bvIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength,
      ...(target === undefined ? {} : { target }),
    });
    const accIdx = accessors.length;
    accessors.push({
      bufferView: bvIdx,
      byteOffset: 0,
      componentType,
      count,
      type,
      ...(min === undefined ? {} : { min }),
      ...(max === undefined ? {} : { max }),
    });
    return accIdx;
  };

  // Primitive 0 of Mesh 0: Base cube (1.6 x 1.2 x 1.6)
  const baseCube = createCubePrimitiveGeometry('temp-cube', {
    width: 1.6,
    height: 1.2,
    depth: 1.6,
  });
  const p0Pos = pushAcc(
    f32(baseCube.positions),
    5126,
    'VEC3',
    baseCube.positions.length / 3,
    34962,
    [-0.8, -0.6, -0.8],
    [0.8, 0.6, 0.8],
  );
  const p0Norm = pushAcc(
    f32(baseCube.normals!),
    5126,
    'VEC3',
    baseCube.positions.length / 3,
    34962,
  );
  const p0Uv = pushAcc(f32(baseCube.uvs!), 5126, 'VEC2', baseCube.positions.length / 3, 34962);
  const p0Idx = pushAcc(u16(baseCube.indices!), 5123, 'SCALAR', baseCube.indices!.length, 34963);

  // Primitive 1 of Mesh 0: Cap pyramid atop base cube (Y in [0.6, 1.5])
  const capPosVals = [
    -0.65, 0.6, 0.65, 0.65, 0.6, 0.65, 0.65, 0.6, -0.65, -0.65, 0.6, -0.65, 0, 1.5, 0,
  ];
  const capNormVals = [-0.5, 0.6, 0.5, 0.5, 0.6, 0.5, 0.5, 0.6, -0.5, -0.5, 0.6, -0.5, 0, 1, 0];
  const capUvVals = [0, 0, 1, 0, 1, 1, 0, 1, 0.5, 0.5];
  const capIdxVals = [0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4, 0, 2, 1, 0, 3, 2];
  const p1Pos = pushAcc(
    f32(capPosVals),
    5126,
    'VEC3',
    5,
    34962,
    [-0.65, 0.6, -0.65],
    [0.65, 1.5, 0.65],
  );
  const p1Norm = pushAcc(f32(capNormVals), 5126, 'VEC3', 5, 34962);
  const p1Uv = pushAcc(f32(capUvVals), 5126, 'VEC2', 5, 34962);
  const p1Idx = pushAcc(u16(capIdxVals), 5123, 'SCALAR', capIdxVals.length, 34963);

  // Mesh 1 (single primitive): Accent emblem box offset further
  const badgeCube = createCubePrimitiveGeometry('temp-badge', {
    width: 0.6,
    height: 0.6,
    depth: 0.6,
  });
  const m1Pos = pushAcc(
    f32(badgeCube.positions),
    5126,
    'VEC3',
    badgeCube.positions.length / 3,
    34962,
    [-0.3, -0.3, -0.3],
    [0.3, 0.3, 0.3],
  );
  const m1Norm = pushAcc(
    f32(badgeCube.normals!),
    5126,
    'VEC3',
    badgeCube.positions.length / 3,
    34962,
  );
  const m1Uv = pushAcc(f32(badgeCube.uvs!), 5126, 'VEC2', badgeCube.positions.length / 3, 34962);
  const m1Idx = pushAcc(u16(badgeCube.indices!), 5123, 'SCALAR', badgeCube.indices!.length, 34963);

  // Embedded PNG image in bufferView
  const imgSpan = packer.push(pngBytes);
  const imgBvIdx = bufferViews.length;
  bufferViews.push({ buffer: 0, byteOffset: imgSpan.byteOffset, byteLength: imgSpan.byteLength });

  const bin = packer.finish();
  const gltf: Record<string, unknown> = {
    asset: { version: '2.0', generator: 'Independent External Tool v9.9' },
    extensionsUsed: ['KHR_texture_transform'],
    scene: 0,
    scenes: [{ name: 'ExternalOffOrigin', nodes: [0] }],
    nodes: [
      {
        name: 'AssemblyRoot',
        matrix: columnMajorTrsMatrix([50, 12, -30], 0.35, [1.5, 1.5, 1.5]),
        children: [1, 2],
      },
      {
        name: 'HeroProp',
        mesh: 0,
      },
      {
        name: 'AccentBadge',
        translation: [1.4, 0.5, 0],
        mesh: 1,
      },
    ],
    meshes: [
      {
        name: 'DualMaterialProp',
        primitives: [
          {
            attributes: { POSITION: p0Pos, NORMAL: p0Norm, TEXCOORD_0: p0Uv },
            indices: p0Idx,
            material: 0,
            mode: 4,
          },
          {
            attributes: { POSITION: p1Pos, NORMAL: p1Norm, TEXCOORD_0: p1Uv },
            indices: p1Idx,
            material: 1,
            mode: 4,
          },
        ],
      },
      {
        name: 'BadgeMesh',
        primitives: [
          {
            attributes: { POSITION: m1Pos, NORMAL: m1Norm, TEXCOORD_0: m1Uv },
            indices: m1Idx,
            material: 2,
            mode: 4,
          },
        ],
      },
    ],
    materials: [
      {
        name: 'PaintedWood',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 0.98, 0.95, 1],
          baseColorTexture: { index: 0 },
          metallicFactor: 0.15,
          roughnessFactor: 0.45,
        },
      },
      {
        name: 'AnodizedCap',
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorFactor: [0.15, 0.55, 0.92, 1],
          metallicFactor: 0.85,
          roughnessFactor: 0.25,
        },
      },
      {
        name: 'GoldEmblem',
        pbrMetallicRoughness: {
          baseColorFactor: [0.95, 0.78, 0.2, 1],
          metallicFactor: 0.9,
          roughnessFactor: 0.2,
        },
        occlusionTexture: { index: 0 },
      },
    ],
    images: [
      {
        name: 'albedo-map',
        bufferView: imgBvIdx,
        mimeType: 'image/png',
      },
    ],
    textures: [{ sampler: 0, source: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987 }],
    bufferViews,
    accessors,
    buffers: [{ byteLength: bin.byteLength }],
  };

  return { glbBytes: packGlb(gltf, bin), pngBytes };
}

function buildSkinnedMultiPrimitiveGlb(): Uint8Array {
  const packer = new BinPacker();
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];

  const pushAcc = (
    bytes: Uint8Array,
    componentType: number,
    type: string,
    count: number,
    target?: number,
  ): number => {
    const { byteOffset, byteLength } = packer.push(bytes);
    const bvIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength,
      ...(target === undefined ? {} : { target }),
    });
    const accIdx = accessors.length;
    accessors.push({ bufferView: bvIdx, byteOffset: 0, componentType, count, type });
    return accIdx;
  };

  // Primitive 0: lower segment weighted mostly to bone 0
  const p0Pos = pushAcc(f32([0, 0, 0, 1, 0, 0, 0.5, 1, 0]), 5126, 'VEC3', 3, 34962);
  const p0Norm = pushAcc(f32([0, 0, 1, 0, 0, 1, 0, 0, 1]), 5126, 'VEC3', 3, 34962);
  const p0Joints = pushAcc(
    new Uint8Array([0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0]),
    5121,
    'VEC4',
    3,
    34962,
  );
  const p0Weights = pushAcc(
    f32([1, 0, 0, 0, 0.5, 0.5, 0, 0, 0.2, 0.8, 0, 0]),
    5126,
    'VEC4',
    3,
    34962,
  );
  const p0Idx = pushAcc(u16([0, 1, 2]), 5123, 'SCALAR', 3, 34963);

  // Primitive 1: upper segment weighted mostly to bone 1
  const p1Pos = pushAcc(f32([0, 1, 0, 1, 1, 0, 0.5, 2, 0]), 5126, 'VEC3', 3, 34962);
  const p1Norm = pushAcc(f32([0, 0, 1, 0, 0, 1, 0, 0, 1]), 5126, 'VEC3', 3, 34962);
  const p1Joints = pushAcc(
    new Uint8Array([0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
    5121,
    'VEC4',
    3,
    34962,
  );
  const p1Weights = pushAcc(f32([0.4, 0.6, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), 5126, 'VEC4', 3, 34962);
  const p1Idx = pushAcc(u16([0, 1, 2]), 5123, 'SCALAR', 3, 34963);

  // Inverse bind matrices for 2 bones (bone 0 at origin, bone 1 translated +1Y)
  const ibm = pushAcc(
    f32([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0,
      1,
    ]),
    5126,
    'MAT4',
    2,
  );

  // Animation: joint 1 rotation + root node CUBICSPLINE translation
  const animTimes = pushAcc(f32([0, 1]), 5126, 'SCALAR', 2);
  const q0 = eulerXyzToQuaternion([0, 0, 0]);
  const q1 = eulerXyzToQuaternion([0, 0, Math.PI / 3]);
  const animRotVals = pushAcc(f32([...q0, ...q1]), 5126, 'VEC4', 2);
  const cubicTransVals = pushAcc(
    f32([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0]),
    5126,
    'VEC3',
    6,
  );

  const bin = packer.finish();
  const gltf: Record<string, unknown> = {
    asset: { version: '2.0', generator: 'External Rigged Exporter' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'ArmatureMesh', mesh: 0, skin: 0, children: [1] },
      { name: 'BaseBone', translation: [0, 0, 0], children: [2] },
      { name: 'TipBone', translation: [0, 1, 0] },
    ],
    meshes: [
      {
        name: 'TwoPartArm',
        primitives: [
          {
            attributes: {
              POSITION: p0Pos,
              NORMAL: p0Norm,
              JOINTS_0: p0Joints,
              WEIGHTS_0: p0Weights,
            },
            indices: p0Idx,
            material: 0,
          },
          {
            attributes: {
              POSITION: p1Pos,
              NORMAL: p1Norm,
              JOINTS_0: p1Joints,
              WEIGHTS_0: p1Weights,
            },
            indices: p1Idx,
            material: 1,
          },
        ],
      },
    ],
    materials: [
      { name: 'LowerSleeve', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.2, 1] } },
      { name: 'UpperCuff', pbrMetallicRoughness: { baseColorFactor: [0.2, 0.5, 0.9, 1] } },
    ],
    skins: [
      {
        name: 'ArmSkin',
        inverseBindMatrices: ibm,
        skeleton: 1,
        joints: [1, 2],
      },
    ],
    animations: [
      {
        name: 'Flex',
        samplers: [
          { input: animTimes, interpolation: 'LINEAR', output: animRotVals },
          { input: animTimes, interpolation: 'CUBICSPLINE', output: cubicTransVals },
        ],
        channels: [
          { sampler: 0, target: { node: 2, path: 'rotation' } },
          { sampler: 1, target: { node: 0, path: 'translation' } },
        ],
      },
    ],
    bufferViews,
    accessors,
    buffers: [{ byteLength: bin.byteLength }],
  };
  return packGlb(gltf, bin);
}

// ============================================================================
// S1 Qualification Tests
// ============================================================================

describe('S1 standard multi-primitive, matrix, embedded texture & camera-less GLB intake', () => {
  it('computes genuine FIPS-180-4 SHA-256 matching node:crypto in pure TypeScript', () => {
    for (const sample of [
      new Uint8Array(0),
      new TextEncoder().encode('abc'),
      makeSynthetic2x2Png(),
    ]) {
      const expected = createHash('sha256').update(sample).digest('hex');
      expect(sha256Hex(sample)).toBe(expected);
    }
  });

  it('imports an external camera-less multi-node, multi-primitive, matrix, embedded-PNG, off-origin GLB with fitted camera & 3-point lights', () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('Unexpected network access during GLB intake');
    });
    vi.stubGlobal('fetch', fetchSpy);

    try {
      const { glbBytes, pngBytes } = buildIndependentMultiPrimitiveGlb();
      const preflight = preflightGlbIntake(glbBytes);
      expect(preflight.ok).toBe(true);
      expect(preflight.nodeCount).toBe(3);
      expect(preflight.meshCount).toBe(2);
      expect(preflight.primitiveCount).toBe(3);
      expect(preflight.embeddedImageCount).toBe(1);
      expect(preflight.totalEmbeddedImageBytes).toBe(pngBytes.byteLength);
      expect(preflight.allocationEstimateBytes).toBeGreaterThan(glbBytes.byteLength);

      const imported = importGlbToSceneDocument(glbBytes, { sceneId: 's1-external-hero' });
      expect(validateSceneDocumentV1(imported.scene)).toBe(true);
      expect(imported.parsedGlb.validationIssues).toEqual([]);
      expect(imported.allocationEstimateBytes).toBe(preflight.allocationEstimateBytes);

      // Matrix node decomposed cleanly ([50, 12, -30], Y=0.35, scale=1.5)
      const rootNode = imported.scene.nodes['node-0']!;
      expect(rootNode.name).toBe('AssemblyRoot');
      expect(rootNode.translation).toEqual([50, 12, -30]);
      expect(rootNode.rotation[1]).toBeCloseTo(0.35, 5);
      expect(rootNode.scale[0]).toBeCloseTo(1.5, 5);
      expect(rootNode.scale[1]).toBeCloseTo(1.5, 5);
      expect(rootNode.scale[2]).toBeCloseTo(1.5, 5);

      // Multi-primitive mesh split into independently selectable child nodes preserving hierarchy & materials
      const prim0Node = imported.scene.nodes['node-1']!;
      const prim1Node = imported.scene.nodes['node-1-prim-1']!;
      const badgeNode = imported.scene.nodes['node-2']!;
      expect(prim0Node.parentId).toBe('node-0');
      expect(prim1Node.parentId).toBe('node-1');
      expect(badgeNode.parentId).toBe('node-0');
      expect(prim0Node.meshId).toBe('mesh-0');
      expect(prim1Node.meshId).toBe('mesh-0-prim-1');
      expect(prim0Node.materialId).toBe('material-0');
      expect(prim1Node.materialId).toBe('material-1');
      expect(badgeNode.materialId).toBe('material-2');

      // Embedded PNG extracted with exact SHA-256 and bound to material slot + occlusion slot
      const expectedSha = createHash('sha256').update(pngBytes).digest('hex');
      expect(imported.embeddedImages).toHaveLength(1);
      expect(imported.embeddedImages[0]).toMatchObject({
        imageIndex: 0,
        name: 'albedo-map',
        mimeType: 'image/png',
        byteLength: pngBytes.byteLength,
        sha256: expectedSha,
        relativePath: `assets/textures/glb-${expectedSha}.png`,
      });
      expect(imported.embeddedImages[0]!.bytes).toEqual(pngBytes);
      expect(imported.scene.materials['material-0']?.baseColorTexture).toBe(
        `assets/textures/glb-${expectedSha}.png`,
      );
      expect(imported.scene.materials['material-2']?.occlusionTexture).toBe(
        `assets/textures/glb-${expectedSha}.png`,
      );
      expect(imported.resourceReport.ok).toBe(true);
      expect(imported.resourceReport.missingTextures).toEqual([]);
      expect(imported.resourceReport.resolvedTextures.length).toBeGreaterThanOrEqual(2);

      // Auto-fitted camera frames off-origin world AABB & 3-point lighting added
      const camId = imported.scene.activeCameraNodeId!;
      expect(camId).toBeDefined();
      expect(imported.stagingApplied.fittedCameraNodeId).toBe(camId);
      expect(imported.stagingApplied.createdLights).toEqual([
        'ambient-light',
        'key-light',
        'fill-light',
        'rim-light',
      ]);
      const bounds = computeSceneWorldBounds(imported.scene);
      expect(bounds.hasGeometry).toBe(true);
      expect(bounds.center[0]).toBeGreaterThan(48);
      expect(bounds.center[1]).toBeGreaterThan(11);
      expect(bounds.center[2]).toBeLessThan(-28);

      const centerProj = projectPointWithActiveCamera(imported.scene, bounds.center);
      expect(centerProj.clipW).toBeGreaterThan(0);
      expect(Math.abs(centerProj.ndcX)).toBeLessThan(0.02);
      expect(Math.abs(centerProj.ndcY)).toBeLessThan(0.02);

      for (const x of [bounds.min[0], bounds.max[0]]) {
        for (const y of [bounds.min[1], bounds.max[1]]) {
          for (const z of [bounds.min[2], bounds.max[2]]) {
            const p = projectPointWithActiveCamera(imported.scene, [x, y, z]);
            expect(p.clipW).toBeGreaterThan(0);
            expect(Math.abs(p.ndcX)).toBeLessThanOrEqual(1);
            expect(Math.abs(p.ndcY)).toBeLessThanOrEqual(1);
          }
        }
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fits tiny (0.02), off-origin, and tall (0.5x8x0.5) scenes cleanly and honors staging options', () => {
    const makeCubeDoc = (
      id: string,
      w: number,
      h: number,
      d: number,
      translation: SceneVector3,
    ): SceneDocumentV1 => ({
      version: 1,
      id,
      nodes: {
        subject: {
          id: 'subject',
          parentId: null,
          name: 'Subject',
          translation,
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          meshId: 'm',
        },
      },
      materials: {},
      meshes: { m: createCubePrimitiveGeometry('m', { width: w, height: h, depth: d }) },
    });

    for (const [label, doc] of [
      ['tiny', makeCubeDoc('tiny', 0.02, 0.02, 0.02, [0, 0, 0])],
      ['off-origin', makeCubeDoc('off-origin', 2, 2, 2, [50, 12, -30])],
      ['tall', makeCubeDoc('tall', 0.5, 8, 0.5, [0, 4, 0])],
    ] as const) {
      const staged = applyDefaultSceneStaging(doc);
      expect(staged.activeCameraNodeId, label).toBeDefined();
      const bounds = computeSceneWorldBounds(staged);
      const centerProj = projectPointWithActiveCamera(staged, bounds.center, 1);
      expect(Math.abs(centerProj.ndcX), label).toBeLessThan(0.02);
      expect(Math.abs(centerProj.ndcY), label).toBeLessThan(0.02);
      for (const x of [bounds.min[0], bounds.max[0]]) {
        for (const y of [bounds.min[1], bounds.max[1]]) {
          for (const z of [bounds.min[2], bounds.max[2]]) {
            const p = projectPointWithActiveCamera(staged, [x, y, z], 1);
            expect(p.clipW, label).toBeGreaterThan(0);
            expect(Math.abs(p.ndcX), label).toBeLessThanOrEqual(1);
            expect(Math.abs(p.ndcY), label).toBeLessThanOrEqual(1);
          }
        }
      }
      if (label === 'tiny') {
        expect(staged.nodes[staged.activeCameraNodeId!]!.camera!.near).toBeLessThan(0.02);
      }
    }

    // Opting out of auto camera/lighting preserves camera-less/light-less structure
    const unstaged = applyDefaultSceneStaging(makeCubeDoc('raw', 1, 1, 1, [0, 0, 0]), {
      camera: 'imported',
      lighting: 'none',
    });
    expect(unstaged.activeCameraNodeId).toBeUndefined();
    expect(Object.values(unstaged.nodes).filter((n) => n.light !== undefined)).toHaveLength(0);
  });

  it('imports and round-trips skinned multi-primitive multi-bone GLB and standalone glTF cleanly', () => {
    const skinnedGlb = buildSkinnedMultiPrimitiveGlb();
    const imported = importGlbToSceneDocument(skinnedGlb);
    expect(validateSceneDocumentV1(imported.scene)).toBe(true);

    // Both primitives receive valid skeletons sharing the 2 bones + explicit inverseBindMatrices
    expect(imported.scene.skeletons).toHaveLength(2);
    expect(imported.scene.skeletons!.map((s) => s.meshNodeId)).toEqual(['node-0', 'node-0-prim-1']);
    expect(imported.scene.skeletons![0]!.joints[1]!.inverseBindMatrix).toHaveLength(16);
    expect(imported.scene.skeletons![0]!.joints[1]!.inverseBindMatrix![13]).toBeCloseTo(-1, 5);
    expect(imported.scene.animations?.[0]?.tracks).toHaveLength(2);
    const cubicTrack = imported.scene.animations![0]!.tracks.find((t) => t.targetKind === 'node')!;
    expect(cubicTrack.interpolation).toBe('catmull-rom');
    expect(cubicTrack.values).toEqual([0, 0, 0, 2, 0, 0]);

    // Round-trip back through JOY GLB export & re-import preserves both primitive skins & joint animation
    const reExported = exportSceneDocumentToGlb(imported.scene);
    const reImported = importGlbToSceneDocument(reExported);
    expect(validateSceneDocumentV1(reImported.scene)).toBe(true);
    expect(reImported.scene.skeletons).toHaveLength(2);
    expect(reImported.scene.animations?.[0]?.tracks.some((t) => t.targetKind === 'joint')).toBe(
      true,
    );

    // Standalone glTF data:application/octet-stream;base64 round-trip stays intact
    const standalone = exportSceneDocumentToStandaloneGltf(imported.scene);
    const gltfParsed = JSON.parse(standalone.gltfText) as Record<string, unknown>;
    const reImportedGltf = importGltfToSceneDocument(gltfParsed);
    expect(validateSceneDocumentV1(reImportedGltf.scene)).toBe(true);
    expect(reImportedGltf.scene.skeletons).toHaveLength(2);
  });

  it('extracts embedded JPEG bufferViews and emits SceneMissingTextureLoss for missing optional external textures', () => {
    const packer = new BinPacker();
    const posAccSpan = packer.push(f32([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const uvAccSpan = packer.push(f32([0, 0, 1, 0, 0, 1]));
    const jpegBytes = makeSyntheticJpegStub();
    const imgSpan = packer.push(jpegBytes);
    const bin = packer.finish();

    const gltf: Record<string, unknown> = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: posAccSpan.byteOffset, byteLength: posAccSpan.byteLength },
        { buffer: 0, byteOffset: uvAccSpan.byteOffset, byteLength: uvAccSpan.byteLength },
        { buffer: 0, byteOffset: imgSpan.byteOffset, byteLength: imgSpan.byteLength },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
      ],
      images: [
        { name: 'embedded-jpg', bufferView: 2, mimeType: 'image/jpeg' },
        { uri: 'textures/missing-normal.png' },
      ],
      textures: [{ source: 0 }, { source: 1 }],
      materials: [
        {
          name: 'MixedMat',
          pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
          normalTexture: { index: 1 },
        },
      ],
      meshes: [
        {
          primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }],
        },
      ],
      nodes: [{ name: 'Card', mesh: 0 }],
    };

    const imported = importGlbToSceneDocument(packGlb(gltf, bin));
    expect(imported.embeddedImages).toHaveLength(1);
    expect(imported.embeddedImages[0]).toMatchObject({
      mimeType: 'image/jpeg',
      byteLength: jpegBytes.byteLength,
      sha256: sha256Hex(jpegBytes),
      relativePath: `assets/textures/glb-${sha256Hex(jpegBytes)}.jpg`,
    });
    expect(imported.resourceReport.ok).toBe(false);
    expect(imported.resourceReport.sceneValid).toBe(true);
    expect(imported.resourceReport.resolvedTextures).toEqual([
      expect.objectContaining({
        materialId: 'material-0',
        slot: 'baseColorTexture',
        relativePath: imported.embeddedImages[0]!.relativePath,
      }),
    ]);
    expect(imported.resourceReport.missingTextures).toEqual([
      expect.objectContaining({
        materialId: 'material-0',
        slot: 'normalTexture',
        expectedRelativePath: 'textures/missing-normal.png',
        affectedNodeIds: ['node-0'],
        fallbackApplied: 'default-pbr-scalar',
      }),
    ]);
  });

  it('rejects malformed, out-of-bounds, cyclic, oversized, and singular-matrix GLBs pre-allocation', () => {
    const validPos = f32([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const badMagic = new Uint8Array(20);
    new DataView(badMagic.buffer).setUint32(0, 0xdeadbeef, true);
    expect(() => preflightGlbIntake(badMagic)).toThrow(/magic/i);

    const truncated = packGlb({ asset: { version: '2.0' } }, new Uint8Array(0)).subarray(0, 16);
    expect(() => preflightGlbIntake(truncated)).toThrow(/minimum 20-byte/i);

    // Out-of-range triangle index (index 5 >= vertexCount 3)
    const oobBin = new BinPacker();
    const oobP = oobBin.push(validPos);
    const oobI = oobBin.push(u16([0, 1, 5]));
    const oobGlb = packGlb(
      {
        asset: { version: '2.0' },
        buffers: [{ byteLength: oobBin.finish().byteLength }],
        bufferViews: [
          { buffer: 0, byteOffset: oobP.byteOffset, byteLength: oobP.byteLength },
          { buffer: 0, byteOffset: oobI.byteOffset, byteLength: oobI.byteLength },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
          { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
        nodes: [{ mesh: 0 }],
      },
      oobBin.finish(),
    );
    expect(() => preflightGlbIntake(oobGlb)).toThrow(/out of range/i);

    // Non-triangle primitive mode
    const lineBin = new BinPacker();
    const lp = lineBin.push(validPos);
    const lineGlb = packGlb(
      {
        asset: { version: '2.0' },
        buffers: [{ byteLength: lp.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: lp.byteOffset, byteLength: lp.byteLength }],
        accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 1 }] }],
        nodes: [{ mesh: 0 }],
      },
      lineBin.finish(),
    );
    expect(() => preflightGlbIntake(lineGlb)).toThrow(/TRIANGLES/i);

    // Hierarchy depth > 32
    const deepNodes = Array.from({ length: 33 }, (_, i) => (i < 32 ? { children: [i + 1] } : {}));
    expect(() =>
      preflightGlbIntake(
        packGlb({ asset: { version: '2.0' }, nodes: deepNodes }, new Uint8Array(0)),
      ),
    ).toThrow(/maxHierarchyDepth/i);
    const depth32Nodes = Array.from({ length: 32 }, (_, i) =>
      i < 31 ? { children: [i + 1] } : {},
    );
    expect(
      preflightGlbIntake(
        packGlb({ asset: { version: '2.0' }, nodes: depth32Nodes }, new Uint8Array(0)),
      ).maxHierarchyDepth,
    ).toBe(32);

    // Singular / non-affine matrix & matrix+TRS conflict
    expect(() =>
      decomposeGltfMatrix4ToTrs([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
    ).toThrow(/singular/i);
    expect(() =>
      decomposeGltfMatrix4ToTrs([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1]),
    ).toThrow(/affine/i);
    expect(() =>
      preflightGlbIntake(
        packGlb(
          {
            asset: { version: '2.0' },
            nodes: [
              { matrix: columnMajorTrsMatrix([0, 0, 0], 0, [1, 1, 1]), translation: [1, 0, 0] },
            ],
          },
          new Uint8Array(0),
        ),
      ),
    ).toThrow(/cannot define both matrix and TRS/i);

    // Embedded image with bogus magic bytes or oversized against cap
    const badImgBytes = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);
    const badImgGlb = packGlb(
      {
        asset: { version: '2.0' },
        buffers: [{ byteLength: badImgBytes.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: badImgBytes.byteLength }],
        images: [{ bufferView: 0, mimeType: 'image/png' }],
      },
      badImgBytes,
    );
    expect(() => preflightGlbIntake(badImgGlb)).toThrow(/magic/i);

    const pngBytes = makeSynthetic2x2Png();
    const smallImgGlb = packGlb(
      {
        asset: { version: '2.0' },
        buffers: [{ byteLength: pngBytes.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pngBytes.byteLength }],
        images: [{ bufferView: 0, mimeType: 'image/png' }],
      },
      pngBytes,
    );
    expect(() =>
      preflightGlbIntake(smallImgGlb, { intakeCaps: { maxEmbeddedImageBytes: 16 } }),
    ).toThrow(/maxEmbeddedImageBytes/i);

    // Intake cap overrides cannot exceed offline-3d-budget.ts ceilings
    const capped = preflightGlbIntake(smallImgGlb, {
      intakeCaps: { maxAggregateVertices: 999_999_999, maxNodes: 999_999 },
    });
    expect(capped.effectiveCaps.maxAggregateVertices).toBe(
      GLB_INTAKE_CEILINGS.maxAggregateVertices,
    );
    expect(capped.effectiveCaps.maxNodes).toBe(GLB_INTAKE_CEILINGS.maxNodes);

    // parseGlbBinary preserves validationIssues without OOM on oversized accessor counts
    const tinyBin = f32([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const dosGlb = packGlb(
      {
        asset: { version: '2.0' },
        buffers: [{ byteLength: tinyBin.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: tinyBin.byteLength }],
        accessors: [{ bufferView: 0, componentType: 5126, count: 999_999_999, type: 'VEC3' }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      },
      tinyBin,
    );
    const parsedDos = parseGlbBinary(dosGlb);
    expect(parsedDos.validationIssues.length).toBeGreaterThan(0);
  });
});
