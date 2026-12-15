import {
  type CompositionV1,
  type JoyProjectV1,
  type SpikeProject,
  type UniversalTimelineDocument,
  type UniversalTimelineItem,
  type VideoClip,
  CLASSIC_CAPTION_ASSET_ID,
  CLASSIC_CAPTION_KIND_MAP_KEY,
  CLASSIC_CLIP_OBJECT_MAP_KEY,
  isUnresolvedImportAssetId,
  normalizeUniversalTimeline,
} from '@joy-media/project-schema';
import type { TrimSourceAuthority } from './commands.js';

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

function boundAuthoredComposition(
  before: SpikeProject | undefined,
  compositionId: string,
  trackId: string,
  clip: VideoClip,
) {
  const composition = before?.compositions[compositionId];
  const matches = composition?.tracks.flatMap((track) =>
    track.clips.filter((item) => item.id === clip.id).map((item) => ({ trackId: track.id, item })),
  );
  const match = matches?.[0];
  if (
    matches?.length === 1 &&
    match?.trackId === trackId &&
    match.item.kind === 'video' &&
    match.item.assetId === clip.assetId
  )
    return composition;
}

const effectTargetKey = 'joy.effectLayerTargets';
const adjustmentTargets = new Set(['video', 'overlay', 'scene3d']);
const otherElementKinds = new Set([
  'text',
  'caption',
  'motion',
  'effect',
  'filter',
  'adjust',
  'html-scene',
  'audio',
]);
const legacyAudioToken =
  /(?:^|[^a-z0-9])(voice|audio|vo|sfx|music|aiff|wav|mp3|m4a)(?:$|[^a-z0-9])/i;

function isAuthoredAdjustmentTarget(project: JoyProjectV1, target: VideoClip): boolean {
  const kind = recordString(project.pluginData[CLASSIC_CAPTION_KIND_MAP_KEY], target.id);
  if (kind !== undefined) {
    if (adjustmentTargets.has(kind)) return true;
    if (otherElementKinds.has(kind)) return false;
  }
  const objectId = recordString(project.pluginData[CLASSIC_CLIP_OBJECT_MAP_KEY], target.id);
  return (
    (objectId === undefined || project.visualObjects[objectId]?.kind !== 'html-scene') &&
    !legacyAudioToken.test(`${target.id}\0${target.assetId}`)
  );
}

/** Derive authored non-file authority from the saved placement and its paired bindings. */
export function savedTrimSourceAuthority(
  visual: JoyProjectV1,
  before?: SpikeProject,
): TrimSourceAuthority {
  return ({ compositionId, trackId, clipId }, clip) => {
    if (clip.id !== clipId) return;
    const asset = visual.assets[clip.assetId];
    const kind = recordString(visual.pluginData[CLASSIC_CAPTION_KIND_MAP_KEY], clipId);
    const nonFile =
      asset?.kind === 'other' &&
      asset.id === clip.assetId &&
      !isUnresolvedImportAssetId(asset.id) &&
      asset.originalIdentity === undefined &&
      asset.descriptor?.durationUs === undefined;
    if (kind === 'caption') {
      // A head extension moves the Spike clip before adjusting its end.
      const original =
        before === undefined
          ? clip
          : before.compositions[compositionId]?.tracks
              .find((row) => row.id === trackId)
              ?.clips.find((item) => item.id === clipId);
      return nonFile &&
        original?.kind === 'video' &&
        original.assetId === clip.assetId &&
        classicCaptionBinding(visual, compositionId, trackId, original)
        ? 'authored'
        : 'unverified';
    }
    const title = asset === undefined && clip.assetId.startsWith('joy.text:');
    const html = clip.assetId.startsWith('html-scene:') && (asset === undefined || nonFile);
    if (!title && !html && asset?.kind !== 'other') return;
    const bindings = visual.pluginData[CLASSIC_CLIP_OBJECT_MAP_KEY];
    const objectId = recordString(bindings, clipId);
    const object = objectId === undefined ? undefined : visual.visualObjects[objectId];
    const composition = boundAuthoredComposition(before, compositionId, trackId, clip);
    if (kind === 'adjust' || kind === 'effect' || kind === 'filter') {
      const targetId =
        objectId === undefined
          ? undefined
          : recordString(visual.pluginData[effectTargetKey], objectId);
      const targets = composition?.tracks.flatMap((track) =>
        track.clips.filter((item) => item.id === targetId),
      );
      const target = targets?.[0];
      return nonFile &&
        object?.kind === 'null' &&
        object.id === objectId &&
        object.assetId === clip.assetId &&
        targets?.length === 1 &&
        target?.kind === 'video' &&
        target.id !== clipId &&
        visual.assets[target.assetId]?.kind !== 'audio' &&
        isAuthoredAdjustmentTarget(visual, target)
        ? 'authored'
        : 'unverified';
    }
    const items = visual.universalTimeline?.items.filter((item) => item.id === clipId) ?? [];
    const item = items[0];
    const paired =
      items.length === 1 &&
      item?.compositionId === compositionId &&
      item.trackId === trackId &&
      item.source.kind === 'object' &&
      item.source.id === objectId;
    const scene =
      html &&
      object?.kind === 'html-scene' &&
      object.id === objectId &&
      object.scenePackageId &&
      clip.assetId === `html-scene:${object.scenePackageId}`;
    const text = object?.kind === 'text' && object.id === objectId;
    if (
      paired &&
      ((title && text && item.elementKind === 'text') ||
        (scene && item.elementKind === 'html-scene'))
    )
      return 'authored';
    // Older authored placements have only a Spike row and a clip-to-object binding.
    if (asset?.kind !== 'other') return;
    if (kind !== 'text' && kind !== 'motion' && kind !== 'scene3d' && !html) return 'unverified';
    if (
      !nonFile ||
      !composition ||
      !object ||
      object.id !== objectId ||
      !bindings ||
      typeof bindings !== 'object' ||
      Array.isArray(bindings) ||
      Object.values(bindings).filter((id) => id === objectId).length !== 1 ||
      (object.assetId !== undefined && object.assetId !== asset.id) ||
      (items.length !== 0 && (!paired || item.elementKind !== kind))
    )
      return 'unverified';
    if ((kind === 'text' && text) || (kind === 'scene3d' && scene)) return 'authored';
    return kind === 'motion' &&
      object.kind === 'shape' &&
      Object.values(object.animations ?? {}).some((curve) => (curve?.keyframes.length ?? 0) > 1)
      ? 'authored'
      : 'unverified';
  };
}
