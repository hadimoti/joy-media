import type { ProjectBinScope } from './project-bin-store.js';

export type ImportTargetScope = Exclude<ProjectBinScope, 'stock'>;

export interface ImportCandidateFile {
  readonly fileId: string;
  readonly name: string;
  readonly size: number;
  readonly lastModified: number;
  readonly mimeType: string;
  readonly sha256?: string;
}

export interface ImportedAssetRecord {
  readonly assetId: string;
  readonly scope: ImportTargetScope;
  readonly projectId: string;
  readonly displayName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
  readonly originalPreserved: true;
}

export type ImportItemOutcome =
  | {
      readonly status: 'imported';
      readonly fileId: string;
      readonly asset: ImportedAssetRecord;
      readonly reconciledOnce: true;
    }
  | {
      readonly status: 'duplicate-skipped';
      readonly fileId: string;
      readonly existingAssetId: string;
      readonly reason: string;
    }
  | {
      readonly status: 'failed';
      readonly fileId: string;
      readonly fileName: string;
      readonly reason: string;
    }
  | {
      readonly status: 'cancelled';
      readonly fileId: string;
      readonly fileName: string;
    };

export interface MultiFileImportBatchResult {
  readonly scope: ImportTargetScope;
  readonly projectId: string;
  readonly openedNativePickerDirectly: boolean;
  readonly skippedTwoStepDrawer: true;
  readonly cancelled: boolean;
  readonly outcomes: readonly ImportItemOutcome[];
  readonly importedAssets: readonly ImportedAssetRecord[];
  readonly duplicatesSkipped: number;
  readonly failedCount: number;
  readonly originalsPreserved: true;
}

export interface MultiFileImportAdapter {
  readonly openNativePicker?: (options: {
    readonly multiple: true;
    readonly scope: ImportTargetScope;
  }) => Promise<readonly ImportCandidateFile[] | undefined>;
  readonly verifyAndIngestFile: (
    file: ImportCandidateFile,
    context: {
      readonly scope: ImportTargetScope;
      readonly projectId: string;
      readonly signal: AbortSignal;
    },
  ) => Promise<
    | {
        readonly ok: true;
        readonly assetId: string;
        readonly sha256: string;
        readonly bytes: number;
      }
    | { readonly ok: false; readonly reason: string }
  >;
  readonly reconcileIntoScope: (
    scope: ImportTargetScope,
    projectId: string,
    assets: readonly ImportedAssetRecord[],
  ) => Promise<void> | void;
}

/**
 * Resolves drop target scope from active Media scope:
 * Project drops stay in Project, Library drops stay in Library, and Stock falls back to Project.
 */
export function resolveDropImportScope(activeScope: ProjectBinScope): ImportTargetScope {
  return activeScope === 'library' ? 'library' : 'project';
}

function fileFingerprint(file: ImportCandidateFile): string {
  if (file.sha256 !== undefined && file.sha256.length > 0) {
    return `sha:${file.sha256}`;
  }
  return `meta:${file.name.toLowerCase()}::${file.size}::${file.lastModified}`;
}

/**
 * Direct & recoverable multi-file import pipeline (1B-03):
 * - Opens native picker immediately (no two-step upload drawer) or ingests scoped grid drops.
 * - Handles partial failures, cancellation, duplicate detection, and source verification truthfully
 *   without losing or silently duplicating successful siblings.
 * - Reconciles imported items once into the target scope and preserves all original files.
 */
