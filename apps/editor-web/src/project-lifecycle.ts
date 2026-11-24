import type { BrowserKeyValueStore, ProjectDocumentBundle } from '@joy-media/project-persistence';
import { BrowserProjectStore } from '@joy-media/project-persistence';
import {
  CREATIVE_ARTIFACT_LOG_KEY,
  EditorSession,
  LOOK_INSTANCES_LOG_KEY,
  WORKFLOW_GRAPH_LOG_KEY,
} from './editor-session.js';
import { loadAudioStateFrom, removeAudioState, saveAudioStateTo } from './audio-session.js';
import { removeAgentIdempotencyRecords } from './agent-idempotency-store.js';
import { ProjectOperationLedger } from './project-operation-ledger.js';
import {
  purgeCatalogProject,
  projectCardFields,
  restoreCatalogProject,
  trashCatalogProject,
  TIMELINE_LOG_KEY,
  type ProjectCatalogEntry,
  upsertCatalogProject,
  VISUAL_LOG_KEY,
} from './project-catalog.js';
import { seedsForCatalogEntry } from './project-factory.js';
import { removeJoyCodeThreads } from './joy-code-history.js';
import { removeJoyCodeConversationData } from './joy-code-conversation.js';
import {
  joyCodeLocalSessionIndexKey,
  loadJoyCodeLocalSessionProject,
} from './joy-code-session-project.js';
import {
  joyAgentRunCheckpointStorageKey,
  JOY_AGENT_RUN_CHECKPOINT_STORAGE_PREFIX,
} from './joy-agent/run-store.js';
import { joyCodeRunConversationId } from './joy-code-run-scope.js';
import { isSafeJoyAgentRunOpaqueId } from './joy-agent/run-events.js';

export type { ProjectDocumentBundle } from '@joy-media/project-persistence';

export interface DuplicateLocalProjectOptions {
  /** Complete source already resolved by the caller under its project authority. */
  readonly sourceBundle?: ProjectDocumentBundle;
  readonly assetIdMap?: Readonly<Record<string, string>>;
  readonly derivativeIdMap?: Readonly<Record<string, string>>;
  readonly createId?: () => string;
  readonly now?: () => string;
}

export async function renameProject(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
  title: string,
  verifiedSession?: EditorSession,
): Promise<ProjectCatalogEntry> {
  return renameLocalProject(storage, entry, title, verifiedSession);
}

export async function duplicateProject(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
  title: string,
  options?: DuplicateLocalProjectOptions,
): Promise<ProjectCatalogEntry> {
  return duplicateLocalProject(storage, entry, title, options);
}

export async function trashProject(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
): Promise<void> {
  trashLocalProject(storage, entry);
}

export async function restoreProject(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
): Promise<void> {
  restoreLocalProject(storage, entry);
}

export async function purgeProject(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
): Promise<void> {
  purgeLocalProject(storage, entry);
}

export function renameLocalProject(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
  title: string,
  verifiedSession?: EditorSession,
): ProjectCatalogEntry {
  const cleanTitle = requireTitle(title);
  const session = verifiedSession ?? openSession(storage, entry);
  if (verifiedSession !== undefined) {
    assertProjectBinding(
      entry,
      session.timelineProject.id,
      session.visualProject.id,
      session.lookInstances.id,
    );
  }
  session.renameProjectTitle(cleanTitle);
  const next = { ...entry, title: cleanTitle, updatedAt: new Date().toISOString() };
  upsertCatalogProject(storage, next);
  return next;
}

