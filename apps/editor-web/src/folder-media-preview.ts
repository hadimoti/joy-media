import type { AssetRecordV1 } from '@joy-media/project-schema';
import {
  isUnresolvedImportedOriginal,
  provenByClaims,
  type IntegrityClaim,
} from './media-identity.js';

const CHANNEL = 'desktop.media.project.folder.preview';
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_STREAM_BYTES = 5 * 1024 ** 3;
const RELEASE_CHANNEL = 'desktop.media.project.folder.preview.release';
const STREAM_TOKEN = /^[a-f0-9]{48}$/u;
export function supportsFolderStreamingPreview(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.location?.origin === 'joy-media-app://renderer' &&
    window.joyDesktop?.channels?.includes(CHANNEL) === true &&
    window.joyDesktop.channels.includes(RELEASE_CHANNEL)
  );
}
const RESTORE_CHANNEL = 'desktop.media.project.folder.restore-original';
export const MAX_RESTORE_BYTES = 16 * 1024 * 1024;
const RECOVERY_CHANNEL = 'desktop.media.project.folder.recovery';
const RECOVERY_CHUNK_BYTES = 4 * 1024 * 1024;
const IMPORT_STREAM_CHANNEL = 'desktop.media.project.folder.import-stream';
const FONT_IMPORT_CHANNEL = 'desktop.media.project.folder.font-import';
export function supportsFolderStreamImport(): boolean {
  return (
    supportsFolderStreamingPreview() &&
    window.joyDesktop?.channels?.includes(IMPORT_STREAM_CHANNEL) === true
  );
}
export function supportsFolderStreamRecovery(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.location?.origin === 'joy-media-app://renderer' &&
    window.joyDesktop?.channels?.includes(CHANNEL) === true &&
    window.joyDesktop.channels.includes(RECOVERY_CHANNEL)
  );
}
export interface FolderRestoreControls {
  readonly signal?: AbortSignal;
  readonly onProgress?: (phase: 'uploading' | 'finalizing', written: number, total: number) => void;
}
type RestoreOutcome =
  'restored' | 'restored-cleanup-pending' | 'cancelled' | 'stale' | 'unconfirmed' | 'unavailable';
const REPLACEMENT_CHANNEL = 'desktop.media.project.folder.import-replacement';
export const MAX_FOLDER_REPLACEMENT_BYTES = MAX_RESTORE_BYTES;
const REPLACEMENT_STREAM_CHANNEL = 'desktop.media.project.folder.replacement-stream';
export function supportsFolderStreamReplacement(): boolean {
  return (
    supportsFolderStreamingPreview() &&
    supportsFolderStreamRecovery() &&
    supportsFolderReplacement() &&
    window.joyDesktop?.channels?.includes(REPLACEMENT_STREAM_CHANNEL) === true
  );
}
export function folderReplacementLimit(): number {
  return supportsFolderStreamReplacement() ? MAX_STREAM_BYTES : MAX_FOLDER_REPLACEMENT_BYTES;
}
export function supportsFolderReplacement(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.location?.origin === 'joy-media-app://renderer' &&
    window.joyDesktop?.channels?.includes(REPLACEMENT_CHANNEL) === true
  );
}
export type FolderProbe =
  | 'available'
  | 'unavailable'
  | 'unbound'
  | 'not-declared'
  | 'ready'
  | { readonly kind: 'missing'; readonly revision: string };
type Preview =
  | { readonly kind: 'unbound' | 'not-declared' | 'unavailable' | 'available' }
  | { readonly kind: 'ready'; readonly blob: Blob }
  | {
      readonly kind: 'stream';
      readonly url: string;
      readonly mimeType: string;
      readonly release: () => void;
    }
  | { readonly kind: 'missing'; readonly revision: string };
const unavailable = { kind: 'unavailable' } as const;
const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** Consult the trusted native saved folder, never a pathname or arbitrary source.
 * Only genuinely unbound projects or not-yet-saved assets use the legacy resolver.
 */
