import type { EventEmitter } from 'node:events';

export interface AgentRequestScope {
  readonly page: object;
  readonly attempt?: string;
}

export interface AgentCancelAcknowledgement {
  readonly version: 1;
  readonly match: 'active' | 'settled' | 'unknown';
  /** Dispatch of the local cancellation signal. Transport or durable work may still be settling. */
  readonly abortDispatched: boolean;
}

const RECENTLY_SETTLED_LIMIT = 256;

/**
 * The provider calls the renderer started and has not finished, by the id the renderer gave each one. A
 * call ends when the renderer cancels it, or when the page that started it goes away. A call that finishes
 * removes only itself, so an older call cannot take a newer one's place.
 */
export class AgentRequestRegistry {
  readonly #calls = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly scope?: AgentRequestScope | undefined;
    }
  >();
  readonly #settled = new Map<string, AgentRequestScope>();

  /** Starts a call under its id. Returns undefined when that id is already in use: it is not shared. */
  begin(requestId: string, scope?: AgentRequestScope): AbortController | undefined {
    if (this.#calls.has(requestId)) return undefined;
    this.#settled.delete(requestId);
    const controller = new AbortController();
    this.#calls.set(requestId, { controller, scope });
    return controller;
  }

  /** Forgets a finished call, but only when it is still the one started under this controller. */
  finish(requestId: string, controller: AbortController): void {
    const call = this.#calls.get(requestId);
    if (call?.controller !== controller) return;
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
    const abortDispatched = !call.controller.signal.aborted;
    if (abortDispatched) call.controller.abort();
    return { version: 1, match: 'active', abortDispatched };
  }

  /** Ends the named call. Returns false when no such call is in progress. */
  cancel(requestId: string): boolean {
    const controller = this.#calls.get(requestId)?.controller;
    if (controller === undefined) return false;
    controller.abort();
    return true;
  }

  /** Ends every call in progress, when the page that started them has reloaded or gone. */
  cancelAll(): void {
    for (const { controller } of this.#calls.values()) controller.abort();
    this.#calls.clear();
    this.#settled.clear();
  }
}

/**
 * Ends every call in progress when the page is about to load again, its renderer crashes, or the window
 * closes. The page that started a call can no longer receive its reply, so the call is cancelled instead.
 */
export function cancelWhenPageGoes(
  registry: AgentRequestRegistry,
  browserWindow: { readonly webContents: Pick<EventEmitter, 'on'> } & Pick<EventEmitter, 'on'>,
): void {
  const cancelAll = (): void => registry.cancelAll();
  browserWindow.webContents.on('did-start-loading', cancelAll);
  browserWindow.webContents.on('render-process-gone', cancelAll);
  browserWindow.on('closed', cancelAll);
}
