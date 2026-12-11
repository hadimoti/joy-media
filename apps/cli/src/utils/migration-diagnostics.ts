// Paths, project IDs and free-form errors may contain private data. Expose only
// fixed recovery instructions and a verified manifest digest.
const ACTIONS = new Set([
  'Repair or supply an intact verified T1 pre-migration backup before attempting rollback.',
  'Supply a complete verified T1 pre-migration backup directory and retry rollback.',
  'Supply a fresh restore destination before attempting catalog rollback.',
  'Backup snapshot payload is invalid or does not match the target project UUID.',
  'Backup snapshot contains an invalid project bundle; rollback refused without changing state.',
  'Destination folder was not registered in the catalog; inspect or remove the partial folder and retry from the intact legacy source and backup.',
  'Destination folder was not registered in the catalog; inspect or remove the partial folder and retry.',
  'Destination folder was not registered in the catalog; legacy source and backup remain intact.',
  'Destination folder failed post-close verification and was not registered in the catalog.',
  'Destination folder is verified on disk, but catalog binding could not be recorded.',
  'Destination folder is intact on disk, but catalog pointer was not switched.',
  'Destination folder is verified on disk, but catalog cutover was refused; existing catalog pointer was left unchanged.',
  'Keep the verified backup; this format requires a recovery path that preserves all project documents.',
  'Non-cooperating legacy mutation detected before catalog cutover; preserve both the verified folder and divergent legacy source without deleting either.',
  'Non-cooperating writer mutated the legacy database after migration fence; preserve both generations and reconcile before rollback.',
  'Non-cooperating writer or external removal altered the bound legacy database; preserve both generations and reconcile before rollback.',
  'Verify the original fenced legacy database matches the migrated project before attempting rollback.',
  'Supply the matching verified T1 pre-migration backup directory before attempting rollback.',
  'Divergent alternate legacy database detected before fencing; reconcile edits and preserve both backup and alternate legacy state.',
  'Divergent alternate legacy profile detected before catalog cutover; preserve both generations without destructive overwrite.',
  'Legacy source diverged from verified backup before fencing; inspect and preserve both legacy database and verified backup.',
  'Choose a fresh --restore-db path away from active or linked SQLite sidecars.',
  'Choose a fresh --restore-db path instead of targeting a database with active or uncheckpointed sidecars.',
  'Choose a fresh --restore-db path inside a new isolated directory.',
  'Choose a fresh non-existent parent directory for --restore-db.',
  'Choose a fresh --restore-db path inside a brand-new directory.',
  'Choose a fresh --restore-db regular file path.',
  'Choose a fresh, unlinked --restore-db path.',
  'Choose a fresh --restore-db path that does not target a JOY folder or catalog database.',
  'Choose a fresh --restore-db path; existing files are never replaced.',
]);

export interface MigrationDiagnostics {
  readonly recovery?: {
    readonly operation: 'migration' | 'rollback' | 'media-resolution';
    readonly action: string;
  };
  readonly backup?: { readonly manifestSha256: string };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function migrationDiagnostics(
  value: unknown,
  fallbackOperation?: 'migration' | 'rollback',
): MigrationDiagnostics {
  const input = object(value);
  const recovery = object(input?.recovery);
  const backup = object(input?.backup);
  const operationId = recovery?.operationId;
  // Machine envelopes receive already normalized diagnostics; validate them again.
  const operation =
    recovery?.operation === 'migration' ||
    recovery?.operation === 'rollback' ||
    recovery?.operation === 'media-resolution'
      ? recovery.operation
      : operationId === 'legacy-migration-rollback'
        ? 'rollback'
        : operationId === 'legacy-media-resolution'
          ? 'media-resolution'
          : typeof operationId === 'string' && /^[a-f0-9]{64}$/u.test(operationId)
            ? 'migration'
            : recovery === undefined
              ? undefined
              : fallbackOperation;
  const action =
    typeof recovery?.action === 'string' && ACTIONS.has(recovery.action)
      ? recovery.action
      : 'Inspect the project and backup before retrying.';
  const digest = backup?.manifestSha256;
  return {
    ...(operation === undefined ? {} : { recovery: { operation, action } }),
    ...(typeof digest === 'string' && /^[a-f0-9]{64}$/u.test(digest)
      ? { backup: { manifestSha256: digest } }
      : {}),
  };
}
