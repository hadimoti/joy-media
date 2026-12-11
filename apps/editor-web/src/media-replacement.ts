import type { AssetRecordV1 } from '@joy-media/project-schema';
import { sha256OfBlob } from './blob-sha256.js';
import { assetMediaMimeType } from './asset-mime-type.js';

export { sha256OfBlob };

/**
 * Builds the record for a replacement asset. It carries its own checksum and
 * length, so it verifies on its own. The original record is never modified.
 */
export async function buildReplacementAsset(
  original: AssetRecordV1,
  replacementId: string,
  file: Blob,
  signal?: AbortSignal,
): Promise<AssetRecordV1> {
  return {
    id: replacementId,
    kind: original.kind,
    displayName: `${original.displayName} (replacement)`,
    sha256: await sha256OfBlob(file, signal === undefined ? {} : { signal }),
    bytes: file.size,
    descriptor: {
      ...(original.descriptor ?? {}),
      mimeType: assetMediaMimeType(original.kind, [file.type, original.descriptor?.mimeType]),
    },
  };
}

export { repointClipsTransaction, repointVisualDocument } from '@joy-media/commands';
