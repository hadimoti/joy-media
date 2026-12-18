import type { AudioState } from '@joy-media/commands';
import type { SpikeProject } from '@joy-media/project-schema';
import { projectTrackBusInputs, type AudioClipConfig } from '@joy-media/audio-core';
import type { RootTimelineVideoClip } from './timeline-nested-playback.js';
import { exportOccurrenceKey } from './export-occurrences.js';
import { createExportOccurrenceAudioConfigs } from './audio-solo-eligibility.js';

/** Project audio is authored by leaf ID. Bind it once to this saved snapshot's occurrences. */
export function createExportOccurrenceAudioBindings(
  clips: readonly RootTimelineVideoClip[],
  revision: string | undefined,
  state: AudioState,
  timeline?: Pick<SpikeProject, 'compositions'>,
  canPlayAuthoredRemap?: (clip: RootTimelineVideoClip) => boolean,
) {
  const configs = createExportOccurrenceAudioConfigs();
  const bindings = new Map<
    string,
    {
      readonly clip: RootTimelineVideoClip;
      readonly config: AudioClipConfig;
      readonly effects: AudioState['effects'];
    }
  >();
  for (const clip of clips) {
    const key = exportOccurrenceKey(clip.compositionPath, revision);
    if (bindings.has(key))
      throw new Error(`Ambiguous export audio occurrence for clip "${clip.id}".`);
    const authored = state.clips[clip.id] ?? { gain: 1, pan: 0, mute: false, solo: false };
    bindings.set(key, {
      clip,
      config: configs.forOccurrence(clip, { ...authored }, canPlayAuthoredRemap?.(clip) === true),
      effects: state.effects.filter((effect) => effect.targetId === clip.id),
    });
  }
  const get = (key: string) => {
    const binding = bindings.get(key);
    if (binding === undefined)
      throw new Error('Export audio occurrence is unavailable for this revision.');
    return binding;
  };
  // Explicit occurrence inputs take precedence; legacy leaf inputs retain their old routing.
  const explicitlyRouted = new Set(
    state.buses
      .filter((bus) => bus.track === undefined)
      .flatMap((bus) => bus.inputs.filter((id) => bindings.has(id))),
  );
  const legacyBuses = state.buses.map((bus) => ({
    ...bus,
    inputs:
      bus.track !== undefined
        ? []
        : [...bindings].flatMap(([key, binding]) =>
            bus.inputs.includes(key) ||
            (!explicitlyRouted.has(key) &&
              bus.inputs.includes(binding.clip.id) &&
              !(
                bus.id === 'master' &&
                state.buses.some(
                  (candidate) =>
                    candidate.track !== undefined &&
                    candidate.track.compositionId === binding.clip.sourceTrack?.compositionId &&
                    candidate.track.trackId === binding.clip.sourceTrack?.trackId,
                )
              ))
              ? [key]
              : [],
          ),
  }));
  // Project occurrence keys, not leaf IDs: the same nested leaf can appear repeatedly.
  const compositions: Record<string, { tracks: { id: string; clips: { id: string }[] }[] }> =
    Object.create(null);
  for (const [id, composition] of Object.entries(timeline?.compositions ?? {}))
    compositions[id] = { tracks: composition.tracks.map((track) => ({ id: track.id, clips: [] })) };
  for (const [key, { clip }] of bindings) {
    if (clip.sourceTrack === undefined) continue;
    const { compositionId, trackId } = clip.sourceTrack;
    const composition = (compositions[compositionId] ??= { tracks: [] });
    let track = composition.tracks.find((item) => item.id === trackId);
    if (track === undefined) {
      track = { id: trackId, clips: [] };
      composition.tracks.push(track);
    }
    track.clips.push({ id: key });
  }
  const projection = projectTrackBusInputs(legacyBuses, compositions);
  if (
    new Set(legacyBuses.map((bus) => bus.id)).size !== legacyBuses.length ||
    legacyBuses.some((bus) => bus.track !== undefined && bus.id === 'master') ||
    projection.some((item) => item.status === 'ambiguous')
  )
    throw new Error('Ambiguous track audio bus routing.');
  const buses = legacyBuses.flatMap((bus) => {
    if (bus.track === undefined) return [bus];
    const projected = projection.find((item) => item.busId === bus.id);
    return projected?.status === 'active' ? [{ ...bus, inputs: projected.clipIds }] : [];
  });
  return {
    get,
    buses,
    key: (clip: RootTimelineVideoClip) => exportOccurrenceKey(clip.compositionPath, revision),
    applyAutomation: (key: string, evaluated: AudioClipConfig): AudioClipConfig =>
      configs.applyAutomation(get(key).config, evaluated),
  };
}
