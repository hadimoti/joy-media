import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  materializeProjectFolderAsset, readSavedProjectLifecycleFromDatabase,
  type ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';
import { isUnresolvedImportAssetId } from '@joy-media/project-schema';

/** Bounded preview transfer; large originals require the separate streaming route. */
export const MAX_FOLDER_PREVIEW_BYTES = 32 * 1024 * 1024;
// Match the existing folder asset ID contract; IDs are opaque DB keys, not paths.
const HASH = /^[a-f0-9]{64}$/u;
export interface FolderPreviewRequest {
  readonly assetId: string;
  readonly mode: 'probe' | 'read';
}
type Identity = { readonly sha256: string; readonly bytes: number; readonly mimeType: string };
export type FolderPreviewResult =
  | { readonly kind: 'unbound' | 'not-declared' | 'unavailable' }
  | ({ readonly kind: 'available' } & Identity)
  | ({ readonly kind: 'ready'; readonly data: Uint8Array } & Identity);
const unavailable = { kind: 'unavailable' } as const;

export function parseFolderPreviewRequest(value: unknown): FolderPreviewRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).length !== 2 || typeof input.assetId !== 'string' ||
      input.assetId.length < 1 || input.assetId.length > 1024 || input.assetId.includes('\0') ||
      (input.mode !== 'probe' && input.mode !== 'read')) return undefined;
  return { assetId: input.assetId, mode: input.mode };
}

/** Read only the current saved project's declared owned original through the existing
 * verified materializer. Nothing accepts a renderer path or uses the shared library.
 * The caller holds the folder operation and serializes this project's worker requests.
 */
export async function readFolderPreview(
  handle: ProjectFolderHandle, db: DatabaseSync, request: FolderPreviewRequest,
): Promise<FolderPreviewResult> {
  const state = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
  if (state.kind !== 'found' || state.state !== 'active') return unavailable;
  const assets = state.head.bundle.visual.assets;
  if (!Object.hasOwn(assets, request.assetId)) return { kind: 'not-declared' };
  const asset = assets[request.assetId]!;
  if (asset.id !== request.assetId || asset.originalIdentity?.state === 'unresolved-import' ||
      isUnresolvedImportAssetId(asset.id) || !['audio', 'video', 'image'].includes(asset.kind) ||
      typeof asset.sha256 !== 'string' || !HASH.test(asset.sha256) ||
      typeof asset.bytes !== 'number' || !Number.isSafeInteger(asset.bytes) ||
      asset.bytes < 1 || asset.bytes > MAX_FOLDER_PREVIEW_BYTES) return unavailable;
  const mime = asset.descriptor?.mimeType;
  const mimeType = typeof mime === 'string' && /^[a-z]+\/[a-z0-9.+-]+$/iu.test(mime) &&
    mime.toLowerCase().startsWith(asset.kind + '/') ? mime : 'application/octet-stream';
  const identity = { sha256: asset.sha256, bytes: asset.bytes, mimeType };
  const scratch = await realpath(tmpdir());
  const root = await realpath(handle.root);
  const relation = relative(root, scratch);
  if (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + sep)) return unavailable;
  const materialized = await materializeProjectFolderAsset(handle, {
    id: asset.id, kind: asset.kind, sha256: identity.sha256, bytes: identity.bytes,
  }, scratch);
  if (!materialized.ok) return unavailable;
  try {
    if (materialized.value.asset.sha256 !== identity.sha256 ||
        materialized.value.asset.bytes !== identity.bytes) return unavailable;
    // Read into an explicitly bounded buffer; this is the private verified copy.
    // Probe uses the same verification as playback without transferring its bytes.
    const file = await open(materialized.value.path, 'r');
    let data: Buffer;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== identity.bytes) return unavailable;
      data = Buffer.alloc(identity.bytes + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== identity.bytes) return unavailable;
      data = data.subarray(0, offset);
      if (createHash('sha256').update(data).digest('hex') !== identity.sha256) return unavailable;
    } finally { await file.close(); }
    const current = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
    if (current.kind !== 'found' || current.state !== 'active' ||
        current.head.revision !== state.head.revision) return unavailable;
    return request.mode === 'probe' ? { kind: 'available', ...identity } :
      { kind: 'ready', ...identity, data: new Uint8Array(data) };
  } finally { await materialized.value.dispose(); }
}
