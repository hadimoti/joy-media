import { createHash } from 'node:crypto';
import { mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  importProjectFolderAsset,
  materializeProjectFolderAsset,
  readSavedProjectLifecycleFromDatabase,
  MAX_FOLDER_ORIGINAL_BYTES,
  type ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';
import { isUnresolvedImportAssetId } from '@joy-media/project-schema';
import { type FolderPreviewSnapshots } from './project-folder-preview-snapshots.js';

/** Bounded preview transfer; large originals require the separate streaming route. */
export const MAX_FOLDER_PREVIEW_BYTES = 32 * 1024 * 1024;
// The existing JSON-sized worker envelope stays below 32 MiB with this base64 budget.
export const MAX_FOLDER_RESTORE_BYTES = 16 * 1024 * 1024;
export interface FolderRestoreRequest {
  readonly assetId: string;
  readonly expectedRevision: string;
  readonly dataBase64: string;
}
export type FolderRestoreResult =
  | { readonly kind: 'unavailable' | 'stale' }
  | { readonly kind: 'restored'; readonly revision: string };
// Match the existing folder asset ID contract; IDs are opaque DB keys, not paths.
const HASH = /^[a-f0-9]{64}$/u;
export interface FolderReplacementRequest extends FolderRestoreRequest {
  readonly replacementId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
}
export type FolderReplacementResult =
  | { readonly kind: 'unavailable' | 'stale' }
  | {
      readonly kind: 'imported';
      readonly revision: string;
      readonly replacementId: string;
      readonly sha256: string;
      readonly bytes: number;
    };
export interface FolderPreviewRequest {
  readonly assetId: string;
  readonly mode: 'probe' | 'read' | 'probe-stream' | 'stream' | 'probe-recovery';
  readonly draft?: {
    readonly kind: 'audio' | 'video' | 'image' | 'lut';
    readonly sha256: string;
    readonly bytes: number;
    readonly mimeType: string;
  };
}
type Identity = { readonly sha256: string; readonly bytes: number; readonly mimeType: string };
export type FolderPreviewResult =
  | { readonly kind: 'unbound' | 'not-declared' | 'unavailable' }
  | ({ readonly kind: 'available' } & Identity)
  | ({ readonly kind: 'missing'; readonly revision: string } & Identity)
  | ({ readonly kind: 'ready'; readonly data: Uint8Array } & Identity)
  | ({ readonly kind: 'stream'; readonly token: string } & Identity);
const unavailable = { kind: 'unavailable' } as const;

export function parseFolderPreviewRequest(value: unknown): FolderPreviewRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).length !== (input.draft === undefined ? 2 : 3) ||
    typeof input.assetId !== 'string' ||
    input.assetId.length < 1 ||
    input.assetId.length > 1024 ||
    input.assetId.includes('\0') ||
    (input.mode !== 'probe' &&
      input.mode !== 'read' &&
      input.mode !== 'probe-stream' &&
      input.mode !== 'stream' &&
      input.mode !== 'probe-recovery')
  )
    return undefined;
  if (input.draft !== undefined) {
    const d = input.draft as Record<string, unknown> | null;
    if (
      !/^(?:folder-replacement-[a-f0-9]{16}|folder-import-[a-f0-9]{32})$/u.test(input.assetId) ||
      !d ||
      typeof d !== 'object' ||
      Array.isArray(d) ||
      Object.keys(d).length !== 4 ||
      (d.kind !== 'audio' && d.kind !== 'video' && d.kind !== 'image' && d.kind !== 'lut') ||
      typeof d.sha256 !== 'string' ||
      !HASH.test(d.sha256) ||
      typeof d.bytes !== 'number' ||
      !Number.isSafeInteger(d.bytes) ||
      d.bytes < 1 ||
      d.bytes > MAX_FOLDER_ORIGINAL_BYTES ||
      typeof d.mimeType !== 'string' ||
      !/^[a-z]+\/[a-z0-9.+-]+$/iu.test(d.mimeType) ||
      (d.kind === 'lut'
        ? d.mimeType !== 'application/x-cube' || d.bytes > MAX_FOLDER_PREVIEW_BYTES
        : !d.mimeType.toLowerCase().startsWith(d.kind + '/'))
    )
      return undefined;
    return {
      assetId: input.assetId,
      mode: input.mode,
      draft: { kind: d.kind, sha256: d.sha256, bytes: d.bytes, mimeType: d.mimeType },
    };
  }
  return { assetId: input.assetId, mode: input.mode };
}

