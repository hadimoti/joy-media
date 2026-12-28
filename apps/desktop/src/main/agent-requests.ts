import type { EventEmitter } from 'node:events';

export interface AgentRequestScope {
  readonly page: object;
  readonly attempt?: string | undefined;
  readonly profileId?: string | undefined;
}

export type AgentAttemptRetirementReason =
  'cancelled' | 'reloaded' | 'account-switched' | 'superseded';

export interface MainOwnedAgentAttempt {
  readonly requestId: string;
  readonly generation: number;
  readonly controller: AbortController;
  readonly isCurrent: () => boolean;
  readonly retire: (reason: AgentAttemptRetirementReason) => void;
}

export interface AgentCancelAcknowledgement {
  readonly version: 1;
  readonly match: 'active' | 'settled' | 'unknown';
  /** Dispatch of the local cancellation signal. Transport or durable work may still be settling. */
  readonly abortDispatched: boolean;
}

const RECENTLY_SETTLED_LIMIT = 256;

interface RegisteredAgentCall {
  readonly controller: AbortController;
  readonly generation: number;
  readonly scope?: AgentRequestScope | undefined;
  retired: boolean;
  retiredReason?: AgentAttemptRetirementReason | undefined;
}

/**
 * The provider calls the renderer started and has not finished, by the id the renderer gave each one. A
 * call ends when the renderer cancels it, the account/profile switches, or the page that started it goes away.
 * Every attempt carries a monotonic main-owned generation (`6A-06`) so late completions or callbacks can
 * never publish deltas, attribute live usage, admit continuation state, or finish a fresh turn.
 */
export class AgentRequestRegistry {
  #nextGeneration = 0;
  readonly #calls = new Map<string, RegisteredAgentCall>();
  readonly #settled = new Map<string, AgentRequestScope>();

