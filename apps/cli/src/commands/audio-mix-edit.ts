import { applyAudioCommand } from '@joy-media/commands';
import type { AudioState } from '@joy-media/commands';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { ProjectAudioV1 } from '@joy-media/project-schema';
import type { ProjectHead } from '@joy-media/project-persistence/desktop';

export interface AudioMixOperation {
  readonly kind: 'audio.mixClip';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly gain?: number;
  readonly pan?: number;
  readonly mute?: boolean;
}

export class AudioMixEditError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AudioMixEditError';
  }
}

export function isAudioMixClipIdAmbiguous(head: ProjectHead, clipId: string): boolean {
  return (
    Object.values(head.bundle.timeline.compositions).reduce(
      (total, composition) =>
        total +
        composition.tracks.reduce(
          (trackTotal, track) =>
            trackTotal + track.clips.filter((clip) => clip.id === clipId).length,
          0,
        ),
      0,
    ) > 1
  );
}

/** Compile one ordinary saved audio-bearing asset clip through the shared audio command authority. */
export function compileAudioMixEdit(
  head: ProjectHead,
  operation: AudioMixOperation,
): ProjectDocumentBundle {
  if (isAudioMixClipIdAmbiguous(head, operation.clipId))
    throw new AudioMixEditError(
      'EDIT_AUDIO_MIX_AMBIGUOUS_CLIP',
      'The clip ID is used more than once in this project and cannot identify one audio graph row.',
    );

  if (operation.gain === undefined && operation.pan === undefined && operation.mute === undefined)
    throw new AudioMixEditError('EDIT_AUDIO_MIX_EMPTY', 'Specify gain, pan, or mute.');
  if (
    (operation.gain !== undefined &&
      (!Number.isFinite(operation.gain) || operation.gain < 0 || operation.gain > 2)) ||
    (operation.pan !== undefined &&
      (!Number.isFinite(operation.pan) || operation.pan < -1 || operation.pan > 1)) ||
    (operation.mute !== undefined && typeof operation.mute !== 'boolean')
  )
    throw new AudioMixEditError(
      'EDIT_AUDIO_MIX_RANGE_INVALID',
      'Gain must be 0..2, pan must be -1..1, and mute must be boolean.',
    );

  if (operation.compositionId !== head.bundle.timeline.rootCompositionId)
    throw new AudioMixEditError(
      'EDIT_AUDIO_MIX_UNSUPPORTED_SCOPE',
      'Audio mix edits are supported only on the saved root composition.',
    );

  const { timeline, visual } = head.bundle;
  if (visual.rootCompositionId !== timeline.rootCompositionId)
    throw new AudioMixEditError(
      'EDIT_AUDIO_MIX_SCOPE_MISMATCH',
      'The saved render and timeline roots disagree.',
    );
  const visualMatches = Object.entries(visual.compositions).flatMap(
    ([compositionId, composition]) =>
      composition.tracks.flatMap((track) =>
        track.clips
          .filter((clip) => clip.id === operation.clipId)
          .map(() => ({ compositionId, trackId: track.id })),
      ),
  );
  if (
    visualMatches.length > 1 ||
    visualMatches.some(
      (match) =>
        match.compositionId !== operation.compositionId || match.trackId !== operation.trackId,
    )
  )
    throw new AudioMixEditError(
      'EDIT_AUDIO_MIX_AMBIGUOUS_CLIP',
      'The saved render document uses this audio clip ID outside the selected track.',
    );
  const timelineComposition = timeline.compositions[operation.compositionId];
  const visualComposition = visual.compositions[operation.compositionId];
  const timelineTrack = timelineComposition?.tracks.find((track) => track.id === operation.trackId);
  const visualTrack = visualComposition?.tracks.find((track) => track.id === operation.trackId);
  const timelineClip = timelineTrack?.clips.find((clip) => clip.id === operation.clipId);
  const visualClip = visualTrack?.clips.find((clip) => clip.id === operation.clipId);
  const deckRow = visual.timelineTrackDeck?.rows.find(
    (row) => row.compositionId === operation.compositionId && row.trackId === operation.trackId,
  );
  if (
    timelineComposition === undefined ||
    visualComposition === undefined ||
    timelineTrack === undefined ||
    timelineClip?.kind !== 'video'
  )
    throw new AudioMixEditError(
      'EDIT_AUDIO_MIX_SCOPE_MISMATCH',
      'The saved native timeline does not contain this audio mix target.',
    );
  if (timelineTrack.locked === true || visualTrack?.locked === true || deckRow?.locked === true)
    throw new AudioMixEditError(
      'EDIT_TRACK_LOCKED',
      `Unlock track "${operation.trackId}" before editing it.`,
    );
  const timelineFamily = timelineTrack.family ?? 'visual';
  const visualFamily =
    visualTrack?.family ??
    (visualTrack === undefined ? undefined : visualTrack.kind === 'audio' ? 'audio' : 'visual');
  if (
    (deckRow !== undefined && deckRow.family !== timelineFamily) ||
    (visualFamily !== undefined && visualFamily !== timelineFamily)
  )
    throw new AudioMixEditError(
      'EDIT_AUDIO_MIX_SCOPE_MISMATCH',
      'The native track and saved editor track disagree about the target family.',
    );

  const asset = visual.assets[timelineClip.assetId];
  if (asset === undefined || (asset.kind !== 'audio' && asset.kind !== 'video'))
    throw new AudioMixEditError(
      'EDIT_AUDIO_MIX_UNSUPPORTED_TARGET',
      'The target must be a saved audio asset or video clip with an audio source.',
    );
  const existing = visual.audio;
  const detachedAudioRow =
    timelineTrack.family === 'audio' && existing?.clips[operation.clipId] !== undefined;
  const expectedElementKind =
    timelineTrack.family === 'audio' || asset.kind === 'audio' ? 'audio' : 'video';
  const binding = visual.universalTimeline?.items.filter((item) => item.id === operation.clipId);
  const canonicalBinding = binding?.length === 1 ? binding[0] : undefined;
  const bindingMatches =
    canonicalBinding !== undefined &&
    canonicalBinding.compositionId === operation.compositionId &&
    canonicalBinding.trackId === operation.trackId &&
    canonicalBinding.source.kind === 'asset' &&
    canonicalBinding.source.id === timelineClip.assetId &&
    canonicalBinding.startUs === timelineClip.startUs &&
    canonicalBinding.durationUs === timelineClip.durationUs &&
    (canonicalBinding.sourceInUs ?? 0) === (timelineClip.sourceInUs ?? 0) &&
    canonicalBinding.elementKind === expectedElementKind;
  if (!bindingMatches && !((binding === undefined || binding.length === 0) && detachedAudioRow))
    throw new AudioMixEditError(
      'EDIT_AUDIO_MIX_SCOPE_MISMATCH',
      'The canonical editor binding does not match this saved native audio-bearing clip.',
    );
  if (
    visualClip !== undefined &&
    (visualClip.kind !== 'video' ||
      visualClip.assetId !== timelineClip.assetId ||
      visualClip.startUs !== timelineClip.startUs ||
      visualClip.durationUs !== timelineClip.durationUs ||
      visualClip.sourceInUs !== timelineClip.sourceInUs ||
      (visualClip.playbackRate ?? 1) !== (timelineClip.playbackRate ?? 1) ||
      (visualClip.reversed === true) !== (timelineClip.reversed === true))
  )
    throw new AudioMixEditError(
      'EDIT_AUDIO_MIX_SCOPE_MISMATCH',
      'The optional creative clip disagrees with the saved native target.',
    );

  const state: AudioState = {
    clips: {
      ...(existing?.clips ?? {}),
      [operation.clipId]: existing?.clips[operation.clipId] ?? {
        gain: 1,
        pan: 0,
        mute: false,
        solo: false,
      },
    },
    buses: existing?.buses ?? [
      { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] },
    ],
    effects: (existing?.effects ?? []) as AudioState['effects'],
  };
  let next = state;
  if (operation.gain !== undefined)
    next = applyAudioCommand(next, {
      type: 'audioClip.setGain',
      payload: { clipId: operation.clipId, gain: operation.gain },
    }).state;
  if (operation.pan !== undefined)
    next = applyAudioCommand(next, {
      type: 'audioClip.setPan',
      payload: { clipId: operation.clipId, pan: operation.pan },
    }).state;
  if (operation.mute !== undefined)
    next = applyAudioCommand(next, {
      type: 'audioClip.setMute',
      payload: { clipId: operation.clipId, mute: operation.mute },
    }).state;

  const audio: ProjectAudioV1 = {
    clips: next.clips,
    buses: next.buses,
    effects: next.effects as ProjectAudioV1['effects'],
  };
  return { ...head.bundle, visual: { ...visual, audio } };
}
