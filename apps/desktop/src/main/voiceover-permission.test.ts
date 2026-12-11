import { describe, expect, it } from 'vitest';
import type { Session } from 'electron';
import { createVoiceoverPermission, installVoiceoverPermission } from './voiceover-permission.js';

function setup() {
  let now = 1_000;
  let nextId = 0;
  let shuttingDown = false;
  const frame = { url: 'joy-media-app://renderer/index.html' };
  const contents = { mainFrame: frame, getURL: () => frame.url };
  const window = { webContents: contents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: frame };
  const permission = createVoiceoverPermission({
    currentWindow: () => window,
    shuttingDown: () => shuttingDown,
    now: () => now,
    newId: () => `grant-${++nextId}`,
  });
  const audio = { isMainFrame: true, requestingUrl: frame.url, mediaTypes: ['audio'] };
  return {
    permission,
    frame,
    contents,
    window,
    event,
    audio,
    advance: (ms: number) => {
      now += ms;
    },
    shutdown: () => {
      shuttingDown = true;
    },
  };
}

describe('voiceover microphone permission', () => {
  it('wires both session hooks to the same one-shot policy', () => {
    const { permission, contents, event, audio } = setup();
    type Check = NonNullable<Parameters<Session['setPermissionCheckHandler']>[0]>;
    type Request = NonNullable<Parameters<Session['setPermissionRequestHandler']>[0]>;
    let check: Check | undefined;
    let request: Request | undefined;
    const session = {
      setPermissionCheckHandler: (handler: Check | null) => {
        check = handler ?? undefined;
      },
      setPermissionRequestHandler: (handler: Request | null) => {
        request = handler ?? undefined;
      },
    };
    installVoiceoverPermission(session, permission);
    const wc = contents as unknown as Parameters<Request>[0];
    const details = audio as Parameters<Request>[3];
    expect(check!(wc, 'media', audio.requestingUrl, { ...audio, mediaType: 'audio' })).toBe(false);
    permission.begin(event);
    let result: boolean | undefined;
    request!(
      wc,
      'media',
      (value) => {
        result = value;
      },
      details,
    );
    expect(result).toBe(true);
    request!(
      wc,
      'media',
      (value) => {
        result = value;
      },
      details,
    );
    expect(result).toBe(false);
  });
  it('keeps checks denied for media and grants one audio-only request per action', () => {
    const { permission, contents, event, audio } = setup();
    expect(permission.check('media', audio.requestingUrl, audio)).toBe(false);
    expect(permission.request(contents, 'media', audio)).toBe(false);
    expect(permission.begin(event)).toBe('grant-1');
    expect(permission.check('media', audio.requestingUrl, audio)).toBe(false);
    expect(permission.request(contents, 'media', audio)).toBe(true);
    expect(permission.request(contents, 'media', audio)).toBe(false);
    expect(permission.check('fullscreen', audio.requestingUrl, audio)).toBe(true);
    expect(permission.request(contents, 'fullscreen', audio)).toBe(true);
    expect(permission.check('fullscreen', 'joy-media-app://renderer', {})).toBe(true);
    expect(permission.check('fullscreen', 'https://remote.invalid', {})).toBe(false);
    expect(permission.check('geolocation', audio.requestingUrl, audio)).toBe(false);
  });

  it('refuses video, mixed, missing and unknown media types without a later grant', () => {
    for (const mediaTypes of [['video'], ['audio', 'video'], [], ['unknown'], undefined]) {
      const { permission, contents, event, audio } = setup();
      permission.begin(event);
      expect(permission.request(contents, 'media', { ...audio, mediaTypes })).toBe(false);
      expect(permission.request(contents, 'media', audio)).toBe(false);
    }
  });

  it('requires the current packaged editor window and main frame for issue and request', () => {
    const { permission, contents, event, audio, frame } = setup();
    expect(permission.begin({ ...event, senderFrame: { ...frame } })).toBeUndefined();
    expect(permission.begin({ ...event, sender: { ...contents } })).toBeUndefined();
    frame.url = 'http://localhost:5173/';
    expect(permission.begin(event)).toBeUndefined();
    frame.url = audio.requestingUrl;
    permission.begin(event);
    expect(permission.request({ ...contents }, 'media', audio)).toBe(false);
    expect(permission.request(contents, 'media', { ...audio, isMainFrame: false })).toBe(false);
    expect(
      permission.request(contents, 'media', { ...audio, requestingUrl: 'https://remote.invalid/' }),
    ).toBe(false);
    expect(
      permission.request(contents, 'media', { ...audio, securityOrigin: 'https://remote.invalid' }),
    ).toBe(false);
    frame.url = 'https://remote.invalid/';
    expect(permission.request(contents, 'media', audio)).toBe(false);
  });

  it('expires, revokes on cancellation and navigation, and ignores stale cancellations', () => {
    const { permission, contents, event, audio, advance } = setup();
    const first = permission.begin(event)!;
    advance(5_000);
    expect(permission.request(contents, 'media', audio)).toBe(false);
    const second = permission.begin(event)!;
    permission.cancel(event, first);
    expect(permission.request(contents, 'media', audio)).toBe(true);
    permission.begin(event);
    permission.cancel(event, second);
    permission.revoke();
    expect(permission.request(contents, 'media', audio)).toBe(false);
    const last = permission.begin(event)!;
    permission.cancel(event, last);
    expect(permission.request(contents, 'media', audio)).toBe(false);
  });

  it('denies outstanding and new grants during shutdown', () => {
    const { permission, contents, event, audio, shutdown } = setup();
    permission.begin(event);
    shutdown();
    expect(permission.request(contents, 'media', audio)).toBe(false);
    expect(permission.begin(event)).toBeUndefined();
  });
});
