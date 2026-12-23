import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_STREAM_EVENT_CHANNEL,
  IPC_CHANNELS,
  PAIRED_TITLE_CHANNEL,
  TELEGRAM_CHANNEL_REQUEST_EVENT,
  TELEGRAM_STATUS_EVENT,
} from '../ipc.js';

const require = createRequire(import.meta.url);

function loadPreloadForTest(argv: string[] = [], isMainFrame = true) {
  const listeners = new Map<string, (event: unknown) => void>();
  const timers: Array<() => void> = [];
  const exposed: Record<string, unknown> = {};
  const ipcRenderer = {
    invoke: vi.fn(async (): Promise<{ ok: boolean; data?: unknown; error?: string }> => ({
      ok: true,
      data: { tickets: [] },
    })),
    sendSync: vi.fn((): unknown => ({
      ok: true,
      data: { schemaVersion: 1 },
    })),
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  const electron = {
    contextBridge: {
      exposeInMainWorld: (name: string, value: unknown) => {
        exposed[name] = value;
      },
    },
    ipcRenderer,
    webUtils: {
      getPathForFile: (file: { readonly path?: string }) => file.path ?? '',
    },
  };
  const module = { exports: {} as Record<string, unknown> };
  const localStorage = { getItem: vi.fn((): string | null => null) };
  const sandbox = {
    process: { argv, isMainFrame, platform: 'win32' },
    setTimeout: (callback: () => void) => {
      timers.push(callback);
    },
    require: (id: string) => (id === 'electron' ? electron : require(id)),
    module,
    window: {
      localStorage,
      location: { origin: 'joy-media-app://renderer' },
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        if (type === 'drop' || type === 'click' || type === 'change') listeners.set(type, listener);
      },
    },
  };
  const source = readFileSync(fileURLToPath(new URL('./preload.cjs', import.meta.url)), 'utf8');
  vm.runInNewContext(source, sandbox, { filename: 'preload.cjs' });
  return {
    api: exposed['joyDesktop'] as {
      channels: readonly string[];
      importDroppedFiles(files: readonly unknown[]): Promise<unknown>;
      profileSettings(request: unknown): unknown;
      claimFreshAgentPolicy(): boolean;
      invoke(channel: string, payload?: unknown): Promise<unknown>;
      onAgentStreamV1?: (listener: (event: unknown) => void) => () => void;
      onTelegramChannelRequest?: (listener: (event: unknown) => void) => () => void;
      onTelegramStatus?: (listener: (event: unknown) => void) => () => void;
      signInChatGptChrome(id?: string): Promise<boolean>;
      copyChatGptSignInLink(): Promise<boolean>;
      copySupportReport(text: string): Promise<boolean>;
      beginVoiceoverMicrophoneAccess(): string;
      endVoiceoverMicrophoneAccess(id: string): void;
    },
    dropListener: listeners.get('drop'),
    changeListener: listeners.get('change'),
    clickListener: listeners.get('click'),
    expireClicks: () => {
      for (const timer of timers.splice(0)) timer();
    },
    ipcRenderer,
    localStorage,
  };
}

