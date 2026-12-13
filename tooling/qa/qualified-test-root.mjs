import { realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

/** Scratch parent for tests that need a short, local Windows fixture path. */
export function qualifiedTestRoot(configured = process.env.JOY_MEDIA_TEST_FIXTURE_ROOT) {
  const windows = process.platform === 'win32';
  if (configured === undefined) return windows ? 'C:\\jgp' : tmpdir();
  if (!isAbsolute(configured) || (windows && !/^[a-z]:[\\/]/iu.test(configured))) {
    throw new Error('JOY_MEDIA_TEST_FIXTURE_ROOT must be an absolute local path.');
  }
  const requested = resolve(configured);
  const canonical = realpathSync.native(requested);
  const same = windows
    ? canonical.toLowerCase() === requested.toLowerCase()
    : canonical === requested;
  if (!same || !statSync(canonical).isDirectory()) {
    throw new Error('JOY_MEDIA_TEST_FIXTURE_ROOT must be an existing directory without aliases.');
  }
  return canonical;
}
