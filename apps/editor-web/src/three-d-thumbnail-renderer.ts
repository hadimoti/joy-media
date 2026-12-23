import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { readDesktopLibrary3dModel } from './desktop-client.js';

const THUMB_WIDTH = 240;
const THUMB_HEIGHT = 150;
const IDB_NAME = 'joy-media-3d-thumbs-v1';
const IDB_STORE = 'thumbs';

const memoryCache = new Map<string, string>();
const inFlight = new Map<string, Promise<string | null>>();

let dbPromise: Promise<IDBDatabase | null> | undefined;

function openThumbDb(): Promise<IDBDatabase | null> {
  if (dbPromise !== undefined) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    dbPromise = Promise.resolve(null);
    return dbPromise;
  }
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

async function readCachedThumb(key: string): Promise<string | null> {
  const mem = memoryCache.get(key);
  if (mem !== undefined) return mem;
  const db = await openThumbDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        const val = typeof req.result === 'string' ? req.result : null;
        if (val !== null) memoryCache.set(key, val);
        resolve(val);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeCachedThumb(key: string, dataUrl: string): Promise<void> {
  memoryCache.set(key, dataUrl);
  const db = await openThumbDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(dataUrl, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

interface SharedRendererState {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly loader: GLTFLoader;
}

let sharedState: SharedRendererState | null | undefined;

function getSharedRenderer(): SharedRendererState | null {
  if (sharedState !== undefined) return sharedState;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = THUMB_WIDTH;
    canvas.height = THUMB_HEIGHT;
    const renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      preserveDrawingBuffer: true,
      powerPreference: 'default',
    });
    renderer.setSize(THUMB_WIDTH, THUMB_HEIGHT, false);
    renderer.setPixelRatio(1);
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;

    const scene = new THREE.Scene();
    const hemi = new THREE.HemisphereLight(0xf6f8ff, 0x262933, 1.35);
    const key = new THREE.DirectionalLight(0xffffff, 2.0);
    key.position.set(3.5, 5.5, 4.5);
    const rim = new THREE.DirectionalLight(0x9ec5ff, 0.9);
    rim.position.set(-4, 2.5, -3.5);
    scene.add(hemi, key, rim);

    const camera = new THREE.PerspectiveCamera(34, THUMB_WIDTH / THUMB_HEIGHT, 0.01, 2000);
    const loader = new GLTFLoader();
    sharedState = { renderer, scene, camera, loader };
    return sharedState;
  } catch {
    sharedState = null;
    return null;
  }
}

function disposeObjectTree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry && typeof mesh.geometry.dispose === 'function') {
      mesh.geometry.dispose();
    }
    const mats = Array.isArray(mesh.material)
      ? mesh.material
      : mesh.material
        ? [mesh.material]
        : [];
    for (const mat of mats) {
      for (const value of Object.values(mat as unknown as Record<string, unknown>)) {
        if (value && typeof value === 'object' && 'isTexture' in value) {
          (value as THREE.Texture).dispose();
        }
      }
      if (typeof mat.dispose === 'function') mat.dispose();
    }
  });
}

async function renderGlbBytesToDataUrl(bytes: Uint8Array): Promise<string | null> {
  const ctx = getSharedRenderer();
  if (!ctx) return null;
  const copy = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;

  const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
    ctx.loader.parse(
      copy,
      '',
      (result) => resolve(result),
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  });

  const modelRoot = gltf.scene;
  const holder = new THREE.Group();
  holder.add(modelRoot);
  ctx.scene.add(holder);

  try {
    holder.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(modelRoot);
    if (!box.isEmpty()) {
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);
      modelRoot.position.sub(center);

      const sphere = new THREE.Sphere();
      box.getBoundingSphere(sphere);
      const radius = Math.max(sphere.radius, 0.05);
      const fovRad = THREE.MathUtils.degToRad(ctx.camera.fov);
      const fitDist = (radius / Math.sin(fovRad / 2)) * 1.18;

      const viewDir = new THREE.Vector3(0.72, 0.48, 1.0).normalize();
      ctx.camera.position.copy(viewDir.multiplyScalar(fitDist));
      ctx.camera.near = Math.max(0.005, radius * 0.01);
      ctx.camera.far = Math.max(100, fitDist + radius * 6);
      ctx.camera.lookAt(0, 0, 0);
      ctx.camera.updateProjectionMatrix();
    } else {
      ctx.camera.position.set(2, 1.4, 2.6);
      ctx.camera.lookAt(0, 0, 0);
      ctx.camera.updateProjectionMatrix();
    }

    ctx.renderer.render(ctx.scene, ctx.camera);
    const dataUrl = ctx.renderer.domElement.toDataURL('image/webp', 0.84);
    return dataUrl.length > 64 ? dataUrl : null;
  } finally {
    ctx.scene.remove(holder);
    disposeObjectTree(holder);
  }
}

interface QueueJob {
  readonly key: string;
  readonly relativePath: string;
  readonly libraryRoot?: string;
  readonly resolve: (url: string | null) => void;
}

const queue: QueueJob[] = [];
let draining = false;

async function drainQueue(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift()!;
      try {
        const cached = await readCachedThumb(job.key);
        if (cached !== null) {
          job.resolve(cached);
          continue;
        }
        const { data } = await readDesktopLibrary3dModel(job.relativePath, job.libraryRoot);
        const url = await renderGlbBytesToDataUrl(data);
        if (url !== null) {
          await writeCachedThumb(job.key, url);
        }
        job.resolve(url);
      } catch {
        job.resolve(null);
      }
      // Yield a frame between renders so scrolling and interaction stay silky smooth.
      await new Promise((r) => setTimeout(r, 8));
    }
  } finally {
    draining = false;
  }
}

/**
 * Returns a cached or freshly rendered still WebP preview for a local 3D GLB model.
 * Uses a single shared WebGL context and persistent IndexedDB cache keyed by sha256.
 */
export function request3dModelThumbnail(model: {
  readonly sha256: string;
  readonly relativePath: string;
  readonly libraryRoot?: string;
}): Promise<string | null> {
  const key = model.sha256 || model.relativePath;
  const mem = memoryCache.get(key);
  if (mem !== undefined) return Promise.resolve(mem);

  const existing = inFlight.get(key);
  if (existing !== undefined) return existing;

  const promise = (async () => {
    const cached = await readCachedThumb(key);
    if (cached !== null) return cached;
    return new Promise<string | null>((resolve) => {
      queue.push({
        key,
        relativePath: model.relativePath,
        ...(model.libraryRoot !== undefined ? { libraryRoot: model.libraryRoot } : {}),
        resolve,
      });
      void drainQueue();
    });
  })().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, promise);
  return promise;
}
