import { BrowserProjectStore } from '@joy-media/project-persistence';
import type { BrowserKeyValueStore, ProjectDocumentBundle } from '@joy-media/project-persistence';
import { DUAL_LENS_FLAG_KEY } from '@joy-media/project-schema';
import type { LookInstancesDocument } from '@joy-media/project-schema';
import { EditorSession } from './editor-session.js';
import {
  CREATIVE_ARTIFACT_LOG_KEY,
  LOOK_INSTANCES_LOG_KEY,
  TIMELINE_PROJECT_LOG_KEY,
  VISUAL_OBJECT_PROJECT_LOG_KEY,
  WORKFLOW_GRAPH_LOG_KEY,
  editorSessionCompoundJournalKey,
} from './editor-session.js';
import { agentIdempotencyStorageKey } from './agent-idempotency-store.js';
import type { ProjectCatalogEntry } from './project-catalog.js';
import { isProjectHeadBundle, isProjectHeadProjectId } from './project-head-client.js';
import { seedsForCatalogEntry } from './project-factory.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';

export const ADOPTED_NATIVE_DRAFT_DATA_PREFIX = 'joy-media.native-editor-draft.v1:data:';
const POINTER_PREFIX = 'joy-media.native-editor-draft.v1:pointer:';
const MAX_POINTER_BYTES = 1024;
const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;
const MAX_NAMESPACE_BYTES = 4 * 1024 * 1024;

interface AdoptedNativeDraftPointer {
  readonly version: 1;
  readonly catalogProjectId: string;
  readonly generation: number;
  readonly graphPresent: boolean;
  readonly artifactsPresent: boolean;
}

export type AdoptedNativeDraftLoadResult =
  | { readonly kind: 'found'; readonly draft: AdoptedNativeDraftSession }
  | { readonly kind: 'missing' }
  | { readonly kind: 'corrupt' }
  | { readonly kind: 'scope-mismatch' }
  | { readonly kind: 'unavailable' };

export interface AdoptedNativeDraftSession {
  readonly storage: BrowserKeyValueStore;
  readonly session: EditorSession;
  readonly bundle?: ProjectDocumentBundle;
  readonly graphState: 'loaded' | 'absent' | 'corrupt' | 'unreadable';
  readonly artifactState: 'loaded' | 'absent' | 'corrupt' | 'unreadable';
  readonly recoveryWarnings: readonly string[];
}

/**
 * Seed a new catalog-scoped Browser EditorSession namespace from a validated
 * native head. The pointer is the only publication point and is written last;
 * legacy project logs keep their original keys and bytes.
 */
