import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { AgentRequestRegistry, cancelWhenPageGoes } from './agent-requests.js';

export type DesktopWorkspaceState = 'Unavailable' | 'Observed' | 'Writable' | 'Conflict';

export type DesktopSkillErrorCode =
  | 'WINDOW_NOT_IDENTIFIED'
  | 'WINDOW_MISMATCH'
  | 'PROJECT_MISMATCH'
  | 'PROJECT_SESSION_CLOSED'
  | 'WORKSPACE_UNAVAILABLE'
  | 'WORKSPACE_CONFLICT'
  | 'WORKSPACE_READ_ONLY'
  | 'DUPLICATE_REQUEST_ID'
  | 'REQUEST_ABORTED'
  | 'REVISION_CONFLICT'
  | 'PA_Q_SPEND_APPROVAL_REQUIRED'
  | 'MCP_PROTOCOL_ERROR'
  | 'MCP_TOOL_ERROR';

export class DesktopSkillSessionError extends Error {
  constructor(
    readonly code: DesktopSkillErrorCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'DesktopSkillSessionError';
  }
}

export interface DesktopBrowserWindowLike extends Pick<EventEmitter, 'on'> {
  readonly webContents: Pick<EventEmitter, 'on'> &
    Partial<Pick<EventEmitter, 'off' | 'removeListener'>>;
  readonly off?: EventEmitter['off'];
  readonly removeListener?: EventEmitter['removeListener'];
  readonly isDestroyed?: () => boolean;
}

export interface DesktopWindowBindingInput {
  readonly windowId: number;
  readonly title: string;
  readonly projectId: string;
  readonly projectFolder?: string;
  readonly workspaceState: DesktopWorkspaceState;
  readonly browserWindow: DesktopBrowserWindowLike;
}

export interface DesktopWindowBindingSnapshot {
  readonly windowId: number;
  readonly title: string;
  readonly projectId: string;
  readonly projectFolder?: string;
  readonly workspaceState: DesktopWorkspaceState;
  readonly active: boolean;
}

interface InternalWindowBinding {
  readonly windowId: number;
  readonly title: string;
  readonly projectId: string;
  readonly projectFolder?: string;
  workspaceState: DesktopWorkspaceState;
  active: boolean;
  readonly browserWindow: DesktopBrowserWindowLike;
  readonly registry: AgentRequestRegistry;
  readonly abortController: AbortController;
  pendingWrites: number;
  writeChain: Promise<void>;
  readonly retire: () => void;
}

export interface JoyMcpStdioClient {
  initialize(clientInfo: {
    readonly name: string;
    readonly version: string;
  }): Promise<Record<string, unknown>>;
  listTools(): Promise<readonly { readonly name: string }[]>;
  callTool<T extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<T>;
  close(): Promise<void>;
}

const JOY_WINDOW_TITLE_RE = /\bjoy\b/iu;

export function isVerifiedJoyWindowTitle(title: string): boolean {
  return title.trim().length > 0 && JOY_WINDOW_TITLE_RE.test(title);
}

/**
 * Coordinates external agent skill sessions against an identified JOY Desktop window,
 * enforcing window/project identity, workspace state transitions, and automatic abort on
 * renderer navigation, crash, or window closure via {@link AgentRequestRegistry}.
 */
