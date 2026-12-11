import type { ProjectExportProcessEntry } from './export-history.js';

export const INTERNAL_EXPORT_CLEANUP_WARNING =
  'Some temporary export data may still use disk space.';

/** A no-match response does not prove whether a catalog reference ever existed. */
export async function confirmInternalExportCleanup(
  remove: () => Promise<{ readonly removed: boolean }>,
): Promise<boolean> {
  try {
    return (await remove()).removed === true;
  } catch {
    return false;
  }
}

export function updateInternalExportCleanupEntry(
  entry: ProjectExportProcessEntry,
  confirmedId: string | undefined,
  unconfirmed: boolean,
): ProjectExportProcessEntry {
  let updated = entry;
  if (confirmedId !== undefined && entry.stagedAssetId === confirmedId) {
    const { stagedAssetId: _stagedAssetId, ...cleaned } = entry;
    updated = cleaned;
  }
  if (unconfirmed && updated.internalCleanupUnconfirmed !== true)
    updated = { ...updated, internalCleanupUnconfirmed: true };
  return updated;
}

export function ExportInternalCleanupNotice({
  entry,
}: {
  readonly entry: ProjectExportProcessEntry;
}) {
  const unconfirmed =
    entry.internalCleanupUnconfirmed === true ||
    (entry.status !== 'running' && entry.stagedAssetId !== undefined);
  return unconfirmed ? <span> · {INTERNAL_EXPORT_CLEANUP_WARNING}</span> : null;
}
