import { createHash, randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const WINDOWS_INSTALL_REQUIRED_FILES = [
  'joy-media.exe',
  'bin/joy-cli-node.exe',
  'bin/joy.cmd',
  'bin/joy-media.cmd',
  'resources/app/package.json',
  'resources/app/renderer/headless-render.html',
  'resources/app/cli/joy-media-bundle.mjs',
  'resources/app/worker/joy-worker.exe',
];

const WINDOWS_INSTALL_RECEIPT = 'install-receipt.json';
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

export class IsolatedInstallError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'IsolatedInstallError';
    this.code = code;
    this.rolledBack = details.rolledBack ?? false;
    this.details = details;
  }
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function normalizeForCompare(pathValue) {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(parentPath, candidatePath) {
  const rel = relative(parentPath, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function isSameOrWithin(parentPath, candidatePath) {
  const rel = relative(parentPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertNoSymlinksOnWalk(fromAncestor, targetPath) {
  const rel = relative(fromAncestor, targetPath);
  const parts = rel === '' ? [] : rel.split(sep).filter(Boolean);
  let cursor = fromAncestor;
  if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
    throw new IsolatedInstallError('SYMLINK_FORBIDDEN', `Symlink forbidden at boundary: ${cursor}`);
  }
  for (const part of parts) {
    cursor = join(cursor, part);
    if (!existsSync(cursor)) break;
    if (lstatSync(cursor).isSymbolicLink()) {
      throw new IsolatedInstallError('SYMLINK_FORBIDDEN', `Symlink forbidden in path: ${cursor}`);
    }
  }
}

function deepestExistingAncestor(targetPath, boundaryRoot) {
  let cursor = resolve(targetPath);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    if (!isSameOrWithin(boundaryRoot, parent)) {
      return boundaryRoot;
    }
    cursor = parent;
  }
  return cursor;
}

function assertNotSystemOrRealUserPath(resolvedTarget) {
  const normTarget = normalizeForCompare(resolvedTarget);
  const parsedRoot = resolve(resolvedTarget, sep);
  if (normTarget === normalizeForCompare(parsedRoot)) {
    throw new IsolatedInstallError(
      'OUT_OF_ROOT',
      `Refusing drive/filesystem root: ${resolvedTarget}`,
    );
  }
  if (/^[a-z]:\\?$/i.test(resolvedTarget.trim())) {
    throw new IsolatedInstallError('OUT_OF_ROOT', `Refusing drive root: ${resolvedTarget}`);
  }
  const env = process.env;
  const forbiddenExact = [
    env.SystemRoot,
    env.WINDIR,
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.APPDATA ? join(env.APPDATA, '@joy-media') : undefined,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs') : undefined,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'JOY Media') : undefined,
    env.USERPROFILE ? join(env.USERPROFILE, 'Documents', 'JOY Projects') : undefined,
  ].filter(Boolean);

  for (const forbidden of forbiddenExact) {
    const normForbidden = normalizeForCompare(forbidden);
    if (
      normTarget === normForbidden ||
      isSameOrWithin(normForbidden, normTarget) ||
      isSameOrWithin(normTarget, normForbidden)
    ) {
      // Only block when the resolved target actually overlaps a real system/user path.
      // Isolated test boundaries under temp/scratch won't match unless a caller passes real AppData.
      throw new IsolatedInstallError(
        'OUT_OF_ROOT',
        `Refusing non-isolated host/user target overlapping ${forbidden}: ${resolvedTarget}`,
      );
    }
  }
}

/**
 * Verifies that `targetPath` is strictly confined under `boundaryRoot`, traverses no symlinks,
 * and does not point at any system or real user profile path.
 */
export function assertIsolatedSandboxTarget(targetPath, boundaryRoot, options = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    throw new IsolatedInstallError('OUT_OF_ROOT', 'Target path must be a non-empty string.');
  }
  if (typeof boundaryRoot !== 'string' || boundaryRoot.trim() === '') {
    throw new IsolatedInstallError('OUT_OF_ROOT', 'Boundary root must be a non-empty string.');
  }
  const resolvedBoundary = resolve(boundaryRoot);
  if (!existsSync(resolvedBoundary)) {
    throw new IsolatedInstallError(
      'OUT_OF_ROOT',
      `Isolation boundary root does not exist: ${resolvedBoundary}`,
    );
  }
  const boundaryStat = lstatSync(resolvedBoundary);
  if (boundaryStat.isSymbolicLink() || !boundaryStat.isDirectory()) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Isolation boundary root must be a regular non-symlink directory: ${resolvedBoundary}`,
    );
  }
  const realBoundary = realpathSync.native(resolvedBoundary);
  if (normalizeForCompare(realBoundary) !== normalizeForCompare(resolvedBoundary)) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Isolation boundary root traverses a symlink: ${resolvedBoundary}`,
    );
  }

  const resolvedTarget = resolve(targetPath);
  if (!isWithin(resolvedBoundary, resolvedTarget)) {
    throw new IsolatedInstallError(
      'OUT_OF_ROOT',
      `Target "${resolvedTarget}" escapes isolation boundary "${resolvedBoundary}".`,
    );
  }
  assertNotSystemOrRealUserPath(resolvedTarget);
  assertNoSymlinksOnWalk(resolvedBoundary, resolvedTarget);

  const existingAncestor = deepestExistingAncestor(resolvedTarget, resolvedBoundary);
  const realAncestor = realpathSync.native(existingAncestor);
  if (!isSameOrWithin(realBoundary, realAncestor)) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Target "${resolvedTarget}" resolves outside isolation boundary "${realBoundary}".`,
    );
  }
  if (options.mustExist) {
    if (!existsSync(resolvedTarget)) {
      throw new IsolatedInstallError('NOT_INSTALLED', `Target does not exist: ${resolvedTarget}`);
    }
    const stat = lstatSync(resolvedTarget);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new IsolatedInstallError(
        'SYMLINK_FORBIDDEN',
        `Target must be a non-symlink directory: ${resolvedTarget}`,
      );
    }
  }
  return resolvedTarget;
}

export function assertDisjointSandboxRoots(boundaryRoot, installRoot, profileRoot, projectsRoot) {
  const install = assertIsolatedSandboxTarget(installRoot, boundaryRoot);
  const profile = assertIsolatedSandboxTarget(profileRoot, boundaryRoot);
  const projects = assertIsolatedSandboxTarget(projectsRoot, boundaryRoot);

  const pairs = [
    ['installRoot', install, 'profileRoot', profile],
    ['installRoot', install, 'projectsRoot', projects],
    ['profileRoot', profile, 'projectsRoot', projects],
  ];
  for (const [nameA, pathA, nameB, pathB] of pairs) {
    if (isSameOrWithin(pathA, pathB) || isSameOrWithin(pathB, pathA)) {
      throw new IsolatedInstallError(
        'OUT_OF_ROOT',
        `${nameA} (${pathA}) and ${nameB} (${pathB}) must be disjoint inside the isolation sandbox.`,
      );
    }
  }
  return { installRoot: install, profileRoot: profile, projectsRoot: projects };
}

/**
 * Walks a directory without following symlinks and returns sorted `{ path, bytes, sha256 }` entries.
 */
export function snapshotDirectoryDigests(dirPath) {
  const resolved = resolve(dirPath);
  if (!existsSync(resolved)) {
    return { exists: false, files: [] };
  }
  const rootStat = lstatSync(resolved);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Snapshot root must be a regular directory: ${resolved}`,
    );
  }
  const files = [];
  function walk(currentDir, prefix = '') {
    for (const entryName of readdirSync(currentDir).sort()) {
      const rel = prefix ? `${prefix}/${entryName}` : entryName;
      const full = join(currentDir, entryName);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) {
        throw new IsolatedInstallError(
          'SYMLINK_FORBIDDEN',
          `Symlink forbidden in directory: ${full}`,
        );
      }
      if (info.isDirectory()) {
        walk(full, rel);
      } else if (info.isFile()) {
        files.push({
          path: rel,
          bytes: info.size,
          sha256: sha256File(full),
        });
      } else {
        throw new IsolatedInstallError('INVALID_PAYLOAD', `Unsupported entry type at ${full}`);
      }
    }
  }
  walk(resolved);
  return { exists: true, files };
}

