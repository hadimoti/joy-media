import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  clearThreeDModelRoots,
  disposeThreeDModel,
  restoreThreeDMaterialColors,
} from './JoyCode3DViewer.js';

describe('JoyCode3DViewer resource lifecycle', () => {
  it('disposes shared geometry, material, and textures once', () => {
    const geometry = new THREE.BufferGeometry();
    const material = new THREE.MeshBasicMaterial();
    const texture = new THREE.Texture();
    material.map = texture;
    const first = new THREE.Mesh(geometry, material);
    const second = new THREE.Mesh(geometry, material);
    const model = new THREE.Group();
    model.add(first, second);
    const geometryDispose = vi.spyOn(geometry, 'dispose');
    const materialDispose = vi.spyOn(material, 'dispose');
    const textureDispose = vi.spyOn(texture, 'dispose');

    disposeThreeDModel(model);

    expect(geometryDispose).toHaveBeenCalledTimes(1);
    expect(materialDispose).toHaveBeenCalledTimes(1);
    expect(textureDispose).toHaveBeenCalledTimes(1);
  });

  it('disposes line and points renderables', () => {
    const lineGeometry = new THREE.BufferGeometry();
    const pointsGeometry = new THREE.BufferGeometry();
    const lineMaterial = new THREE.LineBasicMaterial();
    const pointsMaterial = new THREE.PointsMaterial();
    const line = new THREE.Line(lineGeometry, lineMaterial);
    const points = new THREE.Points(pointsGeometry, pointsMaterial);
    const model = new THREE.Group();
    model.add(line, points);
    const lineGeometryDispose = vi.spyOn(lineGeometry, 'dispose');
    const pointsGeometryDispose = vi.spyOn(pointsGeometry, 'dispose');
    const lineMaterialDispose = vi.spyOn(lineMaterial, 'dispose');
    const pointsMaterialDispose = vi.spyOn(pointsMaterial, 'dispose');

    disposeThreeDModel(model);

    expect(lineGeometryDispose).toHaveBeenCalledTimes(1);
    expect(pointsGeometryDispose).toHaveBeenCalledTimes(1);
    expect(lineMaterialDispose).toHaveBeenCalledTimes(1);
    expect(pointsMaterialDispose).toHaveBeenCalledTimes(1);
  });

  it('removes loaded roots without detaching scene helpers', () => {
    const scene = new THREE.Scene();
    const model = new THREE.Group();
    const light = new THREE.AmbientLight();
    const grid = new THREE.GridHelper();
    scene.add(model, light, grid);
    const disposed: THREE.Object3D[] = [];

    expect(clearThreeDModelRoots(scene, (root) => disposed.push(root))).toBe(1);
    expect(disposed).toEqual([model]);
    expect(scene.children).toEqual([light, grid]);
  });
});

describe('JoyCode3DViewer material restoration', () => {
  function modelWithSharedMaterial() {
    const first = new THREE.MeshBasicMaterial({ color: '#112233' });
    const second = new THREE.MeshBasicMaterial({ color: '#445566' });
    const lineMaterial = new THREE.LineBasicMaterial({ color: '#abcdef' });
    const model = new THREE.Group();
    model.add(
      new THREE.Mesh(new THREE.BufferGeometry(), [first, second]),
      new THREE.Mesh(new THREE.BufferGeometry(), first),
      new THREE.Line(new THREE.BufferGeometry(), lineMaterial),
    );
    return { model, first, second, lineMaterial };
  }

  it('restores an order-independent color across arrays and shared materials', () => {
    const { model, first, second, lineMaterial } = modelWithSharedMaterial();
    expect(restoreThreeDMaterialColors(model, ['#ff0000', '#ff0000', '#FF0000'])).toBe(true);
    expect(first.color.getHexString()).toBe('ff0000');
    expect(second.color.getHexString()).toBe('ff0000');
    expect(lineMaterial.color.getHexString()).toBe('abcdef');
  });

  it('accepts an unchanged multicolor palette without changing the loaded colors', () => {
    const { model, first, second } = modelWithSharedMaterial();
    expect(restoreThreeDMaterialColors(model, ['#112233', '#445566', '#112233'])).toBe(true);
    expect(first.color.getHexString()).toBe('112233');
    expect(second.color.getHexString()).toBe('445566');
  });

  it.each([
    { colors: ['#ffffff'] },
    { colors: ['#abcdef', 'invalid', '#abcdef'] },
    { colors: ['#abcdef', '#fedcba', '#abcdef'] },
    { colors: ['#abcdef', '#fedcba', '#000000'] },
  ])('leaves all colors untouched for an incomplete or ambiguous palette', ({ colors }) => {
    const { model, first, second } = modelWithSharedMaterial();
    expect(restoreThreeDMaterialColors(model, colors)).toBe(false);
    expect(first.color.getHexString()).toBe('112233');
    expect(second.color.getHexString()).toBe('445566');
  });

  it('extracts imported GLB root and child mesh hierarchy for the 3D Scene Outliner (BUG-QA-11b)', async () => {
    const mod = (await import('./JoyCode3DViewer.js')) as Record<string, unknown>;
    const extractEntries = mod.extractImportedGlbOutlinerEntries as
      | ((
          model: THREE.Object3D,
          fileName: string,
        ) => readonly {
          readonly id: string;
          readonly name: string;
          readonly depth: number;
          readonly kindLabel: string;
        }[])
      | undefined;
    expect(typeof extractEntries).toBe('function');

    const root = new THREE.Group();
    const archGroup = new THREE.Group();
    archGroup.name = 'Archway';
    const pillarMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    pillarMesh.name = 'AmberPillar';
    const unnamedMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    archGroup.add(pillarMesh, unnamedMesh);
    root.add(archGroup);

    const entries = extractEntries!(root, 'model.glb');
    expect(entries).toEqual([
      { id: 'imported-glb:root', name: 'model.glb', depth: 0, kindLabel: 'Model' },
      { id: 'imported-glb:1', name: 'Archway', depth: 1, kindLabel: 'Group' },
      { id: 'imported-glb:2', name: 'AmberPillar', depth: 2, kindLabel: 'Mesh' },
      { id: 'imported-glb:3', name: 'Mesh 2', depth: 2, kindLabel: 'Mesh' },
    ]);
  });
});