  /** Registers a main-owned attempt generation before any asynchronous setup begins (`6A-06`). */
  beginAttempt(requestId: string, scope?: AgentRequestScope): MainOwnedAgentAttempt | undefined {
    if (this.#calls.has(requestId)) return undefined;
    this.#settled.delete(requestId);
    const controller = new AbortController();
    const generation = ++this.#nextGeneration;
    const entry: RegisteredAgentCall = { controller, generation, scope, retired: false };
    this.#calls.set(requestId, entry);
    return {
      requestId,
      generation,
      controller,
      isCurrent: () => this.isCurrent(requestId, controller, generation),
      retire: (reason: AgentAttemptRetirementReason) => {
        if (this.#calls.get(requestId) !== entry) return;
        entry.retired = true;
        entry.retiredReason = reason;
        if (!controller.signal.aborted) controller.abort();
      },
    };
  }

  /** Starts a call under its id. Returns undefined when that id is already in use: it is not shared. */
  begin(requestId: string, scope?: AgentRequestScope): AbortController | undefined {
    return this.beginAttempt(requestId, scope)?.controller;
  }

  /** True strictly while this exact attempt generation is active, unretired, and unaborted. */
  isCurrent(requestId: string, controller: AbortController, generation: number): boolean {
    const call = this.#calls.get(requestId);
    return (
      call !== undefined &&
      call.controller === controller &&
      call.generation === generation &&
      !call.retired &&
      !controller.signal.aborted
    );
  }

  /** Forgets a finished call, but only when it is still the one started under this controller. */
  finish(requestId: string, controller: AbortController): void {
    const call = this.#calls.get(requestId);
    if (call?.controller !== controller) return;
    call.retired = true;
    this.#calls.delete(requestId);
    if (call.scope === undefined) return;
    this.#settled.set(requestId, call.scope);
    if (this.#settled.size > RECENTLY_SETTLED_LIMIT) {
      const oldest = this.#settled.keys().next();
      if (!oldest.done) this.#settled.delete(oldest.value);
    }
  }

  /** Acknowledge only the owning page and exact attempt, even after local promise settlement. */
  cancelAcknowledged(requestId: string, expected: AgentRequestScope): AgentCancelAcknowledgement {
    const call = this.#calls.get(requestId);
    const scope = call?.scope ?? this.#settled.get(requestId);
    if (scope?.page !== expected.page || scope.attempt !== expected.attempt)
      return { version: 1, match: 'unknown', abortDispatched: false };
    if (call === undefined) return { version: 1, match: 'settled', abortDispatched: false };
    call.retired = true;
    call.retiredReason = 'cancelled';
    const abortDispatched = !call.controller.signal.aborted;
    if (abortDispatched) call.controller.abort();
    return { version: 1, match: 'active', abortDispatched };
  }

  /** Retires every active attempt bound to an account/profile when credentials switch or revoke (`6A-06`). */
  retireAccount(profileId: string): number {
    let retired = 0;
    for (const call of this.#calls.values()) {
      if (call.scope?.profileId !== profileId) continue;
      call.retired = true;
      call.retiredReason = 'account-switched';
      if (!call.controller.signal.aborted) call.controller.abort();
      retired += 1;
    }
    return retired;
  }

  /** Ends the named call. Returns false when no such call is in progress. */
  cancel(requestId: string): boolean {
    const call = this.#calls.get(requestId);
    if (call === undefined) return false;
    call.retired = true;
    call.retiredReason = 'cancelled';
    call.controller.abort();
    return true;
  }

  /** Ends every call in progress, when the page that started them has reloaded or gone. */
  cancelAll(): void {
    for (const call of this.#calls.values()) {
      call.retired = true;
      call.retiredReason = 'reloaded';
      if (!call.controller.signal.aborted) call.controller.abort();
    }
    this.#calls.clear();
    this.#settled.clear();
  }
}

export type PageGoneReason =
  'did-start-navigation' | 'render-process-gone' | 'destroyed' | 'closed';

export type PageLifecycleEmitterLike = Pick<EventEmitter, 'on'> &
  Partial<Pick<EventEmitter, 'off' | 'removeListener'>>;

export type PageLifecycleWindowLike = PageLifecycleEmitterLike & {
  readonly webContents: PageLifecycleEmitterLike;
};

export interface CancelWhenPageGoesOptions {
  /** Optional hook invoked right before `registry.cancelAll()` when the page goes away. */
  readonly onBeforeCancel?: (reason: PageGoneReason) => void;
  /** Optional hook invoked right after `registry.cancelAll()` when the page goes away. */
  readonly onCancel?: (reason: PageGoneReason) => void;
  /** Detach all owned listeners after the first page-gone event instead of staying attached until close. */
  readonly once?: boolean;
}

function detachOwnedListener(
  emitter: PageLifecycleEmitterLike | undefined,
  event: string,
  listener: (...args: unknown[]) => void,
): void {
  if (!emitter) return;
  try {
    if (typeof emitter.off === 'function') {
      emitter.off(event, listener);
    } else if (typeof emitter.removeListener === 'function') {
      emitter.removeListener(event, listener);
    }
  } catch {
    // Electron BrowserWindow/WebContents can already be destroyed during teardown.
  }
}

/**
 * Ends every call in progress when the page performs a top-level main-frame navigation,
 * its renderer crashes/destroys, or the window closes. Subframe navigations (e.g. `<iframe srcdoc>`
 * mounts) and in-place navigations are ignored so active turns and skill bindings stay alive.
 * Returns an idempotent disposer that detaches only the listeners registered by this call.
 */
export function cancelWhenPageGoes(
  registry: AgentRequestRegistry,
  browserWindow: PageLifecycleWindowLike,
  options?: CancelWhenPageGoesOptions,
): () => void {
  const webContents = browserWindow.webContents;
  let disposed = false;

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    detachOwnedListener(webContents, 'did-start-navigation', onDidStartNavigation);
    detachOwnedListener(webContents, 'render-process-gone', onRenderProcessGone);
    detachOwnedListener(webContents, 'destroyed', onDestroyed);
    detachOwnedListener(browserWindow, 'closed', onClosed);
  };

  const handlePageGone = (reason: PageGoneReason): void => {
    if (disposed) return;
    if (options?.once === true || reason === 'closed' || reason === 'destroyed') {
      dispose();
    }
    options?.onBeforeCancel?.(reason);
    registry.cancelAll();
    options?.onCancel?.(reason);
  };

  const onDidStartNavigation = (
    _event: unknown,
    _url: unknown,
    isInPlace: unknown,
    isMainFrame: unknown,
  ): void => {
    if (isMainFrame !== true || isInPlace === true) return;
    handlePageGone('did-start-navigation');
  };
  const onRenderProcessGone = (): void => handlePageGone('render-process-gone');
  const onDestroyed = (): void => handlePageGone('destroyed');
  const onClosed = (): void => handlePageGone('closed');

  webContents.on('did-start-navigation', onDidStartNavigation);
  webContents.on('render-process-gone', onRenderProcessGone);
  webContents.on('destroyed', onDestroyed);
  browserWindow.on('closed', onClosed);

  return dispose;
}
