import type { AudioState, CommandTransaction } from '@joy-media/commands';
import type { SpikeProject, VideoClip } from '@joy-media/project-schema';
import {
  nextProfessionalTrackId,
  professionalTrackName,
  timelineTrackFamily,
} from './timeline-track-family.js';

export type AudioDetachPlan =
  | {
      readonly ok: true;
      readonly transaction: CommandTransaction;
      readonly audio: AudioState;
      readonly clipId: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'stale'
        | 'locked'
        | 'missing-audio'
        | 'unsupported'
        | 'already-detached'
        | 'no-audio-track';
    };

/** Prepare one atomic audio-lane insertion and embedded-audio mute. */
export function buildAudioDetachPlan(input: {
  readonly project: SpikeProject;
  readonly compositionId: string;
  readonly sourceTrackId: string;
  readonly sourceClipId: string;
  readonly expectedClip: VideoClip;
  readonly audio: AudioState;
  readonly hasAudio: boolean;
  readonly lockedTrackIds?: ReadonlySet<string>;
  readonly mutedTrackIds?: ReadonlySet<string>;
}): AudioDetachPlan {
  const composition = input.project.compositions[input.compositionId];
  if (composition === undefined) return { ok: false, reason: 'stale' };
  const sourceTrack = composition?.tracks.find((track) => track.id === input.sourceTrackId);
  const sourceClip = sourceTrack?.clips.find((clip) => clip.id === input.sourceClipId);
  if (
    sourceTrack === undefined ||
    sourceClip === undefined ||
    sourceClip.kind !== 'video' ||
    sourceClip.assetId !== input.expectedClip.assetId ||
    sourceClip.startUs !== input.expectedClip.startUs ||
    sourceClip.durationUs !== input.expectedClip.durationUs ||
    sourceClip.sourceInUs !== input.expectedClip.sourceInUs ||
    sourceClip.playbackRate !== input.expectedClip.playbackRate ||
    sourceClip.reversed !== input.expectedClip.reversed ||
    sourceClip.timeRemap !== input.expectedClip.timeRemap
  )
    return { ok: false, reason: 'stale' };
  if (sourceTrack.locked === true || input.lockedTrackIds?.has(sourceTrack.id))
    return { ok: false, reason: 'locked' };
  if (
    composition.tracks.some(
      (track) =>
        timelineTrackFamily(track) === 'audio' &&
        track.clips.some(
          (clip) =>
            clip.id === `${sourceClip.id}-detached-audio` ||
            clip.id.startsWith(`${sourceClip.id}-detached-audio-`),
        ),
    )
  )
    return { ok: false, reason: 'already-detached' };
  if (input.hasAudio !== true) return { ok: false, reason: 'missing-audio' };
  if (sourceClip.timeRemap !== undefined) return { ok: false, reason: 'unsupported' };
  const locked = input.lockedTrackIds ?? new Set<string>();
  const audioTracks = composition.tracks.filter((track) => timelineTrackFamily(track) === 'audio');
  const target = audioTracks.find(
    (track) =>
      track.enabled !== false &&
      track.locked !== true &&
      !locked.has(track.id) &&
      track.muted !== true &&
      input.mutedTrackIds?.has(track.id) !== true &&
      track.clips.every(
        (clip) =>
          clip.startUs + clip.durationUs <= sourceClip.startUs ||
          clip.startUs >= sourceClip.startUs + sourceClip.durationUs,
      ),
  );
  if (
    target === undefined &&
    audioTracks.length > 0 &&
    audioTracks.every((track) => track.locked === true || locked.has(track.id))
  )
    return { ok: false, reason: 'no-audio-track' };
  const insertionTrack = target ?? {
    id: nextProfessionalTrackId(composition.tracks, 'audio'),
    kind: 'video' as const,
    family: 'audio' as const,
    name: professionalTrackName('audio', audioTracks.length + 1),
    order: composition.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1,
    enabled: true,
    clips: [],
  };
  const commands: CommandTransaction['commands'][number][] = [];
  if (target === undefined)
    commands.push({
      type: 'timeline.addTrack',
      payload: { compositionId: composition.id, track: insertionTrack },
    });
  const ids = new Set(composition.tracks.flatMap((track) => track.clips.map((clip) => clip.id)));
  const stem = `${sourceClip.id}-detached-audio`;
  let clipId = stem;
  for (let suffix = 2; ids.has(clipId); suffix += 1) clipId = `${stem}-${suffix}`;
  const detachedClip: VideoClip = {
    id: clipId,
    kind: 'video',
    assetId: sourceClip.assetId,
    startUs: sourceClip.startUs,
    durationUs: sourceClip.durationUs,
    sourceInUs: sourceClip.sourceInUs,
    ...(sourceClip.playbackRate === undefined ? {} : { playbackRate: sourceClip.playbackRate }),
    ...(sourceClip.reversed === undefined ? {} : { reversed: sourceClip.reversed }),
  };
  const priorAudio = input.audio.clips[sourceClip.id] ?? {
    gain: 1,
    pan: 0,
    mute: false,
    solo: false,
  };
  if (priorAudio.sourceAssetId !== undefined && priorAudio.sourceAssetId !== sourceClip.assetId)
    return { ok: false, reason: 'unsupported' };
  const copiedEffects = input.audio.effects
    .filter((effect) => effect.targetId === sourceClip.id)
    .map((effect) => ({ ...effect, id: `${effect.id}-${clipId}`, targetId: clipId }));
  const usedEffectIds = new Set(input.audio.effects.map((effect) => effect.id));
  if (copiedEffects.some((effect) => usedEffectIds.has(effect.id)))
    return { ok: false, reason: 'unsupported' };
  const preserveMute =
    priorAudio.mute ||
    sourceTrack.muted === true ||
    input.mutedTrackIds?.has(sourceTrack.id) === true;
  commands.push({
    type: 'timeline.insertClip',
    payload: {
      compositionId: composition.id,
      trackId: insertionTrack.id,
      expectedFamily: 'audio',
      clip: detachedClip,
    },
  });
  return {
    ok: true,
    clipId,
    transaction: {
      label: 'Detach embedded audio',
      commands,
    },
    audio: {
      ...input.audio,
      clips: {
        ...input.audio.clips,
        [sourceClip.id]: { ...priorAudio, mute: true },
        [clipId]: { ...priorAudio, mute: preserveMute },
      },
      effects: [...input.audio.effects, ...copiedEffects],
    },
  };
}
