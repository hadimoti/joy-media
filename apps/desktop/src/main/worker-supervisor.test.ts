import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createWorkerSupervisor } from './worker-supervisor.js';
import type { SupervisedChild } from './worker-supervisor.js';

function fakeChild(): {
  child: SupervisedChild;
  triggerExit: () => void;
  kill: ReturnType<typeof vi.fn>;
} {
  let exitListener: (() => void) | undefined;
  const kill = vi.fn();
  return {
    child: {
      once: (event, listener) => {
        if (event === 'exit') {
          exitListener = () =>
            (listener as (code: number | null, signal: string | null) => void)(1, null);
        }
      },
      kill: (signal?: NodeJS.Signals) => {
        kill(signal);
        return true;
      },
    },
    triggerExit: () => exitListener?.(),
    kill,
  };
}

describe('createWorkerSupervisor', () => {
  it('does not start another worker when a live worker reports an error', () => {
    const child = Object.assign(new EventEmitter(), { pid: 123 }) as EventEmitter & SupervisedChild;
    child.kill = () => true;
    const spawn = vi.fn(() => child);
    const supervisor = createWorkerSupervisor({ spawn, command: 'node' });
    supervisor.start();
    child.emit('error', new Error('operation failed'));
    supervisor.start();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('immediately tries a forced stop if the worker refuses SIGTERM', () => {
    const child = Object.assign(new EventEmitter(), { pid: 123 }) as EventEmitter & SupervisedChild;
    const kill = vi.fn((_signal?: NodeJS.Signals) => false);
    child.kill = kill;
    const supervisor = createWorkerSupervisor({ spawn: () => child, command: 'node' });
    supervisor.start();
    supervisor.stop();
    expect(kill.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL']);
    child.emit('exit', null, 'SIGKILL');
  });

  it('tries a forced stop and waits if SIGTERM throws', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 123 }) as EventEmitter & SupervisedChild;
    const kill = vi.fn((signal?: NodeJS.Signals) => {
      if (signal === 'SIGTERM') throw new Error('signal failed');
      return true;
    });
    child.kill = kill;
    const supervisor = createWorkerSupervisor({ spawn: () => child, command: 'node' });
    supervisor.start();
    const stopping = supervisor.stopAndWait();
    expect(kill.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL']);
    child.emit('exit', null, 'SIGKILL');
    await expect(stopping).resolves.toBeUndefined();
  });

  it('finishes shutdown when the worker fails before it starts', async () => {
    const child = new EventEmitter() as EventEmitter & SupervisedChild;
    child.kill = () => false;
    const supervisor = createWorkerSupervisor({ spawn: () => child, command: 'node' });
    supervisor.start();
    const stopping = supervisor.stopAndWait();
    child.emit('error', new Error('spawn ENOENT'));
    await expect(stopping).resolves.toBeUndefined();
  });

  it('forces termination and waits for exit if stopping a live worker errors', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 123 }) as EventEmitter & SupervisedChild;
    const kill = vi.fn((_signal?: NodeJS.Signals) => true);
    child.kill = kill;
    const supervisor = createWorkerSupervisor({ spawn: () => child, command: 'node' });
    supervisor.start();
    const stopping = supervisor.stopAndWait();
    child.emit('error', new Error('kill failed'));
    expect(kill.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(supervisor.status().connection).toBe('stopping');
    child.emit('exit', null, 'SIGKILL');
    await expect(stopping).resolves.toBeUndefined();
  });

  it('reports an error if the worker never exits after the stop request', async () => {
    vi.useFakeTimers();
    try {
      const child = new EventEmitter() as EventEmitter & SupervisedChild;
      child.kill = () => true;
      const supervisor = createWorkerSupervisor({ spawn: () => child, command: 'node' });
      supervisor.start();
      const result = supervisor.stopAndWait(100).then(
        () => 'stopped',
        () => 'failed',
      );
      await vi.advanceTimersByTimeAsync(5100);
      expect(await result).toBe('failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('cannot start a new worker after shutdown has begun', async () => {
    const child = new EventEmitter() as EventEmitter & SupervisedChild;
    child.kill = () => true;
    let starts = 0;
    const supervisor = createWorkerSupervisor({
      spawn: () => {
        starts += 1;
        return child;
      },
      command: 'node',
    });
    supervisor.start();
    const stopping = supervisor.stopAndWait();
    child.emit('exit', 0, null);
    await stopping;
    supervisor.start();
    expect(starts).toBe(1);
  });

  it('waits for the worker to exit before completing a restart shutdown', async () => {
    const child = new EventEmitter() as EventEmitter & SupervisedChild;
    child.kill = () => true;
    const supervisor = createWorkerSupervisor({ spawn: () => child, command: 'node' });
    supervisor.start();
    let stopped = false;
    const stopping = supervisor.stopAndWait().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    child.emit('exit', 0, null);
    await stopping;
    expect(stopped).toBe(true);
    expect(supervisor.status().connection).toBe('offline');
  });

  it('reports online with a workerId once spawned', () => {
    const { child } = fakeChild();
    const supervisor = createWorkerSupervisor({
      spawn: () => child,
      command: 'node',
      workerId: () => 'w-1',
    });
    supervisor.start();
    expect(supervisor.status()).toMatchObject({ connection: 'online', workerId: 'w-1' });
  });

  it('binds each spawned process to a distinct run nonce passed to its environment', () => {
    const nonces = ['run-1', 'run-2'];
    const envNonces: string[] = [];
    let spawnCount = 0;
    let exit: ((code: number | null, signal: string | null) => void) | undefined;
    const supervisor = createWorkerSupervisor({
      spawn: () => {
        spawnCount += 1;
        return {
          once: (event, listener) => {
            if (event === 'exit') exit = listener as typeof exit;
          },
          kill: () => true,
        };
      },
      command: 'node',
      runNonce: () => nonces[spawnCount] ?? 'unexpected',
      env: (runNonce) => {
        envNonces.push(runNonce);
        return {};
      },
      maxRestarts: 1,
      scheduleRestart: (run) => run(),
    });

    supervisor.start();
    expect(supervisor.currentRunNonce()).toBe('run-1');
    exit?.(1, null);
    expect(supervisor.currentRunNonce()).toBe('run-2');
    expect(envNonces).toEqual(['run-1', 'run-2']);
    expect(supervisor.status()).not.toHaveProperty('runNonce');
  });

  it('does not spawn a second child while one is already running', () => {
    const spawn = vi.fn(() => fakeChild().child);
    const supervisor = createWorkerSupervisor({ spawn, command: 'node' });
    supervisor.start();
    supervisor.start();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('restarts on an unexpected exit up to maxRestarts, then degrades', () => {
    let spawnCount = 0;
    let currentTrigger: (() => void) | undefined;
    const pendingRestarts: Array<() => void> = [];
    const supervisor = createWorkerSupervisor({
      spawn: () => {
        spawnCount += 1;
        const { child, triggerExit } = fakeChild();
        currentTrigger = triggerExit;
        return child;
      },
      command: 'node',
      maxRestarts: 2,
      scheduleRestart: (run) => pendingRestarts.push(run),
    });

    supervisor.start();
    expect(spawnCount).toBe(1);

    currentTrigger?.(); // crash #1: restarts 0 -> 1, scheduled
    expect(supervisor.status().connection).toBe('starting');
    pendingRestarts.shift()?.();
    expect(spawnCount).toBe(2);

    currentTrigger?.(); // crash #2: restarts 1 -> 2, scheduled
    pendingRestarts.shift()?.();
    expect(spawnCount).toBe(3);

    currentTrigger?.(); // crash #3: restarts already at maxRestarts -> degrade, no more spawns
    expect(supervisor.status().connection).toBe('degraded');
    expect(pendingRestarts).toHaveLength(0);
    expect(spawnCount).toBe(3);
  });

  it('marks the worker offline after an intentional stop', () => {
    const { child, triggerExit, kill } = fakeChild();
    const supervisor = createWorkerSupervisor({ spawn: () => child, command: 'node' });
    supervisor.start();
    supervisor.stop();
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    triggerExit();
    expect(supervisor.status().connection).toBe('offline');
  });

  it('reports offline immediately if stop is called before start', () => {
    const supervisor = createWorkerSupervisor({ spawn: () => fakeChild().child, command: 'node' });
    supervisor.stop();
    expect(supervisor.status().connection).toBe('offline');
  });

  it('keeps the crash reason, and a manual retry starts a new attempt budget', () => {
    const exits: Array<(code: number | null, signal: string | null) => void> = [];
    let spawnCount = 0;
    const pendingRestarts: Array<() => void> = [];
    const supervisor = createWorkerSupervisor({
      spawn: () => {
        spawnCount += 1;
        return {
          once: (event, listener) => {
            if (event === 'exit')
              exits.push(listener as (code: number | null, signal: string | null) => void);
          },
          kill: () => true,
        };
      },
      command: 'node',
      maxRestarts: 1,
      scheduleRestart: (run) => pendingRestarts.push(run),
    });

    supervisor.start();
    exits[0]?.(1, null); // automatic attempt 1 is scheduled
    pendingRestarts.shift()?.();
    exits[1]?.(137, null); // no attempts left: degraded, and the reason is kept
    expect(supervisor.status()).toMatchObject({
      connection: 'degraded',
      lastError: 'Local service exited with code 137',
    });
    expect(pendingRestarts).toHaveLength(0);

    supervisor.start(); // the owner's manual retry
    expect(spawnCount).toBe(3);
    expect(supervisor.status().connection).toBe('online');
    expect(supervisor.status().lastError).toBeUndefined();
  });

  it('waits twice as long before each automatic attempt', () => {
    const delays: number[] = [];
    let currentExit: ((code: number | null, signal: string | null) => void) | undefined;
    const supervisor = createWorkerSupervisor({
      spawn: () => ({
        once: (event, listener) => {
          if (event === 'exit')
            currentExit = listener as (code: number | null, signal: string | null) => void;
        },
        kill: () => true,
      }),
      command: 'node',
      maxRestarts: 3,
      restartDelayMs: 1000,
      scheduleRestart: (run, delayMs) => {
        delays.push(delayMs);
        run();
      },
    });

    supervisor.start();
    currentExit?.(1, null);
    currentExit?.(1, null);
    currentExit?.(1, null);
    expect(delays).toEqual([1000, 2000, 4000]);
    expect(supervisor.status().connection).toBe('online');
  });

  it('lets a long healthy run start a new attempt budget', () => {
    let clock = Date.parse('2026-10-29T00:00:00.000Z');
    const exits: Array<(code: number | null, signal: string | null) => void> = [];
    const pendingRestarts: Array<() => void> = [];
    const supervisor = createWorkerSupervisor({
      spawn: () => ({
        once: (event, listener) => {
          if (event === 'exit')
            exits.push(listener as (code: number | null, signal: string | null) => void);
        },
        kill: () => true,
      }),
      command: 'node',
      maxRestarts: 1,
      stableRunMs: 60_000,
      now: () => new Date(clock).toISOString(),
      scheduleRestart: (run) => pendingRestarts.push(run),
    });

    supervisor.start();
    clock += 1_000;
    exits[0]?.(1, null); // a quick crash uses the only automatic attempt
    pendingRestarts.shift()?.();
    clock += 300_000; // the second run was healthy for five minutes
    exits[1]?.(1, null);
    expect(supervisor.status().connection).toBe('starting');
    expect(pendingRestarts).toHaveLength(1);
  });

  describe('card defaults with fake timers (T-F24)', () => {
    // Crash the child most recently spawned, with exit code 1.
    function harness() {
      const exits: Array<(code: number | null, signal: string | null) => void> = [];
      const supervisor = createWorkerSupervisor({
        spawn: () => ({
          once: (event, listener) => {
            if (event === 'exit')
              exits.push(listener as (code: number | null, signal: string | null) => void);
          },
          kill: () => true,
        }),
        command: 'node',
        now: () => new Date(Date.now()).toISOString(),
      });
      const crash = () => exits[exits.length - 1]?.(1, null);
      return { supervisor, exits, crash };
    }

    it('three crashes stop the Local service: two restarts, then the third crash is final', () => {
      vi.useFakeTimers();
      try {
        const { supervisor, exits, crash } = harness();
        supervisor.start();
        crash(); // quick crash 1: restart after 1 s
        vi.advanceTimersByTime(1_000);
        crash(); // quick crash 2: restart after 2 s
        vi.advanceTimersByTime(2_000);
        expect(exits).toHaveLength(3);
        crash(); // quick crash 3: no restart
        vi.advanceTimersByTime(60_000);
        expect(exits).toHaveLength(3);
        expect(supervisor.status()).toMatchObject({
          connection: 'degraded',
          lastError: 'Local service exited with code 1',
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('ten minutes of stable running starts the crash budget again', () => {
      vi.useFakeTimers();
      try {
        const { supervisor, exits, crash } = harness();
        supervisor.start();
        crash(); // quick crash 1
        vi.advanceTimersByTime(1_000);
        vi.advanceTimersByTime(600_000); // the second run was healthy for ten minutes
        crash(); // crash 2 after a stable run: the budget starts again
        expect(supervisor.status().connection).toBe('starting');
        vi.advanceTimersByTime(1_000);
        crash(); // quick crash 3: a restart is still allowed
        expect(supervisor.status().connection).toBe('starting');
        vi.advanceTimersByTime(2_000);
        crash(); // quick crash 4: the budget is spent
        expect(supervisor.status().connection).toBe('degraded');
        expect(exits).toHaveLength(4);
      } finally {
        vi.useRealTimers();
      }
    });

    it('nine minutes fifty-nine seconds is not stable: the crash counts', () => {
      vi.useFakeTimers();
      try {
        const { supervisor, crash } = harness();
        supervisor.start();
        crash(); // quick crash 1
        vi.advanceTimersByTime(1_000);
        vi.advanceTimersByTime(599_000);
        crash(); // crash 2 after 9 min 59 s: no reset, one restart left
        expect(supervisor.status().connection).toBe('starting');
        vi.advanceTimersByTime(2_000);
        crash(); // quick crash 3: the budget is spent
        expect(supervisor.status().connection).toBe('degraded');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('does not start a second child when a retry arrives during an automatic restart delay', () => {
    const exits: Array<(code: number | null, signal: string | null) => void> = [];
    let spawnCount = 0;
    const pendingRestarts: Array<() => void> = [];
    const supervisor = createWorkerSupervisor({
      spawn: () => {
        spawnCount += 1;
        return {
          once: (event, listener) => {
            if (event === 'exit')
              exits.push(listener as (code: number | null, signal: string | null) => void);
          },
          kill: () => true,
        };
      },
      command: 'node',
      maxRestarts: 1,
      scheduleRestart: (run) => pendingRestarts.push(run),
    });

    supervisor.start();
    exits[0]?.(1, null); // crash: the automatic restart waits for its delay
    supervisor.start(); // the owner's retry arrives first
    expect(spawnCount).toBe(1);
    pendingRestarts.shift()?.();
    expect(spawnCount).toBe(2);
    expect(supervisor.status().connection).toBe('online');
  });

  it('cancels an automatic restart that is still waiting when the owner stops the Worker', () => {
    const exits: Array<(code: number | null, signal: string | null) => void> = [];
    let spawnCount = 0;
    const pendingRestarts: Array<() => void> = [];
    const supervisor = createWorkerSupervisor({
      spawn: () => {
        spawnCount += 1;
        return {
          once: (event, listener) => {
            if (event === 'exit')
              exits.push(listener as (code: number | null, signal: string | null) => void);
          },
          kill: () => true,
        };
      },
      command: 'node',
      maxRestarts: 1,
      scheduleRestart: (run) => pendingRestarts.push(run),
    });

    supervisor.start();
    exits[0]?.(1, null); // crash: the automatic restart waits for its delay
    supervisor.stop(); // the app quits during that delay
    pendingRestarts.shift()?.(); // the timer still fires, and must start nothing
    expect(spawnCount).toBe(1);
    expect(supervisor.status().connection).toBe('offline');
  });

  it('starts the Worker again after a stop that cancelled a waiting restart', () => {
    const exits: Array<(code: number | null, signal: string | null) => void> = [];
    let spawnCount = 0;
    const pendingRestarts: Array<() => void> = [];
    const supervisor = createWorkerSupervisor({
      spawn: () => {
        spawnCount += 1;
        return {
          once: (event, listener) => {
            if (event === 'exit')
              exits.push(listener as (code: number | null, signal: string | null) => void);
          },
          kill: () => true,
        };
      },
      command: 'node',
      maxRestarts: 1,
      scheduleRestart: (run) => pendingRestarts.push(run),
    });

    supervisor.start();
    exits[0]?.(1, null);
    supervisor.stop();
    supervisor.start(); // the owner starts it again
    expect(spawnCount).toBe(2);
    pendingRestarts.shift()?.(); // the cancelled timer does nothing
    expect(spawnCount).toBe(2);
    expect(supervisor.status().connection).toBe('online');
  });

  it('counts an error and the exit that follows it as one crash', () => {
    const onError: Array<(error: Error) => void> = [];
    const onExit: Array<(code: number | null, signal: string | null) => void> = [];
    const pendingRestarts: Array<() => void> = [];
    const supervisor = createWorkerSupervisor({
      spawn: () => ({
        once: (event, listener) => {
          if (event === 'error') onError.push(listener as (error: Error) => void);
          else onExit.push(listener as (code: number | null, signal: string | null) => void);
        },
        kill: () => true,
      }),
      command: 'node',
      maxRestarts: 3,
      scheduleRestart: (run) => pendingRestarts.push(run),
    });

    supervisor.start();
    onError[0]?.(new Error('spawn ENOENT'));
    onExit[0]?.(null, null); // the same failure reported again as an exit
    expect(pendingRestarts).toHaveLength(1);
    expect(supervisor.status()).toMatchObject({
      connection: 'starting',
      lastError: 'Local service could not run: spawn ENOENT',
    });
  });
});
