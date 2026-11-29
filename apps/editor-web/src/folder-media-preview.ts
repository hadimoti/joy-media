import type { AssetRecordV1 } from '@joy-media/project-schema';
import { isUnresolvedImportedOriginal, provenByClaims, type IntegrityClaim } from './media-identity.js';

const CHANNEL = 'desktop.media.project.folder.preview';
const MAX_BYTES = 32 * 1024 * 1024;
const RESTORE_CHANNEL = 'desktop.media.project.folder.restore-original';
const MAX_RESTORE_BYTES = 16 * 1024 * 1024;
export type FolderProbe = 'available' | 'unavailable' | 'unbound' | 'not-declared' | 'ready' |
  { readonly kind: 'missing'; readonly revision: string };
type Preview =
  | { readonly kind: 'unbound' | 'not-declared' | 'unavailable' | 'available' }
  | { readonly kind: 'ready'; readonly blob: Blob }
  | { readonly kind: 'missing'; readonly revision: string };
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
    if ((value.kind !== (mode === 'probe' ? 'available' : 'ready') && !(mode === 'probe' && value.kind === 'missing')) ||
        typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sha256) ||
        typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes) ||
        value.bytes < 1 || value.bytes > MAX_BYTES ||
        typeof value.mimeType !== 'string' || !/^[a-z]+\/[a-z0-9.+-]+$/iu.test(value.mimeType) ||
        asset.sha256 !== value.sha256 || asset.bytes !== value.bytes ||
        claims.some(c => c.malformed || (c.sha256 !== undefined && c.sha256 !== value.sha256) ||
          (c.bytes !== undefined && c.bytes !== value.bytes))) return unavailable;
    if (mode === 'probe') {
      if (value.kind === 'missing') return bridge.channels.includes(RESTORE_CHANNEL) &&
        value.bytes <= MAX_RESTORE_BYTES && typeof value.revision === 'string' &&
        value.revision.length > 0 && value.revision.length <= 256
        ? { kind: 'missing', revision: value.revision } : unavailable;
      return { kind: 'available' };
    }
    if (!(value.data instanceof Uint8Array) || value.data.byteLength !== value.bytes) return unavailable;
    const blob = new Blob([new Uint8Array(value.data)], { type: value.mimeType });
    if (!(await provenByClaims(blob, claims))) return unavailable;
    return { kind: 'ready', blob };
  } catch { return unavailable; }
}


/** Exact restore is a bounded folder operation, never a legacy cache write. */
export async function restoreFolderMedia(
  projectId: string, assetId: string, expectedRevision: string, file: Blob,
  stillWanted: () => boolean,
): Promise<'restored' | 'stale' | 'unconfirmed' | 'unavailable'> {
  const bridge = typeof window === 'undefined' ? undefined : window.joyDesktop;
  if (!bridge?.channels?.includes(RESTORE_CHANNEL) || window.location?.origin !== 'joy-media-app://renderer' ||
      file.size < 1 || file.size > MAX_RESTORE_BYTES) return 'unavailable';
  if (!stillWanted()) return 'stale';
  let dataBase64: string;
  try {
    // A multiple of 3 keeps each intermediate base64 chunk unpadded.
    const chunks: string[] = [];
    for (let offset = 0; offset < file.size; offset += 24 * 1024) {
      const bytes = new Uint8Array(await file.slice(offset, offset + 24 * 1024).arrayBuffer());
      chunks.push(btoa(String.fromCharCode(...bytes)));
    }
    dataBase64 = chunks.join('');
  } catch { return 'unavailable'; }
  if (!stillWanted()) return 'stale';
  try {
    const result = await bridge.invoke(RESTORE_CHANNEL, { version: 1, projectId, assetId, expectedRevision, dataBase64 });
    if (record(result) && result.kind === 'restored' && result.revision === expectedRevision) return 'restored';
    if (record(result) && result.kind === 'stale') return 'stale';
    return 'unconfirmed';
  } catch { return 'unconfirmed'; }
}
