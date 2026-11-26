import {
  decodeColorLutReference,
  type AssetRecordV1,
  type JoyProjectV1,
  type SpikeProject,
  type WorkflowGraphV2,
} from '@joy-media/project-schema';
import type { ArtifactStore } from '@joy-media/commands';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import { readTimelineElementKindMap } from './timeline-element-kind.js';
import { textTemplateById } from './text-template-catalog.js';

/** The media kinds a file-backed asset can have. */
export type MediaKind = 'video' | 'image' | 'audio';
const ANY_MEDIA: readonly MediaKind[] = ['video', 'image', 'audio'];

/**
 * One place that uses an asset id as media, and the kinds of asset that place can show. Every slot
 * here is one that recovery re-points (media-replacement), so what the list finds is what moves.
 */
export interface AssetUse {
  readonly slot:
    | 'timeline-clip'
    | 'audio-source'
    | 'visual-object'
    | 'visual-composition-clip'
    | 'universal-item';
  /** The clip, object or item id that holds the reference. */
  readonly holderId: string;
  readonly accepts: readonly MediaKind[];
}

/** A stable label for a use, as shown to the user and in recovery results. */
export function useLabel(use: AssetUse): string {
  return `${use.slot}:${use.holderId}`;
}

/** Proven file-free text presentations, keyed by a globally unambiguous timeline clip id. */
export function intrinsicTextPresentations(
  project: SpikeProject,
  visual: JoyProjectV1 | undefined,
): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  if (visual === undefined || visual.pluginData === undefined) return result;
  const occurrences = new Map<
    string,
    { readonly compositionId: string; readonly trackId: string; readonly assetId: string } | null
  >();
  for (const composition of Object.values(project.compositions))
    for (const track of composition.tracks)
      for (const clip of track.clips) {
        if (clip.kind !== 'video') continue;
        occurrences.set(
          clip.id,
          occurrences.has(clip.id)
            ? null
            : { compositionId: composition.id, trackId: track.id, assetId: clip.assetId },
        );
      }
  const items = new Map<
    string,
    NonNullable<JoyProjectV1['universalTimeline']>['items'][number] | null
  >();
  for (const item of visual.universalTimeline?.items ?? [])
    items.set(item.id, items.has(item.id) ? null : item);
  const mirrors = new Map<string, { compositionId: string; assetId: string }[]>();
  for (const composition of Object.values(visual.compositions ?? {}))
    for (const track of composition.tracks)
      for (const clip of track.clips)
        if (clip.kind === 'video') {
          const entries = mirrors.get(clip.id) ?? [];
          entries.push({ compositionId: composition.id, assetId: clip.assetId });
          mirrors.set(clip.id, entries);
        }
  const kinds = readTimelineElementKindMap(visual);
  const bindings = visual.pluginData['joy.clipObjects'];
  if (bindings === null || typeof bindings !== 'object' || Array.isArray(bindings)) return result;
  const clipObjects = bindings as Readonly<Record<string, unknown>>;
  for (const [clipId, occurrence] of occurrences) {
    if (occurrence === null || !occurrence.assetId.startsWith('joy.text:')) continue;
    const templateId = occurrence.assetId.slice('joy.text:'.length);
    if (
      textTemplateById(templateId) === undefined ||
      Object.hasOwn(visual.assets ?? {}, occurrence.assetId)
    )
      continue;
    const item = items.get(clipId);
    if (
      item === undefined ||
      item === null ||
      item.compositionId !== occurrence.compositionId ||
      item.trackId !== occurrence.trackId ||
      item.elementKind !== 'text' ||
      item.source.kind !== 'object' ||
      kinds[clipId] !== 'text' ||
      clipObjects[clipId] !== item.source.id
    )
      continue;
    const object = visual.visualObjects?.[item.source.id];
    if (object?.kind !== 'text' || object.assetId !== undefined) continue;
    if (
      (mirrors.get(clipId) ?? []).some(
        (mirror) =>
          mirror.compositionId !== occurrence.compositionId ||
          mirror.assetId !== occurrence.assetId,
      )
    )
      continue;
    result.set(clipId, occurrence.assetId);
  }
  return result;
}

