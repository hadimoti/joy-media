import type { ExportPresetId, Rational } from '@joy-media/project-schema';
import type {
  ExportAudioNormalizationPolicy,
  ExportCodecCapabilities,
  ExportDeliveryCodec,
  ExportDeliveryFrameRateChoice,
  ExportTargetKind,
  FrozenExportApproval,
} from './export-draft.js';
import { canVerifyDeliveryCodec, exportRequestedFrameRate } from './export-job-request.js';
import {
  EXPORT_PRESETS,
  EXPORT_PRESET_MENU_IDS,
  resolveExportSettings,
  type CanvasSize,
  type ExportAudioSettings,
} from './export-presets.js';

/**
 * Authoritative end-to-end qualified delivery capability contract (`7B.1-03`).
 * Any wireframe option absent here (JPEG stills, alternate LUFS targets like -14 LUFS,
 * unimplemented quality tiers) is excluded from UI controls and rejected pre-schedule.
 */
export const QUALIFIED_EXPORT_CAPABILITIES = Object.freeze({
  targets: Object.freeze(['mp4', 'still-png'] as const satisfies readonly ExportTargetKind[]),
  videoCodecs: Object.freeze([
    'h264',
    'hevc',
    'vp9',
  ] as const satisfies readonly ExportDeliveryCodec[]),
  frameRateChoices: Object.freeze([
    'preset',
    'project',
    'ntsc',
  ] as const satisfies readonly ExportDeliveryFrameRateChoice[]),
  audioNormalizationPolicies: Object.freeze([
    'off',
    'ebu-r128',
  ] as const satisfies readonly ExportAudioNormalizationPolicy[]),
  ebuR128TargetLufs: -23 as const,
  /** Explicitly false until implemented across UI, worker, encoder, and decoded verifier. */
  supportsJpegStill: false as const,
  supportsAlternateLufsTargets: false as const,
  supportsQualityTiers: false as const,
});

export interface QualifiedExportOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly disabled: boolean;
  readonly disabledReason?: string;
}

export interface QualifiedFrameRateOption extends QualifiedExportOption<ExportDeliveryFrameRateChoice> {
  readonly deliveryFps: number | undefined;
  readonly overridesSequenceFps: boolean;
}

export interface PresetDeliveryFieldsOnly {
  readonly presetId: ExportPresetId;
  readonly label: string;
  readonly presetFrameRate: number;
  readonly videoBitrate: number;
  readonly audio: ExportAudioSettings;
  /** Always matches the untouched project canvas — presets in ExportDialog never reframe. */
  readonly preservedCanvas: CanvasSize;
}

export type QualifiedDeliveryCheckResult =
  { readonly ok: true } | { readonly ok: false; readonly code: string; readonly reason: string };

/** Checks whether an arbitrary string is a qualified export target (`mp4` or `still-png`). */
export function isQualifiedExportTarget(value: string): value is ExportTargetKind {
  return (QUALIFIED_EXPORT_CAPABILITIES.targets as readonly string[]).includes(value);
}

/** Checks whether an arbitrary string is a qualified audio normalization policy (`off` or `ebu-r128`). */
export function isQualifiedAudioNormalization(
  value: string,
): value is ExportAudioNormalizationPolicy {
  return (QUALIFIED_EXPORT_CAPABILITIES.audioNormalizationPolicies as readonly string[]).includes(
    value,
  );
}

/**
 * Preflights hardware/software codec verification capability for the given dimensions.
 * Fails closed (`false`) if capability probing throws.
 */
export async function probeExportCodecCapabilities(
  width: number,
  height: number,
  probeFn: (
    codec: 'hevc' | 'vp9',
    width: number,
    height: number,
  ) => Promise<boolean> = canVerifyDeliveryCodec,
): Promise<ExportCodecCapabilities> {
  const [hevc, vp9] = await Promise.all([
    probeFn('hevc', width, height).catch(() => false),
    probeFn('vp9', width, height).catch(() => false),
  ]);
  return Object.freeze({
    codecVerifierAvailable: Object.freeze({
      hevc: hevc === true,
      vp9: vp9 === true,
    }),
  });
}

