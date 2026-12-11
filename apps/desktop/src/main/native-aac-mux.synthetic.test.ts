import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type * as NodeChildProcess from 'node:child_process';
import type * as NodeFs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { muxNativeAac, NATIVE_AAC_UNAVAILABLE } from './native-aac-mux.js';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof NodeChildProcess>()),
  spawn: vi.fn(),
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof NodeFs>()),
  lstatSync: vi.fn(() => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  }),
}));

class FakeEncoder extends EventEmitter {
  pid: number | undefined = 42138;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  close(code: number | null): void {
    this.exitCode = code;
    if (code === null) this.signalCode = 'SIGKILL';
    this.emit('close', code);
  }
}

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

function start(child: FakeEncoder) {
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  const controller = new AbortController();
  const outcome = muxNativeAac(
    '/synthetic/video',
    '/synthetic/audio',
    '/synthetic/output',
    48000,
    128000,
    controller.signal,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  return { controller, outcome };
}

describe('synthetic native AAC process ownership', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' });
    vi.useFakeTimers();
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0) throw Object.assign(new Error('absent'), { code: 'ESRCH' });
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.mocked(spawn).mockReset();
    Object.defineProperty(process, 'platform', originalPlatform);
  });

  it('signals the detached encoder group only while its leader is still owned', async () => {
    const child = new FakeEncoder();
    const { controller, outcome } = start(child);
    expect(vi.mocked(spawn).mock.calls[0]![2]).toMatchObject({ detached: true });
    controller.abort();
    await vi.advanceTimersByTimeAsync(2000);
    expect(process.kill).toHaveBeenCalledWith(-42138, 'SIGTERM');
    expect(process.kill).toHaveBeenCalledWith(-42138, 'SIGKILL');
    child.close(null);
    expect(await outcome).toMatchObject({ message: 'The native AAC export was stopped.' });
  });

  it.each(['exit', 'signal'] as const)(
    'never escalates after its leader exits by %s',
    async (exit) => {
      const child = new FakeEncoder();
      const { controller, outcome } = start(child);
      controller.abort();
      if (exit === 'exit') child.exitCode = 0;
      else child.signalCode = 'SIGTERM';
      await vi.advanceTimersByTimeAsync(2000);
      expect(process.kill).toHaveBeenCalledWith(-42138, 'SIGTERM');
      expect(process.kill).not.toHaveBeenCalledWith(-42138, 'SIGKILL');
      child.close(exit === 'exit' ? 0 : null);
      expect(await outcome).toMatchObject({ message: 'The native AAC export was stopped.' });
    },
  );

  it('fails closed instead of killing a possibly recycled group after the leader closes', async () => {
    vi.mocked(process.kill).mockReturnValue(true);
    const child = new FakeEncoder();
    const { outcome } = start(child);
    child.close(0);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await outcome).toMatchObject({
      message: 'Native AAC encoder process cleanup could not be confirmed.',
    });
    expect(process.kill).not.toHaveBeenCalledWith(-42138, 'SIGKILL');
  });

  it.each([0, 1, -5, 1.5, NaN, Infinity, process.pid])(
    'fails closed for unsafe group identifier %s',
    async (pid) => {
      const child = new FakeEncoder();
      child.pid = pid;
      const { controller, outcome } = start(child);
      controller.abort();
      child.close(null);
      expect(await outcome).toMatchObject({
        message: 'Native AAC encoder process cleanup could not be confirmed.',
      });
      expect(process.kill).not.toHaveBeenCalled();
    },
  );

  it('turns signalling errors into unconfirmed cleanup', async () => {
    vi.mocked(process.kill).mockImplementation((_pid, signal) => {
      throw Object.assign(new Error('unavailable'), { code: signal === 0 ? 'ESRCH' : 'EPERM' });
    });
    const child = new FakeEncoder();
    const { controller, outcome } = start(child);
    controller.abort();
    child.close(null);
    expect(await outcome).toMatchObject({
      message: 'Native AAC encoder process cleanup could not be confirmed.',
    });
  });

  it('turns escalation errors into unconfirmed cleanup', async () => {
    vi.mocked(process.kill).mockImplementation((_pid, signal) => {
      if (signal === 0) throw Object.assign(new Error('absent'), { code: 'ESRCH' });
      if (signal === 'SIGKILL') throw Object.assign(new Error('denied'), { code: 'EPERM' });
      return true;
    });
    const child = new FakeEncoder();
    const { controller, outcome } = start(child);
    controller.abort();
    await vi.advanceTimersByTimeAsync(2000);
    child.close(null);
    expect(await outcome).toMatchObject({
      message: 'Native AAC encoder process cleanup could not be confirmed.',
    });
  });

  it('keeps missing-encoder guidance when spawn fails before a process exists', async () => {
    const child = new FakeEncoder();
    child.pid = undefined;
    const { outcome } = start(child);
    child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
    child.close(null);
    expect(await outcome).toMatchObject({ message: NATIVE_AAC_UNAVAILABLE });
    expect(process.kill).not.toHaveBeenCalled();
  });

  it('does not confirm cleanup when the child closes without a PID or spawn error', async () => {
    const child = new FakeEncoder();
    child.pid = undefined;
    const { outcome } = start(child);
    child.close(0);
    expect(await outcome).toMatchObject({
      message: 'Native AAC encoder process cleanup could not be confirmed.',
    });
    expect(process.kill).not.toHaveBeenCalled();
  });
});