export async function folderMediaPreview(
  projectId: string,
  asset: AssetRecordV1,
  claims: readonly IntegrityClaim[],
  mode: 'probe' | 'read',
): Promise<Preview> {
  const bridge = typeof window === 'undefined' ? undefined : window.joyDesktop;
  // The host reserves this capability for its packaged main-frame editor.
  // Development Desktop keeps its existing verified OPFS/library resolver.
  if (
    !bridge?.channels?.includes(CHANNEL) ||
    window.location?.origin !== 'joy-media-app://renderer'
  )
    return { kind: 'unbound' };
  if (isUnresolvedImportedOriginal(asset.id, asset)) return unavailable;
  try {
    const replacementOwned = /^folder-replacement-[a-f0-9]{16}$/u.test(asset.id);
    const importOwned = /^folder-import-[a-f0-9]{32}$/u.test(asset.id);
    const folderOwned = replacementOwned || importOwned;
    const draft =
      ((replacementOwned && supportsFolderReplacement()) ||
        (importOwned && supportsFolderStreamImport())) &&
      (asset.kind === 'audio' ||
        asset.kind === 'video' ||
        asset.kind === 'image' ||
        asset.kind === 'lut') &&
      typeof asset.sha256 === 'string' &&
      /^[a-f0-9]{64}$/u.test(asset.sha256) &&
      typeof asset.bytes === 'number' &&
      Number.isSafeInteger(asset.bytes) &&
      asset.bytes > 0 &&
      asset.bytes <= (importOwned ? MAX_STREAM_BYTES : folderReplacementLimit()) &&
      typeof asset.descriptor?.mimeType === 'string'
        ? {
            kind: asset.kind,
            sha256: asset.sha256,
            bytes: asset.bytes,
            mimeType: asset.descriptor.mimeType,
          }
        : undefined;
    const streaming =
      supportsFolderStreamingPreview() &&
      typeof asset.bytes === 'number' &&
      asset.bytes > MAX_BYTES &&
      asset.bytes <= MAX_STREAM_BYTES;
    const recoveryProbe =
      mode === 'probe' &&
      supportsFolderStreamRecovery() &&
      typeof asset.bytes === 'number' &&
      asset.bytes > MAX_RESTORE_BYTES &&
      asset.bytes <= MAX_STREAM_BYTES;
    const wireMode = recoveryProbe
      ? 'probe-recovery'
      : streaming
        ? mode === 'probe'
          ? 'probe-stream'
          : 'stream'
        : mode;
    const value = await bridge.invoke(CHANNEL, {
      version: 1,
      projectId,
      assetId: asset.id,
      mode: wireMode,
      ...(draft === undefined ? {} : { draft }),
    });
    if (!record(value)) return unavailable;
    // An unbound project (including a package imported into a legacy project) still has
    // its ordinary verified resolver. A folder-bound owned draft must never use that fallback.
    if (value.kind === 'unbound') return { kind: 'unbound' };
    if (value.kind === 'not-declared') return folderOwned ? unavailable : { kind: 'not-declared' };
    let released = false;
    const token =
      value.kind === 'stream' && typeof value.token === 'string' && STREAM_TOKEN.test(value.token)
        ? value.token
        : undefined;
    const release = () => {
      if (released || token === undefined) return;
      released = true;
      try {
        void Promise.resolve(
          bridge.invoke(RELEASE_CHANNEL, { version: 1, projectId, token }),
        ).catch(() => undefined);
      } catch {
        /* close/shutdown remains responsible for any unreleased snapshot */
      }
    };
    if (
      (value.kind !== (mode === 'probe' ? 'available' : streaming ? 'stream' : 'ready') &&
        !(mode === 'probe' && value.kind === 'missing')) ||
      typeof value.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.sha256) ||
      typeof value.bytes !== 'number' ||
      !Number.isSafeInteger(value.bytes) ||
      value.bytes < 1 ||
      value.bytes > (streaming || recoveryProbe ? MAX_STREAM_BYTES : MAX_BYTES) ||
      typeof value.mimeType !== 'string' ||
      !/^[a-z]+\/[a-z0-9.+-]+$/iu.test(value.mimeType) ||
      asset.sha256 !== value.sha256 ||
      asset.bytes !== value.bytes ||
      claims.some(
        (c) =>
          c.malformed ||
          (c.sha256 !== undefined && c.sha256 !== value.sha256) ||
          (c.bytes !== undefined && c.bytes !== value.bytes),
      )
    ) {
      release();
      return unavailable;
    }
    if (mode === 'probe') {
      if (value.kind === 'missing')
        return (recoveryProbe ||
          (bridge.channels.includes(RESTORE_CHANNEL) && value.bytes <= MAX_RESTORE_BYTES)) &&
          typeof value.revision === 'string' &&
          value.revision.length > 0 &&
          value.revision.length <= 256
          ? { kind: 'missing', revision: value.revision }
          : unavailable;
      return { kind: 'available' };
    }
    if (streaming) {
      if (token === undefined || value.bytes <= MAX_BYTES) {
        release();
        return unavailable;
      }
      return {
        kind: 'stream',
        url: 'joy-media-app://renderer/_joy-folder-preview/' + token,
        mimeType: value.mimeType,
        release,
      };
    }
    if (!(value.data instanceof Uint8Array) || value.data.byteLength !== value.bytes)
      return unavailable;
    const blob = new Blob([new Uint8Array(value.data)], { type: value.mimeType });
    if (!(await provenByClaims(blob, claims))) return unavailable;
    return { kind: 'ready', blob };
  } catch {
    return unavailable;
  }
}

