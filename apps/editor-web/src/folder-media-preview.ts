import type { AssetRecordV1 } from '@joy-media/project-schema';
import { isUnresolvedImportedOriginal, provenByClaims, type IntegrityClaim } from './media-identity.js';

const CHANNEL = 'desktop.media.project.folder.preview';
const MAX_BYTES = 32 * 1024 * 1024;
type Preview =
  | { readonly kind: 'unbound' | 'not-declared' | 'unavailable' | 'available' }
  | { readonly kind: 'ready'; readonly blob: Blob };
const unavailable = { kind: 'unavailable' } as const;
const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** Consult the trusted native saved folder, never a pathname or arbitrary source.
 * Only genuinely unbound projects or not-yet-saved assets use the legacy resolver.
 */
export async function folderMediaPreview(
  projectId: string, asset: AssetRecordV1, claims: readonly IntegrityClaim[],
  mode: 'probe' | 'read',
): Promise<Preview> {
  const bridge = typeof window === 'undefined' ? undefined : window.joyDesktop;
  // The host reserves this capability for its packaged main-frame editor.
  // Development Desktop keeps its existing verified OPFS/library resolver.
  if (!bridge?.channels?.includes(CHANNEL) || window.location?.origin !== 'joy-media-app://renderer')
    return { kind: 'unbound' };
  if (isUnresolvedImportedOriginal(asset.id, asset)) return unavailable;
  try {
    const value = await bridge.invoke(CHANNEL, { version: 1, projectId, assetId: asset.id, mode });
    if (!record(value)) return unavailable;
    if (value.kind === 'unbound' || value.kind === 'not-declared') return { kind: value.kind };
    if (value.kind !== (mode === 'probe' ? 'available' : 'ready') ||
        typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sha256) ||
        typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes) ||
        value.bytes < 1 || value.bytes > MAX_BYTES ||
        typeof value.mimeType !== 'string' || !/^[a-z]+\/[a-z0-9.+-]+$/iu.test(value.mimeType) ||
        asset.sha256 !== value.sha256 || asset.bytes !== value.bytes ||
        claims.some(c => c.malformed || (c.sha256 !== undefined && c.sha256 !== value.sha256) ||
          (c.bytes !== undefined && c.bytes !== value.bytes))) return unavailable;
    if (mode === 'probe') return { kind: 'available' };
    if (!(value.data instanceof Uint8Array) || value.data.byteLength !== value.bytes) return unavailable;
    const blob = new Blob([new Uint8Array(value.data)], { type: value.mimeType });
    if (!(await provenByClaims(blob, claims))) return unavailable;
    return { kind: 'ready', blob };
  } catch { return unavailable; }
}
