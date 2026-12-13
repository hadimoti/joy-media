import { describe, expect, it, vi } from 'vitest';
import { createSignInAttempts, type SignInAttemptContext } from './sign-in-attempts.js';

/**
 * T-J03: one sign-in attempt per provider at a time. Fake runs only: no sign-in, no provider.
 */

/** A run the test finishes by hand, so the order of events is visible. */
function manualRun<T>() {
  let finish: (value: T) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  let context: SignInAttemptContext | undefined;
  const run = (ctx: SignInAttemptContext): Promise<T> => {
    context = ctx;
    return new Promise<T>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
  };
  return {
    run,
    finish: (value: T) => finish(value),
    fail: (error: Error) => fail(error),
    context: () => context,
  };
}

const WAIT_MS = 3 * 60_000;

it('copies only the active ChatGPT browser attempt and retires it before exchange', async () => {
  let now = 0;
  const registry = createSignInAttempts({
    now: () => now,
    waitMs: WAIT_MS,
    openExternal: () => {},
  });
  let writes = 0;
  const copy = () =>
    registry.copyChatGptLink((value) => {
      if (value === 'synthetic-marker') writes++;
    });
  expect(copy()).toBe(false);
  const other = manualRun<void>();
  const otherRun = registry.start('xai', other.run);
  other.context()?.setAuthorizationUrl('different-marker');
  expect(copy()).toBe(false);
  const pending = manualRun<void>();
  const run = registry.start('chatgpt', pending.run);
  expect(copy()).toBe(false);
  pending.context()?.setAuthorizationUrl('synthetic-marker');
  expect(copy()).toBe(true);
  expect(
    registry.copyChatGptLink(() => {
      throw Error('synthetic failure');
    }),
  ).toBe(false);
  pending.context()?.clearAuthorizationUrl();
  expect(copy()).toBe(false);
  pending.finish();
  other.finish();
  await Promise.all([run, otherRun]);
  expect(copy()).toBe(false);
  const expired = manualRun<void>();
  const last = registry.start('chatgpt', expired.run);
  expired.context()?.setAuthorizationUrl('synthetic-marker');
  now = WAIT_MS;
  expect(copy()).toBe(false);
  expired.finish();
  await last;
  expect(writes).toBe(1);
});

it('withdraws the link on replacement, cancellation, commit, and timeout', async () => {
  vi.useFakeTimers();
  try {
    const registry = createSignInAttempts({
      now: () => 0,
      waitMs: WAIT_MS,
      openExternal: () => {},
    });
    const copy = () => registry.copyChatGptLink(() => {});
    const prior = manualRun<void>(),
      next = manualRun<void>();
    const old = registry.start('chatgpt', prior.run).catch(() => undefined);
    prior.context()?.setAuthorizationUrl('synthetic-marker');
    const current = registry.start('chatgpt', next.run).catch(() => undefined);
    expect(copy()).toBe(false);
    prior.finish();
    await old;
    next.context()?.setAuthorizationUrl('synthetic-marker');
    expect(copy()).toBe(true);
    registry.cancel('chatgpt');
    expect(copy()).toBe(false);
    next.finish();
    await current;
    const saving = manualRun<void>();
    const saved = registry.start('chatgpt', saving.run);
    saving.context()?.setAuthorizationUrl('synthetic-marker');
    saving.context()?.markCommitted();
    expect(copy()).toBe(false);
    saving.finish();
    await saved;
    const pending = manualRun<void>();
    const final = registry.start('chatgpt', pending.run);
    pending.context()?.setAuthorizationUrl('synthetic-marker');
    vi.advanceTimersByTime(WAIT_MS);
    expect(registry.running('chatgpt')?.pageOpen).toBe(false);
    expect(copy()).toBe(false);
    pending.finish();
    await final;
  } finally {
    vi.useRealTimers();
  }
});

function registry(openExternal = vi.fn()) {
  let clock = 1_000;
  const attempts = createSignInAttempts({
    now: () => clock,
    waitMs: WAIT_MS,
    openExternal,
  });
  return { attempts, openExternal, advance: (ms: number) => (clock += ms) };
}

