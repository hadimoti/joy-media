import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  createProjectFolder,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import {
  createEmptyEditorProject,
  DEFAULT_TEXT_STYLE_V1,
  emptyLookInstancesDocument,
} from '@joy-media/project-schema';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRequestRegistry, cancelWhenPageGoes } from './agent-requests.js';
import {
  createDesktopSkillCoordinator,
  createJoyMcpStdioClient,
  DesktopSkillSessionError,
  type JoyMcpStdioClient,
} from './agent-skill-session.js';

describe('AgentRequestRegistry', () => {
  it('refuses an id that is already in use, rather than sharing it', () => {
    const calls = new AgentRequestRegistry();

    expect(calls.begin('call-1')).toBeInstanceOf(AbortController);
    expect(calls.begin('call-1')).toBeUndefined();
  });

  it('removes only the call it finished, so an older call cannot take a newer one out', () => {
    const calls = new AgentRequestRegistry();
    const older = calls.begin('call-1');
    if (older === undefined) throw new Error('expected the older call');
    calls.finish('call-1', older);
    const newer = calls.begin('call-1');
    if (newer === undefined) throw new Error('expected the newer call');

    // The older call finishes again. It must not remove the newer call.
    calls.finish('call-1', older);

    expect(calls.cancel('call-1')).toBe(true);
    expect(newer.signal.aborted).toBe(true);
  });

  it('cancels a named call, and every call in progress when the page reloads', () => {
    const calls = new AgentRequestRegistry();
    const first = calls.begin('a');
    const second = calls.begin('b');
    if (first === undefined || second === undefined) throw new Error('expected both calls');

    expect(calls.cancel('a')).toBe(true);
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);

    calls.cancelAll();

    expect(second.signal.aborted).toBe(true);
    expect(calls.cancel('b')).toBe(false);
  });

  it('bounds local settlement records and clears them with the retiring page', () => {
    const calls = new AgentRequestRegistry();
    const scope = { page: {}, attempt: 'old-attempt' };
    for (let index = 0; index < 257; index += 1) {
      const requestId = `attempt-${index}`;
      calls.finish(requestId, calls.begin(requestId, scope)!);
    }
    expect(calls.cancelAcknowledged('attempt-0', scope)).toEqual({
      version: 1,
      match: 'unknown',
      abortDispatched: false,
    });
    expect(calls.cancelAcknowledged('attempt-256', scope)).toEqual({
      version: 1,
      match: 'settled',
      abortDispatched: false,
    });
    const newer = { ...scope, attempt: 'new-attempt' };
    const controller = calls.begin('attempt-256', newer)!;
    expect(calls.cancelAcknowledged('attempt-256', scope).match).toBe('unknown');
    expect(controller.signal.aborted).toBe(false);
    calls.cancelAll();
    expect(controller.signal.aborted).toBe(true);
    calls.finish('attempt-256', controller);
    expect(calls.cancelAcknowledged('attempt-256', newer).match).toBe('unknown');
    expect(calls.cancelAcknowledged('attempt-255', scope).match).toBe('unknown');
  });

  it.each([
    [
      'top-level main-frame did-start-navigation',
      (webContents: EventEmitter) =>
        webContents.emit(
          'did-start-navigation',
          {},
          'joy-media-app://renderer/index.html',
          false,
          true,
        ),
    ],
    ['render-process-gone', (webContents: EventEmitter) => webContents.emit('render-process-gone')],
    ['destroyed', (webContents: EventEmitter) => webContents.emit('destroyed')],
  ])('ends every call in progress when the page emits %s', (_label, trigger) => {
    const calls = new AgentRequestRegistry();
    const webContents = new EventEmitter();
    const browserWindow = Object.assign(new EventEmitter(), { webContents });
    cancelWhenPageGoes(calls, browserWindow);
    const call = calls.begin('call-1');
    if (call === undefined) throw new Error('expected the call');

    trigger(webContents);

    expect(call.signal.aborted).toBe(true);
    expect(calls.cancel('call-1')).toBe(false);
  });

  it('ignores subframe did-start-loading, subframe navigation, and in-place navigation while aborting real top-level main-frame navigation (P1-1)', () => {
    const calls = new AgentRequestRegistry();
    const webContents = new EventEmitter();
    const browserWindow = Object.assign(new EventEmitter(), { webContents });
    cancelWhenPageGoes(calls, browserWindow);
    const call = calls.begin('call-subframe-safe');
    if (call === undefined) throw new Error('expected the call');

    // <iframe srcdoc> mounts emit raw did-start-loading + subframe did-start-navigation
    webContents.emit('did-start-loading');
    webContents.emit('did-start-navigation', {}, 'about:srcdoc', false, false);
    // In-place hash/history navigation on main frame
    webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html#scene',
      true,
      true,
    );

    expect(call.signal.aborted).toBe(false);

    // Real top-level main-frame navigation MUST cancel the call
    webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html',
      false,
      true,
    );
    expect(call.signal.aborted).toBe(true);
  });

  it('ends every call in progress when the window closes and detaches only owned listeners', () => {
    const calls = new AgentRequestRegistry();
    const webContents = new EventEmitter();
    const browserWindow = Object.assign(new EventEmitter(), { webContents });
    const unrelatedClose = vi.fn();
    const unrelatedNav = vi.fn();
    const unrelatedGone = vi.fn();
    const unrelatedDestroyed = vi.fn();
    browserWindow.on('closed', unrelatedClose);
    webContents.on('did-start-navigation', unrelatedNav);
    webContents.on('render-process-gone', unrelatedGone);
    webContents.on('destroyed', unrelatedDestroyed);

    cancelWhenPageGoes(calls, browserWindow);
    expect(browserWindow.listenerCount('closed')).toBe(2);
    expect(webContents.listenerCount('did-start-navigation')).toBe(2);
    expect(webContents.listenerCount('did-start-loading')).toBe(0);
    expect(webContents.listenerCount('render-process-gone')).toBe(2);
    expect(webContents.listenerCount('destroyed')).toBe(2);

    // Reload cancels active call but keeps listeners attached for subsequent reloads until close.
    const beforeReload = calls.begin('call-reload-1')!;
    webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html',
      false,
      true,
    );
    expect(beforeReload.signal.aborted).toBe(true);
    expect(unrelatedNav).toHaveBeenCalledTimes(1);
    expect(browserWindow.listenerCount('closed')).toBe(2);

    const call = calls.begin('call-1');
    if (call === undefined) throw new Error('expected the call');

    browserWindow.emit('closed');

    expect(call.signal.aborted).toBe(true);
    expect(unrelatedClose).toHaveBeenCalledTimes(1);
    // Owned listeners are detached on close while unrelated listeners remain intact.
    expect(browserWindow.listenerCount('closed')).toBe(1);
    expect(webContents.listenerCount('did-start-navigation')).toBe(1);
    expect(webContents.listenerCount('render-process-gone')).toBe(1);
    expect(webContents.listenerCount('destroyed')).toBe(1);
    webContents.emit('render-process-gone');
    expect(unrelatedGone).toHaveBeenCalledTimes(1);
  });

  it('detaches owned listeners via returned disposer without affecting unrelated listeners or later calls', () => {
    const calls = new AgentRequestRegistry();
    const webContents = new EventEmitter();
    const browserWindow = Object.assign(new EventEmitter(), { webContents });
    const unrelated = vi.fn();
    browserWindow.on('closed', unrelated);

    const dispose = cancelWhenPageGoes(calls, browserWindow);
    expect(browserWindow.listenerCount('closed')).toBe(2);
    expect(webContents.listenerCount('did-start-navigation')).toBe(1);
    expect(webContents.listenerCount('render-process-gone')).toBe(1);
    expect(webContents.listenerCount('destroyed')).toBe(1);

    dispose();
    dispose(); // idempotent

    expect(browserWindow.listenerCount('closed')).toBe(1);
    expect(webContents.listenerCount('did-start-navigation')).toBe(0);
    expect(webContents.listenerCount('render-process-gone')).toBe(0);
    expect(webContents.listenerCount('destroyed')).toBe(0);

    const call = calls.begin('call-after-dispose')!;
    webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html',
      false,
      true,
    );
    browserWindow.emit('closed');
    expect(call.signal.aborted).toBe(false);
    expect(unrelated).toHaveBeenCalledTimes(1);
  });

  it('handles destroyed BrowserWindow webContents getters safely during close teardown', () => {
    const calls = new AgentRequestRegistry();
    const webContents = new EventEmitter();
    let destroyed = false;
    const browserWindow = Object.assign(new EventEmitter(), {
      get webContents() {
        if (destroyed) throw new TypeError('Object has been destroyed');
        return webContents;
      },
    });
    cancelWhenPageGoes(calls, browserWindow);
    const call = calls.begin('call-destroyed')!;

    destroyed = true;
    expect(() => browserWindow.emit('closed')).not.toThrow();
    expect(call.signal.aborted).toBe(true);
    expect(browserWindow.listenerCount('closed')).toBe(0);
    expect(webContents.listenerCount('did-start-navigation')).toBe(0);
    expect(webContents.listenerCount('render-process-gone')).toBe(0);
    expect(webContents.listenerCount('destroyed')).toBe(0);
  });

  it('fences attempts with monotonic generations and retires active attempts on cancel, reload, or account switch (6A-06)', () => {
    const calls = new AgentRequestRegistry();
    const page = {};
    const first = calls.beginAttempt('req-gen-1', { page, profileId: 'prof-a' })!;
    expect(first.generation).toBe(1);
    expect(first.isCurrent()).toBe(true);

    // Account switch immediately retires attempts bound to prof-a without touching prof-b.
    const other = calls.beginAttempt('req-gen-other', { page, profileId: 'prof-b' })!;
    expect(other.generation).toBe(2);
    expect(calls.retireAccount('prof-a')).toBe(1);
    expect(first.isCurrent()).toBe(false);
    expect(first.controller.signal.aborted).toBe(true);
    expect(other.isCurrent()).toBe(true);

    // A fresh attempt reusing req-gen-1 after finish receives a strictly higher generation;
    // the retired first attempt's callbacks/finish cannot affect the new attempt.
    calls.finish('req-gen-1', first.controller);
    const second = calls.beginAttempt('req-gen-1', { page, profileId: 'prof-a' })!;
    expect(second.generation).toBe(3);
    expect(first.isCurrent()).toBe(false);
    expect(second.isCurrent()).toBe(true);

    first.retire('superseded');
    calls.finish('req-gen-1', first.controller);
    expect(second.isCurrent()).toBe(true);

    // Reload retires all active attempts.
    calls.cancelAll();
    expect(second.isCurrent()).toBe(false);
    expect(other.isCurrent()).toBe(false);
  });
});

