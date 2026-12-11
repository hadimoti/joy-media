/**
 * Local vision/matte model catalog, provenance metadata, recoverable
 * per-feature status summarization, and opt-in download gating (`OF-063`).
 *
 * Guarantees zero silent network downloads and zero background paid generation.
 */

export type VisionFeatureId =
  | 'mask.image'
  | 'mask.video'
  | 'portrait.matte'
  | 'track.points'
  | 'track.planar';

export type VisionModelVerificationState =
  | 'ready'
  | 'missing'
  | 'digest-mismatch'
  | 'revoked'
  | 'symlink-rejected'
  | 'unreadable';

export type VisionFeatureHealthState = 'ready' | 'missing' | 'digest-mismatch' | 'revoked';

export interface VisionModelCatalogEntry {
  readonly modelId: string;
  readonly displayName: string;
  readonly version: string;
  readonly relativePath: string;
  /** Pinned SHA-256 hex digest when verified local/release weights are provisioned. */
  readonly expectedSha256?: string;
  readonly expectedBytes?: number;
  /** False for unprovisioned optional slots until the user supplies verified local weights. */
  readonly provisioned?: boolean;
  readonly sourceUrl: string;
  readonly license: string;
  readonly commercialAllowed: boolean;
  readonly features: readonly VisionFeatureId[];
  readonly optionalDownload: boolean;
  readonly revoked?: boolean;
  readonly revocationReason?: string;
}

export interface VerifiedVisionModelRecord {
  readonly modelId: string;
  readonly displayName: string;
  readonly version: string;
  readonly state: VisionModelVerificationState;
  readonly expectedSha256?: string;
  readonly observedSha256?: string;
  readonly expectedBytes?: number;
  readonly observedBytes?: number;
  readonly provisioned: boolean;
  readonly sourceUrl: string;
  readonly license: string;
  readonly commercialAllowed: boolean;
  readonly features: readonly VisionFeatureId[];
  readonly revoked: boolean;
  readonly revocationReason?: string;
  readonly diagnosticCode?: string;
  readonly recoveryAction: string;
}

export interface VisionFeatureStatus {
  readonly feature: VisionFeatureId;
  readonly state: VisionFeatureHealthState;
  readonly modelId: string;
  readonly recoverable: boolean;
  readonly recoveryAction: string;
  readonly license: string;
  readonly sourceUrl: string;
  readonly autoDownloadAllowed: false;
  readonly paidGenerationAllowed: false;
}

export interface OptionalModelDownloadDecision {
  readonly allowed: boolean;
  readonly modelId: string;
  readonly reason:
    | 'user-approved-optional-download'
    | 'explicit-user-consent-required'
    | 'model-revoked'
    | 'model-not-optional';
  readonly backgroundPaidGeneration: false;
  readonly requiresSha256Verification: true;
}

export const DEFAULT_VISION_MODEL_CATALOG: readonly VisionModelCatalogEntry[] = Object.freeze([
  {
    modelId: 'birefnet',
    displayName: 'BiRefNet · fine edges',
    version: 'local-onnx-1.0',
    relativePath: 'birefnet/BiRefNet-portrait-epoch_150.onnx',
    provisioned: false,
    sourceUrl: 'https://huggingface.co/ZhengPeng7/BiRefNet',
    license: 'MIT',
    commercialAllowed: true,
    features: ['mask.image', 'portrait.matte'],
    optionalDownload: true,
  },
  {
    modelId: 'sam2-grounded',
    displayName: 'SAM 2.1 + Grounding DINO',
    version: '2.1-local',
    relativePath: 'sam2/sam2.1_hiera_base_plus.safetensors',
    provisioned: false,
    sourceUrl: 'https://github.com/facebookresearch/sam2',
    license: 'Apache-2.0',
    commercialAllowed: true,
    features: ['mask.image', 'mask.video', 'track.points', 'track.planar'],
    optionalDownload: true,
  },
  {
    modelId: 'sam3',
    displayName: 'SAM 3.1 · prompt + tracking',
    version: '3.1-external',
    relativePath: 'sam3/sam3_prompt_tracker.safetensors',
    provisioned: false,
    sourceUrl: 'local-external-runner',
    license: 'External / user-provided',
    commercialAllowed: false,
    features: ['mask.image', 'mask.video', 'track.points'],
    optionalDownload: false,
  },
]);