export function adoptNativeEditorSessionDraft(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
  bundle: ProjectDocumentBundle,
  writer: ProjectWriterHandle,
  options?: { readonly preservePrevious?: boolean },
): AdoptedNativeDraftSession {
  assertCatalogProject(entry);
  writer.assertActive();
  const bundleJson = normalizeAndValidateBundle(entry, bundle);
  if (utf8Bytes(bundleJson) > MAX_BUNDLE_BYTES)
    throw new Error('Native bundle exceeds the bounded Browser draft adoption limit.');

  const pointerKey = adoptedNativeDraftPointerKey(entry.id);
  const existingPointer = readRaw(storage, pointerKey);
  if (existingPointer !== null && parsePointer(existingPointer, entry.id) === undefined) {
    throw new Error('Existing Browser draft pointer is invalid; refusing to replace it.');
  }

  const priorPointer =
    existingPointer === null ? undefined : parsePointer(existingPointer, entry.id);
  let generation = (priorPointer?.generation ?? 0) + 1;
  if (!Number.isSafeInteger(generation)) throw new Error('Browser draft generation is exhausted.');
  const guardedBase = writer.guardStorage(storage);
  if (options?.preservePrevious === true) {
    const keys = namespaceStorageKeys(entry.timelineProjectId);
    let attempts = 0;
    while (
      keys.some(
        (key) =>
          guardedBase.getItem(
            `${ADOPTED_NATIVE_DRAFT_DATA_PREFIX}${encodeURIComponent(entry.id)}:${generation}:${encodeURIComponent(key)}`,
          ) !== null,
      )
    ) {
      if (++attempts >= 64 || !Number.isSafeInteger(++generation))
        throw new Error('No unused Browser draft generation is available.');
    }
  } else clearNamespace(guardedBase, entry.id, entry.timelineProjectId, generation);
  const scoped = new CatalogNamespaceStorage(
    guardedBase,
    entry.id,
    entry.timelineProjectId,
    generation,
  );
  const guardedScoped = writer.guardStorage(scoped);
  const normalized = JSON.parse(bundleJson) as ProjectDocumentBundle;
  let session: EditorSession;
  try {
    session = new EditorSession(
      guardedScoped,
      normalized.timeline,
      normalized.visual,
      {
        ...(normalized.graph === undefined ? {} : { graph: normalized.graph }),
        ...(normalized.artifacts === undefined ? {} : { artifacts: normalized.artifacts }),
        lookInstances: normalized.lookInstances,
        preserveOptionalAbsence: true,
      },
      writer,
    );
    ensureLookInstancesSnapshot(guardedScoped, normalized.lookInstances);
    assertSeedMatchesBundle(entry, session, normalized, scoped);
    assertNamespaceLogs(scoped, entry, normalized);
  } catch {
    throw new Error('Browser draft adoption could not seed a complete writable project namespace.');
  }

  const pointer: AdoptedNativeDraftPointer = {
    version: 1,
    catalogProjectId: entry.id,
    generation,
    graphPresent: normalized.graph !== undefined,
    artifactsPresent: normalized.artifacts !== undefined,
  };
  const serializedPointer = JSON.stringify(pointer);
  if (utf8Bytes(serializedPointer) > MAX_POINTER_BYTES)
    throw new Error('Browser draft pointer exceeds its size limit.');
  writer.assertActive();
  try {
    writer.guardStorage(storage).setItem(pointerKey, serializedPointer);
  } catch {
    throw new Error(
      'Browser draft pointer could not be published; the prior draft remains active.',
    );
  }
  scoped.activate();
  if (priorPointer !== undefined && options?.preservePrevious !== true) {
    try {
      clearNamespace(guardedBase, entry.id, entry.timelineProjectId, priorPointer.generation);
    } catch {
      // Publication is already complete. A leftover previous generation is
      // unreachable and will be cleared before a later generation is seeded.
    }
  }
  return draftFromSession(scoped, session);
}

/** Load an already-published writable draft namespace without initializing absent data. */
export function loadAdoptedNativeEditorSessionDraft(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
  writer: ProjectWriterHandle,
): AdoptedNativeDraftLoadResult {
  if (!isProjectHeadProjectId(entry.id)) return { kind: 'scope-mismatch' };
  try {
    writer.assertActive();
    const serialized = storage.getItem(adoptedNativeDraftPointerKey(entry.id));
    if (serialized === null) return { kind: 'missing' };
    const pointer = parsePointer(serialized, entry.id);
    if (pointer === undefined) return { kind: 'corrupt' };
    const scoped = new CatalogNamespaceStorage(
      writer.guardStorage(storage),
      entry.id,
      entry.timelineProjectId,
      pointer.generation,
    );
    scoped.activate();
    if (
      !hasRequiredSnapshots(scoped, TIMELINE_PROJECT_LOG_KEY, entry.timelineProjectId) ||
      !hasRequiredSnapshots(scoped, VISUAL_OBJECT_PROJECT_LOG_KEY, entry.visualProjectId) ||
      !hasRequiredSnapshots(scoped, LOOK_INSTANCES_LOG_KEY, entry.timelineProjectId)
    )
      return { kind: 'corrupt' };
    if (
      (pointer.graphPresent &&
        !hasRequiredSnapshots(scoped, WORKFLOW_GRAPH_LOG_KEY, entry.timelineProjectId)) ||
      (pointer.artifactsPresent &&
        !hasRequiredSnapshots(scoped, CREATIVE_ARTIFACT_LOG_KEY, entry.timelineProjectId))
    )
      return { kind: 'corrupt' };

    const seeds = seedsForCatalogEntry(entry);
    const session = new EditorSession(
      writer.guardStorage(scoped),
      // These are safe fallback seeds only. Required persisted rows were checked above.
      seeds.timeline,
      seeds.visual,
      { preserveOptionalAbsence: true },
      writer,
    );
    writer.assertActive();
    const draft = draftFromSession(scoped, session);
    if (draft.bundle === undefined || draft.recoveryWarnings.length > 0) return { kind: 'corrupt' };
    return { kind: 'found', draft };
  } catch {
    return { kind: 'unavailable' };
  }
}

