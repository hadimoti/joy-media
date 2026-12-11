import type { BrowserAsset } from './control-plane-client.js';
import {
  importLibraryFolderMedia,
  type DroppedMediaImportOptions,
  type FolderMediaImportTarget,
} from './media-import.js';

export async function importLibraryFolderAssetToProject(
  options: DroppedMediaImportOptions,
  target: FolderMediaImportTarget,
  source: { readonly witness: string; readonly asset: BrowserAsset },
): Promise<{
  readonly kind: 'imported';
  readonly asset: BrowserAsset;
  readonly cleanupWarning?: true;
}> {
  const imported = await importLibraryFolderMedia(options, target, source);
  const receipt = imported.folderReceipts?.[0];
  if (receipt === undefined)
    throw new Error(imported.failures[0]?.message ?? 'Library import was cancelled.');
  return {
    kind: 'imported',
    asset: receipt.asset,
    ...(receipt.cleanupWarning ? { cleanupWarning: true as const } : {}),
  };
}

export async function importOwnedLibraryFiles<T>(
  files: readonly File[],
  begin: (files: readonly File[]) => {
    current(): boolean;
    importFile(file: File, index: number): Promise<T>;
    place(assets: readonly T[]): void;
    cancel(): void;
    finish(): void;
  },
): Promise<void> {
  const batch = begin(files);
  try {
    const assets: T[] = [];
    for (let index = 0; index < files.length; index++) {
      if (!batch.current()) throw new Error('The import is no longer current.');
      assets.push(await batch.importFile(files[index]!, index));
    }
    if (!batch.current()) throw new Error('The import is no longer current.');
    batch.place(assets);
  } catch (error) {
    batch.cancel();
    throw error;
  } finally {
    batch.finish();
  }
}
