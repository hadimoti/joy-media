import { describe, expect, it, vi } from 'vitest';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import { EditorSession } from './editor-session.js';
import {
  addEditableSceneClipWithUndo,
  mutateEditableSceneDocumentWithUndo,
} from './three-d-render-layer.js';
import {
  createProjectSceneResourceResolver,
  createThreeDResourceResolver,
  normalizeResourcePath,
} from './three-d-resource-resolver.js';

describe('three-dimensional model resource resolver', () => {
  it('maps encoded relative GLTF resources to selected files and reuses URLs', () => {
    const model = new File(['{}'], 'scene.gltf', { type: 'model/gltf+json' });
    const texture = new File(['png'], 'textures/Holo Badge.png', { type: 'image/png' });
    const createObjectUrl = vi.fn((file: Blob) => `blob:${(file as File).name}`);
    const revokeObjectUrl = vi.fn();
    const resolver = createThreeDResourceResolver(
      [model, texture],
      createObjectUrl,
      revokeObjectUrl,
    );

    expect(resolver.resolve('textures/Holo%20Badge.png')).toBe('blob:textures/Holo Badge.png');
    expect(resolver.resolve('./textures/Holo%20Badge.png')).toBe('blob:textures/Holo Badge.png');
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    resolver.revokeAll();
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:textures/Holo Badge.png');
  });

  it('fails closed when a GLTF references an unselected external resource', () => {
    const resolver = createThreeDResourceResolver(
      [new File(['{}'], 'scene.gltf', { type: 'model/gltf+json' })],
      vi.fn(() => 'blob:unused'),
      vi.fn(),
    );

    expect(() => resolver.resolve('https://example.invalid/secret.bin')).toThrow(
      /missing.*resource/,
    );
    expect(() => resolver.resolve('../secret.bin')).toThrow(/missing or ambiguous resource/);
    expect(() => resolver.resolve('C:\\models\\secret.bin')).toThrow(
      /missing or ambiguous resource/,
    );
  });

  it('does not substitute a same-basename file for a path-qualified dependency', () => {
    const selected = new File(['png'], 'models/wood/albedo.png', { type: 'image/png' });
    const createObjectUrl = vi.fn(() => 'blob:wrong-texture');
    const resolver = createThreeDResourceResolver([selected], createObjectUrl, vi.fn());

    expect(() => resolver.resolve('materials/albedo.png')).toThrow(/missing or ambiguous resource/);
    expect(createObjectUrl).not.toHaveBeenCalled();
  });

  it('rejects duplicate exact paths instead of selecting the last picker file', () => {
    const first = new File(['first'], 'textures/albedo.png', { type: 'image/png' });
    const second = new File(['second'], 'textures/albedo.png', { type: 'image/png' });
    const createObjectUrl = vi.fn(() => 'blob:ambiguous');
    const resolver = createThreeDResourceResolver([first, second], createObjectUrl, vi.fn());

    expect(() => resolver.resolve('textures/albedo.png')).toThrow(/missing or ambiguous resource/);
    expect(createObjectUrl).not.toHaveBeenCalled();
  });

  it('normalizes URL encoding, query strings, and slash variants', () => {
    expect(normalizeResourcePath('./textures\\Badge%20A.png?v=1')).toBe('textures/Badge A.png');
    expect(normalizeResourcePath('https://cdn.example.test/a.bin#fragment')).toBe('a.bin');
  });
});