function assertSnapshotsEqual(expected, actual, label) {
  if (expected.exists !== actual.exists || expected.files.length !== actual.files.length) {
    throw new IsolatedInstallError(
      'UPGRADE_FAILED',
      `${label} file inventory changed unexpectedly (expected ${expected.files.length} files, found ${actual.files.length}).`,
    );
  }
  for (let i = 0; i < expected.files.length; i += 1) {
    const a = expected.files[i];
    const b = actual.files[i];
    if (a.path !== b.path || a.bytes !== b.bytes || a.sha256 !== b.sha256) {
      throw new IsolatedInstallError(
        'UPGRADE_FAILED',
        `${label} file digest changed for ${a.path}: ${a.sha256} -> ${b.sha256}`,
      );
    }
  }
}

/**
 * Validates that a Windows x64 installer payload directory contains all required binaries and metadata,
 * traverses no symlinks, and reports its version and SHA-256 file inventory.
 */
export function validateWindowsInstallPayload(payloadRoot) {
  const resolved = resolve(payloadRoot);
  if (!existsSync(resolved)) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Payload directory does not exist: ${resolved}`,
    );
  }
  const rootStat = lstatSync(resolved);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Payload root must be a non-symlink directory: ${resolved}`,
    );
  }
  if (normalizeForCompare(realpathSync.native(resolved)) !== normalizeForCompare(resolved)) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Payload root traverses a symlink: ${resolved}`,
    );
  }

  const snapshot = snapshotDirectoryDigests(resolved);
  const byPath = new Map(snapshot.files.map((entry) => [entry.path, entry]));
  const missing = WINDOWS_INSTALL_REQUIRED_FILES.filter((rel) => !byPath.has(rel));
  if (missing.length > 0) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Windows install payload is missing required files: ${missing.join(', ')}`,
    );
  }
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(resolved, 'resources', 'app', 'package.json'), 'utf8'));
  } catch (err) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Invalid resources/app/package.json in payload: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof pkg?.version !== 'string' || !SEMVER_RE.test(pkg.version)) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Invalid payload version in resources/app/package.json: ${JSON.stringify(pkg?.version)}`,
    );
  }
  return {
    payloadRoot: resolved,
    version: pkg.version,
    fileCount: snapshot.files.length,
    files: snapshot.files,
  };
}

function readInstalledVersion(installRoot) {
  const exePath = join(installRoot, 'joy-media.exe');
  const pkgPath = join(installRoot, 'resources', 'app', 'package.json');
  if (!existsSync(exePath) || !existsSync(pkgPath)) {
    throw new IsolatedInstallError(
      'NOT_INSTALLED',
      `Target is not a complete JOY Media installation: ${installRoot}`,
    );
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (typeof pkg?.version !== 'string' || !SEMVER_RE.test(pkg.version)) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Installed resources/app/package.json has invalid version: ${JSON.stringify(pkg?.version)}`,
    );
  }
  return pkg.version;
}

