import { resolve } from 'node:path';
import type * as NodeFs from 'node:fs';
import type * as NodeFsPromises from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startHeadlessRender } from './headless-render.js';

const fake = vi.hoisted(() => ({
  bytes: Buffer.alloc(0),
  offset: 0,
  app: {
    exit: vi.fn(),
    setPath: vi.fn(),
    commandLine: { appendSwitch: vi.fn() },
    whenReady: vi.fn(() => new Promise<void>(() => undefined)),
  },
  existsSync: vi.fn(() => true),
  openSync: vi.fn(() => 42),
  closeSync: vi.fn(),
  fstatSync: vi.fn(),
  readSync: vi.fn(),
  mkdirSync: vi.fn(),
  realpathSync: vi.fn((path: string) => path),
  appendFile: vi.fn().mockResolvedValue(undefined),
  open: vi.fn(),
  writeFile: vi.fn().mockResolvedValue(undefined),
  readSavedProjectHead: vi.fn(),
  readSavedProjectLifecycleFromDatabase: vi.fn(),
  openProjectFolder: vi.fn(),
  withProjectFolderOperation: vi.fn(),
  muxNativeAac: vi.fn(),
  handlers: new Map<string, (event: unknown, value?: unknown) => unknown>(),
  window: {
    webContents: { setWindowOpenHandler: vi.fn(), on: vi.fn() },
    on: vi.fn(),
    loadURL: vi.fn().mockResolvedValue(undefined),
  },
  sandbox: {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    protocol: { handle: vi.fn() },
  },
}));

vi.mock('electron', () => ({
  app: fake.app,
  BrowserWindow: vi.fn(function () {
    return fake.window;
  }),
  ipcMain: {
    handle: (name: string, handler: (event: unknown, value?: unknown) => unknown) =>
      fake.handlers.set(name, handler),
  },
  net: {},
  session: { fromPartition: () => fake.sandbox },
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof NodeFs>()),
  existsSync: fake.existsSync,
  openSync: fake.openSync,
  closeSync: fake.closeSync,
  fstatSync: fake.fstatSync,
  readSync: fake.readSync,
  mkdirSync: fake.mkdirSync,
  realpathSync: fake.realpathSync,
}));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof NodeFsPromises>()),
  appendFile: fake.appendFile,
  open: fake.open,
  writeFile: fake.writeFile,
}));
vi.mock('./native-aac-mux.js', () => ({
  muxNativeAac: fake.muxNativeAac,
  NATIVE_AAC_CLEANUP_UNCONFIRMED: 'Native AAC encoder process cleanup could not be confirmed.',
  NATIVE_AAC_UNAVAILABLE: '',
}));
vi.mock('./window.js', () => ({
  PACKAGED_RENDERER_ORIGIN: 'app://synthetic',
  PACKAGED_RENDERER_SCHEME: 'app',
}));
vi.mock('./local-media-response.js', () => ({ localMediaResponse: vi.fn() }));
vi.mock('@joy-media/project-persistence/desktop', () => ({
  readSavedProjectHead: fake.readSavedProjectHead,
  readSavedProjectLifecycleFromDatabase: fake.readSavedProjectLifecycleFromDatabase,
  resolveNativeProjectOriginal: vi.fn(),
  openProjectFolder: fake.openProjectFolder,
  withProjectFolderOperation: fake.withProjectFolderOperation,
  materializeProjectFolderAsset: vi.fn(),
}));

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const originalArgv = process.argv;

