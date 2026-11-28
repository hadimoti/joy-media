import type { JoyProjectV1 } from '@joy-media/project-schema';

export interface CompositionAudioClip {
  readonly clipId: string;
  readonly assetId: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs: number;
}

/**
 * The first audio-backed timeline item in the root composition (earliest start,
 * then track order). `undefined` when the composition has no audio to analyse.
 */
export function selectCompositionAudioClip(visual: JoyProjectV1): CompositionAudioClip | undefined {
  const rootId = visual.rootCompositionId;
  const items = (visual.universalTimeline?.items ?? [])
    .filter(
      (item) =>
        item.compositionId === rootId &&
        item.elementKind === 'audio' &&
        item.source.kind === 'asset' &&
        visual.assets[item.source.id]?.kind === 'audio',
    )
    .sort((a, b) => a.startUs - b.startUs || a.withinTrackOrder - b.withinTrackOrder);
  const chosen = items[0];
  if (chosen === undefined || chosen.source.kind !== 'asset') return undefined;
  return {
    clipId: chosen.id,
    assetId: chosen.source.id,
    startUs: chosen.startUs,
    durationUs: chosen.durationUs,
    sourceInUs: chosen.sourceInUs ?? 0,
  };
}
