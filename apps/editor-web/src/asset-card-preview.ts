import type { BrowserAsset, BrowserDerivative } from './control-plane-client.js';
import type { AuthorizedDerivativeResolver } from './asset-resolver.js';
import type { OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';
import { preferredDerivative } from './asset-library-state.js';
import { revokeDetachedObjectUrl } from './media-object-url.js';

export type AssetThumbSource = 'derivative' | 'opfs' | 'library' | 'none';

export interface AssetThumbResult {
  readonly url?: string;
  readonly mimeType?: string;
  readonly source: AssetThumbSource;
  readonly revoke: () => void;
}

/**
 * Storage gateways can return an otherwise valid original as
 * `application/octet-stream`. Preserve a verified media descriptor in that
 * case so cards render the correct element (not a checkerboard fallback).
 */
export function previewMimeType(asset: BrowserAsset, blob?: Pick<Blob, 'type'>): string {
  const blobType = (blob?.type ?? '').trim().toLowerCase();
  const expectedPrefix = `${asset.kind}/`;
  if (blobType.startsWith(expectedPrefix)) return blobType;
  const descriptorType = asset.descriptor.mimeType.trim();
  return descriptorType.toLowerCase().startsWith(expectedPrefix)
    ? descriptorType.toLowerCase()
    : `${asset.kind}/unknown`;
}

/**
 * Matches a catalog/card asset back to an attached `.joyproj` `project.assets` record
 * by exact `id` or `(kind, sha256)` when `projectItems` deduplicated the entry.
 */
export function resolveMatchingProjectAssetId(
  projectAssets:
    | Readonly<
        Record<string, { readonly id: string; readonly kind: string; readonly sha256?: string }>
      >
    | undefined,
  asset: Pick<BrowserAsset, 'id' | 'kind' | 'sha256'>,
): string | undefined {
  if (projectAssets === undefined) return undefined;
  if (Object.hasOwn(projectAssets, asset.id)) return asset.id;
  if (typeof asset.sha256 === 'string' && asset.sha256.length > 0) {
    for (const candidate of Object.values(projectAssets)) {
      if (candidate.kind === asset.kind && candidate.sha256 === asset.sha256) {
        return candidate.id;
      }
    }
  }
  return undefined;
}

/**
 * Resolve a card preview URL from local data:
 * preferredDerivative -> OPFS original -> desktop library file -> bound .joyproj original -> none.
 */
export async function resolveAssetThumb(options: {
  readonly asset: BrowserAsset;
  readonly derivatives: readonly BrowserDerivative[];
  readonly projectId: string;
  readonly resolver: AuthorizedDerivativeResolver;
  readonly originalCache: OpfsOriginalAssetCache;
  readonly libraryUrl?: (relativePath: string) => string;
  readonly loadProjectOriginal?: (signal?: AbortSignal) => Promise<Blob | undefined>;
  readonly signal?: AbortSignal;
  /** Skip only the desktop-library fallback while still checking derivatives and OPFS. */
  readonly skipLibraryFallback?: boolean;
}): Promise<AssetThumbResult> {
  const {
    asset,
    derivatives,
    projectId,
    resolver,
    originalCache,
    libraryUrl,
    loadProjectOriginal,
    signal,
    skipLibraryFallback = false,
  } = options;

  // Audio artwork is useful for browsing but cannot serve as the sound source.
  const derivative = preferredDerivative(
    asset.kind === 'audio'
      ? derivatives.filter((candidate) => candidate.descriptor.mimeType.startsWith('audio/'))
      : derivatives,
  );
  if (derivative !== undefined) {
    try {
      const outcome = await resolver.resolve({
        projectId: asset.projectId || projectId,
        assetId: asset.id,
        derivative: {
          derivativeId: derivative.id,
          sha256: derivative.sha256,
          byteLength: derivative.bytes,
          mimeType: derivative.descriptor.mimeType,
        },
      });
      if (outcome.state === 'available-local') {
        return {
          url: outcome.url,
          mimeType: derivative.descriptor.mimeType,
          source: 'derivative',
          revoke: outcome.revoke,
        };
      }
    } catch {
      /* fall through */
    }
  }

  try {
    const local = await originalCache.get(asset.id);
    if (local !== undefined) {
      const url = URL.createObjectURL(local);
      return {
        url,
        mimeType: previewMimeType(asset, local),
        source: 'opfs',
        revoke: () => revokeDetachedObjectUrl(url),
      };
    }
  } catch {
    /* fall through */
  }

  if (skipLibraryFallback) return { source: 'none', revoke: () => undefined };

  const relativePath = asset.relativePath;
  if (libraryUrl !== undefined && typeof relativePath === 'string' && relativePath.length > 0) {
    return {
      url: libraryUrl(relativePath),
      mimeType: previewMimeType(asset),
      source: 'library',
      revoke: () => undefined,
    };
  }

  if (loadProjectOriginal !== undefined) {
    try {
      const projectOriginal = await loadProjectOriginal(signal);
      if (projectOriginal !== undefined && !signal?.aborted) {
        const url = URL.createObjectURL(projectOriginal);
        return {
          url,
          mimeType: previewMimeType(asset, projectOriginal),
          source: 'opfs',
          revoke: () => revokeDetachedObjectUrl(url),
        };
      }
    } catch {
      /* fall through */
    }
  }

  return { source: 'none', revoke: () => undefined };
}
