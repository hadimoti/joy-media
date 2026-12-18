// @vitest-environment jsdom
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as THREE from 'three';
import { buildPresetSceneDocument } from '@joy-media/commands';
import { EditorPanelContext, type EditorPanelContextValue } from './editor-panel-context.js';
import { Scene3DWorkspaceProvider, useScene3DWorkspace } from './scene3d-workspace.js';
import {
  computeSceneWorldMatrices,
  importGltfToSceneDocument,
  parseGlbBinary,
  reparentSceneNode,
  validateSceneDocumentV1,
} from '@joy-media/project-schema';
import { evaluateSceneWorldGeometry } from '@joy-media/renderer-headless';
import { Color, GridHelper, Group, PerspectiveCamera } from 'three';
import type { TransformControls as ThreeTransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import type * as Viewer from './JoyCode3DViewer.js';
import type { JoyCode3DExportArtifact, JoyCode3DRenderAsset } from './JoyCode3DViewer.js';
import { EditorSession } from './editor-session.js';
import { Scene3DPanel } from './Scene3DPanel.js';
import { createEditableSceneClipStepper } from './scene-clip-runtime.js';
import {
  addPrimitiveNodeToScene,
  createDefaultEditableSceneDocument,
  readThreeMeshWorldPositions,
  syncSceneDocumentToThree,
} from './scene3d-authoring.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import { buildThreeDRenderLayerInsertion } from './three-d-render-layer.js';

const fixture = vi.hoisted(() => ({
  fail: false,
  scene: undefined as THREE.Scene | undefined,
  camera: undefined as THREE.Camera | undefined,
  gizmo: undefined as ThreeTransformControls | undefined,
}));

vi.mock('three', async (importOriginal) => {
  const three = await importOriginal<typeof THREE>();
  return {
    ...three,
    WebGLRenderer: class {
      domElement = document.createElement('canvas');
      shadowMap = { enabled: false };
      outputColorSpace = '';
      setSize() {}
      setPixelRatio() {}
      render(scene: THREE.Scene, camera: THREE.Camera) {
        fixture.scene = scene;
        fixture.camera = camera;
      }
      dispose() {}
    },
  };
});
vi.mock('three/examples/jsm/controls/OrbitControls.js', async () => {
  const { Vector3 } = await import('three');
  return {
    OrbitControls: class {
      target = new Vector3();
      enableDamping = false;
      dampingFactor = 0;
      update() {}
      dispose() {}
    },
  };
});
vi.mock('three/examples/jsm/controls/TransformControls.js', async (importOriginal) => {
  const { TransformControls } = await importOriginal<{
    TransformControls: typeof ThreeTransformControls;
  }>();
  return {
    TransformControls: class extends TransformControls {
      constructor(...args: ConstructorParameters<typeof TransformControls>) {
        super(...args);
        fixture.gizmo = this;
      }
    },
  };
});
vi.mock('three/examples/jsm/loaders/GLTFLoader.js', async () => {
  const { BoxGeometry, DirectionalLight, Group, Mesh, MeshBasicMaterial } = await import('three');
  return {
    GLTFLoader: class {
      manager = { setURLModifier() {} };
      async parseAsync() {
        const scene = new Group();
        scene.add(new DirectionalLight(0x123456, 0.5));
        scene.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()));
        return { scene };
      }
    },
  };
});
vi.mock('./three-d-source-cache.js', () => ({
  openThreeDSourceStore: async () => ({
    get: async () => new Blob(['synthetic']),
    put: async (_sceneId: string) => ['3d-allocation/0-new.glb'],
  }),
  sourceRefDisplayName: () => 'synthetic.glb',
}));
vi.mock('./three-d-resource-resolver.js', () => ({
  createThreeDResourceResolver: () => ({ resolve: (url: string) => url, revokeAll() {} }),
}));
vi.mock('./JoyCode3DViewer.js', async (importOriginal) => {
  const { createElement, useEffect } = await import('react');
  const actual = await importOriginal<typeof Viewer>();
  return {
    ...actual,
    JoyCode3DViewer: (props: Parameters<typeof actual.JoyCode3DViewer>[0]) => {
      useEffect(() => {
        if (fixture.fail) throw new Error('WebGL is unavailable');
      }, []);
      return fixture.fail ? null : createElement(actual.JoyCode3DViewer, props);
    },
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = false;
    },
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  fixture.fail = false;
  fixture.scene = undefined;
  fixture.camera = undefined;
  fixture.gizmo = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Scene3DPanel', () => {
  it('captures a reopened PNG-backed authored edit without changing the original scene', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const sceneId = 'old-authored-scene';
    const document = addPrimitiveNodeToScene(createDefaultEditableSceneDocument(sceneId), {
      spec: { kind: 'cube', width: 1, height: 1, depth: 1 },
    }).scene;
    const seed = buildTimelineElementsShowcase();
    const originalScene = {
      version: 1 as const,
      sceneId,
      sourceRefs: [],
      camera: { position: [0, 0, 6] as const, target: [0, 0, 0] as const },
      model: {
        position: [0, 0, 0] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
      },
      light: { intensity: 1, color: '#ffffff' },
      material: { colors: [] },
    };
    const kv = new Map<string, string>();
    const session = new EditorSession(
      {
        getItem: (key) => kv.get(key) ?? null,
        setItem: (key, value) => {
          kv.set(key, value);
        },
        removeItem: (key) => {
          kv.delete(key);
        },
      },
      seed.timeline,
      { ...seed.visual, sceneDocuments: { [sceneId]: document } },
    );
    const original = buildThreeDRenderLayerInsertion({
      timeline: session.timelineProject,
      project: session.visualProject,
      playheadUs: 0,
      token: 'existing',
      asset: {
        assetId: 'old-png',
        displayName: 'Old 3D render',
        bytes: 3,
        mimeType: 'image/png',
        scene: originalScene,
      },
    });
    session.dispatchCompound(original.label, {
      timeline: original.timeline,
      document: original.project,
      expectedVisualProject: session.visualProject,
    });
    const before = session.projectRevisionId;
    const added = vi.fn<(asset: JoyCode3DRenderAsset) => Promise<void>>(async () => {});
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
      callback(new Blob(['png'], { type: 'image/png' })),
    );
    container = globalThis.document.createElement('div');
    globalThis.document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <Scene3DPanel
          session={session}
          selectedClipIds={[original.clipId]}
          onAdd3DRender={added}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await import('./JoyCode3DViewer.js');
    });
    const addCube = container.querySelector<HTMLButtonElement>('[aria-label="Add cube"]')!;
    await act(async () => addCube.click());
    expect(session.projectRevisionId).toBe(before);
    expect(session.visualProject.sceneDocuments?.[sceneId]).toEqual(document);
    const add = container.querySelector<HTMLButtonElement>(
      '[aria-label="Add current 3D view to timeline"]',
    )!;
    expect(add.disabled).toBe(false);
    await act(async () => add.click());
    expect(added).toHaveBeenCalledOnce();
    const captured = added.mock.calls[0]![0];
    expect(captured.sourceClipId).toBe(original.clipId);
    expect(captured.scene.sceneId).toBe(sceneId);
    expect(Object.keys(captured.sceneDocument!.nodes)).toHaveLength(
      Object.keys(document.nodes).length + 1,
    );
    expect(session.visualProject.sceneDocuments?.[sceneId]).toEqual(document);
  });

  it('keeps the panel mounted and reports a local fallback when the viewer fails', async () => {
    fixture.fail = true;
    await import('./JoyCode3DViewer.js');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Scene3DPanel
          session={{ visualProject: { pluginData: {} } } as EditorSession}
          onAdd3DRender={vi.fn(async () => undefined)}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('.scene3d-panel[aria-label="3D Scene"]')).not.toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe('3D preview unavailable.');
  });

  it('restores colors and freezes a delayed capture while retaining insertion behavior', async () => {
    await import('./JoyCode3DViewer.js');
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 1),
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const savedScene = {
      version: 1,
      sceneId: 'synthetic',
      sourceRefs: ['synthetic-ref'],
      camera: { position: [3, 2, 5], target: [0, 0, 0], futureCamera: { keep: true } },
      model: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      light: { intensity: 2, color: '#336699' },
      material: { colors: ['#aabbcc'], futureMaterial: ['keep'] },
      futureScene: { keep: true },
    };
    container = document.createElement('div');
    const addToTimeline = vi.fn(async (_asset: JoyCode3DRenderAsset) => undefined);
    vi.stubGlobal(
      'File',
      class extends File {
        override async arrayBuffer() {
          return new ArrayBuffer(0);
        }
      },
    );
    let completeCapture: ((blob: Blob | null) => void) | undefined;
    const snapshot = vi.fn();
    const toBlob = vi
      .spyOn(HTMLCanvasElement.prototype, 'toBlob')
      .mockImplementationOnce((callback) => {
        snapshot(
          fixture.scene!.background,
          fixture.scene!.children.find((child) => child instanceof GridHelper)?.visible,
          fixture.gizmo!.getHelper().visible,
          fixture.scene!.children.find((child) => child.userData.joyThreeDModel === true)?.visible,
        );
        completeCapture = callback;
      })
      .mockImplementation((callback) => callback(new Blob(['png'])));
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Scene3DPanel
          session={
            {
              visualProject: {
                pluginData: {
                  'joy.3d.v1': { synthetic: savedScene },
                  'joy.3d.clipScenes.v1': { 'synthetic-clip': 'synthetic' },
                },
              },
            } as unknown as EditorSession
          }
          selectedClipIds={['synthetic-clip']}
          onAdd3DRender={addToTimeline}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const light = fixture.scene?.children.find(
      (child) => child.type === 'DirectionalLight',
    ) as THREE.DirectionalLight;
    expect(light.intensity).toBe(2);
    expect(light.color.getHexString()).toBe('336699');
    const intensity = container.querySelector<HTMLInputElement>(
      '[aria-label="Directional light intensity"]',
    )!;
    const color = container.querySelector<HTMLInputElement>(
      '[aria-label="Directional light color"]',
    )!;
    expect(intensity.value).toBe('2');
    expect(color.value).toBe('#336699');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(intensity, '3.4');
      intensity.dispatchEvent(new Event('input', { bubbles: true }));
      setValue.call(color, '#ff8800');
      color.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(light.intensity).toBe(3.4);
    expect(light.color.getHexString()).toBe('ff8800');
    const model = fixture.scene?.children.find((child) => child.userData.joyThreeDModel === true);
    const importedLight = model?.children[0] as THREE.DirectionalLight;
    const material = (model?.children[1] as THREE.Mesh).material as THREE.MeshBasicMaterial;
    expect(importedLight.intensity).toBe(0.5);
    expect(importedLight.color.getHexString()).toBe('123456');
    expect(material.color.getHexString()).toBe('aabbcc');
    expect(fixture.scene?.children.filter((child) => child.type === 'AmbientLight')).toHaveLength(
      1,
    );
    const add = container.querySelector<HTMLButtonElement>(
      '[aria-label="Add current 3D view to timeline"]',
    )!;
    const grid = fixture.scene!.children.find((child) => child instanceof GridHelper)!;
    const gizmo = fixture.gizmo!.getHelper();
    gizmo.visible = true;
    expect(add.disabled).toBe(false);
    await act(async () => {
      add.click();
    });
    expect(snapshot).toHaveBeenCalledWith(null, false, false, true);
    expect(grid.visible).toBe(true);
    expect(gizmo.visible).toBe(true);
    expect(completeCapture).toBeDefined();
    expect(addToTimeline).not.toHaveBeenCalled();
    fixture.camera!.position.set(9, 9, 9);
    model!.position.set(8, 8, 8);
    light.intensity = 0.5;
    light.color.set('#000000');
    material.color.set('#ffffff');
    savedScene.futureScene.keep = false;
    await act(async () => {
      completeCapture!(new Blob(['png'], { type: 'image/png' }));
    });
    expect(addToTimeline).toHaveBeenCalledOnce();
    expect(addToTimeline.mock.calls[0]![0].scene).toMatchObject({
      sceneId: 'synthetic',
      sourceRefs: ['synthetic-ref'],
      camera: { position: [3, 2, 5], futureCamera: { keep: true } },
      model: { position: [0, 0, 0] },
      light: { intensity: 3.4, color: '#ff8800' },
      material: { colors: ['#aabbcc'], futureMaterial: ['keep'] },
      futureScene: { keep: true },
    });

    const backdrop = new Color(0x151515);
    fixture.scene!.background = backdrop;
    grid.visible = false;
    const failedSnapshot = vi.fn();
    toBlob.mockImplementationOnce(() => {
      failedSnapshot(fixture.scene!.background, grid.visible, gizmo.visible);
      throw new Error('Synthetic capture failure');
    });
    await act(async () => {
      add.click();
    });
    // 3C-04: Capture clears scene.background to null for transparent matte and restores backdrop on failure.
    expect(failedSnapshot).toHaveBeenCalledWith(null, false, false);
    expect(fixture.scene!.background).toBe(backdrop);
    expect(grid.visible).toBe(false);
    expect(gizmo.visible).toBe(true);
    expect(addToTimeline).toHaveBeenCalledOnce();
    expect(container.querySelector('.joy-code-3d-status')?.textContent).toContain(
      'Synthetic capture failure',
    );

    const seed = buildTimelineElementsShowcase();
    addToTimeline.mockImplementationOnce(async (asset) => {
      buildThreeDRenderLayerInsertion({
        timeline: seed.timeline,
        project: {
          ...seed.visual,
          pluginData: { ...seed.visual.pluginData, 'joy.3d.v1': { synthetic: savedScene } },
        },
        playheadUs: 0,
        token: 'collision',
        asset: {
          assetId: asset.assetId,
          displayName: asset.displayName,
          bytes: asset.blob.size,
          mimeType: 'image/png',
          scene: asset.scene,
        },
      });
    });
    await act(async () => {
      add.click();
    });
    expect(container.querySelector('.joy-code-3d-status')?.textContent).toMatch(/already.*import/i);

    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File(['model'], 'new.glb', { type: 'model/gltf-binary' })],
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(add.disabled).toBe(false);
    await act(async () => {
      add.click();
    });
    const reimported = addToTimeline.mock.calls.at(-1)![0].scene;
    expect(reimported.sceneId).not.toBe('synthetic');
    expect(reimported.sourceRefs).toEqual(['3d-allocation/0-new.glb']);
    expect(reimported).not.toHaveProperty('futureScene');
  });

  it('SCENE-02-T1 (BL1 & OF-072): authors numeric cube/cylinder primitives, renames, parents, saves/reopens with world transforms, keyframes camera, edits PBR/lights & exports GLB/glTF', async () => {
    await import('./JoyCode3DViewer.js');
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 1),
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );

    const seed = buildTimelineElementsShowcase();
    const kv = new Map<string, string>();
    const createSession = (timeline = seed.timeline, visual = seed.visual) =>
      new EditorSession(
        {
          getItem: (k) => kv.get(k) ?? null,
          setItem: (k, v) => {
            kv.set(k, v);
          },
          removeItem: (k) => {
            kv.delete(k);
          },
        },
        timeline,
        visual,
      );

    const session = createSession();
    const exportedArtifacts: JoyCode3DExportArtifact[] = [];
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderPanel = async (activeSession: EditorSession) => {
      await act(async () => {
        root?.render(
          <Scene3DPanel
            session={activeSession}
            onAdd3DRender={vi.fn(async () => undefined)}
            onExportScene={(artifact) => exportedArtifacts.push(artifact)}
          />,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };

    await renderPanel(session);

    // Strictly LTR shell & retired SceneDocumentV1 developer disclaimer (7A-11 / 3C-05)
    const shell = container.querySelector('.joy-code-3d');
    expect(shell?.getAttribute('dir')).toBe('ltr');
    expect(container.querySelector('[data-testid="scene3d-camera-cue-distinction"]')).toBeNull();
    expect(container.textContent).not.toContain('SceneDocumentV1');

    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const setSelect = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    const changeInput = async (label: string, val: string) => {
      const input = container!.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
      expect(input).not.toBeNull();
      await act(async () => {
        input.focus();
        setValue.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => input.blur());
    };

    // BL1: Create numeric cube (2 x 3 x 4)
    await changeInput('Cube width', '2');
    await changeInput('Cube height', '3');
    await changeInput('Cube depth', '4');
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[aria-label="Add cube"]')!.click();
    });

    // Rename cube with Persian RTL title while shell stays LTR
    const nameInput = container!.querySelector<HTMLInputElement>(
      '[aria-label="Selected node name"]',
    )!;
    expect(nameInput.getAttribute('dir')).toBe('auto');
    await changeInput('Selected node name', 'مکعب اصلی');

    // Transform parent cube to [2, 0, 0], rotated 90 deg (pi/2) around Z
    await changeInput('Position X', '2');
    await changeInput('Rotation Z', String(Math.PI / 2));

    // Edit PBR material on cube
    await changeInput('Material base color', '#cc3322');
    await changeInput('Material metallic', '0.8');
    await changeInput('Material roughness', '0.25');
    await changeInput('Material emissive color', '#110500');

    // Toggle gizmo mode
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[aria-label="Rotate gizmo"]')!.click();
    });
    expect(
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Rotate gizmo"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    // BL1: Create numeric cylinder (0.5 / 1.2 / height=3 / segs=16)
    await changeInput('Cylinder radius top', '0.5');
    await changeInput('Cylinder radius bottom', '1.2');
    await changeInput('Cylinder height', '3');
    await changeInput('Cylinder radial segments', '16');
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[aria-label="Add cylinder"]')!.click();
    });
    await changeInput('Selected node name', 'Child Cylinder');

    // Position cylinder at local [0, -1, 0] and parent under cube
    await changeInput('Position Y', '-1');
    const savedDocsBeforeParent = session.visualProject.sceneDocuments!;
    const sceneId = Object.keys(savedDocsBeforeParent)[0]!;
    const cubeNodeId = Object.values(savedDocsBeforeParent[sceneId]!.nodes).find(
      (n) => n.name === 'مکعب اصلی',
    )!.id;
    const cylNodeId = Object.values(savedDocsBeforeParent[sceneId]!.nodes).find(
      (n) => n.name === 'Child Cylinder',
    )!.id;

    await act(async () => {
      const parentSelect = container!.querySelector<HTMLSelectElement>(
        '[aria-label="Selected node parent"]',
      )!;
      setSelect.call(parentSelect, cubeNodeId);
      parentSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Verify cycle / self parenting is explicitly rejected
    const docWithParent = session.visualProject.sceneDocuments![sceneId]!;
    expect(() => reparentSceneNode(docWithParent, cubeNodeId, cubeNodeId)).toThrow(/itself/i);
    expect(() => reparentSceneNode(docWithParent, cubeNodeId, cylNodeId)).toThrow(/cycle/i);

    // OF-072: Set camera focal length + target + keyframe at 1.5s + directional & ambient light change
    await changeInput('Camera focal length mm', '35');
    await changeInput('Camera target X', '2');
    await changeInput('Camera keyframe time', '1.5');
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[aria-label="Set camera keyframe"]')!.click();
    });
    await changeInput('Directional light intensity', '2.7');
    await changeInput('Directional light color', '#ffd080');
    await changeInput('Ambient light intensity', '0.9');

    // Export GLB and standalone glTF cleanly
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[aria-label="Export GLB"]')!.click();
      container!.querySelector<HTMLButtonElement>('[aria-label="Export GLTF"]')!.click();
    });
    expect(exportedArtifacts).toHaveLength(2);
    const glbArtifact = exportedArtifacts.find((a) => a.kind === 'glb')!;
    const gltfArtifact = exportedArtifacts.find((a) => a.kind === 'gltf')!;
    const parsedGlb = parseGlbBinary(glbArtifact.bytes);
    expect(parsedGlb.validationIssues).toEqual([]);
    const reimportedGltf = importGltfToSceneDocument(
      JSON.parse(gltfArtifact.text!) as Record<string, unknown>,
    );
    expect(reimportedGltf.scene.nodes[cylNodeId]?.parentId).toBe(cubeNodeId);

    // Save, close (unmount), and reopen from serialized JSON
    const serializedVisual = JSON.parse(JSON.stringify(session.visualProject));
    const otherScene = buildPresetSceneDocument('stylized-character', { sceneId: 'untouched' });
    const serializedTimeline = JSON.parse(JSON.stringify(session.timelineProject));
    await act(async () => {
      root?.unmount();
    });
    root = createRoot(container);
    const reopenedSession = createSession(serializedTimeline, serializedVisual);
    const reopenedProject = reopenedSession.visualProject;
    reopenedSession.dispatchCompound('Create another draft', {
      expectedVisualProject: reopenedProject,
      document: {
        ...reopenedProject,
        sceneDocuments: { ...reopenedProject.sceneDocuments, untouched: otherScene },
      },
    });
    function DraftMonitor() {
      const { registerMonitor, setViewportHost } = useScene3DWorkspace()!;
      useEffect(() => {
        registerMonitor(true);
      }, [registerMonitor]);
      return <div ref={setViewportHost} />;
    }
    const reopenedContext = {
      session: reopenedSession,
      visualProject: reopenedSession.visualProject,
      state: { selectedIds: [], playing: false },
      clearSelection: () => undefined,
    } as unknown as EditorPanelContextValue;
    await act(async () => {
      root?.render(
        <EditorPanelContext.Provider value={reopenedContext}>
          <Scene3DWorkspaceProvider>
            <DraftMonitor />
            <Scene3DPanel session={reopenedSession} onAdd3DRender={async () => undefined} />
          </Scene3DWorkspaceProvider>
        </EditorPanelContext.Provider>,
      );
    });
    expect(container.querySelector('.joy-code-3d-viewport')).toBeNull();
    const draftPicker = container.querySelector<HTMLSelectElement>(
      '[aria-label="Saved 3D drafts"]',
    )!;
    await act(async () => {
      draftPicker.value = sceneId;
      draftPicker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      [...container!.querySelectorAll('button')]
        .find((item) => item.textContent === 'Open Draft')!
        .click();
      await vi.dynamicImportSettled();
    });

    const reopenedScene = reopenedSession.visualProject.sceneDocuments![sceneId]!;
    expect(validateSceneDocumentV1(reopenedScene)).toBe(true);
    expect(reopenedScene.nodes[cubeNodeId]?.name).toBe('مکعب اصلی');
    expect(reopenedScene.nodes[cylNodeId]?.name).toBe('Child Cylinder');
    expect(reopenedScene.nodes[cylNodeId]?.parentId).toBe(cubeNodeId);
    expect(reopenedScene.meshes?.[reopenedScene.nodes[cubeNodeId]!.meshId!]?.primitive).toEqual({
      kind: 'cube',
      width: 2,
      height: 3,
      depth: 4,
    });
    expect(reopenedScene.meshes?.[reopenedScene.nodes[cylNodeId]!.meshId!]?.primitive).toEqual({
      kind: 'cylinder',
      radiusTop: 0.5,
      radiusBottom: 1.2,
      height: 3,
      radialSegments: 16,
    });
    // OF-072 saved camera keyframe + actual light change verified after reopen
    expect(
      reopenedScene.animations?.[0]?.tracks.some(
        (t) => t.targetId === 'main-camera' && t.timesSec.includes(1.5),
      ),
    ).toBe(true);
    expect(reopenedScene.nodes['directional-light']?.light?.intensity).toBeCloseTo(2.7, 3);
    expect(reopenedScene.nodes['ambient-light']?.light?.intensity).toBeCloseTo(0.9, 3);

    // Exact world transform verification: cube at [2,0,0] rotated +90deg around Z maps child local [0,-1,0] -> world [3, 0, 0]
    const worldTransforms = computeSceneWorldMatrices(reopenedScene);
    expect(worldTransforms[cylNodeId]!.worldPosition[0]).toBeCloseTo(3, 4);
    expect(worldTransforms[cylNodeId]!.worldPosition[1]).toBeCloseTo(0, 4);
    const threeChildObj = fixture.scene?.getObjectByName('Child Cylinder');
    expect(threeChildObj).toBeDefined();
    expect(threeChildObj!.matrixWorld.elements[12]).toBeCloseTo(3, 4);
    expect(threeChildObj!.matrixWorld.elements[13]).toBeCloseTo(0, 4);

    const gizmo = fixture.gizmo!;
    const historyCount = reopenedSession.historyEntries.length;
    expect(gizmo.object?.name).toBe('مکعب اصلی');
    const originalX = gizmo.object!.position.x;
    await act(async () => {
      gizmo.dispatchEvent({ type: 'mouseDown', mode: 'translate' });
      gizmo.object!.position.x += 1;
      gizmo.dispatchEvent({ type: 'objectChange' });
      gizmo.object!.position.x += 1;
      gizmo.dispatchEvent({ type: 'objectChange' });
    });
    expect(reopenedSession.historyEntries).toHaveLength(historyCount);
    await act(async () => gizmo.dispatchEvent({ type: 'mouseUp', mode: 'translate' }));
    expect(reopenedSession.historyEntries).toHaveLength(historyCount + 1);
    const getCubeX = () =>
      reopenedSession.visualProject.sceneDocuments![sceneId]!.nodes[cubeNodeId]!.translation[0];
    expect(getCubeX()).toBeCloseTo(originalX + 2);
    expect(reopenedSession.visualProject.sceneDocuments!.untouched).toEqual(otherScene);
    reopenedSession.undo();
    expect(getCubeX()).toBeCloseTo(originalX);
    reopenedSession.redo();
    expect(getCubeX()).toBeCloseTo(originalX + 2);

    // Undo / Redo verification on original session
    expect(session.canUndo).toBe(true);
    session.undo(); // undoes ambient intensity 0.9 -> 0.6
    expect(
      session.visualProject.sceneDocuments![sceneId]!.nodes['ambient-light']?.light?.intensity,
    ).toBeCloseTo(0.6, 3);
    session.redo();
    expect(
      session.visualProject.sceneDocuments![sceneId]!.nodes['ambient-light']?.light?.intensity,
    ).toBeCloseTo(0.9, 3);
  });

  it('matches Three.js SkinnedMesh world vertex positions against CPU LBS rasterizer (< 1e-4) across walk, idle, and gesture takes', () => {
    for (const presetId of ['proportioned-human', 'stylized-character'] as const) {
      const sceneDoc = buildPresetSceneDocument(presetId, { sceneId: `parity-${presetId}` });
      const meshNodeId = Object.values(sceneDoc.nodes).find((n) => n.meshId !== undefined)!.id;
      const rootGroup = new Group();
      const stepper = createEditableSceneClipStepper(sceneDoc);
      const rate = { num: 24, den: 1 };

      for (const takeId of ['idle', 'walk', 'gesture'] as const) {
        for (const frameIndex of [0, 6, 12, 18, 22]) {
          const timeSec = frameIndex / 24;
          const synced = syncSceneDocumentToThree({
            sceneDoc,
            authoringRoot: rootGroup,
            primaryAmbient: null,
            primaryDirectional: null,
            perspectiveCamera: new PerspectiveCamera(),
            orthographicCamera: null,
            aspect: 16 / 9,
            timeSec,
            animationId: takeId,
          });
          const viewerWorld = readThreeMeshWorldPositions(synced.objectByNodeId.get(meshNodeId))!;
          expect(viewerWorld).not.toBeNull();

          const clip = {
            id: `clip-${takeId}`,
            sceneId: sceneDoc.id,
            compositionId: 'comp-main',
            trackId: 't-3d',
            startUs: 0,
            durationUs: 3_000_000,
            sourceInUs: 0,
            playbackRate: 1,
            playbackMode: 'loop' as const,
            take: { animationId: takeId },
          };
          expect(stepper.seek(clip, frameIndex, rate)).toBe(true);
          const stepperWorld = readThreeMeshWorldPositions(stepper.getObject(meshNodeId))!;
          const cpuWorld = evaluateSceneWorldGeometry({
            scene: sceneDoc,
            frameIndex,
            frameRate: rate,
            clip,
          }).meshes[meshNodeId]!.worldPositions;

          expect(viewerWorld.length).toBe(cpuWorld.length);
          let maxViewerDelta = 0;
          let maxStepperDelta = 0;
          for (let i = 0; i < cpuWorld.length; i += 3) {
            // Editor viewer sync evaluates clamped source time at `timeSec` when timeSec <= clip duration, matching CPU world eval directly
            const dv = Math.hypot(
              viewerWorld[i]! - cpuWorld[i]!,
              viewerWorld[i + 1]! - cpuWorld[i + 1]!,
              viewerWorld[i + 2]! - cpuWorld[i + 2]!,
            );
            const ds = Math.hypot(
              stepperWorld[i]! - cpuWorld[i]!,
              stepperWorld[i + 1]! - cpuWorld[i + 1]!,
              stepperWorld[i + 2]! - cpuWorld[i + 2]!,
            );
            if (dv > maxViewerDelta) maxViewerDelta = dv;
            if (ds > maxStepperDelta) maxStepperDelta = ds;
          }
          expect(maxViewerDelta).toBeLessThan(1e-4);
          expect(maxStepperDelta).toBeLessThan(1e-4);
        }
      }
      stepper.dispose();
    }
  });

  it('3C-05: Ctrl+Z reverts 3D Position X after clicking Presets & Framing accordion button', async () => {
    await import('./JoyCode3DViewer.js');
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 1),
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const seed = buildTimelineElementsShowcase();
    const kv = new Map<string, string>();
    const session = new EditorSession(
      {
        getItem: (k) => kv.get(k) ?? null,
        setItem: (k, v) => {
          kv.set(k, v);
        },
        removeItem: (k) => {
          kv.delete(k);
        },
      },
      seed.timeline,
      seed.visual,
    );

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const TestHost = () => {
      const [, setRev] = useState(0);
      const bump = () => setRev((r) => r + 1);
      const ctx = {
        visualProject: session.visualProject,
        undo: () => {
          session.undo();
          bump();
        },
        redo: () => {
          session.redo();
          bump();
        },
      } as unknown as EditorPanelContextValue;
      return (
        <EditorPanelContext.Provider value={ctx}>
          <Scene3DPanel
            session={session}
            onAdd3DRender={vi.fn(async () => undefined)}
            onSceneCommit={bump}
          />
        </EditorPanelContext.Provider>
      );
    };

    await act(async () => {
      root?.render(<TestHost />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const posX = container.querySelector<HTMLInputElement>('[aria-label="Position X"]')!;
    expect(posX).not.toBeNull();
    const beforeVal = posX.value;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      posX.focus();
      setValue.call(posX, '7');
      posX.dispatchEvent(new Event('input', { bubbles: true }));
      posX.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector<HTMLInputElement>('[aria-label="Position X"]')!.value).toBe('7');

    // Click Presets & Framing accordion header button to move focus out of Transform input, then press Ctrl+Z.
    const presetsBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Presets & Framing'),
    )!;
    expect(presetsBtn).toBeDefined();
    await act(async () => {
      presetsBtn.focus();
      presetsBtn.click();
    });
    await act(async () => {
      presetsBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector<HTMLInputElement>('[aria-label="Position X"]')!.value).toBe(
      beforeVal,
    );

    // Also verify native DOM input+change commit without Enter/blur followed by immediate Ctrl+Z on the input!
    const posX2 = container.querySelector<HTMLInputElement>('[aria-label="Position X"]')!;
    await act(async () => {
      posX2.focus();
      setValue.call(posX2, '7');
      posX2.dispatchEvent(new Event('input', { bubbles: true }));
      posX2.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector<HTMLInputElement>('[aria-label="Position X"]')!.value).toBe('7');
    await act(async () => {
      posX2.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector<HTMLInputElement>('[aria-label="Position X"]')!.value).toBe(
      beforeVal,
    );
  });
});
