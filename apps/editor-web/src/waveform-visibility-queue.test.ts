import { it, expect, vi } from 'vitest';
import { WaveformPendingScheduler } from './waveform-pending-scheduler.js';
it('removes an offscreen queued consumer before any decoder slot opens', async () => {
  const scheduler = new WaveformPendingScheduler<number>();
  let unblock!: (v: number) => void;
  const hold = new Promise<number>((r) => (unblock = r));
  const queued = vi.fn(async () => 9),
    paint = vi.fn();
  scheduler.acquire('one', 'root', true, () => hold, vi.fn(), vi.fn());
  scheduler.acquire('two', 'root', true, () => hold, vi.fn(), vi.fn());
  const release = scheduler.acquire('three', 'root', true, queued, paint, vi.fn());
  release();
  unblock(1);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(queued).not.toHaveBeenCalled();
  expect(paint).not.toHaveBeenCalled();
  scheduler.dispose();
});