/** Read only the current saved project's declared owned original through the existing
 * verified materializer. Nothing accepts a renderer path or uses the shared library.
 * The caller holds the folder operation and serializes this project's worker requests.
 */
export async function readFolderPreview(
  handle: ProjectFolderHandle,
  db: DatabaseSync,
  request: FolderPreviewRequest,
  snapshots?: FolderPreviewSnapshots,
  previewScratchRoot?: string,
  signal?: AbortSignal,
): Promise<FolderPreviewResult> {
  if (signal?.aborted) return unavailable;
  const state = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
  if (state.kind !== 'found' || state.state !== 'active') return unavailable;
  const streaming = request.mode === 'stream' || request.mode === 'probe-stream';
  const recoveryProbe = request.mode === 'probe-recovery';
  if (streaming && snapshots === undefined) return unavailable;
  const assets = state.head.bundle.visual.assets;
  const declared = Object.hasOwn(assets, request.assetId);
  if (!declared && request.draft === undefined) return { kind: 'not-declared' };
  // A draft can only resolve an already registered, digest-matched project-owned import or replacement.
  // Saved metadata always takes precedence; the renderer never supplies a filesystem locator.
  const asset = declared
    ? assets[request.assetId]!
    : {
        id: request.assetId,
        ...request.draft!,
        descriptor: { mimeType: request.draft!.mimeType },
        originalIdentity: undefined,
      };
  if (
    asset.id !== request.assetId ||
    asset.originalIdentity?.state === 'unresolved-import' ||
    isUnresolvedImportAssetId(asset.id) ||
    !['audio', 'video', 'image', 'lut'].includes(asset.kind) ||
    typeof asset.sha256 !== 'string' ||
    !HASH.test(asset.sha256) ||
    typeof asset.bytes !== 'number' ||
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes < 1 ||
    asset.bytes >
      (streaming || recoveryProbe ? MAX_FOLDER_ORIGINAL_BYTES : MAX_FOLDER_PREVIEW_BYTES) ||
    (streaming && asset.bytes <= MAX_FOLDER_PREVIEW_BYTES) ||
    (recoveryProbe && asset.bytes <= MAX_FOLDER_RESTORE_BYTES)
  )
    return unavailable;
  const mime = asset.descriptor?.mimeType;
  const mimeType =
    typeof mime === 'string' &&
    /^[a-z]+\/[a-z0-9.+-]+$/iu.test(mime) &&
    (asset.kind === 'lut'
      ? mime === 'application/x-cube'
      : mime.toLowerCase().startsWith(asset.kind + '/'))
      ? mime
      : 'application/octet-stream';
  if (
    asset.kind === 'lut' &&
    (mimeType !== 'application/x-cube' || asset.bytes > MAX_FOLDER_PREVIEW_BYTES)
  )
    return unavailable;
  const identity = { sha256: asset.sha256, bytes: asset.bytes, mimeType };
  const scratch = await realpath(previewScratchRoot ?? tmpdir());
  const root = await realpath(handle.root);
  const relation = relative(root, scratch);
  if (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + sep))
    return unavailable;
  const materialized = await materializeProjectFolderAsset(
    handle,
    {
      id: asset.id,
      kind: asset.kind,
      sha256: identity.sha256,
      bytes: identity.bytes,
      ...(!declared && /^folder-import-[a-f0-9]{32}$/u.test(asset.id)
        ? { mimeType: identity.mimeType }
        : {}),
    },
    scratch,
    signal,
  );
  if (!materialized.ok) {
    if (
      declared &&
      materialized.code === 'missing' &&
      ((request.mode === 'probe' && identity.bytes <= MAX_FOLDER_RESTORE_BYTES) || recoveryProbe)
    )
      return { kind: 'missing', revision: state.head.revision, ...identity };
    return unavailable;
  }
  let detachedToken: string | undefined;
  let primaryError: unknown;
  let hasPrimaryError = false;
  let disposeError: unknown;
  let hasDisposeError = false;
  let previewResult: FolderPreviewResult | undefined;
  try {
    previewResult = await (async (): Promise<FolderPreviewResult> => {
      if (
        signal?.aborted ||
        materialized.value.asset.sha256 !== identity.sha256 ||
        materialized.value.asset.bytes !== identity.bytes
      )
        return unavailable;
      if (streaming || recoveryProbe) {
        const draft = request.draft;
        const verifiedDraft =
          draft !== undefined &&
          draft.kind === asset.kind &&
          draft.sha256 === identity.sha256 &&
          draft.bytes === identity.bytes &&
          draft.mimeType === identity.mimeType &&
          (!/^folder-import-[a-f0-9]{32}$/u.test(asset.id) ||
            materialized.value.asset.mimeType === identity.mimeType);
        const token =
          request.mode === 'stream'
            ? await snapshots!.prepare(
                handle.projectId,
                asset.id,
                identity,
                materialized.value,
                scratch,
                signal,
                verifiedDraft,
              )
            : undefined;
        detachedToken = token;
        if (request.mode === 'stream' && token === undefined) return unavailable;
        const current = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
        if (
          signal?.aborted ||
          current.kind !== 'found' ||
          current.state !== 'active' ||
          current.head.revision !== state.head.revision
        ) {
          if (token !== undefined) await snapshots!.release(handle.projectId, token);
          return unavailable;
        }
        return token === undefined
          ? { kind: 'available', ...identity }
          : { kind: 'stream', token, ...identity };
      }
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
      } finally {
        await file.close();
      }
      const current = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
      if (
        current.kind !== 'found' ||
        current.state !== 'active' ||
        current.head.revision !== state.head.revision
      )
        return unavailable;
      return request.mode === 'probe'
        ? { kind: 'available', ...identity }
        : { kind: 'ready', ...identity, data: new Uint8Array(data) };
    })();
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
    if (detachedToken !== undefined) await snapshots!.release(handle.projectId, detachedToken);
  } finally {
    try {
      await materialized.value.dispose();
    } catch (error) {
      hasDisposeError = true;
      disposeError = error;
      if (!hasPrimaryError && detachedToken !== undefined) {
        await snapshots!.release(handle.projectId, detachedToken);
      }
    }
  }
  if (hasPrimaryError) throw primaryError;
  if (hasDisposeError) throw disposeError;
  return previewResult!;
}

