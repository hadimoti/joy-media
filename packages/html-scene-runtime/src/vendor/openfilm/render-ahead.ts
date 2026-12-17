/*
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Adapted from OpenFilm commit da6c2f0 (`plugins/film/lib/render-ahead.mjs`).
 * In-order work scheduler and prefix barrier for parallel render-ahead batches.
 */

interface Completion {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
}

function completion(): Completion {
  let resolve: () => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

interface Batch {
  readonly files: string[];
  readonly done: Completion;
  readonly prefix: Promise<void>;
}

export interface RenderAheadHandle {
  file(file: string): Promise<void> | undefined;
  at(time: number): Promise<void> | undefined;
  close(): Promise<void>;
}

/**
 * Prepare items in order of first use, in batches (default size 2).
 * `file(key)` promotes an out-of-order item to the front of the queue; `at(time)` awaits the
 * sequential prefix through `time`.
 */
export function prepareInOrder(
  firstUse: ReadonlyMap<string, number>,
  prepare: (files: string[], signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
  batchSize = 2,
): RenderAheadHandle {
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const order = [...firstUse].sort((a, b) => a[1] - b[1]);
  const waiting = new Map<string, Batch>();
  const queue: Batch[] = [];
  const step = Math.max(1, Math.trunc(batchSize));
  let prefix: Promise<void> = Promise.resolve();

  for (let i = 0; i < order.length; i += step) {
    const files = order.slice(i, i + step).map(([file]) => file);
    const done = completion();
    prefix = Promise.all([prefix, done.promise]).then(() => {});
    // A failure is delivered to the affected chunk, which may not have been scheduled yet.
    prefix.catch(() => {});
    const batch: Batch = { files, done, prefix };
    queue.push(batch);
    for (const file of files) waiting.set(file, batch);
  }

  const run = async (): Promise<void> => {
    while (queue.length) {
      const batch = queue.shift();
      if (!batch) return;
      try {
        active.throwIfAborted();
        await prepare(batch.files, active);
        batch.done.resolve();
      } catch (error) {
        batch.done.reject(error);
        for (const pending of queue.splice(0)) pending.done.reject(error);
        return;
      }
    }
  };
  const work = run();

  return {
    file(file: string): Promise<void> | undefined {
      const batch = waiting.get(file);
      if (!batch) return undefined;
      const i = queue.indexOf(batch);
      if (i > 0) queue.unshift(...queue.splice(i, 1));
      return batch.done.promise;
    },
    at(time: number): Promise<void> | undefined {
      let lo = 0;
      let hi = order.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (order[mid]![1] <= time) lo = mid + 1;
        else hi = mid;
      }
      return lo ? waiting.get(order[lo - 1]![0])?.prefix : undefined;
    },
    async close(): Promise<void> {
      stop.abort();
      await work;
    },
  };
}
