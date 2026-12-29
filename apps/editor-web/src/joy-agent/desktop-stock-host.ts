import {
  STOCK_CREDENTIAL_STORAGE_ERROR,
  STOCK_LIBRARY_STORAGE_ERROR,
  toSafeStockErrorMessage,
} from '@joy-media/project-persistence/stock-errors';
import {
  cancelDesktopStockDownload,
  downloadDesktopStockAsset,
  hasDesktopStockBridge,
  getDesktopAssetLibraryEntry,
  readDesktopLibraryOriginal,
  resolveDesktopAssetUrl,
  type DesktopStockDownloadResult,
  searchDesktopStockAssets,
} from '../desktop-client.js';
import { sha256OfBlob } from '../blob-sha256.js';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import {
  isPlaceableCatalogBrowserAsset,
  type LibraryFolderPlacementController,
} from '../owned-library-import.js';
import type { HostRpcJson } from './host-rpc.js';
import type {
  JoyAgentStockImportRequest,
  JoyAgentStockSearchRequest,
  JoyAgentStockToolAdapter,
} from './tool-bridge.js';

export interface VerifiedStockAsset {
  readonly record: AssetRecordV1;
  readonly resolve?: (signal: AbortSignal) => Promise<VerifiedStockAsset>;
  readonly markAttached?: () => void;
  readonly publishOnApproval?: () => Promise<void>;
  readonly expiresAt?: number;
  readonly previewBlob?: Blob;
  readonly rollbackAttachment?: () => Promise<void>;
}

export interface DesktopStockHostOptions {
  readonly placement?: {
    readonly controller: Pick<LibraryFolderPlacementController, 'captureFence' | 'resolve'>;
    readonly assets: Map<string, VerifiedStockAsset>;
  };
  readonly onLibraryChanged?: () => void;
}

async function verifyStockOriginal(
  downloaded: DesktopStockDownloadResult,
  placement: NonNullable<DesktopStockHostOptions['placement']>,
  fence: ReturnType<LibraryFolderPlacementController['captureFence']>,
  signal: AbortSignal,
): Promise<string> {
  const lookedUp = await getDesktopAssetLibraryEntry(downloaded.assetId);
  signal.throwIfAborted();
  const source =
    isPlaceableCatalogBrowserAsset(lookedUp.entry) && lookedUp.entry.id === downloaded.assetId
      ? lookedUp.entry
      : undefined;
  if (
    !fence.isCurrent() ||
    !lookedUp.libraryWitness ||
    !isPlaceableCatalogBrowserAsset(source) ||
    source.sha256 !== downloaded.sha256 ||
    source.bytes !== downloaded.bytes ||
    source.kind !== downloaded.kind
  )
    throw new Error('Stock source changed');
  // stock_import owns only a library download. Resolve a project original only
  // if the subsequent proposal references this ID and still owns the project.
  const { id, kind, displayName, sha256, bytes, descriptor } = source;
  const witness = lookedUp.libraryWitness;
  placement.assets.set(id, {
    record: { id, kind, displayName, sha256, bytes, descriptor },
    resolve: async (proposalSignal) => {
      proposalSignal.throwIfAborted();
      if (!fence.isCurrent()) throw new Error('Stock destination changed');
      const resolution = await placement.controller.resolve(
        { asset: source, witness },
        { fence, surfaceGuard: { signal: proposalSignal }, reserveForProposal: true },
      );
      const rollbackAttachment =
        resolution.kind === 'resolved' ? resolution.rollbackAttachment : undefined;
      try {
        proposalSignal.throwIfAborted();
        if (resolution.kind === 'aborted' || !fence.isCurrent())
          throw new Error('Stock destination changed');
        const asset = resolution.kind === 'resolved' ? resolution.asset : resolution.verifiedAsset;
        if (!asset || asset.kind !== kind || asset.sha256 !== sha256 || asset.bytes !== bytes)
          throw new Error('Stock identity changed');
        let previewBlob: Blob | undefined;
        if (resolution.kind === 'resolved' && resolution.publishOnApproval) {
          if (bytes <= 32 * 1024 * 1024)
            previewBlob = await readDesktopLibraryOriginal(witness, source);
          else {
            const url = resolveDesktopAssetUrl(
              source.relativePath || (kind === 'image' ? 'images' : 'video') + '/' + id,
            );
            const response = await fetch(url, { signal: proposalSignal });
            if (!response.ok) throw new Error('Stock media unavailable');
            const blob = await response.blob();
            if (
              blob.size !== bytes ||
              (await sha256OfBlob(blob, { signal: proposalSignal })) !== sha256
            )
              throw new Error('Stock identity changed');
            previewBlob = blob.slice(0, bytes, source.descriptor.mimeType);
          }
        }
        await resolution.prepareAttachment?.();
        proposalSignal.throwIfAborted();
        if (!fence.isCurrent()) throw new Error('Stock destination changed');
        return {
          ...(previewBlob ? { previewBlob } : {}),
          record: {
            id: asset.id,
            kind,
            displayName: asset.displayName,
            sha256,
            bytes,
            descriptor: asset.descriptor,
          },
          ...(resolution.kind === 'resolved' && resolution.markAttached
            ? { markAttached: resolution.markAttached }
            : {}),
          ...(resolution.kind === 'resolved' && resolution.expiresAt
            ? { expiresAt: resolution.expiresAt }
            : {}),
          ...(resolution.kind === 'resolved' && resolution.publishOnApproval
            ? { publishOnApproval: resolution.publishOnApproval }
            : {}),
          ...(rollbackAttachment ? { rollbackAttachment } : {}),
        };
      } catch (error) {
        await rollbackAttachment?.();
        throw error;
      }
    },
  });
  return id;
}

