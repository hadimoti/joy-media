import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { CHATGPT_AUTHORIZE_URL } from '@joy-media/provider-sdk';
import { OAuthFlowError } from './errors.js';

// Fixed install paths only. Never resolve a browser through PATH,
// a renderer-supplied path, or an unpacked app's redirected profile variables.
const WINDOWS_CHROME_PATH = String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`;
const LINUX_CHROME_PATHS = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
] as const;

function verifyExisting(
  path: string,
  directory: boolean,
  platform: NodeJS.Platform = process.platform,
) {
  const stat = lstatSync(path);
  const real = realpathSync.native(path);
  const matches = platform === 'win32' ? real.toLowerCase() === path.toLowerCase() : real === path;
  return (
    !stat.isSymbolicLink() &&
    (directory ? stat.isDirectory() : stat.isFile() && stat.size > 0) &&
    matches
  );
}

function verifyLinuxChromeBinary(candidate: string): string | undefined {
  try {
    if (verifyExisting(candidate, false, 'linux')) return candidate;
    const stat = lstatSync(candidate);
    if (!stat.isSymbolicLink()) return undefined;
    const resolved = realpathSync.native(candidate);
    if (
      !resolved.startsWith('/usr/') &&
      !resolved.startsWith('/opt/') &&
      !resolved.startsWith('/snap/')
    ) {
      return undefined;
    }
    const targetStat = lstatSync(resolved);
    return !targetStat.isSymbolicLink() && targetStat.isFile() && targetStat.size > 0
      ? resolved
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveChromeBinary(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === 'win32') {
    try {
      return verifyExisting(WINDOWS_CHROME_PATH, false, 'win32') ? WINDOWS_CHROME_PATH : undefined;
    } catch {
      return undefined;
    }
  }
  if (platform === 'linux') {
    for (const candidate of LINUX_CHROME_PATHS) {
      const resolved = verifyLinuxChromeBinary(candidate);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

function chromeUserDataCandidates(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  if (platform === 'win32') {
    return [join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data')];
  }
  if (platform === 'linux') {
    const candidates: string[] = [];
    const add = (candidate: string) => {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    };
    const xdgConfigHome = env.XDG_CONFIG_HOME;
    if (xdgConfigHome && xdgConfigHome.startsWith('/')) {
      add(join(xdgConfigHome, 'google-chrome'));
      add(join(xdgConfigHome, 'chromium'));
    }
    add(join(home, '.config', 'google-chrome'));
    add(join(home, '.config', 'chromium'));
    return candidates;
  }
  return [];
}

function buildChromeEnv(home: string, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  if (platform === 'win32') {
    return {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      SystemDrive: process.env.SystemDrive,
      ProgramData: process.env.ProgramData,
      ProgramFiles: process.env.ProgramFiles,
      'ProgramFiles(x86)': process.env['ProgramFiles(x86)'],
      USERPROFILE: home,
      HOME: home,
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
      APPDATA: join(home, 'AppData', 'Roaming'),
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
    };
  }
  return {
    HOME: home,
    PATH: process.env.PATH,
    DISPLAY: process.env.DISPLAY,
    WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
  };
}

/** The browser owns the profile. Check existence only, never inspect its contents. */
export function existingChromeRoot(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const root of chromeUserDataCandidates(home, platform, env)) {
    const profile = join(root, 'Default');
    try {
      if (
        verifyExisting(root, true, platform) &&
        verifyExisting(profile, true, platform) &&
        verifyExisting(join(root, 'Local State'), false, platform) &&
        verifyExisting(join(profile, 'Preferences'), false, platform)
      ) {
        return root;
      }
    } catch {
      // Check next candidate profile directory.
    }
  }
  return undefined;
}

/**
 * Resolves the user's existing Chrome/Chromium user-data root and active/last-used
 * profile directory (falling back to `Default`). Never creates a fresh/unknown profile
 * and never reads cookies or credentials — only `profile.last_used` from `Local State`.
 */
export function resolveActiveChromeProfile(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { readonly root: string; readonly profileDirectory: string } | undefined {
  const root = existingChromeRoot(home, platform, env);
  if (!root) return undefined;
  let candidate = 'Default';
  try {
    const raw = readFileSync(join(root, 'Local State'), 'utf8');
    const parsed = JSON.parse(raw) as { profile?: { last_used?: unknown } };
    const lastUsed = parsed?.profile?.last_used;
    if (
      typeof lastUsed === 'string' &&
      /^(?:Default|Profile \d+)$/u.test(lastUsed) &&
      verifyExisting(join(root, lastUsed), true, platform) &&
      verifyExisting(join(root, lastUsed, 'Preferences'), false, platform)
    ) {
      candidate = lastUsed;
    }
  } catch {
    candidate = 'Default';
  }
  return { root, profileDirectory: candidate };
}

/**
 * Opens an OAuth authorization URL for a personal AI provider (Runway / Kling)
 * in the user's real existing Chrome profile (never headless, never an unknown/temp profile).
 */
export async function openPersonalProviderInChrome(
  link: string,
  expectedAuthorizationUrl: string,
): Promise<void> {
  try {
    const expected = new URL(expectedAuthorizationUrl);
    const target = new URL(link);
    const chrome =
      process.platform === 'win32' || process.platform === 'linux'
        ? resolveChromeBinary(process.platform)
        : undefined;
    if (
      !chrome ||
      expected.protocol !== 'https:' ||
      target.protocol !== 'https:' ||
      target.origin !== expected.origin ||
      target.pathname !== expected.pathname ||
      target.username ||
      target.password ||
      target.hash ||
      !target.search
    ) {
      throw new Error('Invalid Chrome OAuth authorization URL or Chrome binary unavailable.');
    }
    const home = userInfo().homedir;
    const resolved = resolveActiveChromeProfile(home, process.platform, process.env);
    if (!resolved) {
      throw new Error('Existing Chrome user profile not found.');
    }
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        chrome,
        [
          '--user-data-dir=' + resolved.root,
          '--profile-directory=' + resolved.profileDirectory,
          link,
        ],
        {
          shell: false,
          stdio: 'ignore',
          detached: true,
          windowsHide: false,
          env: buildChromeEnv(home, process.platform),
        },
      );
      child.once('error', () => reject(new Error('Failed to launch Chrome')));
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  } catch (error) {
    throw new OAuthFlowError(
      'EXCHANGE_FAILED',
      error instanceof Error && error.message
        ? error.message
        : 'Could not open the user Chrome profile for sign-in.',
    );
  }
}

export async function openChatGptInChrome(link: string): Promise<void> {
  try {
    // Only the URL produced by the existing ChatGPT runner reaches this adapter.
    const expected = new URL(CHATGPT_AUTHORIZE_URL);
    const target = new URL(link);
    const chrome =
      process.platform === 'win32' || process.platform === 'linux'
        ? resolveChromeBinary(process.platform)
        : undefined;
    if (
      !chrome ||
      target.origin !== expected.origin ||
      target.pathname !== expected.pathname ||
      target.username ||
      target.password ||
      target.hash ||
      !link.startsWith(CHATGPT_AUTHORIZE_URL + '?')
    )
      throw new Error();
    const home = userInfo().homedir;
    const root = existingChromeRoot(home, process.platform, process.env);
    if (!root) throw new Error();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        chrome,
        ['--user-data-dir=' + root, '--profile-directory=Default', link],
        {
          shell: false,
          stdio: 'ignore',
          detached: true,
          windowsHide: false,
          env: buildChromeEnv(home, process.platform),
        },
      );
      child.once('error', () => reject(new Error()));
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  } catch {
    throw new OAuthFlowError(
      'EXCHANGE_FAILED',
      'Could not open the existing Chrome Default profile. Use the regular sign-in button instead.',
    );
  }
}
