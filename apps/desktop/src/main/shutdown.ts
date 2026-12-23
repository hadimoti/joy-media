/**
 * Crash-safe shutdown wiring. Dependency-injected so it can be unit-tested without a real
 * Electron `app` object or OS signal delivery.
 *
 * Order matters: the Worker child process is asked to stop before any pending
 * persistence flush, so a mid-export crash can't race a project-store write against a
 * Worker that is still holding a file open.
 */
export interface ShutdownDeps {
  readonly onAppEvent: (
    event: 'before-quit' | 'window-all-closed',
    listener: (event?: { preventDefault(): void }) => void,
  ) => void;
  readonly onProcessSignal: (signal: 'SIGINT' | 'SIGTERM', listener: () => void) => void;
  /** An already-submitted publication may be non-interruptible. Drain that
   * operation before starting the generic bounded shutdown deadline. */
  readonly beforeShutdown?: () => void | Promise<void>;
  /** Stops external desktop channels (e.g. Telegram long-polling gateway) before closing persistence. */
  readonly stopChannels?: () => void | Promise<void>;
  readonly stopWorker: () => void | Promise<void>;
  /** Drops unfinished chunked uploads and their temporary files. */
  readonly discardUploads: () => void | Promise<void>;
  /** Final flush of renderer DOM storage. Synchronous, so it runs before any Worker wait. */
  readonly flushStorage?: () => void;
  readonly flush: () => void | Promise<void>;
  readonly quit: () => void;
  readonly onQuitRequested?: () => void;
  readonly onError?: (error: unknown) => void;
  readonly platform?: NodeJS.Platform;
}

export function registerShutdownHooks(deps: ShutdownDeps): () => Promise<void> {
  let shutdownPromise: Promise<void> | undefined;
  let quitPromise: Promise<void> | undefined;
  let allowQuit = false;

  function boundedShutdown(): Promise<void> {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error('Shutdown timed out'));
      }, 30_000);
    });
    const work = (async () => {
      const errors: unknown[] = [];
      // The storage flush is independent of the Worker and cannot block, so it runs first and a
      // slow Worker stop cannot skip it.
      const steps = [
        ...(deps.flushStorage === undefined ? [] : [deps.flushStorage]),
        ...(deps.stopChannels === undefined ? [] : [deps.stopChannels]),
        deps.stopWorker,
        deps.discardUploads,
        deps.flush,
      ];
      for (const step of steps) {
        if (timedOut) return;
        try {
          await step();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, 'Shutdown did not complete');
    })();
    return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
  }

  function shutdown(): Promise<void> {
    if (shutdownPromise === undefined) {
      const prepare = deps.beforeShutdown;
      shutdownPromise =
        prepare === undefined
          ? boundedShutdown()
          : (async () => {
              let preparationError: unknown;
              try {
                await prepare();
              } catch (error) {
                preparationError = error;
              }
              try {
                await boundedShutdown();
              } catch (error) {
                throw preparationError === undefined
                  ? error
                  : new AggregateError([preparationError, error], 'Shutdown did not complete');
              }
              if (preparationError !== undefined) throw preparationError;
            })();
    }
    return shutdownPromise;
  }

  function quitAfterShutdown(): void {
    deps.onQuitRequested?.();
    quitPromise ??= shutdown()
      .catch((error: unknown) => {
        deps.onError?.(error);
      })
      .then(() => {
        allowQuit = true;
        deps.quit();
      });
  }

  deps.onAppEvent('before-quit', (event) => {
    if (allowQuit) return;
    event?.preventDefault();
    quitAfterShutdown();
  });
  deps.onAppEvent('window-all-closed', () => {
    if ((deps.platform ?? process.platform) !== 'darwin') quitAfterShutdown();
    else
      void shutdown().catch((error: unknown) => {
        deps.onError?.(error);
      });
  });
  deps.onProcessSignal('SIGINT', () => {
    quitAfterShutdown();
  });
  deps.onProcessSignal('SIGTERM', () => {
    quitAfterShutdown();
  });
  return shutdown;
}
