import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { CHATGPT_AUTHORIZE_URL } from '@joy-media/provider-sdk';
import { OAuthFlowError } from './errors.js';

// Only the machine-wide Windows install. Never resolve a browser through PATH,
// a renderer-supplied path, or an unpacked app's redirected profile variables.
const chrome = String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`;

function verifyExisting(path: string, directory: boolean) {
  const stat = lstatSync(path);
  return (
    !stat.isSymbolicLink() &&
    (directory ? stat.isDirectory() : stat.isFile() && stat.size > 0) &&
    realpathSync.native(path).toLowerCase() === path.toLowerCase()
  );
}

/** The browser owns the profile. Check existence only, never inspect its contents. */
export function existingChromeRoot(home: string): string | undefined {
  const root = join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data');
  const profile = join(root, 'Default');
  try {
    return verifyExisting(root, true) &&
      verifyExisting(profile, true) &&
      verifyExisting(join(root, 'Local State'), false) &&
      verifyExisting(join(profile, 'Preferences'), false)
      ? root
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the user's existing Windows Chrome `User Data` root and active/last-used
 * profile directory (falling back to `Default`). Never creates a fresh/unknown profile
 * and never reads cookies or credentials — only `profile.last_used` from `Local State`.
 */
export function resolveActiveChromeProfile(
  home: string,
): { readonly root: string; readonly profileDirectory: string } | undefined {
  const root = existingChromeRoot(home);
  if (!root) return undefined;
  let candidate = 'Default';
  try {
    const raw = readFileSync(join(root, 'Local State'), 'utf8');
    const parsed = JSON.parse(raw) as { profile?: { last_used?: unknown } };
    const lastUsed = parsed?.profile?.last_used;
    if (
      typeof lastUsed === 'string' &&
      /^(?:Default|Profile \d+)$/u.test(lastUsed) &&
      verifyExisting(join(root, lastUsed), true) &&
      verifyExisting(join(root, lastUsed, 'Preferences'), false)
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
    if (
      process.platform !== 'win32' ||
      expected.protocol !== 'https:' ||
      target.protocol !== 'https:' ||
      target.origin !== expected.origin ||
      target.pathname !== expected.pathname ||
      target.username ||
      target.password ||
      target.hash ||
      !target.search ||
      !verifyExisting(chrome, false)
    ) {
      throw new Error('Invalid Chrome OAuth authorization URL or Chrome binary unavailable.');
    }
    const home = userInfo().homedir;
    const resolved = resolveActiveChromeProfile(home);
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
          env: {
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
          },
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
    if (
      process.platform !== 'win32' ||
      target.origin !== expected.origin ||
      target.pathname !== expected.pathname ||
      target.username ||
      target.password ||
      target.hash ||
      !link.startsWith(CHATGPT_AUTHORIZE_URL + '?') ||
      !verifyExisting(chrome, false)
    )
      throw new Error();
    const home = userInfo().homedir;
    const root = existingChromeRoot(home);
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
          env: {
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
          },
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
