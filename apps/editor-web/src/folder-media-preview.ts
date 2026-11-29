import type { AssetRecordV1 } from '@joy-media/project-schema';
import { isUnresolvedImportedOriginal, provenByClaims, type IntegrityClaim } from './media-identity.js';

const CHANNEL = 'desktop.media.project.folder.preview';
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_STREAM_BYTES = 5 * 1024 ** 3;
const RELEASE_CHANNEL = 'desktop.media.project.folder.preview.release';
const STREAM_TOKEN = /^[a-f0-9]{48}$/u;
export function supportsFolderStreamingPreview(): boolean {
  return typeof window !== 'undefined' && window.location?.origin === 'joy-media-app://renderer' &&
    window.joyDesktop?.channels?.includes(CHANNEL) === true &&
    window.joyDesktop.channels.includes(RELEASE_CHANNEL);
}
const RESTORE_CHANNEL = 'desktop.media.project.folder.restore-original';
const MAX_RESTORE_BYTES = 16 * 1024 * 1024;
const REPLACEMENT_CHANNEL = 'desktop.media.project.folder.import-replacement';
export const MAX_FOLDER_REPLACEMENT_BYTES = MAX_RESTORE_BYTES;
export function supportsFolderReplacement(): boolean {
  return typeof window !== 'undefined' && window.location?.origin === 'joy-media-app://renderer' &&
    window.joyDesktop?.channels?.includes(REPLACEMENT_CHANNEL) === true;
}
export type FolderProbe = 'available' | 'unavailable' | 'unbound' | 'not-declared' | 'ready' |
  { readonly kind: 'missing'; readonly revision: string };
type Preview =
  | { readonly kind: 'unbound' | 'not-declared' | 'unavailable' | 'available' }
  | { readonly kind: 'ready'; readonly blob: Blob }
  | { readonly kind: 'stream'; readonly url: string; readonly mimeType: string; readonly release: () => void }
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
    const folderOwned = /^folder-replacement-[a-f0-9]{16}$/u.test(asset.id);
    const draft = supportsFolderReplacement() && folderOwned &&
      (asset.kind === 'audio' || asset.kind === 'video' || asset.kind === 'image') &&
      typeof asset.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(asset.sha256) &&
      typeof asset.bytes === 'number' && Number.isSafeInteger(asset.bytes) &&
      asset.bytes > 0 && asset.bytes <= MAX_FOLDER_REPLACEMENT_BYTES &&
      typeof asset.descriptor?.mimeType === 'string'
      ? { kind: asset.kind, sha256: asset.sha256, bytes: asset.bytes, mimeType: asset.descriptor.mimeType }
      : undefined;
    const streaming = supportsFolderStreamingPreview() && typeof asset.bytes === 'number' &&
      asset.bytes > MAX_BYTES && asset.bytes <= MAX_STREAM_BYTES;
    const wireMode = streaming ? mode === 'probe' ? 'probe-stream' : 'stream' : mode;
    const value = await bridge.invoke(CHANNEL, { version: 1, projectId, assetId: asset.id, mode: wireMode,
      ...(draft === undefined ? {} : { draft }) });
    if (!record(value)) return unavailable;
    // An unbound project (including a package imported into a legacy project) still has
    // its ordinary verified resolver. A folder-bound owned draft must never use that fallback.
    if (value.kind === 'unbound') return { kind: 'unbound' };
    if (value.kind === 'not-declared') return folderOwned ? unavailable : { kind: 'not-declared' };
    let released = false;
    const token = value.kind === 'stream' && typeof value.token === 'string' && STREAM_TOKEN.test(value.token)
      ? value.token : undefined;
    const release = () => {
      if (released || token === undefined) return;
      released = true;
      try { void Promise.resolve(bridge.invoke(RELEASE_CHANNEL, { version: 1, projectId, token })).catch(() => undefined); }
      catch { /* close/shutdown remains responsible for any unreleased snapshot */ }
    };
    if ((value.kind !== (mode === 'probe' ? 'available' : streaming ? 'stream' : 'ready') && !(mode === 'probe' && value.kind === 'missing')) ||
        typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sha256) ||
        typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes) ||
        value.bytes < 1 || value.bytes > (streaming ? MAX_STREAM_BYTES : MAX_BYTES) ||
        typeof value.mimeType !== 'string' || !/^[a-z]+\/[a-z0-9.+-]+$/iu.test(value.mimeType) ||
        asset.sha256 !== value.sha256 || asset.bytes !== value.bytes ||
        claims.some(c => c.malformed || (c.sha256 !== undefined && c.sha256 !== value.sha256) ||
          (c.bytes !== undefined && c.bytes !== value.bytes))) { release(); return unavailable; }
    if (mode === 'probe') {
      if (value.kind === 'missing') return bridge.channels.includes(RESTORE_CHANNEL) &&
        value.bytes <= MAX_RESTORE_BYTES && typeof value.revision === 'string' &&
        value.revision.length > 0 && value.revision.length <= 256
        ? { kind: 'missing', revision: value.revision } : unavailable;
      return { kind: 'available' };
    }
    if (streaming) {
      if (token === undefined || value.bytes <= MAX_BYTES) { release(); return unavailable; }
      return { kind: 'stream', url: 'joy-media-app://renderer/_joy-folder-preview/' + token, mimeType: value.mimeType, release };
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


/** Store verified bytes in the bound folder before applying the undoable document edit. */
export async function importFolderReplacement(
  projectId: string, originalId: string, expectedRevision: string, asset: AssetRecordV1, file: Blob,
  stillWanted: () => boolean,
): Promise<'imported' | 'stale' | 'unconfirmed' | 'unavailable'> {
  if (!supportsFolderReplacement() || file.size < 1 || file.size > MAX_FOLDER_REPLACEMENT_BYTES ||
      asset.bytes !== file.size || typeof asset.sha256 !== 'string' ||
      typeof asset.descriptor?.mimeType !== 'string') return 'unavailable';
  if (!stillWanted()) return 'stale';
  let dataBase64: string;
  try {
    const chunks: string[] = [];
    for (let offset = 0; offset < file.size; offset += 24 * 1024) {
      if (!stillWanted()) return 'stale';
      const bytes = new Uint8Array(await file.slice(offset, offset + 24 * 1024).arrayBuffer());
      chunks.push(btoa(String.fromCharCode(...bytes)));
    }
    dataBase64 = chunks.join('');
  } catch { return 'unavailable'; }
  if (!stillWanted()) return 'stale';
  try {
    const result = await window.joyDesktop!.invoke(REPLACEMENT_CHANNEL, {
      version: 1, projectId, assetId: originalId, expectedRevision, replacementId: asset.id,
      sha256: asset.sha256, bytes: asset.bytes, mimeType: asset.descriptor.mimeType, dataBase64,
    });
    if (record(result) && result.kind === 'imported' && result.revision === expectedRevision &&
        result.replacementId === asset.id && result.sha256 === asset.sha256 && result.bytes === asset.bytes) return 'imported';
    if (record(result) && result.kind === 'stale') return 'stale';
    return 'unconfirmed';
  } catch { return 'unconfirmed'; }
}
