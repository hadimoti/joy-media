import { WORKER_PROTOCOL_VERSION, WorkerProtocolError } from './protocol.js';

export type SceneReconstructionMode = 'alpha-logo' | 'product-turntable' | 'rigged-humanoid';

export interface SceneReconstructionAlphaLogoPayload {
  readonly schemaVersion: 1;
  readonly imageAssetId: string;
  readonly mode: 'alpha-logo';
  /** Pixels with alpha at least this value belong to the foreground. */
  readonly alphaThreshold: number;
  /** Scene units, with the image's longest edge normalized to one unit. */
  readonly extrusionDepth: number;
  readonly bevelSize: number;
  /** Maximum decoded source pixels; the runner must enforce this before allocation. */
  readonly maxInputPixels: number;
  readonly bevelSegments?: number;
  readonly seed?: number;
}

export interface SceneReconstructionProductTurntablePayload {
  readonly schemaVersion: 1;
  readonly imageAssetId: string;
  readonly mode: 'product-turntable';
  /** Pixels with alpha at least this value belong to the foreground. */
  readonly alphaThreshold: number;
  /** Maximum decoded source pixels; the runner must enforce this before allocation. */
  readonly maxInputPixels: number;
  readonly depthScale?: number;
  readonly turntableFrames?: number;
  readonly turntableDurationSec?: number;
  readonly cameraElevationDeg?: number;
  readonly seed?: number;
}

export interface SceneReconstructionRiggedHumanoidPayload {
  readonly schemaVersion: 1;
  readonly imageAssetId: string;
  readonly mode: 'rigged-humanoid';
  /** Pixels with alpha at least this value belong to the character foreground. */
  readonly alphaThreshold: number;
  /** Maximum decoded source pixels; enforced against 16 GB budget preflight before allocation. */
  readonly maxInputPixels: number;
  /** Explicit local consent required before offline humanoid rigging. */
  readonly imageConsentGranted: true;
  readonly seed?: number;
}

export type SceneReconstructionPayload =
  | SceneReconstructionAlphaLogoPayload
  | SceneReconstructionProductTurntablePayload
  | SceneReconstructionRiggedHumanoidPayload;

/** Local-only bounded image-to-3D reconstruction job contract (`SCENE-03`). */
export interface SceneReconstructionJob {
  readonly protocolVersion: typeof WORKER_PROTOCOL_VERSION;
  readonly jobId: string;
  readonly type: 'scene.reconstructFromImage';
  readonly payload: SceneReconstructionPayload;
  readonly requirements: {
    readonly capabilities: readonly ['scene.reconstructFromImage'];
    readonly privacy: 'local-only';
  };
  readonly idempotencyKey: string;
  readonly maxAttempts: number;
}

const MAX_RECONSTRUCTION_PIXELS = 16_777_216;
const MAX_SEED = 2_147_483_647;

function objectWithAllowedKeys(
  value: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const allowed = new Set<string>([...requiredKeys, ...optionalKeys]);
  return (
    requiredKeys.every((key) => Object.hasOwn(value, key)) && keys.every((key) => allowed.has(key))
  );
}

function opaqueId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) &&
    value !== '.' &&
    value !== '..'
  );
}

function isSeedInt(value: unknown): boolean {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SEED
  );
}

