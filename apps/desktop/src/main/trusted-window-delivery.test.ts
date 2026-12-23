import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { LocalDatabase } from '../store/local-database.js';
import { SqliteTelegramStateStore } from '../store/telegram-state.js';
import {
  createElectronSecretStore,
  type SafeStorageLike,
} from './secrets/electron-secret-store.js';
import { createTelegramGateway } from './telegram/gateway.js';
import { isProfileSettingsMainFrame } from './profile-settings-bridge.js';
import {
  attachTelegramEditorWindowLifecycle,
  createTrustedMainWindowDelivery,
  isElectronObjectDestroyedError,
} from './trusted-window-delivery.js';

interface FakeFrame {
  routingId: number;
  url: string;
  detached: boolean;
  destroyed: boolean;
  isDestroyed: () => boolean;
  send: ReturnType<typeof vi.fn>;
}

interface FakeWindowHarness {
  readonly win: EventEmitter & {
    readonly id: number;
    readonly webContents: EventEmitter & {
      readonly id: number;
      readonly mainFrame: FakeFrame;
      isDestroyed: () => boolean;
      getURL: () => string;
    };
    isDestroyed: () => boolean;
  };
  readonly frame: FakeFrame;
  markWindowDestroyed: () => void;
  markWebContentsDestroyed: () => void;
  markFrameDetached: () => void;
  throwOnWebContentsAccess: () => void;
  throwOnMainFrameAccess: () => void;
  throwOnIdAccess: () => void;
  throwOnSend: (err: Error) => void;
}

function createFakeWindow(
  options: {
    windowId?: number;
    webContentsId?: number;
    frameId?: number;
    url?: string;
  } = {},
): FakeWindowHarness {
  const windowId = options.windowId ?? 1;
  const webContentsId = options.webContentsId ?? 10;
  let winDestroyed = false;
  let wcDestroyed = false;
  let throwWc = false;
  let throwMf = false;
  let throwId = false;

  const frame: FakeFrame = {
    routingId: options.frameId ?? 100,
    url: options.url ?? 'joy-media-app://renderer/index.html',
    detached: false,
    destroyed: false,
    isDestroyed: () => frame.destroyed,
    send: vi.fn(),
  };

  const wcEmitter = new EventEmitter();
  const webContents = Object.assign(wcEmitter, {
    id: webContentsId,
    isDestroyed: () => wcDestroyed,
    getURL: () => frame.url,
  }) as EventEmitter & {
    readonly id: number;
    readonly mainFrame: FakeFrame;
    isDestroyed: () => boolean;
    getURL: () => string;
  };
  Object.defineProperty(webContents, 'mainFrame', {
    configurable: true,
    get() {
      if (throwMf) throw new TypeError('Object has been destroyed');
      return frame;
    },
  });

  const winEmitter = new EventEmitter();
  const win = Object.assign(winEmitter, {
    isDestroyed: () => winDestroyed,
  }) as unknown as FakeWindowHarness['win'];
  Object.defineProperty(win, 'id', {
    configurable: true,
    get() {
      if (throwId) throw new TypeError('Object has been destroyed');
      return windowId;
    },
  });
  Object.defineProperty(win, 'webContents', {
    configurable: true,
    get() {
      if (throwWc) throw new TypeError('Object has been destroyed');
      return webContents;
    },
  });

  return {
    win,
    frame,
    markWindowDestroyed: () => {
      winDestroyed = true;
    },
    markWebContentsDestroyed: () => {
      wcDestroyed = true;
    },
    markFrameDetached: () => {
      frame.detached = true;
    },
    throwOnWebContentsAccess: () => {
      throwWc = true;
    },
    throwOnMainFrameAccess: () => {
      throwMf = true;
    },
    throwOnIdAccess: () => {
      throwId = true;
    },
    throwOnSend: (err: Error) => {
      frame.send.mockImplementation(() => {
        throw err;
      });
    },
  };
}

function createGatewayForLifecycleTest(onStatusChange: (status: unknown) => void) {
  const localDb = new LocalDatabase({ filePath: ':memory:' });
  const stateDb = new DatabaseSync(':memory:');
  const stateStore = new SqliteTelegramStateStore(stateDb);
  const safeStorage: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, ''),
  };
  const secretStore = createElectronSecretStore(localDb, safeStorage);
  return createTelegramGateway({
    profileId: 'test-profile',
    stateStore,
    secretStore,
    safeStorage,
    packagedOnlyOrigins: true,
    onStatusChange,
  });
}