beforeEach(() => {
  fake.writeFile.mockResolvedValue(undefined);
  fake.appendFile.mockResolvedValue(undefined);
  fake.open.mockImplementation(async () => ({
    write: vi.fn(async (_buffer: Uint8Array, _offset = 0, length?: number) => ({
      bytesWritten: length ?? _buffer.byteLength,
      buffer: _buffer,
    })),
    close: vi.fn().mockResolvedValue(undefined),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fake.handlers.clear();
  fake.muxNativeAac.mockReset();
  fake.app.whenReady.mockImplementation(() => new Promise<void>(() => undefined));
  Object.defineProperty(process, 'platform', originalPlatform);
  process.argv = originalArgv;
});

it.each(['already rejected', 'pending during stop'] as const)(
  'does not confirm Linux cleanup when the native encoder is %s',
  async (timing) => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' });
    process.argv = [...originalArgv, '--joy-media-parent-pipe'];
    fake.bytes = Buffer.from(
      JSON.stringify({
        version: 1,
        databasePath: resolve('synthetic.sqlite'),
        projectId: 'synthetic-project',
        expectedRevision: 'revision-1',
        preset: 'custom',
      }),
    );
    fake.offset = 0;
    fake.fstatSync.mockReturnValue({
      isFile: () => true,
      nlink: 1,
      size: fake.bytes.length,
      dev: 1,
      ino: 1,
      mtimeMs: 1,
      ctimeMs: 1,
    });
    fake.readSync.mockImplementation(
      (_fd: number, output: Buffer, offset: number, length: number) => {
        const count = Math.min(length, fake.bytes.length - fake.offset);
        fake.bytes.copy(output, offset, fake.offset, fake.offset + count);
        fake.offset += count;
        return count;
      },
    );
    fake.readSavedProjectHead.mockReturnValue({ revision: 'revision-1', bundle: {} });
    fake.app.whenReady.mockResolvedValue(undefined);
    vi.spyOn(process, 'on').mockReturnValue(process);
    let onEnd: (() => void) | undefined;
    vi.spyOn(process.stdin, 'once').mockImplementation(((event, listener) => {
      if (event === 'end') onEnd = listener as () => void;
      return process.stdin;
    }) as typeof process.stdin.once);
    vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);

    const cleanupError = new Error('Native AAC encoder process cleanup could not be confirmed.');
    if (timing === 'already rejected') fake.muxNativeAac.mockRejectedValue(cleanupError);
    else
      fake.muxNativeAac.mockImplementation(
        (
          _video: string,
          _audio: string,
          _output: string,
          _rate: number,
          _bitrate: number,
          signal: AbortSignal,
        ) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(cleanupError), { once: true });
          }),
      );

    startHeadlessRender(resolve('request.json'), 'synthetic-renderer');
    await vi.waitFor(() =>
      expect(fake.handlers.has('joy.headless-render.native-aac.finish')).toBe(true),
    );
    const event = {
      sender: fake.window.webContents,
      senderFrame: { url: 'app://synthetic/headless-render.html', parent: null },
    };
    fake.handlers.get('joy.headless-render.native-aac.begin')!(event, {
      sampleRate: 48000,
      bitrate: 128000,
      frames: 1,
    });
    await fake.handlers.get('joy.headless-render.append')!(event, new Uint8Array([1]).buffer);
    await fake.handlers.get('joy.headless-render.native-aac.append')!(event, new ArrayBuffer(8));
    const finish = Promise.resolve(
      fake.handlers.get('joy.headless-render.native-aac.finish')!(event),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (timing === 'already rejected') {
      expect(await finish).toBe(cleanupError);
      fake.handlers.get('joy.headless-render.fail')!(event, 'Synthetic failure');
    } else {
      await vi.waitFor(() => expect(fake.muxNativeAac).toHaveBeenCalledOnce());
      expect(onEnd).toBeTypeOf('function');
      onEnd!();
      expect(await finish).toBe(cleanupError);
    }
    await vi.waitFor(() => expect(fake.app.exit).toHaveBeenCalledWith(1));
    const receipt = JSON.parse(fake.writeFile.mock.calls[0]![1] as string) as Record<
      string,
      unknown
    >;
    expect(receipt).toMatchObject({
      version: 1,
      kind: 'error',
      code: 'renderer_cleanup_unconfirmed',
    });
    expect(receipt).not.toHaveProperty('localProcessesStopped');
  },
);

