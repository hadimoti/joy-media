import type { AssetRecordV1 } from '@joy-media/project-schema';
import { inspectFolderMediaImport } from './folder-media-preview.js';

const CHANNEL = 'desktop.media.project.folder.export-original';
const ORIGIN = 'joy-media-app://renderer';
const TOKEN = /^[a-f0-9]{48}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const MAX_BYTES = 5 * 1024 ** 3;
// Allow a single in-flight folder preview materialization on slow/loaded disks
// without falsely classifying a live original as changed, while still failing
// closed if the desktop worker hangs.
export const SAVED_ORIGINAL_LIVE_CHECK_TIMEOUT_MS = 10_000;
export class SavedOriginalTransientError extends Error {}

export interface SavedFolderExportOriginal {
  readonly url: string;
  readonly mimeType: string;
  readonly revision: string;
  assertCurrent(signal?: AbortSignal): Promise<void>;
  assertLive(signal?: AbortSignal): Promise<void>;
  release(): void;
}

/** Only the packaged folder authority can confer saved-original provenance.
 * Authority and revision failures stay distinct from missing-media errors so export can report them. */
export async function openSavedFolderExportOriginal(
  projectId: string,
  revision: string | undefined,
  assetId: string,
  asset: AssetRecordV1 | undefined,
): Promise<SavedFolderExportOriginal | undefined> {
  if (typeof window === 'undefined' || window.location?.origin !== ORIGIN) return undefined;
  const bridge = window.joyDesktop;
  if (!bridge?.channels?.includes(CHANNEL))
    throw new Error('The Desktop saved-original export route is unavailable.');
  if (revision === undefined) {
    if ((await inspectFolderMediaImport(projectId)).kind === 'unbound') return undefined;
    throw new Error('A confirmed saved revision is required for Desktop export.');
  }
  let result: unknown;
  try {
    result = await bridge.invoke(CHANNEL, {
      version: 1,
      action: 'open',
      projectId,
      revision,
      assetId,
    });
  } catch {
    throw new SavedOriginalTransientError('The saved folder original could not be checked.');
  }
  const value = result as Record<string, unknown> | undefined;
  if (value?.kind === 'unbound') return undefined;
  if (value?.kind === 'unsupported-size')
    throw new Error('The saved folder original exceeds the 5 GiB export limit.');
  if (value?.kind === 'busy')
    throw new SavedOriginalTransientError('The saved folder original export capacity was reached.');
  const token =
    value?.kind === 'opened' && typeof value.token === 'string' && TOKEN.test(value.token)
      ? value.token
      : undefined;
  let released = false;
  const release = () => {
    if (released || token === undefined) return;
    released = true;
    void bridge
      .invoke(CHANNEL, { version: 1, action: 'release', projectId, token })
      .catch(() => undefined);
  };
  if (
    token === undefined ||
    value === undefined ||
    value.projectId !== projectId ||
    value.revision !== revision ||
    value.assetId !== assetId ||
    asset?.id !== assetId ||
    asset.originalIdentity !== undefined ||
    typeof value.sha256 !== 'string' ||
    !HASH.test(value.sha256) ||
    value.sha256 !== asset.sha256 ||
    typeof value.bytes !== 'number' ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 1 ||
    value.bytes > MAX_BYTES ||
    value.bytes !== asset.bytes ||
    typeof value.mimeType !== 'string' ||
    !['audio', 'video', 'image', 'lut'].includes(asset.kind) ||
    (value.mimeType !== 'application/octet-stream' &&
      (!/^[a-z]+\/[a-z0-9.+-]+$/u.test(value.mimeType) ||
        (asset.kind === 'lut'
          ? value.mimeType !== 'application/x-cube'
          : !value.mimeType.startsWith(asset.kind + '/')))) ||
    (asset.kind === 'lut' &&
      (value.mimeType !== 'application/x-cube' || value.bytes > 32 * 1024 * 1024))
  ) {
    release();
    throw new Error('The saved folder original is unavailable for this export revision.');
  }
  const url = ORIGIN + '/_joy-saved-folder-original/' + token;
  const bytes = value.bytes;
  return {
    url,
    mimeType: value.mimeType,
    revision,
    release,
    async assertLive(signal) {
      signal?.throwIfAborted();
      if (released) throw new Error('The project original is unavailable or changed.');
      let timer: number | undefined;
      let onAbort: (() => void) | undefined;
      const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, SAVED_ORIGINAL_LIVE_CHECK_TIMEOUT_MS);
        if (signal) {
          onAbort = () => resolve(undefined);
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        }
      });
      let reply: unknown;
      try {
        reply = await Promise.race([
          bridge.invoke(CHANNEL, { version: 1, action: 'live', projectId, token }),
          timeout,
        ]);
      } catch {
        signal?.throwIfAborted();
        throw new SavedOriginalTransientError('The project original could not be checked.');
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      }
      signal?.throwIfAborted();
      const result = reply as Record<string, unknown> | undefined;
      if (!released && (!result || result.kind === 'unavailable'))
        throw new SavedOriginalTransientError('The project original could not be checked.');
      if (
        released ||
        !result ||
        result.kind !== 'current' ||
        result.revision !== revision ||
        Object.keys(result).length !== 2
      )
        throw new Error('The project original is unavailable or changed.');
    },
    async assertCurrent(signal) {
      signal?.throwIfAborted();
      if (!released) {
        const response = await fetch(url, {
          method: 'HEAD',
          cache: 'no-store',
          ...(signal === undefined ? {} : { signal }),
        });
        if (!released && response.ok && response.headers.get('content-length') === String(bytes))
          return;
      }
      throw new Error('The saved folder original was revoked. Start a new export.');
    },
  };
}