export function adoptedNativeDraftPointerKey(projectId: string): string {
  if (!isProjectHeadProjectId(projectId)) throw new Error('Unsupported catalog project ID.');
  return `${POINTER_PREFIX}${encodeURIComponent(projectId)}`;
}

export function hasAdoptedNativeEditorSessionDraftPointer(
  storage: BrowserKeyValueStore,
  projectId: string,
): boolean {
  if (!isProjectHeadProjectId(projectId)) return false;
  try {
    return storage.getItem(adoptedNativeDraftPointerKey(projectId)) !== null;
  } catch {
    return true;
  }
}

/** Remove every adopted generation and its publication pointer after native purge succeeds. */
export function purgeAdoptedNativeEditorSessionDraft(
  storage: ProjectWriterStorage,
  entry: ProjectCatalogEntry,
  writer: ProjectWriterHandle,
): { readonly kind: 'purged' } | { readonly kind: 'unavailable' } {
  if (!isProjectHeadProjectId(entry.id)) return { kind: 'purged' };
  if (storage.length === undefined || storage.key === undefined) return { kind: 'unavailable' };
  try {
    writer.assertActive();
    const dataPrefix = `${ADOPTED_NATIVE_DRAFT_DATA_PREFIX}${encodeURIComponent(entry.id)}:`;
    const pointerKey = adoptedNativeDraftPointerKey(entry.id);
    const owned = new Set<string>();
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key !== null && key.startsWith(dataPrefix)) owned.add(key);
    }
    const guarded = writer.guardStorage(storage);
    if (guarded.removeItem === undefined) return { kind: 'unavailable' };
    for (const key of owned) guarded.removeItem(key);
    if (storage.getItem(pointerKey) !== null) guarded.removeItem(pointerKey);
    writer.assertActive();
    return { kind: 'purged' };
  } catch {
    return { kind: 'unavailable' };
  }
}

class CatalogNamespaceStorage implements BrowserKeyValueStore {
  #bytes = 0;
  #published = false;