export function recoveryActionForModelState(
  state: VisionModelVerificationState,
  modelName: string,
): string {
  switch (state) {
    case 'ready':
      return `${modelName} verified locally.`;
    case 'missing':
      return `Install or locate ${modelName} locally (no automatic download).`;
    case 'digest-mismatch':
      return `Re-verify or replace ${modelName}; SHA-256 digest mismatch.`;
    case 'revoked':
      return `Remove revoked ${modelName} weights and select an approved local model.`;
    case 'symlink-rejected':
      return `Replace symlinked ${modelName} asset with a verified regular file.`;
    case 'unreadable':
      return `Check local file permissions for ${modelName}.`;
  }
}

function mapModelStateToFeatureHealth(
  state: VisionModelVerificationState,
): VisionFeatureHealthState {
  switch (state) {
    case 'ready':
      return 'ready';
    case 'revoked':
      return 'revoked';
    case 'digest-mismatch':
    case 'symlink-rejected':
    case 'unreadable':
      return 'digest-mismatch';
    case 'missing':
      return 'missing';
  }
}

/**
 * Derives recoverable per-feature status (`ready` / `missing` /
 * `digest-mismatch` / `revoked`) from verified model inventory records.
 */
export function summarizeVisionFeatureStatuses(
  records: readonly VerifiedVisionModelRecord[],
  features: readonly VisionFeatureId[] = [
    'mask.image',
    'mask.video',
    'portrait.matte',
    'track.points',
    'track.planar',
  ],
): readonly VisionFeatureStatus[] {
  return features.map((feature) => {
    const candidates = records.filter((record) => record.features.includes(feature));
    const ready = candidates.find((record) => record.state === 'ready');
    if (ready !== undefined) {
      return {
        feature,
        state: 'ready',
        modelId: ready.modelId,
        recoverable: true,
        recoveryAction: ready.recoveryAction,
        license: ready.license,
        sourceUrl: ready.sourceUrl,
        autoDownloadAllowed: false,
        paidGenerationAllowed: false,
      };
    }

    const digestBad = candidates.find(
      (record) =>
        record.state === 'digest-mismatch' ||
        record.state === 'symlink-rejected' ||
        record.state === 'unreadable',
    );
    const revoked = candidates.find((record) => record.state === 'revoked');
    const missing = candidates.find((record) => record.state === 'missing');
    const chosen = digestBad ?? missing ?? revoked ?? candidates[0];

    if (chosen === undefined) {
      return {
        feature,
        state: 'missing',
        modelId: 'unconfigured',
        recoverable: true,
        recoveryAction: `Configure a local model for ${feature} (no automatic download).`,
        license: 'unknown',
        sourceUrl: 'local-only',
        autoDownloadAllowed: false,
        paidGenerationAllowed: false,
      };
    }

    return {
      feature,
      state: mapModelStateToFeatureHealth(chosen.state),
      modelId: chosen.modelId,
      recoverable: true,
      recoveryAction: chosen.recoveryAction,
      license: chosen.license,
      sourceUrl: chosen.sourceUrl,
      autoDownloadAllowed: false,
      paidGenerationAllowed: false,
    };
  });
}

/**
 * Gates optional model downloads: never runs silently in the background, never
 * triggers paid generation, and refuses revoked or unconsented entries.
 */
export function evaluateOptionalModelDownload(
  entry: VisionModelCatalogEntry,
  options: { readonly userRequested: boolean; readonly consentConfirmed: boolean },
): OptionalModelDownloadDecision {
  if (entry.revoked === true) {
    return {
      allowed: false,
      modelId: entry.modelId,
      reason: 'model-revoked',
      backgroundPaidGeneration: false,
      requiresSha256Verification: true,
    };
  }
  if (!entry.optionalDownload) {
    return {
      allowed: false,
      modelId: entry.modelId,
      reason: 'model-not-optional',
      backgroundPaidGeneration: false,
      requiresSha256Verification: true,
    };
  }
  if (!options.userRequested || !options.consentConfirmed) {
    return {
      allowed: false,
      modelId: entry.modelId,
      reason: 'explicit-user-consent-required',
      backgroundPaidGeneration: false,
      requiresSha256Verification: true,
    };
  }
  return {
    allowed: true,
    modelId: entry.modelId,
    reason: 'user-approved-optional-download',
    backgroundPaidGeneration: false,
    requiresSha256Verification: true,
  };
}
