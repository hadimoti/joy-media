import { posix, win32 } from 'node:path';

/** The slice of Electron's `app` that protocol registration uses, so the rule can be tested alone. */
export interface ProtocolRegistrationApp {
  readonly isPackaged: boolean;
  setAsDefaultProtocolClient(protocol: string): boolean;
}

export interface ProtocolRegistrationTarget {
  readonly execPath: string;
  readonly localAppData?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly appImage?: string | undefined;
}

const LINUX_INSTALLED_EXEC_PATHS = [
  '/usr/bin/joy-media',
  '/usr/local/bin/joy-media',
  '/usr/lib/joy-media/joy-render-host',
  '/usr/local/lib/joy-media/joy-render-host',
  '/opt/joy-media/joy-render-host',
  '/opt/joy-media/joy-media',
] as const;

/** Where the Windows installer puts the app: `%LOCALAPPDATA%\Programs\JOY Media\joy-media.exe` (installer/Setup.cs). */
export function installedExePath(localAppData: string): string {
  return win32.join(localAppData, 'Programs', 'JOY Media', 'joy-media.exe');
}

/**
 * Claims the `joy:` links for the installed copy only. A packaged build run from anywhere else, such as a dist
 * folder or a portable copy, would take the scheme away from the installed app, so it leaves the scheme alone.
 * A development run never claims it.
 */
export function registerJoyProtocol(
  app: ProtocolRegistrationApp,
  running: ProtocolRegistrationTarget,
): boolean {
  if (!app.isPackaged) return false;
  const platform = running.platform ?? process.platform;
  if (platform === 'win32') {
    if (running.localAppData === undefined || running.localAppData === '') return false;
    if (!sameWindowsPath(running.execPath, installedExePath(running.localAppData))) return false;
    return app.setAsDefaultProtocolClient('joy');
  }
  if (platform === 'linux') {
    if (!isInstalledLinuxExecPath(running.execPath, running.appImage)) return false;
    return app.setAsDefaultProtocolClient('joy');
  }
  return false;
}

function sameWindowsPath(a: string, b: string): boolean {
  return win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();
}

function samePosixPath(a: string, b: string): boolean {
  return posix.normalize(a) === posix.normalize(b);
}

function isInstalledLinuxExecPath(execPath: string, appImage: string | undefined): boolean {
  if (execPath === '' || !posix.isAbsolute(execPath)) return false;
  if (LINUX_INSTALLED_EXEC_PATHS.some((candidate) => samePosixPath(execPath, candidate))) {
    return true;
  }
  if (appImage !== undefined && appImage !== '' && posix.isAbsolute(appImage)) {
    const normalizedAppImage = posix.normalize(appImage);
    const base = posix.basename(normalizedAppImage).toLowerCase();
    if (base.includes('joy-media') && base.endsWith('.appimage')) {
      return true;
    }
  }
  return false;
}