/** Parse untrusted envelopes strictly; no paths, URLs, bytes, or remote options are accepted. */
export function parseSceneReconstructionJob(value: unknown): SceneReconstructionJob {
  const invalid = (): never => {
    throw new WorkerProtocolError('WORKER_JOB_INVALID', 'invalid scene reconstruction job');
  };
  if (
    !objectWithAllowedKeys(value, [
      'protocolVersion',
      'jobId',
      'type',
      'payload',
      'requirements',
      'idempotencyKey',
      'maxAttempts',
    ])
  )
    return invalid();
  const { payload, requirements } = value;
  if (
    payload === null ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    !objectWithAllowedKeys(requirements, ['capabilities', 'privacy'])
  )
    return invalid();
  const rawPayload = payload as Record<string, unknown>;
  if (
    value.protocolVersion !== WORKER_PROTOCOL_VERSION ||
    value.type !== 'scene.reconstructFromImage' ||
    !opaqueId(value.jobId) ||
    !opaqueId(value.idempotencyKey) ||
    requirements.privacy !== 'local-only' ||
    !Array.isArray(requirements.capabilities) ||
    requirements.capabilities.length !== 1 ||
    requirements.capabilities[0] !== 'scene.reconstructFromImage' ||
    typeof value.maxAttempts !== 'number' ||
    !Number.isSafeInteger(value.maxAttempts) ||
    value.maxAttempts < 1 ||
    value.maxAttempts > 3
  )
    return invalid();

  const mode = rawPayload.mode;
  if (mode === 'alpha-logo') {
    if (
      !objectWithAllowedKeys(
        rawPayload,
        [
          'schemaVersion',
          'imageAssetId',
          'mode',
          'alphaThreshold',
          'extrusionDepth',
          'bevelSize',
          'maxInputPixels',
        ],
        ['bevelSegments', 'seed'],
      )
    )
      return invalid();
    const {
      schemaVersion,
      imageAssetId,
      alphaThreshold,
      extrusionDepth,
      bevelSize,
      maxInputPixels,
      bevelSegments,
      seed,
    } = rawPayload;
    if (
      schemaVersion !== 1 ||
      !opaqueId(imageAssetId) ||
      typeof alphaThreshold !== 'number' ||
      !Number.isInteger(alphaThreshold) ||
      alphaThreshold < 1 ||
      alphaThreshold > 255 ||
      typeof extrusionDepth !== 'number' ||
      !Number.isFinite(extrusionDepth) ||
      extrusionDepth <= 0 ||
      extrusionDepth > 4 ||
      typeof bevelSize !== 'number' ||
      !Number.isFinite(bevelSize) ||
      bevelSize < 0 ||
      bevelSize > extrusionDepth / 2 ||
      typeof maxInputPixels !== 'number' ||
      !Number.isSafeInteger(maxInputPixels) ||
      maxInputPixels < 1 ||
      maxInputPixels > MAX_RECONSTRUCTION_PIXELS ||
      (bevelSegments !== undefined &&
        (typeof bevelSegments !== 'number' ||
          !Number.isSafeInteger(bevelSegments) ||
          bevelSegments < 1 ||
          bevelSegments > 4)) ||
      (seed !== undefined && !isSeedInt(seed))
    )
      return invalid();
    return value as unknown as SceneReconstructionJob;
  }

  if (mode === 'product-turntable') {
    if (
      !objectWithAllowedKeys(
        rawPayload,
        ['schemaVersion', 'imageAssetId', 'mode', 'alphaThreshold', 'maxInputPixels'],
        ['depthScale', 'turntableFrames', 'turntableDurationSec', 'cameraElevationDeg', 'seed'],
      )
    )
      return invalid();
    const {
      schemaVersion,
      imageAssetId,
      alphaThreshold,
      maxInputPixels,
      depthScale,
      turntableFrames,
      turntableDurationSec,
      cameraElevationDeg,
      seed,
    } = rawPayload;
    if (
      schemaVersion !== 1 ||
      !opaqueId(imageAssetId) ||
      typeof alphaThreshold !== 'number' ||
      !Number.isInteger(alphaThreshold) ||
      alphaThreshold < 1 ||
      alphaThreshold > 255 ||
      typeof maxInputPixels !== 'number' ||
      !Number.isSafeInteger(maxInputPixels) ||
      maxInputPixels < 1 ||
      maxInputPixels > MAX_RECONSTRUCTION_PIXELS ||
      (depthScale !== undefined &&
        (typeof depthScale !== 'number' ||
          !Number.isFinite(depthScale) ||
          depthScale <= 0.05 ||
          depthScale > 2)) ||
      (turntableFrames !== undefined &&
        (typeof turntableFrames !== 'number' ||
          !Number.isSafeInteger(turntableFrames) ||
          turntableFrames < 4 ||
          turntableFrames > 240)) ||
      (turntableDurationSec !== undefined &&
        (typeof turntableDurationSec !== 'number' ||
          !Number.isFinite(turntableDurationSec) ||
          turntableDurationSec <= 0.1 ||
          turntableDurationSec > 60)) ||
      (cameraElevationDeg !== undefined &&
        (typeof cameraElevationDeg !== 'number' ||
          !Number.isFinite(cameraElevationDeg) ||
          cameraElevationDeg < -60 ||
          cameraElevationDeg > 60)) ||
      (seed !== undefined && !isSeedInt(seed))
    )
      return invalid();
    return value as unknown as SceneReconstructionJob;
  }

  if (mode === 'rigged-humanoid') {
    if (
      !objectWithAllowedKeys(
        rawPayload,
        [
          'schemaVersion',
          'imageAssetId',
          'mode',
          'alphaThreshold',
          'maxInputPixels',
          'imageConsentGranted',
        ],
        ['seed'],
      )
    )
      return invalid();
    const {
      schemaVersion,
      imageAssetId,
      alphaThreshold,
      maxInputPixels,
      imageConsentGranted,
      seed,
    } = rawPayload;
    if (
      schemaVersion !== 1 ||
      !opaqueId(imageAssetId) ||
      typeof alphaThreshold !== 'number' ||
      !Number.isInteger(alphaThreshold) ||
      alphaThreshold < 1 ||
      alphaThreshold > 255 ||
      typeof maxInputPixels !== 'number' ||
      !Number.isSafeInteger(maxInputPixels) ||
      maxInputPixels < 1 ||
      maxInputPixels > 4_194_304 ||
      imageConsentGranted !== true ||
      (seed !== undefined && !isSeedInt(seed))
    )
      return invalid();
    return value as unknown as SceneReconstructionJob;
  }

  return invalid();
}
