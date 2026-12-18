import {
  evaluateAudioAudibilityMatrix,
  type AudioAudibilityCandidate,
  type AudioAudibilityMatrixResult,
  type AudioSourceFamily,
} from '@joy-media/audio-core';
import type { AssetRecordV1, VideoClip } from '@joy-media/project-schema';
import { selectExportAudioClips } from './export-audio.js';

export interface AudioSoloOccurrence {
  readonly id: string;
  readonly isTrackMuted?: true;
  readonly timeRemap?: VideoClip['timeRemap'] | undefined;
  readonly playbackRate?: number | undefined;
  readonly compositionPath?: readonly string[];
  readonly isTrackHidden?: true;
  readonly speedCurve?: VideoClip['speedCurve'] | undefined;
}

export interface AudioClipSoloConfig {
  readonly mute: boolean;
  readonly solo: boolean;
  readonly sourceAssetId?: string;
}

type AudioSoloClip = AudioSoloOccurrence & { readonly assetId: string };
type AudioSoloAsset = {
  readonly kind: string;
  readonly sha256?: AssetRecordV1['sha256'];
  readonly bytes?: AssetRecordV1['bytes'];
  readonly descriptor?: AssetRecordV1['descriptor'];
};
type AudioSoloCandidateConfig = Partial<AudioClipSoloConfig>;

function audibleAuthoredRootVideoCurve(
  clip: AudioSoloOccurrence,
  config: AudioSoloCandidateConfig | undefined,
) {
  const speed = clip.speedCurve;
  const occurrence = clip.compositionPath;
  if (
    clip.timeRemap !== undefined &&
    clip.isTrackMuted !== true &&
    clip.isTrackHidden !== true &&
    occurrence?.length === 1 &&
    occurrence[0] === clip.id &&
    config?.mute !== true &&
    config?.sourceAssetId === undefined &&
    speed?.kind === 'video' &&
    speed.pitchMode === 'follow-rate' &&
    speed.audioSampleRate !== undefined &&
    Number.isSafeInteger(speed.audioSampleRate) &&
    speed.audioSampleRate > 0
  )
    return speed;
}

/** Local eligibility only. Callers must also confirm the saved original and their playback route. */
export function isAuthoredVideoCurveAudioCandidate(
  clip: AudioSoloClip,
  asset: AudioSoloAsset | undefined,
  config: AudioSoloCandidateConfig | undefined,
): boolean {
  const speed = audibleAuthoredRootVideoCurve(clip, config);
  return (
    speed !== undefined &&
    speed.assetId === clip.assetId &&
    asset?.kind === 'video' &&
    asset.sha256 === speed.sha256 &&
    asset.bytes === speed.bytes &&
    asset.descriptor?.durationUs === speed.placement.source.mediaDurationUs
  );
}

export function hasEligibleAudioClipSolo<T extends AudioSoloClip>(
  occurrences: Iterable<T>,
  assets: Readonly<Record<string, AudioSoloAsset>>,
  configs: Readonly<Record<string, AudioSoloCandidateConfig | undefined>>,
  canPlayAuthoredRemap?: (clip: T) => boolean,
): boolean {
  for (const clip of occurrences) {
    const config = configs[clip.id];
    if (clip.isTrackMuted === true || config?.solo !== true) continue;
    if (clip.timeRemap !== undefined) {
      if (
        canPlayAuthoredRemap !== undefined &&
        isAuthoredVideoCurveAudioCandidate(clip, assets[clip.assetId], config) &&
        canPlayAuthoredRemap(clip)
      )
        return true;
    } else if (
      isSupportedAudioClip(clip) &&
      selectExportAudioClips([clip], assets, {}, { configForClip: () => config }).length > 0
    ) {
      return true;
    }
  }
  return false;
}

export function isSupportedAudioClip(
  clip: Pick<AudioSoloOccurrence, 'timeRemap' | 'playbackRate'>,
): boolean {
  return clip.timeRemap === undefined && (clip.playbackRate ?? 1) !== 0;
}

/** Clip Solo only participates when at least one enabled occurrence is audible by track state. */
export function hasEligibleClipSolo(
  occurrences: Iterable<AudioSoloOccurrence>,
  configs: Readonly<Record<string, { readonly solo?: boolean } | undefined>>,
): boolean {
  for (const occurrence of occurrences) {
    if (
      occurrence.isTrackMuted !== true &&
      isSupportedAudioClip(occurrence) &&
      configs[occurrence.id]?.solo === true
    )
      return true;
  }
  return false;
}

