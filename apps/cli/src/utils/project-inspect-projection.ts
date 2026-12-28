import type { JoyProjectV1 } from '@joy-media/project-schema';

export interface InspectTrackLike {
  readonly id: string;
  readonly kind?: string | undefined;
  readonly family?: string | undefined;
  readonly clips: readonly {
    readonly id: string;
    readonly kind: string;
    readonly assetId?: string | undefined;
    readonly visualObjectId?: string | undefined;
    readonly startUs: number;
    readonly durationUs: number;
  }[];
}

export interface ProjectedInspectClip {
  readonly id: string;
  readonly compositionId: string;
  readonly trackId: string;
  readonly kind: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly visualObjectId?: string;
}

export interface ProjectedInspectVisualObject {
  readonly id: string;
  readonly kind: string;
  readonly text?: string;
  readonly clipId?: string;
  readonly trackId?: string;
  readonly startUs?: number;
  readonly durationUs?: number;
}

function asStringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string' && entry.length > 0) out[key] = entry;
  }
  return out;
}

/**
 * Shared projection for `joy_project_inspect`, `joy_discover_targets`, and `CLI project inspect --json`.
 * Derives true clip `kind` (`audio`, `image`, `text`, `video`, `caption`, `scene`) and bidirectional
 * `clip <-> visualObjectId` bindings so callers never have to guess `"media-controller-<clipId>"`.
 */
export function projectInspectClipsAndObjects(
  visual: JoyProjectV1,
  tracksSource: readonly InspectTrackLike[],
  compositionId: string,
): {
  readonly clips: readonly ProjectedInspectClip[];
  readonly visualObjects: readonly ProjectedInspectVisualObject[];
} {
  const pluginData = (visual.pluginData ?? {}) as Record<string, unknown>;
  const clipObjectsSources = [
    asStringRecord(pluginData['joy.clipObjects']),
    asStringRecord(pluginData['joy.timeline.clipObjects.v1']),
    asStringRecord(pluginData['joy.timelineElementObjects']),
  ];
  const elementKinds = asStringRecord(pluginData['joy.timelineElementKinds']);

  const universalItemByClipId = new Map<
    string,
    {
      readonly elementKind?: string;
      readonly objectId?: string;
      readonly trackId: string;
      readonly startUs: number;
      readonly durationUs: number;
    }
  >();
  const bindingByObjectId = new Map<
    string,
    {
      readonly clipId: string;
      readonly trackId: string;
      readonly startUs: number;
      readonly durationUs: number;
    }
  >();

  for (const item of visual.universalTimeline?.items ?? []) {
    const objectId = item.source.kind === 'object' ? item.source.id : undefined;
    universalItemByClipId.set(item.id, {
      ...(item.elementKind === undefined ? {} : { elementKind: item.elementKind }),
      ...(objectId === undefined ? {} : { objectId }),
      trackId: item.trackId,
      startUs: item.startUs,
      durationUs: item.durationUs,
    });
  }

  const resolveVisualObjectId = (clip: InspectTrackLike['clips'][number]): string | undefined => {
    const candidates: (string | undefined)[] = [
      typeof clip.visualObjectId === 'string' ? clip.visualObjectId : undefined,
      ...clipObjectsSources.map((source) => source[clip.id]),
      universalItemByClipId.get(clip.id)?.objectId,
      `media-controller-${clip.id}`,
    ];
    for (const candidate of candidates) {
      if (candidate !== undefined && Object.hasOwn(visual.visualObjects, candidate)) {
        return candidate;
      }
    }
    return undefined;
  };

  const clips: ProjectedInspectClip[] = [];
  for (const track of tracksSource) {
    const isAudioTrack = track.family === 'audio' || track.kind === 'audio';
    for (const clip of track.clips) {
      const candidateObjectId = resolveVisualObjectId(clip);
      const boundObj =
        candidateObjectId !== undefined ? visual.visualObjects[candidateObjectId] : undefined;
      const asset =
        typeof clip.assetId === 'string' && Object.hasOwn(visual.assets, clip.assetId)
          ? visual.assets[clip.assetId]
          : undefined;
      const elementKind = elementKinds[clip.id] ?? universalItemByClipId.get(clip.id)?.elementKind;

      let resolvedKind: string;
      if (clip.kind === 'caption' || elementKind === 'caption') {
        resolvedKind = 'caption';
      } else if (clip.kind === 'audio') {
        resolvedKind = 'audio';
      } else if (elementKind === 'text' || boundObj?.kind === 'text') {
        resolvedKind = 'text';
      } else if (elementKind === 'scene' || elementKind === 'scene3d' || clip.kind === 'scene') {
        resolvedKind = 'scene';
      } else if (asset?.kind === 'audio' || isAudioTrack) {
        resolvedKind = 'audio';
      } else if (asset?.kind === 'image' || boundObj?.kind === 'image') {
        resolvedKind = 'image';
      } else if (asset?.kind === 'video') {
        resolvedKind = 'video';
      } else {
        resolvedKind = clip.kind;
      }

      const visualObjectId =
        resolvedKind !== 'audio' && candidateObjectId !== undefined ? candidateObjectId : undefined;
      if (visualObjectId !== undefined && !bindingByObjectId.has(visualObjectId)) {
        bindingByObjectId.set(visualObjectId, {
          clipId: clip.id,
          trackId: track.id,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
        });
      }

      clips.push({
        id: clip.id,
        compositionId,
        trackId: track.id,
        kind: resolvedKind,
        startUs: clip.startUs,
        durationUs: clip.durationUs,
        ...(visualObjectId === undefined ? {} : { visualObjectId }),
      });
    }
  }

  for (const item of visual.universalTimeline?.items ?? []) {
    if (
      item.source.kind === 'object' &&
      Object.hasOwn(visual.visualObjects, item.source.id) &&
      !bindingByObjectId.has(item.source.id)
    ) {
      bindingByObjectId.set(item.source.id, {
        clipId: item.id,
        trackId: item.trackId,
        startUs: item.startUs,
        durationUs: item.durationUs,
      });
    }
  }

  const visualObjects: ProjectedInspectVisualObject[] = Object.values(visual.visualObjects).map(
    (obj) => {
      const binding = bindingByObjectId.get(obj.id);
      return {
        id: obj.id,
        kind: obj.kind,
        ...(obj.text === undefined ? {} : { text: obj.text }),
        ...(binding === undefined
          ? {}
          : {
              clipId: binding.clipId,
              trackId: binding.trackId,
              startUs: binding.startUs,
              durationUs: binding.durationUs,
            }),
      };
    },
  );

  return { clips, visualObjects };
}
