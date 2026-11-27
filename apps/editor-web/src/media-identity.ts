import type { AssetRecordV1 } from '@joy-media/project-schema';
import { sha256OfBlob } from './blob-sha256.js';
import { SHIPPED_SAMPLES, namesShippedSample, type ShippedSample } from './shipped-samples.js';
import {
  catalogIntegrityClaim,
  recordIntegrityClaim,
  type IntegrityClaim,
} from './integrity-claim.js';

/**
 * The one set of rules that decides which bytes an asset id may show. The resolver (what plays
 * and exports) and the missing-media list (what the user is asked to recover) both use these, so
 * an asset is listed exactly when the resolver would not serve it from the cache or the shipped file.
 */

export {
  catalogIntegrityClaim,
  recordIntegrityClaim,
  type IntegrityClaim,
} from './integrity-claim.js';

/** Imported media with no established original must never inherit a shared cache identity. */
export function isUnresolvedImportedOriginal(assetId: string, record: unknown): boolean {
  if (assetId.startsWith('unresolved-import-')) return true;
  if (typeof record !== 'object' || record === null) return false;
  const identity = (record as { readonly originalIdentity?: unknown }).originalIdentity;
  return (
    typeof identity === 'object' &&
    identity !== null &&
    (identity as { readonly state?: unknown }).state === 'unresolved-import'
  );
}

/** The own record's claim followed by the catalog's, when either exists. */
export function integrityClaims(
  own: Pick<AssetRecordV1, 'sha256' | 'bytes'> | undefined,
  catalog: IntegrityClaim | undefined,
): readonly IntegrityClaim[] {
  return [
    ...(own === undefined ? [] : [recordIntegrityClaim(own.sha256, own.bytes)]),
    ...(catalog === undefined
      ? []
      : [
          catalog.malformed === true
            ? { ...catalogIntegrityClaim(catalog.sha256, catalog.bytes), malformed: true as const }
            : catalogIntegrityClaim(catalog.sha256, catalog.bytes),
        ]),
  ];
}

/**
 * True only when some claim states a valid checksum, no claim is malformed, and the file satisfies
 * every stated checksum and every stated size. The checksum is the identity; a size alone proves
 * nothing, so an unhashed record never vouches for a cached file under the same id. `digest` lets a
 * caller reuse a checksum it already took for this same Blob.
 */
export async function provenByClaims(
  blob: Blob,
  claims: readonly IntegrityClaim[],
  digest: (blob: Blob) => Promise<string | undefined> = sha256OfBlob,
): Promise<boolean> {
  if (claims.some((claim) => claim.malformed === true)) return false;
  if (!claims.some((claim) => claim.sha256 !== undefined)) return false;
  if (claims.some((claim) => claim.bytes !== undefined && claim.bytes !== blob.size)) return false;
  const actual = await digest(blob);
  return (
    actual !== undefined &&
    claims.every((claim) => claim.sha256 === undefined || claim.sha256 === actual)
  );
}

/**
 * The shipped file the asset may play when nothing is cached: only when the project's own record
 * names it by checksum (and size, if it states one) and kind, and no claim (the catalog's included)
 * states another or is malformed.
 */
export function shippedSampleFor(
  own: AssetRecordV1 | undefined,
  claims: readonly IntegrityClaim[],
): ShippedSample | undefined {
  const sample = namesShippedSample(own);
  if (sample === undefined) return undefined;
  return claims.every(
    (claim) =>
      claim.malformed !== true &&
      (claim.bytes === undefined || claim.bytes === sample.bytes) &&
      (claim.sha256 === undefined || claim.sha256 === sample.sha256),
  )
    ? sample
    : undefined;
}

export { SHIPPED_SAMPLES };
