import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { selectManagedDesktopProfile } from './managed-desktop-profile.js';
import { consumeFreshDesktopProfile } from './fresh-profile-provenance.js';

it('creates an explicit isolated profile once and reopens it without recreating authority', () => {
  const appData = realpathSync.native(mkdtempSync(join(tmpdir(), 'joy-managed-profile-')));
  try {
    expect(selectManagedDesktopProfile(appData, [])).toBeUndefined();
    const profile = selectManagedDesktopProfile(appData, ['--joy-new-profile=editing']);
    expect(profile).toBe(join(appData, 'JOY Media Profiles', 'editing'));
    expect(() => selectManagedDesktopProfile(appData, ['--joy-new-profile=editing'])).toThrow();
    expect(selectManagedDesktopProfile(appData, ['--joy-profile=editing'])).toBe(profile);
    expect(consumeFreshDesktopProfile(profile!, 'absent')).toBe(true);
    expect(consumeFreshDesktopProfile(profile!, 'absent')).toBe(false);
    expect(() => selectManagedDesktopProfile(appData, ['--joy-new-profile=../escape'])).toThrow();
    expect(() => selectManagedDesktopProfile(appData, ['--joy-new-profile'])).toThrow();
    expect(() =>
      selectManagedDesktopProfile(appData, ['--joy-profile=editing', '--joy-new-profile=other']),
    ).toThrow();
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});