function writeReceiptAtomic(installRoot, payloadInfo) {
  const receipt = {
    schemaVersion: 1,
    isolated: true,
    platform: 'win32',
    arch: 'x64',
    version: payloadInfo.version,
    installedAt: new Date().toISOString(),
    files: payloadInfo.files,
  };
  const target = join(installRoot, WINDOWS_INSTALL_RECEIPT);
  const tmp = join(
    installRoot,
    `.${WINDOWS_INSTALL_RECEIPT}.${randomBytes(6).toString('hex')}.tmp`,
  );
  writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
  return target;
}

/**
 * Installs a validated Windows x64 payload into an isolated `installRoot`, verifying user data in
 * `profileRoot` and `projectsRoot` remains untouched.
 */
export function installIsolatedWindowsApp({
  boundaryRoot,
  installRoot,
  profileRoot,
  projectsRoot,
  payloadRoot,
}) {
  const roots = assertDisjointSandboxRoots(boundaryRoot, installRoot, profileRoot, projectsRoot);
  const payload = validateWindowsInstallPayload(payloadRoot);

  if (existsSync(roots.installRoot)) {
    const existing = snapshotDirectoryDigests(roots.installRoot);
    if (existing.files.length > 0) {
      throw new IsolatedInstallError(
        'ALREADY_INSTALLED',
        `Isolated installRoot already contains files: ${roots.installRoot}`,
      );
    }
    rmSync(roots.installRoot, { recursive: true, force: true });
  }

  const preProfile = snapshotDirectoryDigests(roots.profileRoot);
  const preProjects = snapshotDirectoryDigests(roots.projectsRoot);

  const parentDir = dirname(roots.installRoot);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = join(parentDir, `.joy-install-stage-${randomBytes(6).toString('hex')}`);
  try {
    cpSync(payload.payloadRoot, stageDir, { recursive: true, dereference: false });
    const stagedSnapshot = snapshotDirectoryDigests(stageDir);
    assertSnapshotsEqual({ exists: true, files: payload.files }, stagedSnapshot, 'Staged payload');
    writeReceiptAtomic(stageDir, payload);
    renameSync(stageDir, roots.installRoot);
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }

  const postProfile = snapshotDirectoryDigests(roots.profileRoot);
  const postProjects = snapshotDirectoryDigests(roots.projectsRoot);
  assertSnapshotsEqual(preProfile, postProfile, 'User profile');
  assertSnapshotsEqual(preProjects, postProjects, 'User projects');

  const installedSnapshot = snapshotDirectoryDigests(roots.installRoot);
  return {
    ok: true,
    version: payload.version,
    installRoot: roots.installRoot,
    installedFileCount: installedSnapshot.files.length,
    fileDigests: payload.files,
    userDataPreserved: true,
  };
}

