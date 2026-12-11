/**
 * Private Joy Code agent uploads under OPFS `joy-media-assets/joycode/`.
 * Images and Markdown only; opaque ids; no host paths exposed.
 */

import type { OpfsDirectoryHandle, OpfsFileHandle } from './opfs-asset-cache.js';

export const JOYCODE_ASSET_MAX_BYTES = 20 * 1024 * 1024;
// Historical writers did not limit the index. Larger indexes fail closed.
const JOYCODE_INDEX_MAX_BYTES = 1024 * 1024;
const JOYCODE_ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// All instances in this module use the same OPFS directory. This queue does
// not coordinate other tabs, processes, or independently loaded modules.
let pendingMutation: Promise<void> = Promise.resolve();

function serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = pendingMutation.then(operation);
  pendingMutation = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export type JoyCodeStoredKind = 'image' | 'markdown';

export interface JoyCodeStoredAssetMeta {
  readonly assetId: string;
  readonly displayName: string;
  readonly kind: JoyCodeStoredKind;
  readonly mimeType: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly createdAt: string;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function opaqueId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `jc-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  }
  return `jc-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function classifyFile(file: File): { kind: JoyCodeStoredKind; mimeType: string } | undefined {
  const name = file.name.toLowerCase();
  if (file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name)) {
    return { kind: 'image', mimeType: file.type || 'image/png' };
  }
  if (
    file.type === 'text/markdown' ||
    file.type === 'text/x-markdown' ||
    (file.type === 'text/plain' && name.endsWith('.md')) ||
    name.endsWith('.md')
  ) {
    return { kind: 'markdown', mimeType: file.type || 'text/markdown' };
  }
  return undefined;
}

function indexBlob(index: readonly JoyCodeStoredAssetMeta[]): Blob {
  const blob = new Blob([JSON.stringify(index)], { type: 'application/json' });
  if (blob.size > JOYCODE_INDEX_MAX_BYTES) throw new Error('Joy Code index is too large');
  return blob;
}

async function writeIndex(directory: OpfsDirectoryHandle, contents: Blob): Promise<void> {
  const writable = await (
    await directory.getFileHandle('index.json', { create: true })
  ).createWritable();
  try {
    await writable.write(contents);
    await writable.close();
  } catch (error) {
    await writable.abort?.().catch(() => undefined);
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotFoundError';
}

function isValidMeta(entry: unknown): entry is JoyCodeStoredAssetMeta {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const meta = entry as Partial<JoyCodeStoredAssetMeta>;
  return (
    typeof meta.assetId === 'string' &&
    JOYCODE_ASSET_ID.test(meta.assetId) &&
    typeof meta.displayName === 'string' &&
    meta.displayName.length > 0 &&
    (meta.kind === 'image' || meta.kind === 'markdown') &&
    typeof meta.mimeType === 'string' &&
    meta.mimeType.length > 0 &&
    // Blob normalizes types; accept only values it will return unchanged.
    /^[\x20-\x7e]+$/.test(meta.mimeType) &&
    meta.mimeType === meta.mimeType.toLowerCase() &&
    typeof meta.createdAt === 'string' &&
    meta.createdAt.length > 0 &&
    typeof meta.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(meta.sha256) &&
    typeof meta.bytes === 'number' &&
    Number.isSafeInteger(meta.bytes) &&
    meta.bytes > 0 &&
    meta.bytes <= JOYCODE_ASSET_MAX_BYTES
  );
}

async function readIndexForMutation(
  directory: OpfsDirectoryHandle,
): Promise<JoyCodeStoredAssetMeta[]> {
  let handle: OpfsFileHandle;
  try {
    handle = await directory.getFileHandle('index.json', { create: false });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const file = await handle.getFile();
  if (file.size > JOYCODE_INDEX_MAX_BYTES) throw new Error('Joy Code index is too large');
  const buffer = await file.arrayBuffer();
  if (buffer.byteLength !== file.size) throw new Error('Joy Code index could not be read');
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  if (!Array.isArray(parsed)) throw new Error('Joy Code index is invalid');
  const entries: unknown[] = parsed;
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!isValidMeta(entry) || ids.has(entry.assetId)) throw new Error('Joy Code index is invalid');
    ids.add(entry.assetId);
  }
  return entries as JoyCodeStoredAssetMeta[];
}

async function ensureAbsent(directory: OpfsDirectoryHandle, name: string): Promise<void> {
  try {
    await directory.getFileHandle(name, { create: false });
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  throw new Error('Joy Code asset identity already exists');
}

async function readIndex(
  directory: OpfsDirectoryHandle,
  maxBytes?: number,
): Promise<JoyCodeStoredAssetMeta[]> {
  try {
    const file = await (await directory.getFileHandle('index.json', { create: false })).getFile();
    let contents: string;
    if (maxBytes === undefined) {
      contents = await file.text();
    } else {
      if (file.size > maxBytes) return [];
      const buffer = await file.arrayBuffer();
      if (buffer.byteLength !== file.size) return [];
      contents = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    }
    const parsed = JSON.parse(contents) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is JoyCodeStoredAssetMeta =>
        entry !== null &&
        typeof entry === 'object' &&
        typeof (entry as JoyCodeStoredAssetMeta).assetId === 'string',
    );
  } catch {
    return [];
  }
}

