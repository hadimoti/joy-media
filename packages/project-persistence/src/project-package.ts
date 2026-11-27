import type { ArtifactStore } from '@joy-media/commands';
import {
  decodeColorLutReference,
  encodeColorLutReference,
  type AssetRecordV1,
  type JoyProjectV1,
  type LookInstancesDocument,
  type SpikeProject,
  type WorkflowGraphV2,
} from '@joy-media/project-schema';

/** Versioned, self-describing editable project interchange format. */
export const PROJECT_PACKAGE_FORMAT = 'joy-media-project' as const;
export const PROJECT_PACKAGE_SCHEMA_VERSION = 1 as const;
/** The app name the package writer records. */
export const PROJECT_PACKAGE_APP = 'JOY Media' as const;
/** Packages written before the rename say this; the reader still accepts them. */
export const LEGACY_PROJECT_PACKAGE_APP = 'JOY Studio' as const;

export interface ProjectDocumentBundle {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly graph?: WorkflowGraphV2;
  readonly artifacts?: ArtifactStore;
  readonly lookInstances: LookInstancesDocument;
}

/** Package readers preserve the pre-Looks v1 shape, where this document was absent. */
export type PortableProjectDocumentBundle = Omit<ProjectDocumentBundle, 'lookInstances'> & {
  readonly lookInstances?: LookInstancesDocument;
};

export interface PortableMediaEntry {
  readonly asset: AssetRecordV1;
  readonly status: 'embedded' | 'missing';
  readonly dataBase64?: string;
  readonly missingReason?: 'unavailable' | 'size-limit' | 'integrity-mismatch';
}

export interface PortableProjectPackageV1 {
  readonly format: typeof PROJECT_PACKAGE_FORMAT;
  readonly schemaVersion: typeof PROJECT_PACKAGE_SCHEMA_VERSION;
  /** Written as JOY Media. JOY Studio is the name of packages exported before the rename. */
  readonly app: typeof PROJECT_PACKAGE_APP | typeof LEGACY_PROJECT_PACKAGE_APP;
  readonly exportedAt: string;
  readonly source: {
    readonly id: string;
    readonly title: string;
    readonly createdAt: string;
    readonly updatedAt: string;
  };
  readonly documents: PortableProjectDocumentBundle;
  readonly media: readonly PortableMediaEntry[];
}

/** A package produced by the current writer always contains Look Instances. */
export type EmittedProjectPackageV1 = Omit<PortableProjectPackageV1, 'documents'> & {
  readonly documents: ProjectDocumentBundle;
};

export function serializeProjectPackage(pkg: PortableProjectPackageV1): string {
  return JSON.stringify(pkg);
}

