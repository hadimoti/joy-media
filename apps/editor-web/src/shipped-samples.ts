import type { AssetRecordV1 } from '@joy-media/project-schema';
import { recordIntegrityClaim } from './integrity-claim.js';

/** One file the app ships under the existing reference route (T-R01). */
export interface ShippedSample {
  readonly url: string;
  readonly kind: 'video' | 'image' | 'audio';
  readonly mimeType: string;
  readonly sha256: string;
  readonly bytes: number;
}

/**
 * The shipped sample files by their fixed sample asset ids, with each file's checksum and size.
 * A record names one of these only by that checksum (and size, if stated); the id alone proves nothing.
 */
export const SHIPPED_SAMPLES: ReadonlyMap<string, ShippedSample> = new Map([
  [
    'asset-intro-sharp',
    {
      url: '/media/reference/asset-intro-sharp.mp4',
      kind: 'video',
      mimeType: 'video/mp4',
      sha256: '226eb7a8b17a03c04b4ec8286893366dab93989cb6bfd4fdc6cf0d434f1fadf8',
      bytes: 2_413_161,
    },
  ],
  [
    'asset-product-sharp',
    {
      url: '/media/reference/asset-product-sharp.mp4',
      kind: 'video',
      mimeType: 'video/mp4',
      sha256: 'f1377aaf1fbadbec5129d521228e428d9d4222f87055960d326ee2703279f57d',
      bytes: 2_587_002,
    },
  ],
  [
    'asset-intro',
    {
      url: '/media/reference/asset-intro.mp4',
      kind: 'video',
      mimeType: 'video/mp4',
      sha256: '251bfbd224c94447c39fbd8f5d58b58130e9c773e6a304a3de6e74f5325b66a7',
      bytes: 466_206,
    },
  ],
  [
    'asset-product',
    {
      url: '/media/reference/asset-product.mp4',
      kind: 'video',
      mimeType: 'video/mp4',
      sha256: '908ad9eaf7bb739fab7565b77126816c333e8d952df0abca08f837b455868484',
      bytes: 474_001,
    },
  ],
  [
    'asset-outro',
    {
      url: '/media/reference/asset-outro.mp4',
      kind: 'video',
      mimeType: 'video/mp4',
      sha256: '6f2f49088596919d2b406d994e54b896b416a89ed3ffd21d573feedc7bcf20d8',
      bytes: 439_333,
    },
  ],
  [
    'product-still',
    {
      url: '/media/reference/product-still.png',
      kind: 'image',
      mimeType: 'image/png',
      sha256: 'e3f47c0d0af75949845023a11f1275f4356e4c924ab63aaaa19ca47bf97bf12a',
      bytes: 110_238,
    },
  ],
  [
    'showcase-audio-asset',
    {
      url: '/media/reference/showcase-audio-asset.m4a',
      kind: 'audio',
      mimeType: 'audio/mp4',
      sha256: '82e5a58fa07ee030185b67c14d24c9ca14c0919c48be0df92f135c3c0b5ee852',
      bytes: 184_994,
    },
  ],
]);

/**
 * The shipped file of the record's sample id, when the record names it: the same kind, a valid
 * checksum equal to the file's, and a size equal to the file's when the record states one.
 */
export function namesShippedSample(record: AssetRecordV1 | undefined): ShippedSample | undefined {
  if (record === undefined) return undefined;
  const sample = SHIPPED_SAMPLES.get(record.id);
  if (sample === undefined || record.kind !== sample.kind) return undefined;
  const claim = recordIntegrityClaim(record.sha256, record.bytes);
  if (claim.malformed === true || claim.sha256 !== sample.sha256) return undefined;
  if (claim.bytes !== undefined && claim.bytes !== sample.bytes) return undefined;
  const mimeType = record.descriptor?.mimeType?.trim().toLowerCase() ?? '';
  if (mimeType !== '' && mimeType !== 'application/octet-stream' && mimeType !== sample.mimeType)
    return undefined;
  return sample;
}
