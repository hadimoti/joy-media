import type { AssetRecordV1 } from '@joy-media/project-schema';
import { integrityClaims, isUnresolvedImportedOriginal, provenByClaims } from './media-identity.js';
import type { IntegrityClaim } from './integrity-claim.js';

/**
 * An adapter may assert `project-original` only when it obtained these exact bytes from an
 * authoritative original store. A matching digest alone cannot establish that provenance.
 * Proxy, unknown, URL-only and streaming sources need their own proven adapter before use here.
 */
export interface ExportOriginalCandidate {
  readonly assetId: string;
  readonly provenance: 'project-original' | 'proxy' | 'unknown';
  readonly blob: Blob;
}

/** Checks a candidate against the frozen project record and every applicable catalog claim. */
export async function verifyExportOriginalCandidate(
  assetId: string,
  record: AssetRecordV1 | undefined,
  candidate: ExportOriginalCandidate,
  catalogClaim?: IntegrityClaim,
): Promise<Blob | undefined> {
  if (
    record === undefined ||
    record.id !== assetId ||
    candidate.assetId !== assetId ||
    candidate.provenance !== 'project-original' ||
    isUnresolvedImportedOriginal(assetId, record)
  ) {
    return undefined;
  }
  // Require the frozen project itself to identify the bytes; a catalog-only hash is insufficient.
  const claims = integrityClaims(record, catalogClaim);
  if (claims[0]?.sha256 === undefined || !(await provenByClaims(candidate.blob, claims))) {
    return undefined;
  }
  return candidate.blob;
}
