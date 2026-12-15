import type { TrimSourceAuthority } from '@joy-media/commands';
import {
  type JoyProjectV1,
  type VideoClip,
  type SpikeProject,
  type CompositionV1,
  type UniversalTimelineDocument,
  type UniversalTimelineItem,
  CLASSIC_CAPTION_ASSET_ID,
  CLASSIC_CAPTION_KIND_MAP_KEY,
  CLASSIC_CLIP_OBJECT_MAP_KEY,
  normalizeUniversalTimeline,
} from '@joy-media/project-schema';
import { readVideoMaskSourceMap } from './masking.js';
export function recordString(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = (value as Record<string, unknown>)[key];
  return typeof entry === 'string' ? entry : undefined;
}

export function classicCaptionBinding(
  project: JoyProjectV1,
  compositionId: string,
  trackId: string,
  clip: VideoClip,
):
  | {
      projectComposition: CompositionV1;
      visualTrackId: string;
      document: UniversalTimelineDocument;
      boundItem: UniversalTimelineItem;
    }
  | undefined {
  const projectComposition = project.compositions[project.rootCompositionId];
  const visualTracks =
    projectComposition?.tracks.filter((candidate) => candidate.kind === 'caption') ?? [];
  const visualMatches = visualTracks.flatMap((candidate) =>
    candidate.clips
      .filter((candidateClip) => candidateClip.id === clip.id)
      .map((candidateClip) => ({ track: candidate, clip: candidateClip })),
  );
  const controllerId = recordString(project.pluginData[CLASSIC_CLIP_OBJECT_MAP_KEY], clip.id);
  const controller = controllerId === undefined ? undefined : project.visualObjects[controllerId];
  const visual = visualMatches.length === 1 ? visualMatches[0] : undefined;
  const visualCaptionDocumentId =
    visual?.clip.kind === 'caption' ? visual.clip.captionDocumentId : undefined;
  const document = normalizeUniversalTimeline(project).document;
  const universal = document.items.filter((item) => item.id === clip.id);
  const boundItem = universal.length === 1 ? universal[0] : undefined;
  const boundDocumentId = boundItem?.source.kind === 'caption' ? boundItem.source.id : undefined;
  const canonicalBinding =
    boundDocumentId !== undefined &&
    clip.assetId === CLASSIC_CAPTION_ASSET_ID &&
    controller?.assetId === CLASSIC_CAPTION_ASSET_ID;
  const legacyBinding =
    ((boundItem?.elementKind === 'video' &&
      boundItem.source.kind === 'asset' &&
      boundItem.source.id === clip.assetId) ||
      (boundItem?.elementKind === 'caption' &&
        boundItem.source.kind === 'caption' &&
        boundItem.source.id === visualCaptionDocumentId)) &&
    controller?.assetId === clip.assetId;
  if (
    !projectComposition ||
    compositionId !== project.rootCompositionId ||
    visual?.clip.kind !== 'caption' ||
    visual.clip.startUs !== clip.startUs ||
    visual.clip.durationUs !== clip.durationUs ||
    visual.clip.captionDocumentId === '' ||
    !project.captionDocuments[visual.clip.captionDocumentId] ||
    controller?.kind !== 'null' ||
    controllerId === undefined ||
    controller.id !== controllerId ||
    boundItem?.compositionId !== compositionId ||
    (canonicalBinding && boundItem.trackId !== trackId) ||
    boundItem.startUs !== clip.startUs ||
    boundItem.durationUs !== clip.durationUs ||
    (!canonicalBinding && !legacyBinding) ||
    (canonicalBinding && clip.assetId !== CLASSIC_CAPTION_ASSET_ID) ||
    (canonicalBinding && boundDocumentId !== visual.clip.captionDocumentId)
  ) {
    return;
  }

  return { projectComposition, visualTrackId: visual.track.id, document, boundItem };
}

/** Resolve per occurrence. A mask projected onto one clip must not change its siblings. */
export function trimSourceAuthority(
  visual: JoyProjectV1,
  offline?: ReadonlySet<string>,
  before?: SpikeProject,
): TrimSourceAuthority {
  const masks = readVideoMaskSourceMap(visual);
  return ({ compositionId, trackId, clipId }, clip) => {
    const mask = masks[clipId];
    if ((mask !== undefined && mask !== clip.assetId) || offline?.has(clip.assetId))
      return 'unverified';
    if (recordString(visual.pluginData[CLASSIC_CAPTION_KIND_MAP_KEY], clipId) === 'caption') {
      const asset = visual.assets[clip.assetId];
      // The first step of a left extension has already moved the Spike clip.
      // Verify its binding against the paired pre-transaction documents.
      const original =
        before === undefined
          ? clip
          : before.compositions[compositionId]?.tracks
              .find((row) => row.id === trackId)
              ?.clips.find((item) => item.id === clipId);
      return clipId === clip.id &&
        asset?.kind === 'other' &&
        asset.id === clip.assetId &&
        asset.originalIdentity === undefined &&
        asset.descriptor?.durationUs === undefined &&
        original?.kind === 'video' &&
        original.assetId === clip.assetId &&
        classicCaptionBinding(visual, compositionId, trackId, original)
        ? 'authored'
        : 'unverified';
    }
    if (visual.assets[clip.assetId] !== undefined || !clip.assetId.startsWith('joy.text:')) return;
    const items = visual.universalTimeline?.items.filter((item) => item.id === clipId);
    if (items?.length !== 1) return;
    const item = items[0]!;
    if (
      item.compositionId !== compositionId ||
      item.trackId !== trackId ||
      item.elementKind !== 'text' ||
      item.source.kind !== 'object'
    )
      return;
    const bindings = visual.pluginData['joy.clipObjects'];
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) return;
    if (
      (bindings as Record<string, unknown>)[clipId] === item.source.id &&
      visual.visualObjects[item.source.id]?.kind === 'text'
    )
      return 'authored';
  };
}
