import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pruneEmptyDirectories } from './isolated-install-lifecycle.mjs';
import { syncDirectoryIncremental } from './incremental-sync.mjs';

/**
 * `test:smoke-packaged`: launches a copy of the staged `dist/joy-media-unpacked` folder from the
 * temp directory, with its own node_modules as a packaged app has, under a real Electron binary
 * with `NODE_ENV=production` and `--smoke`, and asserts (not just logs) that it loaded
 * `joy-media-app://renderer/index.html` and exited cleanly — the packaged-mode
 * counterpart to the dev-mode `test:smoke` added in wave 9, which never awaited its `loadURL`
 * call. Requires `pnpm --filter @joy-media/desktop build` (compiles the main process and, via
 * `scripts/copy-static.mjs`, the preload `.cjs` bridge) and `pnpm --filter @joy-media/desktop
 * package:unpacked` (stages `apps/desktop/renderer` from the built editor-web bundle) to have
 * already run.
 */

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function isSameOrInside(parentDir, candidateDir) {
  const normParent =
    process.platform === 'win32' ? resolve(parentDir).toLowerCase() : resolve(parentDir);
  const normCandidate =
    process.platform === 'win32' ? resolve(candidateDir).toLowerCase() : resolve(candidateDir);
  const rel = relative(normParent, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function assertOutsideRepository(repoRoot, targetDir) {
  const resolvedRepo = resolve(repoRoot);
  const resolvedTarget = resolve(targetDir);
  if (isSameOrInside(resolvedRepo, resolvedTarget)) {
    throw new Error(
      `Packaged smoke mirror ${resolvedTarget} must reside outside repository ${resolvedRepo}.`,
    );
  }
  if (existsSync(resolvedRepo) && existsSync(resolvedTarget)) {
    const realRepo = realpathSync.native(resolvedRepo);
    const realTarget = realpathSync.native(resolvedTarget);
    if (isSameOrInside(realRepo, realTarget)) {
      throw new Error(
        `Packaged smoke mirror realpath ${realTarget} resolves inside repository ${realRepo}.`,
      );
    }
  }
}

function tryAcquireMirrorLock(lockPath, ownerPid) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(
        lockPath,
        `${JSON.stringify({ pid: ownerPid, acquiredAt: new Date().toISOString() })}\n`,
        { encoding: 'utf8', flag: 'wx' },
      );
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') return false;
      try {
        const existing = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (isProcessAlive(existing?.pid)) {
          return false;
        }
      } catch {
        // Malformed stale lock: remove and retry once.
      }
      try {
        rmSync(lockPath, { force: true });
      } catch {
        return false;
      }
    }
  }
  return false;
}

/**
 * Prepares an outside-repository real-file mirror of `unpackedDir` in `tempRoot` (never symlinks
 * or junctions, preserving Node ESM/CJS `realpath` isolation from repository `node_modules`),
 * plus a fresh disposable `--user-data-dir` profile per run. Falls back to a fresh one-off copy
 * if another live process concurrently holds the mirror lock or `forceFreshCopy` is set.
 */
export async function prepareIsolatedSmokeMirror({
  unpackedDir,
  repoRoot,
  tempRoot = tmpdir(),
  forceFreshCopy = process.env.JOY_MEDIA_SMOKE_FRESH_COPY === '1',
  ownerPid = process.pid,
}) {
  const resolvedUnpacked = resolve(unpackedDir);
  const resolvedTempRoot = resolve(tempRoot);
  mkdirSync(resolvedTempRoot, { recursive: true });
  assertOutsideRepository(repoRoot, resolvedTempRoot);

  const mirrorKey = createHash('sha256')
    .update(process.platform === 'win32' ? resolvedUnpacked.toLowerCase() : resolvedUnpacked)
    .digest('hex')
    .slice(0, 12);
  const mirrorRoot = join(resolvedTempRoot, `joy-media-smoke-mirror-${mirrorKey}`);
  mkdirSync(mirrorRoot, { recursive: true });
  assertOutsideRepository(repoRoot, mirrorRoot);
  const lockPath = join(mirrorRoot, '.smoke-mirror.lock');

  if (!forceFreshCopy && tryAcquireMirrorLock(lockPath, ownerPid)) {
    const stagedAppCopy = join(mirrorRoot, 'app');
    const profileDir = mkdtempSync(join(resolvedTempRoot, 'joy-media-smoke-profile-'));
    try {
      const syncStats = await syncDirectoryIncremental(resolvedUnpacked, stagedAppCopy, {
        dereference: false,
      });
      pruneEmptyDirectories(stagedAppCopy);
      assertOutsideRepository(repoRoot, stagedAppCopy);
      return {
        stagedAppCopy,
        profileDir,
        usedMirror: true,
        syncStats,
        release() {
          try {
            rmSync(profileDir, { recursive: true, force: true });
          } catch {
            // Non-fatal profile cleanup
          }
          try {
            rmSync(lockPath, { force: true });
          } catch {
            // Non-fatal lock cleanup
          }
        },
      };
    } catch (error) {
      try {
        rmSync(profileDir, { recursive: true, force: true });
      } catch {
        // Non-fatal cleanup
      }
      try {
        rmSync(lockPath, { force: true });
      } catch {
        // Non-fatal cleanup
      }
      throw error;
    }
  }

  const tempUserData = mkdtempSync(join(resolvedTempRoot, 'joy-media-smoke-pkg-'));
  const stagedAppCopy = join(tempUserData, 'app');
  const profileDir = join(tempUserData, 'profile');
  cpSync(resolvedUnpacked, stagedAppCopy, { recursive: true });
  assertOutsideRepository(repoRoot, stagedAppCopy);
  return {
    stagedAppCopy,
    profileDir,
    usedMirror: false,
    syncStats: { copiedFiles: -1, skippedFiles: 0, removedEntries: 0, copiedBytes: 0 },
    release() {
      try {
        rmSync(tempUserData, { recursive: true, force: true });
      } catch {
        // Non-fatal cleanup
      }
    },
  };
}

