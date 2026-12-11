import type { AssetRecordV1, JoyProjectV1 } from '@joy-media/project-schema';
import { shippedSampleFor, type IntegrityClaim } from './media-identity.js';
import { SHIPPED_SAMPLES, type ShippedSample } from './shipped-samples.js';
import { TIMELINE_ELEMENTS_SHOWCASE } from './timeline-elements-showcase.js';

/** Only an exact unmodified legacy built-in record can opt into a sharper preview.
 * Folder originals have already won before this is called; export never calls it. */
export function potentialSharpShowcase(
  projectId: string | undefined,
  project: JoyProjectV1 | undefined,
  asset: AssetRecordV1 | undefined,
): asset is AssetRecordV1 {
  if (
    projectId !== TIMELINE_ELEMENTS_SHOWCASE.id ||
    project?.id !== TIMELINE_ELEMENTS_SHOWCASE.id ||
    !asset
  )
    return false;
  if (asset.id !== 'asset-intro' && asset.id !== 'asset-product') return false;
  // Additional metadata could identify a relinked or user-owned original; never substitute it.
  if (Object.keys(asset).sort().join(',') !== 'bytes,descriptor,displayName,id,kind,sha256')
    return false;
  const descriptor = asset.descriptor;
  if (
    !descriptor ||
    Object.keys(descriptor).sort().join(',') !== 'durationUs,height,mimeType,width' ||
    descriptor.mimeType !== 'video/mp4' ||
    descriptor.durationUs !== 30_000_000 ||
    descriptor.width !== 1080 ||
    descriptor.height !== 1920 ||
    asset.displayName !== (asset.id === 'asset-intro' ? 'Intro' : 'Product')
  )
    return false;
  const legacySample = SHIPPED_SAMPLES.get(asset.id);
  return (
    legacySample !== undefined &&
    asset.kind === legacySample.kind &&
    asset.sha256 === legacySample.sha256 &&
    asset.bytes === legacySample.bytes
  );
}

export function sharpShowcasePreview(
  projectId: string | undefined,
  project: JoyProjectV1 | undefined,
  asset: AssetRecordV1 | undefined,
  claims: readonly IntegrityClaim[],
): ShippedSample | undefined {
  if (!potentialSharpShowcase(projectId, project, asset)) return undefined;
  const legacy = shippedSampleFor(asset, claims);
  if (!legacy || asset.bytes !== legacy.bytes) return undefined;
  return SHIPPED_SAMPLES.get(`${asset.id}-sharp`);
}
