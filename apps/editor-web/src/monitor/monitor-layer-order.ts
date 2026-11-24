import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';

const LAYER_ORDER_KEY = 'joy.monitor.layerOrder';

interface LayerOrderDocument {
  readonly version: 1;
  readonly tracks: Readonly<Record<string, readonly string[]>>;
}

interface RootTrack {
  readonly id: string;
  readonly clips: readonly { readonly id: string }[];
}

function rootTracks(project: JoyProjectV1, timeline: SpikeProject): readonly RootTrack[] {
  const rootId = project.rootCompositionId;
  const root = timeline.compositions[rootId] ?? timeline.compositions.root;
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
    if (typeof objectId === 'string' && project.visualObjects[objectId] !== undefined)
      allowed.add(objectId);
  }
  if (project.visualObjects[selectedObjectId] !== undefined) allowed.add(selectedObjectId);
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
  const memberSet = new Set(members);
  const persisted = storedOrder(project)?.tracks[track.id];
  const order = persisted?.filter((id) => memberSet.has(id)) ?? [];
  for (const id of members) if (!order.includes(id)) order.push(id);
  return order;
}

export function moveMonitorVisualLayer(
  project: JoyProjectV1,
  timeline: SpikeProject,
  clipId: string,
  objectId: string,
  direction: 'forward' | 'backward',
): JoyProjectV1 | undefined {
  const track = trackForClip(project, timeline, clipId);
  if (track === undefined) return undefined;
  const order = [...monitorVisualLayerOrder(project, timeline, clipId, objectId)];
  const index = order.indexOf(objectId);
  const nextIndex = index + (direction === 'forward' ? 1 : -1);
  if (index < 0 || nextIndex < 0 || nextIndex >= order.length) return undefined;
  [order[index], order[nextIndex]] = [order[nextIndex]!, order[index]!];

  const previous = storedOrder(project);
  const tracks = { ...(previous?.tracks ?? {}), [track.id]: order };
  return {
    ...project,
    pluginData: {
      ...project.pluginData,
      [LAYER_ORDER_KEY]: { version: 1, tracks },
    },
  };
}

/** Fractional ranks stay inside the track's existing z-index band. */
export function monitorVisualLayerFractions(
  project: JoyProjectV1,
  timeline: SpikeProject,
): Readonly<Record<string, number>> {
  const document = storedOrder(project);
  if (document === undefined) return {};
  const fractions: Record<string, number> = {};
  for (const track of rootTracks(project, timeline)) {
    const persisted = document.tracks[track.id];
    if (persisted === undefined) continue;
    const members = trackObjectIds(project, track, '');
    const memberSet = new Set(members);
    const order = persisted.filter((id) => memberSet.has(id));
    for (const id of members) if (!order.includes(id)) order.push(id);
    order.forEach((id, index) => {
      // Leave a full 0.5-unit gap before the next timeline track.
      fractions[id] = ((index + 1) / (order.length + 1)) * 0.5;
    });
  }
  return fractions;
}
