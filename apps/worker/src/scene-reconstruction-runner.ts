import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { orbitCameraPose, upsertSceneCameraKeyframe } from '@joy-media/camera-core';
import {
  buildLogoSceneDocumentFromContours,
  buildProductTurntableReconstruction,
  extractLogoContoursFromRgba,
  parseSceneReconstructionJob,
  WORKER_PROTOCOL_VERSION,
  type SceneReconstructionJob,
  type SceneReconstructionPayload,
} from '@joy-media/job-protocol';
import {
  buildConsentedHumanoidRigFromRgba,
  validateSceneDocumentV1,
  type SceneDocumentV1,
} from '@joy-media/project-schema';
import { decodePngToRgbaBounded, MAX_PNG_INPUT_BYTES } from './png-rgba.js';

export interface SceneReconstructionReceipt {
  readonly kind: 'scene.reconstructFromImage';
  readonly assetId: string;
  readonly mode: 'alpha-logo' | 'product-turntable' | 'rigged-humanoid';
  readonly sha256: string;
  readonly bytes: number;
  readonly localRef: string;
  readonly descriptor: {
    readonly mimeType: 'application/vnd.joy.scene+json';
    readonly width: number;
    readonly height: number;
    readonly triangleCount: number;
    readonly outerLoopCount?: number;
    readonly holeLoopCount?: number;
    readonly estimatedUnseenSurfaces: boolean;
    readonly artistReviewRequired: boolean;
  };
}