export async function runSmokePackaged() {
  const require = createRequire(import.meta.url);
  const desktopRoot = resolve(import.meta.dirname, '..');
  const repoRoot = resolve(desktopRoot, '..', '..');
  const compiledMainEntry = resolve(desktopRoot, 'dist', 'main', 'electron-entry.js');
  const rendererIndex = resolve(desktopRoot, 'renderer', 'index.html');
  const unpackedDir = resolve(desktopRoot, 'dist', 'joy-media-unpacked');
  const requiredLicenseFiles = [
    resolve(unpackedDir, 'LICENSE'),
    resolve(unpackedDir, 'THIRD_PARTY_NOTICES.md'),
    resolve(unpackedDir, 'renderer', 'licenses', 'third-party', 'MPL-2.0.txt'),
    resolve(unpackedDir, 'renderer', 'licenses', 'fonts', 'OFL-1.1.txt'),
    resolve(unpackedDir, 'renderer', 'licenses', 'fonts', 'FONT-ATTRIBUTIONS.md'),
    resolve(unpackedDir, 'renderer', 'licenses', 'third-party', 'GL-TRANSITIONS-LICENSE'),
  ];

  function fail(message) {
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }

  if (!existsSync(compiledMainEntry)) {
    fail(
      `${compiledMainEntry} does not exist. Run 'pnpm --filter @joy-media/desktop build' before ` +
        `test:smoke-packaged.`,
    );
    return;
  }
  if (!existsSync(rendererIndex)) {
    fail(
      `${rendererIndex} does not exist. Run 'pnpm --filter @joy-media/desktop package:unpacked' ` +
        `before test:smoke-packaged.`,
    );
    return;
  }
  if (requiredLicenseFiles.some((path) => !existsSync(path))) {
    fail(
      'The unpacked release is missing one or more required project/dependency license files. ' +
        "Run 'pnpm --filter @joy-media/desktop package:unpacked' again.",
    );
    return;
  }

  // Validate THIRD_PARTY_NOTICES.md references
  let noticeValid = true;
  const noticeContent = readFileSync(resolve(unpackedDir, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const linkPattern = /\[([^\]]+)\]\(([^)]+)\)/g;
  for (let m; (m = linkPattern.exec(noticeContent)) !== null;) {
    const target = m[2];
    if (/^https?:\/\//i.test(target)) continue;
    const resolvedTarget = resolve(unpackedDir, target);
    const pathFromPackageRoot = relative(unpackedDir, resolvedTarget);
    if (
      pathFromPackageRoot === '..' ||
      pathFromPackageRoot.startsWith(`..${sep}`) ||
      isAbsolute(pathFromPackageRoot)
    ) {
      fail(`THIRD_PARTY_NOTICES.md local link escapes package directory: ${target}`);
      noticeValid = false;
      continue;
    }
    if (!existsSync(resolvedTarget)) {
      fail(`THIRD_PARTY_NOTICES.md references missing local file: ${target}`);
      noticeValid = false;
    }
  }
  if (!noticeContent.includes('https://github.com/Vanilagy/mediabunny/tree/v1.55.7')) {
    fail(
      'THIRD_PARTY_NOTICES.md is missing the required upstream source URL ' +
        'https://github.com/Vanilagy/mediabunny/tree/v1.55.7',
    );
    noticeValid = false;
  }
  if (!noticeValid) return;

  const electronPath = /** @type {string} */ (require('electron'));
  // Launch a copy of the staged folder from outside the repository, not apps/desktop. Only the
  // staged node_modules is what a packaged app has: apps/desktop, and any folder inside the
  // repository, resolves workspace packages through the pnpm symlinks above it, so a package
  // that the stager forgot would never fail there (provider-oauth shipped that way).
  const forceFreshCopy =
    process.argv.includes('--fresh-copy') || process.env.JOY_MEDIA_SMOKE_FRESH_COPY === '1';
  const session = await prepareIsolatedSmokeMirror({
    unpackedDir,
    repoRoot,
    forceFreshCopy,
  });
  let result;
  try {
    result = spawnSync(
      electronPath,
      [session.stagedAppCopy, '--smoke', `--user-data-dir=${session.profileDir}`],
      {
        cwd: session.stagedAppCopy,
        env: { ...process.env, NODE_ENV: 'production' },
        encoding: 'utf8',
        // A main-process startup error opens a blocking dialog; fail the run instead of hanging.
        timeout: 60_000,
        killSignal: 'SIGKILL',
      },
    );
  } finally {
    session.release();
  }

  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  process.stdout.write(stdout);
  const passed =
    result.status === 0 &&
    stdout.includes('[joy-desktop] packaged renderer smoke passed') &&
    !stderr.includes('[joy-desktop] packaged renderer smoke failed');
  if (passed) {
    process.stderr.write('test:smoke-packaged passed\n');
  } else {
    process.stderr.write(stderr);
    fail(`test:smoke-packaged failed (electron exited ${String(result.status)}).`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await runSmokePackaged();
}
