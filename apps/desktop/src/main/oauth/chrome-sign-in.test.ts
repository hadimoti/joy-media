import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { existingChromeRoot, openChatGptInChrome } from './chrome-sign-in.js';

const fixture = vi.hoisted(() => ({
  missing: false,
  alias: false,
  launches: 0,
  correct: false,
  fail: false,
  home: 'synthetic-user',
  marker: 'https://synthetic.invalid/entry',
}));
vi.mock('@joy-media/provider-sdk', () => ({ CHATGPT_AUTHORIZE_URL: fixture.marker }));
vi.mock('node:os', () => ({ userInfo: () => ({ homedir: fixture.home }) }));
vi.mock('node:fs', () => ({
  lstatSync: (p: string) => {
    if (fixture.missing && p.endsWith('Preferences')) throw Error('missing');
    const file = /Preferences$|Local State$|chrome[.]exe$/.test(p);
    return { isSymbolicLink: () => false, isDirectory: () => !file, isFile: () => file, size: 1 };
  },
  realpathSync: { native: (p: string) => (fixture.alias && p.endsWith('Default') ? 'other' : p) },
}));
vi.mock('node:child_process', () => ({
  spawn: (
    executable: string,
    args: string[],
    options: { windowsHide: boolean; shell: boolean; stdio: string; env: NodeJS.ProcessEnv },
  ) => {
    fixture.launches++;
    fixture.correct =
      executable.endsWith('chrome.exe') &&
      args.length === 3 &&
      args[0] ===
        '--user-data-dir=' +
          join(fixture.home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data') &&
      args[1] === '--profile-directory=Default' &&
      args[2] === fixture.marker + '?synthetic=one&two=test' &&
      options.windowsHide === false &&
      options.shell === false &&
      options.stdio === 'ignore' &&
      options.env.USERPROFILE === fixture.home;
    const child = Object.assign(new EventEmitter(), { unref: () => {} });
    queueMicrotask(() =>
      fixture.fail ? child.emit('error', new Error('synthetic exception')) : child.emit('spawn'),
    );
    return child;
  },
}));

describe('Chrome selection', () => {
  it('refuses missing and redirected existing profiles without creating anything', () => {
    fixture.missing = true;
    expect(existingChromeRoot(fixture.home)).toBeUndefined();
    fixture.missing = false;
    fixture.alias = true;
    expect(existingChromeRoot(fixture.home)).toBeUndefined();
    fixture.alias = false;
  });
  it('discovers Linux Chrome/Chromium profile roots using XDG_CONFIG_HOME or ~/.config', () => {
    const xdgRoot = existingChromeRoot('/home/joy', 'linux', {
      XDG_CONFIG_HOME: '/custom/config',
    });
    expect(xdgRoot).toBe(join('/custom/config', 'google-chrome'));

    const fallbackRoot = existingChromeRoot('/home/joy', 'linux', {});
    expect(fallbackRoot).toBe(join('/home/joy', '.config', 'google-chrome'));

    fixture.missing = true;
    expect(existingChromeRoot('/home/joy', 'linux', {})).toBeUndefined();
    fixture.missing = false;
  });
  it.runIf(process.platform === 'win32')(
    'routes a single opaque argument using the OS account and no shell, and sanitizes launch failures',
    async () => {
      const marker = fixture.marker + '?synthetic=one&two=test';
      const tryOpen = async (value: string) => {
        try {
          await openChatGptInChrome(value);
          return 'opened';
        } catch (e) {
          return e instanceof Error && e.message.startsWith('Could not open the existing')
            ? 'refused'
            : 'unexpected';
        }
      };
      expect(await tryOpen('not-a-link')).toBe('refused');
      expect(await tryOpen(fixture.marker + '-wrong?')).toBe('refused');
      fixture.missing = true;
      expect(await tryOpen(marker)).toBe('refused');
      fixture.missing = false;
      expect(fixture.launches).toBe(0);
      expect(await tryOpen(marker)).toBe('opened');
      expect(fixture.correct).toBe(true);
      fixture.fail = true;
      expect(await tryOpen(marker)).toBe('refused');
      expect(fixture.launches).toBe(2);
    },
  );
});
