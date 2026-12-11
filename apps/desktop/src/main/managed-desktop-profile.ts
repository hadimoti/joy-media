import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { createFreshDesktopProfile } from './fresh-profile-provenance.js';

export function isManagedProfileArgument(arg: string): boolean {
  return (
    arg === '--joy-new-profile' ||
    arg === '--joy-profile' ||
    arg.startsWith('--joy-new-profile=') ||
    arg.startsWith('--joy-profile=')
  );
}

/** Explicit profile entry; ordinary Desktop launches never infer freshness. */
export function selectManagedDesktopProfile(
  appData: string,
  args: readonly string[],
): string | undefined {
  const selected = args.filter(isManagedProfileArgument);
  if (!selected.length) return undefined;
  if (selected.length !== 1 || !isAbsolute(appData))
    throw new Error('Invalid managed profile request.');
  const match = /^--joy-(new-profile|profile)=([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/u.exec(
    selected[0]!,
  );
  if (!match) throw new Error('Invalid managed profile name.');
  const [, option, name] = match;
  const root = join(resolve(appData), 'JOY Media Profiles');
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const info = lstatSync(root);
  const canonical = realpathSync.native(root);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.platform === 'win32'
      ? canonical.toLowerCase() !== root.toLowerCase()
      : canonical !== root)
  )
    throw new Error('Managed profile root is unavailable.');
  const profile = join(root, name!);
  if (option === 'new-profile') {
    if (!createFreshDesktopProfile(profile))
      throw new Error('Managed profile could not be created.');
  } else {
    const existing = lstatSync(profile);
    const real = realpathSync.native(profile);
    if (
      !existing.isDirectory() ||
      existing.isSymbolicLink() ||
      (process.platform === 'win32'
        ? real.toLowerCase() !== profile.toLowerCase()
        : real !== profile)
    )
      throw new Error('Managed profile is unavailable.');
  }
  return profile;
}
