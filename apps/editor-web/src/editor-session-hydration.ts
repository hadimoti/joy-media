import { BrowserProjectStore, PersistenceError } from '@joy-media/project-persistence';
import type { BrowserKeyValueStore, ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  CREATIVE_ARTIFACT_LOG_KEY,
  EditorSession,
  editorSessionCompoundJournalKey,
  LOOK_INSTANCES_LOG_KEY,
  recoverEditorSessionCompoundWrite,
  TIMELINE_PROJECT_LOG_KEY,
  VISUAL_OBJECT_PROJECT_LOG_KEY,
  WORKFLOW_GRAPH_LOG_KEY,
} from './editor-session.js';
import type { ProjectCatalogEntry } from './project-catalog.js';
import { seedsForCatalogEntry } from './project-factory.js';
import { agentIdempotencyStorageKey } from './agent-idempotency-store.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';

export type OptionalHydrationState = 'loaded' | 'absent' | 'corrupt' | 'unreadable';

/**
 * A non-durable EditorSession backed by a per-mount BrowserKeyValueStore
 * overlay. Writes are staged in memory and never reach the guarded base store.
 */
export interface EditorSessionHydrationDraft {
  readonly storage: BrowserKeyValueStore;
  readonly session: EditorSession;
  /** Undefined whenever a complete export would omit known corrupt data. */
  readonly bundle?: ProjectDocumentBundle;
  readonly graphState: OptionalHydrationState;
  readonly artifactState: OptionalHydrationState;
  readonly recoveryWarnings: readonly string[];
}

/** Read the current complete writable session state for save/export. */
export function readCompleteEditorSessionBundle(
  session: EditorSession,
): ProjectDocumentBundle | undefined {
  const graphState = session.graphDocumentState;
  const artifactState = session.artifactDocumentState;
  if (
    session.recoveryWarnings.length > 0 ||
    graphState === 'corrupt' ||
    graphState === 'unreadable' ||
    artifactState === 'corrupt' ||
    artifactState === 'unreadable'
  )
    return undefined;
  return {
    timeline: session.timelineProject,
    visual: session.visualProject,
    ...(graphState === 'loaded' ? { graph: session.workflowGraph } : {}),
    ...(artifactState === 'loaded' ? { artifacts: session.artifacts } : {}),
    lookInstances: session.lookInstances,
  };
}

/**
 * Open the catalog-bound legacy Browser logs under the live origin writer.
 * Journal recovery and first-open initialization happen only in the overlay;
 * callers can inspect staged bytes while the original browser storage remains
 * the recovery authority until an explicit native-head promotion commits.
 */
export function hydrateLegacyEditorSessionDraft(
  storage: ProjectWriterStorage,
  entry: ProjectCatalogEntry,
  writer: ProjectWriterHandle,
): EditorSessionHydrationDraft {
  writer.assertActive();
  const staged = new EditorSessionStorageOverlay(writer.guardStorage(storage));
  const seeds = seedsForCatalogEntry(entry);
  recoverEditorSessionCompoundWrite(staged, entry.timelineProjectId, entry.visualProjectId);
  assertRequiredLegacyLogsAreReadable(staged, entry);
  const optionalCorruption = inspectLegacyOptionalLogs(staged, entry, (key, id) =>
    staged.maskProjectRows(key, [id]),
  );
  const session = new EditorSession(staged, seeds.timeline, seeds.visual, {}, writer);
  writer.assertActive();
  assertRecoveredDocumentsMatchCatalog(entry, session);
  const optionalWarnings = [
    ...(optionalCorruption.graph
      ? [
          'Workflow graph legacy log is corrupt: no recoverable snapshot exists for its targeted row.',
        ]
      : []),
    ...(optionalCorruption.artifacts
      ? [
          'Creative artifact legacy log is corrupt: no recoverable snapshot exists for its targeted row.',
        ]
      : []),
  ];
  return draftFromSession(
    staged,
    session,
    session.recoveryWarnings.length > 0 || optionalWarnings.length > 0,
    optionalCorruption,
    optionalWarnings,
  );
}

/**
 * Build a transient editable session whose input is the authoritative native
 * head. The browser's rows and any prepared legacy journal for this binding are
 * hidden in the overlay so stale local documents cannot win recovery.
 */
