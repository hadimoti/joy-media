import { evaluateAudioBusAtTime, evaluateAudioClipAtTime } from '@joy-media/evaluator';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  audioBusPropertyBinding,
  audioClipPropertyBinding,
  canonicalBindingKey,
  normalizePlaybackRate,
  type JoyProjectV1,
  type VideoClip,
} from '@joy-media/project-schema';

const DEFAULT_CLIP_AUDIO = { gain: 0.45, pan: 0, mute: false, solo: false };

type ClipTiming = Pick<
  VideoClip,
  'id' | 'assetId' | 'timeRemap' | 'speedCurve' | 'reversed' | 'playbackRate'
>;

export class FilmAudioTimingUnsupportedError extends Error {
  readonly code = 'FILM_AUDIO_RETIME_UNSUPPORTED' as const;

  constructor(readonly clipId: string) {
    super(
      `Film workprint/master cannot preserve the audio timing of clip "${clipId}". Use joy-media render encode with a verified saved-folder project or choose a range without that audio.`,
    );
    this.name = 'FilmAudioTimingUnsupportedError';
  }
}

export function clipRequiresFilmAudioRetime(clip: ClipTiming): boolean {
  return (
    clip.timeRemap !== undefined ||
    clip.reversed === true ||
    normalizePlaybackRate(clip.playbackRate) !== 1
  );
}

function sourceMayContribute(visual: JoyProjectV1, clip: ClipTiming, audioTrack: boolean): boolean {
  const config = visual.audio?.clips[clip.id];
  const cues = visual.pluginData?.['joy.audio.cues.v1'];
  if (
    config?.sourceAssetId !== undefined ||
    (cues !== null && typeof cues === 'object' && Object.hasOwn(cues, clip.id))
  )
    return true;
  const asset = visual.assets[clip.assetId];
  const speed = clip.speedCurve;
  if (
    asset?.kind === 'video' &&
    speed?.kind === 'video' &&
    speed.assetId === asset.id &&
    speed.sha256 === asset.sha256 &&
    speed.bytes === asset.bytes &&
    speed.placement.source.mediaDurationUs === asset.descriptor?.durationUs
  ) {
    // Authored audio-clock evidence distinguishes an audible curve from a
    // verified video-only curve. Legacy video keeps the CPU audio routing rule.
    return speed.audioSampleRate !== undefined;
  }
  return audioTrack || asset?.kind === 'audio' || config !== undefined;
}

function hasAudibleInterval(
  visual: JoyProjectV1,
  clipId: string,
  startUs: number,
  endUs: number,
  rangeStartUs: number,
): boolean {
  const animations = visual.propertyAnimations;
  const clip = visual.audio?.clips[clipId] ?? DEFAULT_CLIP_AUDIO;
  const bus = visual.audio?.buses[0]; // The CPU composer uses the first bus.
  if (
    (clip.gain === 0 &&
      animations?.[canonicalBindingKey(audioClipPropertyBinding(clipId, 'gain'))] === undefined) ||
    (bus?.gain === 0 &&
      animations?.[canonicalBindingKey(audioBusPropertyBinding(bus.id, 'gain'))] === undefined)
  )
    return false;

  // Mute is a boolean hold. Test the start and every possible subsequent
  // change so an animated unmute cannot bypass this check.
  const boundaries = [startUs];
  const clipMute = animations?.[canonicalBindingKey(audioClipPropertyBinding(clipId, 'mute'))];
  const busMute = bus && animations?.[canonicalBindingKey(audioBusPropertyBinding(bus.id, 'mute'))];
  for (const animation of [clipMute, busMute]) {
    if (animation?.value.kind !== 'boolean') continue;
    for (const key of animation.value.keys) {
      if (key.timeUs > startUs && key.timeUs < endUs) boundaries.push(key.timeUs);
    }
  }
  return boundaries.some((timeUs) => {
    const time = { compositionTimeUs: timeUs, outputTimeUs: timeUs - rangeStartUs };
    return (
      !evaluateAudioClipAtTime(clip, clipId, animations, time).mute &&
      (bus === undefined || !evaluateAudioBusAtTime(bus, animations, time).mute)
    );
  });
}

/** Reject audible retimes before the CPU composer can mix them on an ordinary clock. */
export function assertFilmAudioTimingSupported(
  { visual, timeline }: ProjectDocumentBundle,
  rangeStartUs: number,
  rangeEndUs: number,
): void {
  function visit(
    id: string,
    originUs: number,
    visibleStartUs: number,
    visibleEndUs: number,
    ancestors: ReadonlySet<string>,
  ): void {
    if (ancestors.has(id)) return;
    const canonical = timeline.compositions[id];
    const editorial = visual.compositions[id];
    const canonicalIds = new Set(
      canonical?.tracks.flatMap((track) => track.clips.map((clip) => clip.id)),
    );
    const tracks = [
      ...(canonical?.tracks ?? []).map((track) => ({ track, mirrored: false })),
      ...(editorial?.tracks ?? []).map((track) => ({ track, mirrored: true })),
    ];
    const nextAncestors = new Set([...ancestors, id]);
    for (const { track, mirrored } of tracks) {
      if (!track.enabled || ('muted' in track && track.muted === true)) continue;
      for (const clip of track.clips) {
        if (mirrored && canonicalIds.has(clip.id)) continue;
        const clipStartUs = originUs + clip.startUs;
        const startUs = Math.max(clipStartUs, visibleStartUs);
        const endUs = Math.min(clipStartUs + clip.durationUs, visibleEndUs);
        if (startUs >= endUs) continue;
        if (clip.kind === 'composition') {
          const child =
            timeline.compositions[clip.compositionId] ?? visual.compositions[clip.compositionId];
          if (child === undefined) continue;
          const childOriginUs = clipStartUs - clip.childOffsetUs;
          visit(
            clip.compositionId,
            childOriginUs,
            startUs,
            Math.min(endUs, childOriginUs + child.durationUs),
            nextAncestors,
          );
        } else if (
          clip.kind === 'video' &&
          clipRequiresFilmAudioRetime(clip) &&
          sourceMayContribute(visual, clip, track.family === 'audio' || track.kind === 'audio') &&
          hasAudibleInterval(visual, clip.id, startUs, endUs, rangeStartUs)
        ) {
          throw new FilmAudioTimingUnsupportedError(clip.id);
        }
      }
    }
  }
  for (const root of new Set([timeline.rootCompositionId, visual.rootCompositionId]))
    visit(root, 0, rangeStartUs, rangeEndUs, new Set());
}