/** Refuse ID-wide replacement if any text signal could identify a presentation using this ID. */
export function hasPotentialTextPresentation(
  project: SpikeProject,
  visual: JoyProjectV1,
  assetId: string,
): boolean {
  if (!assetId.startsWith('joy.text:')) return false;
  const kinds = visual.pluginData === undefined ? {} : readTimelineElementKindMap(visual);
  const rawBindings = visual.pluginData?.['joy.clipObjects'];
  const bindings =
    rawBindings !== null && typeof rawBindings === 'object' && !Array.isArray(rawBindings)
      ? (rawBindings as Readonly<Record<string, unknown>>)
      : {};
  const textItems = new Set(
    (visual.universalTimeline?.items ?? [])
      .filter((item) => item.elementKind === 'text' && item.source.kind === 'object')
      .map((item) => item.id),
  );
  for (const composition of [
    ...Object.values(project.compositions),
    ...Object.values(visual.compositions ?? {}),
  ])
    for (const track of composition.tracks)
      for (const clip of track.clips) {
        if (clip.kind !== 'video' || clip.assetId !== assetId) continue;
        const objectId = bindings[clip.id];
        if (
          kinds[clip.id] === 'text' ||
          textItems.has(clip.id) ||
          (typeof objectId === 'string' && visual.visualObjects?.[objectId]?.kind === 'text')
        )
          return true;
      }
  return false;
}

/**
 * Every asset id used as media, with ALL of its uses (one id can be a clip, an image object and
 * a universal-timeline item at once). Timeline clips and their audio sources are the enabled clips
 * reachable from the root timeline, as the player sees them; the visual document's objects, visual
 * composition clips, embedded audio sources and universal-timeline asset items are all included.
 */
export function collectAssetUses(
  project: SpikeProject,
  audioClipSources: Readonly<Record<string, { readonly sourceAssetId?: string } | undefined>> = {},
  visual?: JoyProjectV1,
): ReadonlyMap<string, readonly AssetUse[]> {
  const uses = new Map<string, AssetUse[]>();
  const add = (assetId: string, use: AssetUse): void => {
    const list = uses.get(assetId);
    if (list === undefined) uses.set(assetId, [use]);
    else if (!list.some((known) => known.slot === use.slot && known.holderId === use.holderId))
      list.push(use);
  };
  const intrinsicText = intrinsicTextPresentations(project, visual);
  const isBoundTextPresentation = (clip: { readonly id: string; readonly assetId: string }) =>
    intrinsicText.get(clip.id) === clip.assetId;
  for (const clip of flattenRootTimelineVideoClips(project, undefined, visual)) {
    // A timeline clip shows whatever file its asset is (a still or an audio file plays as a clip).
    if (!isBoundTextPresentation(clip))
      add(clip.assetId, { slot: 'timeline-clip', holderId: clip.id, accepts: ANY_MEDIA });
    const audioAssetId = audioClipSources[clip.id]?.sourceAssetId;
    if (audioAssetId !== undefined)
      add(audioAssetId, { slot: 'audio-source', holderId: clip.id, accepts: ['audio', 'video'] });
  }
  for (const object of Object.values(visual?.visualObjects ?? {})) {
    if (object.assetId === undefined) continue;
    add(object.assetId, {
      slot: 'visual-object',
      holderId: object.id,
      // An image object draws a picture; a controller or other object only follows its asset.
      accepts: object.kind === 'image' ? ['image'] : ANY_MEDIA,
    });
  }
  for (const composition of Object.values(visual?.compositions ?? {}))
    for (const track of composition.tracks)
      for (const clip of track.clips)
        if (clip.kind === 'video' && !isBoundTextPresentation(clip))
          add(clip.assetId, {
            slot: 'visual-composition-clip',
            holderId: clip.id,
            accepts: ANY_MEDIA,
          });
  for (const item of visual?.universalTimeline?.items ?? []) {
    if (item.source.kind !== 'asset') continue;
    add(item.source.id, {
      slot: 'universal-item',
      holderId: item.id,
      accepts:
        item.elementKind === 'audio'
          ? ['audio', 'video']
          : item.elementKind === 'image'
            ? ['image']
            : ANY_MEDIA,
    });
  }
  return uses;
}

/** The uses that cannot show an asset of this kind. */
export function kindConflicts(
  kind: AssetRecordV1['kind'],
  uses: readonly AssetUse[],
): readonly AssetUse[] {
  return uses.filter((use) => !(use.accepts as readonly string[]).includes(kind));
}

/**
 * The kind a use-only (undeclared) asset must have to satisfy every use, or undefined when no kind
 * satisfies them all. The most specific use leads: an audio source asks for audio, an image object
 * for an image; uses that take any media read as video.
 */