describe('TrustedMainWindowDelivery & Telegram editor teardown safety', () => {
  it('reproduces and prevents the BrowserWindow-alive / WebContents-destroyed shutdown crash without touching win.id', () => {
    let shuttingDown = false;
    const delivery = createTrustedMainWindowDelivery({
      isShuttingDown: () => shuttingDown,
      packagedOnlyOrigins: true,
    });
    const fake = createFakeWindow({ windowId: 7, webContentsId: 70, frameId: 700 });
    const handle = delivery.attachWindow(fake.win);

    const statusCalls: unknown[] = [];
    const gateway = createGatewayForLifecycleTest((status) => {
      statusCalls.push(status);
      delivery.sendToCurrentMainFrame('joy-desktop-telegram-status', status);
    });

    const onWindowTeardown = vi.fn();
    attachTelegramEditorWindowLifecycle({
      win: fake.win,
      handle,
      delivery,
      gateway,
      statusEventChannel: 'joy-desktop-telegram-status',
      onWindowTeardown,
    });

    const bound = delivery.bindMainFrame(
      { sender: fake.win.webContents, senderFrame: fake.frame },
      { expectedOrigin: 'joy-media-app://renderer', packagedOnlyOrigins: true },
    );
    expect(bound).toBeDefined();

    const reg = gateway.registerEditor({
      windowId: bound!.windowId,
      frameId: bound!.frameId,
      origin: bound!.origin,
      isMainFrame: true,
      sendRequest: (req) => bound!.send('joy-desktop-telegram-channel-request', req),
    });
    expect(reg.ok).toBe(true);
    fake.frame.send.mockClear();

    // Simulate Electron close race: BrowserWindow.isDestroyed() is STILL false,
    // while webContents/mainFrame/id getters throw `TypeError: Object has been destroyed`.
    fake.markWebContentsDestroyed();
    fake.throwOnMainFrameAccess();
    fake.throwOnIdAccess();
    fake.throwOnSend(new TypeError('Object has been destroyed'));

    // WebContents 'destroyed' fires before 'closed' and before shuttingDown becomes true.
    expect(() => fake.win.webContents.emit('destroyed')).not.toThrow();
    expect(onWindowTeardown).toHaveBeenCalledTimes(1);
    expect(gateway.getStatus().editorRegistered).toBe(false);
    expect(fake.frame.send).not.toHaveBeenCalled();

    // Repeated teardown signals (closed, render-process-gone, destroyed again) are idempotent.
    expect(() => fake.win.emit('closed')).not.toThrow();
    expect(() => fake.win.webContents.emit('render-process-gone')).not.toThrow();
    expect(onWindowTeardown).toHaveBeenCalledTimes(1);
    shuttingDown = true;
    expect(delivery.sendToCurrentMainFrame('joy-desktop-telegram-status', {})).toBe(false);
  });

  it('drops stale status pushes safely when frame detaches or send throws Object has been destroyed, while preserving genuine errors', () => {
    const delivery = createTrustedMainWindowDelivery({
      isShuttingDown: () => false,
      packagedOnlyOrigins: true,
    });
    const fake = createFakeWindow();
    delivery.attachWindow(fake.win);

    // Detached frame returns false without throwing.
    fake.markFrameDetached();
    expect(delivery.sendToCurrentMainFrame('ch', { ok: true })).toBe(false);

    // Reattach and simulate send throwing Electron destroyed error -> returns false.
    fake.frame.detached = false;
    fake.throwOnSend(new TypeError('Object has been destroyed'));
    expect(delivery.sendToCurrentMainFrame('ch', { ok: true })).toBe(false);

    // Genuine non-destruction error is NOT swallowed!
    fake.throwOnSend(new RangeError('Synthetic serialization bug'));
    expect(() => delivery.sendToCurrentMainFrame('ch', { ok: true })).toThrow(
      'Synthetic serialization bug',
    );
  });

  it('does not disable a live window on prevented close and resyncs status after reload/navigation', () => {
    const delivery = createTrustedMainWindowDelivery({
      isShuttingDown: () => false,
      packagedOnlyOrigins: true,
    });
    const fake = createFakeWindow({ windowId: 3, webContentsId: 30, frameId: 300 });
    const handle = delivery.attachWindow(fake.win);
    const gateway = createGatewayForLifecycleTest((status) => {
      delivery.sendToCurrentMainFrame('joy-desktop-telegram-status', status);
    });

    attachTelegramEditorWindowLifecycle({
      win: fake.win,
      handle,
      delivery,
      gateway,
      statusEventChannel: 'joy-desktop-telegram-status',
    });

    const bound1 = delivery.bindMainFrame(
      { sender: fake.win.webContents, senderFrame: fake.frame },
      { expectedOrigin: 'joy-media-app://renderer', packagedOnlyOrigins: true },
    );
    expect(bound1).toBeDefined();
    gateway.registerEditor({
      windowId: bound1!.windowId,
      frameId: bound1!.frameId,
      origin: bound1!.origin,
      isMainFrame: true,
      sendRequest: (req) => bound1!.send('joy-desktop-telegram-channel-request', req),
    });

    // Prevented close emits 'close' only (not 'closed'/'destroyed') -> window stays alive!
    fake.win.emit('close', { preventDefault: vi.fn() });
    expect(handle.isCurrentWindow()).toBe(true);
    expect(gateway.getStatus().editorRegistered).toBe(true);
    expect(bound1!.send('joy-desktop-acp-stream-event', { kind: 'ok' })).toBe(true);

    // Reload/navigation retires the old page generation and unregisters old editor,
    // without retiring the window itself.
    fake.win.webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html',
      false,
      true,
    );
    expect(gateway.getStatus().editorRegistered).toBe(false);
    expect(bound1!.send('joy-desktop-acp-stream-event', { kind: 'stale' })).toBe(false);
    expect(handle.isCurrentWindow()).toBe(true);

    // When the new trusted page finishes loading, current status is resynced to the main frame.
    fake.frame.send.mockClear();
    fake.win.webContents.emit('did-finish-load');
    expect(fake.frame.send).toHaveBeenCalledWith(
      'joy-desktop-telegram-status',
      expect.objectContaining({ editorRegistered: false }),
    );
  });

  it('prevents late teardown events from an old window from disabling or unregistering a replacement window', () => {
    const delivery = createTrustedMainWindowDelivery({
      isShuttingDown: () => false,
      packagedOnlyOrigins: true,
    });
    const gateway = createGatewayForLifecycleTest((status) => {
      delivery.sendToCurrentMainFrame('joy-desktop-telegram-status', status);
    });

    const win1 = createFakeWindow({ windowId: 1, webContentsId: 11, frameId: 111 });
    const handle1 = delivery.attachWindow(win1.win);
    attachTelegramEditorWindowLifecycle({
      win: win1.win,
      handle: handle1,
      delivery,
      gateway,
      statusEventChannel: 'joy-desktop-telegram-status',
    });

    const bound1 = delivery.bindMainFrame(
      { sender: win1.win.webContents, senderFrame: win1.frame },
      { expectedOrigin: 'joy-media-app://renderer', packagedOnlyOrigins: true },
    )!;
    gateway.registerEditor({
      windowId: bound1.windowId,
      frameId: bound1.frameId,
      origin: bound1.origin,
      isMainFrame: true,
      sendRequest: (req) => bound1.send('joy-desktop-telegram-channel-request', req),
    });

    // Replacement window attaches and registers.
    const win2 = createFakeWindow({ windowId: 2, webContentsId: 22, frameId: 222 });
    const handle2 = delivery.attachWindow(win2.win);
    attachTelegramEditorWindowLifecycle({
      win: win2.win,
      handle: handle2,
      delivery,
      gateway,
      statusEventChannel: 'joy-desktop-telegram-status',
    });
    const bound2 = delivery.bindMainFrame(
      { sender: win2.win.webContents, senderFrame: win2.frame },
      { expectedOrigin: 'joy-media-app://renderer', packagedOnlyOrigins: true },
    )!;
    gateway.registerEditor({
      windowId: bound2.windowId,
      frameId: bound2.frameId,
      origin: bound2.origin,
      isMainFrame: true,
      sendRequest: (req) => bound2.send('joy-desktop-telegram-channel-request', req),
    });

    // Late destroyed/closed events from win1 must NOT affect win2 or unregister win2!
    win1.markWebContentsDestroyed();
    win1.throwOnIdAccess();
    win1.win.webContents.emit('destroyed');
    win1.win.emit('closed');

    expect(handle2.isCurrentWindow()).toBe(true);
    expect(gateway.getStatus().editorRegistered).toBe(true);
    // Late output from bound1 cannot target win2!
    expect(bound1.send('joy-desktop-agent-stream-v1-event', { stale: true })).toBe(false);
    expect(win2.frame.send).not.toHaveBeenCalledWith('joy-desktop-agent-stream-v1-event', {
      stale: true,
    });
    // Live output on bound2 still works!
    expect(bound2.send('joy-desktop-agent-stream-v1-event', { fresh: true })).toBe(true);
  });

  it('guards isProfileSettingsMainFrame against destroyed WebContents/Window getters', () => {
    const fake = createFakeWindow();
    fake.throwOnMainFrameAccess();
    expect(
      isProfileSettingsMainFrame(
        { sender: fake.win.webContents, senderFrame: fake.frame },
        fake.win,
      ),
    ).toBe(false);
    expect(isElectronObjectDestroyedError(new TypeError('Object has been destroyed'))).toBe(true);
    expect(
      isElectronObjectDestroyedError(new TypeError('Cannot read properties of undefined')),
    ).toBe(false);
  });
});
