import type { ArtifactStore } from '@joy-media/commands';
import type {
  AssetRecordV1,
  JoyProjectV1,
  LookInstancesDocument,
  SpikeProject,
  WorkflowGraphV2,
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
  },
): PortableProjectDocumentBundle {
  const { timeline, visual, graph, artifacts, lookInstances } = pkg.documents;
  const { projectId, title, timestamp, assetIdMap } = target;
  const replacements = {
    [pkg.source.id]: projectId,
    [timeline.id]: projectId,
    [visual.id]: projectId,
    ...assetIdMap,
  };
  const replace = (id: string) => (Object.hasOwn(replacements, id) ? replacements[id]! : id);
  return {
    timeline: { ...remapJson(timeline, replace), id: projectId },
    visual: {
      ...remapJson(visual, replace),
      id: projectId,
      title,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    ...(graph === undefined ? {} : { graph: remapJson(graph, replace) }),
    ...(artifacts === undefined ? {} : { artifacts: remapJson(artifacts, replace) }),
    ...(lookInstances === undefined || Object.keys(lookInstances.instances).length === 0
      ? {}
      : { lookInstances: { ...remapJson(lookInstances, replace), id: projectId } }),
  };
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

function remapJson<T>(value: T, replace: (id: string) => string): T {
  if (typeof value === 'string') return replace(value) as T;
  if (Array.isArray(value)) return value.map((item) => remapJson(item, replace)) as T;
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [replace(key), remapJson(item, replace)]),
    ) as T;
  }
  return value;
}