/** Stream one acknowledged chunk at a time, never retaining the whole file. */
async function restoreLargeFolderMedia(
  projectId: string,
  assetId: string,
  expectedRevision: string,
  file: Blob,
  sha256: string,
  stillWanted: () => boolean,
  controls?: FolderRestoreControls,
  replacement?: { readonly id: string; readonly mimeType: string },
  imported?: {
    readonly kind: 'audio' | 'video' | 'image' | 'lut' | 'font';
    readonly displayName: string;
    readonly mimeType: string;
  },
): Promise<RestoreOutcome> {
  if (
    (imported?.kind === 'font'
      ? !(
          typeof window !== 'undefined' &&
          window.location?.origin === 'joy-media-app://renderer' &&
          window.joyDesktop?.channels?.includes(FONT_IMPORT_CHANNEL)
        )
      : imported !== undefined
        ? !supportsFolderStreamImport()
        : replacement === undefined
          ? !supportsFolderStreamRecovery()
          : !supportsFolderStreamReplacement()) ||
    file.size > MAX_STREAM_BYTES ||
    !/^[a-f0-9]{64}$/u.test(sha256)
  )
    return 'unavailable';
  const bridge = window.joyDesktop!;
  const invoke = (request: unknown) =>
    bridge.invoke(
      imported?.kind === 'font'
        ? FONT_IMPORT_CHANNEL
        : imported !== undefined
          ? IMPORT_STREAM_CHANNEL
          : replacement === undefined
            ? RECOVERY_CHANNEL
            : REPLACEMENT_STREAM_CHANNEL,
      { version: 1, projectId, request },
    );
  const wanted = () => !controls?.signal?.aborted && stillWanted();
  const notWanted = (): RestoreOutcome => (controls?.signal?.aborted ? 'cancelled' : 'stale');
  let token: string | undefined,
    finishSent = false;
  let outcome: RestoreOutcome = 'unavailable';
  try {
    if (!wanted()) return notWanted();
    const begun = await invoke({
      action:
        imported?.kind === 'font'
          ? 'begin-font-import'
          : imported !== undefined
            ? 'begin-import'
            : replacement === undefined
              ? 'begin'
              : 'begin-replacement',
      assetId,
      expectedRevision,
      sha256,
      bytes: file.size,
      ...(imported !== undefined
        ? {
            ...(imported.kind === 'font' ? {} : { mediaKind: imported.kind }),
            displayName: imported.displayName,
            mimeType: imported.mimeType,
          }
        : replacement === undefined
          ? {}
          : { replacementId: replacement.id, mimeType: replacement.mimeType }),
    });
    if (record(begun) && begun.kind === 'stale')
      return begun.cleanupWarning === true ? 'unconfirmed' : 'stale';
    if (
      !record(begun) ||
      begun.kind !== 'begun' ||
      typeof begun.token !== 'string' ||
      !STREAM_TOKEN.test(begun.token)
    )
      return record(begun) && begun.cleanupWarning === true ? 'unconfirmed' : 'unavailable';
    token = begun.token;
    if (
      begun.revision !== expectedRevision ||
      begun.sha256 !== sha256 ||
      begun.bytes !== file.size ||
      begun.replacementId !== replacement?.id ||
      begun.assetId !== (imported === undefined ? undefined : assetId)
    )
      throw new Error('Unexpected upload receipt');
    let offset = 0;
    controls?.onProgress?.('uploading', 0, file.size);
    while (offset < file.size) {
      if (!wanted()) {
        outcome = notWanted();
        break;
      }
      const bytes = new Uint8Array(
        await file.slice(offset, offset + RECOVERY_CHUNK_BYTES).arrayBuffer(),
      );
      if (!wanted()) {
        outcome = notWanted();
        break;
      }
      // btoa receives only small pieces; 24 KiB is a multiple of three.
      const chunks: string[] = [];
      for (let i = 0; i < bytes.length; i += 24 * 1024)
        chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24 * 1024))));
      const receipt = await invoke({
        action: 'append',
        token,
        offset,
        dataBase64: chunks.join(''),
      });
      if (
        !record(receipt) ||
        receipt.kind !== 'appended' ||
        receipt.nextOffset !== offset + bytes.length
      )
        throw new Error('Unexpected chunk receipt');
      offset = receipt.nextOffset;
      controls?.onProgress?.('uploading', offset, file.size);
    }
    if (offset === file.size && wanted()) {
      controls?.onProgress?.('finalizing', offset, file.size);
      if (!wanted()) outcome = notWanted();
      else {
        finishSent = true;
        const receipt = await invoke({ action: 'finish', token });
        outcome =
          record(receipt) &&
          receipt.kind ===
            (imported !== undefined
              ? 'added'
              : replacement === undefined
                ? 'restored'
                : 'imported') &&
          receipt.replacementId === replacement?.id &&
          receipt.assetId === (imported === undefined ? undefined : assetId) &&
          receipt.revision === expectedRevision &&
          receipt.sha256 === sha256 &&
          receipt.bytes === file.size
            ? receipt.cleanupWarning === true
              ? 'restored-cleanup-pending'
              : 'restored'
            : record(receipt) && receipt.kind === 'stale' && receipt.cleanupWarning !== true
              ? 'stale'
              : 'unconfirmed';
      }
    } else if (!wanted()) outcome = notWanted();
  } catch {
    outcome =
      finishSent || token === undefined ? 'unconfirmed' : wanted() ? 'unavailable' : notWanted();
  } finally {
    if (token !== undefined && !finishSent) {
      try {
        const discarded = await invoke({ action: 'abort', token });
        if (!record(discarded) || discarded.kind !== 'discarded') outcome = 'unconfirmed';
      } catch {
        outcome = 'unconfirmed';
      }
    }
  }
  return outcome;
}