it('stops a Windows headless renderer when its parent pipe ends', async () => {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
  process.argv = [...originalArgv, '--joy-media-parent-pipe'];
  fake.bytes = Buffer.from(
    JSON.stringify({
      version: 1,
      kind: 'probe-video',
      inputPath: resolve('synthetic-input.mp4'),
    }),
  );
  fake.offset = 0;
  fake.fstatSync.mockReturnValue({
    isFile: () => true,
    nlink: 1,
    size: fake.bytes.length,
    dev: 1,
    ino: 1,
    mtimeMs: 1,
    ctimeMs: 1,
  });
  fake.readSync.mockImplementation(
    (_fd: number, output: Buffer, offset: number, length: number) => {
      const count = Math.min(length, fake.bytes.length - fake.offset);
      fake.bytes.copy(output, offset, fake.offset, fake.offset + count);
      fake.offset += count;
      return count;
    },
  );

  let onEnd: (() => void) | undefined;
  vi.spyOn(process.stdin, 'once').mockImplementation(((event, listener) => {
    if (event === 'end') onEnd = listener as () => void;
    return process.stdin;
  }) as typeof process.stdin.once);
  vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);

  startHeadlessRender(resolve('request.json'), 'synthetic-renderer');
  expect(onEnd).toBeTypeOf('function');
  onEnd!();
  await vi.waitFor(() => expect(fake.app.exit).toHaveBeenCalledWith(1));
  expect(fake.writeFile).toHaveBeenCalledOnce();
  expect(JSON.parse(fake.writeFile.mock.calls[0]![1] as string)).toMatchObject({
    version: 1,
    kind: 'error',
    code: 'renderer_stopped',
    localProcessesStopped: true,
  });
});

it.each(['unchanged', 'changed', 'missing'] as const)(
  'rechecks the owning database before an encoded receipt when the head is %s',
  async (state) => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
    process.argv = originalArgv.filter((arg) => arg !== '--joy-media-parent-pipe');
    fake.bytes = Buffer.from(
      JSON.stringify({
        version: 1,
        databasePath: resolve('synthetic.sqlite'),
        projectId: 'synthetic-project',
        expectedRevision: 'revision-1',
        preset: 'custom',
        range: { startSeconds: 0.2, endSeconds: 0.4 },
      }),
    );
    fake.offset = 0;
    fake.fstatSync.mockReturnValue({
      isFile: () => true,
      nlink: 1,
      size: fake.bytes.length,
      dev: 1,
      ino: 1,
      mtimeMs: 1,
      ctimeMs: 1,
    });
    fake.readSync.mockImplementation(
      (_fd: number, output: Buffer, offset: number, length: number) => {
        const count = Math.min(length, fake.bytes.length - fake.offset);
        fake.bytes.copy(output, offset, fake.offset, fake.offset + count);
        fake.offset += count;
        return count;
      },
    );
    const head = {
      projectId: 'synthetic-project',
      revision: 'revision-1',
      bundle: {
        timeline: {
          rootCompositionId: 'root',
          compositions: { root: { frameRate: { num: 30000, den: 1001 } } },
        },
      },
    };
    fake.readSavedProjectHead
      .mockReset()
      .mockReturnValueOnce(head)
      .mockReturnValueOnce(
        state === 'missing'
          ? undefined
          : { ...head, revision: state === 'changed' ? 'revision-2' : head.revision },
      );
    fake.app.whenReady.mockResolvedValue(undefined);
    startHeadlessRender(resolve('request.json'), 'synthetic-renderer');
    await vi.waitFor(() => expect(fake.handlers.has('joy.headless-render.finish')).toBe(true));
    const event = {
      sender: fake.window.webContents,
      senderFrame: { url: 'app://synthetic/headless-render.html', parent: null },
    };
    const request = fake.handlers.get('joy.headless-render.request')!(event) as Record<
      string,
      unknown
    >;
    expect(request).not.toHaveProperty('ownerRevision');
    expect(request).toMatchObject({
      kind: 'render',
      range: { startSeconds: 0.2, endSeconds: 0.4 },
    });
    await fake.handlers.get('joy.headless-render.append')!(event, new Uint8Array([1]).buffer);
    const verification = {
      container: 'mp4',
      videoCodec: 'h264',
      audioCodec: 'aac',
      width: 640,
      height: 360,
      frameRate: 30000 / 1001,
      durationUs: 1,
      decodedFrames: 1,
      decodedAudioFrames: 1,
      sampleRate: 48000,
      channels: 2,
    };
    await expect(
      Promise.resolve(
        fake.handlers.get('joy.headless-render.finish')!(event, {
          ...verification,
          decodedFrames: 1.5,
        }),
      ),
    ).rejects.toThrow(/receipt is invalid/i);
    await expect(
      Promise.resolve(
        fake.handlers.get('joy.headless-render.finish')!(event, { ...verification, frameRate: 30 }),
      ),
    ).rejects.toThrow(/frame rate differs/i);
    const finish = Promise.resolve(
      fake.handlers.get('joy.headless-render.finish')!(event, verification),
    );
    if (state === 'unchanged') {
      await finish;
      await vi.waitFor(() => expect(fake.app.exit).toHaveBeenCalledWith(0));
      expect(JSON.parse(fake.writeFile.mock.calls[0]![1] as string)).toMatchObject({
        kind: 'encoded',
        projectId: 'synthetic-project',
        revision: 'revision-1',
        verification: { frameRate: 30000 / 1001, decodedFrames: 1 },
      });
    } else {
      await expect(finish).rejects.toThrow(/revision changed/i);
      expect(fake.writeFile).not.toHaveBeenCalled();
      fake.handlers.get('joy.headless-render.fail')!(
        event,
        'The saved project revision changed during encoding.',
      );
      await vi.waitFor(() => expect(fake.app.exit).toHaveBeenCalledWith(1));
      expect(JSON.parse(fake.writeFile.mock.calls[0]![1] as string)).toMatchObject({
        kind: 'error',
      });
    }
    expect(fake.readSavedProjectHead).toHaveBeenCalledTimes(2);
  },
);