export function createDesktopSkillCoordinator() {
  const bindings = new Map<number, InternalWindowBinding>();

  const snapshotOf = (binding: InternalWindowBinding): DesktopWindowBindingSnapshot => ({
    windowId: binding.windowId,
    title: binding.title,
    projectId: binding.projectId,
    ...(binding.projectFolder === undefined ? {} : { projectFolder: binding.projectFolder }),
    workspaceState: binding.workspaceState,
    active: binding.active,
  });

  const bindWindow = (input: DesktopWindowBindingInput): DesktopWindowBindingSnapshot => {
    if (!Number.isSafeInteger(input.windowId) || input.windowId <= 0) {
      throw new DesktopSkillSessionError(
        'WINDOW_NOT_IDENTIFIED',
        'Desktop windowId must be a positive integer.',
      );
    }
    if (!isVerifiedJoyWindowTitle(input.title)) {
      throw new DesktopSkillSessionError(
        'WINDOW_NOT_IDENTIFIED',
        `Window title "${input.title}" does not identify a JOY Media Desktop window.`,
      );
    }
    if (input.projectId.trim().length === 0) {
      throw new DesktopSkillSessionError('PROJECT_MISMATCH', 'Bound projectId must not be empty.');
    }
    if (input.browserWindow.isDestroyed?.() === true) {
      throw new DesktopSkillSessionError(
        'WINDOW_NOT_IDENTIFIED',
        'Target Desktop window is already destroyed.',
      );
    }

    const existing = bindings.get(input.windowId);
    if (existing !== undefined) {
      existing.retire();
    }

    const registry = new AgentRequestRegistry();
    const abortController = new AbortController();
    let retired = false;
    let detachPageListeners = (): void => {};

    const markRetired = (): void => {
      retired = true;
      binding.active = false;
      binding.workspaceState = 'Unavailable';
    };

    const retire = (): void => {
      if (retired) return;
      markRetired();
      detachPageListeners();
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
      registry.cancelAll();
    };

    const binding: InternalWindowBinding = {
      windowId: input.windowId,
      title: input.title,
      projectId: input.projectId,
      ...(input.projectFolder === undefined ? {} : { projectFolder: input.projectFolder }),
      workspaceState: input.workspaceState,
      active: true,
      browserWindow: input.browserWindow,
      registry,
      abortController,
      pendingWrites: 0,
      writeChain: Promise.resolve(),
      retire,
    };

    detachPageListeners = cancelWhenPageGoes(registry, input.browserWindow, {
      once: true,
      onBeforeCancel: () => {
        markRetired();
        if (!abortController.signal.aborted) {
          abortController.abort();
        }
      },
    });

    bindings.set(input.windowId, binding);
    return snapshotOf(binding);
  };

  const unbindWindow = (
    windowId: number,
    expectedBrowserWindow?: DesktopBrowserWindowLike,
  ): boolean => {
    const existing = bindings.get(windowId);
    if (existing === undefined) return false;
    if (expectedBrowserWindow !== undefined && existing.browserWindow !== expectedBrowserWindow) {
      return false;
    }
    const wasActive = existing.active;
    existing.retire();
    return wasActive;
  };

  const dispose = (): void => {
    for (const binding of bindings.values()) {
      binding.retire();
    }
  };

  const setWorkspaceState = (
    windowId: number,
    state: DesktopWorkspaceState,
  ): DesktopWindowBindingSnapshot => {
    const binding = bindings.get(windowId);
    if (binding === undefined || !binding.active) {
      throw new DesktopSkillSessionError(
        'WINDOW_NOT_IDENTIFIED',
        `No active Desktop binding for windowId ${windowId}.`,
      );
    }
    binding.workspaceState = state;
    return snapshotOf(binding);
  };

  /**
   * Atomically transitions a window from `'Conflict'` back to `'Writable'` after a successful
   * inspection. Never promotes `'Observed'` (read-only) or `'Unavailable'` windows, and rejects
   * stale project ids or inactive/destroyed bindings.
   */
  const recoverConflictToWritable = (windowId: number, expectedProjectId: string): boolean => {
    const binding = bindings.get(windowId);
    if (
      binding === undefined ||
      !binding.active ||
      binding.browserWindow.isDestroyed?.() === true ||
      binding.projectId !== expectedProjectId ||
      binding.workspaceState !== 'Conflict'
    ) {
      return false;
    }
    binding.workspaceState = 'Writable';
    return true;
  };

  const verifyTargetWindow = (opts: {
    readonly windowId: number;
    readonly projectId: string;
    readonly requireWritable: boolean;
  }): InternalWindowBinding => {
    const binding = bindings.get(opts.windowId);
    if (binding === undefined) {
      throw new DesktopSkillSessionError(
        'WINDOW_NOT_IDENTIFIED',
        `Window ${opts.windowId} is not bound to JOY Media Desktop.`,
      );
    }
    if (!binding.active || binding.browserWindow.isDestroyed?.() === true) {
      throw new DesktopSkillSessionError(
        'WINDOW_MISMATCH',
        `Desktop window ${opts.windowId} has reloaded, crashed, or closed.`,
      );
    }
    if (binding.projectId !== opts.projectId) {
      throw new DesktopSkillSessionError(
        'PROJECT_MISMATCH',
        `Desktop window ${opts.windowId} is bound to "${binding.projectId}", not "${opts.projectId}".`,
      );
    }
    if (binding.workspaceState === 'Unavailable') {
      throw new DesktopSkillSessionError(
        'WORKSPACE_UNAVAILABLE',
        `Desktop workspace for window ${opts.windowId} is Unavailable.`,
      );
    }
    if (opts.requireWritable) {
      if (binding.workspaceState === 'Conflict') {
        throw new DesktopSkillSessionError(
          'WORKSPACE_CONFLICT',
          `Desktop workspace for window ${opts.windowId} is in Conflict state; re-inspect before writing.`,
        );
      }
      if (binding.workspaceState !== 'Writable') {
        throw new DesktopSkillSessionError(
          'WORKSPACE_READ_ONLY',
          `Desktop workspace state "${binding.workspaceState}" does not permit writes.`,
        );
      }
    }
    return binding;
  };

  const assertBoundWritableAfterQueue = (
    binding: InternalWindowBinding,
    controller: AbortController,
    abortCode: 'REQUEST_ABORTED' | 'PROJECT_SESSION_CLOSED',
    abortMessage: string,
  ): void => {
    if (
      controller.signal.aborted ||
      !binding.active ||
      binding.browserWindow.isDestroyed?.() === true
    ) {
      throw new DesktopSkillSessionError(abortCode, abortMessage);
    }
    if (binding.workspaceState === 'Unavailable') {
      throw new DesktopSkillSessionError(
        abortCode === 'PROJECT_SESSION_CLOSED' ? 'PROJECT_SESSION_CLOSED' : 'WORKSPACE_UNAVAILABLE',
        `Desktop workspace for window ${binding.windowId} is Unavailable.`,
      );
    }
    if (binding.workspaceState === 'Conflict') {
      throw new DesktopSkillSessionError(
        'WORKSPACE_CONFLICT',
        `Desktop workspace for window ${binding.windowId} is in Conflict state; re-inspect before writing.`,
      );
    }
    if (binding.workspaceState !== 'Writable') {
      throw new DesktopSkillSessionError(
        'WORKSPACE_READ_ONLY',
        `Desktop workspace state "${binding.workspaceState}" does not permit writes.`,
      );
    }
  };

  const runWithOptionalWriteLock = async <T>(
    binding: InternalWindowBinding,
    requireWritable: boolean,
    fn: (waitedForLock: boolean) => Promise<T>,
  ): Promise<T> => {
    if (!requireWritable) return fn(false);
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    if (binding.pendingWrites === 0) {
      binding.pendingWrites = 1;
      binding.writeChain = gate;
      try {
        return await fn(false);
      } finally {
        binding.pendingWrites -= 1;
        release();
      }
    }
    binding.pendingWrites += 1;
    const previous = binding.writeChain;
    const nextChain = previous.catch(() => undefined).then(() => gate);
    binding.writeChain = nextChain;
    try {
      await previous.catch(() => undefined);
      return await fn(true);
    } finally {
      binding.pendingWrites -= 1;
      release();
    }
  };

  const runWindowBoundMcpCall = async <T extends Record<string, unknown>>(opts: {
    readonly windowId: number;
    readonly projectId: string;
    readonly requestId: string;
    readonly requireWritable: boolean;
    readonly client: JoyMcpStdioClient;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
  }): Promise<T> => {
    const binding = verifyTargetWindow({
      windowId: opts.windowId,
      projectId: opts.projectId,
      requireWritable: opts.requireWritable,
    });
    const controller = binding.registry.begin(opts.requestId);
    if (controller === undefined) {
      throw new DesktopSkillSessionError(
        'DUPLICATE_REQUEST_ID',
        `Request "${opts.requestId}" is already in progress on window ${opts.windowId}.`,
      );
    }
    try {
      return await runWithOptionalWriteLock(binding, opts.requireWritable, async (waited) => {
        if (waited && opts.requireWritable) {
          assertBoundWritableAfterQueue(
            binding,
            controller,
            'REQUEST_ABORTED',
            'Aborted by window lifecycle.',
          );
        }
        try {
          return await opts.client.callTool<T>(opts.toolName, opts.arguments, {
            signal: controller.signal,
          });
        } catch (error) {
          if (error instanceof DesktopSkillSessionError && error.code === 'REVISION_CONFLICT') {
            binding.workspaceState = 'Conflict';
          }
          throw error;
        }
      });
    } finally {
      binding.registry.finish(opts.requestId, controller);
    }
  };

  const getWindowBinding = (windowId: number): DesktopWindowBindingSnapshot | undefined => {
    const binding = bindings.get(windowId);
    return binding === undefined ? undefined : snapshotOf(binding);
  };

  const getActiveWindowBinding = (): DesktopWindowBindingSnapshot | undefined => {
    let active: InternalWindowBinding | undefined;
    for (const binding of bindings.values()) {
      if (binding.active && binding.browserWindow.isDestroyed?.() !== true) {
        active = binding;
      }
    }
    return active === undefined ? undefined : snapshotOf(active);
  };

  const getWindowAbortSignal = (windowId: number): AbortSignal | undefined =>
    bindings.get(windowId)?.abortController.signal;

  const runWindowBoundOperation = async <T>(opts: {
    readonly windowId: number;
    readonly projectId: string;
    readonly requestId: string;
    readonly requireWritable: boolean;
    readonly run: (signal: AbortSignal) => Promise<T>;
  }): Promise<T> => {
    const verifyOrSessionClosed = (): InternalWindowBinding => {
      try {
        return verifyTargetWindow({
          windowId: opts.windowId,
          projectId: opts.projectId,
          requireWritable: opts.requireWritable,
        });
      } catch (error) {
        if (
          error instanceof DesktopSkillSessionError &&
          (error.code === 'WINDOW_MISMATCH' ||
            error.code === 'WINDOW_NOT_IDENTIFIED' ||
            error.code === 'WORKSPACE_UNAVAILABLE')
        ) {
          throw new DesktopSkillSessionError(
            'PROJECT_SESSION_CLOSED',
            `Live editor session for window ${opts.windowId} is closed or unavailable.`,
            { originalCode: error.code },
          );
        }
        throw error;
      }
    };

    const binding = verifyOrSessionClosed();
    const controller = binding.registry.begin(opts.requestId);
    if (controller === undefined) {
      throw new DesktopSkillSessionError(
        'DUPLICATE_REQUEST_ID',
        `Request "${opts.requestId}" is already in progress on window ${opts.windowId}.`,
      );
    }
    try {
      return await runWithOptionalWriteLock(binding, opts.requireWritable, async (waited) => {
        if (waited && opts.requireWritable) {
          assertBoundWritableAfterQueue(
            binding,
            controller,
            'PROJECT_SESSION_CLOSED',
            `Live editor window ${opts.windowId} closed or reloaded mid-request.`,
          );
        }
        try {
          const result = await new Promise<T>((resolveOp, rejectOp) => {
            const onAbort = (): void => {
              rejectOp(
                new DesktopSkillSessionError(
                  'PROJECT_SESSION_CLOSED',
                  `Live editor window ${opts.windowId} closed or reloaded mid-request.`,
                ),
              );
            };
            if (controller.signal.aborted) {
              onAbort();
              return;
            }
            controller.signal.addEventListener('abort', onAbort, { once: true });
            opts.run(controller.signal).then(
              (val) => {
                controller.signal.removeEventListener('abort', onAbort);
                resolveOp(val);
              },
              (err: unknown) => {
                controller.signal.removeEventListener('abort', onAbort);
                rejectOp(err);
              },
            );
          });
          return result;
        } catch (error) {
          if (error instanceof DesktopSkillSessionError && error.code === 'REVISION_CONFLICT') {
            binding.workspaceState = 'Conflict';
          }
          if (controller.signal.aborted && !(error instanceof DesktopSkillSessionError)) {
            throw new DesktopSkillSessionError(
              'PROJECT_SESSION_CLOSED',
              `Live editor window ${opts.windowId} closed or reloaded mid-request.`,
            );
          }
          throw error;
        }
      });
    } finally {
      binding.registry.finish(opts.requestId, controller);
    }
  };

  return {
    bindWindow,
    unbindWindow,
    dispose,
    setWorkspaceState,
    recoverConflictToWritable,
    verifyTargetWindow,
    runWindowBoundMcpCall,
    runWindowBoundOperation,
    getWindowBinding,
    getActiveWindowBinding,
    getWindowAbortSignal,
  };
}

