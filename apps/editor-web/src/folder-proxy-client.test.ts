import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestFolderProxy, type FolderProxyRequest } from './folder-proxy-client.js';

const channel = 'desktop.media.project.folder.proxy';
const jobId = 'a'.repeat(32),
  hash = 'b'.repeat(64);
const input = (): FolderProxyRequest => ({
  projectId: 'project',
  revision: 'rev-1',
  assetId: 'video',
  sourceSha256: hash,
  maxHeight: 720,
  stillCurrent: () => true,
});
const ready = () => ({
  kind: 'ready',
  sourceSha256: hash,
  mimeType: 'video/mp4',
  data: new Uint8Array([1, 2, 3]),
});
function setup(invoke: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('window', {
    location: { origin: 'joy-media-app://renderer' },
    joyDesktop: { channels: [channel], invoke },
  });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:proxy');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
}
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('folder proxy client', () => {
  it('scopes every request and releases the terminal job; abort revokes its URL once', async () => {
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start'
        ? { kind: 'started', jobId }
        : p.action === 'status'
          ? ready()
          : { kind: 'released' },
    );
    setup(invoke);
    const controller = new AbortController();
    const result = await requestFolderProxy({ ...input(), signal: controller.signal });
    await flush();
    expect(result.kind).toBe('ready');
    expect(invoke.mock.calls.map(([, p]) => p)).toEqual([
      {
        version: 1,
        projectId: 'project',
        revision: 'rev-1',
        action: 'start',
        assetId: 'video',
        maxHeight: 720,
      },
      { version: 1, projectId: 'project', revision: 'rev-1', action: 'status', jobId },
      { version: 1, projectId: 'project', revision: 'rev-1', action: 'release', jobId },
    ]);
    controller.abort();
    if (result.kind === 'ready') result.dispose();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });
  it.each([
    { ...ready(), sourceSha256: 'c'.repeat(64) },
    { ...ready(), data: [1, 2] },
    { ...ready(), data: new Uint8Array(0) },
    { ...ready(), data: new Uint8Array(8 * 1024 * 1024 + 1) },
    { ...ready(), mimeType: 'video/webm' },
    { ...ready(), path: 'private' },
  ])('rejects malformed or mismatched bytes and releases the job', async (reply) => {
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start'
        ? { kind: 'started', jobId }
        : p.action === 'status'
          ? reply
          : { kind: 'released' },
    );
    setup(invoke);
    expect(await requestFolderProxy(input())).toMatchObject({ kind: 'unavailable' });
    await flush();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([, p]) => p.action === 'release')).toBe(true);
  });
  it('discards a late status after revision changes and cancels then releases', async () => {
    let finish!: (v: unknown) => void,
      current = true;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start'
        ? { kind: 'started', jobId }
        : p.action === 'status'
          ? pending
          : { kind: p.action === 'cancel' ? 'cancelled' : 'released' },
    );
    setup(invoke);
    const result = requestFolderProxy({ ...input(), stillCurrent: () => current });
    await flush();
    current = false;
    finish(ready());
    expect(await result).toMatchObject({ kind: 'stale' });
    await flush();
    expect(invoke.mock.calls.map(([, p]) => p.action)).toEqual([
      'start',
      'status',
      'cancel',
      'release',
    ]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
  it('cleans up a start reply arriving after the deadline', async () => {
    vi.useFakeTimers();
    let finish!: (v: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start' ? pending : { kind: p.action === 'cancel' ? 'cancelled' : 'released' },
    );
    setup(invoke);
    const result = requestFolderProxy(input());
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ kind: 'unavailable' });
    finish({ kind: 'started', jobId });
    await flush();
    expect(invoke.mock.calls.map(([, p]) => p.action)).toEqual(['start', 'cancel', 'release']);
  });
  it('bounds polling and retries release while the cancelled worker settles', async () => {
    vi.useFakeTimers();
    let releases = 0;
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start'
        ? { kind: 'started', jobId }
        : p.action === 'status'
          ? { kind: 'running' }
          : p.action === 'cancel'
            ? { kind: 'cancelled' }
            : { kind: ++releases === 1 ? 'running' : 'released' },
    );
    setup(invoke);
    const result = requestFolderProxy(input());
    await vi.advanceTimersByTimeAsync(71000);
    expect(await result).toMatchObject({ kind: 'unavailable' });
    expect(invoke.mock.calls.filter(([, p]) => p.action === 'status').length).toBeLessThanOrEqual(
      140,
    );
    expect(releases).toBe(2);
  });
  it('cancels and releases after an aborted in-flight status', async () => {
    let finish!: (v: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start'
        ? { kind: 'started', jobId }
        : p.action === 'status'
          ? pending
          : { kind: p.action === 'cancel' ? 'cancelled' : 'released' },
    );
    setup(invoke);
    const controller = new AbortController();
    const result = requestFolderProxy({ ...input(), signal: controller.signal });
    await flush();
    controller.abort();
    expect(await result).toMatchObject({ kind: 'cancelled' });
    await flush();
    expect(invoke.mock.calls.map(([, p]) => p.action)).toEqual([
      'start',
      'status',
      'cancel',
      'release',
    ]);
    finish(ready());
    await flush();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it.each([
    { projectId: '../other' },
    { revision: '' },
    { assetId: 'path/video' },
    { sourceSha256: 'B'.repeat(64) },
    { maxHeight: 1 },
    { maxHeight: 2161 },
  ])('rejects an invalid scope before invoking the host: %j', async (overrides) => {
    const invoke = vi.fn(async () => ({ kind: 'unavailable' }));
    setup(invoke);
    expect(await requestFolderProxy({ ...input(), ...overrides })).toEqual({ kind: 'unavailable' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    { origin: 'https://example.invalid', channels: [channel] },
    { origin: 'joy-media-app://renderer', channels: [] as string[] },
  ])('requires the packaged origin and guarded channel', async ({ origin, channels }) => {
    const invoke = vi.fn(async () => ({ kind: 'unavailable' }));
    setup(invoke);
    vi.stubGlobal('window', { location: { origin }, joyDesktop: { channels, invoke } });
    expect(await requestFolderProxy(input())).toEqual({ kind: 'unavailable' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('freezes scope, source digest, callback and abort signal before invoking the host', async () => {
    let finish!: (value: unknown) => void;
    const start = new Promise((resolve) => {
      finish = resolve;
    });
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start' ? start : p.action === 'status' ? ready() : { kind: 'released' },
    );
    setup(invoke);
    const controller = new AbortController();
    const request = input();
    request.signal = controller.signal;
    const pending = requestFolderProxy(request);
    await flush();
    Object.assign(request, {
      projectId: 'other',
      revision: 'rev-2',
      assetId: 'other-video',
      sourceSha256: 'c'.repeat(64),
      maxHeight: 360,
      stillCurrent: () => false,
      signal: new AbortController().signal,
    });
    finish({ kind: 'started', jobId });
    const result = await pending;
    expect(result.kind).toBe('ready');
    if (result.kind !== 'ready') throw new Error('Expected a scoped proxy');
    expect(await result.cleanup.settled).toBe('released');
    expect(invoke.mock.calls.map(([, p]) => p)).toEqual([
      {
        version: 1,
        projectId: 'project',
        revision: 'rev-1',
        action: 'start',
        assetId: 'video',
        maxHeight: 720,
      },
      { version: 1, projectId: 'project', revision: 'rev-1', action: 'status', jobId },
      { version: 1, projectId: 'project', revision: 'rev-1', action: 'release', jobId },
    ]);
    controller.abort();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch a start if the request is aborted before the IPC microtask', async () => {
    const invoke = vi.fn(async () => ({ kind: 'unavailable' }));
    setup(invoke);
    const controller = new AbortController();
    const pending = requestFolderProxy({ ...input(), signal: controller.signal });
    controller.abort();
    expect(await pending).toEqual({ kind: 'cancelled' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps ownership of an aborted late start and disposes it in the original scope', async () => {
    let finish!: (value: unknown) => void;
    const start = new Promise((resolve) => {
      finish = resolve;
    });
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start' ? start : { kind: p.action === 'cancel' ? 'cancelled' : 'released' },
    );
    setup(invoke);
    const controller = new AbortController();
    const request = input();
    request.signal = controller.signal;
    const pending = requestFolderProxy(request);
    await flush();
    request.projectId = 'other';
    request.revision = 'rev-2';
    controller.abort();
    const result = await pending;
    expect(result.kind).toBe('cancelled');
    expect(await result.cleanup?.settled).toBe('unconfirmed');
    finish({ kind: 'started', jobId });
    await flush();
    expect(await result.cleanup?.retry()).toBe('released');
    expect(invoke.mock.calls.map(([, p]) => p)).toEqual([
      {
        version: 1,
        projectId: 'project',
        revision: 'rev-1',
        action: 'start',
        assetId: 'video',
        maxHeight: 720,
      },
      { version: 1, projectId: 'project', revision: 'rev-1', action: 'cancel', jobId },
      { version: 1, projectId: 'project', revision: 'rev-1', action: 'release', jobId },
    ]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('reports a rejected start as unconfirmed when no job ID is known', async () => {
    const invoke = vi.fn(async () => {
      throw new Error('disconnected');
    });
    setup(invoke);
    const result = await requestFolderProxy(input());
    expect(result.kind).toBe('unavailable');
    expect(await result.cleanup?.settled).toBe('unconfirmed');
    expect(await result.cleanup?.retry()).toBe('unconfirmed');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it.each(['failed', 'cancelled'] as const)('releases a terminal %s job', async (kind) => {
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start'
        ? { kind: 'started', jobId }
        : p.action === 'status'
          ? { kind }
          : { kind: 'released' },
    );
    setup(invoke);
    const result = await requestFolderProxy(input());
    expect(result.kind).toBe('unavailable');
    expect(await result.cleanup?.settled).toBe('released');
    expect(invoke.mock.calls.map(([, p]) => p.action)).toEqual(['start', 'status', 'release']);
  });

  it('rejects an in-flight reply after replacement of the renderer bridge', async () => {
    let finish!: (value: unknown) => void;
    const status = new Promise((resolve) => {
      finish = resolve;
    });
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start'
        ? { kind: 'started', jobId }
        : p.action === 'status'
          ? status
          : { kind: p.action === 'cancel' ? 'cancelled' : 'released' },
    );
    setup(invoke);
    const pending = requestFolderProxy(input());
    await flush();
    const replacement = vi.fn(async () => ({ kind: 'unavailable' }));
    (window as unknown as { joyDesktop: unknown }).joyDesktop = {
      channels: [channel],
      invoke: replacement,
    };
    finish(ready());
    const result = await pending;
    expect(result.kind).toBe('stale');
    expect(await result.cleanup?.settled).toBe('released');
    expect(replacement).not.toHaveBeenCalled();
    expect(invoke.mock.calls.map(([, p]) => p.action)).toEqual([
      'start',
      'status',
      'cancel',
      'release',
    ]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('stops a polling delay on abort without waiting for the next poll', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start'
        ? { kind: 'started', jobId }
        : p.action === 'status'
          ? { kind: 'running' }
          : { kind: p.action === 'cancel' ? 'cancelled' : 'released' },
    );
    setup(invoke);
    const controller = new AbortController();
    const pending = requestFolderProxy({ ...input(), signal: controller.signal });
    await flush();
    controller.abort();
    const result = await pending;
    expect(result.kind).toBe('cancelled');
    expect(await result.cleanup?.settled).toBe('released');
    expect(invoke.mock.calls.map(([, p]) => p.action)).toEqual([
      'start',
      'status',
      'cancel',
      'release',
    ]);
  });

  it('revokes a URL and rejects it if cancellation arrives before the result is delivered', async () => {
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start'
        ? { kind: 'started', jobId }
        : p.action === 'status'
          ? ready()
          : { kind: 'released' },
    );
    setup(invoke);
    const controller = new AbortController();
    vi.mocked(URL.createObjectURL).mockImplementation(() => {
      queueMicrotask(() => controller.abort());
      return 'blob:proxy';
    });
    const result = await requestFolderProxy({ ...input(), signal: controller.signal });
    expect(result.kind).toBe('cancelled');
    expect(await result.cleanup?.settled).toBe('released');
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it('reports unconfirmed release and lets the caller retry in the original scope', async () => {
    vi.useFakeTimers();
    let allowRelease = false;
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start'
        ? { kind: 'started', jobId }
        : p.action === 'status'
          ? ready()
          : { kind: allowRelease ? 'released' : 'unavailable' },
    );
    setup(invoke);
    const result = await requestFolderProxy(input());
    if (result.kind !== 'ready') throw new Error('Expected a scoped proxy');
    await vi.advanceTimersByTimeAsync(1800);
    expect(await result.cleanup.settled).toBe('unconfirmed');
    expect(invoke.mock.calls.filter(([, p]) => p.action === 'release')).toHaveLength(10);
    allowRelease = true;
    expect(await result.cleanup.retry()).toBe('released');
    expect(invoke.mock.calls.at(-1)?.[1]).toEqual({
      version: 1,
      projectId: 'project',
      revision: 'rev-1',
      action: 'release',
      jobId,
    });
    result.dispose();
  });

  it('recognizes a release acknowledgement that arrives after its IPC timeout', async () => {
    vi.useFakeTimers();
    let finish!: (value: unknown) => void;
    const delayed = new Promise((resolve) => {
      finish = resolve;
    });
    const invoke = vi.fn(async (_: string, p: { action: string }) =>
      p.action === 'start' ? { kind: 'started', jobId } : p.action === 'status' ? ready() : delayed,
    );
    setup(invoke);
    const result = await requestFolderProxy(input());
    if (result.kind !== 'ready') throw new Error('Expected a scoped proxy');
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    finish({ kind: 'released' });
    await flush();
    await vi.advanceTimersByTimeAsync(200);
    expect(await result.cleanup.settled).toBe('released');
    expect(invoke.mock.calls.filter(([, p]) => p.action === 'release')).toHaveLength(1);
    result.dispose();
  });
});