/** A native folder's identity is the editor project ID, never its shared-library binding. */
export async function inspectFolderMediaImport(
  projectId: string,
): Promise<{ kind: 'ready'; revision: string } | { kind: 'unbound' | 'unavailable' }> {
  if (!supportsFolderStreamImport()) return { kind: 'unavailable' };
  try {
    const value = await window.joyDesktop!.invoke(IMPORT_STREAM_CHANNEL, {
      version: 1,
      projectId,
      request: { action: 'inspect' },
    });
    if (record(value) && value.kind === 'unbound') return { kind: 'unbound' };
    if (
      record(value) &&
      value.kind === 'ready' &&
      typeof value.revision === 'string' &&
      value.revision.length > 0 &&
      value.revision.length <= 256
    )
      return { kind: 'ready', revision: value.revision };
  } catch {
    // Ignore IPC probe error and fall back to unavailable
  }
  return { kind: 'unavailable' };
}
export async function importFolderMedia(
  projectId: string,
  revision: string,
  asset: {
    id: string;
    kind: 'audio' | 'video' | 'image' | 'lut';
    displayName: string;
    sha256: string;
    bytes: number;
    mimeType: string;
  },
  file: Blob,
  stillWanted: () => boolean,
  controls?: FolderRestoreControls,
): Promise<RestoreOutcome> {
  if (!/^folder-import-[a-f0-9]{32}$/u.test(asset.id) || asset.bytes !== file.size || file.size < 1)
    return 'unavailable';
  return restoreLargeFolderMedia(
    projectId,
    asset.id,
    revision,
    file,
    asset.sha256,
    stillWanted,
    controls,
    undefined,
    asset,
  );
}

/** Import bounded font bytes into the current folder; attaching them to a saved head is separate. */
export async function importFolderFont(
  projectId: string,
  revision: string,
  asset: { id: string; displayName: string; sha256: string; bytes: number; mimeType: string },
  file: Blob,
  stillWanted: () => boolean,
  controls?: FolderRestoreControls,
): Promise<RestoreOutcome> {
  if (
    !/^folder-import-[a-f0-9]{32}$/u.test(asset.id) ||
    file.size !== asset.bytes ||
    file.size < 12 ||
    file.size > 20 * 1024 * 1024 ||
    !['font/ttf', 'font/otf', 'font/woff', 'font/woff2'].includes(asset.mimeType)
  )
    return 'unavailable';
  return restoreLargeFolderMedia(
    projectId,
    asset.id,
    revision,
    file,
    asset.sha256,
    stillWanted,
    controls,
    undefined,
    { kind: 'font', displayName: asset.displayName, mimeType: asset.mimeType },
  );
}

