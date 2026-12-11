import type { BrowserAsset } from './control-plane-client.js';
import type { DroppedImportProgressState } from './DroppedImportProgress.js';
import type { JoyCodeAttachmentOwner } from './joy-code-attachment-chips.js';
import {
  openJoyCodeOpfsAssetCache,
  type JoyCodeStoredAssetMeta,
} from './joycode-opfs-assets.js';
import { importDroppedMediaFiles, type FolderMediaImportTarget } from './media-import.js';

export interface JoyCodeAttachmentIntakeScope {
  readonly projectId: string;
  readonly catalogProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly draftEpoch: number;
  readonly scopeEpoch: number;
}

export interface JoyCodeAttachedAssetRecord {
  readonly assetId: string;
  readonly kind: 'image' | 'video' | 'audio' | 'markdown';
  readonly displayName: string;
  readonly source?: 'joycode-folder' | 'project-folder';
  readonly verifiedIdentity?: { readonly sha256: string; readonly bytes: number };
}

export interface JoyCodeOpfsAttachmentPort {
  put(file: File): Promise<JoyCodeStoredAssetMeta>;
  getVerified(
    assetId: string,
  ): Promise<{ readonly sha256: string; readonly bytes: number } | undefined>;
}

export interface JoyCodeAttachmentIntakeResult {
  readonly attached: readonly JoyCodeAttachedAssetRecord[];
  readonly cancelled: boolean;
  readonly diagnostic?: string;
}

export function sameJoyCodeAttachmentIntakeScope(
  left: JoyCodeAttachmentIntakeScope,
  right: JoyCodeAttachmentIntakeScope,
): boolean {
  return (
    left.projectId === right.projectId &&
    left.catalogProjectId === right.catalogProjectId &&
    left.sessionId === right.sessionId &&
    left.conversationId === right.conversationId &&
    left.draftEpoch === right.draftEpoch &&
    left.scopeEpoch === right.scopeEpoch
  );
}

export function isMarkdownAttachmentFile(file: Pick<File, 'name' | 'type'>): boolean {
  const lower = file.name.trim().toLowerCase();
  return (
    file.type === 'text/markdown' ||
    file.type === 'text/x-markdown' ||
    lower.endsWith('.md') ||
    (file.type === 'text/plain' && lower.endsWith('.md'))
  );
}

export function desktopAttachmentIntakeAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.joyDesktop?.importDroppedFiles === 'function'
  );
}

export function desktopFolderImportAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.location?.origin === 'joy-media-app://renderer' &&
    window.joyDesktop?.channels?.includes('desktop.media.project.folder.import-dropped') === true &&
    window.joyDesktop?.channels?.includes('desktop.media.project.folder.import-stream') === true
  );
}

function sanitizeAttachmentDiagnostic(text: string): string {
  return text
    .replaceAll('\0', '')
    .replace(/[A-Za-z]:[\\/][^\s,;)]+/g, '[path]')
    .replace(/\\\\[^\s,;)]+/g, '[path]')
    .trim();
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      resolve(undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? undefined : value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) resolve(undefined);
        else reject(error);
      },
    );
  });
}