/**
 * Atomically upgrades an existing isolated Windows x64 installation to `payloadRoot`, rolling back to
 * the prior installation if a mid-update fault is injected or occurs, and verifying user data hashes.
 */
export function upgradeIsolatedWindowsApp({
  boundaryRoot,
  installRoot,
  profileRoot,
  projectsRoot,
  payloadRoot,
  expectedFromVersion,
  injectFault,
}) {
  const roots = assertDisjointSandboxRoots(boundaryRoot, installRoot, profileRoot, projectsRoot);
  assertIsolatedSandboxTarget(roots.installRoot, boundaryRoot, { mustExist: true });

  const previousVersion = readInstalledVersion(roots.installRoot);
  if (expectedFromVersion !== undefined && previousVersion !== expectedFromVersion) {
    throw new IsolatedInstallError(
      'VERSION_MISMATCH',
      `Expected installed version ${expectedFromVersion}, found ${previousVersion}.`,
    );
  }
  const payload = validateWindowsInstallPayload(payloadRoot);

  const preInstall = snapshotDirectoryDigests(roots.installRoot);
  const preProfile = snapshotDirectoryDigests(roots.profileRoot);
  const preProjects = snapshotDirectoryDigests(roots.projectsRoot);

  const parentDir = dirname(roots.installRoot);
  const token = randomBytes(6).toString('hex');
  const stageDir = join(parentDir, `.joy-upgrade-stage-${token}`);
  const backupDir = join(parentDir, `.joy-upgrade-backup-${token}`);

  let movedToBackup = false;
  try {
    if (injectFault === 'during-stage') {
      mkdirSync(stageDir, { recursive: true });
      writeFileSync(join(stageDir, 'partial-staged.tmp'), 'interrupted-stage', 'utf8');
      throw new Error('Simulated mid-stage update interruption');
    }

    cpSync(payload.payloadRoot, stageDir, { recursive: true, dereference: false });
    const stagedSnapshot = snapshotDirectoryDigests(stageDir);
    assertSnapshotsEqual({ exists: true, files: payload.files }, stagedSnapshot, 'Upgrade stage');
    writeReceiptAtomic(stageDir, payload);

    if (typeof injectFault === 'function') {
      injectFault('before-swap', { stageDir, installRoot: roots.installRoot });
    }

    renameSync(roots.installRoot, backupDir);
    movedToBackup = true;

    if (injectFault === 'after-backup-swap') {
      mkdirSync(roots.installRoot, { recursive: true });
      writeFileSync(join(roots.installRoot, 'partial-corrupt.tmp'), 'interrupted-replace', 'utf8');
      throw new Error('Simulated mid-replacement update interruption');
    }

    renameSync(stageDir, roots.installRoot);
    if (typeof injectFault === 'function') {
      injectFault('after-replace', { backupDir, installRoot: roots.installRoot });
    }

    const installedVersion = readInstalledVersion(roots.installRoot);
    if (installedVersion !== payload.version) {
      throw new Error(
        `Upgraded version mismatch: expected ${payload.version}, found ${installedVersion}`,
      );
    }

    rmSync(backupDir, { recursive: true, force: true });
  } catch (error) {
    let rolledBack = false;
    if (movedToBackup && existsSync(backupDir)) {
      rmSync(roots.installRoot, { recursive: true, force: true });
      renameSync(backupDir, roots.installRoot);
      rolledBack = true;
    } else if (!movedToBackup && existsSync(roots.installRoot)) {
      rolledBack = true;
    }
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });

    const restoredInstall = snapshotDirectoryDigests(roots.installRoot);
    const postProfile = snapshotDirectoryDigests(roots.profileRoot);
    const postProjects = snapshotDirectoryDigests(roots.projectsRoot);
    assertSnapshotsEqual(preInstall, restoredInstall, 'Rolled-back installation');
    assertSnapshotsEqual(preProfile, postProfile, 'User profile after rollback');
    assertSnapshotsEqual(preProjects, postProjects, 'User projects after rollback');

    const leftovers = readdirSync(parentDir).filter(
      (name) => name.startsWith('.joy-upgrade-stage-') || name.startsWith('.joy-upgrade-backup-'),
    );
    if (leftovers.length > 0) {
      throw new IsolatedInstallError(
        'UPGRADE_FAILED',
        `Rollback left staging remnants: ${leftovers.join(', ')}`,
        { rolledBack: false, leftovers },
      );
    }

    throw new IsolatedInstallError(
      'UPGRADE_FAILED',
      `Upgrade from ${previousVersion} to ${payload.version} interrupted and atomically rolled back: ${
        error instanceof Error ? error.message : String(error)
      }`,
      {
        rolledBack,
        restoredVersion: readInstalledVersion(roots.installRoot),
        previousVersion,
        targetVersion: payload.version,
        userDataPreserved: true,
      },
    );
  }

  const postProfile = snapshotDirectoryDigests(roots.profileRoot);
  const postProjects = snapshotDirectoryDigests(roots.projectsRoot);
  assertSnapshotsEqual(preProfile, postProfile, 'User profile after upgrade');
  assertSnapshotsEqual(preProjects, postProjects, 'User projects after upgrade');

  const leftovers = readdirSync(parentDir).filter(
    (name) => name.startsWith('.joy-upgrade-stage-') || name.startsWith('.joy-upgrade-backup-'),
  );
  if (leftovers.length > 0) {
    throw new IsolatedInstallError(
      'UPGRADE_FAILED',
      `Upgrade left staging remnants: ${leftovers.join(', ')}`,
    );
  }

  return {
    ok: true,
    previousVersion,
    currentVersion: payload.version,
    rolledBack: false,
    installFileCount: payload.fileCount,
    userDataPreserved: true,
    profileDigestsAfter: postProfile.files,
    projectsDigestsAfter: postProjects.files,
  };
}

