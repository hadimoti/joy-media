import type { AssetRecordV1, JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import type { CommandTransaction, SpikeCommand } from '@joy-media/commands';
import { sha256OfBlob } from './blob-sha256.js';
import { assetMediaMimeType } from './asset-mime-type.js';

export { sha256OfBlob };

/**
 * Builds the record for a replacement asset. It carries its own checksum and
 * length, so it verifies on its own. The original record is never modified.
 */
export async function buildReplacementAsset(
  original: AssetRecordV1,
  replacementId: string,
  file: Blob,
): Promise<AssetRecordV1> {
  return {
    id: replacementId,
    kind: original.kind,
    displayName: `${original.displayName} (replacement)`,
    sha256: await sha256OfBlob(file),
    bytes: file.size,
    descriptor: {
      ...(original.descriptor ?? {}),
      mimeType: assetMediaMimeType(original.kind, [file.type, original.descriptor?.mimeType]),
    },
  };
}

/**
 * Every video clip, in every composition and track, that references `fromAssetId`,
 * repointed at `toAssetId`. The transaction is one undo step.
 */
export function repointClipsTransaction(
  project: SpikeProject,
  fromAssetId: string,
  toAssetId: string,
  label: string,
): CommandTransaction {
  const commands: SpikeCommand[] = [];
  for (const composition of Object.values(project.compositions)) {
    for (const track of composition.tracks) {
      for (const clip of track.clips) {
        if (clip.kind !== 'video' || clip.assetId !== fromAssetId) continue;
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
              source: { kind: 'asset' as const, id: toAssetId },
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