export function hydrateNativeEditorSessionDraft(
  storage: ProjectWriterStorage,
  entry: ProjectCatalogEntry,
  bundle: ProjectDocumentBundle,
  writer: ProjectWriterHandle,
): EditorSessionHydrationDraft {
  assertBundleMatchesCatalog(entry, bundle);
  writer.assertActive();
  const timelineId = entry.timelineProjectId;
  const visualId = entry.visualProjectId;
  const staged = new EditorSessionStorageOverlay(writer.guardStorage(storage), {
    hiddenKeys: [
      editorSessionCompoundJournalKey(timelineId),
      agentIdempotencyStorageKey(timelineId),
    ],
    maskedProjectRows: [
      { storageKey: TIMELINE_PROJECT_LOG_KEY, projectIds: [timelineId] },
      { storageKey: VISUAL_OBJECT_PROJECT_LOG_KEY, projectIds: [visualId] },
      { storageKey: WORKFLOW_GRAPH_LOG_KEY, projectIds: [timelineId] },
      { storageKey: CREATIVE_ARTIFACT_LOG_KEY, projectIds: [timelineId] },
      { storageKey: LOOK_INSTANCES_LOG_KEY, projectIds: [timelineId] },
    ],
  });
  const seeds = {
    ...(bundle.graph === undefined ? {} : { graph: bundle.graph }),
    ...(bundle.artifacts === undefined ? {} : { artifacts: bundle.artifacts }),
    lookInstances: bundle.lookInstances,
  };
  const session = new EditorSession(staged, bundle.timeline, bundle.visual, seeds, writer);
  writer.assertActive();
  return draftFromSession(staged, session);
}

function assertBundleMatchesCatalog(
  entry: ProjectCatalogEntry,
  bundle: ProjectDocumentBundle,
): void {
  if (
    bundle.timeline.id !== entry.timelineProjectId ||
    bundle.visual.id !== entry.visualProjectId ||
    bundle.lookInstances.id !== entry.timelineProjectId
  ) {
    throw new Error('Native project bundle does not match the catalog bindings.');
  }
}

function draftFromSession(
  storage: BrowserKeyValueStore,
  session: EditorSession,
  hasRequiredRecoveryWarnings = false,
  optionalOverrides: Partial<Record<'graph' | 'artifacts', 'corrupt'>> = {},
  extraWarnings: readonly string[] = [],
): EditorSessionHydrationDraft {
  const graphState = optionalOverrides.graph ?? optionalState(session.graphDocumentState);
  const artifactState = optionalOverrides.artifacts ?? optionalState(session.artifactDocumentState);
  const corrupt =
    graphState === 'corrupt' ||
    graphState === 'unreadable' ||
    artifactState === 'corrupt' ||
    artifactState === 'unreadable';
  const bundle: ProjectDocumentBundle | undefined =
    corrupt || hasRequiredRecoveryWarnings
      ? undefined
      : {
          timeline: session.timelineProject,
          visual: session.visualProject,
          ...(graphState === 'loaded' ? { graph: session.workflowGraph } : {}),
          ...(artifactState === 'loaded' ? { artifacts: session.artifacts } : {}),
          lookInstances: session.lookInstances,
        };
  return {
    storage,
    session,
    ...(bundle === undefined ? {} : { bundle }),
    graphState,
    artifactState,
    recoveryWarnings: [...session.recoveryWarnings, ...extraWarnings],
  };
}

function inspectLegacyOptionalLogs(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
  maskTarget: (storageKey: string, projectId: string) => void,
): Partial<Record<'graph' | 'artifacts', 'corrupt'>> {
  const result: Partial<Record<'graph' | 'artifacts', 'corrupt'>> = {};
  if (hasUnrecoverableOptionalRow(storage, WORKFLOW_GRAPH_LOG_KEY, entry.timelineProjectId)) {
    result.graph = 'corrupt';
    maskTarget(WORKFLOW_GRAPH_LOG_KEY, entry.timelineProjectId);
  }
  if (hasUnrecoverableOptionalRow(storage, CREATIVE_ARTIFACT_LOG_KEY, entry.timelineProjectId)) {
    result.artifacts = 'corrupt';
    maskTarget(CREATIVE_ARTIFACT_LOG_KEY, entry.timelineProjectId);
  }
  return result;
}

function hasUnrecoverableOptionalRow(
  storage: BrowserKeyValueStore,
  storageKey: string,
  projectId: string,
): boolean {
  try {
    const store = new BrowserProjectStore<unknown, unknown>(storage, storageKey, true);
    store.snapshots(projectId);
    store.transactions(projectId);
    const raw = storage.getItem(storageKey);
    if (raw === null) return false;
    const database = JSON.parse(raw) as { projects?: Record<string, unknown> };
    const row = database.projects?.[projectId];
    return (
      row !== undefined &&
      (!isRecord(row) || !Array.isArray(row.snapshots) || row.snapshots.length === 0)
    );
  } catch {
    return true;
  }
}