describe('the desktop entry point', () => {
  it('ends the calls in progress when the main window goes', () => {
    // electron-entry.ts loads Electron, so it cannot be imported here. Its syntax tree must hold the wiring call as a
    // statement: a comment that names the call, or a block comment that holds it, is not one.
    const entry = ts.createSourceFile(
      'electron-entry.ts',
      readFileSync(fileURLToPath(new URL('./electron-entry.ts', import.meta.url)), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    expect(hasWiringCall(entry)).toBe(true);
  });

  it('does not take a commented-out call for the wiring', () => {
    const commented = ts.createSourceFile(
      'sample.ts',
      '/* cancelWhenPageGoes(agentRequests, win); */\n// cancelWhenPageGoes(agentRequests, win);\n',
      ts.ScriptTarget.Latest,
      true,
    );

    expect(hasWiringCall(commented)).toBe(false);
  });
});

/** True when a statement in the tree is the call cancelWhenPageGoes(agentRequests, win). Comments are not nodes. */
function hasWiringCall(node: ts.Node): boolean {
  return isWiringCall(node) || ts.forEachChild(node, hasWiringCall) === true;
}

function isWiringCall(node: ts.Node): boolean {
  if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return false;
  const call = node.expression;
  const names = ['agentRequests', 'win'];
  return (
    ts.isIdentifier(call.expression) &&
    call.expression.text === 'cancelWhenPageGoes' &&
    call.arguments.length === names.length &&
    call.arguments.every(
      (argument, index) => ts.isIdentifier(argument) && argument.text === names[index],
    )
  );
}

const PNG_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Bytes(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = (PNG_CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)]);
  const crc = Buffer.allocUnsafe(4);
  crc.writeUInt32BE(crc32Bytes(body), 0);
  return Buffer.concat([len, body, crc]);
}

