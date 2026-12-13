import type { JoyAgentToolBridge } from '@joy-media/joy-agent-engine';
import {
  downloadStockAssetToLibrary,
  searchStockAssets,
  toPublicStockAssetItem,
  toSafeStockErrorMessage,
  type StockDownloadResult,
} from '@joy-media/project-persistence/stock-providers';
import { resolveAssetLibraryDirectory } from '../commands/assets-cmd.js';

/** Downloads write only to the local Asset Library, independently of timeline approval. */
export function createAgentStockTools(
  libraryDirectory?: string,
  chooseAssetId = (downloaded: StockDownloadResult) => downloaded.assetId,
): Pick<JoyAgentToolBridge, 'searchStock' | 'importStock'> {
  const found = new Set<string>();
  return {
    async searchStock(input, signal) {
      try {
        const result = await searchStockAssets(
          {
            query: input.query,
            kind: input.kind ?? 'all',
            provider: input.provider ?? 'all',
            limit: Math.min(input.limit ?? 8, 12),
          },
          signal === undefined ? {} : { signal },
        );
        signal?.throwIfAborted();
        const items = result.items.map((item) => toPublicStockAssetItem(item));
        for (const item of items) found.add(item.id);
        return {
          ok: true,
          items,
          configuredProviders: result.configuredProviders,
          providerErrors: result.providerErrors,
        };
      } catch (error) {
        return { ok: false, error: toSafeStockErrorMessage(error, 'Stock search failed.') };
      }
    },
    async importStock({ stockId }, signal) {
      if (!found.has(stockId))
        return { ok: false, error: 'Select a stock ID returned by stock_search in this run.' };
      try {
        const downloaded = await downloadStockAssetToLibrary(
          { stockId, libraryDirectory: resolveAssetLibraryDirectory(libraryDirectory) },
          signal === undefined ? {} : { signal },
        );
        signal?.throwIfAborted();
        const assetId = chooseAssetId(downloaded);
        return {
          ok: true,
          assetId,
          ...(assetId === downloaded.assetId ? {} : { libraryAssetId: downloaded.assetId }),
          stockId: downloaded.stockId,
          kind: downloaded.kind,
          width: downloaded.width,
          height: downloaded.height,
          durationUs: downloaded.durationUs,
          attribution: downloaded.attribution,
          attributionTracked: downloaded.attributionTracked,
          alreadyInLibrary: downloaded.alreadyInLibrary,
        };
      } catch (error) {
        return { ok: false, error: toSafeStockErrorMessage(error, 'Stock import failed.') };
      }
    },
  };
}