export function parseFolderRestoreRequest(value: unknown): FolderRestoreRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const p = value as Record<string, unknown>;
  if (
    Object.keys(p).length !== 3 ||
    parseFolderPreviewRequest({ assetId: p.assetId, mode: 'probe' }) === undefined ||
    typeof p.expectedRevision !== 'string' ||
    p.expectedRevision.length < 1 ||
    p.expectedRevision.length > 256 ||
    p.expectedRevision.includes('\0') ||
    typeof p.dataBase64 !== 'string' ||
    p.dataBase64.length < 4 ||
    p.dataBase64.length > Math.ceil(MAX_FOLDER_RESTORE_BYTES / 3) * 4
  )
    return undefined;
  return {
    assetId: p.assetId as string,
    expectedRevision: p.expectedRevision,
    dataBase64: p.dataBase64,
  };
}

/** Restore only the exact recorded original through the existing folder import service.
 * The operation never accepts a path from the renderer or changes the saved revision.
 */
export async function restoreFolderOriginal(
  handle: ProjectFolderHandle,
  db: DatabaseSync,
  request: FolderRestoreRequest,
): Promise<FolderRestoreResult> {
  const state = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
  if (state.kind !== 'found' || state.state !== 'active') return unavailable;
  if (state.head.revision !== request.expectedRevision) return { kind: 'stale' };
  const assets = state.head.bundle.visual.assets;
  if (!Object.hasOwn(assets, request.assetId)) return unavailable;
  const asset = assets[request.assetId]!;
  if (
    asset.id !== request.assetId ||
    asset.originalIdentity?.state === 'unresolved-import' ||
    isUnresolvedImportAssetId(asset.id) ||
    !['audio', 'video', 'image'].includes(asset.kind) ||
    typeof asset.sha256 !== 'string' ||
    !HASH.test(asset.sha256) ||
    typeof asset.bytes !== 'number' ||
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes < 1 ||
    asset.bytes > MAX_FOLDER_RESTORE_BYTES
  )
    return unavailable;
  const bytes = Buffer.from(request.dataBase64, 'base64');
  if (
    bytes.byteLength !== asset.bytes ||
    bytes.toString('base64') !== request.dataBase64 ||
    createHash('sha256').update(bytes).digest('hex') !== asset.sha256
  )
    return unavailable;
  const existing = await readFolderPreview(handle, db, { assetId: asset.id, mode: 'probe' });
  if (existing.kind === 'available') return { kind: 'restored', revision: state.head.revision };
  if (existing.kind !== 'missing' || existing.revision !== request.expectedRevision)
    return unavailable;
  const scratch = await realpath(tmpdir());
  const root = await realpath(handle.root);
  const relation = relative(root, scratch);
  if (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + sep))
    return unavailable;
  const directory = await mkdtemp(join(scratch, 'joy-folder-exact-original-'));
  try {
    const path = join(directory, 'original.bin');
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    const current = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
    if (
      current.kind !== 'found' ||
      current.state !== 'active' ||
      current.head.revision !== request.expectedRevision
    )
      return { kind: 'stale' };
    const restored = await importProjectFolderAsset(handle, {
      id: asset.id,
      kind: asset.kind,
      displayName: asset.displayName,
      path,
      expectedSha256: asset.sha256,
      expectedBytes: asset.bytes,
    });
    if (!restored.ok) return unavailable;
    const proof = await readFolderPreview(handle, db, { assetId: asset.id, mode: 'probe' });
    const final = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
    return proof.kind === 'available' &&
      final.kind === 'found' &&
      final.state === 'active' &&
      final.head.revision === request.expectedRevision
      ? { kind: 'restored', revision: request.expectedRevision }
      : unavailable;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Import bounded replacement bytes as a separate project-owned asset before any document edit. */
export function parseFolderReplacementRequest(
  value: unknown,
): FolderReplacementRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const p = value as Record<string, unknown>;
  if (
    Object.keys(p).length !== 7 ||
    typeof p.replacementId !== 'string' ||
    !/^folder-replacement-[a-f0-9]{16}$/u.test(p.replacementId) ||
    p.replacementId === p.assetId ||
    typeof p.sha256 !== 'string' ||
    !HASH.test(p.sha256) ||
    typeof p.bytes !== 'number' ||
    !Number.isSafeInteger(p.bytes) ||
    p.bytes < 1 ||
    p.bytes > MAX_FOLDER_RESTORE_BYTES ||
    typeof p.mimeType !== 'string' ||
    !/^(audio|video|image)\/[a-z0-9.+-]+$/iu.test(p.mimeType)
  )
    return undefined;
  const restore = parseFolderRestoreRequest({
    assetId: p.assetId,
    expectedRevision: p.expectedRevision,
    dataBase64: p.dataBase64,
  });
  return restore === undefined
    ? undefined
    : {
        ...restore,
        replacementId: p.replacementId,
        sha256: p.sha256,
        bytes: p.bytes,
        mimeType: p.mimeType,
      };
}

