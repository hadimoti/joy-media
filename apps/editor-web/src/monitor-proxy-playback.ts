import { clearMediaSource } from './media-object-url.js';
import { requestFolderProxy } from './folder-proxy-client.js';
import type { ProjectMediaResolver } from './project-media-resolver.js';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import { openSavedFolderExportOriginal } from './saved-folder-export-original.js';
import { namesShippedSample } from './shipped-samples.js';
import { inspectFolderMediaImport } from './folder-media-preview.js';

type Fork = ProjectMediaResolver;
type Lease = { dispose(): void };

export async function openMonitorOriginal(
  projectId: string,
  revision: string,
  assetId: string,
  asset: AssetRecordV1,
  onUnbound?: (packagedSample: boolean) => Promise<void>,
) {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = openSavedFolderExportOriginal(projectId, revision, assetId, asset);
  const confirmUnbound = async () => {
    // Only the packaged sample is eligible for ordinary preview. Other saved
    // records must be handled by the caller's pinned local-original route.
    const sample = namesShippedSample(asset);
    const packagedSample =
      sample !== undefined &&
      asset.id === assetId &&
      asset.bytes === sample.bytes &&
      asset.originalIdentity === undefined;
    if (
      onUnbound !== undefined &&
      typeof window !== 'undefined' &&
      window.location.origin === 'joy-media-app://renderer'
    ) {
      await onUnbound(packagedSample);
      if (expired) throw new Error('The saved original check timed out.');
      if ((await inspectFolderMediaImport(projectId)).kind !== 'unbound')
        throw new Error('The saved project folder binding changed or is unavailable.');
      return undefined;
    }
    if (packagedSample) return undefined;
    throw new Error('The saved original is unavailable.');
  };
  void pending.then(
    (value) => {
      if (expired) value?.release();
    },
    () => undefined,
  );
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error('The saved original check timed out.'));
    }, 30_000);
  });
  let original: Awaited<typeof pending>;
  try {
    original = await Promise.race([pending, timeout]);
    if (!original) return await Promise.race([confirmUnbound(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  try {
    await original.assertLive();
    return { check: () => original.assertLive(), dispose: () => original.release() };
  } catch (error) {
    original.release();
    throw error;
  }
}

/** Recheck a previously changed original before making any cached preview visible. */
export async function resolveRevalidatedPreview<T>(options: {
  fork: Fork;
  assetId: string;
  resolve(): Promise<T>;
  current(): boolean;
}): Promise<T> {
  const { fork, assetId, resolve, current } = options;
  try {
    if (!current()) throw new Error('Playback owner changed');
    await fork.resolveForExport(assetId);
    await fork.assertLiveOriginalsCurrent();
    if (!current()) throw new Error('Playback owner changed');
    const source = await resolve();
    await fork.assertLiveOriginalsCurrent();
    if (!current()) throw new Error('Playback owner changed');
    return source;
  } finally {
    fork.clear();
  }
}

/** A single playback operation owns the proxy and its independent original lease. */
export async function prepareMonitorProxy(options: {
  projectId: string;
  revision: string;
  assetId: string;
  sha256: string;
  fork: Fork;
  video: HTMLVideoElement;
  audio: HTMLMediaElement;
  leaseRef: { current: Lease | undefined };
  ownerCurrent(): boolean;
  validate(fork: Fork, signal: AbortSignal, current: () => boolean): Promise<void>;
  onInvalid(): void;
}): Promise<
  | {
      kind: 'ready';
      url: string;
      originalUrl: string;
      signal: AbortSignal;
      verify(): Promise<void>;
    }
  | { kind: 'unavailable' | 'stale' | 'invalid' }
> {
  const { projectId, revision, assetId, sha256, fork, video, audio, leaseRef } = options;
  const controller = new AbortController();
  let proxyUrl: string | undefined, originalUrl: string | undefined;
  let disposeUrl: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer !== undefined) clearInterval(timer);
    if (proxyUrl !== undefined && video.getAttribute('src') === proxyUrl) clearMediaSource(video);
    if (originalUrl !== undefined && audio.getAttribute('src') === originalUrl)
      clearMediaSource(audio);
    controller.abort();
    disposeUrl?.();
    fork.clear();
  };
  leaseRef.current = { dispose };
  const current = () =>
    !disposed &&
    !controller.signal.aborted &&
    leaseRef.current?.dispose === dispose &&
    options.ownerCurrent();
  const verify = async () => {
    await options.validate(fork, controller.signal, current);
    if (!current()) throw new Error('Playback owner changed');
  };
  let originalUnavailable = false;
  try {
    await verify();
    const original = await fork.resolveForExport(assetId);
    await verify();
    let result: Awaited<ReturnType<typeof requestFolderProxy>> | undefined;
    try {
      result = await requestFolderProxy({
        projectId,
        revision,
        assetId,
        sourceSha256: sha256,
        maxHeight: 540,
        stillCurrent: current,
        signal: controller.signal,
      });
    } catch {
      /* A failed producer may fall back only after the original is reverified below. */
    }
    if (result?.kind === 'ready') {
      if (!current()) {
        result.dispose();
        if (leaseRef.current?.dispose === dispose) leaseRef.current = undefined;
        dispose();
        return { kind: 'stale' };
      }
      disposeUrl = result.dispose;
      await verify();
      proxyUrl = result.url;
      originalUrl = original.url;
      let checking = false;
      timer = setInterval(() => {
        if (checking || !current()) return;
        checking = true;
        void verify()
          .catch(() => {
            if (current()) options.onInvalid();
          })
          .finally(() => {
            checking = false;
          });
      }, 500);
      return { kind: 'ready', url: proxyUrl, originalUrl, signal: controller.signal, verify };
    }
    await verify();
  } catch {
    if (current()) originalUnavailable = true;
  }
  const stale = !current();
  if (leaseRef.current?.dispose === dispose) leaseRef.current = undefined;
  dispose();
  return { kind: stale ? 'stale' : originalUnavailable ? 'invalid' : 'unavailable' };
}
