import { afterEach, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('./desktop-client.js', () => ({ requestDesktopWaveformPeaks: api.request }));
import { requestWaveformWithRetry } from './waveform-retry.js';
const source = { kind: 'project', projectId: 'p', projectAssetId: 'a', revision: 'r' } as const;
afterEach(() => {
  vi.useRealTimers();
  api.request.mockReset();
});
it('recovers after three busy responses', async () => {
  vi.useFakeTimers();
  api.request
    .mockResolvedValueOnce({ kind: 'busy' })
    .mockResolvedValueOnce({ kind: 'busy' })
    .mockResolvedValueOnce({ kind: 'busy' })
    .mockResolvedValueOnce({ kind: 'ready' });
  const result = requestWaveformWithRetry(source, new AbortController().signal);
  await vi.runAllTimersAsync();
  expect(await result).toEqual({ kind: 'ready' });
  expect(api.request).toHaveBeenCalledTimes(4);
});
it('stops after the bounded attempts and does not retry other failures', async () => {
  vi.useFakeTimers();
  api.request.mockResolvedValue({ kind: 'busy' });
  const result = requestWaveformWithRetry(source, new AbortController().signal);
  await vi.runAllTimersAsync();
  expect(await result).toEqual({ kind: 'busy' });
  expect(api.request).toHaveBeenCalledTimes(4);
  api.request.mockReset().mockResolvedValue({ kind: 'stale' });
  expect(await requestWaveformWithRetry(source, new AbortController().signal)).toEqual({
    kind: 'stale',
  });
  expect(api.request).toHaveBeenCalledOnce();
});
it('cancels the delay and starts no further request', async () => {
  vi.useFakeTimers();
  api.request.mockResolvedValue({ kind: 'busy' });
  const controller = new AbortController();
  const result = requestWaveformWithRetry(source, controller.signal);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await vi.runAllTimersAsync();
  expect(await result).toEqual({ kind: 'cancelled' });
  expect(api.request).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it('shares retries and cancels only after the final owner releases', async () => {
  vi.useFakeTimers();
  api.request.mockResolvedValue({ kind: 'busy' });
  const { WaveformPendingScheduler } = await import('./waveform-pending-scheduler.js');
  const scheduler = new WaveformPendingScheduler<{ kind: string }>();
  const publish = vi.fn();
  const load = (signal: AbortSignal) => requestWaveformWithRetry(source, signal);
  const a = scheduler.acquire('same', 'a', true, load, publish, vi.fn());
  const b = scheduler.acquire('same', 'b', true, load, publish, vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  expect(api.request).toHaveBeenCalledOnce();
  a();
  await vi.advanceTimersByTimeAsync(150);
  expect(api.request).toHaveBeenCalledTimes(2);
  b();
  await vi.runAllTimersAsync();
  expect(api.request).toHaveBeenCalledTimes(2);
  expect(publish).not.toHaveBeenCalled();
  scheduler.dispose();
});
