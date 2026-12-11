import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  consumeFreshDesktopProfile,
  createFreshDesktopProfile,
} from './fresh-profile-provenance.js';

it('spends an exclusive birth once and never upgrades an existing or cleared profile', () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'joy-fresh-profile-')));
  try {
    const fresh = join(base, 'fresh');
    expect(createFreshDesktopProfile(fresh)).toBe(true);
    expect(createFreshDesktopProfile(fresh)).toBe(false);
    expect(consumeFreshDesktopProfile(fresh, 'absent')).toBe(true);
    expect(consumeFreshDesktopProfile(fresh, 'absent')).toBe(false);
    expect(createFreshDesktopProfile(fresh)).toBe(false);
    const existing = join(base, 'existing');
    mkdirSync(existing);
    writeFileSync(join(existing, 'owner-data'), 'preserve');
    expect(createFreshDesktopProfile(existing)).toBe(false);
    expect(consumeFreshDesktopProfile(existing, 'absent')).toBe(false);
    expect(readFileSync(join(existing, 'owner-data'), 'utf8')).toBe('preserve');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it.each(['existing', 'unknown'] as const)(
  'burns the marker before exposing %s policy state',
  (state) => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'joy-fresh-profile-')));
    try {
      const directory = join(base, 'fresh');
      expect(createFreshDesktopProfile(directory)).toBe(true);
      expect(consumeFreshDesktopProfile(directory, state)).toBe(false);
      expect(consumeFreshDesktopProfile(directory, 'absent')).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

it('does not grant after a malformed or lost marker', () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'joy-fresh-profile-')));
  try {
    const directory = join(base, 'fresh');
    expect(createFreshDesktopProfile(directory)).toBe(true);
    writeFileSync(join(directory, '.joy-agent-policy-origin-v1.pending'), 'damaged');
    expect(consumeFreshDesktopProfile(directory, 'absent')).toBe(false);
    expect(createFreshDesktopProfile(directory)).toBe(false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it('rejects a fresh marker copied into an unrelated existing profile', () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'joy-fresh-profile-')));
  try {
    const fresh = join(base, 'fresh'),
      old = join(base, 'old');
    expect(createFreshDesktopProfile(fresh)).toBe(true);
    mkdirSync(old);
    copyFileSync(
      join(fresh, '.joy-agent-policy-origin-v1.pending'),
      join(old, '.joy-agent-policy-origin-v1.pending'),
    );
    expect(consumeFreshDesktopProfile(old, 'absent')).toBe(false);
    expect(consumeFreshDesktopProfile(fresh, 'absent')).toBe(true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
