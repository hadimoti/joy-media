import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  userData: '',
  sessionData: '',
  storagePath: '' as string | null,
  defaultSession: {} as object,
}));

vi.mock('electron', () => ({
  app: {
    isReady: () => true,
    getPath: (name: string) => (name === 'userData' ? host.userData : host.sessionData),
  },
  session: {
    get defaultSession() {
      return host.defaultSession;
    },
  },
}));

import {
  closeBrowserCaptureContext,
  isBrowserCaptureContextCurrent,
  observeBrowserCaptureContext,
} from './browser-capture-context.js';

class Contents extends EventEmitter {
  mainFrame = { url: 'joy-media-app://renderer/index.html' };
  session = host.defaultSession;
  isDestroyed = () => false;
}

class Window extends EventEmitter {
  webContents = new Contents();
  isDestroyed = () => false;
}

function request(window: Window) {
  return {
    sender: window.webContents,
    senderFrame: window.webContents.mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function observe(event: IpcMainInvokeEvent, window: Window | undefined) {
  return observeBrowserCaptureContext(event, window as unknown as BrowserWindow | undefined);
}

let root: string;
let window: Window;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'joy-port02-context-unit-'));
  host.userData = join(root, 'profile');
  mkdirSync(host.userData);
  host.sessionData = host.userData;
  host.storagePath = host.userData;
  host.defaultSession = { getStoragePath: () => host.storagePath };
  window = new Window();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('browser capture context observations', () => {
  it('keeps its process-local handle in main and never verifies renderer data or persistent identity', () => {
    const result = observe(request(window), window);
    expect(result).toMatchObject({
      status: 'observed',
      capture: 'unverified',
      persistentIdentity: 'unsupported',
      backup: false,
      migrationEligible: false,
    });
    if (result.status !== 'observed') throw new Error('expected a disposable context');
    expect(isBrowserCaptureContextCurrent(result.handle)).toBe(true);
    expect(isBrowserCaptureContextCurrent({})).toBe(false);
    expect(isBrowserCaptureContextCurrent(JSON.parse(JSON.stringify(result.handle)))).toBe(false);
    expect(JSON.stringify(result)).not.toContain(root);
    closeBrowserCaptureContext(result.handle);
    expect(isBrowserCaptureContextCurrent(result.handle)).toBe(false);
  });

  it('rejects a different window, a subframe, and a non-packaged origin', () => {
    const other = new Window();
    expect(observe(request(other), window).status).toBe('unsupported');
    expect(
      observe(
        {
          ...request(window),
          senderFrame: { ...window.webContents.mainFrame },
        } as unknown as IpcMainInvokeEvent,
        window,
      ).status,
    ).toBe('unsupported');
    window.webContents.mainFrame.url = 'http://localhost:5173/';
    expect(observe(request(window), window).status).toBe('unsupported');
    window.webContents.mainFrame.url = 'joy-media-app://other/index.html';
    expect(observe(request(window), window).status).toBe('unsupported');
    expect(observe(request(window), undefined).status).toBe('unsupported');
  });

  it('rejects alternate, memory-only, mismatched, and unreadable profile paths', () => {
    window.webContents.session = {};
    expect(observe(request(window), window).status).toBe('unsupported');
    window.webContents.session = host.defaultSession;
    host.storagePath = null;
    expect(observe(request(window), window).status).toBe('unsupported');
    const other = join(root, 'other');
    mkdirSync(other);
    host.storagePath = other;
    expect(observe(request(window), window).status).toBe('unsupported');
    host.storagePath = host.userData;
    host.sessionData = other;
    expect(observe(request(window), window).status).toBe('unsupported');
    host.sessionData = join(root, 'private-nonexistent');
    const result = observe(request(window), window);
    expect(result.status).toBe('unsupported');
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it('invalidates an observation on navigation or replacement of its profile directory', () => {
    const first = observe(request(window), window);
    if (first.status !== 'observed') throw new Error('expected a disposable context');
    window.webContents.emit('did-start-navigation');
    expect(isBrowserCaptureContextCurrent(first.handle)).toBe(false);

    const second = observe(request(window), window);
    if (second.status !== 'observed') throw new Error('expected a disposable context');
    renameSync(host.userData, join(root, 'old-profile'));
    mkdirSync(host.userData);
    expect(isBrowserCaptureContextCurrent(second.handle)).toBe(false);
    closeBrowserCaptureContext(second.handle);
  });

  it('invalidates on renderer destruction and never includes exception details', () => {
    const result = observe(request(window), window);
    if (result.status !== 'observed') throw new Error('expected a disposable context');
    window.webContents.emit('render-process-gone');
    expect(isBrowserCaptureContextCurrent(result.handle)).toBe(false);
    host.defaultSession = {
      getStoragePath: () => {
        throw new Error('private fixture information');
      },
    };
    window.webContents.session = host.defaultSession;
    expect(JSON.stringify(observe(request(window), window))).not.toContain('private');
    expect(observe(request(window), window).status).toBe('unsupported');
  });
});