export function duplicateLocalProject(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
  title: string,
  options: DuplicateLocalProjectOptions = {},
): ProjectCatalogEntry {
  const cleanTitle = requireTitle(title);
  const source = options.sourceBundle ?? readProjectBundle(storage, entry);
  if (options.sourceBundle !== undefined) {
    assertProjectBinding(entry, source.timeline.id, source.visual.id, source.lookInstances.id);
  }
  const id = options.createId?.() ?? createProjectId();
  const now = options.now?.() ?? new Date().toISOString();
  const assetIdMap = options.assetIdMap ?? {};
  const derivativeIdMap = options.derivativeIdMap ?? {};
  const timeline = remapProject({ ...source.timeline, id }, assetIdMap, derivativeIdMap);
  const visual = remapProject(
    {
      ...source.visual,
      id,
      title: cleanTitle,
      createdAt: now,
      updatedAt: now,
    },
    assetIdMap,
    derivativeIdMap,
  );
  const graph =
    source.graph === undefined
      ? undefined
      : remapProject(source.graph, assetIdMap, derivativeIdMap);
  const artifacts =
    source.artifacts === undefined
      ? undefined
      : remapProject(source.artifacts, assetIdMap, derivativeIdMap);
  // The Look Instances document is copied with the new project id. Its
  // `entityBindings` name visual-object ids, which a duplicate keeps unchanged,
  // so only the document id itself moves.
  const lookInstances =
    Object.keys(source.lookInstances.instances).length === 0
      ? undefined
      : remapProject({ ...source.lookInstances, id }, assetIdMap, derivativeIdMap);

  // Materialize one clean baseline snapshot for each enabled persistence family.
  new EditorSession(
    storage,
    timeline,
    visual,
    graph === undefined && artifacts === undefined && lookInstances === undefined
      ? {}
      : {
          ...(graph === undefined ? {} : { graph }),
          ...(artifacts === undefined ? {} : { artifacts }),
          ...(lookInstances === undefined ? {} : { lookInstances }),
        },
  );
  saveAudioStateTo(storage, id, loadAudioStateFrom(storage, entry.id));

  const next: ProjectCatalogEntry = {
    id,
    title: cleanTitle,
    createdAt: now,
    updatedAt: now,
    timelineProjectId: id,
    visualProjectId: id,
    // A copy looks like its source until it is saved on its own.
    ...projectCardFields(entry),
  };
  upsertCatalogProject(storage, next);
  return next;
}

export function readProjectBundle(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
): ProjectDocumentBundle {
  const session = openSession(storage, entry);
  if (session.graphDocumentState === 'corrupt' || session.graphDocumentState === 'unreadable')
    throw new Error(
      'The workflow graph log is corrupt or unreadable; restore access or repair it before reading the complete project bundle.',
    );
  if (session.artifactDocumentState === 'corrupt' || session.artifactDocumentState === 'unreadable')
    throw new Error(
      'The creative artifact log is corrupt or unreadable; restore access or repair it before reading the complete project bundle.',
    );
  const bundle: ProjectDocumentBundle = {
    timeline: session.timelineProject,
    visual: session.visualProject,
    lookInstances: session.lookInstances,
  };
  return {
    ...bundle,
    ...(session.graphDocumentState === 'loaded' ? { graph: session.workflowGraph } : {}),
    ...(session.artifactDocumentState === 'loaded' ? { artifacts: session.artifacts } : {}),
  };
}

export function trashLocalProject(storage: BrowserKeyValueStore, entry: ProjectCatalogEntry): void {
  trashCatalogProject(storage, entry.id);
}

export function restoreLocalProject(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
): void {
  restoreCatalogProject(storage, entry.id);
}