describe('one sign-in attempt per provider (T-J03)', () => {
  it('a second start cancels the first and runs only after the first has finished', async () => {
    const { attempts } = registry();
    const order: string[] = [];

    const first = manualRun<string>();
    const firstDone = attempts.start('chatgpt', async (ctx) => {
      order.push('first started');
      return first.run(ctx).finally(() => order.push('first finished'));
    });
    await vi.waitFor(() => expect(first.context()).toBeDefined());

    const second = manualRun<string>();
    const secondDone = attempts.start('chatgpt', async (ctx) => {
      order.push('second started');
      return second.run(ctx);
    });

    // The first attempt is cancelled: its signal is aborted. A real run finishes once its listener has
    // closed; here the test finishes it, and the second attempt must not have started before that.
    expect(first.context()?.signal.aborted).toBe(true);
    expect(order).toEqual(['first started']);
    first.fail(new Error('CANCELLED'));
    await expect(firstDone).rejects.toThrow('CANCELLED');
    await vi.waitFor(() => expect(second.context()).toBeDefined());
    expect(order).toEqual(['first started', 'first finished', 'second started']);
    expect(second.context()?.signal.aborted).toBe(false);

    second.finish('ok');
    await expect(secondDone).resolves.toBe('ok');
  });

  it('only the latest replacement runs when several starts wait for the same attempt', async () => {
    const { attempts } = registry();
    const first = manualRun<string>();
    const firstDone = attempts.start('chatgpt', first.run);
    await vi.waitFor(() => expect(first.context()).toBeDefined());

    const secondRun = vi.fn(async () => 'stale');
    const secondDone = attempts.start('chatgpt', secondRun);
    const latestRun = vi.fn(async () => 'latest');
    const latestDone = attempts.start('chatgpt', latestRun);

    first.fail(new Error('CANCELLED'));
    await expect(firstDone).rejects.toThrow('CANCELLED');
    const [secondResult, latestResult] = await Promise.allSettled([secondDone, latestDone]);

    expect(secondResult).toMatchObject({ status: 'rejected', reason: { code: 'CANCELLED' } });
    expect(secondRun).not.toHaveBeenCalled();
    expect(latestResult).toEqual({ status: 'fulfilled', value: 'latest' });
    expect(latestRun).toHaveBeenCalledTimes(1);
  });

  it('cancels the pending replacement while it waits for the old attempt to finish', async () => {
    const { attempts } = registry();
    const first = manualRun<void>();
    const firstDone = attempts.start('chatgpt', first.run);
    await vi.waitFor(() => expect(first.context()).toBeDefined());
    const replacement = vi.fn(async () => 'must not run');
    const replacementDone = attempts.start('chatgpt', replacement);

    expect(attempts.cancel('chatgpt')).toBe(true);
    first.fail(new Error('CANCELLED'));
    await expect(firstDone).rejects.toThrow('CANCELLED');
    await expect(replacementDone).rejects.toMatchObject({
      code: 'CANCELLED',
      message: 'The sign-in was cancelled.',
    });
    expect(replacement).not.toHaveBeenCalled();
  });

  it('the cancelled attempt is no longer the running one when the second starts', async () => {
    const { attempts } = registry();
    const first = manualRun<void>();
    const firstDone = attempts.start('chatgpt', first.run);
    await vi.waitFor(() => expect(attempts.running('chatgpt')).toBeDefined());

    const second = manualRun<void>();
    const secondDone = attempts.start('chatgpt', second.run);
    first.finish(undefined);
    await expect(firstDone).rejects.toMatchObject({
      code: 'CANCELLED',
      message: 'The sign-in was superseded by a newer attempt.',
    });
    await vi.waitFor(() => expect(second.context()).toBeDefined());
    expect(attempts.running('chatgpt')).toBeDefined();
    second.finish(undefined);
    await secondDone;
    expect(attempts.running('chatgpt')).toBeUndefined();
  });

  it('cancel aborts the running attempt and returns false when nothing runs', async () => {
    const { attempts } = registry();
    expect(attempts.cancel('chatgpt')).toBe(false);

    const run = manualRun<void>();
    const done = attempts.start('chatgpt', run.run);
    await vi.waitFor(() => expect(run.context()).toBeDefined());

    expect(attempts.cancel('chatgpt')).toBe(true);
    expect(run.context()?.signal.aborted).toBe(true);
    run.fail(new Error('CANCELLED'));
    await expect(done).rejects.toThrow('CANCELLED');
    expect(attempts.running('chatgpt')).toBeUndefined();
  });

  it('a failed attempt frees the slot at once, so the next start does not wait for anything', async () => {
    const { attempts } = registry();
    const failing = manualRun<void>();
    const failed = attempts.start('kimi', failing.run);
    await vi.waitFor(() => expect(failing.context()).toBeDefined());
    failing.fail(new Error('network'));
    await expect(failed).rejects.toThrow('network');

    const next = manualRun<void>();
    const nextDone = attempts.start('kimi', next.run);
    await vi.waitFor(() => expect(next.context()).toBeDefined());
    expect(next.context()?.signal.aborted).toBe(false);
    next.finish(undefined);
    await nextDone;
  });

  it('attempts for different providers do not cancel each other', async () => {
    const { attempts } = registry();
    const chatgpt = manualRun<void>();
    const kimi = manualRun<void>();
    const chatgptDone = attempts.start('chatgpt', chatgpt.run);
    const kimiDone = attempts.start('kimi', kimi.run);
    await vi.waitFor(() => {
      expect(chatgpt.context()).toBeDefined();
      expect(kimi.context()).toBeDefined();
    });
    expect(chatgpt.context()?.signal.aborted).toBe(false);
    expect(kimi.context()?.signal.aborted).toBe(false);
    chatgpt.finish(undefined);
    kimi.finish(undefined);
    await Promise.all([chatgptDone, kimiDone]);
  });
});

