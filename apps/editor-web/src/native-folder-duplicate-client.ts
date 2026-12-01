import {
  deriveFolderDuplicateBundle,
  folderDuplicateCanonicalJson,
  FOLDER_DUPLICATE_ADOPTION_MAX_BUNDLE_BYTES,
  parseFolderDuplicateRequest,
  parseFolderDuplicateOutcome,
  type FolderDuplicateRequest,
  type FolderDuplicateOutcome,
  type ProjectDocumentBundle,
} from '@joy-media/project-persistence';
import {
  ProjectHeadClient,
  IndexedDbPendingProjectHeadStore,
  createDesktopProjectHeadTransport,
  type ProjectHeadIpcBridge,
} from './project-head-client.js';

import type { ProjectCatalogEntry } from './project-catalog.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';

export const FOLDER_DUPLICATE_CHANNEL = 'desktop.media.project.folder.duplicate';
export interface PendingFolderDuplicate {
  readonly version: 2;
  readonly title: string;
  readonly request: FolderDuplicateRequest;
}

export function parsePendingFolderDuplicate(value: unknown): PendingFolderDuplicate | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (v.version !== 2 || Object.keys(v).sort().join(',') !== 'request,title,version')
    return undefined;
  const request = parseFolderDuplicateRequest(v.request);
  return request && request.title === v.title
    ? { version: 2, title: request.title, request }
    : undefined;
}

/** Source-only inspection. Never open a write-capable lifecycle or replay a
 * pending save merely because the owner requested a copy. Hydration can
 * recover logs in memory, but no source-local durable writes are permitted. */
export async function prepareLibraryFolderDuplicate(options: {
  readonly bridge: ProjectHeadIpcBridge;
  readonly storage: ProjectWriterStorage;
  readonly writer: ProjectWriterHandle;
  readonly entry: ProjectCatalogEntry;
  readonly sourceRevision: string;
  readonly title: string;
  readonly projectId: string;
  readonly requestKey: string;
  readonly assertCurrent: () => void;
}): Promise<PendingFolderDuplicate> {
  const {
    bridge,
    storage,
    writer,
    entry,
    sourceRevision,
    title,
    projectId,
    requestKey,
    assertCurrent,
  } = options;
  const [
    { APPROVED_PROJECT_HEAD_PENDING_DATABASE },
    { loadAdoptedNativeEditorSessionDraft },
    { hydrateLegacyEditorSessionDraft },
  ] = await Promise.all([
    import('./native-approved-project-head-client.js'),
    import('./native-editor-draft-adoption.js'),
    import('./editor-session-hydration.js'),
  ]);
  assertCurrent();
  const normal = new IndexedDbPendingProjectHeadStore();
  const approved = new IndexedDbPendingProjectHeadStore(APPROVED_PROJECT_HEAD_PENDING_DATABASE);
  const checkPending = async () => {
    assertCurrent();
    const [save, operation] = await Promise.all([normal.read(entry.id), approved.read(entry.id)]);
    assertCurrent();
    if (save !== undefined || operation !== undefined)
      throw new Error('Reconcile the pending source save or approved edit before duplicating.');
  };
  const loadLocal = () => {
    assertCurrent();
    const base = writer.guardStorage(storage);
    const changes = new Map<string, string | null>();
    const overlay: ProjectWriterStorage = {
      getItem: (key) => (changes.has(key) ? changes.get(key)! : base.getItem(key)),
      setItem: (key, value) => {
        changes.set(key, value);
      },
      removeItem: (key) => {
        changes.set(key, null);
      },
    };
    const adopted = loadAdoptedNativeEditorSessionDraft(overlay, entry, writer);
    const bundle =
      adopted.kind === 'found'
        ? adopted.draft.bundle
        : adopted.kind === 'missing'
          ? hydrateLegacyEditorSessionDraft(overlay, entry, writer).bundle
          : undefined;
    if (!bundle)
      throw new Error(
        'The saved folder draft is unavailable. Open and recover it before duplicating.',
      );
    return bundle;
  };
  try {
    await checkPending();
    const local = loadLocal();
    const pending = await prepareFolderDuplicate(
      bridge,
      entry.id,
      sourceRevision,
      local,
      title,
      projectId,
      requestKey,
    );
    await checkPending();
    if (folderDuplicateCanonicalJson(loadLocal()) !== folderDuplicateCanonicalJson(local))
      throw new Error(
        'The source draft changed during duplicate preparation. Open and save it before duplicating.',
      );
    assertCurrent();
    return pending;
  } finally {
    await normal.close().catch(() => undefined);
    await approved.close().catch(() => undefined);
  }
}

