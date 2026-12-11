import { revokeDetachedObjectUrl } from './media-object-url.js';

/** Renderer-only, opt-in proxy client. The caller owns the confirmed saved scope and lifetime. */
const CHANNEL = 'desktop.media.project.folder.proxy';
const MAX_BYTES = 8 * 1024 * 1024;
const JOB = /^[a-f0-9]{32}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

export interface FolderProxyCleanup {
  /** Initial cleanup attempt; only 'released' confirms host acknowledgement. */
  readonly settled: Promise<'released' | 'unconfirmed'>;
  /** Retry with the original scope, including after an unknown start later returns a job ID. */
  retry(): Promise<'released' | 'unconfirmed'>;
}

type ProxyValue =
  | { kind: 'ready'; url: string; mimeType: 'video/mp4'; dispose: () => void }
  | { kind: 'unavailable' | 'cancelled' | 'stale' };

export type FolderProxyResult =
  | (Extract<ProxyValue, { kind: 'ready' }> & { cleanup: FolderProxyCleanup })
  | (Extract<ProxyValue, { kind: 'unavailable' | 'cancelled' | 'stale' }> & {
      cleanup?: FolderProxyCleanup;
    });

export interface FolderProxyRequest {
  projectId: string;
  revision: string;
  assetId: string;
  /** Expected digest from the confirmed saved original, not a digest of the proxy. */
  sourceSha256: string;
  maxHeight: number;
  /** Must become permanently false when this request's project, revision, asset, source or owner changes.
   * Capture an owner generation, so closing and reopening the same revision cannot revive it.
   */
  stillCurrent: () => boolean;
  /** Abort on any scope change or consumer detachment, including while IPC is in flight. */
  signal?: AbortSignal;
}