function assertRequiredLegacyLogsAreReadable(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
): void {
  assertTargetedProjectLogIsReadable(storage, TIMELINE_PROJECT_LOG_KEY, entry.timelineProjectId);
  assertTargetedProjectLogIsReadable(storage, VISUAL_OBJECT_PROJECT_LOG_KEY, entry.visualProjectId);
  assertTargetedProjectLogIsReadable(storage, LOOK_INSTANCES_LOG_KEY, entry.timelineProjectId);
}

function assertTargetedProjectLogIsReadable(
  storage: BrowserKeyValueStore,
  storageKey: string,
  projectId: string,
): void {
  try {
    const store = new BrowserProjectStore<unknown, unknown>(storage, storageKey, true);
    store.snapshots(projectId);
    store.transactions(projectId);
    const raw = storage.getItem(storageKey);
    if (raw === null) return;
    const database = JSON.parse(raw) as { projects?: Record<string, unknown> };
    const row = database.projects?.[projectId];
    if (
      row !== undefined &&
      (!isRecord(row) || !Array.isArray(row.snapshots) || row.snapshots.length === 0)
    ) {
      throw new Error('targeted project row has no recoverable snapshots');
    }
  } catch (error) {
    throw new PersistenceError(
      'PERSISTENCE_DATABASE_CORRUPT',
      `legacy project log "${storageKey}" is malformed for catalog binding "${projectId}": ${errorMessage(error)}`,
    );
  }
}

function assertRecoveredDocumentsMatchCatalog(
  entry: ProjectCatalogEntry,
  session: EditorSession,
): void {
  if (
    session.timelineProject.id !== entry.timelineProjectId ||
    session.visualProject.id !== entry.visualProjectId ||
    session.lookInstances.id !== entry.timelineProjectId
  ) {
    throw new PersistenceError(
      'PERSISTENCE_PROJECT_INVALID',
      'recovered legacy documents do not match the catalog bindings',
    );
  }
}

function optionalState(state: EditorSession['graphDocumentState']): OptionalHydrationState {
  return state === 'unavailable' ? 'absent' : state;
}

interface ProjectRowMask {
  readonly storageKey: string;
  readonly projectIds: readonly string[];
}

interface EditorSessionStorageOverlayOptions {
  readonly hiddenKeys?: readonly string[];
  readonly maskedProjectRows?: readonly ProjectRowMask[];
}

/** In-memory write overlay with optional project-scoped read masking. */
class EditorSessionStorageOverlay implements BrowserKeyValueStore {
  readonly #writes = new Map<string, string | null>();
  readonly #hiddenKeys: ReadonlySet<string>;
  readonly #maskedProjectRows: Map<string, ReadonlySet<string>>;

  constructor(
    private readonly base: BrowserKeyValueStore,
    options: EditorSessionStorageOverlayOptions = {},
  ) {
    this.#hiddenKeys = new Set(options.hiddenKeys ?? []);
    this.#maskedProjectRows = new Map(
      (options.maskedProjectRows ?? []).map(({ storageKey, projectIds }) => [
        storageKey,
        new Set(projectIds),
      ]),
    );
  }

  getItem(key: string): string | null {
    if (this.#writes.has(key)) return this.#writes.get(key) ?? null;
    if (this.#hiddenKeys.has(key)) return null;
    const raw = this.base.getItem(key);
    const maskedIds = this.#maskedProjectRows.get(key);
    return maskedIds === undefined ? raw : maskProjectRows(raw, maskedIds);
  }

  setItem(key: string, value: string): void {
    this.#writes.set(key, value);
  }

  removeItem(key: string): void {
    this.#writes.set(key, null);
  }

  maskProjectRows(storageKey: string, projectIds: readonly string[]): void {
    const masked = new Set(this.#maskedProjectRows.get(storageKey) ?? []);
    for (const projectId of projectIds) masked.add(projectId);
    this.#maskedProjectRows.set(storageKey, masked);
  }
}

function maskProjectRows(raw: string | null, maskedIds: ReadonlySet<string>): string | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.projects)) return emptyProjectDatabase();
    const projects = { ...parsed.projects };
    for (const id of maskedIds) delete projects[id];
    return JSON.stringify({ ...parsed, projects });
  } catch {
    // A native winner may be valid even when its stale browser row is corrupt.
    // The overlay isolates that row without repairing or overwriting the source.
    return emptyProjectDatabase();
  }
}

function emptyProjectDatabase(): string {
  return JSON.stringify({ projects: {} });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
