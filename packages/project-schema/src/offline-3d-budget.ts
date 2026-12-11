/**
 * Offline 3D 16 GB GPU/RAM/Disk Preflight & OOM Budget Guardrails (`JOY-43`).
 *
 * Pure ES2022 + dependency-free. Enforces local execution caps sized for
 * 16 GB class GPUs (e.g. NVIDIA GeForce RTX 5070 Ti 16303 MiB VRAM) and never
 * falls back to cloud models on resource exhaustion.
 */

export type Offline3dReconstructionClass =
  'primitive-scene' | 'alpha-logo' | 'product-turntable' | 'rigged-humanoid';

export type Offline3dPreflightCode =
  | 'OK'
  | 'LOCAL_BUDGET_EXCEEDED_NO_CLOUD_FALLBACK'
  | 'SETUP_REQUIRED_MISSING_LOCAL_WEIGHTS'
  | 'HUMANOID_CONSENT_REQUIRED'
  | 'INVALID_OFFLINE_3D_INPUT';

export const OFFLINE_3D_MAX_VERTICES = 100_000;
export const OFFLINE_3D_MAX_JOINTS = 128;

export const GLB_INTAKE_CEILINGS = Object.freeze({
  maxGlbBytes: 16 * 1024 * 1024,
  maxNodes: 512,
  maxHierarchyDepth: 32,
  maxPrimitivesPerMesh: 64,
  maxAggregateVertices: OFFLINE_3D_MAX_VERTICES,
  maxAggregateTriangles: 200_000,
  maxAggregatePrimitives: 256,
  maxEmbeddedImageBytes: 8 * 1024 * 1024,
  maxTotalEmbeddedImageBytes: 16 * 1024 * 1024,
  maxWorkingMemoryBytes: 512 * 1024 * 1024,
  maxSkins: 64,
  maxJointsPerSkin: 256,
  maxAnimations: 128,
  maxAnimationKeysPerTrack: 20_000,
});

export const OFFLINE_3D_16GB_PROFILE = Object.freeze({
  profileId: 'rtx-5070-ti-16gb-class',
  vramBudgetMiB: 16_384,
  safeWorkingVramMiB: 12_288,
  hostRamWorkingSetLimitMiB: 12_288,
  maxScratchDiskBytes: 2 * 1024 * 1024 * 1024,
  maxVerticesPerScene: OFFLINE_3D_MAX_VERTICES,
  maxJointsPerRig: OFFLINE_3D_MAX_JOINTS,
  maxTextureAtlasEdge: 2048,
  noCloudModelFallback: true,
  maxInputPixelsByMode: Object.freeze({
    'primitive-scene': 16_777_216,
    'alpha-logo': 16_777_216,
    'product-turntable': 8_388_608,
    'rigged-humanoid': 4_194_304,
  }),
});

export interface Offline3dBudgetPreflightInput {
  readonly mode: Offline3dReconstructionClass;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly targetVertices?: number;
  readonly targetJoints?: number;
  readonly textureAtlasEdge?: number;
  readonly maxInputPixelsOverride?: number;
  readonly availableVramMiB?: number;
  readonly availableRamMiB?: number;
  readonly availableScratchDiskBytes?: number;
  readonly imageConsentGranted?: boolean;
  readonly localWeightsAvailable?: boolean;
}

export interface Offline3dBudgetPreflightResult {
  readonly ok: boolean;
  readonly code: Offline3dPreflightCode;
  readonly mode: Offline3dReconstructionClass;
  readonly profileId: string;
  readonly cloudFallbackAttempted: false;
  readonly noCloudModelFallback: true;
  readonly estimatedVramMiB: number;
  readonly estimatedRamMiB: number;
  readonly estimatedScratchDiskBytes: number;
  readonly effectiveLimits: {
    readonly maxInputPixels: number;
    readonly maxVertices: number;
    readonly maxJoints: number;
    readonly vramLimitMiB: number;
    readonly ramLimitMiB: number;
    readonly scratchDiskLimitBytes: number;
  };
  readonly violations: readonly string[];
  readonly guidance: readonly string[];
  readonly recommendedLocalOverrides?: {
    readonly maxInputPixels: number;
    readonly gridResolution: number;
    readonly textureAtlasEdge: number;
  };
}

export class Offline3dBudgetError extends RangeError {
  readonly code: Offline3dPreflightCode;
  readonly cloudFallbackAttempted = false as const;
  readonly noCloudModelFallback = true as const;
  readonly preflight: Offline3dBudgetPreflightResult;