export async function runJoyCodeAttachmentIntake(options: {
  readonly files: readonly File[];
  readonly scope: JoyCodeAttachmentIntakeScope;
  readonly owner: JoyCodeAttachmentOwner;
  readonly isScopeCurrent: () => boolean;
  readonly signal: AbortSignal;
  readonly projectTitle: string;
  readonly nativeApprovalRequired?: boolean;
  readonly onProgress?: (progress: DroppedImportProgressState) => void;
  readonly onAttachAsset: (
    asset: JoyCodeAttachedAssetRecord,
    owner: JoyCodeAttachmentOwner,
  ) => void;
  readonly onProjectAssetImported?: (asset: BrowserAsset) => void;
  readonly openOpfsCache?: () => Promise<JoyCodeOpfsAttachmentPort>;
  readonly importDesktopFiles?: typeof importDroppedMediaFiles;
  readonly useDesktopImport?: boolean;
  readonly useFolderTarget?: boolean;
}): Promise<JoyCodeAttachmentIntakeResult> {
  const {
    files,
    scope,
    owner,
    isScopeCurrent,
    signal,
    projectTitle,
    nativeApprovalRequired = false,
    onProgress,
    onAttachAsset,
    onProjectAssetImported,
  } = options;
  const active = () => !signal.aborted && isScopeCurrent();
  if (files.length === 0 || !active()) {
    return { attached: [], cancelled: signal.aborted };
  }

  const useDesktop = options.useDesktopImport ?? desktopAttachmentIntakeAvailable();
  const diagnostics: string[] = [];

  const scopeProgressMeta = {
    projectId: scope.catalogProjectId,
    conversationId: scope.conversationId,
    draftEpoch: scope.draftEpoch,
  } as const;

  const reportProgress = (
    fileName: string,
    current: number,
    total: number,
    ratio: number,
  ): void => {
    if (!active()) return;
    onProgress?.({
      fileName,
      current,
      total,
      percentage: Math.min(100, Math.max(0, Math.round(ratio * 100))),
      cancelling: signal.aborted,
      scope: scopeProgressMeta,
    });
  };

  if (useDesktop) {
    const markdownFiles = files.filter((file) => isMarkdownAttachmentFile(file));
    const mediaOrUnknownFiles = files.filter((file) => !isMarkdownAttachmentFile(file));
    const pendingProjectAssets: BrowserAsset[] = [];
    const pendingChips: JoyCodeAttachedAssetRecord[] = [];
    let cancelled = false;

    if (mediaOrUnknownFiles.length > 0) {
      const useFolder = options.useFolderTarget ?? desktopFolderImportAvailable();
      const folderTarget: FolderMediaImportTarget | undefined = useFolder
        ? {
            projectId: scope.catalogProjectId,
            stillCurrent: active,
            signal,
            ...(!nativeApprovalRequired ? { allowUnboundLegacy: true } : {}),
          }
        : undefined;
      const runDesktopImport = options.importDesktopFiles ?? importDroppedMediaFiles;
      const batchResult = await runDesktopImport({
        projectId: scope.catalogProjectId,
        projectTitle,
        files: mediaOrUnknownFiles,
        signal,
        ...(folderTarget === undefined ? {} : { folderTarget }),
        onProgress: (progress) => {
          const mediaTotal = Math.max(1, mediaOrUnknownFiles.length);
          const scaledRatio =
            markdownFiles.length === 0
              ? progress.ratio
              : ((progress.current ?? 1) - 1 + progress.ratio) / Math.max(1, files.length) ||
                (progress.ratio * mediaTotal) / files.length;
          reportProgress(
            progress.fileName ?? mediaOrUnknownFiles[0]?.name ?? 'Attachment',
            progress.current ?? 1,
            files.length,
            scaledRatio,
          );
        },
      });
      if (!active() || batchResult?.cancelled === true) {
        return { attached: [], cancelled: true };
      }
      if (batchResult !== undefined) {
        if (batchResult.skippedMessage !== undefined) {
          diagnostics.push(sanitizeAttachmentDiagnostic(batchResult.skippedMessage));
        }
        for (const failure of batchResult.failures) {
          diagnostics.push(
            sanitizeAttachmentDiagnostic(`${failure.displayName}: ${failure.message}`),
          );
        }
        const folderIds = new Set(
          (batchResult.folderReceipts ?? []).map((receipt) => receipt.assetId),
        );
        for (const asset of batchResult.assets) {
          if (!active()) {
            cancelled = true;
            break;
          }
          pendingProjectAssets.push(asset);
          pendingChips.push({
            assetId: asset.id,
            kind: asset.kind,
            displayName: asset.displayName,
            source: folderIds.has(asset.id) ? 'project-folder' : 'joycode-folder',
            verifiedIdentity: { sha256: asset.sha256, bytes: asset.bytes },
          });
        }
      }
    }

    if (!cancelled && active() && markdownFiles.length > 0) {
      const cache = await (options.openOpfsCache ?? openJoyCodeOpfsAssetCache)();
      const mediaOffset = mediaOrUnknownFiles.length;
      for (const [index, file] of markdownFiles.entries()) {
        if (!active()) {
          cancelled = true;
          break;
        }
        const overallCurrent = mediaOffset + index + 1;
        reportProgress(
          file.name,
          overallCurrent,
          files.length,
          (overallCurrent - 0.5) / files.length,
        );
        const meta = await awaitWithAbort(cache.put(file), signal);
        if (meta === undefined || !active()) {
          cancelled = true;
          break;
        }
        const verified = await awaitWithAbort(cache.getVerified(meta.assetId), signal);
        if (verified === undefined || !active()) {
          if (!active()) {
            cancelled = true;
            break;
          }
          throw new Error('Cached attachment failed verification');
        }
        if (verified.sha256 !== meta.sha256 || verified.bytes !== meta.bytes) {
          throw new Error('Cached attachment failed verification');
        }
        pendingChips.push({
          assetId: meta.assetId,
          kind: meta.kind,
          displayName: meta.displayName,
          source: 'joycode-folder',
          verifiedIdentity: { sha256: verified.sha256, bytes: verified.bytes },
        });
        reportProgress(file.name, overallCurrent, files.length, overallCurrent / files.length);
      }
    }

    if (cancelled || !active()) {
      return { attached: [], cancelled: true };
    }
    for (const asset of pendingProjectAssets) {
      if (!active()) return { attached: [], cancelled: true };
      onProjectAssetImported?.(asset);
    }
    if (!active()) {
      return { attached: [], cancelled: true };
    }
    for (const chip of pendingChips) {
      onAttachAsset(chip, owner);
    }

    return {
      attached: pendingChips,
      cancelled: false,
      ...(diagnostics.length === 0 ? {} : { diagnostic: diagnostics.join(' ') }),
    };
  }

  const cache = await awaitWithAbort(
    (options.openOpfsCache ?? openJoyCodeOpfsAssetCache)(),
    signal,
  );
  if (cache === undefined || !active()) return { attached: [], cancelled: true };
  const pendingChips: JoyCodeAttachedAssetRecord[] = [];
  for (const [index, file] of files.entries()) {
    if (!active()) return { attached: [], cancelled: true };
    reportProgress(file.name, index + 1, files.length, (index + 0.25) / files.length);
    const meta = await awaitWithAbort(cache.put(file), signal);
    if (meta === undefined || !active()) return { attached: [], cancelled: true };
    const verified = await awaitWithAbort(cache.getVerified(meta.assetId), signal);
    if (verified === undefined || !active()) {
      if (!active()) {
        // Keep the unattached entry until exclusive ownership of cleanup is established.
        return { attached: [], cancelled: true };
      }
      throw new Error('Cached attachment failed verification');
    }
    if (verified.sha256 !== meta.sha256 || verified.bytes !== meta.bytes) {
      throw new Error('Cached attachment failed verification');
    }
    pendingChips.push({
      assetId: meta.assetId,
      kind: meta.kind,
      displayName: meta.displayName,
      source: 'joycode-folder',
      verifiedIdentity: { sha256: verified.sha256, bytes: verified.bytes },
    });
    reportProgress(file.name, index + 1, files.length, (index + 1) / files.length);
  }
  if (!active()) {
    return { attached: [], cancelled: true };
  }
  for (const chip of pendingChips) {
    onAttachAsset(chip, owner);
  }
  return { attached: pendingChips, cancelled: false };
}