function sameNormalizedPath(a: string, b: string): boolean {
  const na = resolve(a);
  const nb = resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * Confined local PNG byte reader: refuses symlinks/aliases via `lstatSync`,
 * `realpathSync.native`, `O_NOFOLLOW`, and post-open `fstatSync` identity checks.
 */
export function readConfinedLocalPngBytes(sourcePath: string): Uint8Array {
  const stat = lstatSync(sourcePath, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing non-regular or symlinked PNG source "${sourcePath}"`);
  }
  if (stat.size <= 0n || stat.size > BigInt(MAX_PNG_INPUT_BYTES)) {
    throw new Error(`PNG source size ${stat.size.toString()} is outside bounded limits`);
  }
  const realPath = realpathSync.native(sourcePath);
  if (!sameNormalizedPath(realPath, sourcePath)) {
    throw new Error(`Refusing aliased PNG source path "${sourcePath}"`);
  }
  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fd = openSync(sourcePath, constants.O_RDONLY | noFollow);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== stat.dev ||
      opened.ino !== stat.ino ||
      opened.size !== stat.size
    ) {
      throw new Error(`PNG source file identity changed while opening "${sourcePath}"`);
    }
    const byteLength = Number(opened.size);
    const buffer = Buffer.allocUnsafe(byteLength);
    let offset = 0;
    while (offset < byteLength) {
      const read = readSync(fd, buffer, offset, byteLength - offset, null);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== byteLength) {
      throw new Error(`Incomplete read of PNG source "${sourcePath}"`);
    }
    return buffer;
  } finally {
    closeSync(fd);
  }
}

function parseValidatedReconstructionEnvelope(options: {
  readonly jobId: string;
  readonly assetId: string;
  readonly payload: unknown;
}): SceneReconstructionJob {
  const raw = options.payload;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('scene.reconstructFromImage payload is missing');
  }
  const rec = raw as Record<string, unknown>;
  const imageAssetId =
    typeof rec.imageAssetId === 'string' ? rec.imageAssetId : options.assetId;
  const normalizedPayload = { ...rec, imageAssetId };
  return parseSceneReconstructionJob({
    protocolVersion: WORKER_PROTOCOL_VERSION,
    jobId: options.jobId,
    type: 'scene.reconstructFromImage',
    payload: normalizedPayload,
    requirements: {
      capabilities: ['scene.reconstructFromImage'],
      privacy: 'local-only',
    },
    idempotencyKey: `worker-${options.jobId}`,
    maxAttempts: 1,
  });
}

function attachTurntableCameraOrbit(
  baseScene: SceneDocumentV1,
  payload: Extract<SceneReconstructionPayload, { mode: 'product-turntable' }>,
): SceneDocumentV1 {
  const frames = payload.turntableFrames ?? 8;
  const durationSec = payload.turntableDurationSec ?? 4;
  const elevationRad = ((payload.cameraElevationDeg ?? 12) * Math.PI) / 180;
  // Calibrated so normalized image height 1.0 matches the 38-deg vertical frustum at z = 0.
  const distance = 1 / (2 * Math.tan((38 * Math.PI) / 360));
  const target = [0, 0, 0] as const;

  const pose0 = orbitCameraPose({
    target,
    azimuthRad: 0,
    elevationRad,
    distance,
  });
  let scene: SceneDocumentV1 = {
    ...baseScene,
    nodes: {
      ...baseScene.nodes,
      'main-camera': {
        ...baseScene.nodes['main-camera']!,
        translation: pose0.position,
        rotation: pose0.rotationEuler,
        camera: {
          ...baseScene.nodes['main-camera']!.camera!,
          target: pose0.target,
        },
      },
    },
  };

  for (let i = 0; i <= frames; i += 1) {
    const frac = i / frames;
    const azimuthRad = frac * Math.PI * 2;
    const pose = orbitCameraPose({
      target,
      azimuthRad,
      elevationRad,
      distance,
    });
    scene = upsertSceneCameraKeyframe(
      scene,
      'main-camera',
      {
        timeSec: Number((frac * durationSec).toFixed(6)),
        position: pose.position,
        rotationEuler: pose.rotationEuler,
        interpolation: 'linear',
      },
      { clipId: 'turntable-orbit-360' },
    );
  }
  return scene;
}

/**
 * Execute an offline `scene.reconstructFromImage` job from a confined local PNG
 * without any outbound network access.
 */
export async function runSceneReconstructionJob(options: {
  readonly jobId: string;
  readonly assetId: string;
  readonly sourcePath: string;
  readonly payload: unknown;
  readonly derivativeDirectory: string;
  readonly cancelled: () => boolean;
  readonly progress: (progress: number) => Promise<void>;
}): Promise<SceneReconstructionReceipt> {
  if (options.cancelled()) throw new Error('canceled');
  const job = parseValidatedReconstructionEnvelope({
    jobId: options.jobId,
    assetId: options.assetId,
    payload: options.payload,
  });
  await options.progress(10);
  if (options.cancelled()) throw new Error('canceled');

  const pngBytes = readConfinedLocalPngBytes(options.sourcePath);
  const decoded = decodePngToRgbaBounded(pngBytes, job.payload.maxInputPixels);
  await options.progress(35);
  if (options.cancelled()) throw new Error('canceled');

  let sceneDoc: SceneDocumentV1;
  let triangleCount = 0;
  let outerLoopCount: number | undefined;
  let holeLoopCount: number | undefined;
  let estimatedUnseenSurfaces = false;
  let artistReviewRequired = false;

  if (job.payload.mode === 'alpha-logo') {
    const contour = extractLogoContoursFromRgba({
      width: decoded.width,
      height: decoded.height,
      rgba: decoded.rgba,
      alphaThreshold: job.payload.alphaThreshold,
      maxInputPixels: job.payload.maxInputPixels,
      extrusionDepth: job.payload.extrusionDepth,
      bevelSize: job.payload.bevelSize,
    });
    const logoScene = buildLogoSceneDocumentFromContours(contour, {
      sceneId: `scene-${job.jobId}`,
      sourceAssetId: job.payload.imageAssetId,
    });
    sceneDoc = logoScene;
    const mesh = logoScene.meshes?.['logo-mesh'];
    triangleCount = mesh?.indices !== undefined ? mesh.indices.length / 3 : 0;
    outerLoopCount = contour.loops.filter((l) => l.kind === 'outer').length;
    holeLoopCount = contour.loops.filter((l) => l.kind === 'hole').length;
  } else if (job.payload.mode === 'product-turntable') {
    const turntable = buildProductTurntableReconstruction({
      width: decoded.width,
      height: decoded.height,
      rgba: decoded.rgba,
      alphaThreshold: job.payload.alphaThreshold,
      maxInputPixels: job.payload.maxInputPixels,
      sourceAssetId: job.payload.imageAssetId,
      sceneId: `scene-${job.jobId}`,
      ...(job.payload.depthScale === undefined ? {} : { depthScale: job.payload.depthScale }),
    });
    sceneDoc = attachTurntableCameraOrbit(turntable.scene, job.payload);
    triangleCount =
      turntable.frontFaceCount + turntable.sideFaceCount + turntable.backFaceCount;
    estimatedUnseenSurfaces = true;
    artistReviewRequired = true;
  } else {
    const humanoid = buildConsentedHumanoidRigFromRgba({
      width: decoded.width,
      height: decoded.height,
      rgba: decoded.rgba,
      alphaThreshold: job.payload.alphaThreshold,
      maxInputPixels: job.payload.maxInputPixels,
      sourceAssetId: job.payload.imageAssetId,
      sceneId: `scene-${job.jobId}`,
      consent: {
        imageConsentGranted: job.payload.imageConsentGranted,
        consentScope: 'local-offline-character-rig',
      },
      ...(job.payload.seed === undefined ? {} : { seed: job.payload.seed }),
    });
    sceneDoc = humanoid.scene;
    triangleCount = humanoid.triangleCount;
    estimatedUnseenSurfaces = true;
    artistReviewRequired = true;
  }

  await options.progress(75);
  if (options.cancelled()) throw new Error('canceled');
  if (!validateSceneDocumentV1(sceneDoc)) {
    throw new Error('Reconstructed scene failed SceneDocumentV1 validation.');
  }

  const serialized = Buffer.from(JSON.stringify(sceneDoc), 'utf8');
  const sha256 = createHash('sha256').update(serialized).digest('hex');
  const safeJobId = options.jobId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 72);
  const localRef = `scene3d-${safeJobId}-${sha256.slice(0, 16)}`;
  mkdirSync(options.derivativeDirectory, { recursive: true });
  const tempPath = join(options.derivativeDirectory, `.${localRef}.${randomUUID()}.tmp`);
  const finalPath = join(options.derivativeDirectory, `${localRef}.json`);
  try {
    writeFileSync(tempPath, serialized, { mode: 0o600 });
    if (options.cancelled()) throw new Error('canceled');
    rmSync(finalPath, { force: true });
    renameSync(tempPath, finalPath);
  } finally {
    rmSync(tempPath, { force: true });
  }

  await options.progress(100);
  return {
    kind: 'scene.reconstructFromImage',
    assetId: job.payload.imageAssetId,
    mode: job.payload.mode,
    sha256,
    bytes: serialized.byteLength,
    localRef,
    descriptor: {
      mimeType: 'application/vnd.joy.scene+json',
      width: decoded.width,
      height: decoded.height,
      triangleCount,
      ...(outerLoopCount === undefined ? {} : { outerLoopCount }),
      ...(holeLoopCount === undefined ? {} : { holeLoopCount }),
      estimatedUnseenSurfaces,
      artistReviewRequired,
    },
  };
}

/** Read and integrity-check a retained `scene.reconstructFromImage` JSON derivative. */
export function readSceneReconstructionDerivative(
  derivativeDirectory: string,
  receipt: SceneReconstructionReceipt,
): Uint8Array {
  if (!/^scene3d-[A-Za-z0-9._-]{1,110}$/.test(receipt.localRef)) {
    throw new Error('scene reconstruction derivative reference is invalid');
  }
  const filePath = join(derivativeDirectory, `${receipt.localRef}.json`);
  const stat = lstatSync(filePath, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('retained scene reconstruction derivative is not a regular file');
  }
  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fd = openSync(filePath, constants.O_RDONLY | noFollow);
  let bytes: Buffer;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
      throw new Error('retained scene reconstruction derivative changed during read');
    }
    const len = Number(opened.size);
    bytes = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const read = readSync(fd, bytes, offset, len - offset, null);
      if (read === 0) break;
      offset += read;
    }
  } finally {
    closeSync(fd);
  }
  if (
    bytes.length !== receipt.bytes ||
    createHash('sha256').update(bytes).digest('hex') !== receipt.sha256
  ) {
    throw new Error('retained scene reconstruction derivative integrity check failed');
  }
  return bytes;
}