  constructor(
    private readonly base: BrowserKeyValueStore,
    private readonly catalogProjectId: string,
    private readonly timelineProjectId: string,
    private readonly generation: number,
  ) {
    this.#bytes = [
      TIMELINE_PROJECT_LOG_KEY,
      VISUAL_OBJECT_PROJECT_LOG_KEY,
      LOOK_INSTANCES_LOG_KEY,
      WORKFLOW_GRAPH_LOG_KEY,
      CREATIVE_ARTIFACT_LOG_KEY,
      editorSessionCompoundJournalKey(timelineProjectId),
      agentIdempotencyStorageKey(timelineProjectId),
    ].reduce((total, key) => {
      const value = this.base.getItem(this.dataKey(key));
      return total + (value === null ? 0 : utf8Bytes(value));
    }, 0);
  }

  getItem(key: string): string | null {
    if (key === DUAL_LENS_FLAG_KEY) return this.base.getItem(key);
    return this.base.getItem(this.dataKey(key));
  }

  setItem(key: string, value: string): void {
    this.#assertPublishedGeneration();
    if (key === DUAL_LENS_FLAG_KEY) throw new Error('Feature flag writes are outside the draft.');
    const dataKey = this.dataKey(key);
    const prior = this.base.getItem(dataKey);
    const nextBytes = this.#bytes - (prior === null ? 0 : utf8Bytes(prior)) + utf8Bytes(value);
    if (nextBytes > MAX_NAMESPACE_BYTES)
      throw new Error('Browser draft namespace exceeds its storage byte limit.');
    this.base.setItem(dataKey, value);
    this.#bytes = nextBytes;
  }

  removeItem(key: string): void {
    this.#assertPublishedGeneration();
    if (key === DUAL_LENS_FLAG_KEY) throw new Error('Feature flag writes are outside the draft.');
    const dataKey = this.dataKey(key);
    const prior = this.base.getItem(dataKey);
    this.base.removeItem?.(dataKey);
    if (prior !== null) this.#bytes = Math.max(0, this.#bytes - utf8Bytes(prior));
  }

  private dataKey(key: string): string {
    return `${ADOPTED_NATIVE_DRAFT_DATA_PREFIX}${encodeURIComponent(this.catalogProjectId)}:${this.generation}:${encodeURIComponent(key)}`;
  }

  activate(): void {
    this.#published = true;
  }

  #assertPublishedGeneration(): void {
    if (!this.#published) return;
    let current: AdoptedNativeDraftPointer | undefined;
    try {
      const raw = this.base.getItem(adoptedNativeDraftPointerKey(this.catalogProjectId));
      current = raw === null ? undefined : parsePointer(raw, this.catalogProjectId);
    } catch {
      current = undefined;
    }
    if (current?.generation !== this.generation)
      throw new Error('This Browser draft namespace is no longer the active generation.');
  }
}

function draftFromSession(
  storage: BrowserKeyValueStore,
  session: EditorSession,
): AdoptedNativeDraftSession {
  const graphState = optionalState(session.graphDocumentState);
  const artifactState = optionalState(session.artifactDocumentState);
  const corrupt =
    ['corrupt', 'unreadable'].includes(graphState) ||
    ['corrupt', 'unreadable'].includes(artifactState);
  return {
    storage,
    session,
    ...(!corrupt && session.recoveryWarnings.length === 0
      ? {
          bundle: {
            timeline: session.timelineProject,
            visual: session.visualProject,
            ...(graphState === 'loaded' ? { graph: session.workflowGraph } : {}),
            ...(artifactState === 'loaded' ? { artifacts: session.artifacts } : {}),
            lookInstances: session.lookInstances,
          },
        }
      : {}),
    graphState,
    artifactState,
    recoveryWarnings: [...session.recoveryWarnings],
  };
}

function normalizeAndValidateBundle(
  entry: ProjectCatalogEntry,
  bundle: ProjectDocumentBundle,
): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(bundle);
  } catch {
    throw new Error('Native bundle is not serializable.');
  }
  const normalized = JSON.parse(serialized) as unknown;
  if (
    !isProjectHeadBundle(normalized) ||
    normalized.timeline.id !== entry.timelineProjectId ||
    normalized.visual.id !== entry.visualProjectId ||
    normalized.lookInstances.id !== entry.timelineProjectId
  )
    throw new Error('Native bundle does not match the catalog project bindings.');
  return JSON.stringify(normalized);
}

function assertCatalogProject(entry: ProjectCatalogEntry): void {
  if (!isProjectHeadProjectId(entry.id)) throw new Error('Unsupported catalog project ID.');
}

function assertSeedMatchesBundle(
  entry: ProjectCatalogEntry,
  session: EditorSession,
  bundle: ProjectDocumentBundle,
  storage: BrowserKeyValueStore,
): void {
  const draft = draftFromSession(storage, session);
  if (
    draft.bundle === undefined ||
    draft.recoveryWarnings.length > 0 ||
    draft.bundle.timeline.id !== entry.timelineProjectId ||
    draft.bundle.visual.id !== entry.visualProjectId ||
    !sameJson(draft.bundle, bundle)
  )
    throw new Error('Seeded Browser project did not reproduce the native bundle.');
}

