import type { VideoClip } from '@joy-media/project-schema';
import { selectExportAudioClips } from './export-audio.js';

export interface AudioSoloOccurrence {
  readonly id: string;
  readonly isTrackMuted?: true;
  readonly timeRemap?: VideoClip['timeRemap'] | undefined;
  readonly playbackRate?: number | undefined;
}

export interface AudioClipSoloConfig {
  readonly mute: boolean;
  readonly solo: boolean;
  readonly sourceAssetId?: string;
}

export function hasEligibleAudioClipSolo<
  T extends AudioSoloOccurrence & { readonly assetId: string },
>(
  occurrences: Iterable<T>,
  assets: Readonly<Record<string, { readonly kind: string }>>,
  configs: Readonly<
    Record<string, { readonly solo?: boolean; readonly sourceAssetId?: string } | undefined>
  >,
): boolean {
  const sourceOverrides = Object.fromEntries(
    Object.entries(configs).flatMap(([id, config]) =>
      config?.sourceAssetId === undefined ? [] : [[id, { sourceAssetId: config.sourceAssetId }]],
    ),
  );
  return hasEligibleClipSolo(
    selectExportAudioClips([...occurrences].filter(isSupportedAudioClip), assets, sourceOverrides),
    configs,
  );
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
): Omit<T, 'mute' | 'solo'> & AudioClipSoloConfig {
  if (occurrence.isTrackMuted !== true) return config;
  return { ...config, mute: true, solo: false };
}

/** Keep track mute separate from an authored clip mute when resolving export automation. */
export function createExportOccurrenceAudioConfigs() {
  const trackMuted = new WeakSet<object>();
  return {
    forOccurrence<T extends AudioClipSoloConfig>(occurrence: AudioSoloOccurrence, config: T) {
      const result = audioConfigForOccurrence(occurrence, config);
      if (occurrence.isTrackMuted === true) trackMuted.add(result);
      return result;
    },
    applyAutomation<T extends AudioClipSoloConfig>(fallback: object, evaluated: T): T {
      return trackMuted.has(fallback) ? { ...evaluated, mute: true } : evaluated;
    },
  };
}

export function clipAudioAudibleBySolo(
  hasSolo: boolean,
  config: { readonly solo?: boolean } | undefined,
): boolean {
  return !hasSolo || config?.solo === true;
}
