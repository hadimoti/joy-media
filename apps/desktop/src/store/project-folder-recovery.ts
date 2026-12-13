import { STOCK_FOLDER_ID, type PendingStockOriginal } from './stock-original-transaction.js';
import { createHash, randomBytes, type Hash } from 'node:crypto';
import { lstatSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { mkdtemp, open, realpath, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  importProjectFolderAsset,
  MAX_FOLDER_ORIGINAL_BYTES,
  readSavedProjectLifecycleFromDatabase,
  type ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';
import { isUnresolvedImportAssetId } from '@joy-media/project-schema';
import { MAX_FOLDER_RESTORE_BYTES, readFolderPreview } from './project-folder-preview.js';

export const MAX_RECOVERY_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_UPLOADS = 2;
export const RECOVERY_TOKEN = /^[a-f0-9]{48}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const unavailable = { kind: 'unavailable' } as const;
export type FolderRecoveryBegin = {
  readonly assetId: string;
  readonly expectedRevision: string;
  readonly sha256: string;
  readonly bytes: number;
} & (
  | { readonly action: 'begin' }
  | {
      readonly action: 'begin-font-import';
      readonly displayName: string;
      readonly mimeType: 'font/ttf' | 'font/otf' | 'font/woff' | 'font/woff2';
    }
  | {
      readonly action: 'begin-replacement';
      readonly replacementId: string;
      readonly mimeType: string;
    }
  | {
      readonly action: 'begin-import';
      readonly mediaKind: 'audio' | 'video' | 'image' | 'lut';
      readonly displayName: string;
      readonly mimeType: string;
    }
);
export type FolderRecoveryRequest =
  | FolderRecoveryBegin
  | {
      readonly action: 'append';
      readonly token: string;
      readonly offset: number;
      readonly dataBase64: string;
    }
  | { readonly action: 'finish' | 'abort'; readonly token: string };
export type FolderRecoveryResult = (
  | { readonly kind: 'unavailable' | 'stale' | 'discarded' }
  | {
      readonly kind: 'begun';
      readonly token: string;
      readonly revision: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly replacementId?: string;
      readonly assetId?: string;
    }
  | { readonly kind: 'appended'; readonly nextOffset: number }
  | {
      readonly kind: 'restored';
      readonly revision: string;
      readonly sha256: string;
      readonly bytes: number;
    }
  | {
      readonly kind: 'imported';
      readonly revision: string;
      readonly replacementId: string;
      readonly sha256: string;
      readonly bytes: number;
    }
  | {
      readonly kind: 'added';
      readonly revision: string;
      readonly assetId: string;
      readonly sha256: string;
      readonly bytes: number;
    }
) & { readonly cleanupWarning?: true };

const opaque = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');
const keys = (value: Record<string, unknown>, expected: string[]) =>
  Object.keys(value).length === expected.length && expected.every((k) => Object.hasOwn(value, k));

export function parseFolderRecoveryRequest(value: unknown): FolderRecoveryRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const p = value as Record<string, unknown>;
  if (p.action === 'begin-font-import') {
    if (
      !keys(p, [
        'action',
        'assetId',
        'expectedRevision',
        'sha256',
        'bytes',
        'displayName',
        'mimeType',
      ]) ||
      typeof p.assetId !== 'string' ||
      !/^folder-import-[a-f0-9]{32}$/u.test(p.assetId) ||
      !opaque(p.expectedRevision, 256) ||
      typeof p.sha256 !== 'string' ||
      !HASH.test(p.sha256) ||
      typeof p.bytes !== 'number' ||
      !Number.isSafeInteger(p.bytes) ||
      p.bytes < 12 ||
      p.bytes > 20 * 1024 * 1024 ||
      !opaque(p.displayName, 255) ||
      /[\\/]/u.test(p.displayName) ||
      (p.mimeType !== 'font/ttf' &&
        p.mimeType !== 'font/otf' &&
        p.mimeType !== 'font/woff' &&
        p.mimeType !== 'font/woff2')
    )
      return undefined;
    return {
      action: 'begin-font-import',
      assetId: p.assetId,
      expectedRevision: p.expectedRevision,
      sha256: p.sha256,
      bytes: p.bytes,
      displayName: p.displayName,
      mimeType: p.mimeType,
    };
  }
  if (p.action === 'begin-import') {
    if (
      !keys(p, [
        'action',
        'assetId',
        'expectedRevision',
        'sha256',
        'bytes',
        'mediaKind',
        'displayName',
        'mimeType',
      ]) ||
      typeof p.assetId !== 'string' ||
      !/^folder-import-[a-f0-9]{32}$/u.test(p.assetId) ||
      !opaque(p.expectedRevision, 256) ||
      typeof p.sha256 !== 'string' ||
      !HASH.test(p.sha256) ||
      typeof p.bytes !== 'number' ||
      !Number.isSafeInteger(p.bytes) ||
      p.bytes < 1 ||
      p.bytes > MAX_FOLDER_ORIGINAL_BYTES ||
      (p.mediaKind !== 'audio' &&
        p.mediaKind !== 'video' &&
        p.mediaKind !== 'image' &&
        p.mediaKind !== 'lut') ||
      !opaque(p.displayName, 255) ||
      /[\\/]/u.test(p.displayName) ||
      typeof p.mimeType !== 'string' ||
      (p.mediaKind === 'lut'
        ? p.mimeType !== 'application/x-cube' || p.bytes > 32 * 1024 * 1024
        : !/^(audio|video|image)\/[a-z0-9.+-]+$/u.test(p.mimeType) ||
          !p.mimeType.startsWith(p.mediaKind + '/')) ||
      p.mimeType.length > 255
    )
      return undefined;
    return {
      action: 'begin-import',
      assetId: p.assetId,
      expectedRevision: p.expectedRevision,
      sha256: p.sha256,
      bytes: p.bytes,
      mediaKind: p.mediaKind,
      displayName: p.displayName,
      mimeType: p.mimeType,
    };
  }
  if (p.action === 'begin' || p.action === 'begin-replacement') {
    const replacement = p.action === 'begin-replacement';
    if (
      !keys(
        p,
        replacement
          ? [
              'action',
              'assetId',
              'expectedRevision',
              'sha256',
              'bytes',
              'replacementId',
              'mimeType',
            ]
          : ['action', 'assetId', 'expectedRevision', 'sha256', 'bytes'],
      ) ||
      !opaque(p.assetId, 1024) ||
      !opaque(p.expectedRevision, 256) ||
      typeof p.sha256 !== 'string' ||
      !HASH.test(p.sha256) ||
      typeof p.bytes !== 'number' ||
      !Number.isSafeInteger(p.bytes) ||
      p.bytes < 1 ||
      (!replacement && p.bytes <= MAX_FOLDER_RESTORE_BYTES) ||
      p.bytes > MAX_FOLDER_ORIGINAL_BYTES
    )
      return undefined;
    const identity = {
      assetId: p.assetId,
      expectedRevision: p.expectedRevision,
      sha256: p.sha256,
      bytes: p.bytes,
    };
    if (!replacement) return { action: 'begin', ...identity };
    if (
      typeof p.replacementId !== 'string' ||
      !/^folder-replacement-[a-f0-9]{16}$/u.test(p.replacementId) ||
      p.replacementId === p.assetId ||
      typeof p.mimeType !== 'string' ||
      !/^(audio|video|image)\/[a-z0-9.+-]+$/iu.test(p.mimeType)
    )
      return undefined;
    return {
      action: 'begin-replacement',
      ...identity,
      replacementId: p.replacementId,
      mimeType: p.mimeType,
    };
  }
  if (typeof p.token !== 'string' || !RECOVERY_TOKEN.test(p.token)) return undefined;
  if (p.action === 'append') {
    if (
      !keys(p, ['action', 'token', 'offset', 'dataBase64']) ||
      typeof p.offset !== 'number' ||
      !Number.isSafeInteger(p.offset) ||
      p.offset < 0 ||
      p.offset >= MAX_FOLDER_ORIGINAL_BYTES ||
      typeof p.dataBase64 !== 'string' ||
      p.dataBase64.length < 4 ||
      p.dataBase64.length > Math.ceil(MAX_RECOVERY_CHUNK_BYTES / 3) * 4
    )
      return undefined;
    return { action: 'append', token: p.token, offset: p.offset, dataBase64: p.dataBase64 };
  }
  return (p.action === 'finish' || p.action === 'abort') && keys(p, ['action', 'token'])
    ? { action: p.action, token: p.token }
    : undefined;
}

function savedIdentity(
  handle: ProjectFolderHandle,
  db: DatabaseSync,
  request: FolderRecoveryBegin,
) {
  const state = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
  if (state.kind !== 'found' || state.state !== 'active') return unavailable;
  if (state.head.revision !== request.expectedRevision) return { kind: 'stale' } as const;
  const assets = state.head.bundle.visual.assets;
  const asset = Object.hasOwn(assets, request.assetId) ? assets[request.assetId] : undefined;
  if (request.action === 'begin-import' || request.action === 'begin-font-import')
    return !Object.hasOwn(assets, request.assetId)
      ? ({ kind: 'valid-import' } as const)
      : unavailable;
  if (
    !asset ||
    asset.id !== request.assetId ||
    isUnresolvedImportAssetId(asset.id) ||
    asset.originalIdentity?.state === 'unresolved-import' ||
    !['audio', 'video', 'image'].includes(asset.kind)
  )
    return unavailable;
  if (request.action === 'begin') {
    if (asset.sha256 !== request.sha256 || asset.bytes !== request.bytes) return unavailable;
  } else if (
    Object.hasOwn(assets, request.replacementId) ||
    asset.sha256 === request.sha256 ||
    !request.mimeType.toLowerCase().startsWith(asset.kind + '/') ||
    typeof asset.sha256 !== 'string' ||
    !HASH.test(asset.sha256) ||
    typeof asset.bytes !== 'number' ||
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes < 1 ||
    asset.bytes > MAX_FOLDER_ORIGINAL_BYTES
  )
    return unavailable;
  return { kind: 'valid', asset } as const;
}

function sameScratchEntry(current: BigIntStats, owned: BigIntStats | undefined) {
  return (
    owned !== undefined &&
    owned.ino !== 0n &&
    owned.ino === current.ino &&
    owned.dev === current.dev &&
    owned.birthtimeNs === current.birthtimeNs
  );
}

interface Upload {
  readonly directoryIdentity: BigIntStats;
  fileIdentity?: BigIntStats;
  readonly projectId: string;
  readonly request: FolderRecoveryBegin;
  readonly token: string;
  readonly directory: string;
  readonly path: string;
  readonly hash: Hash;
  file?: FileHandle;
  written: number;
  retired: boolean;
}

/** Worker-owned staging only. The existing verified importer is the sole
 * publication route. Requests are serialized by project by the worker dispatcher. */
export class FolderRecoveryUploads {
  private readonly uploads = new Map<string, Upload>();
  private preparing = 0;
  readonly stock = new Map<string, PendingStockOriginal & { upload: Upload }>();
  private readonly pendingStockDrops = new Map<string, Upload>();
  async discardStock(projectId: string, id: string): Promise<boolean> {
    const upload = this.stock.get(id)?.upload ?? this.pendingStockDrops.get(id);
    if (!upload) return true;
    if (upload.projectId !== projectId) return false;
    // Revoke publication authority immediately. Keep a cleanup-only handle
    // until the exact owned file and directory have both been removed.
    this.pendingStockDrops.set(id, upload);
    this.stock.delete(id);
    if (!(await this.drop(upload))) return false;
    this.pendingStockDrops.delete(id);
    return true;
  }
  private async drainStock(projectId?: string) {
    let ok = true;
    const ids = new Map(this.pendingStockDrops);
    for (const [id, staged] of this.stock) ids.set(id, staged.upload);
    for (const [id, upload] of ids) {
      if (projectId !== undefined && projectId !== upload.projectId) continue;
      if (!(await this.discardStock(upload.projectId, id))) ok = false;
    }
    return ok;
  }
  constructor(private readonly scratchRoot?: string) {}

  async begin(
    handle: ProjectFolderHandle,
    db: DatabaseSync,
    request: FolderRecoveryBegin,
  ): Promise<FolderRecoveryResult> {
    const saved = savedIdentity(handle, db, request);
    if (saved.kind !== 'valid' && saved.kind !== 'valid-import') return saved;
    if (
      this.uploads.size + this.preparing >= MAX_UPLOADS ||
      [...this.uploads.values()].some((u) => u.projectId === handle.projectId)
    )
      return unavailable;
    this.preparing++;
    let upload: Upload | undefined;
    try {
      const scratch = await realpath(this.scratchRoot ?? tmpdir());
      const root = await realpath(handle.root);
      const relation = relative(root, scratch);
      if (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + sep))
        return unavailable;
      const token = randomBytes(24).toString('hex');
      const directory = await mkdtemp(join(scratch, 'joy-folder-recovery-'));
      upload = {
        projectId: handle.projectId,
        request: { ...request },
        token,
        directory,
        directoryIdentity: lstatSync(directory, { bigint: true }),
        path: join(directory, 'original.bin'),
        hash: createHash('sha256'),
        written: 0,
        retired: false,
      };
      upload.file = await open(upload.path, 'wx', 0o600);
      upload.fileIdentity = await upload.file.stat({ bigint: true });
      this.uploads.set(token, upload);
      return {
        kind: 'begun',
        token,
        revision: request.expectedRevision,
        sha256: request.sha256,
        bytes: request.bytes,
        ...(request.action === 'begin-replacement'
          ? { replacementId: request.replacementId }
          : request.action === 'begin-import' || request.action === 'begin-font-import'
            ? { assetId: request.assetId }
            : {}),
      };
    } catch {
      if (upload !== undefined) {
        this.uploads.set(upload.token, upload);
        if (!(await this.drop(upload))) return { ...unavailable, cleanupWarning: true };
      }
      return unavailable;
    } finally {
      this.preparing--;
    }
  }

  async append(
    projectId: string,
    request: Extract<FolderRecoveryRequest, { action: 'append' }>,
  ): Promise<FolderRecoveryResult> {
    const upload = this.uploads.get(request.token);
    if (
      !upload ||
      upload.projectId !== projectId ||
      upload.retired ||
      upload.file === undefined ||
      request.offset !== upload.written
    )
      return unavailable;
    const bytes = Buffer.from(request.dataBase64, 'base64');
    if (
      bytes.length < 1 ||
      bytes.length > MAX_RECOVERY_CHUNK_BYTES ||
      bytes.toString('base64') !== request.dataBase64 ||
      upload.written + bytes.length > upload.request.bytes
    )
      return unavailable;
    try {
      for (let offset = 0; offset < bytes.length;) {
        const written = await upload.file.write(bytes, offset, bytes.length - offset, null);
        if (!written.bytesWritten) throw new Error('Short staging write');
        offset += written.bytesWritten;
      }
      upload.hash.update(bytes);
      upload.written += bytes.length;
      return { kind: 'appended', nextOffset: upload.written };
    } catch {
      return (await this.drop(upload)) ? unavailable : { ...unavailable, cleanupWarning: true };
    }
  }

  async finish(
    handle: ProjectFolderHandle,
    db: DatabaseSync,
    token: string,
  ): Promise<FolderRecoveryResult> {
    const upload = this.uploads.get(token);
    if (
      !upload ||
      upload.projectId !== handle.projectId ||
      upload.retired ||
      upload.file === undefined
    )
      return unavailable;
    upload.retired = true;
    let result: FolderRecoveryResult = unavailable;
    try {
      result = await this.publish(handle, db, upload);
    } catch {
      /* An unknown publication is not an assertion of rollback. */
    }
    if (
      upload.request.action === 'begin-import' &&
      this.stock.get(upload.request.assetId)?.upload === upload
    ) {
      this.uploads.delete(token);
      return result;
    }
    const clean = await this.drop(upload);
    return clean ? result : { ...result, cleanupWarning: true };
  }

  private async publish(
    handle: ProjectFolderHandle,
    db: DatabaseSync,
    upload: Upload,
  ): Promise<FolderRecoveryResult> {
    const request = upload.request;
    if (
      upload.written !== request.bytes ||
      upload.hash.digest('hex') !== request.sha256 ||
      upload.file === undefined
    )
      return unavailable;
    await upload.file.sync();
    await upload.file.close();
    delete upload.file;
    const saved = savedIdentity(handle, db, request);
    if (request.action === 'begin-import' || request.action === 'begin-font-import') {
      if (saved.kind !== 'valid-import') return saved.kind === 'stale' ? saved : unavailable;
      if (request.action === 'begin-import' && STOCK_FOLDER_ID.test(request.assetId)) {
        if (
          this.stock.size + this.pendingStockDrops.size >= 32 ||
          this.stock.has(request.assetId) ||
          this.pendingStockDrops.has(request.assetId)
        )
          return unavailable;
        this.stock.set(request.assetId, { upload, root: handle.root, request, path: upload.path });
        return {
          kind: 'added',
          assetId: request.assetId,
          revision: request.expectedRevision,
          sha256: request.sha256,
          bytes: request.bytes,
        };
      }
      const imported = await importProjectFolderAsset(handle, {
        id: request.assetId,
        kind: request.action === 'begin-font-import' ? 'other' : request.mediaKind,
        displayName: request.displayName,
        path: upload.path,
        expectedSha256: request.sha256,
        expectedBytes: request.bytes,
        mimeType: request.mimeType,
      });
      if (
        !imported.ok ||
        imported.value.id !== request.assetId ||
        imported.value.kind !==
          (request.action === 'begin-font-import' ? 'other' : request.mediaKind) ||
        imported.value.displayName !== request.displayName ||
        imported.value.mimeType !== request.mimeType ||
        imported.value.sha256 !== request.sha256 ||
        imported.value.bytes !== request.bytes
      )
        return unavailable;
      return savedIdentity(handle, db, request).kind === 'valid-import'
        ? {
            kind: 'added',
            assetId: request.assetId,
            revision: request.expectedRevision,
            sha256: request.sha256,
            bytes: request.bytes,
          }
        : unavailable;
    }
    if (saved.kind !== 'valid') return saved.kind === 'stale' ? saved : unavailable;
    const probe = await readFolderPreview(
      handle,
      db,
      {
        assetId: request.assetId,
        mode:
          typeof saved.asset.bytes === 'number' && saved.asset.bytes > MAX_FOLDER_RESTORE_BYTES
            ? 'probe-recovery'
            : 'probe',
      },
      undefined,
      this.scratchRoot,
    );
    const identity = {
      revision: request.expectedRevision,
      sha256: request.sha256,
      bytes: request.bytes,
    };
    const receipt: FolderRecoveryResult =
      request.action === 'begin-replacement'
        ? { kind: 'imported', ...identity, replacementId: request.replacementId }
        : { kind: 'restored', ...identity };
    if (probe.kind === 'available' && request.action === 'begin')
      return savedIdentity(handle, db, request).kind === 'valid' ? receipt : unavailable;
    if (probe.kind !== 'missing' || probe.revision !== request.expectedRevision) return unavailable;
    const current = savedIdentity(handle, db, request);
    if (current.kind !== 'valid') return current.kind === 'stale' ? current : unavailable;
    const replacement = request.action === 'begin-replacement';
    const imported = await importProjectFolderAsset(handle, {
      id: replacement ? request.replacementId : current.asset.id,
      kind: current.asset.kind,
      displayName: replacement
        ? current.asset.displayName.slice(0, 1000) + ' (replacement)'
        : current.asset.displayName,
      path: upload.path,
      expectedSha256: request.sha256,
      expectedBytes: request.bytes,
    });
    if (
      !imported.ok ||
      imported.value.sha256 !== request.sha256 ||
      imported.value.bytes !== request.bytes
    )
      return unavailable;
    // The importer independently verified all staged bytes and published only
    // the expected identity. A subsequent uncertain read does not imply rollback.
    const final = savedIdentity(handle, db, request);
    return final.kind === 'valid' ? receipt : unavailable;
  }

  private async drop(upload: Upload): Promise<boolean> {
    upload.retired = true;
    try {
      if (upload.file !== undefined) {
        await upload.file.close();
        delete upload.file;
      }
      const directory = lstatSync(upload.directory, { bigint: true, throwIfNoEntry: false });
      if (directory) {
        if (
          !directory.isDirectory() ||
          !sameScratchEntry(directory, upload.directoryIdentity) ||
          realpathSync(upload.directory) !== upload.directory
        )
          return false;
        const file = lstatSync(upload.path, { bigint: true, throwIfNoEntry: false });
        if (file) {
          if (
            !file.isFile() ||
            file.nlink !== 1n ||
            !sameScratchEntry(file, upload.fileIdentity) ||
            realpathSync(upload.path) !== upload.path
          )
            return false;
          unlinkSync(upload.path);
        }
        // Never recurse into scratch. A foreign entry keeps cleanup pending.
        rmdirSync(upload.directory);
      }
      this.uploads.delete(upload.token);
      return true;
    } catch {
      return false;
    }
  }
  async abort(projectId: string, token: string): Promise<FolderRecoveryResult> {
    const upload = this.uploads.get(token);
    if (!upload) return { kind: 'discarded' };
    if (upload.projectId !== projectId) return unavailable;
    return (await this.drop(upload))
      ? { kind: 'discarded' }
      : { ...unavailable, cleanupWarning: true };
  }
  async abortProject(projectId: string): Promise<boolean> {
    let ok = await this.drainStock(projectId);
    for (const upload of [...this.uploads.values()])
      if (upload.projectId === projectId && !(await this.drop(upload))) ok = false;
    return ok;
  }
  async abortAll(): Promise<boolean> {
    let ok = await this.drainStock();
    for (const upload of [...this.uploads.values()]) if (!(await this.drop(upload))) ok = false;
    return ok;
  }
}
