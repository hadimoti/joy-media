function isolateCallback(callback: () => void): void {
  try {
    callback();
  } catch {
    // One disposed view must not prevent sibling delivery or slot cleanup.
  }
}

/** A pending-only extraction scheduler. Keys must include verified source identity and generation. */
export class WaveformPendingScheduler<T> {
  #tasks = new Map<string, Task<T>>();
  #delivering = new Set<Task<T>>();
  #active = 0;
  #ordinal = 0;
  #closed = false;
  constructor(
    readonly limit = 2,
    readonly maxPending = 256,
    readonly disposeOrphan: (value: T) => void = () => {},
  ) {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      !Number.isSafeInteger(maxPending) ||
      maxPending < 1
    )
      throw new RangeError('Invalid waveform queue limit');
  }
  acquire(
    key: string,
    scope: string,
    visible: boolean,
    load: (signal: AbortSignal) => Promise<T>,
    publish: (result: T) => void,
    fail: (error: unknown) => void,
  ): () => void {
    if (this.#closed || !key || !scope) throw new Error('Invalid waveform consumer');
    let task = this.#tasks.get(key);
    if (!task) {
      if (this.#tasks.size >= this.maxPending) throw new Error('Waveform queue full');
      task = {
        key,
        load,
        controller: new AbortController(),
        consumers: new Set(),
        running: false,
        ordinal: this.#ordinal++,
      };
      this.#tasks.set(key, task);
    }
    const consumer: Consumer<T> = { scope, visible, publish, fail };
    task.consumers.add(consumer);
    this.#pump();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#release(task!, consumer);
    };
  }
  releaseScope(scope: string): void {
    for (const task of [...this.#tasks.values(), ...this.#delivering])
      for (const consumer of [...task.consumers])
        if (consumer.scope === scope) this.#release(task, consumer);
  }
  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const task of [...this.#tasks.values(), ...this.#delivering]) {
      task.consumers.clear();
      task.controller.abort();
    }
    this.#tasks.clear();
  }
  #release(task: Task<T>, consumer: Consumer<T>) {
    task.consumers.delete(consumer);
    if (task.consumers.size === 0) {
      if (this.#tasks.get(task.key) === task) this.#tasks.delete(task.key);
      task.controller.abort();
      this.#pump();
    }
  }
  #pump() {
    while (!this.#closed && this.#active < this.limit) {
      const task = [...this.#tasks.values()]
        .filter((t) => !t.running && t.consumers.size > 0)
        .sort(
          (a, b) =>
            Number([...b.consumers].some((c) => c.visible)) -
              Number([...a.consumers].some((c) => c.visible)) || a.ordinal - b.ordinal,
        )[0];
      if (!task) return;
      task.running = true;
      this.#active++;
      void Promise.resolve()
        .then(() => {
          task.controller.signal.throwIfAborted();
          return task.load(task.controller.signal);
        })
        .then(
          (value) => {
            if (
              task.controller.signal.aborted ||
              this.#tasks.get(task.key) !== task ||
              task.consumers.size === 0
            ) {
              isolateCallback(() => this.disposeOrphan(value));
              return;
            }
            // A callback may immediately request the same key for another viewport.
            this.#tasks.delete(task.key);
            this.#delivering.add(task);
            for (const consumer of [...task.consumers]) {
              if (task.consumers.has(consumer)) {
                try {
                  consumer.publish(value);
                } catch (error) {
                  isolateCallback(() => consumer.fail(error));
                }
              }
            }
          },
          (error) => {
            if (this.#tasks.get(task.key) === task) this.#tasks.delete(task.key);
            this.#delivering.add(task);
            if (!task.controller.signal.aborted)
              for (const consumer of [...task.consumers]) {
                if (task.consumers.has(consumer)) {
                  isolateCallback(() => consumer.fail(error));
                }
              }
          },
        )
        .finally(() => {
          this.#delivering.delete(task);
          task.consumers.clear();
          this.#active--;
          this.#pump();
        });
    }
  }
}
interface Consumer<T> {
  readonly scope: string;
  readonly visible: boolean;
  readonly publish: (value: T) => void;
  readonly fail: (error: unknown) => void;
}
interface Task<T> {
  readonly key: string;
  readonly load: (signal: AbortSignal) => Promise<T>;
  readonly controller: AbortController;
  readonly consumers: Set<Consumer<T>>;
  readonly ordinal: number;
  running: boolean;
}