describe('preload channel allow-list', () => {
  it('offers the scoped agent subscription only to the main frame and disposes its exact listener', () => {
    const { api, ipcRenderer } = loadPreloadForTest();
    const listener = vi.fn();
    const dispose = api.onAgentStreamV1?.(listener);
    const receive = (
      ipcRenderer.on.mock.calls as unknown as [string, (...args: unknown[]) => void][]
    )[0]?.[1];
    expect(ipcRenderer.on).toHaveBeenCalledExactlyOnceWith(AGENT_STREAM_EVENT_CHANNEL, receive);
    receive?.({ privateSender: 'redacted' }, { type: 'accepted' });
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'accepted' });
    dispose?.();
    dispose?.();
    receive?.({}, { type: 'part' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ipcRenderer.removeListener).toHaveBeenCalledExactlyOnceWith(
      AGENT_STREAM_EVENT_CHANNEL,
      receive,
    );
    expect(loadPreloadForTest([], false).api.onAgentStreamV1).toBeUndefined();
  });
  it('asks main to spend fresh provenance only for the actual main-frame policy state', () => {
    const fresh = loadPreloadForTest();
    fresh.ipcRenderer.sendSync.mockReturnValueOnce(true);
    expect(fresh.api.claimFreshAgentPolicy()).toBe(true);
    expect(fresh.ipcRenderer.sendSync).toHaveBeenLastCalledWith(
      'joy-desktop-fresh-agent-policy',
      'absent',
    );
    fresh.localStorage.getItem.mockReturnValueOnce('{broken');
    fresh.ipcRenderer.sendSync.mockReturnValueOnce(false);
    expect(fresh.api.claimFreshAgentPolicy()).toBe(false);
    expect(fresh.ipcRenderer.sendSync).toHaveBeenLastCalledWith(
      'joy-desktop-fresh-agent-policy',
      'existing',
    );
    fresh.localStorage.getItem.mockImplementationOnce(() => {
      throw new Error('unavailable');
    });
    fresh.api.claimFreshAgentPolicy();
    expect(fresh.ipcRenderer.sendSync).toHaveBeenLastCalledWith(
      'joy-desktop-fresh-agent-policy',
      'unknown',
    );
    const subframe = loadPreloadForTest([], false);
    expect(subframe.api.claimFreshAgentPolicy()).toBe(false);
    expect(subframe.ipcRenderer.sendSync).not.toHaveBeenCalled();
  });
  it('consumes only a fresh trusted main-frame ChatGPT copy click and sends no payload', async () => {
    const { api, clickListener, ipcRenderer, expireClicks } = loadPreloadForTest();
    const target = {
      closest: (selector: string) => (selector.includes('chatgpt-copy') ? {} : null),
    };
    const frame = loadPreloadForTest([], false);
    frame.clickListener?.({ isTrusted: true, target });
    expect(await frame.api.copyChatGptSignInLink()).toBe(false);
    clickListener?.({ isTrusted: false, target });
    expect(await api.copyChatGptSignInLink()).toBe(false);
    clickListener?.({ isTrusted: true, target: { closest: () => ({ disabled: true }) } });
    expect(await api.copyChatGptSignInLink()).toBe(false);
    clickListener?.({ isTrusted: true, target });
    expireClicks();
    expect(await api.copyChatGptSignInLink()).toBe(false);
    clickListener?.({ isTrusted: true, target });
    expect(await api.copySupportReport('{}')).toBe(false);
    expect(await api.copyChatGptSignInLink()).toBe(true);
    expect(await api.copyChatGptSignInLink()).toBe(false);
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith('joy-desktop-copy-chatgpt-link');
  });
  it('binds Chrome activation to its own single-use desktop click', async () => {
    const target = {
      closest: (selector: string) => (selector.includes('chatgpt-chrome') ? {} : null),
    };
    const { api, clickListener, ipcRenderer, expireClicks } = loadPreloadForTest();
    const frame = loadPreloadForTest([], false);
    frame.clickListener?.({ isTrusted: true, target });
    expect(await frame.api.signInChatGptChrome()).toBe(false);
    clickListener?.({ isTrusted: false, target });
    expect(await api.signInChatGptChrome()).toBe(false);
    clickListener?.({ isTrusted: true, target });
    expireClicks();
    expect(await api.signInChatGptChrome()).toBe(false);
    clickListener?.({ isTrusted: true, target });
    expect(await api.copyChatGptSignInLink()).toBe(false);
    await api.signInChatGptChrome('synthetic-profile');
    expect(await api.signInChatGptChrome()).toBe(false);
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      'joy-desktop-chatgpt-chrome',
      'synthetic-profile',
    );
  });
  it('sends one support report per trusted main-frame copy click', async () => {
    const { api, clickListener, ipcRenderer, expireClicks } = loadPreloadForTest();
    const target = {
      closest: (selector: string) => (selector.includes('support-copy') ? {} : null),
    };
    clickListener?.({ isTrusted: false, target });
    expect(await api.copySupportReport('{}')).toBe(false);
    clickListener?.({ isTrusted: true, target });
    expireClicks();
    expect(await api.copySupportReport('{}')).toBe(false);
    clickListener?.({ isTrusted: true, target });
    expect(await api.copySupportReport('{}')).toBe(true);
    expect(await api.copySupportReport('{}')).toBe(false);
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      'joy-desktop-copy-support-report',
      '{}',
    );
  });

  it('authorizes voiceover only during a trusted recorder click, once per click', () => {
    const { api, ipcRenderer, clickListener, expireClicks } = loadPreloadForTest();
    const button = { disabled: false };
    const target = {
      closest: (selector: string) =>
        selector === 'button[data-joy-voiceover-record="true"]' ? button : null,
    };
    expect(() => api.beginVoiceoverMicrophoneAccess()).toThrow(/recorder/i);
    clickListener?.({ isTrusted: false, target });
    expect(() => api.beginVoiceoverMicrophoneAccess()).toThrow(/recorder/i);
    clickListener?.({ isTrusted: true, target: { closest: () => null } });
    expect(() => api.beginVoiceoverMicrophoneAccess()).toThrow(/recorder/i);
    clickListener?.({ isTrusted: true, target });
    ipcRenderer.sendSync.mockReturnValueOnce({ ok: true, grant: 'grant-1' });
    expect(api.beginVoiceoverMicrophoneAccess()).toBe('grant-1');
    expect(() => api.beginVoiceoverMicrophoneAccess()).toThrow(/recorder/i);
    api.endVoiceoverMicrophoneAccess('grant-1');
    expect(ipcRenderer.sendSync).toHaveBeenLastCalledWith('joy-desktop-voiceover-permission', {
      action: 'cancel',
      id: 'grant-1',
    });
    clickListener?.({ isTrusted: true, target });
    expireClicks();
    expect(() => api.beginVoiceoverMicrophoneAccess()).toThrow(/recorder/i);
  });
  it('does not arm from subframes or a disabled recorder control', () => {
    const subframe = loadPreloadForTest([], false);
    subframe.clickListener?.({ isTrusted: true, target: { closest: () => ({ disabled: false }) } });
    expect(() => subframe.api.beginVoiceoverMicrophoneAccess()).toThrow(/recorder/i);
    expect(subframe.ipcRenderer.sendSync).not.toHaveBeenCalled();
    const main = loadPreloadForTest();
    main.clickListener?.({ isTrusted: true, target: { closest: () => ({ disabled: true }) } });
    expect(() => main.api.beginVoiceoverMicrophoneAccess()).toThrow(/recorder/i);
    expect(main.ipcRenderer.sendSync).not.toHaveBeenCalled();
  });
  it('advertises and forwards the title action only when main enables it', async () => {
    const disabled = loadPreloadForTest();
    expect(disabled.api.channels).not.toContain(PAIRED_TITLE_CHANNEL);
    await expect(disabled.api.invoke(PAIRED_TITLE_CHANNEL)).rejects.toThrow('Blocked IPC channel');
    expect(disabled.ipcRenderer.invoke).not.toHaveBeenCalled();
    const { api, ipcRenderer } = loadPreloadForTest(['--joy-media-paired-title']);
    expect(api.channels).toContain(PAIRED_TITLE_CHANNEL);
    const payload = {
      version: 1,
      projectId: 'p1',
      expectedRevision: 'r1',
      verb: 'prepare',
      title: 'Title',
    };
    await api.invoke(PAIRED_TITLE_CHANNEL, payload);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('joy-desktop-ipc', {
      origin: 'joy-media-app://renderer',
      channel: PAIRED_TITLE_CHANNEL,
      payload,
    });
  });
  it('rejects a native exact-restore refusal through the actual preload bridge', async () => {
    const { api, ipcRenderer } = loadPreloadForTest();
    ipcRenderer.invoke.mockResolvedValueOnce({ ok: false, error: 'restore refused' });
    await expect(api.invoke('desktop.media.project.original.restore.finish', {})).rejects.toThrow(
      'restore refused',
    );
  });
  it('uses the dedicated synchronous profile endpoint and propagates refusal without exposing raw IPC', () => {
    const { api, ipcRenderer } = loadPreloadForTest();
    expect(api.profileSettings({ action: 'read' })).toEqual({ schemaVersion: 1 });
    expect(ipcRenderer.sendSync).toHaveBeenCalledWith('joy-desktop-profile-settings', {
      action: 'read',
    });
    expect(IPC_CHANNELS).not.toContain('joy-desktop-profile-settings');
    ipcRenderer.sendSync.mockReturnValueOnce({ ok: false, error: 'Profile request refused' });
    expect(() => api.profileSettings({ action: 'read' })).toThrow(
      'PROFILE_STORAGE_UNAVAILABLE: Profile request refused',
    );
    ipcRenderer.sendSync.mockReturnValueOnce({
      ok: false,
      code: 'PROFILE_INVALID',
      error: 'Retained data is unreadable',
    });
    expect(() => api.profileSettings({ action: 'read' })).toThrow(
      'PROFILE_INVALID: Retained data is unreadable',
    );
  });

  it('allows the renderer to request a DOM storage flush', () => {
    expect(IPC_CHANNELS).toContain('desktop.storage.flush');
  });

  it('exposes the generation job lifecycle through the shared channel list', () => {
    expect(IPC_CHANNELS).toEqual(
      expect.arrayContaining([
        'desktop.generation.start',
        'desktop.generation.status',
        'desktop.generation.cancel',
        'desktop.generation.list',
        'desktop.generation.bytes',
      ]),
    );
  });

  it('allow-lists the additive project-head read and write broker routes', () => {
    expect(IPC_CHANNELS).toEqual(
      expect.arrayContaining([
        'desktop.media.project.head.get',
        'desktop.media.project.head.inspect',
        'desktop.media.project.head.put',
        'desktop.media.project.head.commit-approved',
        'desktop.media.project.head.retire-approved',
        'desktop.media.project.head.receipt',
        'desktop.media.project.head.purge',
      ]),
    );
  });

  it('exposes Telegram channel/status listeners only to the main frame, keeps parity, and exposes no token getter or arbitrary send channel', () => {
    const { api, ipcRenderer } = loadPreloadForTest();
    const reqListener = vi.fn();
    const statusListener = vi.fn();
    const disposeReq = api.onTelegramChannelRequest?.(reqListener);
    const disposeStatus = api.onTelegramStatus?.(statusListener);

    const reqReceive = (
      ipcRenderer.on.mock.calls as unknown as [string, (...args: unknown[]) => void][]
    ).find(([ch]) => ch === TELEGRAM_CHANNEL_REQUEST_EVENT)?.[1];
    const statusReceive = (
      ipcRenderer.on.mock.calls as unknown as [string, (...args: unknown[]) => void][]
    ).find(([ch]) => ch === TELEGRAM_STATUS_EVENT)?.[1];

    expect(reqReceive).toBeTypeOf('function');
    expect(statusReceive).toBeTypeOf('function');
    reqReceive?.({}, { version: 1, requestId: 'req-1' });
    statusReceive?.({}, { enabled: false });
    expect(reqListener).toHaveBeenCalledWith({ version: 1, requestId: 'req-1' });
    expect(statusListener).toHaveBeenCalledWith({ enabled: false });

    disposeReq?.();
    disposeStatus?.();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(
      TELEGRAM_CHANNEL_REQUEST_EVENT,
      reqReceive,
    );
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(TELEGRAM_STATUS_EVENT, statusReceive);

    // Subframes must NOT receive Telegram subscriptions
    const subframe = loadPreloadForTest([], false).api;
    expect(subframe.onTelegramChannelRequest).toBeUndefined();
    expect(subframe.onTelegramStatus).toBeUndefined();

    // No token getter and no arbitrary send-to-recipient channel may ever exist in IPC_CHANNELS
    expect(IPC_CHANNELS.some((ch) => /telegram.*token|telegram.*send/i.test(ch))).toBe(false);

    // Priority 2 ACP inspection and remote Telegram ACP broker channels are allow-listed
    expect(IPC_CHANNELS).toEqual(
      expect.arrayContaining([
        'desktop.acp.bindings.inspect',
        'desktop.telegram.acp.execute',
        'desktop.telegram.acp.cancel',
      ]),
    );
  });

  it('ipc-channels.cjs (shared by preload.cjs) matches ../ipc.ts IPC_CHANNELS exactly', () => {
    // preload.cjs itself is not require()-able outside a real Electron process: requiring
    // 'electron' from plain Node resolves to a binary path, not the API, so the module-level
    // contextBridge.exposeInMainWorld() call would throw. ipc-channels.cjs is the electron-
    // free data file preload.cjs and this test both read, so the allow-list can be checked
    // without an Electron runtime.
    const channels = require('./ipc-channels.cjs') as { IPC_CHANNELS: readonly string[] };
    expect(channels.IPC_CHANNELS).toEqual(IPC_CHANNELS);
  });

  it('keeps the drop-path endpoint outside the generic renderer invoke list', () => {
    const channels = require('./ipc-channels.cjs') as {
      IPC_CHANNELS: readonly string[];
      DROP_FILES_ENDPOINT: string;
    };
    expect(channels.IPC_CHANNELS).not.toContain(channels.DROP_FILES_ENDPOINT);
  });

  it('does not mint drop tickets when the bridge is called outside a drop event', async () => {
    const preload = loadPreloadForTest();
    const file = {
      name: 'clip.mp4',
      size: 12,
      lastModified: 1,
      type: 'video/mp4',
      path: 'C:\\drop\\clip.mp4',
    };

    await expect(preload.api.importDroppedFiles([file])).rejects.toThrow(/drop/i);
    expect(preload.ipcRenderer.invoke).not.toHaveBeenCalled();
  });

  it('refuses an untrusted synthetic drop event before creating tickets', async () => {
    const preload = loadPreloadForTest();
    const file = {
      name: 'clip.mp4',
      size: 12,
      lastModified: 1,
      type: 'video/mp4',
      path: 'C:\\drop\\clip.mp4',
    };
    preload.dropListener?.({ isTrusted: false, dataTransfer: { files: [file] } });

    await expect(preload.api.importDroppedFiles([file])).rejects.toThrow(/drop/i);
    expect(preload.ipcRenderer.invoke).not.toHaveBeenCalled();
  });

  it('only creates tickets for the files in the most recent trusted drop', async () => {
    const preload = loadPreloadForTest();
    const file = {
      name: 'clip.mp4',
      size: 12,
      lastModified: 1,
      type: 'video/mp4',
      path: 'C:\\drop\\clip.mp4',
    };
    const otherFile = { ...file, path: 'C:\\other\\clip.mp4' };
    preload.dropListener?.({ isTrusted: true, dataTransfer: { files: [file] } });

    await expect(preload.api.importDroppedFiles([otherFile])).rejects.toThrow(/drop/i);
    expect(preload.ipcRenderer.invoke).not.toHaveBeenCalled();

    preload.dropListener?.({ isTrusted: true, dataTransfer: { files: [file] } });
    await expect(preload.api.importDroppedFiles([file])).resolves.toEqual({ tickets: [] });
    expect(preload.ipcRenderer.invoke).toHaveBeenCalledOnce();
  });

  it('accepts the trusted drop when the renderer reorders the same files', async () => {
    // Explorer lists the grabbed file first; the editor sorts dropped files by name.
    const preload = loadPreloadForTest();
    const base = { size: 12, lastModified: 1, type: 'image/png' };
    const poster = { ...base, name: 'poster.png', path: 'C:\\drop\\poster.png' };
    const texture = { ...base, name: 'texture.png', path: 'C:\\drop\\texture.png' };
    preload.dropListener?.({ isTrusted: true, dataTransfer: { files: [texture, poster] } });

    await expect(preload.api.importDroppedFiles([poster, texture])).resolves.toEqual({
      tickets: [],
    });
    expect(preload.ipcRenderer.invoke).toHaveBeenCalledOnce();
    const [, entries] = preload.ipcRenderer.invoke.mock.calls[0] as unknown as [
      string,
      { name: string }[],
    ];
    expect(entries.map((entry) => entry.name)).toEqual(['poster.png', 'texture.png']);
  });

  it('still refuses a reordered list that repeats or drops trusted files', async () => {
    const preload = loadPreloadForTest();
    const base = { size: 12, lastModified: 1, type: 'image/png' };
    const poster = { ...base, name: 'poster.png', path: 'C:\\drop\\poster.png' };
    const texture = { ...base, name: 'texture.png', path: 'C:\\drop\\texture.png' };
    preload.dropListener?.({ isTrusted: true, dataTransfer: { files: [texture, poster] } });
    await expect(preload.api.importDroppedFiles([poster, poster])).rejects.toThrow(/drop/i);

    preload.dropListener?.({ isTrusted: true, dataTransfer: { files: [texture, poster] } });
    await expect(preload.api.importDroppedFiles([poster])).rejects.toThrow(/drop/i);
    expect(preload.ipcRenderer.invoke).not.toHaveBeenCalled();
  });

  it('authorizes keyboard file-picker selections from trusted file inputs and rejects untrusted change events', async () => {
    const preload = loadPreloadForTest();
    const file = {
      name: 'تیزر\u200Cاصلی.mp4',
      size: 24,
      lastModified: 2,
      type: 'video/mp4',
      path: 'C:\\drop\\تیزر\u200Cاصلی.mp4',
    };
    preload.changeListener?.({
      isTrusted: false,
      target: { tagName: 'INPUT', type: 'file', files: [file] },
    });
    await expect(preload.api.importDroppedFiles([file])).rejects.toThrow(/drop/i);
    expect(preload.ipcRenderer.invoke).not.toHaveBeenCalled();

    preload.changeListener?.({
      isTrusted: true,
      target: { tagName: 'INPUT', type: 'file', files: [file] },
    });
    await expect(preload.api.importDroppedFiles([file])).resolves.toEqual({ tickets: [] });
    expect(preload.ipcRenderer.invoke).toHaveBeenCalledWith('joy-desktop-drop-files', [
      expect.objectContaining({
        path: 'C:\\drop\\تیزر\u200Cاصلی.mp4',
        name: 'تیزر\u200Cاصلی.mp4',
      }),
    ]);

    const subframe = loadPreloadForTest([], false);
    subframe.dropListener?.({ isTrusted: true, dataTransfer: { files: [file] } });
    await expect(subframe.api.importDroppedFiles([file])).rejects.toThrow(/drop/i);
    subframe.changeListener?.({
      isTrusted: true,
      target: { tagName: 'INPUT', type: 'file', files: [file] },
    });
    await expect(subframe.api.importDroppedFiles([file])).rejects.toThrow(/drop/i);
    expect(subframe.ipcRenderer.invoke).not.toHaveBeenCalled();
  });
});
