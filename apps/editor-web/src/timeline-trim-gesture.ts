import type { AssetRecordV1, SpikeProject } from '@joy-media/project-schema';
import { timelineCompositionView } from './timeline-composition-view.js';
import type { TimelineMediaCacheScope } from './timeline-media-cache-scope.js';

interface SourceView {
  readonly offline?: ReadonlySet<string> | undefined;
  readonly masks?: Readonly<Record<string, string>> | undefined;
  readonly project: SpikeProject;
  readonly assets: Readonly<Record<string, AssetRecordV1>> | undefined;
  readonly scope: TimelineMediaCacheScope;
  readonly revision: string | undefined;
  readonly compositionId: string;
  readonly instancePath: readonly string[];
}

/** Called only at the two ends of a gesture. A display label or waveform is
 * never evidence for a media ID, duration, linked member or occurrence. */
export function trimGestureKey(view: SourceView, clipId: string): string | undefined {
  const { project, compositionId, instancePath, assets, scope, revision } = view;
  const occurrence = timelineCompositionView(project, compositionId, instancePath);
  if (!occurrence) return;
  const { composition } = occurrence;
  const matches = composition.tracks.flatMap((track) =>
    track.clips.filter((c) => c.id === clipId).map((clip) => ({ track, clip })),
  );
  if (matches.length !== 1) return;
  const { clip, track } = matches[0]!;
  if (
    track.locked ||
    project.linkGroups?.some(
      (group) => group.compositionId === compositionId && group.clipIds.includes(clipId),
    )
  )
    return;
  const asset = clip.kind === 'video' ? assets?.[clip.assetId] : undefined;
  if (asset && (clip.kind !== 'video' || asset.id !== clip.assetId)) return;
  const maskId = view.masks?.[clipId];
  const mask = maskId === undefined ? undefined : assets?.[maskId];
  if (mask && mask.id !== maskId) return;
  const media =
    clip.kind === 'video'
      ? [
          scope.assetKey(clip.assetId),
          view.offline?.has(clip.assetId) ?? false,
          maskId,
          maskId === undefined ? undefined : scope.assetKey(maskId),
          maskId === undefined ? undefined : (view.offline?.has(maskId) ?? false),
          mask?.sha256,
          mask?.kind,
          mask?.bytes,
          mask?.originalIdentity?.state,
          mask?.descriptor?.durationUs,
          asset?.sha256,
          asset?.bytes,
          asset?.kind,
          asset?.descriptor?.durationUs,
          asset?.originalIdentity?.state,
        ]
      : undefined;
  // Roll and ripple depend on adjacent cuts. The editor revision also covers
  // companion document changes and edits undone before pointer release.
  const cuts = track.clips.map((c) => [c.id, c.startUs, c.durationUs]);
  return JSON.stringify([
    project.id,
    revision,
    compositionId,
    instancePath,
    occurrence.rootOffsetUs,
    occurrence.playableRootStartUs,
    occurrence.playableRootEndUs,
    composition.frameRate,
    track.id,
    cuts,
    clip,
    media,
  ]);
}
