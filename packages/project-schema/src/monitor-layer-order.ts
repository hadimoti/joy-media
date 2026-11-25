import type { JoyProjectV1, SpikeProject } from './index.js';

const LAYER_ORDER_KEY = 'joy.monitor.layerOrder';

interface LayerOrderDocument {
  readonly version: 1;
  readonly tracks: Readonly<Record<string, readonly string[]>>;
  readonly [extension: string]: unknown;
}

interface RootTrack {
  readonly id: string;
  readonly clips: readonly { readonly id: string }[];
}

function rootTracks(project: JoyProjectV1, timeline: SpikeProject): readonly RootTrack[] {
  const rootId = project.rootCompositionId;
  const root =
    timeline.compositions[rootId] ??
    timeline.compositions.root ??
    Object.values(timeline.compositions)[0];
  return root?.tracks ?? [];
}

function objectByClip(project: JoyProjectV1): Readonly<Record<string, unknown>> {
  const value = project.pluginData?.['joy.clipObjects'];
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

function storedOrder(project: JoyProjectV1): LayerOrderDocument | undefined {
  const raw = project.pluginData?.[LAYER_ORDER_KEY];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const document = raw as Partial<LayerOrderDocument>;
  if (
    document.version !== 1 ||
    document.tracks === null ||
    typeof document.tracks !== 'object' ||
    Array.isArray(document.tracks)
  )
    return undefined;
  return document as LayerOrderDocument;
}

/** Unknown saved order versions are preserved by reads and refused by writes. */
export function hasOpaqueMonitorVisualLayerOrder(project: JoyProjectV1): boolean {
  return (
    Object.hasOwn(project.pluginData ?? {}, LAYER_ORDER_KEY) && storedOrder(project) === undefined
  );
}

/** A malformed saved row must not be silently replaced by a layer edit. */
export function hasMalformedMonitorVisualLayerOrder(
  project: JoyProjectV1,
  timeline: SpikeProject,
  clipId: string,
): boolean {
  const document = storedOrder(project);
  const track = trackForClip(project, timeline, clipId);
  if (document === undefined || track === undefined || !Object.hasOwn(document.tracks, track.id))
    return false;
  const saved: unknown = document.tracks[track.id];
  if (!Array.isArray(saved)) return true;
  return (
    new Set(saved).size !== saved.length ||
    saved.some((entry: unknown) => typeof entry !== 'string' || entry.trim().length === 0)
  );
}

function trackForClip(
  project: JoyProjectV1,
  timeline: SpikeProject,
  clipId: string,
): RootTrack | undefined {
  return rootTracks(project, timeline).find((track) =>
    track.clips.some((clip) => clip.id === clipId),
  );
}

function trackObjectIds(
  project: JoyProjectV1,
  track: RootTrack,
  selectedObjectId: string,
): string[] {
  const bindings = objectByClip(project);
  const allowed = new Set<string>();
  for (const clip of track.clips) {
    const objectId = bindings[clip.id];
    if (typeof objectId === 'string' && Object.hasOwn(project.visualObjects, objectId))
      allowed.add(objectId);
  }
  if (Object.hasOwn(project.visualObjects, selectedObjectId)) allowed.add(selectedObjectId);
  // The renderer walks visualObjects in document order; this is the stable legacy order.
  return Object.keys(project.visualObjects).filter((id) => allowed.has(id));
}

export function monitorVisualLayerOrder(
  project: JoyProjectV1,
  timeline: SpikeProject,
  clipId: string,
  objectId: string,
): readonly string[] {
  const track = trackForClip(project, timeline, clipId);
  if (track === undefined) return [];
  const members = trackObjectIds(project, track, objectId);
  return orderedMembers(storedOrder(project), track.id, members);
}

export function moveMonitorVisualLayer(
  project: JoyProjectV1,
  timeline: SpikeProject,
  clipId: string,
  objectId: string,
  direction: 'forward' | 'backward',
): JoyProjectV1 | undefined {
  if (hasOpaqueMonitorVisualLayerOrder(project)) return undefined;
  if (hasMalformedMonitorVisualLayerOrder(project, timeline, clipId)) return undefined;
  const track = trackForClip(project, timeline, clipId);
  if (track === undefined) return undefined;
  const order = [...monitorVisualLayerOrder(project, timeline, clipId, objectId)];
  const previous = storedOrder(project);
  const index = order.indexOf(objectId);
  const nextIndex = index + (direction === 'forward' ? 1 : -1);
  if (index < 0 || nextIndex < 0 || nextIndex >= order.length) return undefined;
  [order[index], order[nextIndex]] = [order[nextIndex]!, order[index]!];

  const tracks = { ...(previous?.tracks ?? {}), [track.id]: order };
  return {
    ...project,
    pluginData: {
      ...project.pluginData,
      [LAYER_ORDER_KEY]: { ...previous, version: 1, tracks },
    },
  };
}

function orderedMembers(
  document: LayerOrderDocument | undefined,
  trackId: string,
  members: readonly string[],
): string[] {
  const memberSet = new Set(members);
  const stored =
    document !== undefined && Object.hasOwn(document.tracks, trackId)
      ? document.tracks[trackId]
      : undefined;
  const prior = Array.isArray(stored)
    ? stored.filter(
        (entry: unknown): entry is string => typeof entry === 'string' && memberSet.has(entry),
      )
    : [];
  return [...new Set([...prior, ...members])];
}

/** Each persisted rank belongs to one track's z-index band. */
export function monitorVisualLayerFractions(
  project: JoyProjectV1,
  timeline: SpikeProject,
): ReadonlyMap<string, ReadonlyMap<string, number>> {
  const result = new Map<string, ReadonlyMap<string, number>>();
  const document = storedOrder(project);
  if (document === undefined) return result;
  for (const track of rootTracks(project, timeline)) {
    if (!Object.hasOwn(document.tracks, track.id) || !Array.isArray(document.tracks[track.id]))
      continue;
    const order = orderedMembers(document, track.id, trackObjectIds(project, track, ''));
    result.set(
      track.id,
      new Map(order.map((id, index) => [id, ((index + 1) / (order.length + 1)) * 0.5])),
    );
  }
  return result;
}
