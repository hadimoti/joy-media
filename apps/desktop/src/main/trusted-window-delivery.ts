import { isAllowedEditorOrigin, originOfPageUrl } from '../origin-policy.js';

const ELECTRON_DESTROYED_ERROR_RE =
  /object has been destroyed|render frame was disposed|frame has been disposed|webcontents.*destroyed|browserwindow.*destroyed/i;

/**
 * Narrow predicate matching Electron teardown destruction errors (`TypeError: Object has been destroyed`,
 * disposed `WebFrameMain`, etc.) without swallowing genuine application bugs.
 */
export function isElectronObjectDestroyedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return ELECTRON_DESTROYED_ERROR_RE.test(error.message);
}

export interface MainFrameLike {
  readonly routingId?: number;
  readonly url?: string;
  readonly detached?: boolean;
  isDestroyed?: () => boolean;
  send: (channel: string, ...args: unknown[]) => void;
}

export interface WebContentsLike {
  readonly id: number;
  readonly mainFrame: MainFrameLike | null | undefined;
  isDestroyed: () => boolean;
  getURL?: () => string;
}

export interface MainWindowLike {
  readonly id: number;
  readonly webContents: WebContentsLike;
  isDestroyed: () => boolean;
}

export interface IpcFrameEventLike {
  readonly sender: unknown;
  readonly senderFrame: MainFrameLike | null;
}

export interface AttachedMainWindowHandle {
  readonly windowId: number;
  readonly webContentsId: number;
  readonly windowGeneration: number;
  getPageGeneration(): number;
  /** Retires delivery for this window instance only (idempotent; never affects a replacement window). */
  retireWindow(): boolean;
  /** Advances the page generation for navigation/reload without permanently disabling the window. */
  retirePage(): boolean;
  isCurrentWindow(): boolean;
}

export interface BoundMainFrameHandle {
  readonly windowId: number;
  readonly webContentsId: number;
  readonly frameId: number;
  readonly windowGeneration: number;
  readonly pageGeneration: number;
  readonly origin: string;
  readonly isMainFrame: true;
  isAlive(): boolean;
  send(channel: string, ...args: unknown[]): boolean;
}

export interface TrustedMainWindowDeliveryOptions {
  readonly isShuttingDown: () => boolean;
  readonly packagedOnlyOrigins: boolean;
}

export interface TrustedMainWindowDelivery {
  attachWindow(win: MainWindowLike): AttachedMainWindowHandle;
  getCurrentWindowGeneration(): number;
  bindMainFrame(
    event: IpcFrameEventLike,
    options?: {
      readonly expectedOrigin?: string;
      readonly packagedOnlyOrigins?: boolean;
    },
  ): BoundMainFrameHandle | undefined;
  sendToCurrentMainFrame(channel: string, ...args: unknown[]): boolean;
}

interface TrackedMainWindow {
  readonly win: MainWindowLike;
  readonly windowId: number;
  readonly webContentsId: number;
  readonly windowGeneration: number;
  pageGeneration: number;
  retired: boolean;
}

function isFrameAliveAndAttached(frame: MainFrameLike | null | undefined): frame is MainFrameLike {
  if (frame === null || frame === undefined) return false;
  if (typeof frame.isDestroyed === 'function' && frame.isDestroyed()) return false;
  if (frame.detached === true) return false;
  return true;
}

function readTrustedMainFrame(
  record: TrackedMainWindow,
  packagedOnlyOrigins: boolean,
):
  | { readonly wc: WebContentsLike; readonly frame: MainFrameLike; readonly origin: string }
  | undefined {
  try {
    if (record.retired) return undefined;
    if (record.win.isDestroyed()) return undefined;
    const wc = record.win.webContents;
    if (!wc || wc.isDestroyed()) return undefined;
    if (wc.id !== record.webContentsId) return undefined;
    const frame = wc.mainFrame;
    if (!isFrameAliveAndAttached(frame)) return undefined;
    const rawUrl =
      typeof frame.url === 'string' && frame.url.length > 0 ? frame.url : (wc.getURL?.() ?? '');
    const origin = originOfPageUrl(rawUrl);
    if (origin === undefined || !isAllowedEditorOrigin(origin, packagedOnlyOrigins))
      return undefined;
    return { wc, frame, origin };
  } catch (error) {
    if (isElectronObjectDestroyedError(error)) return undefined;
    throw error;
  }
}

/**
 * Centralized, teardown-safe delivery gate for the single trusted main BrowserWindow,
 * its WebContents, and its attached mainFrame.
 *
 * - Captures immutable window and WebContents IDs while live so teardown handlers never
 *   dereference a destroyed BrowserWindow.
 * - Retires delivery targets scoped by windowGeneration and pageGeneration so late events
 *   from an old window can never disable or unregister a replacement window.
 * - Narrows destruction-race catching strictly to Electron destroyed-object errors while
 *   letting genuine bugs surface.
 */