/** Builds qualified codec options connected to the device/worker verifier contract. */
export function buildQualifiedCodecOptions(
  capabilities: ExportCodecCapabilities,
  canvas: CanvasSize,
): readonly QualifiedExportOption<ExportDeliveryCodec>[] {
  const hevcOk = capabilities.codecVerifierAvailable.hevc === true;
  const vp9Ok = capabilities.codecVerifierAvailable.vp9 === true;
  return Object.freeze([
    Object.freeze({
      value: 'h264' as const,
      label: 'H.264 MP4',
      disabled: false,
    }),
    Object.freeze({
      value: 'hevc' as const,
      label: hevcOk ? 'HEVC MP4' : 'HEVC MP4 (Unavailable)',
      disabled: !hevcOk,
      ...(hevcOk
        ? {}
        : {
            disabledReason: `HEVC cannot be verified on this device at ${canvas.width}×${canvas.height}.`,
          }),
    }),
    Object.freeze({
      value: 'vp9' as const,
      label: vp9Ok ? 'VP9 MP4' : 'VP9 MP4 (Unavailable)',
      disabled: !vp9Ok,
      ...(vp9Ok
        ? {}
        : {
            disabledReason: `VP9 cannot be verified on this device at ${canvas.width}×${canvas.height}.`,
          }),
    }),
  ]);
}

function formatFps(fps: number): string {
  return Number.isInteger(fps) ? String(fps) : fps.toFixed(2);
}

/**
 * Builds qualified delivery FPS options, keeping delivery override explicitly distinct
 * from the sequence frame rate.
 */
export function buildQualifiedFrameRateOptions(
  presetId: ExportPresetId,
  sequenceFrameRate: Rational | undefined,
): readonly QualifiedFrameRateOption[] {
  const presetFps = EXPORT_PRESETS[presetId].frameRate;
  const sequenceValid =
    sequenceFrameRate !== undefined &&
    Number.isFinite(sequenceFrameRate.num / sequenceFrameRate.den) &&
    sequenceFrameRate.num > 0 &&
    sequenceFrameRate.den > 0;
  const sequenceFps = sequenceValid ? sequenceFrameRate.num / sequenceFrameRate.den : undefined;
  const ntscFps = 30000 / 1001;

  return Object.freeze([
    Object.freeze({
      value: 'project' as const,
      label:
        sequenceFps === undefined
          ? 'Sequence FPS (Unavailable)'
          : `Sequence (${formatFps(sequenceFps)} fps)`,
      disabled: !sequenceValid,
      ...(sequenceValid ? {} : { disabledReason: 'The sequence frame rate is unavailable.' }),
      deliveryFps: sequenceFps,
      overridesSequenceFps: false,
    }),
    Object.freeze({
      value: 'preset' as const,
      label: `Preset (${formatFps(presetFps)} fps)`,
      disabled: false,
      deliveryFps: presetFps,
      overridesSequenceFps: sequenceFps !== undefined && Math.abs(presetFps - sequenceFps) > 1e-6,
    }),
    Object.freeze({
      value: 'ntsc' as const,
      label: '29.97 fps (30000/1001)',
      disabled: false,
      deliveryFps: ntscFps,
      overridesSequenceFps: sequenceFps !== undefined && Math.abs(ntscFps - sequenceFps) > 1e-6,
    }),
  ]);
}

/** Builds qualified preset delivery options (delivery bitrate/FPS/audio only; never reframes). */
export function buildQualifiedPresetOptions(): readonly QualifiedExportOption<ExportPresetId>[] {
  return Object.freeze(
    EXPORT_PRESET_MENU_IDS.map((id) =>
      Object.freeze({
        value: id,
        label: EXPORT_PRESETS[id].label,
        disabled: false,
      }),
    ),
  );
}

/**
 * Resolves ONLY delivery fields for a preset selection against the untouched project canvas.
 * Never returns canvas mutations and never alters any previously approved retry snapshot.
 */
export function resolvePresetDeliveryFieldsOnly(
  presetId: ExportPresetId,
  canvas: CanvasSize,
): PresetDeliveryFieldsOnly {
  const settings = resolveExportSettings(presetId, canvas);
  return Object.freeze({
    presetId,
    label: EXPORT_PRESETS[presetId].label,
    presetFrameRate: settings.frameRate,
    videoBitrate: settings.videoBitrate,
    audio: Object.freeze({ ...settings.audio }),
    preservedCanvas: Object.freeze({ width: canvas.width, height: canvas.height }),
  });
}

/**
 * Pre-schedule qualification gate: fails BEFORE scheduling any worker/render job
 * if an unavailable codec, unqualified target (e.g. JPEG), alternate LUFS target,
 * or unimplemented quality tier is requested.
 */
