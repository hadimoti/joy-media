import type { AudioBus, AudioEffect, AudioEffectInstance } from '@joy-media/audio-core';
import { absoluteAudioFrames } from './timeline-remap-audio-grid.js';

interface AudioTimeRange {
  readonly startUs: number;
  readonly endUs: number;
}

/** Keep authored FX order. Clip effects are handled separately by the occurrence bindings. */
export function exportBusEffects(
  buses: readonly AudioBus[],
  effects: readonly AudioEffectInstance[],
) {
  const ids = new Set(buses.map((bus) => bus.id));
  const grouped = new Map<string, AudioEffect[]>();
  for (const { targetId, effect } of effects) {
    if (!ids.has(targetId)) continue;
    const chain = grouped.get(targetId) ?? [];
    chain.push(effect);
    grouped.set(targetId, chain);
  }
  return grouped;
}

/** Stateful mix stages need the same prefix as a full export. Clip FX already receive whole clips. */
export function exportAudioMixStartUs(
  startUs: number,
  buses: readonly AudioBus[],
  busEffects?: ReadonlyMap<string, readonly AudioEffect[]>,
): number {
  const master =
    buses.find((bus) => bus.id === 'master') ?? buses.find((bus) => bus.track === undefined);
  const usesHistory =
    master?.masterLimiter?.enabled === true ||
    buses.some(
      (bus) =>
        (bus.track !== undefined || bus === master) &&
        busEffects?.get(bus.id)?.some((effect) => effect.kind !== 'eq' || effect.bands.length > 0),
    );
  return usesHistory ? 0 : startUs;
}

/** Return the exact half-open absolute-grid slice without copying the warm-up PCM. */
export function sliceExportAudioRange(
  channels: readonly Float32Array[],
  sampleRate: number,
  mixed: AudioTimeRange,
  output: AudioTimeRange,
): readonly Float32Array[] {
  const mixFrames = absoluteAudioFrames(mixed.startUs, mixed.endUs, sampleRate);
  const outputFrames = absoluteAudioFrames(output.startUs, output.endUs, sampleRate);
  const start = outputFrames.firstFrame - mixFrames.firstFrame;
  const end = outputFrames.endFrame - mixFrames.firstFrame;
  const length = mixFrames.endFrame - mixFrames.firstFrame;
  if (start < 0 || end > length || channels.some((channel) => channel.length !== length))
    throw new RangeError('Mixed PCM does not match the output audio interval');
  return start === 0 && end === length
    ? channels
    : channels.map((channel) => channel.subarray(start, end));
}