describe('SCENE-01-T3: offline project-relative 3D resource resolution, loss reports & Undo snapshots', () => {
  const sampleScene = {
    version: 1 as const,
    id: 'scene-product',
    nodes: {
      bottle: {
        id: 'bottle',
        parentId: null,
        name: 'Bottle',
        translation: [0, 0, 0] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
        model: 'models/bottle.glb',
        materialId: 'glass',
      },
    },
    materials: {
      glass: {
        color: [0.9, 0.95, 1] as const,
        baseColorTexture: 'textures/label.png',
        normalTexture: 'textures/bump.png',
      },
    },
  };

  it('refuses external URLs, traversal, and cross-project paths while emitting actionable missing-texture loss reports', () => {
    const labelFile = new File(['png-bytes'], 'project-a/textures/label.png', {
      type: 'image/png',
    });
    const otherProjectFile = new File(['secret'], 'project-b/textures/bump.png', {
      type: 'image/png',
    });
    const createObjectUrl = vi.fn((file: Blob) => `blob:${(file as File).name}`);
    const revokeObjectUrl = vi.fn();

    const resolver = createProjectSceneResourceResolver({
      scene: sampleScene,
      files: [labelFile, otherProjectFile],
      projectPrefix: 'project-a',
      createObjectUrl,
      revokeObjectUrl,
    });

    // Resolves project-owned texture cleanly without ever reading project-b
    expect(resolver.resolve('textures/label.png')).toBe('blob:project-a/textures/label.png');
    expect(resolver.resolveOrLossReport('textures/label.png')).toEqual({
      ok: true,
      url: 'blob:project-a/textures/label.png',
    });

    // Missing texture yields structured actionable loss report instead of crashing or leaking project-b
    const missing = resolver.resolveOrLossReport('textures/bump.png');
    expect(missing).toMatchObject({
      ok: false,
      missingLoss: {
        materialId: 'glass',
        slot: 'normalTexture',
        expectedRelativePath: 'textures/bump.png',
        affectedNodeIds: ['bottle'],
        fallbackApplied: 'default-pbr-scalar',
      },
    });
    expect(resolver.inspectResources().ok).toBe(false);
    expect(resolver.inspectResources().missingTextures).toHaveLength(1);

    // Offline guard refuses network URIs, traversal, and cross-project references
    for (const unsafe of [
      'https://cdn.example.invalid/tex.png',
      'http://127.0.0.1:9999/tex.png',
      '../textures/label.png',
      'textures/%2e%2e/bump.png',
      'project-b/textures/bump.png',
      'C:\\textures\\label.png',
    ]) {
      expect(() => resolver.resolve(unsafe)).toThrow();
      expect(() => resolver.resolveOrLossReport(unsafe)).toThrow();
    }

    resolver.revokeAll();
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:project-a/textures/label.png');
  });

  it('snapshots editable scene documents and SceneClip state cleanly across EditorSession Undo/Redo', () => {
    const seed = buildTimelineElementsShowcase();
    const storage = new Map<string, string>();
    const session = new EditorSession(
      {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => {
          storage.set(key, value);
        },
        removeItem: (key) => {
          storage.delete(key);
        },
      },
      seed.timeline,
      seed.visual,
    );

    const inserted = addEditableSceneClipWithUndo(session, {
      scene: sampleScene,
      playheadUs: 0,
      token: 'bottle',
      durationUs: 2_000_000,
    });

    mutateEditableSceneDocumentWithUndo(session, {
      sceneId: 'scene-product',
      label: 'Relink texture',
      mutate: (cur) => ({
        ...cur,
        materials: {
          ...cur.materials,
          glass: { ...cur.materials.glass!, normalTexture: 'textures/bump-v2.png' },
        },
      }),
    });

    expect(
      session.visualProject.sceneDocuments?.['scene-product']?.materials.glass?.normalTexture,
    ).toBe('textures/bump-v2.png');
    session.undo();
    expect(
      session.visualProject.sceneDocuments?.['scene-product']?.materials.glass?.normalTexture,
    ).toBe('textures/bump.png');
    session.undo();
    expect(session.visualProject.sceneClips?.[inserted.clipId]).toBeUndefined();
    session.redo();
    session.redo();
    expect(
      session.visualProject.sceneDocuments?.['scene-product']?.materials.glass?.normalTexture,
    ).toBe('textures/bump-v2.png');
  });
});