export function assertQualifiedDeliveryOptions(input: {
  readonly targetKind: string;
  readonly videoCodec?: string;
  readonly frameRateChoice?: ExportDeliveryFrameRateChoice;
  readonly sequenceFrameRate?: Rational;
  readonly audioNormalization?: string;
  readonly qualityTier?: string;
  readonly canvas: CanvasSize;
  readonly capabilities: ExportCodecCapabilities;
}): QualifiedDeliveryCheckResult {
  if (!isQualifiedExportTarget(input.targetKind)) {
    return {
      ok: false,
      code: 'unqualified-target',
      reason: `Export target "${input.targetKind}" is not qualified end-to-end. Supported targets: MP4 and Still PNG.`,
    };
  }
  if (input.qualityTier !== undefined) {
    return {
      ok: false,
      code: 'unqualified-quality-tier',
      reason: 'Custom delivery quality tiers are not yet qualified end-to-end.',
    };
  }
  if (input.targetKind === 'still-png') {
    return { ok: true };
  }

  const codec = input.videoCodec ?? 'h264';
  if (codec !== 'h264' && codec !== 'hevc' && codec !== 'vp9') {
    return {
      ok: false,
      code: 'unsupported-codec',
      reason: `Video codec "${codec}" is not supported.`,
    };
  }
  if (codec !== 'h264' && input.capabilities.codecVerifierAvailable[codec] !== true) {
    return {
      ok: false,
      code: 'unavailable-codec',
      reason: `${codec.toUpperCase()} is unavailable or unverified on this device at ${input.canvas.width}×${input.canvas.height}.`,
    };
  }

  const normalization = input.audioNormalization ?? 'off';
  if (!isQualifiedAudioNormalization(normalization)) {
    return {
      ok: false,
      code: 'unqualified-audio-normalization',
      reason: `Audio loudness target "${normalization}" is not qualified. Only off and EBU R128 (−23 LUFS) are supported.`,
    };
  }

  if (input.frameRateChoice !== undefined) {
    try {
      exportRequestedFrameRate(input.frameRateChoice, input.sequenceFrameRate);
    } catch (error) {
      return {
        ok: false,
        code: 'invalid-frame-rate',
        reason: error instanceof Error ? error.message : 'Delivery frame rate is unavailable.',
      };
    }
  }

  return { ok: true };
}

/**
 * Verifies that changing the visible preset leaves a previously frozen approval
 * completely unchanged (immutability witness for 7B.1-03).
 */
export function verifyPresetChangeLeavesApprovalUnchanged(
  approval: FrozenExportApproval,
  newVisiblePresetId: ExportPresetId,
): {
  readonly nextDelivery: PresetDeliveryFieldsOnly;
  readonly approvalPresetUnchanged: boolean;
  readonly approvalFingerprintUnchanged: boolean;
} {
  const beforePreset = approval.presetId;
  const beforeFingerprint = approval.fingerprint;
  const nextDelivery = resolvePresetDeliveryFieldsOnly(newVisiblePresetId, approval.canvas);
  return {
    nextDelivery,
    approvalPresetUnchanged: approval.presetId === beforePreset,
    approvalFingerprintUnchanged: approval.fingerprint === beforeFingerprint,
  };
}

/**
 * Verifies that changing the visible preset resolves ONLY delivery fields (bitrate/FPS/audio)
 * without reframing the canvas or mutating the previously frozen retry manifest (7B.1-03).
 */
export function assertPresetChangePreservesRetryManifest(
  approval: FrozenExportApproval,
  newVisiblePresetId: ExportPresetId,
): {
  readonly nextDelivery: PresetDeliveryFieldsOnly;
  readonly canvasPreserved: boolean;
  readonly retryManifestUnchanged: boolean;
  readonly approvalUnchanged: boolean;
} {
  const beforeManifestJson = JSON.stringify(approval.manifest);
  const beforeFingerprint = approval.fingerprint;
  const beforePreset = approval.presetId;
  const nextDelivery = resolvePresetDeliveryFieldsOnly(newVisiblePresetId, approval.canvas);
  const afterManifestJson = JSON.stringify(approval.manifest);
  return {
    nextDelivery,
    canvasPreserved:
      nextDelivery.preservedCanvas.width === approval.canvas.width &&
      nextDelivery.preservedCanvas.height === approval.canvas.height,
    retryManifestUnchanged: beforeManifestJson === afterManifestJson,
    approvalUnchanged:
      approval.presetId === beforePreset && approval.fingerprint === beforeFingerprint,
  };
}
