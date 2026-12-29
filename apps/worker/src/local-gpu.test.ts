import { describe, expect, it } from 'vitest';
import { runCancellableProcess } from './local-gpu.js';

describe('runCancellableProcess (R10-BUG-01)', () => {
  it('preserves exit status 124 on timeout and waits for child termination', async () => {
    const result = await runCancellableProcess(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      () => false,
      { timeoutMs: 150 },
    );
    expect(result.status).toBe(124);
    expect(result.stderr).toBe('process timeout');
  });

  it('returns status 130 when cancelled and terminates the child', async () => {
    let cancel = false;
    setTimeout(() => {
      cancel = true;
    }, 100);
    const result = await runCancellableProcess(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      () => cancel,
      { timeoutMs: 5_000 },
    );
    expect(result.status).toBe(130);
    expect(result.stderr).toBe('canceled');
  });

  it('escalates to SIGKILL when a child ignores SIGTERM', async () => {
    if (process.platform === 'win32') return;
    const result = await runCancellableProcess(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 10000);'],
      () => false,
      { timeoutMs: 150 },
    );
    expect(result.status).toBe(124);
  });
});
