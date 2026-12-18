import { it, expect, vi } from 'vitest';
import { WaveformPendingScheduler } from './waveform-pending-scheduler.js';
const tick = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
function deferred<T>() {
  let resolve!: (x: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
it('retiring a viewport during publication does not strand a new request for the same key', async () => {
  const queue = new WaveformPendingScheduler<number>();
  const next = vi.fn(),
    retired = vi.fn();
  queue.acquire(
    'key',
    'first',
    true,
    async () => 1,
    () => {
      queue.acquire('key', 'next', true, async () => 2, next, vi.fn());
      queue.releaseScope('old');
    },
    vi.fn(),
  );
  queue.acquire('key', 'old', true, async () => 1, retired, vi.fn());
  await tick();
  await tick();
  expect(next).toHaveBeenCalledWith(2);
  expect(retired).not.toHaveBeenCalled();
});

it('coalesces independent consumers and only aborts after last release', async () => {
  const s = new WaveformPendingScheduler<number>();
  const d = deferred<number>();
  const load = vi.fn(() => d.promise),
    a = vi.fn(),
    b = vi.fn();
  const release = s.acquire('hash:v1', 'project-a', true, load, a, vi.fn());
  s.acquire('hash:v1', 'project-b', true, load, b, vi.fn());
  await tick();
  release();
  d.resolve(7);
  await tick();
  expect(load).toHaveBeenCalledOnce();
  expect(a).not.toHaveBeenCalled();
  expect(b).toHaveBeenCalledWith(7);
});
it('runs visible work ahead of queued background with two slots', async () => {
  const s = new WaveformPendingScheduler<number>();
  const first = deferred<number>(),
    second = deferred<number>();
  const order: string[] = [];
  const load = (name: string, p: Promise<number>) => () => {
    order.push(name);
    return p;
  };
  s.acquire('a', 's', false, load('a', first.promise), vi.fn(), vi.fn());
  s.acquire('b', 's', false, load('b', second.promise), vi.fn(), vi.fn());
  s.acquire('c', 's', false, load('background', Promise.resolve(1)), vi.fn(), vi.fn());
  s.acquire('d', 's', true, load('visible', Promise.resolve(1)), vi.fn(), vi.fn());
  await tick();
  first.resolve(1);
  await tick();
  expect(order.slice(0, 3)).toEqual(['a', 'b', 'visible']);
  second.resolve(1);
  await tick();
  s.dispose();
});
it('disposes late results and never publishes to a retired generation or scope', async () => {
  const orphan = vi.fn();
  const s = new WaveformPendingScheduler<number>(2, 10, orphan);
  const old = deferred<number>(),
    fresh = deferred<number>();
  const paintOld = vi.fn(),
    paintNew = vi.fn();
  let oldSignal: AbortSignal | undefined;
  s.acquire(
    'hash:g1',
    'old-project',
    true,
    (signal) => {
      oldSignal = signal;
      return old.promise;
    },
    paintOld,
    vi.fn(),
  );
  await tick();
  s.releaseScope('old-project');
  expect(oldSignal?.aborted).toBe(true);
  s.acquire('hash:g2', 'new-project', true, () => fresh.promise, paintNew, vi.fn());
  old.resolve(1);
  fresh.resolve(2);
  await tick();
  expect(paintOld).not.toHaveBeenCalled();
  expect(paintNew).toHaveBeenCalledWith(2);
  expect(orphan).toHaveBeenCalledWith(1);
  s.dispose();
});