it('does not accept the requested revision when the owning store has a different head', async () => {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
  process.argv = originalArgv.filter((arg) => arg !== '--joy-media-parent-pipe');
  fake.bytes = Buffer.from(
    JSON.stringify({
      version: 1,
      databasePath: resolve('synthetic.sqlite'),
      projectId: 'synthetic-project',
      expectedRevision: 'caller-revision',
      preset: 'custom',
    }),
  );
  fake.offset = 0;
  fake.fstatSync.mockReturnValue({
    isFile: () => true,
    nlink: 1,
    size: fake.bytes.length,
    dev: 1,
    ino: 1,
    mtimeMs: 1,
    ctimeMs: 1,
  });
  fake.readSync.mockImplementation(
    (_fd: number, output: Buffer, offset: number, length: number) => {
      const count = Math.min(length, fake.bytes.length - fake.offset);
      fake.bytes.copy(output, offset, fake.offset, fake.offset + count);
      fake.offset += count;
      return count;
    },
  );
  fake.readSavedProjectHead.mockReset().mockReturnValue({
    projectId: 'synthetic-project',
    revision: 'store-revision',
    bundle: {},
  });
  fake.app.whenReady.mockResolvedValue(undefined);
  startHeadlessRender(resolve('request.json'), 'synthetic-renderer');
  await vi.waitFor(() => expect(fake.app.exit).toHaveBeenCalledWith(1));
  expect(fake.handlers.has('joy.headless-render.request')).toBe(false);
  expect(JSON.parse(fake.writeFile.mock.calls[0]![1] as string)).toMatchObject({
    kind: 'error',
    code: 'renderer_failed',
    localProcessesStopped: true,
  });
});

