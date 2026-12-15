import type { AssetRecordV1, JoyProjectV1, VideoClip } from '@joy-media/project-schema';
import type { SlipClipPayload } from './commands.js';

export function matchesSlipAsset(
  clip: VideoClip,
  source: SlipClipPayload['source'],
  asset: AssetRecordV1 | undefined,
): boolean {
  return (
    source !== undefined &&
    asset !== undefined &&
    asset.id === clip.assetId &&
    (asset.kind === 'video' || asset.kind === 'audio') &&
    asset.kind === source.kind &&
    asset.originalIdentity === undefined &&
    asset.sha256 === source.sha256 &&
    asset.bytes === source.bytes &&
    asset.descriptor?.durationUs === source.durationUs
  );
}

/** Mirror an exact Slip in saved representations without manufacturing a placement. */
export function projectSlipClip(
  project: JoyProjectV1,
  {
    compositionId,
    trackId,
    clipId,
    before,
    newSourceInUs,
    source,
    omitUniversalSourceIn,
  }: SlipClipPayload,
): JoyProjectV1 | undefined {
  if (before.kind === 'video' && !matchesSlipAsset(before, source, project.assets[before.assetId]))
    return;
  const oldSourceInUs = before.kind === 'video' ? before.sourceInUs : before.childOffsetUs;
  const sourceId = before.kind === 'video' ? before.assetId : before.compositionId;
  const document = project.universalTimeline;
  const items = document?.items.filter(
    (item) => item.id === clipId && item.compositionId === compositionId,
  );
  const item = items?.[0];
  if (omitUniversalSourceIn && (item === undefined || newSourceInUs !== 0)) return;
  if (
    item !== undefined &&
    (items?.length !== 1 ||
      item.trackId !== trackId ||
      item.source.kind !== (before.kind === 'video' ? 'asset' : 'composition') ||
      item.source.id !== sourceId ||
      item.startUs !== before.startUs ||
      item.durationUs !== before.durationUs ||
      (item.sourceInUs ?? 0) !== oldSourceInUs)
  )
    return;

  const composition = project.compositions[compositionId];
  const creativeMatches = composition?.tracks.flatMap((track) =>
    track.clips.filter((clip) => clip.id === clipId),
  );
  const creative = creativeMatches?.[0];
  if (
    creative !== undefined &&
    (creativeMatches?.length !== 1 ||
      creative.startUs !== before.startUs ||
      creative.durationUs !== before.durationUs ||
      !(
        (creative.kind === 'video' &&
          before.kind === 'video' &&
          creative.assetId === sourceId &&
          creative.sourceInUs === oldSourceInUs &&
          (creative.playbackRate ?? 1) === 1 &&
          creative.reversed !== true) ||
        (creative.kind === 'composition' &&
          before.kind === 'composition' &&
          creative.compositionId === sourceId &&
          creative.childOffsetUs === oldSourceInUs)
      ))
  )
    return;

  let projected = project;
  if (document !== undefined && item !== undefined) {
    const updated = { ...item, sourceInUs: newSourceInUs };
    if (omitUniversalSourceIn) Reflect.deleteProperty(updated, 'sourceInUs');
    projected = {
      ...projected,
      universalTimeline: {
        ...document,
        items: document.items.map((row) => (row === item ? updated : row)),
      },
    };
  }
  if (composition !== undefined && creative !== undefined) {
    const updated =
      creative.kind === 'video'
        ? { ...creative, sourceInUs: newSourceInUs }
        : { ...creative, childOffsetUs: newSourceInUs };
    projected = {
      ...projected,
      compositions: {
        ...projected.compositions,
        [compositionId]: {
          ...composition,
          tracks: composition.tracks.map((track) =>
            track.clips.includes(creative)
              ? { ...track, clips: track.clips.map((clip) => (clip === creative ? updated : clip)) }
              : track,
          ),
        },
      },
    };
  }
  return projected;
}