export async function prepareFolderDuplicate(
  bridge: ProjectHeadIpcBridge,
  sourceProjectId: string,
  sourceRevision: string,
  localBundle: ProjectDocumentBundle,
  title: string,
  projectId: string,
  requestKey: string,
): Promise<PendingFolderDuplicate> {
  const transport = createDesktopProjectHeadTransport(bridge);
  // Read only: a duplicate cannot publish a legacy source or reconcile a draft.
  const client = new ProjectHeadClient({
    transport: {
      get: transport.get,
      put: async () => {
        throw new Error('Duplicate source is read-only');
      },
    },
    store: { read: async () => undefined, stage: async () => false, remove: async () => false },
  });
  const head = await client.get(sourceProjectId);
  if (
    head.kind !== 'found' ||
    head.revision !== sourceRevision ||
    folderDuplicateCanonicalJson(head.bundle) !== folderDuplicateCanonicalJson(localBundle)
  )
    throw new Error(
      'The current project is not the verified saved revision. Open and save it before duplicating.',
    );
  const bundle = deriveFolderDuplicateBundle(head.bundle, { sourceProjectId, projectId, title });
  if (
    new TextEncoder().encode(JSON.stringify(bundle)).byteLength >
    FOLDER_DUPLICATE_ADOPTION_MAX_BUNDLE_BYTES
  )
    throw new Error(
      'The project document exceeds this Desktop duplicate limit. Use the native CLI saved-revision duplicate command.',
    );
  const bytes = new TextEncoder().encode(folderDuplicateCanonicalJson(bundle));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const bundleSha256 = Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  const request = parseFolderDuplicateRequest({
    version: 1,
    sourceProjectId,
    sourceRevision,
    projectId,
    requestKey,
    title,
    bundleSha256,
  });
  if (!request) throw new Error('Invalid duplicate request. No native operation was sent.');
  return { version: 2, title, request };
}

export async function duplicateDesktopFolderProject(
  bridge: ProjectHeadIpcBridge,
  request: FolderDuplicateRequest,
): Promise<FolderDuplicateOutcome> {
  const pending = {
    kind: 'pending',
    projectId: request.projectId,
    requestKey: request.requestKey,
    bundleSha256: request.bundleSha256,
    code: 'DUPLICATE_UNCONFIRMED',
  } as const;
  if (!parseFolderDuplicateRequest(request)) return pending;
  try {
    const value = await bridge.invoke(FOLDER_DUPLICATE_CHANNEL, request);
    if (
      value === null ||
      typeof value !== 'object' ||
      (value as Record<string, unknown>).version !== 1
    )
      return pending;
    return parseFolderDuplicateOutcome(value, request) ?? pending;
  } catch {
    return pending;
  }
}

export function folderDuplicateFailureMessage(code: string): string {
  switch (code) {
    case 'DUPLICATE_SOURCE_CHANGED':
      return 'The saved source changed. Open and save the project, then duplicate again.';
    case 'DUPLICATE_SOURCE_UNAVAILABLE':
      return 'The saved source project is unavailable.';
    case 'DUPLICATE_ADOPTION_LIMIT':
      return 'The project document exceeds the Desktop duplicate limit. Use the native CLI duplicate command.';
    case 'DUPLICATE_UNSUPPORTED_MEDIA':
      return 'This project contains binary non-media assets not supported by the saved-revision duplicate route.';
    case 'DUPLICATE_ORIGINAL_UNAVAILABLE':
      return 'A verified owned original is unavailable. Relink it before duplicating.';
    case 'DUPLICATE_DESTINATION_UNAVAILABLE':
      return 'The project folder destination is unavailable.';
    default:
      return 'The folder duplicate could not be confirmed. Preserve the exact saved request for recovery.';
  }
}
