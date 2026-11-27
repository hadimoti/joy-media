import type { OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';

/** Safe metadata needed to copy one public library original into this project. */
export interface SpeechLibraryReference {
  readonly id: string;
  readonly label: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
}

export interface ImportedSpeechReference {
  readonly id: string;
  readonly label: string;
  readonly kind: 'audio';
  readonly sha256: string;
  readonly bytes: number;
}

/** Reference clips are intentionally bounded before any bytes are read into the renderer. */
export const MAX_SPEECH_LIBRARY_REFERENCE_BYTES = 32 * 1024 * 1024;
const SHA = /^[a-f0-9]{64}$/u;
const ID = /^joylib-([a-f0-9]{64})$/u;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Reject malformed, internal, ambiguous or non-audio entries; never trust catalog paths. */
export function listSpeechLibraryReferences(catalog: unknown): readonly SpeechLibraryReference[] {
  const entries = record(catalog)?.assets;
  if (!Array.isArray(entries) || entries.length > 50000) return [];
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const id = record(entry)?.id;
    if (typeof id === 'string') counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return entries.flatMap((value): SpeechLibraryReference[] => {
    const item = record(value);
    const descriptor = record(item?.descriptor);
    const id = item?.id;
    const match = typeof id === 'string' ? ID.exec(id) : null;
    if (
      match === null ||
      counts.get(id as string) !== 1 ||
      item?.internal === true ||
      item?.kind !== 'audio' ||
      typeof item.displayName !== 'string' ||
      item.displayName.length < 1 ||
      item.displayName.length > 255 ||
      /[/\\\p{C}]/u.test(item.displayName) ||
      typeof item.sha256 !== 'string' ||
      !SHA.test(item.sha256) ||
      item.sha256 !== match[1] ||
      !Number.isSafeInteger(item.bytes) ||
      typeof item.bytes !== 'number' ||
      item.bytes < 1 ||
      item.bytes > MAX_SPEECH_LIBRARY_REFERENCE_BYTES ||
      item.relativePath !== `audio/${id}` ||
      typeof descriptor?.mimeType !== 'string' ||
      !/^audio\/(?:wav|x-wav|wave)$/iu.test(descriptor.mimeType)
    )
      return [];
    return [
      {
        id: id as string,
        label: item.displayName,
        sha256: item.sha256,
        bytes: item.bytes,
        mimeType: descriptor.mimeType,
      },
    ];
  });
}

/** Snapshot and checksum the chosen original before writing project or registration state. */
export async function importSpeechLibraryReference(
  reference: SpeechLibraryReference,
  deps: {
    readonly load: (reference: SpeechLibraryReference) => Promise<Blob>;
    readonly hash: (blob: Blob) => Promise<string>;
    readonly store: (
      reference: SpeechLibraryReference,
      blob: Blob,
    ) => Promise<ImportedSpeechReference>;
  },
): Promise<ImportedSpeechReference> {
  const [safe] = listSpeechLibraryReferences({
    assets: [
      {
        id: reference.id,
        kind: 'audio',
        displayName: reference.label,
        sha256: reference.sha256,
        bytes: reference.bytes,
        relativePath: `audio/${reference.id}`,
        descriptor: { mimeType: reference.mimeType },
      },
    ],
  });
  if (safe === undefined) throw new Error('The selected library audio is invalid.');
  const blob = await deps.load(safe);
  if (
    blob.size !== safe.bytes ||
    blob.size > MAX_SPEECH_LIBRARY_REFERENCE_BYTES ||
    (await deps.hash(blob)) !== safe.sha256
  )
    throw new Error('The selected library audio changed. Refresh the library and choose it again.');
  const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  if (
    blob.size < 44 ||
    String.fromCharCode(...header.slice(0, 4)) !== 'RIFF' ||
    String.fromCharCode(...header.slice(8, 12)) !== 'WAVE'
  )
    throw new Error('Choose a valid WAV reference recording from the media library.');
  const stored = await deps.store(safe, blob);
  if (
    stored.id !== safe.id ||
    stored.kind !== 'audio' ||
    stored.sha256 !== safe.sha256 ||
    stored.bytes !== safe.bytes
  )
    throw new Error('The library audio could not be registered safely.');
  return stored;
}

/** Preserve an existing origin-wide cache entry; only reuse it after checking its bytes. */
export async function cacheSpeechLibraryReference(
  cache: Pick<OpfsOriginalAssetCache, 'supportsGuardedWrite' | 'putIfAbsent' | 'get'>,
  reference: SpeechLibraryReference,
  blob: Blob,
  hash: (blob: Blob) => Promise<string>,
  assertActive: () => void,
): Promise<void> {
  if (!cache.supportsGuardedWrite())
    throw new Error('Safe reference caching is unavailable in this browser.');
  assertActive();
  await cache.putIfAbsent(
    {
      assetId: reference.id,
      sha256: reference.sha256,
      bytes: reference.bytes,
      mimeType: reference.mimeType,
    },
    blob,
    {
      stillWanted: () => {
        try {
          assertActive();
          return true;
        } catch {
          return false;
        }
      },
    },
  );
  assertActive();
  const existing = await cache.get(reference.id);
  if (
    existing === undefined ||
    existing.size !== reference.bytes ||
    (await hash(existing)) !== reference.sha256
  )
    throw new Error('The cached reference conflicts with existing media.');
  assertActive();
}

/** Recheck project ownership after materializing bytes and immediately before persistence. */
export async function storeMaterializedSpeechReference<T>(
  blob: Blob,
  assertActive: () => void,
  store: (original: Uint8Array) => Promise<T>,
): Promise<T> {
  const original = new Uint8Array(await blob.arrayBuffer());
  assertActive();
  return store(original);
}

/** Read at most the exact declared reference size from the local-library protocol. */
export async function loadSpeechLibraryReference(
  reference: SpeechLibraryReference,
  fetcher: (url: string, options?: RequestInit) => Promise<Response> = fetch,
  signal?: AbortSignal,
): Promise<Blob> {
  if (
    !ID.test(reference.id) ||
    !Number.isSafeInteger(reference.bytes) ||
    reference.bytes < 1 ||
    reference.bytes > MAX_SPEECH_LIBRARY_REFERENCE_BYTES
  )
    throw new Error('The selected library audio is invalid.');
  const response = await fetcher(`joy-asset://library/audio/${reference.id}`, {
    cache: 'no-store',
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok || response.body === null)
    throw new Error('The selected library audio is unavailable.');
  const reader = response.body.getReader();
  const chunks: ArrayBuffer[] = [];
  let size = 0;
  let completed = false;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        completed = true;
        break;
      }
      size += result.value.byteLength;
      if (size > reference.bytes) throw new Error('The selected library audio changed.');
      chunks.push(Uint8Array.from(result.value).buffer);
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (size !== reference.bytes) throw new Error('The selected library audio changed.');
  return new Blob(chunks, { type: reference.mimeType });
}
