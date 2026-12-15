import type { SpikeProject, VideoClip } from './model.js';
import type { JoyProjectV1 } from './v1.js';
import { validateSpeedCurvePlacement, type SpeedCurvePlacement } from './speed-curve.js';
import { MAX_SPEED_CURVE_REMAP_KEYS } from './speed-curve-remap.js';
import { resolveSpeedCurveEdit } from './speed-curve-edit.js';

/** Editable timing beside the canonical runtime remap. Rates are the clocks used to compile it. */
export type AuthoredSpeedCurveV1 = {
  readonly version: 1;
  readonly placement: SpeedCurvePlacement;
  readonly effectiveSpeedScale: number;
  readonly pitchMode: 'preserve' | 'follow-rate';
  readonly assetId: string;
  readonly kind: 'video' | 'audio';
  readonly sha256: string;
  readonly bytes: number;
  readonly sourceFrameRate?: { readonly num: number; readonly den: number };
  readonly audioSampleRate?: number;
};

function only(value: unknown, keys: readonly string[]): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((k) => keys.includes(k))
  );
}

/** Legacy clips never enter this path. Verify the persisted map without repairing it. */
export function authoredSpeedProblem(clip: VideoClip): string | undefined {
  const c = clip.speedCurve;
  if (c === undefined) return;
  if (
    !only(c, [
      'version',
      'placement',
      'effectiveSpeedScale',
      'pitchMode',
      'assetId',
      'kind',
      'sha256',
      'bytes',
      'sourceFrameRate',
      'audioSampleRate',
    ]) ||
    c.version !== 1
  )
    return 'Unsupported authored speed metadata';
  if (
    typeof c.assetId !== 'string' ||
    !c.assetId.trim() ||
    c.assetId.length > 256 ||
    c.assetId !== clip.assetId ||
    typeof c.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(c.sha256) ||
    !Number.isSafeInteger(c.bytes) ||
    c.bytes < 1 ||
    (c.kind !== 'video' && c.kind !== 'audio')
  )
    return 'Invalid authored speed source identity';
  const p = c.placement;
  const [problem] = validateSpeedCurvePlacement(p);
  if (problem) return problem;
  if (
    !only(p, ['curve', 'source', 'domain', 'durationUs']) ||
    !only(p.source, ['startUs', 'endUs', 'mediaDurationUs', 'direction']) ||
    !only(p.domain, ['start', 'end']) ||
    !only(p.curve, ['version', 'points', 'preservePitch', 'presetId']) ||
    p.curve.points.some((point) => !only(point, ['at', 'speed', 'easing']))
  )
    return 'Unknown authored speed placement fields';
  if (
    clip.durationUs !== p.durationUs ||
    (clip.playbackRate !== undefined && clip.playbackRate !== 1) ||
    (clip.reversed !== undefined && clip.reversed !== false) ||
    c.pitchMode !== (p.curve.preservePitch ? 'preserve' : 'follow-rate')
  )
    return 'Authored speed conflicts with clip timing or pitch';
  const { sourceFrameRate: video, audioSampleRate: audio } = c;
  if (
    (c.kind === 'video' && video === undefined) ||
    (c.kind === 'audio' && audio === undefined) ||
    (video !== undefined &&
      (!only(video, ['num', 'den']) ||
        !Number.isSafeInteger(video.num) ||
        !Number.isSafeInteger(video.den) ||
        video.num <= 0 ||
        video.den <= 0)) ||
    (audio !== undefined && (!Number.isSafeInteger(audio) || audio <= 0))
  )
    return 'Invalid authored speed sampling rate';
  const map = clip.timeRemap;
  if (
    !only(map, ['version', 'direction', 'keyframes']) ||
    !map ||
    map.version !== 2 ||
    map.direction !== p.source.direction ||
    !Array.isArray(map.keyframes) ||
    map.keyframes.length > MAX_SPEED_CURVE_REMAP_KEYS ||
    map.keyframes[0]?.sourceTimeUs !== clip.sourceInUs
  )
    return 'Missing or incompatible authored speed map';
  const edit = resolveSpeedCurveEdit(p, {
    ...(video === undefined ? {} : { sourceFrameRate: video }),
    ...(audio === undefined ? {} : { audioSampleRate: audio }),
  });
  if (!edit.ok) return edit.reason;
  if (
    c.effectiveSpeedScale !== edit.effectiveSpeedScale ||
    edit.remap.keyframes.length !== map.keyframes.length ||
    edit.remap.keyframes.some((key, i) => {
      const actual = map.keyframes[i];
      return (
        !only(actual, ['timeUs', 'sourceTimeUs', 'interpolation']) ||
        actual?.timeUs !== key.timeUs ||
        actual.sourceTimeUs !== key.sourceTimeUs ||
        actual.interpolation !== key.interpolation
      );
    })
  )
    return 'Authored speed metadata does not reproduce the stored time map';
}

export function validateAuthoredSpeedSources(
  timeline: SpikeProject,
  visual: JoyProjectV1,
): readonly string[] {
  const problems: string[] = [];
  for (const composition of Object.values(timeline.compositions))
    for (const track of composition.tracks)
      for (const clip of track.clips) {
        if (clip.kind !== 'video' || clip.speedCurve === undefined) continue;
        const c = clip.speedCurve,
          asset = visual.assets[clip.assetId];
        if (
          !c ||
          !c.placement?.source ||
          !asset ||
          asset.id !== clip.assetId ||
          asset.kind !== c.kind ||
          asset.sha256 !== c.sha256 ||
          asset.bytes !== c.bytes ||
          asset.originalIdentity !== undefined ||
          asset.descriptor?.durationUs !== c.placement.source.mediaDurationUs
        )
          problems.push('Authored speed source changed for clip ' + clip.id);
      }
  return problems;
}
