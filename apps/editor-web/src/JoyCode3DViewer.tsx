import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { upsertSceneCameraKeyframe } from '@joy-media/camera-core';
import {
  applyScenePlacementStaging,
  buildPresetSceneDocument,
  SCENE_PRESET_IDS,
  type ScenePresetId,
} from '@joy-media/commands';
import type { SceneDocumentV1, SceneVector3 } from '@joy-media/project-schema';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { AgentPreviewBadge } from './AgentPreviewBadge.js';
import { CubeIcon, UploadIcon } from './icons.js';
import { revokeDetachedObjectUrl } from './media-object-url.js';
import {
  addPointLightToScene,
  addPrimitiveNodeToScene,
  buildPrimitiveSpecSummary,
  buildSceneOutliner,
  createDefaultEditableSceneDocument,
  disposeAuthoringGroup,
  exportSceneDocumentToGlb,
  exportSceneDocumentToStandaloneGltf,
  focalLengthMmToVerticalFovDeg,
  hexToUnitRgb,
  listValidParentNodes,
  lookAtRotationEulerXyz,
  renameSceneNode,
  reparentSceneNode,
  syncSceneDocumentToThree,
  unitRgbToHex,
  updateSceneLight,
  updateSceneMaterial,
  updateSceneNodeTransform,
  verticalFovDegToFocalLengthMm,
} from './scene3d-authoring.js';
import type { ThreeDSceneStateV1 } from './three-d-render-layer.js';
import { createThreeDResourceResolver } from './three-d-resource-resolver.js';
import {
  missingThreeDSourceDiagnostic,
  openThreeDSourceStore,
  sourceRefDisplayName,
  type ThreeDSourceStore,
} from './three-d-source-cache.js';

export interface JoyCode3DRenderAsset {
  readonly assetId: string;
  readonly displayName: string;
  readonly blob: Blob;
  readonly scene: ThreeDSceneStateV1;
  readonly sceneDocument?: SceneDocumentV1;
  readonly sourceClipId?: string;
}

export interface JoyCode3DExportArtifact {
  readonly kind: 'glb' | 'gltf';
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly text?: string;
}

/** Dispose a loaded model and every GPU-owned geometry/material/texture once. */
export function disposeThreeDModel(model: THREE.Object3D): void {
  const disposedGeometries = new Set<THREE.BufferGeometry>();
  const disposedMaterials = new Set<THREE.Material>();
  const disposedTextures = new Set<THREE.Texture>();
  const visited = new Set<object>();
  const disposeTextures = (value: unknown, depth = 0): void => {
    if (depth > 4 || value === null || typeof value !== 'object') return;
    if (value instanceof THREE.Texture) {
      if (!disposedTextures.has(value)) {
        disposedTextures.add(value);
        value.dispose();
      }
      return;
    }
    if (visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      value.forEach((entry) => disposeTextures(entry, depth + 1));
      return;
    }
    Object.values(value as Record<string, unknown>).forEach((entry) =>
      disposeTextures(entry, depth + 1),
    );
  };
  model.traverse((child) => {
    if (
      !(child instanceof THREE.Mesh) &&
      !(child instanceof THREE.Line) &&
      !(child instanceof THREE.Points)
    )
      return;
    const renderable = child as THREE.Mesh | THREE.Line | THREE.Points;
    if (renderable.geometry !== undefined && !disposedGeometries.has(renderable.geometry)) {
      disposedGeometries.add(renderable.geometry);
      renderable.geometry.dispose();
    }
    const materials =
      renderable.material instanceof THREE.Material ? [renderable.material] : renderable.material;
    if (!Array.isArray(materials)) return;
    materials.forEach((material) => {
      if (disposedMaterials.has(material)) return;
      disposedMaterials.add(material);
      disposeTextures(material);
      material.dispose();
    });
  });
}

/** Remove only loaded model roots, preserving scene lights, grid helpers, and gizmos. */
export function clearThreeDModelRoots(
  scene: THREE.Scene,
  dispose: (model: THREE.Object3D) => void = disposeThreeDModel,
): number {
  const toRemove = scene.children.filter(
    (child) =>
      !(child instanceof THREE.Light) &&
      !(child instanceof THREE.GridHelper) &&
      child.userData.joyThreeDGizmo !== true,
  );
  toRemove.forEach((child) => {
    scene.remove(child);
    dispose(child);
  });
  return toRemove.length;
}