/**
 * Uninstalls an isolated Windows x64 JOY Media installation from `installRoot` while proving
 * user `.joyproj` folders, owned media, and profile databases remain 100% intact.
 */
export function uninstallIsolatedWindowsApp({
  boundaryRoot,
  installRoot,
  profileRoot,
  projectsRoot,
}) {
  const roots = assertDisjointSandboxRoots(boundaryRoot, installRoot, profileRoot, projectsRoot);
  assertIsolatedSandboxTarget(roots.installRoot, boundaryRoot, { mustExist: true });

  const exePath = join(roots.installRoot, 'joy-media.exe');
  if (!existsSync(exePath) || lstatSync(exePath).isSymbolicLink() || !lstatSync(exePath).isFile()) {
    throw new IsolatedInstallError(
      'UNINSTALL_REFUSED',
      `Refusing to remove ${roots.installRoot}: joy-media.exe is missing or unsafe.`,
    );
  }

  const preInstall = snapshotDirectoryDigests(roots.installRoot);
  const preProfile = snapshotDirectoryDigests(roots.profileRoot);
  const preProjects = snapshotDirectoryDigests(roots.projectsRoot);

  rmSync(roots.installRoot, { recursive: true, force: false });

  if (existsSync(roots.installRoot)) {
    throw new IsolatedInstallError(
      'UNINSTALL_REFUSED',
      `Install directory ${roots.installRoot} still exists after uninstall.`,
    );
  }
  const postProfile = snapshotDirectoryDigests(roots.profileRoot);
  const postProjects = snapshotDirectoryDigests(roots.projectsRoot);
  assertSnapshotsEqual(preProfile, postProfile, 'User profile after uninstall');
  assertSnapshotsEqual(preProjects, postProjects, 'User projects after uninstall');

  return {
    ok: true,
    removedInstallRoot: roots.installRoot,
    removedInstallBasename: basename(roots.installRoot),
    removedFilesCount: preInstall.files.length,
    installRootExists: false,
    userDataPreserved: true,
    profileDigestsAfter: postProfile.files,
    projectsDigestsAfter: postProjects.files,
  };
}