it.each(['unchanged', 'changed', 'inactive', 'unavailable'] as const)(
  'rechecks the bound folder lifecycle before success when it is %s',
  async (state) => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
    process.argv = originalArgv.filter((arg) => arg !== '--joy-media-parent-pipe');
    const pair = { dev: '1', ino: '2', birthtimeNs: '3' };
    fake.bytes = Buffer.from(
      JSON.stringify({
        version: 1,
        kind: 'render',
        databasePath: resolve('synthetic.sqlite'),
        projectId: 'synthetic-project',
        expectedRevision: 'revision-1',
        preset: 'custom',
        folder: {
          root: resolve('synthetic-folder'),
          binding: {
            version: 1,
            scheme: 'win32-ntfs-dev-ino',
            root: pair,
            assets: pair,
            database: pair,
            anchor: pair,
          },
        },
      }),
    );
    fake.offset = 0;
    fake.fstatSync.mockReturnValue({
      isFile: () => true,
      nlink: 1,
      size: fake.bytes.length,
      dev: 1,
      ino: 1,
      mtimeMs: 1,
      ctimeMs: 1,
    });
    fake.readSync.mockImplementation(
      (_fd: number, output: Buffer, offset: number, length: number) => {
        const count = Math.min(length, fake.bytes.length - fake.offset);
        fake.bytes.copy(output, offset, fake.offset, fake.offset + count);
        fake.offset += count;
        return count;
      },
    );
    const head = {
      projectId: 'synthetic-project',
      revision: 'revision-1',
      bundle: {
        timeline: {
          rootCompositionId: 'root',
          compositions: { root: { frameRate: { num: 30, den: 1 } } },
        },
      },
    };
    const close = vi.fn().mockResolvedValue(undefined);
    fake.openProjectFolder.mockResolvedValue({ ok: true, value: { close } });
    fake.withProjectFolderOperation
      .mockReset()
      .mockResolvedValueOnce({
        ok: true,
        value: { kind: 'found', state: 'active', head },
      })
      .mockResolvedValueOnce(
        state === 'unavailable'
          ? { ok: false }
          : {
              ok: true,
              value: {
                kind: 'found',
                state: state === 'inactive' ? 'trashed' : 'active',
                head: { ...head, revision: state === 'changed' ? 'revision-2' : head.revision },
              },
            },
      );
    fake.app.whenReady.mockResolvedValue(undefined);
    startHeadlessRender(resolve('request.json'), 'synthetic-renderer');
    await vi.waitFor(() => expect(fake.handlers.has('joy.headless-render.finish')).toBe(true));
    const event = {
      sender: fake.window.webContents,
      senderFrame: { url: 'app://synthetic/headless-render.html', parent: null },
    };
    await fake.handlers.get('joy.headless-render.append')!(event, new Uint8Array([1]).buffer);
    const finish = Promise.resolve(
      fake.handlers.get('joy.headless-render.finish')!(event, {
        container: 'mp4',
        videoCodec: 'h264',
        audioCodec: 'aac',
        width: 640,
        height: 360,
        frameRate: 30,
        durationUs: 1,
        decodedFrames: 1,
        decodedAudioFrames: 1,
        sampleRate: 48000,
        channels: 2,
      }),
    );
    if (state === 'unchanged') {
      await finish;
      await vi.waitFor(() => expect(fake.app.exit).toHaveBeenCalledWith(0));
      expect(JSON.parse(fake.writeFile.mock.calls[0]![1] as string)).toMatchObject({
        kind: 'encoded',
      });
    } else {
      await expect(finish).rejects.toThrow(/revision changed/i);
      expect(fake.writeFile).not.toHaveBeenCalled();
      fake.handlers.get('joy.headless-render.fail')!(event, 'Synthetic failure');
      await vi.waitFor(() => expect(fake.app.exit).toHaveBeenCalledWith(1));
      expect(JSON.parse(fake.writeFile.mock.calls[0]![1] as string)).toMatchObject({
        kind: 'error',
      });
    }
    expect(fake.withProjectFolderOperation).toHaveBeenCalledTimes(2);
    expect(fake.readSavedProjectHead).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  },
);