export function purgeLocalProject(storage: BrowserKeyValueStore, entry: ProjectCatalogEntry): void {
  const enumerableStorage = storage as BrowserKeyValueStore & {
    readonly length?: number;
    key?: (index: number) => string | null;
  };
  const projectScopes = [...new Set([entry.id, entry.timelineProjectId])];
  const sessionIds = new Set<string>();
  for (const scope of projectScopes) {
    const loaded = loadJoyCodeLocalSessionProject(storage, scope);
    const record =
      loaded.status === 'ready'
        ? loaded.record
        : loaded.status === 'corrupt'
          ? loaded.fallback
          : undefined;
    if (record !== undefined) for (const session of record.sessions) sessionIds.add(session.id);
  }
  for (const scope of projectScopes) {
    storage.removeItem?.(joyCodeLocalSessionIndexKey(scope));
    const protocolSafeScope = isSafeJoyAgentRunOpaqueId(scope);
    storage.removeItem?.(`${JOY_AGENT_RUN_CHECKPOINT_STORAGE_PREFIX}:${encodeURIComponent(scope)}`);
    // Enumerate the exact encoded project prefix even for legacy project IDs
    // that cannot be passed to the strict run-key constructor.
    if (enumerableStorage.key !== undefined && enumerableStorage.length !== undefined) {
      const scopedPrefix = `${JOY_AGENT_RUN_CHECKPOINT_STORAGE_PREFIX}:${encodeURIComponent(scope)}:`;
      for (let index = enumerableStorage.length - 1; index >= 0; index -= 1) {
        const key = enumerableStorage.key(index);
        if (key?.startsWith(scopedPrefix)) storage.removeItem?.(key);
      }
    }
    if (protocolSafeScope)
      for (const sessionId of sessionIds)
        storage.removeItem?.(
          joyAgentRunCheckpointStorageKey(scope, joyCodeRunConversationId(sessionId)),
        );
  }
  new BrowserProjectStore(storage, TIMELINE_LOG_KEY).deleteProject(entry.timelineProjectId);
  new BrowserProjectStore(storage, VISUAL_LOG_KEY).deleteProject(entry.visualProjectId);
  new BrowserProjectStore(storage, WORKFLOW_GRAPH_LOG_KEY).deleteProject(entry.timelineProjectId);
  new BrowserProjectStore(storage, CREATIVE_ARTIFACT_LOG_KEY).deleteProject(
    entry.timelineProjectId,
  );
  new BrowserProjectStore(storage, LOOK_INSTANCES_LOG_KEY).deleteProject(entry.timelineProjectId);
  removeAudioState(storage, entry.id);
  removeAgentIdempotencyRecords(storage, entry.timelineProjectId);
  new ProjectOperationLedger(storage, entry.id).removeAll();
  removeJoyCodeThreads(storage, entry.timelineProjectId);
  removeJoyCodeConversationData(storage, entry.timelineProjectId);
  purgeCatalogProject(storage, entry.id);
}

function openSession(storage: BrowserKeyValueStore, entry: ProjectCatalogEntry): EditorSession {
  const seeds = seedsForCatalogEntry(entry);
  return new EditorSession(storage, seeds.timeline, seeds.visual);
}

function assertProjectBinding(
  entry: ProjectCatalogEntry,
  timelineId: string,
  visualId: string,
  looksId: string,
): void {
  if (
    timelineId !== entry.timelineProjectId ||
    visualId !== entry.visualProjectId ||
    looksId !== timelineId
  ) {
    throw new Error('The selected draft does not match this project binding.');
  }
}

function requireTitle(title: string): string {
  const clean = title.trim();
  if (clean.length === 0) throw new Error('Project name cannot be empty.');
  return clean;
}

function createProjectId(prefix = 'project'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function remapProject<T>(
  value: T,
  assetIdMap: Readonly<Record<string, string>>,
  derivativeIdMap: Readonly<Record<string, string>>,
): T {
  return remapJson(value, { ...assetIdMap, ...derivativeIdMap });
}

function remapJson<T>(value: T, replacements: Readonly<Record<string, string>>): T {
  if (typeof value === 'string') return (replacements[value] ?? value) as T;
  if (Array.isArray(value)) return value.map((item) => remapJson(item, replacements)) as T;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(object)) {
      const nextKey = replacements[key] ?? key;
      result[nextKey] = remapJson(item, replacements);
    }
    return result as T;
  }
  return value;
}