export async function importFolderReplacement(
  handle: ProjectFolderHandle,
  db: DatabaseSync,
  request: FolderReplacementRequest,
): Promise<FolderReplacementResult> {
  const state = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
  if (state.kind !== 'found' || state.state !== 'active') return unavailable;
  if (state.head.revision !== request.expectedRevision) return { kind: 'stale' };
  const assets = state.head.bundle.visual.assets;
  if (!Object.hasOwn(assets, request.assetId) || Object.hasOwn(assets, request.replacementId))
    return unavailable;
  const old = assets[request.assetId]!;
  if (
    old.id !== request.assetId ||
    !['audio', 'video', 'image'].includes(old.kind) ||
    !request.mimeType.toLowerCase().startsWith(old.kind + '/') ||
    old.sha256 === request.sha256
  )
    return unavailable;
  const probe = await readFolderPreview(handle, db, { assetId: old.id, mode: 'probe' });
  if (probe.kind !== 'missing' || probe.revision !== request.expectedRevision) return unavailable;
  const bytes = Buffer.from(request.dataBase64, 'base64');
  if (
    bytes.length !== request.bytes ||
    bytes.toString('base64') !== request.dataBase64 ||
    createHash('sha256').update(bytes).digest('hex') !== request.sha256
  )
    return unavailable;
  const scratch = await realpath(tmpdir());
  const root = await realpath(handle.root);
  const relation = relative(root, scratch);
  if (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + sep))
    return unavailable;
  const directory = await mkdtemp(join(scratch, 'joy-folder-replacement-'));
  try {
    const path = join(directory, 'original.bin');
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    const current = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
    if (
      current.kind !== 'found' ||
      current.state !== 'active' ||
      current.head.revision !== request.expectedRevision
    )
      return { kind: 'stale' };
    const imported = await importProjectFolderAsset(handle, {
      id: request.replacementId,
      kind: old.kind,
      displayName: old.displayName.slice(0, 1000) + ' (replacement)',
      path,
      expectedSha256: request.sha256,
      expectedBytes: request.bytes,
    });
    if (!imported.ok) return unavailable;
    const final = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
    return final.kind === 'found' &&
      final.state === 'active' &&
      final.head.revision === request.expectedRevision
      ? {
          kind: 'imported',
          revision: request.expectedRevision,
          replacementId: request.replacementId,
          sha256: imported.value.sha256,
          bytes: imported.value.bytes,
        }
      : unavailable;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