/** Move portable documents into a new project scope without changing object or clip identity. */
export function remapPortableProjectDocuments(
  pkg: PortableProjectPackageV1,
  target: {
    readonly projectId: string;
    readonly title: string;
    readonly timestamp: string;
    readonly assetIdMap: Readonly<Record<string, string>>;
    /** Resolve a typed asset reference that was absent from the supplied map. */
    readonly resolveUnmappedAssetId?: (id: string) => string;
  },
): PortableProjectDocumentBundle {
  const { timeline, visual, graph, artifacts, lookInstances } = pkg.documents;
  const { projectId, title, timestamp, assetIdMap } = target;
  const remapAssetId = (id: string) =>
    Object.hasOwn(assetIdMap, id) ? assetIdMap[id]! : (target.resolveUnmappedAssetId?.(id) ?? id);
  const remappedTimeline: SpikeProject = {
    ...timeline,
    id: projectId,
    compositions: Object.fromEntries(
      Object.entries(timeline.compositions).map(([compositionKey, composition]) => [
        compositionKey,
        {
          ...composition,
          tracks: composition.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.kind === 'video' ? { ...clip, assetId: remapAssetId(clip.assetId) } : clip,
            ),
          })),
        },
      ]),
    ),
  };
  const remappedVisualAssets = Object.fromEntries(
    Object.entries(visual.assets).map(([assetKey, asset]) => {
      const id = remapAssetId(asset.id);
      return [
        Object.hasOwn(assetIdMap, assetKey) ? remapAssetId(assetKey) : assetKey,
        {
          ...asset,
          id,
          ...(asset.generationProvenance === undefined
            ? {}
            : {
                generationProvenance: {
                  ...asset.generationProvenance,
                  generatedAssetId: remapAssetId(asset.generationProvenance.generatedAssetId),
                },
              }),
        },
      ];
    }),
  );
  const remappedVisualCompositions = Object.fromEntries(
    Object.entries(visual.compositions).map(([compositionKey, composition]) => [
      compositionKey,
      {
        ...composition,
        tracks: composition.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) =>
            clip.kind === 'video' ? { ...clip, assetId: remapAssetId(clip.assetId) } : clip,
          ),
        })),
      },
    ]),
  );
  const remappedVisualObjects = Object.fromEntries(
    Object.entries(visual.visualObjects).map(([objectKey, object]) => [
      objectKey,
      object.assetId === undefined ? object : { ...object, assetId: remapAssetId(object.assetId) },
    ]),
  );
  const remappedAudio =
    visual.audio === undefined
      ? undefined
      : {
          ...visual.audio,
          clips: Object.fromEntries(
            Object.entries(visual.audio.clips).map(([clipKey, clip]) => [
              clipKey,
              clip.sourceAssetId === undefined
                ? clip
                : { ...clip, sourceAssetId: remapAssetId(clip.sourceAssetId) },
            ]),
          ),
        };
  const remappedUniversalTimeline =
    visual.universalTimeline === undefined
      ? undefined
      : {
          ...visual.universalTimeline,
          items: visual.universalTimeline.items.map((item) => ({
            ...item,
            source:
              item.source.kind === 'asset'
                ? { ...item.source, id: remapAssetId(item.source.id) }
                : item.source,
          })),
        };
  const remappedPropertyAnimations =
    visual.propertyAnimations === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(visual.propertyAnimations).map(([animationId, animation]) => [
            animationId,
            animation.binding.propertyId === 'lut.reference' && animation.value.kind === 'string'
              ? {
                  ...animation,
                  value: {
                    ...animation.value,
                    keys: animation.value.keys.map((key) => ({
                      ...key,
                      value:
                        typeof key.value === 'string'
                          ? remapEncodedColorLutReference(key.value, remapAssetId)
                          : key.value,
                    })),
                  },
                }
              : animation,
          ]),
        );
  const remappedVisual: JoyProjectV1 = {
    ...visual,
    id: projectId,
    title,
    createdAt: timestamp,
    updatedAt: timestamp,
    assets: remappedVisualAssets,
    compositions: remappedVisualCompositions,
    ...(remappedPropertyAnimations === undefined
      ? {}
      : { propertyAnimations: remappedPropertyAnimations }),
    ...(visual.colorGrade === undefined
      ? {}
      : { colorGrade: remapColorGradeLut(visual.colorGrade, remapAssetId) }),
    ...(visual.clipColorGrades === undefined
      ? {}
      : {
          clipColorGrades: Object.fromEntries(
            Object.entries(visual.clipColorGrades).map(([clipId, grade]) => [
              clipId,
              remapColorGradeLut(grade, remapAssetId),
            ]),
          ),
        }),
    visualObjects: remappedVisualObjects,
    ...(remappedAudio === undefined ? {} : { audio: remappedAudio }),
    ...(remappedUniversalTimeline === undefined
      ? {}
      : { universalTimeline: remappedUniversalTimeline }),
  };
  const remappedArtifacts =
    artifacts === undefined
      ? undefined
      : {
          artifacts: Object.fromEntries(
            Object.entries(artifacts.artifacts).map(([artifactKey, artifact]) => [
              artifactKey,
              artifact.contentRef.type === 'asset'
                ? {
                    ...artifact,
                    contentRef: {
                      ...artifact.contentRef,
                      assetId: remapAssetId(artifact.contentRef.assetId),
                    },
                  }
                : artifact,
            ]),
          ),
          versions: Object.fromEntries(
            Object.entries(artifacts.versions).map(([artifactKey, versions]) => [
              artifactKey,
              versions.map((version) =>
                version.contentRef.type === 'asset'
                  ? {
                      ...version,
                      contentRef: {
                        ...version.contentRef,
                        assetId: remapAssetId(version.contentRef.assetId),
                      },
                    }
                  : version,
              ),
            ]),
          ),
        };
  const remappedLookInstances =
    lookInstances === undefined ? undefined : { ...lookInstances, id: projectId };
  return {
    timeline: remappedTimeline,
    visual: remappedVisual,
    ...(graph === undefined ? {} : { graph }),
    ...(remappedArtifacts === undefined ? {} : { artifacts: remappedArtifacts }),
    ...(remappedLookInstances === undefined ||
    Object.keys(remappedLookInstances.instances).length === 0
      ? {}
      : { lookInstances: remappedLookInstances }),
  };
}

function remapEncodedColorLutReference(
  value: string,
  remapAssetId: (id: string) => string,
): string {
  const reference = decodeColorLutReference(value);
  if (reference === undefined || reference.assetId === undefined) return value;
  return encodeColorLutReference({
    ...reference,
    assetId: remapAssetId(reference.assetId),
    intensity: 1,
  });
}

function remapColorGradeLut<T extends JoyProjectV1['colorGrade']>(
  grade: T,
  remapAssetId: (id: string) => string,
): T {
  if (
    grade === undefined ||
    !('version' in grade) ||
    grade.version !== 2 ||
    grade.lut?.assetId === undefined
  )
    return grade;
  return {
    ...grade,
    lut: { ...grade.lut, assetId: remapAssetId(grade.lut.assetId) },
  } as T;
}

export function parseProjectPackage(value: unknown): PortableProjectPackageV1 {
  if (!isRecord(value)) throw new Error('This file is not a JOY project package.');
  if (value.format !== PROJECT_PACKAGE_FORMAT || value.schemaVersion !== 1)
    throw new Error('Unsupported JOY project package version.');
  if (
    (value.app !== PROJECT_PACKAGE_APP && value.app !== LEGACY_PROJECT_PACKAGE_APP) ||
    !isRecord(value.source) ||
    !isRecord(value.documents)
  )
    throw new Error('JOY project package metadata is invalid.');
  if (!isRecord(value.source) || typeof value.source.id !== 'string')
    throw new Error('JOY project package has no source project identity.');
  if (!isRecord(value.documents.timeline) || !isRecord(value.documents.visual))
    throw new Error('JOY project package is missing editable documents.');
  if (value.documents.lookInstances !== undefined && !isRecord(value.documents.lookInstances))
    throw new Error('JOY project package has an invalid Look Instances document.');
  if (!Array.isArray(value.media)) throw new Error('JOY project package has no media manifest.');
  for (const media of value.media) {
    if (!isRecord(media) || !isRecord(media.asset) || typeof media.asset.id !== 'string')
      throw new Error('JOY project package contains an invalid media manifest entry.');
    if (media.status !== 'embedded' && media.status !== 'missing')
      throw new Error('JOY project package contains an invalid media status.');
    if (media.status === 'embedded' && typeof media.dataBase64 !== 'string')
      throw new Error('JOY project package contains an embedded asset without bytes.');
  }
  return value as unknown as PortableProjectPackageV1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
