import { inspectFolderMediaImport } from './folder-media-preview.js';

const HEAD_INSPECT_CHANNEL = 'desktop.media.project.head.inspect';

async function inspectProjectHeadRevision(
  projectId: string,
): Promise<{ kind: 'found'; revision: string } | { kind: 'missing' | 'purged' | 'unavailable' }> {
  const bridge = typeof window === 'undefined' ? undefined : window.joyDesktop;
  if (
    window?.location?.origin !== 'joy-media-app://renderer' ||
    !bridge?.channels?.includes(HEAD_INSPECT_CHANNEL)
  )
    return { kind: 'unavailable' };
  try {
    const value = await bridge.invoke(HEAD_INSPECT_CHANNEL, { version: 1, projectId });
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return { kind: 'unavailable' };
    const record = value as Record<string, unknown>;
    if (record['kind'] === 'missing' || record['kind'] === 'purged')
      return { kind: record['kind'] };
    if (
      record['kind'] === 'found' &&
      typeof record['revision'] === 'string' &&
      record['revision'].length > 0 &&
      record['revision'].length <= 256
    )
      return { kind: 'found', revision: record['revision'] };
  } catch {
    // Fail closed when the native project head check errors.
  }
  return { kind: 'unavailable' };
}

/** Autosave finishes normally even if the caller cancels the export while waiting. */
export async function awaitExportSave(
  flushSave: () => Promise<string | undefined>,
  signal: AbortSignal,
): Promise<string | undefined> {
  signal.throwIfAborted();
  const revision = await flushSave();
  signal.throwIfAborted();
  return revision;
}

/** Check both the live editor and the native head before using or publishing an export. */
export async function assertSavedProjectExportCurrent(options: {
  readonly projectId: string;
  readonly revision: string | undefined;
  readonly isSessionCurrent: () => boolean;
  readonly matchesSavedDraft: ((revision: string) => Promise<boolean>) | undefined;
  readonly assertOriginalsCurrent: (signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
}): Promise<void> {
  const {
    projectId,
    revision,
    isSessionCurrent,
    matchesSavedDraft,
    assertOriginalsCurrent,
    signal,
  } = options;
  const stale = () =>
    new Error(
      'The project is not the confirmed saved revision. Save or reopen it and start a new export.',
    );
  signal.throwIfAborted();
  if (revision === undefined || matchesSavedDraft === undefined || !isSessionCurrent())
    throw stale();
  const matches = await matchesSavedDraft(revision);
  signal.throwIfAborted();
  if (!matches || !isSessionCurrent()) throw stale();
  await assertOriginalsCurrent(signal);
  signal.throwIfAborted();
  if (!isSessionCurrent()) throw stale();
  // Consult the live native folder head first; unbound root-DB projects (e.g. built-in
  // showcase projects not yet in project_folder_catalog) still must match the native
  // project_heads revision before exporting.
  const head = await inspectFolderMediaImport(projectId);
  signal.throwIfAborted();
  if (head.kind === 'ready') {
    if (head.revision !== revision || !isSessionCurrent()) throw stale();
    return;
  }
  if (head.kind === 'unbound') {
    const rootHead = await inspectProjectHeadRevision(projectId);
    signal.throwIfAborted();
    if (rootHead.kind === 'found' && rootHead.revision === revision && isSessionCurrent()) return;
  }
  throw stale();
}
