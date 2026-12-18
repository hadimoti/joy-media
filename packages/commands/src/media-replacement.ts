import {
  decodeColorLutReference,
  type AssetRecordV1,
  type JoyProjectV1,
  type SpikeProject,
  type WorkflowGraphV2,
} from '@joy-media/project-schema';
import type { CommandTransaction } from './history.js';
import type { SpikeCommand } from './commands.js';
import type { ArtifactStore } from './artifact-commands.js';
import { planCurveAssetReplacement } from './speed-curve-lifecycle.js';

/**
 * Every video clip, in every composition and track, that references `fromAssetId`,
 * repointed at `toAssetId`. The transaction is one undo step.
 * When `assets` is supplied and a clip carries authored `speedCurve` metadata,
 * `planCurveAssetReplacement` recompiles compatible replacements or explicitly
 * invalidates stale curve metadata (4C.2-05).
 */
export function repointClipsTransaction(
  project: SpikeProject,
  fromAssetId: string,
  toAssetId: string,
  label: string,
  assets?: Readonly<Record<string, AssetRecordV1>>,
): CommandTransaction {
  const commands: SpikeCommand[] = [];
  const nextAsset = assets?.[toAssetId];
  for (const composition of Object.values(project.compositions)) {
    for (const track of composition.tracks) {
      for (const clip of track.clips) {
        if (clip.kind !== 'video' || clip.assetId !== fromAssetId) continue;
        if (clip.speedCurve !== undefined && assets !== undefined) {
          const target = { compositionId: composition.id, trackId: track.id, clipId: clip.id };
          const plan = planCurveAssetReplacement(
            target,
            clip,
            nextAsset ?? { id: toAssetId, kind: 'video', displayName: toAssetId },
          );
          commands.push(plan.command);
          continue;
        }
        commands.push({
          type: 'timeline.setClipAsset',
          payload: {
            compositionId: composition.id,
            trackId: track.id,
            clipId: clip.id,
            assetId: toAssetId,
          },
        });
      }
    }
  }
  return { label, commands };
}

/**
 * The visual document with every place that uses `fromAssetId` as media pointed at `toAssetId`:
 * image and controller objects, video clips of the visual compositions, audio-lane sources and the
 * universal timeline's asset items (the same places a package import remaps). Asset records,
 * generation provenance, artifact and graph references and LUT references are left unchanged:
 * they record what was produced or graded, and the original record stays in the project. Returns
 * the document unchanged, by reference, when nothing used the asset.
 */
export function repointVisualDocument(
  visual: JoyProjectV1,
  fromAssetId: string,
  toAssetId: string,
): JoyProjectV1 {
  let changed = false;
  const swap = <T>(value: T, uses: boolean, next: () => T): T => {
    if (!uses) return value;
    changed = true;
    return next();
  };
  // A partial document (an older or test-built one) may lack a map; a missing map is left absent.
  const visualObjects = Object.fromEntries(
    Object.entries(visual.visualObjects ?? {}).map(([id, object]) => [
      id,
      swap(object, object.assetId === fromAssetId, () => ({ ...object, assetId: toAssetId })),
    ]),
  );
  const compositions = Object.fromEntries(
    Object.entries(visual.compositions ?? {}).map(([id, composition]) => [
      id,
      {
        ...composition,
        tracks: composition.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) =>
            swap(clip, clip.kind === 'video' && clip.assetId === fromAssetId, () => ({
              ...clip,
              assetId: toAssetId,
            })),
          ),
        })),
      },
    ]),
  ) as JoyProjectV1['compositions'];
  const audio =
    visual.audio === undefined
      ? undefined
      : {
          ...visual.audio,
          clips: Object.fromEntries(
            Object.entries(visual.audio.clips).map(([clipId, config]) => [
              clipId,
              swap(config, config.sourceAssetId === fromAssetId, () => ({
                ...config,
                sourceAssetId: toAssetId,
              })),
            ]),
          ),
        };
  const universalTimeline =
    visual.universalTimeline === undefined
      ? undefined
      : {
          ...visual.universalTimeline,
          items: visual.universalTimeline.items.map((item) =>
            swap(item, item.source.kind === 'asset' && item.source.id === fromAssetId, () => ({
              ...item,
              source: { ...item.source, id: toAssetId },
            })),
          ),
        };
  if (!changed) return visual;
  return {
    ...visual,
    ...(visual.visualObjects === undefined ? {} : { visualObjects }),
    ...(visual.compositions === undefined ? {} : { compositions }),
    ...(audio === undefined ? {} : { audio }),
    ...(universalTimeline === undefined ? {} : { universalTimeline }),
  };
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