export function createTrustedMainWindowDelivery(
  options: TrustedMainWindowDeliveryOptions,
): TrustedMainWindowDelivery {
  let active: TrackedMainWindow | undefined;
  let nextWindowGeneration = 0;

  return {
    attachWindow(win: MainWindowLike): AttachedMainWindowHandle {
      if (active !== undefined) {
        active.retired = true;
      }
      const windowId = win.id;
      const webContentsId = win.webContents.id;
      const windowGeneration = ++nextWindowGeneration;
      const record: TrackedMainWindow = {
        win,
        windowId,
        webContentsId,
        windowGeneration,
        pageGeneration: 1,
        retired: false,
      };
      active = record;

      return {
        windowId,
        webContentsId,
        windowGeneration,
        getPageGeneration: () => record.pageGeneration,
        retireWindow: () => {
          if (record.retired) return false;
          record.retired = true;
          record.pageGeneration += 1;
          if (active === record) {
            active = undefined;
          }
          return true;
        },
        retirePage: () => {
          if (record.retired || active !== record) return false;
          record.pageGeneration += 1;
          return true;
        },
        isCurrentWindow: () => active === record && !record.retired,
      };
    },

    getCurrentWindowGeneration(): number {
      return active !== undefined && !active.retired ? active.windowGeneration : 0;
    },

    bindMainFrame(
      event: IpcFrameEventLike,
      bindOptions?: {
        readonly expectedOrigin?: string;
        readonly packagedOnlyOrigins?: boolean;
      },
    ): BoundMainFrameHandle | undefined {
      if (options.isShuttingDown()) return undefined;
      const record = active;
      if (record === undefined || record.retired) return undefined;
      const packagedOnly = bindOptions?.packagedOnlyOrigins ?? options.packagedOnlyOrigins;
      const live = readTrustedMainFrame(record, packagedOnly);
      if (live === undefined) return undefined;
      if (event.sender !== live.wc || event.senderFrame !== live.frame) return undefined;
      if (bindOptions?.expectedOrigin !== undefined && live.origin !== bindOptions.expectedOrigin) {
        return undefined;
      }
      let frameId: number;
      try {
        frameId = live.frame.routingId ?? 0;
      } catch (error) {
        if (isElectronObjectDestroyedError(error)) return undefined;
        throw error;
      }
      const boundWindowGeneration = record.windowGeneration;
      const boundPageGeneration = record.pageGeneration;
      const boundOrigin = live.origin;
      const boundFrame = live.frame;

      const isAlive = (): boolean => {
        if (options.isShuttingDown()) return false;
        if (active !== record || record.retired) return false;
        if (
          record.windowGeneration !== boundWindowGeneration ||
          record.pageGeneration !== boundPageGeneration
        ) {
          return false;
        }
        const current = readTrustedMainFrame(record, packagedOnly);
        if (current === undefined) return false;
        return current.frame === boundFrame && current.origin === boundOrigin;
      };

      return {
        windowId: record.windowId,
        webContentsId: record.webContentsId,
        frameId,
        windowGeneration: boundWindowGeneration,
        pageGeneration: boundPageGeneration,
        origin: boundOrigin,
        isMainFrame: true,
        isAlive,
        send(channel: string, ...args: unknown[]): boolean {
          if (!isAlive()) return false;
          try {
            boundFrame.send(channel, ...args);
            return true;
          } catch (error) {
            if (isElectronObjectDestroyedError(error)) return false;
            throw error;
          }
        },
      };
    },

    sendToCurrentMainFrame(channel: string, ...args: unknown[]): boolean {
      if (options.isShuttingDown()) return false;
      const record = active;
      if (record === undefined || record.retired) return false;
      const live = readTrustedMainFrame(record, options.packagedOnlyOrigins);
      if (live === undefined) return false;
      try {
        live.frame.send(channel, ...args);
        return true;
      } catch (error) {
        if (isElectronObjectDestroyedError(error)) return false;
        throw error;
      }
    },
  };
}

export interface TelegramWindowLifecycleTarget {
  readonly webContents: {
    on(event: string, listener: (...args: unknown[]) => void): unknown;
  };
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface TelegramEditorLifecycleGateway {
  unregisterEditor(windowId?: number): void;
  getStatus(): unknown;
}

/**
 * Wires window/WebContents teardown, reload, navigation, and resync for the Telegram editor
 * registration so that:
 * 1. Delivery target is retired BEFORE `unregisterEditor` emits status (preventing `Object has been destroyed`).
 * 2. Teardown uses the immutable `windowId` captured at attach time, never dereferencing a destroyed window.
 * 3. Late events from an old window cannot retire or unregister a replacement window.
 * 4. A prevented `close` event does NOT retire the window.
 * 5. A newly loaded trusted renderer receives a fresh status resync on `did-finish-load`.
 */
export function attachTelegramEditorWindowLifecycle(input: {
  readonly win: TelegramWindowLifecycleTarget;
  readonly handle: AttachedMainWindowHandle;
  readonly delivery: TrustedMainWindowDelivery;
  readonly gateway: TelegramEditorLifecycleGateway;
  readonly statusEventChannel: string;
  readonly onWindowTeardown?: () => void;
}): {
  readonly retireForTeardown: () => void;
  readonly retireForNavigation: () => void;
} {
  let tornDown = false;

  const retireForTeardown = (): void => {
    if (tornDown) return;
    tornDown = true;
    const retiredCurrent = input.handle.retireWindow();
    if (retiredCurrent) {
      input.onWindowTeardown?.();
    }
    // Always pass the immutable windowId so gateway only unregisters if this window owns registration.
    input.gateway.unregisterEditor(input.handle.windowId);
  };

  const retireForNavigation = (): void => {
    if (tornDown) return;
    const advanced = input.handle.retirePage();
    if (!advanced) return;
    input.gateway.unregisterEditor(input.handle.windowId);
  };

  input.win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame === true && isInPlace !== true) {
      retireForNavigation();
    }
  });
  input.win.webContents.on('did-start-loading', () => {
    retireForNavigation();
  });
  input.win.webContents.on('render-process-gone', () => {
    retireForTeardown();
  });
  input.win.webContents.on('destroyed', () => {
    retireForTeardown();
  });
  input.win.on('closed', () => {
    retireForTeardown();
  });
  input.win.webContents.on('did-finish-load', () => {
    if (tornDown || !input.handle.isCurrentWindow()) return;
    input.delivery.sendToCurrentMainFrame(input.statusEventChannel, input.gateway.getStatus());
  });

  return { retireForTeardown, retireForNavigation };
}
