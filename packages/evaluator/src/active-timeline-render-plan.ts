import {
  normalizeUniversalTimeline,
  sourceTimeAtVideoClipTime,
  type Clip,
  type JoyProjectV1,
  type SpikeProject,
  type TimeUs,
  type TimelineElementKind,
  type UniversalTimelineItem,
  type VideoClip,
} from '@joy-media/project-schema';

export interface ActiveTimelineRenderItem extends UniversalTimelineItem {
  /** Persisted track order (ascending is bottom-to-top). */
  readonly trackOrder: number;
  /** Stable order for overlapping items on the same track. */
  readonly withinTrackOrder: number;
  /** Higher values render later/on top. */
  readonly zIndex: number;
  readonly objectId?: string;
  readonly assetId?: string;
}

export interface ActiveTimelineRenderPlan {
  readonly compositionId: string;
  readonly timeUs: TimeUs;
  readonly items: readonly ActiveTimelineRenderItem[];
  readonly diagnostics: readonly string[];
}

export interface ActiveTimelineRenderPlanOptions {
  readonly elementKindByClipId?: Readonly<Record<string, TimelineElementKind>>;
  readonly objectIdByClipId?: Readonly<Record<string, string>>;
}

interface IndexedRenderItem {
  readonly item: ActiveTimelineRenderItem;
  readonly startUs: number;
  readonly endUs: number;
  readonly sourceOrder: number;
}

/**
 * Immutable render-pass-scoped timeline index created once per immutable project snapshot.
 * Holds sorted interval metadata and prefix max end times for O(log N + K) frame lookups
 * without any global or cross-edit cache (preserving CAS undo safety).
 */
export interface ActiveTimelineRenderPlanIndex {
  /** Exact project reference this index was built from (for caller identity checks). */
  readonly project: SpikeProject | JoyProjectV1;
  readonly compositionId: string;
  readonly items: readonly IndexedRenderItem[];
  readonly prefixMaxEndUs: Float64Array;
  readonly staticDiagnostics: readonly string[];
}

/**
 * Precomputes tracks, deck rows, normalized timeline items, and sorted interval bounds
 * once for a single immutable render pass.
 */