function assertNamespaceLogs(
  storage: BrowserKeyValueStore,
  entry: ProjectCatalogEntry,
  bundle: ProjectDocumentBundle,
): void {
  const required = [
    [TIMELINE_PROJECT_LOG_KEY, entry.timelineProjectId],
    [VISUAL_OBJECT_PROJECT_LOG_KEY, entry.visualProjectId],
    [LOOK_INSTANCES_LOG_KEY, entry.timelineProjectId],
  ] as const;
  for (const [key, id] of required) {
    if (!hasRequiredSnapshots(storage, key, id))
      throw new Error('Required Browser seed is missing.');
  }
  for (const [key, id, present] of [
    [WORKFLOW_GRAPH_LOG_KEY, entry.timelineProjectId, bundle.graph !== undefined],
    [CREATIVE_ARTIFACT_LOG_KEY, entry.timelineProjectId, bundle.artifacts !== undefined],
  ] as const) {
    const exists = hasRequiredSnapshots(storage, key, id);
    if (exists !== present)
      throw new Error('Optional Browser seed state does not match the bundle.');
  }
}

function ensureLookInstancesSnapshot(
  storage: BrowserKeyValueStore,
  document: LookInstancesDocument,
): void {
  const store = new BrowserProjectStore<LookInstancesDocument, never>(
    storage,
    LOOK_INSTANCES_LOG_KEY,
    true,
  );
  if (store.snapshots(document.id).length > 0) return;
  store.writeSnapshot(document.id, {
    payload: document,
    checksum: checksum(document),
    revision: 0,
    schemaVersion: 1,
  });
}

function hasRequiredSnapshots(
  storage: BrowserKeyValueStore,
  storageKey: string,
  projectId: string,
): boolean {
  return (
    new BrowserProjectStore<unknown, unknown>(storage, storageKey, true).snapshots(projectId)
      .length > 0
  );
}

function parsePointer(
  raw: string,
  catalogProjectId: string,
): AdoptedNativeDraftPointer | undefined {
  if (utf8Bytes(raw) > MAX_POINTER_BYTES) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      !isRecord(value) ||
      value.version !== 1 ||
      value.catalogProjectId !== catalogProjectId ||
      !Number.isSafeInteger(value.generation) ||
      (value.generation as number) < 1 ||
      typeof value.graphPresent !== 'boolean' ||
      typeof value.artifactsPresent !== 'boolean'
    )
      return undefined;
    return value as unknown as AdoptedNativeDraftPointer;
  } catch {
    return undefined;
  }
}

function readRaw(storage: BrowserKeyValueStore, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    throw new Error('Browser draft pointer storage is unavailable.');
  }
}

function clearNamespace(
  storage: BrowserKeyValueStore,
  catalogProjectId: string,
  timelineProjectId: string,
  generation: number,
): void {
  if (storage.removeItem === undefined)
    throw new Error('Browser draft storage cannot safely clear an unpublished generation.');
  const scoped = new CatalogNamespaceStorage(
    storage,
    catalogProjectId,
    timelineProjectId,
    generation,
  );
  for (const key of namespaceStorageKeys(timelineProjectId)) scoped.removeItem(key);
}

function namespaceStorageKeys(projectId: string): readonly string[] {
  return [
    TIMELINE_PROJECT_LOG_KEY,
    VISUAL_OBJECT_PROJECT_LOG_KEY,
    LOOK_INSTANCES_LOG_KEY,
    WORKFLOW_GRAPH_LOG_KEY,
    CREATIVE_ARTIFACT_LOG_KEY,
    editorSessionCompoundJournalKey(projectId),
    agentIdempotencyStorageKey(projectId),
  ];
}

function optionalState(
  state: EditorSession['graphDocumentState'],
): AdoptedNativeDraftSession['graphState'] {
  return state === 'unavailable' ? 'absent' : state;
}

function sameJson(left: unknown, right: unknown): boolean {
  return (
    stableJson(JSON.parse(JSON.stringify(left)) as unknown) ===
    stableJson(JSON.parse(JSON.stringify(right)) as unknown)
  );
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function checksum(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