describe('the wait for the browser and the sign-in page (T-J03)', () => {
  it('reports when the wait began and when it ends, the same length as the callback timeout', async () => {
    const { attempts, advance } = registry();
    const run = manualRun<void>();
    const done = attempts.start('chatgpt', run.run);
    await vi.waitFor(() => expect(run.context()).toBeDefined());
    advance(20_000);

    const running = attempts.running('chatgpt');
    expect(running?.startedAt).toBe(1_000);
    expect(running?.waitEndsAt).toBe(1_000 + WAIT_MS);
    expect(running?.pageOpen).toBe(false);

    run.finish(undefined);
    await done;
  });

  it('reopens the sign-in page of the running attempt, and only when there is one', async () => {
    const openExternal = vi.fn();
    const { attempts } = registry(openExternal);
    const run = manualRun<void>();
    const done = attempts.start('chatgpt', async (ctx) => {
      ctx.setAuthorizationUrl('https://auth.example.test/authorize?state=fake');
      return run.run(ctx);
    });
    await vi.waitFor(() => expect(attempts.running('chatgpt')?.pageOpen).toBe(true));

    await expect(attempts.reopen('chatgpt')).resolves.toBe(true);
    expect(openExternal).toHaveBeenCalledWith('https://auth.example.test/authorize?state=fake');

    run.finish(undefined);
    await done;
    await expect(attempts.reopen('chatgpt')).resolves.toBe(false);
  });

  it('reopen is false while the running attempt has no page yet', async () => {
    const openExternal = vi.fn();
    const { attempts } = registry(openExternal);
    const run = manualRun<void>();
    const done = attempts.start('chatgpt', run.run);
    await vi.waitFor(() => expect(run.context()).toBeDefined());
    await expect(attempts.reopen('chatgpt')).resolves.toBe(false);
    expect(openExternal).not.toHaveBeenCalled();
    run.finish(undefined);
    await done;
  });
});