export function createActiveTimelineRenderPlanIndex(
  project: SpikeProject | JoyProjectV1,
  options: ActiveTimelineRenderPlanOptions = {},
): ActiveTimelineRenderPlanIndex {
  const indexed: IndexedRenderItem[] = [];
  let staticDiagnostics: readonly string[] = [];
  let compositionId = project.rootCompositionId;

  if (project.schemaVersion === 1) {
    const composition = project.compositions[project.rootCompositionId];
    if (composition === undefined) {
      return {
        project,
        compositionId: project.rootCompositionId,
        items: [],
        prefixMaxEndUs: new Float64Array(0),
        staticDiagnostics: [`Missing root composition ${project.rootCompositionId}`],
      };
    }
    compositionId = composition.id;
    const trackById = new Map(composition.tracks.map((track) => [track.id, track] as const));
    const deckRowByTrackId = new Map<
      string,
      NonNullable<JoyProjectV1['timelineTrackDeck']>['rows'][number]
    >();
    const trackRows = project.timelineTrackDeck?.rows ?? [];
    for (const row of trackRows) {
      if (row.compositionId === composition.id && !deckRowByTrackId.has(row.trackId)) {
        deckRowByTrackId.set(row.trackId, row);
      }
    }
    const familyForTrack = (trackId: string) => {
      const track = trackById.get(trackId);
      const deckFamily = deckRowByTrackId.get(trackId)?.family;
      return deckFamily ?? track?.family ?? (track?.kind === 'audio' ? 'audio' : 'visual');
    };
    const soloForTrack = (trackId: string) => {
      const track = trackById.get(trackId);
      const deckSolo = deckRowByTrackId.get(trackId)?.solo;
      return deckSolo ?? track?.solo === true;
    };
    let hasVisualSolo = false;
    for (const trackId of trackById.keys()) {
      if (familyForTrack(trackId) === 'visual' && soloForTrack(trackId)) {
        hasVisualSolo = true;
        break;
      }
    }
    if (!hasVisualSolo) {
      for (const trackId of deckRowByTrackId.keys()) {
        if (familyForTrack(trackId) === 'visual' && soloForTrack(trackId)) {
          hasVisualSolo = true;
          break;
        }
      }
    }

    const normalized = normalizeUniversalTimeline(project);
    staticDiagnostics = normalized.diagnostics.map(
      (diagnostic) => `${diagnostic.code}: ${diagnostic.message}`,
    );
    const orderSet = new Set<number>();
    for (const item of normalized.items) orderSet.add(item.trackOrder);
    const orders = [...orderSet].sort((a, b) => a - b);
    const orderIndex = new Map(orders.map((order, index) => [order, index]));

    for (const item of normalized.items) {
      if (item.compositionId !== composition.id) continue;
      const family = familyForTrack(item.trackId);
      if (
        !item.trackEnabled ||
        family === 'audio' ||
        (hasVisualSolo && !soloForTrack(item.trackId))
      )
        continue;
      const elementKind = options.elementKindByClipId?.[item.id] ?? item.elementKind;
      if (elementKind === 'audio') continue;
      const zIndex = (orderIndex.get(item.trackOrder) ?? 0) + 1;
      const renderItem: ActiveTimelineRenderItem = {
        ...item,
        elementKind,
        zIndex,
        ...(item.source.kind === 'object' ? { objectId: item.source.id } : {}),
        ...(item.source.kind === 'asset' ? { assetId: item.source.id } : {}),
        ...(options.objectIdByClipId?.[item.id] === undefined
          ? {}
          : { objectId: options.objectIdByClipId[item.id] }),
      };
      indexed.push({
        item: renderItem,
        startUs: item.startUs,
        endUs: item.startUs + item.durationUs,
        sourceOrder: indexed.length,
      });
    }
  } else {
    const composition = project.compositions[project.rootCompositionId];
    if (composition === undefined) {
      return {
        project,
        compositionId: project.rootCompositionId,
        items: [],
        prefixMaxEndUs: new Float64Array(0),
        staticDiagnostics: [`Missing root composition ${project.rootCompositionId}`],
      };
    }
    compositionId = composition.id;
    const minOrder = composition.tracks.reduce((min, track) => Math.min(min, track.order), 0);
    const hasVisualSolo = composition.tracks.some(
      (track) => track.family !== 'audio' && track.solo === true,
    );
    const sortedTracks = [...composition.tracks].sort(
      (a, b) => a.order - b.order || a.id.localeCompare(b.id),
    );
    for (const track of sortedTracks) {
      if (!track.enabled || track.family === 'audio' || (hasVisualSolo && track.solo !== true))
        continue;
      const withinTrack = [...track.clips].sort(
        (a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id),
      );
      for (let withinTrackOrder = 0; withinTrackOrder < withinTrack.length; withinTrackOrder++) {
        const clip = withinTrack[withinTrackOrder]!;
        const item = itemFromClip(
          clip,
          composition.id,
          track.id,
          track.order,
          minOrder,
          withinTrackOrder,
          options,
        );
        if (item === undefined || item.elementKind === 'audio') continue;
        indexed.push({
          item,
          startUs: clip.startUs,
          endUs: clip.startUs + clip.durationUs,
          sourceOrder: indexed.length,
        });
      }
    }
  }

  indexed.sort(
    (a, b) =>
      a.startUs - b.startUs ||
      a.item.zIndex - b.item.zIndex ||
      a.item.withinTrackOrder - b.item.withinTrackOrder,
  );
  const prefixMaxEndUs = new Float64Array(indexed.length);
  let runningMax = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < indexed.length; i += 1) {
    const endUs = indexed[i]!.endUs;
    if (endUs > runningMax) runningMax = endUs;
    prefixMaxEndUs[i] = runningMax;
  }

  return {
    project,
    compositionId,
    items: indexed,
    prefixMaxEndUs,
    staticDiagnostics,
  };
}

