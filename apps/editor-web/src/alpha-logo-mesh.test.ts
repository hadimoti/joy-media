import { describe, expect, it } from 'vitest';
import { DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three';
import { buildAlphaLogoGeometry } from './alpha-logo-mesh.js';

function mask(rows: string[], threshold = 128) {
  const width = rows[0]!.length;
  const rgba = new Uint8Array(width * rows.length * 4);
  rows.forEach((row, y) =>
    [...row].forEach((pixel, x) => {
      rgba[(y * width + x) * 4 + 3] = pixel === '#' ? 255 : pixel === '+' ? 128 : 0;
    }),
  );
  return { width, height: rows.length, rgba, alphaThreshold: threshold, extrusionDepth: 0.25 };
}

describe('offline alpha logo geometry', () => {
  it('extrudes foreground and leaves a true through-hole with inner walls', () => {
    const geometry = buildAlphaLogoGeometry(mask(['###', '#.#', '###']));
    const material = new MeshBasicMaterial({ side: DoubleSide });
    const mesh = new Mesh(geometry, material);
    mesh.updateMatrixWorld();
    const ray = (x: number, y: number) =>
      new Raycaster(new Vector3(x, y, 1), new Vector3(0, 0, -1)).intersectObject(mesh);
    expect(ray(0, 0)).toHaveLength(0);
    expect(ray(-0.32, 0.1).length).toBeGreaterThanOrEqual(2);
    expect(geometry.boundingBox!.min.toArray()).toEqual([-0.5, -0.5, -0.125]);
    expect(geometry.boundingBox!.max.toArray()).toEqual([0.5, 0.5, 0.125]);
    const innerWall = new Raycaster(new Vector3(0, 0, 0), new Vector3(1, 0, 0)).intersectObject(
      mesh,
    );
    expect(innerWall[0]!.distance).toBeCloseTo(1 / 6);
    geometry.dispose();
    material.dispose();
  });

  it('is deterministic and thresholds alpha inclusively for disconnected solids', () => {
    const input = mask(['+.#'], 128);
    const first = buildAlphaLogoGeometry(input);
    const second = buildAlphaLogoGeometry(input);
    expect(Array.from(first.getAttribute('position').array)).toEqual(
      Array.from(second.getAttribute('position').array),
    );
    expect(first.getAttribute('position').count).toBe(72);
    const higherThreshold = buildAlphaLogoGeometry({ ...input, alphaThreshold: 129 });
    expect(higherThreshold.getAttribute('position').count).toBe(36);
    higherThreshold.dispose();
    first.dispose();
    second.dispose();
  });

  it('bounds geometry at the largest supported dimensions', () => {
    const geometry = buildAlphaLogoGeometry(
      mask(Array.from({ length: 128 }, () => '#'.repeat(128))),
    );
    // At most 12 triangles per opaque pixel, including all boundary walls.
    expect(geometry.getAttribute('position').count).toBeLessThanOrEqual(128 * 128 * 36);
    expect(geometry.getAttribute('normal').count).toBe(geometry.getAttribute('position').count);
    geometry.dispose();
  });

  it('rejects empty, diagonal-contact, oversized, malformed, and unsupported inputs', () => {
    expect(() => buildAlphaLogoGeometry(mask(['..']))).toThrow(/empty/);
    expect(() => buildAlphaLogoGeometry(mask(['#.', '.#']))).toThrow(/diagonal/);
    expect(() => buildAlphaLogoGeometry(mask(['.#', '#.']))).toThrow(/diagonal/);
    const valid = mask(['#']);
    expect(() => buildAlphaLogoGeometry({ ...valid, width: 129 })).toThrow(/dimensions/);
    expect(() => buildAlphaLogoGeometry({ ...valid, rgba: new Uint8Array(3) })).toThrow(/RGBA/);
    expect(() => buildAlphaLogoGeometry({ ...valid, alphaThreshold: 0 })).toThrow(/options/);
    expect(() => buildAlphaLogoGeometry({ ...valid, extrusionDepth: NaN })).toThrow(/options/);
    expect(() => buildAlphaLogoGeometry({ ...valid, bevelSize: 0.1 })).toThrow(/bevel/);
  });
});
