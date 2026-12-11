import { describe, expect, it } from 'vitest';
import { FolderProxyJobs } from './project-folder-proxy-jobs.js';
import { generateFolderProxy } from './project-folder-proxy.js';
import { spawn } from 'node:child_process';

describe('bounded proxy jobs', () => {
  it('scopes status and cancellation, aborts work and retains bounded terminal jobs', async () => {
    const jobs = new FolderProxyJobs(2, 3);
    const signals: AbortSignal[] = [];
    const work = (signal: AbortSignal) =>
      new Promise<Uint8Array>((resolve, reject) => {
        signals.push(signal);
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      });
    const one = jobs.start('p', 'r1', work);
    const two = jobs.start('p', 'r1', work);
    expect(jobs.start('p', 'r1', work)).toEqual({ kind: 'busy' });
    expect(jobs.status('other', 'r1', one.jobId!)).toEqual({ kind: 'unavailable' });
    expect(jobs.cancel('p', 'r2', one.jobId!)).toEqual({ kind: 'unavailable' });
    expect(jobs.cancel('p', 'r1', one.jobId!)).toEqual({ kind: 'cancelled' });
    await jobs.drainProject('p');
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(jobs.status('p', 'r1', two.jobId!)).toEqual({ kind: 'cancelled' });
    jobs.start('p', 'r1', work);
    expect(jobs.start('p', 'r1', work)).toEqual({ kind: 'full' });
    await jobs.shutdown();
  });

  it('releases only settled jobs belonging to the exact project and revision', async () => {
    const jobs = new FolderProxyJobs();
    let finish!: (data: Uint8Array) => void;
    const running = jobs.start(
      'p',
      'r1',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    expect(jobs.release('p', 'r1', running.jobId!)).toEqual({ kind: 'running' });
    expect(jobs.release('other', 'r1', running.jobId!)).toEqual({ kind: 'unavailable' });
    expect(jobs.release('p', 'r2', running.jobId!)).toEqual({ kind: 'unavailable' });
    finish(new Uint8Array([42]));
    await new Promise((resolve) => setImmediate(resolve));
    expect(jobs.release('other', 'r1', running.jobId!)).toEqual({ kind: 'unavailable' });
    expect(jobs.release('p', 'r2', running.jobId!)).toEqual({ kind: 'unavailable' });
    expect(jobs.status('p', 'r1', running.jobId!)).toMatchObject({ kind: 'ready' });
    expect(jobs.release('p', 'r1', running.jobId!)).toEqual({ kind: 'released' });
    expect(jobs.status('p', 'r1', running.jobId!)).toEqual({ kind: 'unavailable' });
    for (let i = 0; i < 12; i++) {
      const job = jobs.start('p', 'r1', async () => new Uint8Array([i]));
      expect(job.kind).toBe('started');
      await new Promise((resolve) => setImmediate(resolve));
      expect(jobs.release('p', 'r1', job.jobId!)).toEqual({ kind: 'released' });
    }
  });

  it('keeps cancelled work in capacity until it settles and isolates concurrent jobs', async () => {
    const jobs = new FolderProxyJobs(2, 2);
    let finish!: (data: Uint8Array) => void;
    const first = jobs.start(
      'p',
      'r1',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const second = jobs.start('q', 'r2', async () => new Uint8Array([2]));
    await new Promise((resolve) => setImmediate(resolve));
    expect(jobs.cancel('p', 'r1', first.jobId!)).toEqual({ kind: 'cancelled' });
    expect(jobs.release('p', 'r1', first.jobId!)).toEqual({ kind: 'running' });
    expect(jobs.release('p', 'r1', second.jobId!)).toEqual({ kind: 'unavailable' });
    expect(jobs.release('q', 'r2', second.jobId!)).toEqual({ kind: 'released' });
    finish(new Uint8Array([1]));
    await new Promise((resolve) => setImmediate(resolve));
    expect(jobs.status('p', 'r1', first.jobId!)).toEqual({ kind: 'cancelled' });
    expect(jobs.release('p', 'r1', first.jobId!)).toEqual({ kind: 'released' });
  });

  it('disposes delayed work only after it settles and releases capacity', async () => {
    const jobs = new FolderProxyJobs(1, 1);
    let finish!: (value: Uint8Array) => void;
    const job = jobs.start(
      'p',
      'r1',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const disposal = jobs.dispose('p', 'r1', job.jobId!);
    expect(jobs.status('p', 'r1', job.jobId!)).toEqual({ kind: 'cancelled' });
    expect(jobs.capacity()).toBe('full');
    finish(new Uint8Array([1]));
    expect(await disposal).toEqual({ kind: 'released' });
    expect(jobs.status('p', 'r1', job.jobId!)).toEqual({ kind: 'unavailable' });
    expect(jobs.capacity()).toBeUndefined();
  });

  it('discards late completion after cancellation', async () => {
    const jobs = new FolderProxyJobs(2, 8);
    let complete!: (value: Uint8Array) => void;
    const job = jobs.start(
      'p',
      'r1',
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    jobs.cancel('p', 'r1', job.jobId!);
    complete(new Uint8Array([1]));
    await jobs.drainProject('p');
    expect(jobs.status('p', 'r1', job.jobId!)).toEqual({ kind: 'cancelled' });
  });
});

it('terminates a real long-running encoder child when aborted', async () => {
  let child: ReturnType<typeof spawn> | undefined;
  const launch = ((_command: unknown, _args: unknown, options: any) => {
    child = spawn(
      process.execPath,
      ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'],
      options,
    );
    return child;
  }) as typeof spawn;
  const controller = new AbortController();
  const running = generateFolderProxy(new Uint8Array([1]), 60, controller.signal, launch);
  expect(child?.pid).toBeDefined();
  controller.abort();
  await expect(running).rejects.toThrow('Proxy generation failed');
  expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
});