function sanitizeStockText(raw: unknown, fallback: string, maxLen: number): string {
  const value = typeof raw === 'string' ? raw : '';
  const cleaned = value
    .replace(/(?:https?:|blob:|data:|file:|opfs:)\S*/gi, '[link]')
    .replace(/\b(?:bearer\s+\S+|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,})/gi, '[redacted]')
    .replace(/[A-Za-z]:\\[^\s"'`<>|*?]+/g, '[path]')
    .replace(/[A-Za-z]:\/[^\s"'`<>|*?]+/g, '[path]')
    .replace(/\\\\[^\s"'`<>|*?]+/g, '[path]')
    .replace(
      /(^|[\s"'(=])\/(?:Users|home|tmp|var|etc|opt|mnt|Volumes|Library|System|Applications|root|srv)\/[^\s"'`<>)]*/gi,
      '$1[path]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned.length > 0 ? cleaned : fallback).slice(0, maxLen);
}

async function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Main-thread desktop adapter for JoyCode stock search & Asset Library import.
 * Never leaks URLs, keys, or filesystem paths, and never mutates timeline state directly.
 */
export function createDesktopStockHost(
  options: DesktopStockHostOptions = {},
): JoyAgentStockToolAdapter {
  return {
    search: async (request: JoyAgentStockSearchRequest, context): Promise<HostRpcJson> => {
      context.signal.throwIfAborted();
      if (!hasDesktopStockBridge()) {
        return {
          ok: false,
          code: 'STOCK_UNAVAILABLE',
          message: 'Cloud stock search is available only inside JOY Media Desktop.',
        };
      }
      try {
        const res = await raceWithAbortSignal(
          searchDesktopStockAssets({
            query: request.query,
            ...(request.kind === undefined ? {} : { kind: request.kind }),
            ...(request.provider === undefined ? {} : { provider: request.provider }),
            ...(request.limit === undefined ? {} : { limit: request.limit }),
          }),
          context.signal,
        );
        context.signal.throwIfAborted();
        return {
          ok: true,
          query: sanitizeStockText(res.query, request.query, 200),
          kind: res.kind,
          page: res.page,
          items: res.items.map((item) => ({
            id: item.id,
            provider: item.provider,
            kind: item.kind,
            title: sanitizeStockText(item.title, `${item.provider} ${item.kind}`, 140),
            author: sanitizeStockText(item.author, 'Creator', 100),
            width: item.width,
            height: item.height,
            ...(item.durationSec !== undefined && Number.isFinite(item.durationSec)
              ? { durationSec: item.durationSec }
              : {}),
          })),
          configuredProviders: [...res.configuredProviders],
          providerErrors: res.providerErrors.map((err) => ({
            provider: err.provider,
            message: toSafeStockErrorMessage(err.message, 'Stock provider request failed.'),
          })),
        };
      } catch (error) {
        if (context.signal.aborted) throw error;
        const message = toSafeStockErrorMessage(error, 'Stock media search failed.');
        return {
          ok: false,
          code:
            message === STOCK_CREDENTIAL_STORAGE_ERROR
              ? 'STOCK_STORAGE_ERROR'
              : 'STOCK_REQUEST_FAILED',
          message,
        };
      }
    },
    importStock: async (request: JoyAgentStockImportRequest, context): Promise<HostRpcJson> => {
      context.signal.throwIfAborted();
      if (!hasDesktopStockBridge()) {
        return {
          ok: false,
          code: 'STOCK_UNAVAILABLE',
          message: 'Cloud stock import is available only inside JOY Media Desktop.',
        };
      }
      const requestId = `stock-dl-${crypto.randomUUID()}`;
      const onAbort = (): void => {
        void cancelDesktopStockDownload(requestId).catch(() => undefined);
      };
      context.signal.addEventListener('abort', onAbort, { once: true });
      try {
        const fence = options.placement?.controller.captureFence(undefined, {
          signal: context.signal,
        });
        const downloaded = await raceWithAbortSignal(
          downloadDesktopStockAsset(request.stockId, { requestId }),
          context.signal,
        );
        context.signal.throwIfAborted();
        options.onLibraryChanged?.();
        const assetId =
          options.placement && fence
            ? await verifyStockOriginal(downloaded, options.placement, fence, context.signal)
            : downloaded.assetId;
        return {
          ok: true,
          assetId,
          displayName: sanitizeStockText(downloaded.displayName, downloaded.assetId, 160),
          kind: downloaded.kind,
          width: downloaded.width,
          height: downloaded.height,
          ...(downloaded.durationUs !== undefined ? { durationUs: downloaded.durationUs } : {}),
          alreadyInLibrary: downloaded.alreadyInLibrary,
          ...(downloaded.attributionTracked !== undefined
            ? { attributionTracked: downloaded.attributionTracked }
            : {}),
          attribution: {
            provider: downloaded.attribution.provider,
            author: sanitizeStockText(downloaded.attribution.author, 'Creator', 100),
          },
          hint: 'Saved in the local Asset Library. Stage timeline placement with timeline.insertExistingAsset via validate_proposal so the user can approve the edit.',
        };
      } catch (error) {
        if (context.signal.aborted) throw error;
        const message = toSafeStockErrorMessage(error, STOCK_LIBRARY_STORAGE_ERROR);
        return {
          ok: false,
          code:
            message === STOCK_LIBRARY_STORAGE_ERROR
              ? 'STOCK_STORAGE_ERROR'
              : 'STOCK_REQUEST_FAILED',
          message,
        };
      } finally {
        context.signal.removeEventListener('abort', onAbort);
      }
    },
  };
}
