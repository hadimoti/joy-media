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
  const sha256 = await sha256OfBlob(file, signal === undefined ? {} : { signal });
  signal?.throwIfAborted();
  const mimeType = assetMediaMimeType(original.kind, [file.type, original.descriptor?.mimeType]);
  const sameBytes =
    sha256 === original.sha256 && (original.bytes === undefined || original.bytes === file.size);
  let descriptor: AssetRecordV1['descriptor'] = { mimeType };
  if (sameBytes) {
    descriptor = { ...original.descriptor, mimeType };
  } else if (
    typeof File !== 'undefined' &&
    file instanceof File &&
    (original.kind === 'video' || original.kind === 'audio' || original.kind === 'image')
  ) {
    const { describeMedia } = await import('./media-import.js');
    signal?.throwIfAborted();
    descriptor = { ...(await describeMedia(file, original.kind, mimeType)), mimeType };
    signal?.throwIfAborted();
  }
  return {
    id: replacementId,
    kind: original.kind,
    displayName: `${original.displayName} (replacement)`,
    sha256,
    bytes: file.size,
    descriptor,
  };
}

export { repointClipsTransaction, repointVisualDocument } from '@joy-media/commands';