/** Exact restore is a bounded folder operation, never a legacy cache write. */
export async function restoreFolderMedia(
  projectId: string,
  assetId: string,
  expectedRevision: string,
  file: Blob,
  stillWanted: () => boolean,
  expectedSha256?: string,
  controls?: FolderRestoreControls,
): Promise<RestoreOutcome> {
  if (file.size > MAX_RESTORE_BYTES)
    return expectedSha256 === undefined
      ? 'unavailable'
      : restoreLargeFolderMedia(
          projectId,
          assetId,
          expectedRevision,
          file,
          expectedSha256,
          stillWanted,
          controls,
        );
  const wanted = () => !controls?.signal?.aborted && stillWanted();
  const notWanted = (): RestoreOutcome => (controls?.signal?.aborted ? 'cancelled' : 'stale');
  const bridge = typeof window === 'undefined' ? undefined : window.joyDesktop;
  if (
    !bridge?.channels?.includes(RESTORE_CHANNEL) ||
    window.location?.origin !== 'joy-media-app://renderer' ||
    file.size < 1 ||
    file.size > MAX_RESTORE_BYTES
  )
    return 'unavailable';
  if (!wanted()) return notWanted();
  let dataBase64: string;
  try {
    // A multiple of 3 keeps each intermediate base64 chunk unpadded.
    const chunks: string[] = [];
    for (let offset = 0; offset < file.size; offset += 24 * 1024) {
      if (!wanted()) return notWanted();
      const bytes = new Uint8Array(await file.slice(offset, offset + 24 * 1024).arrayBuffer());
      if (!wanted()) return notWanted();
      chunks.push(btoa(String.fromCharCode(...bytes)));
    }
    dataBase64 = chunks.join('');
  } catch {
    return wanted() ? 'unavailable' : notWanted();
  }
  if (!wanted()) return notWanted();
  try {
    controls?.onProgress?.('finalizing', file.size, file.size);
    if (!wanted()) return notWanted();
    const result = await bridge.invoke(RESTORE_CHANNEL, {
      version: 1,
      projectId,
      assetId,
      expectedRevision,
      dataBase64,
    });
    if (record(result) && result.kind === 'restored' && result.revision === expectedRevision)
      return 'restored';
    if (record(result) && result.kind === 'stale') return 'stale';
    return 'unconfirmed';
  } catch {
    return 'unconfirmed';
  }
}

/** Store verified bytes in the bound folder before applying the undoable document edit. */
export async function importFolderReplacement(
  projectId: string,
  originalId: string,
  expectedRevision: string,
  asset: AssetRecordV1,
  file: Blob,
  stillWanted: () => boolean,
  controls?: FolderRestoreControls,
  forceStream = false,
): Promise<
  'imported' | 'imported-cleanup-pending' | 'cancelled' | 'stale' | 'unconfirmed' | 'unavailable'
> {
  if (
    !supportsFolderReplacement() ||
    file.size < 1 ||
    file.size > folderReplacementLimit() ||
    asset.bytes !== file.size ||
    typeof asset.sha256 !== 'string' ||
    typeof asset.descriptor?.mimeType !== 'string'
  )
    return 'unavailable';
  if (forceStream || file.size > MAX_FOLDER_REPLACEMENT_BYTES) {
    const result = await restoreLargeFolderMedia(
      projectId,
      originalId,
      expectedRevision,
      file,
      asset.sha256,
      stillWanted,
      controls,
      { id: asset.id, mimeType: asset.descriptor.mimeType },
    );
    return result === 'restored'
      ? 'imported'
      : result === 'restored-cleanup-pending'
        ? 'imported-cleanup-pending'
        : result;
  }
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
  } catch {
    return 'unavailable';
  }
  if (!stillWanted()) return 'stale';
  try {
    const result = await window.joyDesktop!.invoke(REPLACEMENT_CHANNEL, {
      version: 1,
      projectId,
      assetId: originalId,
      expectedRevision,
      replacementId: asset.id,
      sha256: asset.sha256,
      bytes: asset.bytes,
      mimeType: asset.descriptor.mimeType,
      dataBase64,
    });
    if (
      record(result) &&
      result.kind === 'imported' &&
      result.revision === expectedRevision &&
      result.replacementId === asset.id &&
      result.sha256 === asset.sha256 &&
      result.bytes === asset.bytes
    )
      return 'imported';
    if (record(result) && result.kind === 'stale') return 'stale';
    return 'unconfirmed';
  } catch {
    return 'unconfirmed';
  }
}