  constructor(message: string, preflight: Offline3dBudgetPreflightResult) {
    super(message);
    this.name = 'Offline3dBudgetError';
    this.code = preflight.code;
    this.preflight = preflight;
  }
}

function isValidPositiveInt(v: number): boolean {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

function estimateModeWorkingSet(
  mode: Offline3dReconstructionClass,
  pixels: number,
  vertices: number,
  joints: number,
  atlasEdge: number,
): { readonly vramMiB: number; readonly ramMiB: number; readonly scratchBytes: number } {
  const megaPixels = pixels / 1_000_000;
  const atlasBytes = atlasEdge * atlasEdge * 4 * (mode === 'product-turntable' ? 6 : 2);
  // Base mesh buffers: positions (3f32) + normals (3f32) + uvs (2f32) + colors (3f32) + indices (~1.5u32/v)
  const baseMeshBytes = vertices * (3 + 3 + 2 + 3 + 1.5) * 4;
  // Skinning & deformed buffers: JOINTS_0 (4u16) + WEIGHTS_0 (4f32) + deformed pos/norm (6f32) + joint/IBM matrices
  const skinningAndDeformedBytes =
    mode === 'rigged-humanoid' || joints > 0
      ? vertices * (4 * 2 + 4 * 4 + 6 * 4) + joints * 64 * 4
      : 0;
  const meshBytes = baseMeshBytes + skinningAndDeformedBytes;
  if (mode === 'primitive-scene') {
    const vramMiB = Math.ceil(24 + meshBytes / (1024 * 1024));
    const ramMiB = Math.ceil(64 + (meshBytes * 2) / (1024 * 1024));
    return { vramMiB, ramMiB, scratchBytes: Math.max(4 * 1024 * 1024, meshBytes * 4) };
  }
  if (mode === 'alpha-logo') {
    const vramMiB = Math.ceil(48 + megaPixels * 18 + (meshBytes + atlasBytes) / (1024 * 1024));
    const ramMiB = Math.ceil(96 + megaPixels * 28 + (meshBytes * 2 + atlasBytes) / (1024 * 1024));
    return {
      vramMiB,
      ramMiB,
      scratchBytes: Math.max(8 * 1024 * 1024, pixels * 8 + meshBytes * 4),
    };
  }
  if (mode === 'product-turntable') {
    const vramMiB = Math.ceil(96 + megaPixels * 48 + (meshBytes + atlasBytes) / (1024 * 1024));
    const ramMiB = Math.ceil(160 + megaPixels * 64 + (meshBytes * 3 + atlasBytes) / (1024 * 1024));
    return {
      vramMiB,
      ramMiB,
      scratchBytes: Math.max(16 * 1024 * 1024, pixels * 16 + atlasBytes * 2 + meshBytes * 4),
    };
  }
  // rigged-humanoid (most memory-intensive local pipeline: segmentation + silhouette + 16-bone rig + LBS)
  const vramMiB = Math.ceil(192 + megaPixels * 96 + (meshBytes * 2 + atlasBytes) / (1024 * 1024));
  const ramMiB = Math.ceil(256 + megaPixels * 128 + (meshBytes * 4 + atlasBytes) / (1024 * 1024));
  return {
    vramMiB,
    ramMiB,
    scratchBytes: Math.max(32 * 1024 * 1024, pixels * 24 + atlasBytes * 3 + meshBytes * 6),
  };
}

/**
 * Evaluate whether an offline 3D job fits inside 16 GB RTX 5070 Ti class VRAM,
 * host RAM, scratch disk, and geometry caps without any cloud model fallback.
 */
export function evaluateOffline3dBudgetPreflight(
  input: Offline3dBudgetPreflightInput,
): Offline3dBudgetPreflightResult {
  const modeMaxPixels =
    input.maxInputPixelsOverride !== undefined
      ? Math.min(
          input.maxInputPixelsOverride,
          OFFLINE_3D_16GB_PROFILE.maxInputPixelsByMode[input.mode],
        )
      : OFFLINE_3D_16GB_PROFILE.maxInputPixelsByMode[input.mode];

  const vramLimitMiB =
    input.availableVramMiB !== undefined &&
    Number.isFinite(input.availableVramMiB) &&
    input.availableVramMiB >= 0
      ? Math.min(OFFLINE_3D_16GB_PROFILE.safeWorkingVramMiB, input.availableVramMiB)
      : OFFLINE_3D_16GB_PROFILE.safeWorkingVramMiB;
  const ramLimitMiB =
    input.availableRamMiB !== undefined &&
    Number.isFinite(input.availableRamMiB) &&
    input.availableRamMiB >= 0
      ? Math.min(OFFLINE_3D_16GB_PROFILE.hostRamWorkingSetLimitMiB, input.availableRamMiB)
      : OFFLINE_3D_16GB_PROFILE.hostRamWorkingSetLimitMiB;
  const scratchDiskLimitBytes =
    input.availableScratchDiskBytes !== undefined &&
    Number.isFinite(input.availableScratchDiskBytes) &&
    input.availableScratchDiskBytes >= 0
      ? Math.min(OFFLINE_3D_16GB_PROFILE.maxScratchDiskBytes, input.availableScratchDiskBytes)
      : OFFLINE_3D_16GB_PROFILE.maxScratchDiskBytes;

  const effectiveLimits = {
    maxInputPixels: modeMaxPixels,
    maxVertices: OFFLINE_3D_16GB_PROFILE.maxVerticesPerScene,
    maxJoints: OFFLINE_3D_16GB_PROFILE.maxJointsPerRig,
    vramLimitMiB,
    ramLimitMiB,
    scratchDiskLimitBytes,
  };

  if (!isValidPositiveInt(input.inputWidth) || !isValidPositiveInt(input.inputHeight)) {
    return {
      ok: false,
      code: 'INVALID_OFFLINE_3D_INPUT',
      mode: input.mode,
      profileId: OFFLINE_3D_16GB_PROFILE.profileId,
      cloudFallbackAttempted: false,
      noCloudModelFallback: true,
      estimatedVramMiB: 0,
      estimatedRamMiB: 0,
      estimatedScratchDiskBytes: 0,
      effectiveLimits,
      violations: ['inputWidth and inputHeight must be positive safe integers.'],
      guidance: ['Provide valid positive pixel dimensions for local offline 3D processing.'],
    };
  }

  const targetVertices = input.targetVertices ?? (input.mode === 'rigged-humanoid' ? 1200 : 800);
  const targetJoints = input.targetJoints ?? (input.mode === 'rigged-humanoid' ? 16 : 0);
  const atlasEdge = input.textureAtlasEdge ?? 128;

  if (
    !Number.isSafeInteger(targetVertices) ||
    targetVertices < 0 ||
    !Number.isSafeInteger(targetJoints) ||
    targetJoints < 0 ||
    !isValidPositiveInt(atlasEdge)
  ) {
    return {
      ok: false,
      code: 'INVALID_OFFLINE_3D_INPUT',
      mode: input.mode,
      profileId: OFFLINE_3D_16GB_PROFILE.profileId,
      cloudFallbackAttempted: false,
      noCloudModelFallback: true,
      estimatedVramMiB: 0,
      estimatedRamMiB: 0,
      estimatedScratchDiskBytes: 0,
      effectiveLimits,
      violations: ['targetVertices, targetJoints, or textureAtlasEdge is invalid.'],
      guidance: ['Provide valid non-negative integer geometry and atlas limits.'],
    };
  }

  const totalPixels = input.inputWidth * input.inputHeight;
  const est = estimateModeWorkingSet(
    input.mode,
    totalPixels,
    targetVertices,
    targetJoints,
    atlasEdge,
  );

  if (input.localWeightsAvailable === false) {
    return {
      ok: false,
      code: 'SETUP_REQUIRED_MISSING_LOCAL_WEIGHTS',
      mode: input.mode,
      profileId: OFFLINE_3D_16GB_PROFILE.profileId,
      cloudFallbackAttempted: false,
      noCloudModelFallback: true,
      estimatedVramMiB: est.vramMiB,
      estimatedRamMiB: est.ramMiB,
      estimatedScratchDiskBytes: est.scratchBytes,
      effectiveLimits,
      violations: ['Required local offline weights/checkpoint manifest is missing or incomplete.'],
      guidance: [
        'Provision the licensed local 3D model weights directory before running reconstruction.',
        'Cloud model fallback is permanently disabled (noCloudModelFallback: true).',
      ],
    };
  }

  if (input.mode === 'rigged-humanoid' && input.imageConsentGranted !== true) {
    return {
      ok: false,
      code: 'HUMANOID_CONSENT_REQUIRED',
      mode: input.mode,
      profileId: OFFLINE_3D_16GB_PROFILE.profileId,
      cloudFallbackAttempted: false,
      noCloudModelFallback: true,
      estimatedVramMiB: est.vramMiB,
      estimatedRamMiB: est.ramMiB,
      estimatedScratchDiskBytes: est.scratchBytes,
      effectiveLimits,
      violations: [
        'Explicit user/artist image consent (imageConsentGranted: true) is required for single-PNG humanoid rigging.',
      ],
      guidance: [
        'Confirm artist/subject image consent locally before generating an editable humanoid rig.',
      ],
    };
  }

  const violations: string[] = [];
  if (totalPixels > modeMaxPixels) {
    violations.push(`Input pixel count ${totalPixels} exceeds mode cap ${modeMaxPixels}.`);
  }
  if (targetVertices > OFFLINE_3D_16GB_PROFILE.maxVerticesPerScene) {
    violations.push(
      `Requested vertex count ${targetVertices} exceeds scene cap ${OFFLINE_3D_16GB_PROFILE.maxVerticesPerScene}.`,
    );
  }
  if (targetJoints > OFFLINE_3D_16GB_PROFILE.maxJointsPerRig) {
    violations.push(
      `Requested joint count ${targetJoints} exceeds biped cap ${OFFLINE_3D_16GB_PROFILE.maxJointsPerRig}.`,
    );
  }
  if (atlasEdge > OFFLINE_3D_16GB_PROFILE.maxTextureAtlasEdge) {
    violations.push(
      `Texture atlas edge ${atlasEdge}px exceeds cap ${OFFLINE_3D_16GB_PROFILE.maxTextureAtlasEdge}px.`,
    );
  }
  if (est.vramMiB > vramLimitMiB) {
    violations.push(
      `Estimated VRAM ${est.vramMiB} MiB exceeds 16 GB class working limit ${vramLimitMiB} MiB.`,
    );
  }
  if (est.ramMiB > ramLimitMiB) {
    violations.push(
      `Estimated host RAM ${est.ramMiB} MiB exceeds working limit ${ramLimitMiB} MiB.`,
    );
  }
  if (est.scratchBytes > scratchDiskLimitBytes) {
    violations.push(
      `Estimated scratch disk ${est.scratchBytes} bytes exceeds limit ${scratchDiskLimitBytes} bytes.`,
    );
  }

  if (violations.length > 0) {
    return {
      ok: false,
      code: 'LOCAL_BUDGET_EXCEEDED_NO_CLOUD_FALLBACK',
      mode: input.mode,
      profileId: OFFLINE_3D_16GB_PROFILE.profileId,
      cloudFallbackAttempted: false,
      noCloudModelFallback: true,
      estimatedVramMiB: est.vramMiB,
      estimatedRamMiB: est.ramMiB,
      estimatedScratchDiskBytes: est.scratchBytes,
      effectiveLimits,
      violations,
      guidance: [
        'Downscale the source PNG locally (recommended <= 1024x1024 or 512x512 for rigged humanoids).',
        'Reduce mesh grid resolution or texture atlas edge (e.g. 256px) to stay inside the 16 GB RTX 5070 Ti class budget.',
        'Free GPU/host memory or scratch disk locally; cloud model fallback is disabled (noCloudModelFallback: true).',
      ],
      recommendedLocalOverrides: {
        maxInputPixels: Math.min(modeMaxPixels, 1_048_576),
        gridResolution: input.mode === 'rigged-humanoid' ? 16 : 20,
        textureAtlasEdge: Math.min(atlasEdge, 256),
      },
    };
  }

  return {
    ok: true,
    code: 'OK',
    mode: input.mode,
    profileId: OFFLINE_3D_16GB_PROFILE.profileId,
    cloudFallbackAttempted: false,
    noCloudModelFallback: true,
    estimatedVramMiB: est.vramMiB,
    estimatedRamMiB: est.ramMiB,
    estimatedScratchDiskBytes: est.scratchBytes,
    effectiveLimits,
    violations: [],
    guidance: [],
  };
}

/** Assert 16 GB offline 3D preflight passes, throwing Offline3dBudgetError without cloud fallback. */
export function assertOffline3dBudgetPreflight(
  input: Offline3dBudgetPreflightInput,
): Offline3dBudgetPreflightResult {
  const result = evaluateOffline3dBudgetPreflight(input);
  if (!result.ok) {
    throw new Offline3dBudgetError(
      `${result.code}: ${result.violations.join(' ')} (cloudFallbackAttempted: false)`,
      result,
    );
  }
  return result;
}