/** Retain track mute in the mix while excluding that occurrence from clip-Solo selection. */
export function audioConfigForOccurrence<T extends AudioClipSoloConfig>(
  occurrence: AudioSoloOccurrence,
  config: T,
  canPlayAuthoredRemap = false,
): Omit<T, 'mute' | 'solo'> & AudioClipSoloConfig {
  if (occurrence.isTrackMuted === true) return { ...config, mute: true, solo: false };
  if (
    occurrence.timeRemap !== undefined &&
    config.solo &&
    (!canPlayAuthoredRemap || !audibleAuthoredRootVideoCurve(occurrence, config))
  )
    return { ...config, solo: false };
  return config;
}

/** Keep track mute separate from an authored clip mute when resolving export automation. */
export function createExportOccurrenceAudioConfigs() {
  const trackMuted = new WeakSet<object>();
  const noRemapSolo = new WeakSet<object>();
  return {
    forOccurrence<T extends AudioClipSoloConfig>(
      occurrence: AudioSoloOccurrence,
      config: T,
      canPlayAuthoredRemap = false,
    ) {
      let result = audioConfigForOccurrence(occurrence, config, canPlayAuthoredRemap);
      if (occurrence.isTrackMuted === true) trackMuted.add(result);
      if (occurrence.timeRemap !== undefined && !result.solo) {
        if (result === config) result = { ...result };
        noRemapSolo.add(result);
      }
      return result;
    },
    applyAutomation<T extends AudioClipSoloConfig>(fallback: object, evaluated: T): T {
      const muted = trackMuted.has(fallback);
      if (noRemapSolo.has(fallback))
        return { ...evaluated, mute: muted || evaluated.mute, solo: false };
      return muted ? { ...evaluated, mute: true } : evaluated;
    },
  };
}

export function clipAudioAudibleBySolo(
  hasSolo: boolean,
  config: { readonly solo?: boolean } | undefined,
): boolean {
  return !hasSolo || config?.solo === true;
}

export interface UnifiedAudioOccurrenceInput extends AudioSoloClip {
  readonly trackId: string;
  readonly isTrackSolo?: boolean | undefined;
  readonly isDetached?: boolean | undefined;
  readonly isSeparateLane?: boolean | undefined;
  readonly gain?: number | undefined;
}

/**
 * Single unified audibility & decode-eligibility resolver across embedded, replacement,
 * detached, separate-lane, and remapped audio (4C.3-07). Shared by preview, meter, and export.
 */
export function evaluateUnifiedAudioEligibility(
  occurrences: readonly UnifiedAudioOccurrenceInput[],
  assets: Readonly<Record<string, AudioSoloAsset>>,
  configs: Readonly<Record<string, AudioSoloCandidateConfig | undefined>>,
  canPlayAuthoredRemap?: (clip: UnifiedAudioOccurrenceInput) => boolean,
): AudioAudibilityMatrixResult {
  const candidates: AudioAudibilityCandidate[] = occurrences.map((clip) => {
    const config = configs[clip.id];
    const isRemap = clip.timeRemap !== undefined;
    const isReplacement = config?.sourceAssetId !== undefined;
    const family: AudioSourceFamily = isRemap
      ? 'remapped'
      : isReplacement
        ? 'replacement'
        : clip.isDetached === true
          ? 'detached'
          : clip.isSeparateLane === true
            ? 'separate-lane'
            : 'embedded';
    const effectiveAssetId = config?.sourceAssetId ?? clip.assetId;
    const asset = assets[effectiveAssetId];
    const assetValid = asset !== undefined && (asset.kind === 'video' || asset.kind === 'audio');
    const { isTrackMuted: _m, isTrackHidden: _h, ...unmutedClip } = clip;
    const routePlayable = isRemap
      ? isAuthoredVideoCurveAudioCandidate(unmutedClip, assets[clip.assetId], {
          ...config,
          mute: false,
        }) &&
        (canPlayAuthoredRemap === undefined || canPlayAuthoredRemap(clip))
      : (clip.playbackRate ?? 1) !== 0;

    return {
      id: clip.id,
      trackId: clip.trackId,
      family,
      assetValid,
      routePlayable,
      trackMuted: clip.isTrackMuted === true,
      trackHidden: clip.isTrackHidden === true,
      trackSolo: clip.isTrackSolo === true,
      clipMuted: config?.mute === true,
      clipSolo: config?.solo === true,
      gain: clip.gain,
    };
  });
  return evaluateAudioAudibilityMatrix(candidates);
}