/** O(log N + K) active-layer lookup against an immutable render-pass index. */
export function queryActiveTimelineRenderPlan(
  index: ActiveTimelineRenderPlanIndex,
  timeUs: TimeUs,
): ActiveTimelineRenderPlan {
  const indexed = index.items;
  const count = indexed.length;
  if (count === 0) {
    return {
      compositionId: index.compositionId,
      timeUs,
      items: [],
      diagnostics: index.staticDiagnostics,
    };
  }

  // Binary search for first index with startUs > timeUs.
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (indexed[mid]!.startUs <= timeUs) lo = mid + 1;
    else hi = mid;
  }

  const activeEntries: IndexedRenderItem[] = [];
  const prefixMax = index.prefixMaxEndUs;
  for (let i = lo - 1; i >= 0; i -= 1) {
    if (prefixMax[i]! <= timeUs) break;
    const entry = indexed[i]!;
    if (entry.endUs > timeUs) {
      activeEntries.push(entry);
    }
  }

  if (activeEntries.length > 1) {
    activeEntries.sort(
      (left, right) =>
        left.item.zIndex - right.item.zIndex ||
        left.item.withinTrackOrder - right.item.withinTrackOrder ||
        left.sourceOrder - right.sourceOrder,
    );
  }

  return {
    compositionId: index.compositionId,
    timeUs,
    items: activeEntries.map((entry) => entry.item),
    diagnostics: index.staticDiagnostics,
  };
}

/**
 * Pure active-layer projection shared by monitor/export adapters. Legacy
 * schema-0 clips remain readable; element capabilities are supplied by the
 * caller rather than inferred from track names or asset IDs.
 */
export function buildActiveTimelineRenderPlan(
  project: SpikeProject | JoyProjectV1,
  timeUs: TimeUs,
  options: ActiveTimelineRenderPlanOptions = {},
): ActiveTimelineRenderPlan {
  if (project.schemaVersion === 1) return buildV1Plan(project, timeUs, options);
  const composition = project.compositions[project.rootCompositionId];
  if (composition === undefined)
    return {
      compositionId: project.rootCompositionId,
      timeUs,
      items: [],
      diagnostics: [`Missing root composition ${project.rootCompositionId}`],
    };

  const minOrder = composition.tracks.reduce((min, track) => Math.min(min, track.order), 0);
  const hasVisualSolo = composition.tracks.some(
    (track) => track.family !== 'audio' && track.solo === true,
  );
  const diagnostics: string[] = [];
  const items: ActiveTimelineRenderItem[] = [];
  for (const track of [...composition.tracks].sort(
    (a, b) => a.order - b.order || a.id.localeCompare(b.id),
  )) {
    // Audio belongs to the mixer, never the visual compositor.  Older projects
    // may not yet carry `family`, so the item-level explicit kind below remains
    // the compatibility fallback.
    if (!track.enabled || track.family === 'audio' || (hasVisualSolo && track.solo !== true))
      continue;
    const withinTrack = [...track.clips].sort(
      (a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id),
    );
    withinTrack.forEach((clip, withinTrackOrder) => {
      if (timeUs < clip.startUs || timeUs >= clip.startUs + clip.durationUs) return;
      const item = itemFromClip(
        clip,
        composition.id,
        track.id,
        track.order,
        minOrder,
        withinTrackOrder,
        options,
      );
      if (item === undefined) diagnostics.push(`Unsupported active clip ${clip.id}`);
      else if (item.elementKind === 'audio') return;
      else items.push(item);
    });
  }
  return {
    compositionId: composition.id,
    timeUs,
    // Lower tracks enter first; the top track is composited last.
    items: items.sort((a, b) => a.zIndex - b.zIndex || a.withinTrackOrder - b.withinTrackOrder),
    diagnostics,
  };
}

