import { describe, expect, it } from 'vitest';
import {
  importGlbToSceneDocument,
  importGltfToSceneDocument,
  parseGlbBinary,
  preflightGlbIntake,
} from './scene-interchange.js';
import { isPortableSceneAssetPath, validateSceneDocumentV1 } from './v1.js';

const node = (id: string, parentId: string | null = null) => ({
  id,
  parentId,
  name: 'Node',
  translation: [0, 0, 0],
  rotation: [0, 0, 0],
  scale: [1, 1, 1],
});
const scene = (nodes: Record<string, unknown> = {}, materials: Record<string, unknown> = {}) => ({
  version: 1,
  id: 'scene',
  nodes,
  materials,
});

function buildMinimalSecurityGlb(
  gltf: Record<string, unknown>,
  binPayload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const rawJson = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (rawJson.byteLength % 4)) % 4;
  const jsonLen = rawJson.byteLength + jsonPad;
  const binPad = (4 - (binPayload.byteLength % 4)) % 4;
  const binLen = binPayload.byteLength + binPad;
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
    out.set(binPayload, binOff + 8);
  }
  return out;
}

describe('untrusted scene documents', () => {
  it('bounds counts and identifiers while retaining valid unknown fields', () => {
    const id = 'a'.repeat(256);
    const extendedNode = { ...node(id), future: { value: 1 } };
    const input = { ...scene({ [id]: extendedNode }), future: ['kept'] };
    expect(validateSceneDocumentV1(input)).toBe(true);
    expect(extendedNode.future).toEqual({ value: 1 });
    const long = 'a'.repeat(257);
    expect(validateSceneDocumentV1({ ...scene(), id: long })).toBe(false);
    expect(validateSceneDocumentV1(scene({ [long]: node(long) }))).toBe(false);
    expect(validateSceneDocumentV1(scene({}, { [long]: { color: [1, 1, 1] } }))).toBe(false);
    expect(
      validateSceneDocumentV1(
        scene(
          Object.fromEntries(Array.from({ length: 10001 }, (_, i) => [`n${i}`, node(`n${i}`)])),
        ),
      ),
    ).toBe(false);
    expect(
      validateSceneDocumentV1(
        scene(
          {},
          Object.fromEntries(
            Array.from({ length: 1001 }, (_, i) => [`m${i}`, { color: [1, 1, 1] }]),
          ),
        ),
      ),
    ).toBe(false);
  });

  it('handles a deep chain and rejects a long cycle without recursion', () => {
    const nodes = Object.fromEntries(
      Array.from({ length: 10000 }, (_, i) => [`n${i}`, node(`n${i}`, i ? `n${i - 1}` : null)]),
    );
    expect(validateSceneDocumentV1(scene(nodes))).toBe(true);
    nodes.n0 = node('n0', 'n9999');
    expect(validateSceneDocumentV1(scene(nodes))).toBe(false);
  });

  it('rejects malformed Unicode in identifiers, names and asset paths', () => {
    expect(validateSceneDocumentV1({ ...scene(), id: '\ud800' })).toBe(false);
    expect(validateSceneDocumentV1(scene({ a: { ...node('a'), name: '\udc00' } }))).toBe(false);
    expect(isPortableSceneAssetPath('models/\ud800.glb')).toBe(false);
    expect(isPortableSceneAssetPath('models/🚀.glb')).toBe(true);
  });

  it('rejects Windows device aliases in every path segment', () => {
    for (const path of [
      'CON .txt',
      'a/aux  .png',
      'COM¹.glb',
      'lpt²/file',
      'COM³',
      'CONIN$',
      'conout$.txt',
    ]) {
      expect(isPortableSceneAssetPath(path), path).toBe(false);
    }
    for (const path of ['console.txt', 'COM10.glb', 'assets/rocket.glb']) {
      expect(isPortableSceneAssetPath(path), path).toBe(true);
    }
  });

  it('rejects adversarial GLB accessor counts, unsafe URIs, cycles, and unknown required extensions before allocation', () => {
    const triPositions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const tinyBin = new Uint8Array(triPositions.buffer);

    const hugeCountGlb = buildMinimalSecurityGlb(
      {
        asset: { version: '2.0' },
        buffers: [{ byteLength: tinyBin.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: tinyBin.byteLength }],
        accessors: [{ bufferView: 0, componentType: 5126, count: 999_999_999, type: 'VEC3' }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        nodes: [{ mesh: 0 }],
        scenes: [{ nodes: [0] }],
        scene: 0,
      },
      tinyBin,
    );
    expect(() => preflightGlbIntake(hugeCountGlb)).toThrow(/exceeds bufferView byte bounds/i);
    expect(() => importGlbToSceneDocument(hugeCountGlb)).toThrow(/exceeds bufferView byte bounds/i);
    const parsedHuge = parseGlbBinary(hugeCountGlb);
    expect(parsedHuge.validationIssues.length).toBeGreaterThan(0);

    const unknownExtGlb = buildMinimalSecurityGlb(
      {
        asset: { version: '2.0' },
        extensionsRequired: ['KHR_draco_mesh_compression'],
        buffers: [{ byteLength: tinyBin.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: tinyBin.byteLength }],
        accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        nodes: [{ mesh: 0 }],
      },
      tinyBin,
    );
    expect(() => preflightGlbIntake(unknownExtGlb)).toThrow(/Unsupported required glTF extension/i);

    for (const unsafeUri of [
      'https://evil.invalid/tex.png',
      'http://127.0.0.1:8080/tex.png',
      'file:///C:/Windows/win.ini',
      '../secret.png',
      'textures/%2e%2e/secret.png',
      '\\\\fileserver\\share\\tex.png',
      'C:\\Users\\secret.png',
      'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    ]) {
      const badImageGlb = buildMinimalSecurityGlb(
        {
          asset: { version: '2.0' },
          buffers: [{ byteLength: tinyBin.byteLength }],
          bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: tinyBin.byteLength }],
          accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
          images: [{ uri: unsafeUri }],
          textures: [{ source: 0 }],
          materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
          nodes: [{ mesh: 0 }],
        },
        tinyBin,
      );
      expect(() => importGlbToSceneDocument(badImageGlb), unsafeUri).toThrow(/rejected/i);
    }

    expect(() =>
      importGltfToSceneDocument(
        {
          asset: { version: '2.0' },
          buffers: [{ uri: 'data:text/html;base64,SGVsbG8=', byteLength: 5 }],
        },
        new Uint8Array(0),
      ),
    ).toThrow(/invalid or oversized data URI/i);

    const cyclicGlb = buildMinimalSecurityGlb({
      asset: { version: '2.0' },
      nodes: [
        { name: 'A', children: [1] },
        { name: 'B', children: [0] },
      ],
    });
    expect(() => preflightGlbIntake(cyclicGlb)).toThrow(/cycle/i);

    expect(
      validateSceneDocumentV1({
        version: 1,
        id: 'occ-test',
        nodes: {},
        materials: {
          bad: { color: [1, 1, 1], occlusionTexture: '../secret.png' },
        },
      }),
    ).toBe(false);
  });
});