/** Never use this URL for export. Detach its consumer before aborting or disposing it. */
export async function requestFolderProxy(request: FolderProxyRequest): Promise<FolderProxyResult> {
  // Freeze identity and ownership callbacks before the first asynchronous boundary.
  const { projectId, revision, assetId, sourceSha256, maxHeight, stillCurrent, signal } = request;
  const bridge = typeof window === 'undefined' ? undefined : window.joyDesktop;
  const validId = (x: string, max: number) =>
    typeof x === 'string' &&
    x.length > 0 &&
    x.length <= max &&
    !/[\\/]/u.test(x) &&
    [...x].every((char) => char.charCodeAt(0) >= 32);
  if (
    !bridge?.channels?.includes(CHANNEL) ||
    window.location?.origin !== 'joy-media-app://renderer' ||
    typeof projectId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(projectId) ||
    !validId(revision, 256) ||
    !validId(assetId, 1024) ||
    typeof sourceSha256 !== 'string' ||
    !HASH.test(sourceSha256) ||
    !Number.isSafeInteger(maxHeight) ||
    maxHeight < 2 ||
    maxHeight > 2160 ||
    typeof stillCurrent !== 'function'
  )
    return { kind: 'unavailable' };
  let invalidated = false;
  const current = () => {
    if (invalidated) return false;
    try {
      if (
        !signal?.aborted &&
        window.joyDesktop === bridge &&
        window.location?.origin === 'joy-media-app://renderer' &&
        stillCurrent() === true &&
        !signal?.aborted &&
        window.joyDesktop === bridge &&
        window.location?.origin === 'joy-media-app://renderer'
      )
        return true;
    } catch {
      /* loss of scope is fail-closed */
    }
    invalidated = true;
    return false;
  };
  const stopped = (): { kind: 'cancelled' | 'stale' } => ({
    kind: signal?.aborted ? 'cancelled' : 'stale',
  });
  if (!current()) return stopped();
  const base = { version: 1, projectId, revision };
  const invoke = (payload: object): Promise<unknown> =>
    Promise.resolve().then(() => bridge.invoke(CHANNEL, { ...base, ...payload }));
  // Bound every IPC wait, including cleanup. A late start still owns a job and must be disposed.
  const bounded = async (
    promise: Promise<unknown>,
    ms: number,
    abortable = false,
  ): Promise<unknown> => {
    let cancelTimer: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      const timer = setTimeout(resolve, ms);
      cancelTimer = () => clearTimeout(timer);
      if (abortable && signal) {
        onAbort = () => resolve(undefined);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      }
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      cancelTimer?.();
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  };
  const pause = (ms: number, abortable = false): Promise<unknown> =>
    bounded(new Promise(() => undefined), ms, abortable);

  let jobId: string | undefined;
  let terminal = false;
  let needsStartReconciliation = false;
  let observedStartId: string | undefined;
  let abandonedStart = false;
  let released = false;
  let cleanupInFlight: Promise<'released' | 'unconfirmed'> | undefined;
  const cleanup = async (id: string): Promise<'released' | 'unconfirmed'> => {
    if (!terminal)
      await bounded(
        invoke({ action: 'cancel', jobId: id }).catch(() => undefined),
        2000,
      );
    for (let i = 0; i < 10; i++) {
      if (released) return 'released';
      const release = invoke({ action: 'release', jobId: id })
        .then((reply) => {
          if (object(reply) && exact(reply, ['kind']) && reply.kind === 'released') released = true;
          return reply;
        })
        .catch(() => undefined);
      await bounded(release, 2000);
      if (released) return 'released';
      // 'unavailable' can also mean the host's asynchronous disposal failed.
      if (i < 9) await pause(200);
    }
    return 'unconfirmed';
  };
  const retryCleanup = (): Promise<'released' | 'unconfirmed'> => {
    if (released) return Promise.resolve('released');
    if (jobId === undefined) return Promise.resolve('unconfirmed');
    if (cleanupInFlight !== undefined) return cleanupInFlight;
    const pending = cleanup(jobId)
      .catch(() => 'unconfirmed' as const)
      .then((outcome) => {
        if (outcome === 'released') released = true;
        return outcome;
      });
    cleanupInFlight = pending;
    void pending.then(() => {
      if (cleanupInFlight === pending) cleanupInFlight = undefined;
    });
    return pending;
  };
  const cleanupHandle = (): FolderProxyCleanup => ({
    settled: retryCleanup(),
    retry: retryCleanup,
  });

  const run = async (): Promise<ProxyValue> => {
    try {
      needsStartReconciliation = true;
      const start = Promise.resolve()
        .then(() => {
          if (!current()) {
            needsStartReconciliation = false;
            return undefined;
          }
          return bridge.invoke(CHANNEL, { ...base, action: 'start', assetId, maxHeight });
        })
        .then((value) => {
          if (
            object(value) &&
            value.kind === 'started' &&
            typeof value.jobId === 'string' &&
            JOB.test(value.jobId)
          ) {
            observedStartId = value.jobId;
            if (abandonedStart) {
              jobId = value.jobId;
              void retryCleanup();
            }
          }
          return value;
        });
      const started = await bounded(start, 5000, true);
      if (
        !object(started) ||
        started.kind !== 'started' ||
        typeof started.jobId !== 'string' ||
        !JOB.test(started.jobId)
      ) {
        if (
          object(started) &&
          exact(started, ['kind']) &&
          (started.kind === 'unavailable' ||
            started.kind === 'busy' ||
            started.kind === 'full' ||
            started.kind === 'closed')
        )
          needsStartReconciliation = false;
        return current() ? { kind: 'unavailable' } : stopped();
      }
      jobId = started.jobId;
      needsStartReconciliation = false;
      if (!exact(started, ['kind', 'jobId'])) return { kind: 'unavailable' };
      if (!current()) return stopped();
      const deadline = Date.now() + 70000;
      for (let i = 0; i < 140 && Date.now() < deadline; i++) {
        if (!current()) return stopped();
        const reply = await bounded(
          Promise.resolve().then(() =>
            current() ? bridge.invoke(CHANNEL, { ...base, action: 'status', jobId }) : undefined,
          ),
          5000,
          true,
        );
        if (!current()) return stopped();
        if (!object(reply)) return { kind: 'unavailable' };
        if (reply.kind === 'running' && exact(reply, ['kind'])) {
          await pause(500, true);
          continue;
        }
        if ((reply.kind === 'failed' || reply.kind === 'cancelled') && exact(reply, ['kind'])) {
          terminal = true;
          return { kind: 'unavailable' };
        }
        if (
          reply.kind !== 'ready' ||
          !exact(reply, ['kind', 'data', 'sourceSha256', 'mimeType']) ||
          reply.mimeType !== 'video/mp4' ||
          reply.sourceSha256 !== sourceSha256 ||
          !(reply.data instanceof Uint8Array) ||
          reply.data.byteLength < 1 ||
          reply.data.byteLength > MAX_BYTES
        )
          return { kind: 'unavailable' };
        terminal = true;
        const url = URL.createObjectURL(
          new Blob([new Uint8Array(reply.data)], { type: 'video/mp4' }),
        );
        let disposed = false;
        const dispose = () => {
          if (!disposed) {
            disposed = true;
            revokeDetachedObjectUrl(url);
            signal?.removeEventListener('abort', dispose);
          }
        };
        signal?.addEventListener('abort', dispose, { once: true });
        if (!current()) {
          dispose();
          return stopped();
        }
        return { kind: 'ready', url, mimeType: 'video/mp4', dispose };
      }
      return { kind: 'unavailable' };
    } catch {
      return current() ? { kind: 'unavailable' } : stopped();
    }
  };

  let result = await run();
  if (!current()) {
    if (result.kind === 'ready') result.dispose();
    result = stopped();
  }
  if (needsStartReconciliation) {
    // Also handle the start settling between the timeout and this continuation.
    abandonedStart = true;
    if (observedStartId !== undefined) jobId = observedStartId;
  }
  if (result.kind === 'ready') return { ...result, cleanup: cleanupHandle() };
  if (jobId !== undefined || needsStartReconciliation)
    return { ...result, cleanup: cleanupHandle() };
  return result;
}