function buildV1Plan(
  project: JoyProjectV1,
  timeUs: TimeUs,
  options: ActiveTimelineRenderPlanOptions,
): ActiveTimelineRenderPlan {
  const composition = project.compositions[project.rootCompositionId];
  if (composition === undefined) {
    return {
      compositionId: project.rootCompositionId,
      timeUs,
      items: [],
      diagnostics: [`Missing root composition ${project.rootCompositionId}`],
    };
  }
  const trackById = new Map(composition.tracks.map((track) => [track.id, track] as const));
  const deckRowByTrackId = new Map<
    string,
    NonNullable<JoyProjectV1['timelineTrackDeck']>['rows'][number]
  >();
  const trackRows = project.timelineTrackDeck?.rows ?? [];
  for (const row of trackRows) {
    if (row.compositionId === composition.id && !deckRowByTrackId.has(row.trackId)) {
      deckRowByTrackId.set(row.trackId, row);
    }
  }
  const familyForTrack = (trackId: string) => {
    const track = trackById.get(trackId);
    const deckFamily = deckRowByTrackId.get(trackId)?.family;
    return deckFamily ?? track?.family ?? (track?.kind === 'audio' ? 'audio' : 'visual');
  };
  const soloForTrack = (trackId: string) => {
    const track = trackById.get(trackId);
    const deckSolo = deckRowByTrackId.get(trackId)?.solo;
    return deckSolo ?? track?.solo === true;
  };
  let hasVisualSolo = false;
  for (const trackId of trackById.keys()) {
    if (familyForTrack(trackId) === 'visual' && soloForTrack(trackId)) {
      hasVisualSolo = true;
      break;
    }
  }
  if (!hasVisualSolo) {
    for (const trackId of deckRowByTrackId.keys()) {
      if (familyForTrack(trackId) === 'visual' && soloForTrack(trackId)) {
        hasVisualSolo = true;
        break;
      }
    }
  }
  const normalized = normalizeUniversalTimeline(project);
  const diagnostics = normalized.diagnostics.map(
    (diagnostic) => `${diagnostic.code}: ${diagnostic.message}`,
  );
  const orderSet = new Set<number>();
  for (const item of normalized.items) orderSet.add(item.trackOrder);
  const orders = [...orderSet].sort((a, b) => a - b);
  const orderIndex = new Map(orders.map((order, index) => [order, index]));
  const items: ActiveTimelineRenderItem[] = [];
  for (const item of normalized.items) {
    // A project may contain nested compositions. The root render plan owns
    // only the root composition's timeline items; child compositions are
    // resolved by their parent composition renderer and must not leak into
    // the root at their own local timestamps.
    if (item.compositionId !== composition.id) continue;
    const family = familyForTrack(item.trackId);
    if (!item.trackEnabled || family === 'audio' || (hasVisualSolo && !soloForTrack(item.trackId)))
      continue;
    if (timeUs < item.startUs || timeUs >= item.startUs + item.durationUs) continue;
    const elementKind = options.elementKindByClipId?.[item.id] ?? item.elementKind;
    if (elementKind === 'audio') continue;
    const zIndex = (orderIndex.get(item.trackOrder) ?? 0) + 1;
    items.push({
      ...item,
      elementKind,
      zIndex,
      ...(item.source.kind === 'object' ? { objectId: item.source.id } : {}),
      ...(item.source.kind === 'asset' ? { assetId: item.source.id } : {}),
      ...(options.objectIdByClipId?.[item.id] === undefined
        ? {}
        : { objectId: options.objectIdByClipId[item.id] }),
    });
  }
  return {
    compositionId: composition.id,
    timeUs,
    items: items.sort(
      (left, right) => left.zIndex - right.zIndex || left.withinTrackOrder - right.withinTrackOrder,
    ),
    diagnostics,
  };
}

function itemFromClip(
  clip: Clip,
  compositionId: string,
  trackId: string,
  trackOrder: number,
  minOrder: number,
  withinTrackOrder: number,
  options: ActiveTimelineRenderPlanOptions,
): ActiveTimelineRenderItem | undefined {
  const elementKind =
    options.elementKindByClipId?.[clip.id] ?? (clip.kind === 'video' ? 'video' : 'composition');
  const objectId = options.objectIdByClipId?.[clip.id];
  const source =
    clip.kind === 'video'
      ? { kind: 'asset' as const, id: clip.assetId }
      : { kind: 'composition' as const, id: clip.compositionId };
  return {
    id: clip.id,
    compositionId,
    trackId,
    elementKind,
    startUs: clip.startUs,
    durationUs: clip.durationUs,
    source,
    ...(clip.kind === 'video' ? { sourceInUs: sourceTimeAtVideoClipTime(clip, clip.startUs) } : {}),
    trackOrder,
    withinTrackOrder,
    zIndex: trackOrder - minOrder + 1,
    ...(objectId === undefined ? {} : { objectId }),
    ...(clip.kind === 'video' ? { assetId: clip.assetId } : {}),
  };
}

export function isVideoRenderItem(
  item: ActiveTimelineRenderItem,
): item is ActiveTimelineRenderItem & {
  readonly elementKind: 'video';
  readonly assetId: string;
} {
  return item.elementKind === 'video' && item.assetId !== undefined;
}

export type { TimelineElementKind, UniversalTimelineItem };
export type { VideoClip };
