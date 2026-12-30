import { describe, expect, it, vi } from 'vitest';
import { installedExePath, registerJoyProtocol } from './protocol-registration.js';

const localAppData = 'C:\\Users\\HadiMoti\\AppData\\Local';
const installedExe = 'C:\\Users\\HadiMoti\\AppData\\Local\\Programs\\JOY Media\\joy-media.exe';
const distExe =
  'C:\\Users\\HadiMoti\\joy-media-worktrees\\v110-local-only\\apps\\desktop\\dist\\joy-media-win32-x64\\joy-media.exe';

function fakeApp(isPackaged: boolean) {
  return { isPackaged, setAsDefaultProtocolClient: vi.fn((_protocol: string) => true) };
}

describe('registerJoyProtocol', () => {
  it('claims the joy protocol for the installed Windows copy', () => {
    const app = fakeApp(true);

    expect(
      registerJoyProtocol(app, { execPath: installedExe, localAppData, platform: 'win32' }),
    ).toBe(true);
    expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith('joy');
  });

  it('matches the installed Windows path regardless of letter case', () => {
    const app = fakeApp(true);

    expect(
      registerJoyProtocol(app, {
        execPath: installedExe.toUpperCase(),
        localAppData,
        platform: 'win32',
      }),
    ).toBe(true);
  });

  it('leaves the joy protocol alone for a packaged Windows build run from a dist folder', () => {
    const app = fakeApp(true);

    expect(registerJoyProtocol(app, { execPath: distExe, localAppData, platform: 'win32' })).toBe(
      false,
    );
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  it('leaves the joy protocol alone for a portable Windows copy outside the install folder', () => {
    const app = fakeApp(true);

    expect(
      registerJoyProtocol(app, {
        execPath: 'D:\\Portable\\JOY Media\\joy-media.exe',
        localAppData,
        platform: 'win32',
      }),
    ).toBe(false);
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  it('leaves the joy protocol alone on Windows when LOCALAPPDATA is unknown', () => {
    const app = fakeApp(true);

    expect(
      registerJoyProtocol(app, {
        execPath: installedExe,
        localAppData: undefined,
        platform: 'win32',
      }),
    ).toBe(false);
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  it('leaves the joy protocol alone in a development run', () => {
    const app = fakeApp(false);

    expect(
      registerJoyProtocol(app, { execPath: installedExe, localAppData, platform: 'win32' }),
    ).toBe(false);
    expect(
      registerJoyProtocol(app, {
        execPath: '/usr/bin/joy-media',
        platform: 'linux',
      }),
    ).toBe(false);
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  it('claims the joy protocol for packaged Linux installs and AppImage', () => {
    const app = fakeApp(true);

    expect(registerJoyProtocol(app, { execPath: '/usr/bin/joy-media', platform: 'linux' })).toBe(
      true,
    );
    expect(
      registerJoyProtocol(app, {
        execPath: '/usr/lib/joy-media/joy-render-host',
        platform: 'linux',
      }),
    ).toBe(true);
    expect(
      registerJoyProtocol(app, {
        execPath: '/opt/joy-media/joy-render-host',
        platform: 'linux',
      }),
    ).toBe(true);
    expect(
      registerJoyProtocol(app, {
        execPath: '/tmp/.mount_JOYMe123/joy-render-host',
        appImage: '/home/user/Applications/JOY-Media-1.2.5.AppImage',
        platform: 'linux',
      }),
    ).toBe(true);
    expect(app.setAsDefaultProtocolClient).toHaveBeenCalledTimes(4);
  });

  it('leaves the joy protocol alone for unpacked Linux builds or non-Linux paths', () => {
    const app = fakeApp(true);

    expect(
      registerJoyProtocol(app, {
        execPath: '/home/user/worktrees/joy-media/dist/joy-render-host',
        platform: 'linux',
      }),
    ).toBe(false);
    expect(
      registerJoyProtocol(app, {
        execPath: installedExe,
        localAppData,
        platform: 'linux',
      }),
    ).toBe(false);
    expect(
      registerJoyProtocol(app, {
        execPath: '',
        appImage: '/home/user/Applications/JOY-Media-1.2.5.AppImage',
        platform: 'linux',
      }),
    ).toBe(false);
    expect(
      registerJoyProtocol(app, {
        execPath: '/tmp/.mount_other/app',
        appImage: '/home/user/Applications/OtherApp.AppImage',
        platform: 'linux',
      }),
    ).toBe(false);
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });
});

describe('installedExePath', () => {
  it('is the folder the installer uses', () => {
    expect(installedExePath(localAppData)).toBe(installedExe);
  });
});
