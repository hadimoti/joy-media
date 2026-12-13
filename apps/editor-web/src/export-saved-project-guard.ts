import { inspectFolderMediaImport } from './folder-media-preview.js';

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

/** Check both the live editor and the native folder before using or publishing an export. */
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
  // Even an export with no media handles must consult the live native folder head.
  const head = await inspectFolderMediaImport(projectId);
  signal.throwIfAborted();
  if (head.kind !== 'ready' || head.revision !== revision || !isSessionCurrent()) throw stale();
}