export class JoyCodeOpfsAssetCache {
  constructor(private readonly root: OpfsDirectoryHandle | undefined) {}

  private async joycodeDir(create: boolean): Promise<OpfsDirectoryHandle> {
    if (this.root === undefined) throw new Error('OPFS is unavailable in this browser');
    const media = await this.root.getDirectoryHandle('joy-media-assets', { create });
    return media.getDirectoryHandle('joycode', { create });
  }

  async put(file: File): Promise<JoyCodeStoredAssetMeta> {
    const classified = classifyFile(file);
    if (classified === undefined) {
      throw new Error('Only images and Markdown (.md) files can be attached to Joy Code');
    }
    if (file.size <= 0 || file.size > JOYCODE_ASSET_MAX_BYTES) {
      throw new Error(
        `File must be between 1 byte and ${JOYCODE_ASSET_MAX_BYTES / (1024 * 1024)} MiB`,
      );
    }
    const buffer = await file.arrayBuffer();
    const sha256 = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)));
    const assetId = opaqueId();
    const meta: JoyCodeStoredAssetMeta = {
      assetId,
      displayName: file.name.trim() || assetId,
      kind: classified.kind,
      mimeType: classified.mimeType,
      sha256,
      bytes: file.size,
      createdAt: new Date().toISOString(),
    };

    return serializeMutation(async () => {
      const directory = await this.joycodeDir(true);
      const index = await readIndexForMutation(directory);
      if (index.some((entry) => entry.assetId === assetId)) {
        throw new Error('Joy Code asset identity already exists');
      }
      const nextIndex = indexBlob([...index, meta]);
      await ensureAbsent(directory, `${assetId}.bin`);
      const bin = await (
        await directory.getFileHandle(`${assetId}.bin`, { create: true })
      ).createWritable();
      try {
        await bin.write(new Blob([buffer], { type: classified.mimeType }));
        await bin.close();
      } catch (error) {
        await bin.abort?.().catch(() => undefined);
        throw error;
      }
      await writeIndex(directory, nextIndex);
      return meta;
    });
  }

  async list(): Promise<readonly JoyCodeStoredAssetMeta[]> {
    if (this.root === undefined) return [];
    try {
      const directory = await this.joycodeDir(false);
      return (await readIndex(directory)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    } catch {
      return [];
    }
  }

  async get(assetId: string): Promise<Blob | undefined> {
    return (await this.getVerified(assetId))?.blob;
  }

  /** Identity and bytes come from the same integrity-checked cache read. */
  async getVerified(
    assetId: string,
  ): Promise<{ readonly blob: Blob; readonly sha256: string; readonly bytes: number } | undefined> {
    if (!JOYCODE_ASSET_ID.test(assetId)) return undefined;
    if (this.root === undefined) return undefined;
    try {
      const directory = await this.joycodeDir(false);
      const matches = (await readIndex(directory, JOYCODE_INDEX_MAX_BYTES)).filter(
        (entry) => entry.assetId === assetId,
      );
      const meta = matches[0];
      if (matches.length !== 1 || !isValidMeta(meta)) return undefined;

      const handle = await directory.getFileHandle(`${assetId}.bin`, { create: false });
      const file = await handle.getFile();
      if (file.size !== meta.bytes) return undefined;
      const buffer = await file.arrayBuffer();
      if (buffer.byteLength !== meta.bytes) return undefined;
      const sha256 = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)));
      if (sha256 !== meta.sha256) return undefined;
      // Return the bytes actually verified, even if the underlying entry changes later.
      return {
        blob: new Blob([buffer], { type: meta.mimeType }),
        sha256,
        bytes: buffer.byteLength,
      };
    } catch {
      return undefined;
    }
  }

  async remove(assetId: string): Promise<void> {
    if (!JOYCODE_ASSET_ID.test(assetId)) return;
    if (this.root === undefined) return;
    return serializeMutation(async () => {
      let directory: OpfsDirectoryHandle;
      try {
        directory = await this.joycodeDir(false);
      } catch (error) {
        if (isNotFound(error)) return;
        throw error;
      }
      const index = await readIndexForMutation(directory);
      const next = index.filter((entry) => entry.assetId !== assetId);
      if (next.length === index.length) return;
      await writeIndex(directory, indexBlob(next));
      try {
        await directory.removeEntry(`${assetId}.bin`);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    });
  }
}

export async function openJoyCodeOpfsAssetCache(): Promise<JoyCodeOpfsAssetCache> {
  const getDirectory = (
    globalThis.navigator?.storage as
      (StorageManager & { readonly getDirectory?: () => Promise<OpfsDirectoryHandle> }) | undefined
  )?.getDirectory;
  return new JoyCodeOpfsAssetCache(
    getDirectory === undefined ? undefined : await getDirectory.call(navigator.storage),
  );
}