export type DesktopSkillCoordinator = ReturnType<typeof createDesktopSkillCoordinator>;

/**
 * Lightweight Node stdio NDJSON client talking to `joy-media mcp` (`2025-03-26`).
 * Aborts individual pending requests immediately when the supplied AbortSignal triggers.
 */
export function createJoyMcpStdioClient(options: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): JoyMcpStdioClient {
  const child: ChildProcessWithoutNullStreams = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let nextId = 1;
  let stdoutBuffer: Buffer = Buffer.alloc(0);
  let stderrText = '';
  let closed = false;
  const pending = new Map<
    number,
    {
      readonly resolve: (msg: Record<string, unknown>) => void;
      readonly reject: (err: Error) => void;
      readonly cleanupAbort: () => void;
    }
  >();

  child.stderr.on('data', (chunk: Buffer) => {
    stderrText += chunk.toString('utf8');
  });

  const rejectAll = (err: Error): void => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.cleanupAbort();
      entry.reject(err);
    }
  };

  child.on('error', (err) => {
    rejectAll(new DesktopSkillSessionError('MCP_PROTOCOL_ERROR', err.message));
  });

  child.on('exit', (code) => {
    if (!closed) {
      rejectAll(
        new DesktopSkillSessionError(
          'MCP_PROTOCOL_ERROR',
          `MCP child exited unexpectedly (${String(code)}): ${stderrText.trim()}`,
        ),
      );
    }
  });

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuffer = stdoutBuffer.length === 0 ? chunk : Buffer.concat([stdoutBuffer, chunk]);
    while (true) {
      const nl = stdoutBuffer.indexOf(0x0a);
      if (nl < 0) break;
      const line = stdoutBuffer.subarray(0, nl).toString('utf8').replace(/\r$/u, '').trim();
      stdoutBuffer = stdoutBuffer.subarray(nl + 1);
      if (line.length === 0) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        rejectAll(
          new DesktopSkillSessionError('MCP_PROTOCOL_ERROR', `Malformed MCP JSON line: ${line}`),
        );
        return;
      }
      const id = parsed.id;
      if (typeof id === 'number') {
        const entry = pending.get(id);
        if (entry !== undefined) {
          pending.delete(id);
          entry.cleanupAbort();
          entry.resolve(parsed);
        }
      }
    }
  });

  const sendRequest = (
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    if (signal?.aborted) {
      return Promise.reject(
        new DesktopSkillSessionError('REQUEST_ABORTED', 'Request aborted before dispatch.'),
      );
    }
    if (closed) {
      return Promise.reject(
        new DesktopSkillSessionError('MCP_PROTOCOL_ERROR', 'MCP client is closed.'),
      );
    }
    const id = nextId;
    nextId += 1;

    return new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      const onAbort = (): void => {
        const entry = pending.get(id);
        if (entry !== undefined) {
          pending.delete(id);
          entry.cleanupAbort();
          rejectPromise(
            new DesktopSkillSessionError(
              'REQUEST_ABORTED',
              'Request aborted by Desktop window lifecycle.',
            ),
          );
        }
      };
      const cleanupAbort = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      if (signal !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, cleanupAbort });
      const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
      child.stdin.write(payload, 'utf8');
    });
  };

  return {
    async initialize(clientInfo) {
      const response = await sendRequest('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo,
      });
      if ('error' in response) {
        const err = response.error as { readonly message?: string };
        throw new DesktopSkillSessionError(
          'MCP_PROTOCOL_ERROR',
          err.message ?? 'MCP initialize failed.',
        );
      }
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
        'utf8',
      );
      return (response.result as Record<string, unknown>) ?? {};
    },

    async listTools() {
      const response = await sendRequest('tools/list', {});
      if ('error' in response) {
        const err = response.error as { readonly message?: string };
        throw new DesktopSkillSessionError(
          'MCP_PROTOCOL_ERROR',
          err.message ?? 'MCP tools/list failed.',
        );
      }
      const result = response.result as { readonly tools?: readonly { readonly name: string }[] };
      return result.tools ?? [];
    },

    async callTool<T extends Record<string, unknown> = Record<string, unknown>>(
      name: string,
      args: Record<string, unknown>,
      callOptions?: { readonly signal?: AbortSignal },
    ): Promise<T> {
      const response = await sendRequest(
        'tools/call',
        { name, arguments: args },
        callOptions?.signal,
      );
      if ('error' in response) {
        const err = response.error as {
          readonly message?: string;
          readonly data?: Record<string, unknown>;
        };
        throw new DesktopSkillSessionError(
          'MCP_PROTOCOL_ERROR',
          err.message ?? 'MCP tool call failed.',
          err.data,
        );
      }
      const result = response.result as {
        readonly isError?: boolean;
        readonly content?: readonly { readonly type: string; readonly text?: string }[];
      };
      const text = result.content?.[0]?.text ?? '{}';
      const payload = JSON.parse(text) as Record<string, unknown>;
      if (result.isError === true) {
        const errorCode =
          payload.code === 'REVISION_CONFLICT' ? 'REVISION_CONFLICT' : 'MCP_TOOL_ERROR';
        throw new DesktopSkillSessionError(
          errorCode,
          typeof payload.message === 'string' ? payload.message : `Tool ${name} failed.`,
          payload,
        );
      }
      return payload as T;
    },

    async close() {
      if (closed) return;
      closed = true;
      rejectAll(new DesktopSkillSessionError('MCP_PROTOCOL_ERROR', 'MCP client closed.'));
      try {
        child.stdin.end();
      } catch {
        // ignore stdin close error
      }
      if (child.exitCode === null && !child.killed) {
        await new Promise<void>((resolveExit) => {
          const timer = setTimeout(() => {
            try {
              child.kill();
            } catch {
              // ignore kill failure
            }
            resolveExit();
          }, 500);
          child.once('exit', () => {
            clearTimeout(timer);
            resolveExit();
          });
        });
      }
    },
  };
}