function createSolidRgbaPng(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number],
): Buffer {
  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = row + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw, { level: 6 })),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function decodePngPixels(pngBytes: Buffer): {
  readonly width: number;
  readonly height: number;
  readonly raw: Buffer;
} {
  expect(pngBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatParts: Buffer[] = [];
  while (offset + 8 <= pngBytes.length) {
    const length = pngBytes.readUInt32BE(offset);
    const type = pngBytes.subarray(offset + 4, offset + 8).toString('ascii');
    const data = pngBytes.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const raw = inflateSync(Buffer.concat(idatParts));
  expect(width).toBeGreaterThan(0);
  expect(height).toBeGreaterThan(0);
  expect(raw.byteLength).toBe((width * 4 + 1) * height);
  return { width, height, raw };
}

function sha256Of(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('KIT-02-T2 Desktop MCP/IPC skill session coordinator & bilingual smoke workflow', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    while (tempRoots.length > 0) {
      try {
        rmSync(tempRoots.pop()!, { recursive: true, force: true });
      } catch {
        // Safe on Windows transient SQLite cleanup
      }
    }
  });

  it('rejects unidentified, mismatched, non-JOY, or read-only Desktop windows', () => {
    const coordinator = createDesktopSkillCoordinator();
    const browserWindow = Object.assign(new EventEmitter(), { webContents: new EventEmitter() });

    expect(() =>
      coordinator.verifyTargetWindow({
        windowId: 999,
        projectId: 'proj-1',
        requireWritable: false,
      }),
    ).toThrow(expect.objectContaining({ code: 'WINDOW_NOT_IDENTIFIED' }));

    expect(() =>
      coordinator.bindWindow({
        windowId: 10,
        title: 'Untitled Notepad',
        projectId: 'proj-1',
        workspaceState: 'Writable',
        browserWindow,
      }),
    ).toThrow(expect.objectContaining({ code: 'WINDOW_NOT_IDENTIFIED' }));

    coordinator.bindWindow({
      windowId: 10,
      title: 'JOY Media — proj-1',
      projectId: 'proj-1',
      workspaceState: 'Observed',
      browserWindow,
    });

    expect(() =>
      coordinator.verifyTargetWindow({
        windowId: 10,
        projectId: 'other-proj',
        requireWritable: false,
      }),
    ).toThrow(expect.objectContaining({ code: 'PROJECT_MISMATCH' }));

    expect(() =>
      coordinator.verifyTargetWindow({ windowId: 10, projectId: 'proj-1', requireWritable: true }),
    ).toThrow(expect.objectContaining({ code: 'WORKSPACE_READ_ONLY' }));

    coordinator.setWorkspaceState(10, 'Conflict');
    expect(() =>
      coordinator.verifyTargetWindow({ windowId: 10, projectId: 'proj-1', requireWritable: true }),
    ).toThrow(expect.objectContaining({ code: 'WORKSPACE_CONFLICT' }));
  });

  it.each(['did-start-navigation', 'render-process-gone', 'destroyed', 'closed'] as const)(
    'aborts bound MCP operations and invalidates workspace when Desktop emits %s',
    async (lifecycleEvent) => {
      const coordinator = createDesktopSkillCoordinator();
      const webContents = new EventEmitter();
      const browserWindow = Object.assign(new EventEmitter(), { webContents });
      coordinator.bindWindow({
        windowId: 77,
        title: 'JOY Media Desktop',
        projectId: 'proj-live',
        workspaceState: 'Writable',
        browserWindow,
      });

      const fakeClient: JoyMcpStdioClient = {
        initialize: async () => ({}),
        listTools: async () => [],
        close: async () => undefined,
        callTool: (_name, _args, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () =>
                reject(
                  new DesktopSkillSessionError('REQUEST_ABORTED', 'Aborted by window lifecycle.'),
                ),
              { once: true },
            );
          }),
      };

      const pending = coordinator.runWindowBoundMcpCall({
        windowId: 77,
        projectId: 'proj-live',
        requestId: 'req-inflight-1',
        requireWritable: true,
        client: fakeClient,
        toolName: 'joy_edit',
        arguments: {},
      });

      if (lifecycleEvent === 'closed') browserWindow.emit('closed');
      else if (lifecycleEvent === 'did-start-navigation')
        webContents.emit(
          'did-start-navigation',
          {},
          'joy-media-app://renderer/index.html',
          false,
          true,
        );
      else webContents.emit(lifecycleEvent);

      await expect(pending).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
      expect(coordinator.getWindowBinding(77)).toMatchObject({
        active: false,
        workspaceState: 'Unavailable',
      });
      expect(() =>
        coordinator.verifyTargetWindow({
          windowId: 77,
          projectId: 'proj-live',
          requireWritable: false,
        }),
      ).toThrow(expect.objectContaining({ code: 'WINDOW_MISMATCH' }));
      expect(browserWindow.listenerCount('closed')).toBe(0);
      expect(webContents.listenerCount('did-start-navigation')).toBe(0);
      expect(webContents.listenerCount('render-process-gone')).toBe(0);
      expect(webContents.listenerCount('destroyed')).toBe(0);
    },
  );

  it('keeps acpSkillCoordinator active across subframe did-start-loading and in-place navigations (P1-1)', async () => {
    const coordinator = createDesktopSkillCoordinator();
    const webContents = new EventEmitter();
    const browserWindow = Object.assign(new EventEmitter(), { webContents });
    coordinator.bindWindow({
      windowId: 78,
      title: 'JOY Media Desktop',
      projectId: 'proj-live',
      workspaceState: 'Writable',
      browserWindow,
    });

    webContents.emit('did-start-loading');
    webContents.emit('did-start-navigation', {}, 'about:srcdoc', false, false);
    webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html#preview',
      true,
      true,
    );

    expect(coordinator.getWindowBinding(78)).toMatchObject({
      active: true,
      workspaceState: 'Writable',
    });
    await expect(
      coordinator.runWindowBoundOperation({
        windowId: 78,
        projectId: 'proj-live',
        requestId: 'req-still-alive',
        requireWritable: true,
        run: async (signal) => ({ aborted: signal.aborted }),
      }),
    ).resolves.toEqual({ aborted: false });
  });

  it('keeps listener counts constant across repeated rebinds/reloads, retires old requests exactly once, rejects stale bindings, and preserves unrelated listeners', async () => {
    const coordinator = createDesktopSkillCoordinator();
    const webContents = new EventEmitter();
    const browserWindow = Object.assign(new EventEmitter(), {
      webContents,
      isDestroyed: () => false,
    });
    const unrelatedClosed = vi.fn();
    const unrelatedNav = vi.fn();
    const unrelatedGone = vi.fn();
    browserWindow.on('closed', unrelatedClosed);
    webContents.on('did-start-navigation', unrelatedNav);
    webContents.on('render-process-gone', unrelatedGone);

    const warnings: Error[] = [];
    const onWarning = (warning: Error) => warnings.push(warning);
    process.on('warning', onWarning);
    try {
      coordinator.bindWindow({
        windowId: 17,
        title: 'JOY Media — Initial',
        projectId: 'proj-0',
        workspaceState: 'Writable',
        browserWindow,
      });
      expect(browserWindow.listenerCount('closed')).toBe(2);
      expect(webContents.listenerCount('did-start-navigation')).toBe(2);
      expect(webContents.listenerCount('render-process-gone')).toBe(2);

      // Start an in-flight operation on proj-0 and spy on its abort signal.
      let abortCount = 0;
      const inflightOld = coordinator.runWindowBoundOperation({
        windowId: 17,
        projectId: 'proj-0',
        requestId: 'req-old-0',
        requireWritable: true,
        run: (signal) =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              abortCount += 1;
              reject(new Error('aborted'));
            });
          }),
      });

      // Rebind 25 times (simulating repeated project switches) — counts must stay strictly constant.
      for (let i = 1; i <= 25; i += 1) {
        coordinator.bindWindow({
          windowId: 17,
          title: `JOY Media — Project ${i}`,
          projectId: `proj-${i}`,
          workspaceState: 'Writable',
          browserWindow,
        });
      }

      await expect(inflightOld).rejects.toMatchObject({ code: 'PROJECT_SESSION_CLOSED' });
      expect(abortCount).toBe(1);
      expect(browserWindow.listenerCount('closed')).toBe(2);
      expect(webContents.listenerCount('did-start-navigation')).toBe(2);
      expect(webContents.listenerCount('render-process-gone')).toBe(2);

      // Stale projectId is rejected while the latest binding works cleanly.
      expect(() =>
        coordinator.verifyTargetWindow({
          windowId: 17,
          projectId: 'proj-0',
          requireWritable: false,
        }),
      ).toThrow(expect.objectContaining({ code: 'PROJECT_MISMATCH' }));
      await expect(
        coordinator.runWindowBoundOperation({
          windowId: 17,
          projectId: 'proj-25',
          requestId: 'req-current-25',
          requireWritable: true,
          run: async (signal) => ({ aborted: signal.aborted, projectId: 'proj-25' }),
        }),
      ).resolves.toEqual({ aborted: false, projectId: 'proj-25' });

      // Simulate 6 reload cycles: each top-level did-start-navigation detaches owned listeners, rebind re-attaches exactly 1 each.
      for (let r = 0; r < 6; r += 1) {
        let reloadAbortCount = 0;
        const reloadOp = coordinator.runWindowBoundOperation({
          windowId: 17,
          projectId: 'proj-25',
          requestId: `req-reload-${r}`,
          requireWritable: true,
          run: (signal) =>
            new Promise<void>((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                reloadAbortCount += 1;
                reject(new Error('reloaded'));
              });
            }),
        });
        webContents.emit(
          'did-start-navigation',
          {},
          'joy-media-app://renderer/index.html',
          false,
          true,
        );
        await expect(reloadOp).rejects.toMatchObject({ code: 'PROJECT_SESSION_CLOSED' });
        expect(reloadAbortCount).toBe(1);
        expect(browserWindow.listenerCount('closed')).toBe(1);
        expect(webContents.listenerCount('did-start-navigation')).toBe(1);
        expect(webContents.listenerCount('render-process-gone')).toBe(1);

        coordinator.bindWindow({
          windowId: 17,
          title: 'JOY Media — Reloaded',
          projectId: 'proj-25',
          workspaceState: 'Writable',
          browserWindow,
        });
        expect(browserWindow.listenerCount('closed')).toBe(2);
        expect(webContents.listenerCount('did-start-navigation')).toBe(2);
        expect(webContents.listenerCount('render-process-gone')).toBe(2);
      }

      // Renderer crash retires active binding once, detaches owned listeners, and preserves unrelated listeners.
      let crashAbortCount = 0;
      const crashOp = coordinator.runWindowBoundOperation({
        windowId: 17,
        projectId: 'proj-25',
        requestId: 'req-crash',
        requireWritable: true,
        run: (signal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              crashAbortCount += 1;
              reject(new Error('crashed'));
            });
          }),
      });
      webContents.emit('render-process-gone');
      await expect(crashOp).rejects.toMatchObject({ code: 'PROJECT_SESSION_CLOSED' });
      expect(crashAbortCount).toBe(1);
      expect(coordinator.getWindowBinding(17)?.active).toBe(false);
      expect(browserWindow.listenerCount('closed')).toBe(1);
      expect(webContents.listenerCount('did-start-navigation')).toBe(1);
      expect(webContents.listenerCount('render-process-gone')).toBe(1);

      // Rebind after recovery and then close the window: all owned listeners detach, unrelated ones remain and fire.
      coordinator.bindWindow({
        windowId: 17,
        title: 'JOY Media — Recovered',
        projectId: 'proj-26',
        workspaceState: 'Writable',
        browserWindow,
      });
      let closeAbortCount = 0;
      const closeOp = coordinator.runWindowBoundOperation({
        windowId: 17,
        projectId: 'proj-26',
        requestId: 'req-close',
        requireWritable: true,
        run: (signal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              closeAbortCount += 1;
              reject(new Error('closed'));
            });
          }),
      });
      browserWindow.emit('closed');
      await expect(closeOp).rejects.toMatchObject({ code: 'PROJECT_SESSION_CLOSED' });
      expect(closeAbortCount).toBe(1);
      expect(abortCount).toBe(1);
      expect(coordinator.getWindowBinding(17)?.active).toBe(false);
      expect(browserWindow.listenerCount('closed')).toBe(1);
      expect(webContents.listenerCount('did-start-navigation')).toBe(1);
      expect(webContents.listenerCount('render-process-gone')).toBe(1);
      expect(unrelatedNav).toHaveBeenCalledTimes(6);
      expect(unrelatedGone).toHaveBeenCalledTimes(1);
      expect(unrelatedClosed).toHaveBeenCalledTimes(1);
      expect(warnings.filter((w) => w.name === 'MaxListenersExceededWarning')).toEqual([]);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('executes a bilingual EN/FA title edit via local MCP, renders & decodes output while preserving originals, and cleanly undoes', async () => {
    const cliBundle = fileURLToPath(
      new URL('../../../../apps/cli/dist/joy-media-bundle.mjs', import.meta.url),
    );
    if (!existsSync(cliBundle)) {
      throw new Error(`Built CLI bundle missing for Desktop MCP smoke test: ${cliBundle}`);
    }

    const root = mkdtempSync(join(tmpdir(), 'joy-kit02-desktop-smoke-'));
    tempRoots.push(root);
    const envHome = join(root, 'env-home');
    const projectsRoot = join(root, 'projects');
    const outputRoot = join(root, 'outputs');
    const sqlitePath = join(root, 'desktop-smoke.sqlite3');
    mkdirSync(envHome, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(outputRoot, { recursive: true });

    const projectId = 'proj-kit02-bilingual';
    const initialTitle = 'Initial Studio Title';
    const bilingualTitle = 'JOY Studio — استودیو جوی';
    const pair = createEmptyEditorProject({
      projectId,
      title: 'Desktop Bilingual Smoke',
      now: '2026-12-10T00:00:00.000Z',
      width: 320,
      height: 180,
      fps: 30,
      durationUs: 4_000_000,
    });
    const visual = {
      ...pair.visual,
      visualObjects: {
        ...pair.visual.visualObjects,
        'title-1': {
          id: 'title-1',
          kind: 'text' as const,
          transform: {
            x: 160,
            y: 90,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            anchorX: 0.5,
            anchorY: 0.5,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
          text: initialTitle,
          textStyle: {
            ...DEFAULT_TEXT_STYLE_V1,
            fontFamily: 'Vazirmatn',
            fontSizePx: 24,
            fill: { kind: 'solid' as const, color: '#ffffff' },
          },
        },
      },
    };

    const folderResult = await createProjectFolder(projectsRoot, 'Desktop Smoke', projectId);
    if (!folderResult.ok) throw new Error(folderResult.message);
    const folderRoot = folderResult.value.root;
    const store = new SqliteProjectHeadStore(folderResult.value.databasePath);
    let rev1 = '';
    try {
      rev1 = store.commit({
        projectId,
        requestKey: 'seed-kit02-smoke',
        expectedRevision: null,
        bundle: {
          timeline: pair.timeline,
          visual,
          lookInstances: emptyLookInstancesDocument(projectId),
        },
        policyDigest: 'kit02-seed',
        operationDigest: 'seed-1',
      }).resultingRevision;
    } finally {
      store.close();
      await folderResult.value.close();
    }

    const originalMediaPath = join(folderRoot, 'media', 'original-still.png');
    mkdirSync(join(folderRoot, 'media'), { recursive: true });
    const originalMediaBytes = createSolidRgbaPng(16, 16, [244, 183, 47, 255]);
    writeFileSync(originalMediaPath, originalMediaBytes);
    const originalMediaSha256 = sha256Of(originalMediaBytes);

    const browserWindow = Object.assign(new EventEmitter(), { webContents: new EventEmitter() });
    const coordinator = createDesktopSkillCoordinator();
    coordinator.bindWindow({
      windowId: 404,
      title: 'JOY Media — Desktop Bilingual Smoke',
      projectId,
      projectFolder: folderRoot,
      workspaceState: 'Writable',
      browserWindow,
    });

    const client = createJoyMcpStdioClient({
      command: process.execPath,
      args: [
        cliBundle,
        'mcp',
        '--projects-root',
        projectsRoot,
        '--output-root',
        outputRoot,
        '--sqlite-path',
        sqlitePath,
      ],
      cwd: root,
      env: {
        ...process.env,
        USERPROFILE: envHome,
        HOME: envHome,
        APPDATA: join(envHome, 'AppData', 'Roaming'),
        LOCALAPPDATA: join(envHome, 'AppData', 'Local'),
        JOY_MEDIA_HOME: join(envHome, '.joy-media'),
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
      },
    });

    try {
      const init = await client.initialize({ name: 'joy-desktop-smoke', version: '1.1.4' });
      expect(init).toMatchObject({
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'joy-media', version: '1.2.5' },
      });
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toContain('joy_edit');

      const opened = await coordinator.runWindowBoundMcpCall({
        windowId: 404,
        projectId,
        requestId: 'open-1',
        requireWritable: false,
        client,
        toolName: 'joy_project_open',
        arguments: { projectPath: folderRoot },
      });
      expect(opened).toMatchObject({ projectId, revision: rev1, sourceKind: 'joyproj-folder' });

      const prePngPath = join(outputRoot, 'pre-edit.png');
      await coordinator.runWindowBoundMcpCall({
        windowId: 404,
        projectId,
        requestId: 'render-pre',
        requireWritable: false,
        client,
        toolName: 'joy_render',
        arguments: {
          projectId,
          expectedRevision: rev1,
          idempotencyKey: 'desktop-smoke-render-pre',
          preset: 'png',
          outputPath: prePngPath,
          timeUs: 0,
        },
      });
      const preDecoded = decodePngPixels(readFileSync(prePngPath));

      const editReceipt = await coordinator.runWindowBoundMcpCall<{ revision: string }>({
        windowId: 404,
        projectId,
        requestId: 'edit-bilingual',
        requireWritable: true,
        client,
        toolName: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: rev1,
          idempotencyKey: 'desktop-smoke-bilingual-edit',
          operation: {
            kind: 'text.setContent',
            objectId: 'title-1',
            content: bilingualTitle,
          },
        },
      });
      const rev2 = editReceipt.revision;
      expect(rev2).not.toBe(rev1);

      // Stale CAS revision transitions Desktop binding to Conflict and stops writes until re-observed
      await expect(
        coordinator.runWindowBoundMcpCall({
          windowId: 404,
          projectId,
          requestId: 'edit-stale',
          requireWritable: true,
          client,
          toolName: 'joy_edit',
          arguments: {
            projectId,
            expectedRevision: rev1,
            idempotencyKey: 'desktop-smoke-stale',
            operation: { kind: 'text.setContent', objectId: 'title-1', content: 'Stale write' },
          },
        }),
      ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
      expect(coordinator.getWindowBinding(404)?.workspaceState).toBe('Conflict');

      coordinator.setWorkspaceState(404, 'Writable');
      const inspectedAfterEdit = await coordinator.runWindowBoundMcpCall<{
        visualObjects: Array<{ id: string; text?: string }>;
        revision: string;
      }>({
        windowId: 404,
        projectId,
        requestId: 'inspect-post-edit',
        requireWritable: false,
        client,
        toolName: 'joy_project_inspect',
        arguments: { projectId },
      });
      expect(inspectedAfterEdit.revision).toBe(rev2);
      expect(inspectedAfterEdit.visualObjects.find((obj) => obj.id === 'title-1')?.text).toBe(
        bilingualTitle,
      );

      const postPngPath = join(outputRoot, 'post-edit.png');
      await coordinator.runWindowBoundMcpCall({
        windowId: 404,
        projectId,
        requestId: 'render-post',
        requireWritable: false,
        client,
        toolName: 'joy_render',
        arguments: {
          projectId,
          expectedRevision: rev2,
          idempotencyKey: 'desktop-smoke-render-post',
          preset: 'png',
          outputPath: postPngPath,
          timeUs: 0,
        },
      });
      const postDecoded = decodePngPixels(readFileSync(postPngPath));
      expect(postDecoded.width).toBe(preDecoded.width);
      expect(postDecoded.height).toBe(preDecoded.height);
      expect(postDecoded.raw.equals(preDecoded.raw)).toBe(false);

      const undoReceipt = await coordinator.runWindowBoundMcpCall<{
        revision: string;
        restoredRevision: string;
      }>({
        windowId: 404,
        projectId,
        requestId: 'undo-bilingual',
        requireWritable: true,
        client,
        toolName: 'joy_undo',
        arguments: {
          projectId,
          expectedRevision: rev2,
          idempotencyKey: 'desktop-smoke-bilingual-undo',
        },
      });
      expect(undoReceipt.restoredRevision).toBe(rev1);

      const inspectedAfterUndo = await coordinator.runWindowBoundMcpCall<{
        visualObjects: Array<{ id: string; text?: string }>;
      }>({
        windowId: 404,
        projectId,
        requestId: 'inspect-post-undo',
        requireWritable: false,
        client,
        toolName: 'joy_project_inspect',
        arguments: { projectId },
      });
      expect(inspectedAfterUndo.visualObjects.find((obj) => obj.id === 'title-1')?.text).toBe(
        initialTitle,
      );

      const undoPngPath = join(outputRoot, 'post-undo.png');
      await coordinator.runWindowBoundMcpCall({
        windowId: 404,
        projectId,
        requestId: 'render-undo',
        requireWritable: false,
        client,
        toolName: 'joy_render',
        arguments: {
          projectId,
          expectedRevision: undoReceipt.revision,
          idempotencyKey: 'desktop-smoke-render-undo',
          preset: 'png',
          outputPath: undoPngPath,
          timeUs: 0,
        },
      });
      const undoDecoded = decodePngPixels(readFileSync(undoPngPath));
      expect(undoDecoded.raw.equals(preDecoded.raw)).toBe(true);
      expect(sha256Of(readFileSync(originalMediaPath))).toBe(originalMediaSha256);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('maintains strict non-overlapping FIFO mutual exclusion when a 3rd writer arrives during lock handoff', async () => {
    const coordinator = createDesktopSkillCoordinator();
    const browserWindow = Object.assign(new EventEmitter(), {
      webContents: new EventEmitter(),
      isDestroyed: () => false,
    });
    coordinator.bindWindow({
      windowId: 88,
      title: 'JOY Media — Lock Handoff',
      projectId: 'proj-lock',
      workspaceState: 'Writable',
      browserWindow,
    });

    const events: string[] = [];
    let releaseWriter1!: () => void;
    let releaseWriter2!: () => void;
    const writer1Gate = new Promise<void>((r) => {
      releaseWriter1 = r;
    });
    const writer2Gate = new Promise<void>((r) => {
      releaseWriter2 = r;
    });

    const writer1 = coordinator.runWindowBoundOperation({
      windowId: 88,
      projectId: 'proj-lock',
      requestId: 'req-w1',
      requireWritable: true,
      run: async () => {
        events.push('start:1');
        await writer1Gate;
        events.push('end:1');
        return 'w1';
      },
    });

    const writer2 = coordinator.runWindowBoundOperation({
      windowId: 88,
      projectId: 'proj-lock',
      requestId: 'req-w2',
      requireWritable: true,
      run: async () => {
        events.push('start:2');
        await writer2Gate;
        events.push('end:2');
        return 'w2';
      },
    });

    // Schedule writer 3 immediately on writer1 completion (the microtask gap before writer2 resumes)
    const writer3 = writer1.then(() =>
      coordinator.runWindowBoundOperation({
        windowId: 88,
        projectId: 'proj-lock',
        requestId: 'req-w3',
        requireWritable: true,
        run: async () => {
          events.push('start:3');
          await Promise.resolve();
          events.push('end:3');
          return 'w3';
        },
      }),
    );

    releaseWriter1();
    await new Promise((r) => setTimeout(r, 15));
    // Writer 2 must have started while writer 3 is still blocked behind writer 2
    expect(events).toEqual(['start:1', 'end:1', 'start:2']);

    releaseWriter2();
    const results = await Promise.all([writer1, writer2, writer3]);
    expect(results).toEqual(['w1', 'w2', 'w3']);
    expect(events).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3']);
  });
});