export async function executeDirectMultiFileImport(options: {
  readonly trigger: 'native-picker' | 'scoped-drop';
  readonly activeScope: ProjectBinScope;
  readonly projectId: string;
  readonly files?: readonly ImportCandidateFile[];
  readonly existingFingerprints?: ReadonlyMap<string, string>;
  readonly adapter: MultiFileImportAdapter;
  readonly signal?: AbortSignal;
}): Promise<MultiFileImportBatchResult> {
  const scope = resolveDropImportScope(options.activeScope);
  const controller = new AbortController();
  const externalSignal = options.signal;
  const forwardAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
  } else {
    externalSignal?.addEventListener('abort', forwardAbort, { once: true });
  }

  let openedNativePickerDirectly = false;
  let candidates: readonly ImportCandidateFile[] = options.files ?? [];
  try {
    if (options.trigger === 'native-picker') {
      if (options.adapter.openNativePicker === undefined) {
        return {
          scope,
          projectId: options.projectId,
          openedNativePickerDirectly: false,
          skippedTwoStepDrawer: true,
          cancelled: true,
          outcomes: [],
          importedAssets: [],
          duplicatesSkipped: 0,
          failedCount: 0,
          originalsPreserved: true,
        };
      }
      openedNativePickerDirectly = true;
      const picked = await options.adapter.openNativePicker({ multiple: true, scope });
      if (picked === undefined || picked.length === 0) {
        return {
          scope,
          projectId: options.projectId,
          openedNativePickerDirectly: true,
          skippedTwoStepDrawer: true,
          cancelled: true,
          outcomes: [],
          importedAssets: [],
          duplicatesSkipped: 0,
          failedCount: 0,
          originalsPreserved: true,
        };
      }
      candidates = picked;
    }

    const seenByFingerprint = new Map<string, string>(options.existingFingerprints ?? []);
    const seenBySha = new Map<string, string>();
    for (const [key, assetId] of seenByFingerprint) {
      if (key.startsWith('sha:')) seenBySha.set(key, assetId);
    }

    const outcomes: ImportItemOutcome[] = [];
    const importedAssets: ImportedAssetRecord[] = [];
    let duplicatesSkipped = 0;
    let failedCount = 0;
    let cancelled = false;

    for (const file of candidates) {
      if (controller.signal.aborted) {
        cancelled = true;
        outcomes.push({ status: 'cancelled', fileId: file.fileId, fileName: file.name });
        continue;
      }

      const fp = fileFingerprint(file);
      const existingId = seenByFingerprint.get(fp);
      if (existingId !== undefined) {
        duplicatesSkipped += 1;
        outcomes.push({
          status: 'duplicate-skipped',
          fileId: file.fileId,
          existingAssetId: existingId,
          reason: `Duplicate of existing asset (${existingId})`,
        });
        continue;
      }

      try {
        const result = await options.adapter.verifyAndIngestFile(file, {
          scope,
          projectId: options.projectId,
          signal: controller.signal,
        });
        if (!result.ok) {
          failedCount += 1;
          outcomes.push({
            status: 'failed',
            fileId: file.fileId,
            fileName: file.name,
            reason: result.reason,
          });
          continue;
        }
        const shaKey = `sha:${result.sha256}`;
        const existingShaAsset = seenBySha.get(shaKey);
        if (existingShaAsset !== undefined) {
          duplicatesSkipped += 1;
          outcomes.push({
            status: 'duplicate-skipped',
            fileId: file.fileId,
            existingAssetId: existingShaAsset,
            reason: `Identical verified content already present (${existingShaAsset})`,
          });
          continue;
        }

        const record: ImportedAssetRecord = {
          assetId: result.assetId,
          scope,
          projectId: options.projectId,
          displayName: file.name,
          sha256: result.sha256,
          bytes: result.bytes,
          mimeType: file.mimeType,
          originalPreserved: true,
        };
        seenByFingerprint.set(fp, record.assetId);
        seenBySha.set(shaKey, record.assetId);
        importedAssets.push(record);
        outcomes.push({
          status: 'imported',
          fileId: file.fileId,
          asset: record,
          reconciledOnce: true,
        });
      } catch (error) {
        if (
          controller.signal.aborted ||
          (error instanceof DOMException && error.name === 'AbortError')
        ) {
          cancelled = true;
          outcomes.push({ status: 'cancelled', fileId: file.fileId, fileName: file.name });
        } else {
          failedCount += 1;
          outcomes.push({
            status: 'failed',
            fileId: file.fileId,
            fileName: file.name,
            reason: error instanceof Error ? error.message : 'Import verification failed',
          });
        }
      }
    }

    // Reconcile all verified siblings ONCE even when other files failed or the batch was cancelled.
    if (importedAssets.length > 0) {
      await options.adapter.reconcileIntoScope(scope, options.projectId, importedAssets);
    }

    return {
      scope,
      projectId: options.projectId,
      openedNativePickerDirectly,
      skippedTwoStepDrawer: true,
      cancelled,
      outcomes,
      importedAssets,
      duplicatesSkipped,
      failedCount,
      originalsPreserved: true,
    };
  } finally {
    externalSignal?.removeEventListener('abort', forwardAbort);
  }
}