function renderAssetId(): string {
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 20)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 9)}`;
  return `joycode-3d-${suffix}`;
}

function newSceneId(): string {
  return renderAssetId().replace('joycode-3d-', 'scene-');
}

function findPrimaryLightId(
  scene: SceneDocumentV1,
  kind: 'ambient' | 'directional',
): string | undefined {
  return Object.values(scene.nodes).find((node) => node.light?.kind === kind)?.id;
}

function firstEditableMeshNodeId(scene: SceneDocumentV1): string | undefined {
  return (
    Object.values(scene.nodes).find((node) => node.meshId !== undefined)?.id ??
    Object.keys(scene.nodes)[0]
  );
}

function clampPositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function JoyCode3DViewer({
  onAddToTimeline,
  sourceClipId,
  prepareCaptureGuard,
  savedScene,
  editableScene,
  initialDocumentId,
  onCommitSceneDocument,
  onExportScene,
  sourceStore,
  viewportPortal,
  viewportVisible = true,
}: {
  readonly onAddToTimeline?: (asset: JoyCode3DRenderAsset) => Promise<void>;
  readonly sourceClipId?: string;
  readonly prepareCaptureGuard?: () => () => boolean;
  readonly savedScene?: ThreeDSceneStateV1;
  readonly editableScene?: SceneDocumentV1;
  readonly initialDocumentId?: string;
  readonly onCommitSceneDocument?: (scene: SceneDocumentV1, label: string) => void;
  readonly onExportScene?: (artifact: JoyCode3DExportArtifact) => void;
  readonly sourceStore?: ThreeDSourceStore;
  readonly viewportPortal?: HTMLElement;
  readonly viewportVisible?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const editorHelpersRef = useRef<THREE.Object3D[]>([]);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const orthoCameraRef = useRef<THREE.OrthographicCamera | null>(null);
  const activeProjectionRef = useRef<'perspective' | 'orthographic'>('perspective');
  const controlsRef = useRef<OrbitControls | null>(null);
  const transformControlsRef = useRef<TransformControls | null>(null);
  const ambientLightRef = useRef<THREE.AmbientLight | null>(null);
  const lightRef = useRef<THREE.DirectionalLight | null>(null);
  const authoringRootRef = useRef<THREE.Group | null>(null);
  const authoringObjectMapRef = useRef<ReadonlyMap<string, THREE.Object3D>>(new Map());
  const animFrameRef = useRef<number | undefined>(undefined);
  const visibilityChangedRef = useRef<(() => void) | undefined>(undefined);
  const viewportVisibleRef = useRef(viewportVisible);
  viewportVisibleRef.current = viewportVisible;
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const loadSeqRef = useRef(0);
  const sourceWriteAbortRef = useRef<AbortController | null>(null);
  const contextLostHandlerRef = useRef<((event: Event) => void) | undefined>(undefined);
  const contextRestoredHandlerRef = useRef<(() => void) | undefined>(undefined);
  const resourceResolverRef = useRef<{ readonly revokeAll: () => void } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [initialSceneId] = useState(
    () => savedScene?.sceneId ?? editableScene?.id ?? initialDocumentId ?? newSceneId(),
  );
  const initialDoc = useMemo(
    () =>
      editableScene !== undefined
        ? structuredClone(editableScene)
        : createDefaultEditableSceneDocument(initialSceneId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [authoringScene, setAuthoringScene] = useState<SceneDocumentV1>(initialDoc);
  const authoringSceneRef = useRef(authoringScene);
  authoringSceneRef.current = authoringScene;

  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>(() =>
    firstEditableMeshNodeId(initialDoc),
  );
  const selectedNodeIdRef = useRef(selectedNodeId);
  selectedNodeIdRef.current = selectedNodeId;

  const [gizmoMode, setGizmoMode] = useState<'translate' | 'rotate' | 'scale'>('translate');
  const [scrubTimeSec, setScrubTimeSec] = useState(0);
  const [selectedPresetId, setSelectedPresetId] = useState<ScenePresetId>('proportioned-human');
  const [framingPreset, setFramingPreset] = useState<
    'full-body-three-quarter' | 'medium-reaction' | 'fit'
  >('full-body-three-quarter');
  const [selectedTakeId, setSelectedTakeId] = useState<string>(
    () =>
      initialDoc.animations?.find((a) => a.id === 'idle')?.id ??
      initialDoc.animations?.[0]?.id ??
      '',
  );
  const [cameraKeyTimeSec, setCameraKeyTimeSec] = useState(1.5);
  const [cubeWidth, setCubeWidth] = useState(1);
  const [cubeHeight, setCubeHeight] = useState(1);
  const [cubeDepth, setCubeDepth] = useState(1);
  const [cylRadiusTop, setCylRadiusTop] = useState(0.5);
  const [cylRadiusBottom, setCylRadiusBottom] = useState(0.5);
  const [cylHeight, setCylHeight] = useState(1.5);
  const [cylSegments, setCylSegments] = useState(24);

  const [status, setStatus] = useState('Ready — drag to orbit, scroll to zoom');
  const [fileList, setFileList] = useState<readonly string[]>([]);
  const [sourceRefs, setSourceRefs] = useState<readonly string[]>([]);
  const [currentModelName, setCurrentModelName] = useState<string | undefined>(undefined);
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const [persistingSources, setPersistingSources] = useState(false);
  const [lightIntensity, setLightIntensity] = useState(1.2);
  const [lightColor, setLightColor] = useState('#ffffff');
  const [ambientIntensity, setAmbientIntensity] = useState(0.6);
  const [ambientColor, setAmbientColor] = useState('#ffffff');
  const sceneIdRef = useRef(initialSceneId);

  const onCommitRef = useRef(onCommitSceneDocument);
  onCommitRef.current = onCommitSceneDocument;

  const commitAuthoringScene = useCallback((nextScene: SceneDocumentV1, label: string) => {
    setAuthoringScene(nextScene);
    authoringSceneRef.current = nextScene;
    onCommitRef.current?.(nextScene, label);
  }, []);

  const hadEditableSceneRef = useRef(editableScene !== undefined);

  useEffect(() => {
    if (editableScene === undefined) {
      if (hadEditableSceneRef.current) {
        hadEditableSceneRef.current = false;
        const resetDoc = createDefaultEditableSceneDocument(sceneIdRef.current);
        setAuthoringScene(resetDoc);
        authoringSceneRef.current = resetDoc;
        setSelectedNodeId(firstEditableMeshNodeId(resetDoc));
      }
      return;
    }
    hadEditableSceneRef.current = true;
    if (JSON.stringify(editableScene) === JSON.stringify(authoringSceneRef.current)) {
      return;
    }
    const cloned = structuredClone(editableScene);
    setAuthoringScene(cloned);
    authoringSceneRef.current = cloned;
    sceneIdRef.current = cloned.id;
    setSelectedNodeId((prev) =>
      prev !== undefined && Object.hasOwn(cloned.nodes, prev)
        ? prev
        : firstEditableMeshNodeId(cloned),
    );
  }, [editableScene]);

  const disposeModel = useCallback(disposeThreeDModel, []);

  const clearScene = useCallback(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    transformControlsRef.current?.detach();
    if (authoringRootRef.current !== null) {
      disposeAuthoringGroup(authoringRootRef.current);
      if (authoringRootRef.current.parent === scene) {
        scene.remove(authoringRootRef.current);
      }
      authoringRootRef.current = null;
    }
    authoringObjectMapRef.current = new Map();
    clearThreeDModelRoots(scene, disposeModel);
  }, [disposeModel]);

  const initScene = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    const aspect = width / Math.max(1, height);

    const scene = new THREE.Scene();
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(50, aspect, 0.1, 1000);
    camera.position.set(3, 2, 5);
    camera.lookAt(0, 0, 0);
    cameraRef.current = camera;

    const orthoCamera = new THREE.OrthographicCamera(
      -2.5 * aspect,
      2.5 * aspect,
      2.5,
      -2.5,
      0.1,
      1000,
    );
    orthoCamera.position.set(3, 2, 5);
    orthoCamera.lookAt(0, 0, 0);
    orthoCameraRef.current = orthoCamera;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
    });
    // The viewer matte belongs behind the transparent canvas, never in the PNG.
    renderer.domElement.style.backgroundColor = '#151515';
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = true;
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.target.set(0, 0.5, 0);
    controls.update();
    controlsRef.current = controls;

    try {
      const transformControls = new TransformControls(camera, renderer.domElement);
      const gizmoHelper = transformControls.getHelper();
      gizmoHelper.userData.joyThreeDGizmo = true;
      scene.add(gizmoHelper);
      editorHelpersRef.current.push(gizmoHelper);
      transformControls.addEventListener('dragging-changed', (event) => {
        controls.enabled = !(event as { readonly value?: boolean }).value;
      });
      let gesture: { readonly nodeId: string; readonly project: SceneDocumentV1 } | undefined;
      let changed = false;
      transformControls.addEventListener('mouseDown', () => {
        const nodeId = selectedNodeIdRef.current;
        gesture = nodeId === undefined ? undefined : { nodeId, project: authoringSceneRef.current };
        changed = false;
      });
      transformControls.addEventListener('objectChange', () => {
        changed = true;
      });
      transformControls.addEventListener('mouseUp', () => {
        const completed = gesture;
        gesture = undefined;
        if (!changed || completed === undefined || !viewportVisibleRef.current) return;
        const { nodeId, project } = completed;
        const current = authoringSceneRef.current;
        const obj = authoringObjectMapRef.current.get(nodeId);
        if (obj === undefined || current !== project || selectedNodeIdRef.current !== nodeId)
          return;
        const nextScene = updateSceneNodeTransform(
          current,
          nodeId,
          transformControls.mode === 'translate'
            ? { translation: [obj.position.x, obj.position.y, obj.position.z] }
            : transformControls.mode === 'rotate'
              ? { rotation: [obj.rotation.x, obj.rotation.y, obj.rotation.z] }
              : { scale: [obj.scale.x, obj.scale.y, obj.scale.z] },
        );
        commitAuthoringScene(nextScene, `Transform ${nodeId}`);
      });
      transformControlsRef.current = transformControls;
    } catch {
      transformControlsRef.current = null;
    }

    const ambient = new THREE.AmbientLight(0xffffff, 0.6);
    ambientLightRef.current = ambient;
    scene.add(ambient);

    const dirLight = new THREE.DirectionalLight(0xffffff, 1.2);
    lightRef.current = dirLight;
    dirLight.position.set(5, 8, 5);
    dirLight.castShadow = true;
    scene.add(dirLight);

    const grid = new THREE.GridHelper(10, 20, 0x555555, 0x2a2a2a);
    scene.add(grid);
    editorHelpersRef.current.push(grid);

    setStatus('Scene ready — add primitives or load a GLB/GLTF file');

    let contextLost = false;
    const stopRender = () => {
      if (animFrameRef.current === undefined) return;
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = undefined;
    };
    const animate = () => {
      animFrameRef.current = undefined;
      if (contextLost || !viewportVisibleRef.current) return;
      animFrameRef.current = requestAnimationFrame(animate);
      controls.update();
      const renderCamera =
        activeProjectionRef.current === 'orthographic' && orthoCameraRef.current !== null
          ? orthoCameraRef.current
          : camera;
      renderer.render(scene, renderCamera);
    };
    const updateVisibility = () => {
      const interactive = !contextLost && viewportVisibleRef.current;
      const transform = transformControlsRef.current;
      if (!interactive && transform?.dragging === true) {
        transform.reset();
        transform.dragging = false;
        transform.axis = null;
      }
      if (transform !== null) transform.enabled = interactive;
      controls.enabled = interactive && transform?.dragging !== true;
      if (!interactive) stopRender();
      else if (animFrameRef.current === undefined) animate();
    };
    visibilityChangedRef.current = updateVisibility;
    updateVisibility();

    resizeObserverRef.current = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width: w, height: h } = entry.contentRect;
        if (w > 0 && h > 0) {
          const nextAspect = w / Math.max(1, h);
          camera.aspect = nextAspect;
          camera.updateProjectionMatrix();
          if (orthoCameraRef.current !== null) {
            const halfH = (orthoCameraRef.current.top - orthoCameraRef.current.bottom) / 2 || 2.5;
            orthoCameraRef.current.left = -halfH * nextAspect;
            orthoCameraRef.current.right = halfH * nextAspect;
            orthoCameraRef.current.updateProjectionMatrix();
          }
          renderer.setSize(w, h);
        }
      }
    });
    resizeObserverRef.current.observe(container);

    const handleContextLost = (event: Event) => {
      event.preventDefault();
      contextLost = true;
      updateVisibility();
      setStatus('WebGL context lost. Attempting recovery…');
    };
    const handleContextRestored = () => {
      contextLost = false;
      setStatus('WebGL context restored');
      updateVisibility();
    };
    contextLostHandlerRef.current = handleContextLost;
    contextRestoredHandlerRef.current = handleContextRestored;
    renderer.domElement.addEventListener('webglcontextlost', handleContextLost);
    renderer.domElement.addEventListener('webglcontextrestored', handleContextRestored);
  }, [commitAuthoringScene]);

  useEffect(() => {
    initScene();
    return () => {
      if (animFrameRef.current !== undefined) cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = undefined;
      visibilityChangedRef.current = undefined;
      loadSeqRef.current += 1;
      resourceResolverRef.current?.revokeAll();
      resourceResolverRef.current = null;
      resizeObserverRef.current?.disconnect();
      const canvas = rendererRef.current?.domElement;
      if (canvas && contextLostHandlerRef.current) {
        canvas.removeEventListener('webglcontextlost', contextLostHandlerRef.current);
      }
      if (canvas && contextRestoredHandlerRef.current) {
        canvas.removeEventListener('webglcontextrestored', contextRestoredHandlerRef.current);
      }
      transformControlsRef.current?.dispose();
      transformControlsRef.current = null;
      controlsRef.current?.dispose();
      rendererRef.current?.dispose();
      canvas?.remove();
      sceneRef.current?.children.find((child) => child instanceof THREE.GridHelper)?.dispose();
      editorHelpersRef.current = [];
      clearScene();
      sceneRef.current = null;
      cameraRef.current = null;
      orthoCameraRef.current = null;
      controlsRef.current = null;
      ambientLightRef.current = null;
      lightRef.current = null;
      rendererRef.current = null;
      contextLostHandlerRef.current = undefined;
      contextRestoredHandlerRef.current = undefined;
    };
  }, [initScene, clearScene]);

  useEffect(() => {
    visibilityChangedRef.current?.();
  }, [viewportVisible]);

  // Synchronize authored SceneDocumentV1 into Three.js whenever scene, scrub time, or selection changes.
  useEffect(() => {
    if (savedScene !== undefined) return;
    const scene = sceneRef.current;
    if (scene === null) return;
    let rootGroup = authoringRootRef.current;
    if (rootGroup === null) {
      rootGroup = new THREE.Group();
      rootGroup.name = authoringScene.id;
      rootGroup.userData.joyThreeDAuthoringRoot = true;
      authoringRootRef.current = rootGroup;
      scene.add(rootGroup);
    }
    const container = containerRef.current;
    const aspect =
      container !== null && container.clientHeight > 0
        ? container.clientWidth / container.clientHeight
        : 16 / 9;

    const resolvedTakeId =
      authoringScene.animations?.some((a) => a.id === selectedTakeId) === true
        ? selectedTakeId
        : (authoringScene.animations?.find((a) => a.id === 'idle')?.id ??
          authoringScene.animations?.[0]?.id);
    const synced = syncSceneDocumentToThree({
      sceneDoc: authoringScene,
      authoringRoot: rootGroup,
      primaryAmbient: ambientLightRef.current,
      primaryDirectional: lightRef.current,
      perspectiveCamera: cameraRef.current,
      orthographicCamera: orthoCameraRef.current,
      aspect,
      timeSec: scrubTimeSec,
      ...(resolvedTakeId === undefined ? {} : { animationId: resolvedTakeId }),
    });
    authoringObjectMapRef.current = synced.objectByNodeId;

    if (synced.activeCameraRig !== null) {
      activeProjectionRef.current = synced.activeCameraRig.projection;
      if (transformControlsRef.current !== null) {
        const cam =
          synced.activeCameraRig.projection === 'orthographic' && orthoCameraRef.current !== null
            ? orthoCameraRef.current
            : cameraRef.current;
        if (cam !== null) transformControlsRef.current.camera = cam;
      }
      const camNode = authoringScene.nodes[synced.activeCameraRig.cameraNodeId];
      if (controlsRef.current !== null && camNode?.camera?.target !== undefined) {
        controlsRef.current.target.set(...camNode.camera.target);
        controlsRef.current.update();
      }
    }

    const dirId = findPrimaryLightId(authoringScene, 'directional');
    const dirNode = dirId !== undefined ? authoringScene.nodes[dirId] : undefined;
    if (dirNode?.light !== undefined) {
      setLightIntensity(dirNode.light.intensity);
      setLightColor(unitRgbToHex(dirNode.light.color));
    }
    const ambId = findPrimaryLightId(authoringScene, 'ambient');
    const ambNode = ambId !== undefined ? authoringScene.nodes[ambId] : undefined;
    if (ambNode?.light !== undefined) {
      setAmbientIntensity(ambNode.light.intensity);
      setAmbientColor(unitRgbToHex(ambNode.light.color));
    }

    if (transformControlsRef.current !== null) {
      transformControlsRef.current.setMode(gizmoMode);
      const selectedObj =
        selectedNodeId !== undefined ? synced.objectByNodeId.get(selectedNodeId) : undefined;
      if (selectedObj !== undefined && selectedObj.userData.joyLightProxy === undefined) {
        transformControlsRef.current.attach(selectedObj);
      } else {
        transformControlsRef.current.detach();
      }
    }
  }, [authoringScene, gizmoMode, savedScene, scrubTimeSec, selectedNodeId, selectedTakeId]);

  useEffect(() => {
    if (savedScene === undefined) return;
    sceneIdRef.current = savedScene.sceneId;
    if (lightRef.current !== null) {
      lightRef.current.intensity = savedScene.light.intensity;
      lightRef.current.color.set(savedScene.light.color);
      setLightIntensity(savedScene.light.intensity);
      setLightColor(`#${lightRef.current.color.getHexString()}`);
    }
    let cancelled = false;
    const requestId = ++loadSeqRef.current;
    resourceResolverRef.current?.revokeAll();
    resourceResolverRef.current = null;
    clearScene();
    setSourceRefs([]);
    setFileList([]);
    setCurrentModelName(undefined);
    void (async () => {
      if (savedScene.sourceRefs.length === 0) {
        setStatus(
          'Saved 3D scene has no local source files — import the GLB/GLTF again to recover it.',
        );
        return;
      }
      const store = sourceStore ?? (await openThreeDSourceStore());
      const blobs = await Promise.all(savedScene.sourceRefs.map((ref) => store.get(ref)));
      if (cancelled || requestId !== loadSeqRef.current) return;
      if (blobs.some((blob) => blob === undefined)) {
        const missing = savedScene.sourceRefs.filter((_, index) => blobs[index] === undefined);
        setStatus(missingThreeDSourceDiagnostic(missing));
        return;
      }
      const files = blobs.map(
        (blob, index) =>
          new File([blob!], sourceRefDisplayName(savedScene.sourceRefs[index]!), {
            type: blob!.type || 'application/octet-stream',
          }),
      );
      const modelFile = files.find((file) => /\.(?:glb|gltf)$/i.test(file.name)) ?? files[0];
      if (modelFile === undefined || sceneRef.current === null || cameraRef.current === null)
        return;
      let resources: ReturnType<typeof createThreeDResourceResolver> | undefined;
      try {
        resources = createThreeDResourceResolver(files);
        resourceResolverRef.current = resources;
        const loader = new GLTFLoader();
        loader.manager.setURLModifier(resources.resolve);
        const gltf = await loader.parseAsync(await modelFile.arrayBuffer(), '');
        if (cancelled || requestId !== loadSeqRef.current) return;
        const model = gltf.scene;
        model.userData.joyThreeDModel = true;
        sceneRef.current.add(model);
        model.position.set(...savedScene.model.position);
        model.rotation.set(...savedScene.model.rotation);
        model.scale.set(...savedScene.model.scale);
        const restoredColors = restoreThreeDMaterialColors(model, savedScene.material.colors);
        cameraRef.current.position.set(...savedScene.camera.position);
        controlsRef.current?.target.set(...savedScene.camera.target);
        controlsRef.current?.update();
        setSourceRefs(savedScene.sourceRefs);
        setFileList(files.map((file) => file.name));
        setCurrentModelName(modelFile.name);
        setStatus(
          restoredColors
            ? `Restored: ${modelFile.name}`
            : `Restored: ${modelFile.name} — saved material colors could not be applied; using model colors.`,
        );
      } catch (error) {
        if (!cancelled && requestId === loadSeqRef.current)
          setStatus(
            `Saved 3D scene could not be restored: ${error instanceof Error ? error.message : String(error)}`,
          );
      } finally {
        resources?.revokeAll();
        if (resourceResolverRef.current === resources) resourceResolverRef.current = null;
      }
    })();
    return () => {
      cancelled = true;
      loadSeqRef.current += 1;
    };
  }, [clearScene, savedScene, sourceStore]);

  useEffect(() => () => sourceWriteAbortRef.current?.abort(), []);

  const handleFileSelect = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      if (addingRef.current) return;
      const files = Array.from(event.target.files ?? []);
      const file = files.find((candidate) => /\.(?:glb|gltf)$/i.test(candidate.name)) ?? files[0];
      if (!file) return;
      const requestId = ++loadSeqRef.current;
      resourceResolverRef.current?.revokeAll();
      const resources = createThreeDResourceResolver(files);
      resourceResolverRef.current = resources;
      setCurrentModelName(undefined);
      setStatus(
        files.length > 1
          ? `Loading ${file.name} with ${files.length - 1} resource file(s)…`
          : `Loading ${file.name}…`,
      );

      const sceneId = newSceneId();
      sceneIdRef.current = sceneId;
      sourceWriteAbortRef.current?.abort();
      const sourceWriteAbort = new AbortController();
      sourceWriteAbortRef.current = sourceWriteAbort;
      setPersistingSources(true);
      void (async () => {
        try {
          const store = sourceStore ?? (await openThreeDSourceStore());
          const refs = await store.put(sceneId, files, sourceWriteAbort.signal);
          if (requestId === loadSeqRef.current) setSourceRefs(refs);
        } catch {
          if (requestId === loadSeqRef.current) {
            setSourceRefs([]);
            setStatus(
              'Model loaded for this session only; local source persistence is unavailable.',
            );
          }
        } finally {
          if (sourceWriteAbortRef.current === sourceWriteAbort) {
            sourceWriteAbortRef.current = null;
            setPersistingSources(false);
          }
        }
      })();

      clearScene();

      const loader = new GLTFLoader();
      loader.manager.setURLModifier(resources.resolve);
      void (async () => {
        try {
          const gltf = await loader.parseAsync(await file.arrayBuffer(), '');
          if (requestId !== loadSeqRef.current) return;
          const model = gltf.scene;
          model.userData.joyThreeDModel = true;
          const box = new THREE.Box3().setFromObject(model);
          if (box.isEmpty()) throw new Error('the model contains no renderable geometry');
          model.traverse((child) => {
            if (child instanceof THREE.Mesh) {
              child.castShadow = true;
              child.receiveShadow = true;
            }
          });
          const size = box.getSize(new THREE.Vector3());
          const center = box.getCenter(new THREE.Vector3());
          const maxDim = Math.max(size.x, size.y, size.z, 1);
          const scale = 3 / maxDim;
          model.scale.setScalar(scale);
          model.position.sub(center.multiplyScalar(scale));
          model.position.y += size.y * scale * 0.5;
          sceneRef.current?.add(model);
          setFileList((prev) => [...prev, file.name]);
          setCurrentModelName(file.name);
          setStatus(`Loaded: ${file.name}`);
        } catch (err: unknown) {
          if (requestId !== loadSeqRef.current) return;
          const msg = err instanceof Error ? err.message : String(err);
          setStatus(`Error loading ${file.name}: ${msg}`);
        } finally {
          resources.revokeAll();
          if (resourceResolverRef.current === resources) resourceResolverRef.current = null;
        }
      })();

      event.target.value = '';
    },
    [clearScene, sourceStore],
  );

  const hasAuthoredMeshes = useMemo(
    () => Object.values(authoringScene.nodes).some((node) => node.meshId !== undefined),
    [authoringScene],
  );

  const addCurrentView = useCallback(async () => {
    const renderer = rendererRef.current;
    const scene = sceneRef.current;
    const camera =
      activeProjectionRef.current === 'orthographic' && orthoCameraRef.current !== null
        ? orthoCameraRef.current
        : cameraRef.current;
    const canCaptureAuthored = savedScene === undefined && hasAuthoredMeshes;
    if (
      renderer === null ||
      scene === null ||
      camera === null ||
      (currentModelName === undefined && !canCaptureAuthored) ||
      addingRef.current ||
      persistingSources ||
      onAddToTimeline === undefined
    ) {
      return;
    }

    addingRef.current = true;
    setAdding(true);
    try {
      const captureCurrent = prepareCaptureGuard?.();
      const sceneDocument =
        currentModelName === undefined ? structuredClone(authoringSceneRef.current) : undefined;
      const sceneSnapshot =
        currentModelName !== undefined
          ? captureSceneState(
              scene,
              camera,
              controlsRef.current,
              lightRef.current,
              sourceRefs,
              sceneIdRef.current,
              savedScene,
            )
          : captureAuthoredSceneSnapshot(
              sceneDocument!,
              camera,
              controlsRef.current,
              lightRef.current,
            );
      const blob = await new Promise<Blob>((resolve, reject) => {
        const helpers = editorHelpersRef.current.map((object) => ({
          object,
          visible: object.visible,
        }));
        try {
          for (const { object } of helpers) object.visible = false;
          renderer.render(scene, camera);
          // toBlob snapshots synchronously. Restore the viewer before encoding finishes.
          renderer.domElement.toBlob((value) => {
            if (value === null) reject(new Error('The 3D render could not be captured.'));
            else resolve(value);
          }, 'image/png');
        } finally {
          for (const { object, visible } of helpers) object.visible = visible;
          renderer.render(scene, camera);
        }
      });
      if (captureCurrent?.() === false)
        throw new Error('The project changed while capturing the 3D render.');
      const baseName =
        currentModelName !== undefined
          ? currentModelName.replace(/\.(?:glb|gltf)$/i, '')
          : sceneDocument!.id;
      await onAddToTimeline({
        assetId: renderAssetId(),
        displayName: `${baseName} · 3D Render`,
        blob,
        scene: sceneSnapshot,
        ...(sceneDocument === undefined ? {} : { sceneDocument }),
        ...(sceneDocument === undefined || sourceClipId === undefined ? {} : { sourceClipId }),
      });
      setStatus(`Added ${baseName} to the timeline`);
    } catch (reason) {
      setStatus(reason instanceof Error ? reason.message : String(reason));
    } finally {
      addingRef.current = false;
      setAdding(false);
    }
  }, [
    currentModelName,
    hasAuthoredMeshes,
    onAddToTimeline,
    persistingSources,
    prepareCaptureGuard,
    savedScene,
    sourceClipId,
    sourceRefs,
  ]);

  const addPrimitive = useCallback(
    (kind: 'cube' | 'cylinder' | 'plane' | 'sphere') => {
      try {
        const spec =
          kind === 'cube'
            ? {
                kind: 'cube' as const,
                width: clampPositive(cubeWidth, 1),
                height: clampPositive(cubeHeight, 1),
                depth: clampPositive(cubeDepth, 1),
              }
            : kind === 'cylinder'
              ? {
                  kind: 'cylinder' as const,
                  radiusTop: Math.max(0, Number.isFinite(cylRadiusTop) ? cylRadiusTop : 0.5),
                  radiusBottom: Math.max(
                    0,
                    Number.isFinite(cylRadiusBottom) ? cylRadiusBottom : 0.5,
                  ),
                  height: clampPositive(cylHeight, 1.5),
                  radialSegments: Math.max(
                    3,
                    Math.min(128, Math.round(Number.isFinite(cylSegments) ? cylSegments : 24)),
                  ),
                }
              : kind === 'plane'
                ? { kind: 'plane' as const, width: 2, height: 2 }
                : { kind: 'sphere' as const, radius: 0.75, widthSegments: 16, heightSegments: 12 };

        const result = addPrimitiveNodeToScene(authoringScene, { spec });
        commitAuthoringScene(result.scene, `Add ${kind}`);
        setSelectedNodeId(result.nodeId);
        setStatus(`Added ${result.scene.nodes[result.nodeId]?.name ?? kind}`);
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err));
      }
    },
    [
      authoringScene,
      commitAuthoringScene,
      cubeDepth,
      cubeHeight,
      cubeWidth,
      cylHeight,
      cylRadiusBottom,
      cylRadiusTop,
      cylSegments,
    ],
  );

  const exportScene = useCallback(
    (kind: 'glb' | 'gltf') => {
      try {
        if (kind === 'glb') {
          const bytes = exportSceneDocumentToGlb(authoringScene);
          const filename = `${authoringScene.id}.glb`;
          onExportScene?.({ kind: 'glb', filename, bytes });
          triggerBrowserDownload(
            new Blob([bytes as BlobPart], { type: 'model/gltf-binary' }),
            filename,
          );
          setStatus(`Exported ${filename} (${bytes.byteLength} bytes)`);
        } else {
          const { gltfText } = exportSceneDocumentToStandaloneGltf(authoringScene);
          const bytes = new TextEncoder().encode(gltfText);
          const filename = `${authoringScene.id}.gltf`;
          onExportScene?.({ kind: 'gltf', filename, bytes, text: gltfText });
          triggerBrowserDownload(
            new Blob([bytes as BlobPart], { type: 'model/gltf+json' }),
            filename,
          );
          setStatus(`Exported ${filename} (${bytes.byteLength} bytes)`);
        }
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err));
      }
    },
    [authoringScene, onExportScene],
  );

  const outlinerEntries = useMemo(() => buildSceneOutliner(authoringScene), [authoringScene]);
  const selectedNode =
    selectedNodeId !== undefined ? authoringScene.nodes[selectedNodeId] : undefined;
  const selectedMaterial =
    selectedNode?.materialId !== undefined
      ? authoringScene.materials[selectedNode.materialId]
      : undefined;
  const selectedMesh =
    selectedNode?.meshId !== undefined ? authoringScene.meshes?.[selectedNode.meshId] : undefined;
  const validParents = useMemo(
    () => (selectedNode !== undefined ? listValidParentNodes(authoringScene, selectedNode.id) : []),
    [authoringScene, selectedNode],
  );

  const activeCameraId =
    (authoringScene.activeCameraNodeId !== undefined &&
    authoringScene.activeCameraNodeId !== null &&
    authoringScene.nodes[authoringScene.activeCameraNodeId]?.camera !== undefined
      ? authoringScene.activeCameraNodeId
      : Object.values(authoringScene.nodes).find((n) => n.camera !== undefined)?.id) ??
    'main-camera';
  const activeCameraNode = authoringScene.nodes[activeCameraId];
  const cameraFovDeg = activeCameraNode?.camera?.verticalFovDeg ?? 50;
  const cameraFocalMm =
    activeCameraNode?.camera?.focalLengthMm ?? verticalFovDegToFocalLengthMm(cameraFovDeg);
  const cameraTarget = useMemo<SceneVector3>(
    () => activeCameraNode?.camera?.target ?? [0, 0, 0],
    [activeCameraNode?.camera?.target],
  );
  const cameraProjection = activeCameraNode?.camera?.projection ?? 'perspective';

  const updateCameraSettings = useCallback(
    (patch: {
      readonly projection?: 'perspective' | 'orthographic';
      readonly verticalFovDeg?: number;
      readonly focalLengthMm?: number;
      readonly orthoHeight?: number;
      readonly target?: SceneVector3;
      readonly translation?: SceneVector3;
    }) => {
      if (activeCameraNode === undefined || activeCameraNode.camera === undefined) return;
      const nextPos = patch.translation ?? activeCameraNode.translation;
      const nextTarget = patch.target ?? activeCameraNode.camera.target ?? [0, 0, 0];
      const nextFov =
        patch.verticalFovDeg ??
        (patch.focalLengthMm !== undefined
          ? focalLengthMmToVerticalFovDeg(patch.focalLengthMm)
          : activeCameraNode.camera.verticalFovDeg);
      const nextFocal =
        patch.focalLengthMm ??
        (patch.verticalFovDeg !== undefined
          ? verticalFovDegToFocalLengthMm(patch.verticalFovDeg)
          : activeCameraNode.camera.focalLengthMm);
      const nextScene: SceneDocumentV1 = {
        ...authoringScene,
        nodes: {
          ...authoringScene.nodes,
          [activeCameraNode.id]: {
            ...activeCameraNode,
            translation: [...nextPos],
            rotation: lookAtRotationEulerXyz(nextPos, nextTarget),
            camera: {
              ...activeCameraNode.camera,
              ...(patch.projection === undefined ? {} : { projection: patch.projection }),
              ...(patch.orthoHeight === undefined ? {} : { orthoHeight: patch.orthoHeight }),
              verticalFovDeg: nextFov,
              ...(nextFocal === undefined ? {} : { focalLengthMm: nextFocal }),
              target: [...nextTarget],
            },
          },
        },
      };
      commitAuthoringScene(nextScene, 'Update 3D camera');
    },
    [activeCameraNode, authoringScene, commitAuthoringScene],
  );

  const keyframeActiveCamera = useCallback(() => {
    if (activeCameraNode === undefined) return;
    try {
      const timeSec = Math.max(0, Number.isFinite(cameraKeyTimeSec) ? cameraKeyTimeSec : 0);
      const nextScene = upsertSceneCameraKeyframe(authoringScene, activeCameraNode.id, {
        timeSec,
        position: activeCameraNode.translation,
        target: cameraTarget,
      });
      commitAuthoringScene(nextScene, `Keyframe camera @ ${timeSec}s`);
      setStatus(`Keyframed ${activeCameraNode.name} at ${timeSec.toFixed(2)}s`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    }
  }, [activeCameraNode, authoringScene, cameraKeyTimeSec, cameraTarget, commitAuthoringScene]);

  const cameraKeyframeCount = useMemo(
    () =>
      authoringScene.animations?.reduce(
        (max, clip) =>
          Math.max(
            max,
            clip.tracks.find((t) => t.targetId === activeCameraId)?.timesSec.length ?? 0,
          ),
        0,
      ) ?? 0,
    [activeCameraId, authoringScene.animations],
  );

  // The frame owns the padding. Measure the viewport's content box inside it.
  const viewport = (
    <div className="joy-code-3d-frame">
      <div ref={containerRef} className="joy-code-3d-viewport" />
    </div>
  );

  return (
    <div className="joy-code-3d" dir="ltr">
      <AgentPreviewBadge surface="3D" />
      <div className="joy-code-3d-toolbar">
        <button
          type="button"
          className="icon-button"
          aria-label="Import 3D model"
          title="Import GLB/GLTF"
          disabled={adding}
          onClick={() => fileInputRef.current?.click()}
        >
          <UploadIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Add current 3D view to timeline"
          title="Add current 3D view to timeline"
          disabled={
            (currentModelName === undefined && !(savedScene === undefined && hasAuthoredMeshes)) ||
            onAddToTimeline === undefined ||
            adding ||
            persistingSources
          }
          onClick={() => void addCurrentView()}
        >
          <CubeIcon />
        </button>
        {savedScene === undefined && (
          <>
            <button
              type="button"
              className="joy-code-3d-btn"
              aria-label="Translate gizmo"
              aria-pressed={gizmoMode === 'translate'}
              onClick={() => setGizmoMode('translate')}
            >
              Move
            </button>
            <button
              type="button"
              className="joy-code-3d-btn"
              aria-label="Rotate gizmo"
              aria-pressed={gizmoMode === 'rotate'}
              onClick={() => setGizmoMode('rotate')}
            >
              Rotate
            </button>
            <button
              type="button"
              className="joy-code-3d-btn"
              aria-label="Scale gizmo"
              aria-pressed={gizmoMode === 'scale'}
              onClick={() => setGizmoMode('scale')}
            >
              Scale
            </button>
            <button
              type="button"
              className="joy-code-3d-btn"
              aria-label="Export GLB"
              onClick={() => exportScene('glb')}
            >
              Export GLB
            </button>
            <button
              type="button"
              className="joy-code-3d-btn"
              aria-label="Export GLTF"
              onClick={() => exportScene('gltf')}
            >
              Export glTF
            </button>
          </>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept=".glb,.gltf,.bin,image/*"
          multiple
          className="sr-only"
          aria-hidden="true"
          tabIndex={-1}
          onChange={handleFileSelect}
        />
        <span className="joy-code-3d-status" role="status" aria-live="polite">
          {adding ? 'Adding 3D render…' : status}
        </span>
      </div>
      <p className="joy-code-3d-cue-note" data-testid="scene3d-camera-cue-distinction">
        Prompt camera/lens cues are advisory for image generation only; controls below edit real 3D
        camera keyframes and lights saved in SceneDocumentV1.
      </p>
      <div
        className={
          viewportPortal === undefined
            ? 'joy-code-3d-workspace'
            : 'joy-code-3d-workspace joy-code-3d-workspace-monitor'
        }
      >
        {viewportPortal === undefined ? viewport : createPortal(viewport, viewportPortal)}
        <aside className="joy-code-3d-sidebar" aria-label="3D Scene Authoring">
          {savedScene === undefined && (
            <>
              <fieldset className="joy-code-3d-section">
                <legend>Characters & Presets</legend>
                <div className="joy-code-3d-row">
                  <label>
                    Preset
                    <select
                      aria-label="Scene preset"
                      value={selectedPresetId}
                      onChange={(e) => setSelectedPresetId(e.currentTarget.value as ScenePresetId)}
                    >
                      {SCENE_PRESET_IDS.map((id) => (
                        <option key={id} value={id}>
                          {id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="joy-code-3d-btn"
                    aria-label="Load scene preset"
                    onClick={() => {
                      const nextDoc = buildPresetSceneDocument(selectedPresetId, {
                        sceneId: authoringScene.id,
                        camera: framingPreset,
                      });
                      const preferredTake =
                        nextDoc.animations?.find((a) => a.id === 'idle')?.id ??
                        nextDoc.animations?.[0]?.id ??
                        '';
                      setSelectedTakeId(preferredTake);
                      commitAuthoringScene(nextDoc, `Load preset ${selectedPresetId}`);
                      setSelectedNodeId(firstEditableMeshNodeId(nextDoc));
                      setStatus(`Loaded ${selectedPresetId}`);
                    }}
                  >
                    Load Preset
                  </button>
                </div>
                <div className="joy-code-3d-row">
                  <label>
                    Shot
                    <select
                      aria-label="Camera framing preset"
                      value={framingPreset}
                      onChange={(e) =>
                        setFramingPreset(
                          e.currentTarget.value as
                            'full-body-three-quarter' | 'medium-reaction' | 'fit',
                        )
                      }
                    >
                      <option value="full-body-three-quarter">full-body-three-quarter</option>
                      <option value="medium-reaction">medium-reaction</option>
                      <option value="fit">fit</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="joy-code-3d-btn"
                    aria-label="Apply camera framing"
                    onClick={() => {
                      const staged = applyScenePlacementStaging(authoringScene, {
                        camera: framingPreset,
                      });
                      commitAuthoringScene(staged, `Frame ${framingPreset}`);
                      setStatus(`Framed ${framingPreset}`);
                    }}
                  >
                    Frame Shot
                  </button>
                </div>
                {(authoringScene.animations?.length ?? 0) > 0 && (
                  <div className="joy-code-3d-row">
                    <label>
                      Take
                      <select
                        aria-label="Scene animation take"
                        value={
                          authoringScene.animations!.some((a) => a.id === selectedTakeId)
                            ? selectedTakeId
                            : (authoringScene.animations!.find((a) => a.id === 'idle')?.id ??
                              authoringScene.animations![0]!.id)
                        }
                        onChange={(e) => setSelectedTakeId(e.currentTarget.value)}
                      >
                        {authoringScene.animations!.map((clip) => (
                          <option key={clip.id} value={clip.id}>
                            {clip.id}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
              </fieldset>

              <fieldset className="joy-code-3d-section">
                <legend>Primitives</legend>
                <div className="joy-code-3d-row">
                  <label>
                    W
                    <input
                      aria-label="Cube width"
                      type="number"
                      min="0.05"
                      step="0.1"
                      value={cubeWidth}
                      onChange={(e) => setCubeWidth(Number(e.currentTarget.value))}
                    />
                  </label>
                  <label>
                    H
                    <input
                      aria-label="Cube height"
                      type="number"
                      min="0.05"
                      step="0.1"
                      value={cubeHeight}
                      onChange={(e) => setCubeHeight(Number(e.currentTarget.value))}
                    />
                  </label>
                  <label>
                    D
                    <input
                      aria-label="Cube depth"
                      type="number"
                      min="0.05"
                      step="0.1"
                      value={cubeDepth}
                      onChange={(e) => setCubeDepth(Number(e.currentTarget.value))}
                    />
                  </label>
                  <button
                    type="button"
                    className="joy-code-3d-btn"
                    aria-label="Add cube"
                    onClick={() => addPrimitive('cube')}
                  >
                    + Cube
                  </button>
                </div>
                <div className="joy-code-3d-row">
                  <label>
                    R1
                    <input
                      aria-label="Cylinder radius top"
                      type="number"
                      min="0"
                      step="0.1"
                      value={cylRadiusTop}
                      onChange={(e) => setCylRadiusTop(Number(e.currentTarget.value))}
                    />
                  </label>
                  <label>
                    R2
                    <input
                      aria-label="Cylinder radius bottom"
                      type="number"
                      min="0"
                      step="0.1"
                      value={cylRadiusBottom}
                      onChange={(e) => setCylRadiusBottom(Number(e.currentTarget.value))}
                    />
                  </label>
                  <label>
                    H
                    <input
                      aria-label="Cylinder height"
                      type="number"
                      min="0.05"
                      step="0.1"
                      value={cylHeight}
                      onChange={(e) => setCylHeight(Number(e.currentTarget.value))}
                    />
                  </label>
                  <label>
                    Seg
                    <input
                      aria-label="Cylinder radial segments"
                      type="number"
                      min="3"
                      max="128"
                      step="1"
                      value={cylSegments}
                      onChange={(e) => setCylSegments(Number(e.currentTarget.value))}
                    />
                  </label>
                  <button
                    type="button"
                    className="joy-code-3d-btn"
                    aria-label="Add cylinder"
                    onClick={() => addPrimitive('cylinder')}
                  >
                    + Cylinder
                  </button>
                </div>
                <div className="joy-code-3d-row">
                  <button
                    type="button"
                    className="joy-code-3d-btn"
                    aria-label="Add plane"
                    onClick={() => addPrimitive('plane')}
                  >
                    + Plane
                  </button>
                  <button
                    type="button"
                    className="joy-code-3d-btn"
                    aria-label="Add sphere"
                    onClick={() => addPrimitive('sphere')}
                  >
                    + Sphere
                  </button>
                </div>
              </fieldset>

              <fieldset className="joy-code-3d-section">
                <legend>Outliner</legend>
                <ul className="joy-code-3d-outliner" role="tree" aria-label="Scene outliner">
                  {outlinerEntries.map(({ node, depth, kindLabel }) => (
                    <li key={node.id} role="none" style={{ paddingLeft: `${depth * 12}px` }}>
                      <button
                        type="button"
                        role="treeitem"
                        aria-selected={node.id === selectedNodeId}
                        className={
                          node.id === selectedNodeId
                            ? 'joy-code-3d-outliner-item is-selected'
                            : 'joy-code-3d-outliner-item'
                        }
                        onClick={() => setSelectedNodeId(node.id)}
                      >
                        <span dir="auto">{node.name}</span>
                        <span className="joy-code-3d-kind">{kindLabel}</span>
                      </button>
                    </li>
                  ))}
                </ul>
                {selectedNode !== undefined && (
                  <div className="joy-code-3d-node-props">
                    <label>
                      Name
                      <input
                        aria-label="Selected node name"
                        type="text"
                        dir="auto"
                        value={selectedNode.name}
                        onChange={(e) => {
                          try {
                            const next = renameSceneNode(
                              authoringScene,
                              selectedNode.id,
                              e.currentTarget.value,
                            );
                            commitAuthoringScene(next, `Rename ${selectedNode.id}`);
                          } catch (err) {
                            setStatus(err instanceof Error ? err.message : String(err));
                          }
                        }}
                      />
                    </label>
                    <label>
                      Parent
                      <select
                        aria-label="Selected node parent"
                        value={selectedNode.parentId ?? ''}
                        onChange={(e) => {
                          try {
                            const nextParent =
                              e.currentTarget.value === '' ? null : e.currentTarget.value;
                            const next = reparentSceneNode(
                              authoringScene,
                              selectedNode.id,
                              nextParent,
                            );
                            commitAuthoringScene(next, `Reparent ${selectedNode.id}`);
                          } catch (err) {
                            setStatus(err instanceof Error ? err.message : String(err));
                          }
                        }}
                      >
                        <option value="">None (Root)</option>
                        {validParents.map((candidate) => (
                          <option key={candidate.id} value={candidate.id}>
                            {candidate.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    {selectedMesh?.primitive !== undefined && (
                      <div className="joy-code-3d-spec" data-testid="selected-primitive-spec">
                        {buildPrimitiveSpecSummary(selectedMesh.primitive)}
                      </div>
                    )}
                  </div>
                )}
              </fieldset>

              {selectedNode !== undefined && (
                <fieldset className="joy-code-3d-section">
                  <legend>Transform</legend>
                  {(
                    [
                      ['Position', 'translation', 0.1],
                      ['Rotation', 'rotation', 0.05],
                      ['Scale', 'scale', 0.1],
                    ] as const
                  ).map(([label, prop, step]) => (
                    <div key={prop} className="joy-code-3d-row">
                      <span>{label}</span>
                      {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                        <label key={axis}>
                          {axis}
                          <input
                            aria-label={`${label} ${axis}`}
                            type="number"
                            step={step}
                            value={selectedNode[prop][idx]!}
                            onChange={(e) => {
                              const parsed = Number(e.currentTarget.value);
                              if (!Number.isFinite(parsed)) return;
                              const nextVec: [number, number, number] = [
                                selectedNode[prop][0],
                                selectedNode[prop][1],
                                selectedNode[prop][2],
                              ];
                              nextVec[idx] = parsed;
                              const next = updateSceneNodeTransform(
                                authoringScene,
                                selectedNode.id,
                                { [prop]: nextVec },
                              );
                              commitAuthoringScene(next, `Edit ${selectedNode.id} ${prop}`);
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  ))}
                </fieldset>
              )}

              {selectedNode?.materialId !== undefined && selectedMaterial !== undefined && (
                <fieldset className="joy-code-3d-section">
                  <legend>PBR Material</legend>
                  <div className="joy-code-3d-row">
                    <label>
                      Base
                      <input
                        aria-label="Material base color"
                        type="color"
                        value={unitRgbToHex(selectedMaterial.color)}
                        onChange={(e) => {
                          const next = updateSceneMaterial(
                            authoringScene,
                            selectedNode.materialId!,
                            { color: hexToUnitRgb(e.currentTarget.value) },
                          );
                          commitAuthoringScene(next, 'Update PBR base color');
                        }}
                      />
                    </label>
                    <label>
                      Emissive
                      <input
                        aria-label="Material emissive color"
                        type="color"
                        value={unitRgbToHex(selectedMaterial.emissiveFactor ?? [0, 0, 0])}
                        onChange={(e) => {
                          const next = updateSceneMaterial(
                            authoringScene,
                            selectedNode.materialId!,
                            { emissiveFactor: hexToUnitRgb(e.currentTarget.value) },
                          );
                          commitAuthoringScene(next, 'Update PBR emissive');
                        }}
                      />
                    </label>
                  </div>
                  <div className="joy-code-3d-row">
                    <label>
                      Metallic
                      <input
                        aria-label="Material metallic"
                        type="range"
                        min="0"
                        max="1"
                        step="0.05"
                        value={selectedMaterial.metallicFactor ?? 0}
                        onChange={(e) => {
                          const value = Number(e.currentTarget.value);
                          if (!Number.isFinite(value)) return;
                          const next = updateSceneMaterial(
                            authoringScene,
                            selectedNode.materialId!,
                            { metallicFactor: value },
                          );
                          commitAuthoringScene(next, 'Update PBR metallic');
                        }}
                      />
                    </label>
                    <label>
                      Roughness
                      <input
                        aria-label="Material roughness"
                        type="range"
                        min="0"
                        max="1"
                        step="0.05"
                        value={selectedMaterial.roughnessFactor ?? 0.5}
                        onChange={(e) => {
                          const value = Number(e.currentTarget.value);
                          if (!Number.isFinite(value)) return;
                          const next = updateSceneMaterial(
                            authoringScene,
                            selectedNode.materialId!,
                            { roughnessFactor: value },
                          );
                          commitAuthoringScene(next, 'Update PBR roughness');
                        }}
                      />
                    </label>
                  </div>
                </fieldset>
              )}

              <fieldset className="joy-code-3d-section">
                <legend>Camera & Path ({cameraKeyframeCount} keys)</legend>
                <div className="joy-code-3d-row">
                  <label>
                    Projection
                    <select
                      aria-label="Camera projection"
                      value={cameraProjection}
                      onChange={(e) =>
                        updateCameraSettings({
                          projection: e.currentTarget.value as 'perspective' | 'orthographic',
                        })
                      }
                    >
                      <option value="perspective">Perspective</option>
                      <option value="orthographic">Orthographic</option>
                    </select>
                  </label>
                  <label>
                    FOV°
                    <input
                      aria-label="Camera vertical FOV"
                      type="number"
                      min="5"
                      max="160"
                      step="1"
                      value={Math.round(cameraFovDeg * 10) / 10}
                      onChange={(e) => {
                        const v = Number(e.currentTarget.value);
                        if (Number.isFinite(v) && v > 0 && v < 180) {
                          updateCameraSettings({ verticalFovDeg: v });
                        }
                      }}
                    />
                  </label>
                  <label>
                    Lens mm
                    <input
                      aria-label="Camera focal length mm"
                      type="number"
                      min="8"
                      max="300"
                      step="1"
                      value={Math.round(cameraFocalMm * 10) / 10}
                      onChange={(e) => {
                        const v = Number(e.currentTarget.value);
                        if (Number.isFinite(v) && v > 0) {
                          updateCameraSettings({ focalLengthMm: v });
                        }
                      }}
                    />
                  </label>
                </div>
                <div className="joy-code-3d-row">
                  <span>Target</span>
                  {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                    <label key={axis}>
                      {axis}
                      <input
                        aria-label={`Camera target ${axis}`}
                        type="number"
                        step="0.25"
                        value={cameraTarget[idx]!}
                        onChange={(e) => {
                          const parsed = Number(e.currentTarget.value);
                          if (!Number.isFinite(parsed)) return;
                          const nextTarget: [number, number, number] = [
                            cameraTarget[0],
                            cameraTarget[1],
                            cameraTarget[2],
                          ];
                          nextTarget[idx] = parsed;
                          updateCameraSettings({ target: nextTarget });
                        }}
                      />
                    </label>
                  ))}
                </div>
                <div className="joy-code-3d-row">
                  <label>
                    Key (s)
                    <input
                      aria-label="Camera keyframe time"
                      type="number"
                      min="0"
                      step="0.25"
                      value={cameraKeyTimeSec}
                      onChange={(e) => setCameraKeyTimeSec(Number(e.currentTarget.value))}
                    />
                  </label>
                  <button
                    type="button"
                    className="joy-code-3d-btn"
                    aria-label="Set camera keyframe"
                    onClick={keyframeActiveCamera}
                  >
                    Set Key
                  </button>
                  <label>
                    Scrub (s)
                    <input
                      aria-label="Scene scrub time"
                      type="number"
                      min="0"
                      step="0.1"
                      value={scrubTimeSec}
                      onChange={(e) => {
                        const v = Number(e.currentTarget.value);
                        if (Number.isFinite(v) && v >= 0) setScrubTimeSec(v);
                      }}
                    />
                  </label>
                </div>
              </fieldset>
            </>
          )}

          <fieldset className="joy-code-3d-section">
            <legend>Directional light</legend>
            <label>
              Intensity
              <input
                aria-label="Directional light intensity"
                type="range"
                min="0"
                max="4"
                step="0.1"
                value={lightIntensity}
                onChange={(event) => {
                  const value = Number(event.currentTarget.value);
                  if (lightRef.current === null || !Number.isFinite(value)) return;
                  lightRef.current.intensity = value;
                  setLightIntensity(value);
                  if (savedScene === undefined) {
                    const dirId = findPrimaryLightId(authoringScene, 'directional');
                    if (dirId !== undefined) {
                      commitAuthoringScene(
                        updateSceneLight(authoringScene, dirId, { intensity: value }),
                        'Update directional light intensity',
                      );
                    }
                  }
                }}
              />
            </label>
            <label>
              Color
              <input
                aria-label="Directional light color"
                type="color"
                value={lightColor}
                onChange={(event) => {
                  if (lightRef.current === null) return;
                  const hex = event.currentTarget.value;
                  lightRef.current.color.set(hex);
                  setLightColor(hex);
                  if (savedScene === undefined) {
                    const dirId = findPrimaryLightId(authoringScene, 'directional');
                    if (dirId !== undefined) {
                      commitAuthoringScene(
                        updateSceneLight(authoringScene, dirId, { color: hexToUnitRgb(hex) }),
                        'Update directional light color',
                      );
                    }
                  }
                }}
              />
            </label>
          </fieldset>

          {savedScene === undefined && (
            <fieldset className="joy-code-3d-section">
              <legend>Ambient & Point Lights</legend>
              <label>
                Ambient
                <input
                  aria-label="Ambient light intensity"
                  type="range"
                  min="0"
                  max="3"
                  step="0.1"
                  value={ambientIntensity}
                  onChange={(event) => {
                    const value = Number(event.currentTarget.value);
                    if (!Number.isFinite(value)) return;
                    if (ambientLightRef.current !== null) {
                      ambientLightRef.current.intensity = value;
                    }
                    setAmbientIntensity(value);
                    const ambId = findPrimaryLightId(authoringScene, 'ambient');
                    if (ambId !== undefined) {
                      commitAuthoringScene(
                        updateSceneLight(authoringScene, ambId, { intensity: value }),
                        'Update ambient light intensity',
                      );
                    }
                  }}
                />
              </label>
              <label>
                Ambient color
                <input
                  aria-label="Ambient light color"
                  type="color"
                  value={ambientColor}
                  onChange={(event) => {
                    const hex = event.currentTarget.value;
                    if (ambientLightRef.current !== null) {
                      ambientLightRef.current.color.set(hex);
                    }
                    setAmbientColor(hex);
                    const ambId = findPrimaryLightId(authoringScene, 'ambient');
                    if (ambId !== undefined) {
                      commitAuthoringScene(
                        updateSceneLight(authoringScene, ambId, { color: hexToUnitRgb(hex) }),
                        'Update ambient light color',
                      );
                    }
                  }}
                />
              </label>
              <button
                type="button"
                className="joy-code-3d-btn"
                aria-label="Add point light"
                onClick={() => {
                  const res = addPointLightToScene(authoringScene);
                  commitAuthoringScene(res.scene, 'Add point light');
                  setSelectedNodeId(res.nodeId);
                }}
              >
                + Point Light
              </button>
            </fieldset>
          )}
        </aside>
      </div>
      {fileList.length > 0 && (
        <div className="joy-code-3d-footer">{fileList.length} model(s) loaded</div>
      )}
    </div>
  );
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
  } finally {
    revokeDetachedObjectUrl(url);
  }
}

function modelMaterialColors(model: THREE.Object3D): THREE.Color[] {
  const colors: THREE.Color[] = [];
  model.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const material of materials) {
      if ('color' in material && material.color instanceof THREE.Color) colors.push(material.color);
    }
  });
  return colors;
}

/** Restore only complete palettes that do not depend on an unverified material order. */
export function restoreThreeDMaterialColors(
  model: THREE.Object3D,
  colors: readonly string[],
): boolean {
  const targets = modelMaterialColors(model);
  if (targets.length !== colors.length || colors.some((color) => !/^#[\da-f]{6}$/i.test(color))) {
    return false;
  }
  const assignments = new Map<THREE.Color, string>();
  for (const [index, target] of targets.entries()) {
    const color = colors[index]!.toLowerCase();
    const existing = assignments.get(target);
    if (existing !== undefined && existing !== color) return false;
    assignments.set(target, color);
  }
  if ([...assignments].every(([target, color]) => `#${target.getHexString()}` === color))
    return true;
  // The v1 format has no material identities, so a reordered multicolor palette is ambiguous.
  if (new Set(assignments.values()).size > 1) return false;
  assignments.forEach((color, target) => target.set(color));
  return true;
}

function captureAuthoredSceneSnapshot(
  sceneDoc: SceneDocumentV1,
  camera: THREE.Camera,
  controls: OrbitControls | null,
  light: THREE.DirectionalLight | null,
): ThreeDSceneStateV1 {
  const position = (value: THREE.Vector3) => [value.x, value.y, value.z] as const;
  return {
    version: 1,
    sceneId: sceneDoc.id,
    sourceRefs: [],
    camera: {
      position: position(camera.position),
      target: position(controls?.target ?? new THREE.Vector3()),
    },
    model: {
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    },
    light: {
      intensity: light?.intensity ?? 1.2,
      color: light ? `#${light.color.getHexString()}` : '#ffffff',
    },
    material: {
      colors: Object.values(sceneDoc.materials).map((m) => unitRgbToHex(m.color)),
    },
  };
}

function captureSceneState(
  scene: THREE.Scene,
  camera: THREE.Camera,
  controls: OrbitControls | null,
  light: THREE.DirectionalLight | null,
  sourceRefs: readonly string[],
  sceneId: string,
  savedScene?: ThreeDSceneStateV1,
): ThreeDSceneStateV1 {
  const model = scene.children.find((child) => child.userData.joyThreeDModel === true);
  if (model === undefined) throw new Error('The 3D model is no longer available for capture.');
  const previous =
    savedScene !== undefined &&
    savedScene.sceneId === sceneId &&
    savedScene.sourceRefs.length === sourceRefs.length &&
    savedScene.sourceRefs.every((ref, index) => ref === sourceRefs[index])
      ? structuredClone(savedScene)
      : undefined;
  const position = (value: THREE.Vector3) => [value.x, value.y, value.z] as const;
  const rotation = [model.rotation.x, model.rotation.y, model.rotation.z] as const;
  const lightIntensity = light?.intensity ?? 1;
  const lightColor = light ? `#${light.color.getHexString()}` : '#ffffff';
  return {
    ...previous,
    version: 1,
    sceneId,
    sourceRefs: [...sourceRefs],
    camera: {
      ...previous?.camera,
      position: position(camera.position),
      target: position(controls?.target ?? new THREE.Vector3()),
    },
    model: {
      ...previous?.model,
      position: position(model.position),
      rotation,
      scale: position(model.scale),
    },
    light: { ...previous?.light, intensity: lightIntensity, color: lightColor },
    material: {
      ...previous?.material,
      colors: modelMaterialColors(model).map((color) => `#${color.getHexString()}`),
    },
  };
}