export function kindForUses(uses: readonly AssetUse[]): MediaKind | undefined {
  const fitting = ANY_MEDIA.filter((kind) => uses.every((use) => use.accepts.includes(kind)));
  const narrowest = [...uses].sort((a, b) => a.accepts.length - b.accepts.length)[0];
  return narrowest?.accepts.find((kind) => fitting.includes(kind)) ?? fitting[0];
}

/**
 * Every place recovery re-points for an asset id, over the whole documents (every timeline
 * composition and track, not only what is reachable): the exact scope of repointClipsTransaction
 * and repointVisualDocument, so a recovery result can say what moved.
 */
export function repointableUseLabels(
  timeline: SpikeProject,
  visual: JoyProjectV1,
  assetId: string,
): readonly string[] {
  const labels: string[] = [];
  for (const composition of Object.values(timeline.compositions ?? {}))
    for (const track of composition.tracks)
      for (const clip of track.clips)
        if (clip.kind === 'video' && clip.assetId === assetId)
          labels.push(`timeline-clip:${clip.id}`);
  for (const object of Object.values(visual.visualObjects ?? {}))
    if (object.assetId === assetId) labels.push(`visual-object:${object.id}`);
  for (const composition of Object.values(visual.compositions ?? {}))
    for (const track of composition.tracks)
      for (const clip of track.clips)
        if (clip.kind === 'video' && clip.assetId === assetId)
          labels.push(`visual-composition-clip:${clip.id}`);
  for (const [clipId, config] of Object.entries(visual.audio?.clips ?? {}))
    if (config.sourceAssetId === assetId) labels.push(`audio-source:${clipId}`);
  for (const item of visual.universalTimeline?.items ?? [])
    if (item.source.kind === 'asset' && item.source.id === assetId)
      labels.push(`universal-item:${item.id}`);
  return labels;
}

/** True when a value (a graph node's free-form config) holds the id as a string anywhere inside. */
function holdsString(value: unknown, needle: string, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === 'string') return value === needle;
  if (Array.isArray(value)) return value.some((item) => holdsString(item, needle, depth + 1));
  if (typeof value === 'object' && value !== null)
    return Object.values(value).some((item) => holdsString(item, needle, depth + 1));
  return false;
}

/**
 * Uses of an asset id that recovery deliberately does not re-point: LUT references (the project
 * grade, clip grades and LUT animation keys), artifact content references (current and version
 * history) and workflow-graph node configuration. They record what was produced or graded from the
 * original, so they keep naming it; the list and the recovery result report them so nothing is
 * changed silently. Generation provenance is not a use elsewhere: the schema binds it to its own
 * record (generatedAssetId must equal the record's id), so it stays with the original record.
 */
export function unsupportedUseLabels(
  assetId: string,
  visual: JoyProjectV1,
  artifacts?: ArtifactStore,
  graph?: WorkflowGraphV2,
): readonly string[] {
  const labels: string[] = [];
  const gradeLut = (grade: JoyProjectV1['colorGrade']): string | undefined =>
    grade !== undefined && 'version' in grade && grade.version === 2
      ? grade.lut?.assetId
      : undefined;
  if (gradeLut(visual.colorGrade) === assetId) labels.push('lut:project-grade');
  for (const [clipId, grade] of Object.entries(visual.clipColorGrades ?? {}))
    if (gradeLut(grade) === assetId) labels.push(`lut:clip-grade:${clipId}`);
  for (const [animationId, animation] of Object.entries(visual.propertyAnimations ?? {})) {
    if (animation.binding.propertyId !== 'lut.reference' || animation.value.kind !== 'string')
      continue;
    if (
      animation.value.keys.some(
        (key) =>
          typeof key.value === 'string' && decodeColorLutReference(key.value)?.assetId === assetId,
      )
    )
      labels.push(`lut:animation:${animationId}`);
  }
  for (const [key, artifact] of Object.entries(artifacts?.artifacts ?? {}))
    if (artifact.contentRef.type === 'asset' && artifact.contentRef.assetId === assetId)
      labels.push(`artifact:${key}`);
  for (const [key, versions] of Object.entries(artifacts?.versions ?? {}))
    if (
      versions.some(
        (version) => version.contentRef.type === 'asset' && version.contentRef.assetId === assetId,
      )
    )
      labels.push(`artifact-version:${key}`);
  for (const node of graph?.nodes ?? [])
    if (holdsString(node.config, assetId)) labels.push(`graph:${node.id}`);
  return labels;
}
