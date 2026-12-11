/** Pure dry-run contract for optional project-local automation.
 *
 * This module deliberately has no filesystem, process, or network adapter. Its
 * plans are descriptions for a future, separately authorized consumer.
 */
export interface LocalAutomationConfig {
  readonly projectId: string;
  readonly enabled: boolean;
  readonly watchFolder?: string;
  readonly postExportTargets?: readonly {
    readonly id: string;
    readonly kind: 'webhook' | 'script';
  }[];
}

export type LocalAutomationEvent =
  | { readonly type: 'watch-file'; readonly relativePath: string }
  | { readonly type: 'post-export'; readonly exportId: string };

export interface LocalAutomationDryRun {
  readonly mode: 'dry-run';
  readonly execution: 'not-performed';
  readonly projectId: string;
  readonly operations: readonly (
    | { readonly type: 'ingest-candidate'; readonly sourcePath: string }
    | {
        readonly type: 'notify-target';
        readonly targetId: string;
        readonly kind: 'webhook' | 'script';
        readonly exportId: string;
      }
  )[];
}

/** Build an inert plan only; callers cannot request real execution here. */
export function planLocalAutomation(
  config: LocalAutomationConfig,
  event: LocalAutomationEvent,
): LocalAutomationDryRun {
  const operations: LocalAutomationDryRun['operations'][number][] = [];

  if (config.enabled && event.type === 'watch-file' && config.watchFolder !== undefined) {
    const relativePath = normalizeSafeRelativePath(event.relativePath);
    if (relativePath !== undefined) {
      operations.push({
        type: 'ingest-candidate',
        sourcePath: `${config.watchFolder.replace(/[\\/]+$/u, '')}/${relativePath}`,
      });
    }
  }

  if (config.enabled && event.type === 'post-export' && event.exportId.length > 0) {
    for (const target of config.postExportTargets ?? []) {
      if (target.id.length > 0)
        operations.push({
          type: 'notify-target',
          targetId: target.id,
          kind: target.kind,
          exportId: event.exportId,
        });
    }
  }

  return {
    mode: 'dry-run',
    execution: 'not-performed',
    projectId: config.projectId,
    operations,
  };
}

function normalizeSafeRelativePath(value: string): string | undefined {
  if (
    value.length === 0 ||
    value.includes('\0') ||
    /^[\\/]/u.test(value) ||
    /^[A-Za-z]:/u.test(value)
  )
    return undefined;
  const segments = value.replace(/\\/gu, '/').split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..'))
    return undefined;
  return segments.join('/');
}
