import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statfsSync,
} from 'node:fs';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  folderError,
  type FolderResult,
  type ProjectFolderHandle,
} from './project-folder-contract.js';

const ID = /^[\u0020-\u{10ffff}]{1,256}$/u;
type Identity = { dev: bigint; ino: bigint; birthtimeNs: bigint };
const states = new WeakMap<ProjectFolderHandle, FolderHandle>();
interface ReadGuard {
  close(): Promise<void>;
}
async function acquireGuard(
  path: string,
  mode: 'read-only' | 'write',
  expected: Identity,
): Promise<ReadGuard | undefined> {
  let fd: number | undefined;
  try {
    if (process.platform === 'linux') {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!equal(fstatSync(fd, { bigint: true }), expected)) {
        closeSync(fd);
        return undefined;
      }
    }
    const ps =
      "$ErrorActionPreference='Stop'; try {$a=if($env:JOY_FOLDER_GUARD_MODE -eq 'write'){[IO.FileAccess]::ReadWrite}else{[IO.FileAccess]::Read}; $s=if($env:JOY_FOLDER_GUARD_MODE -eq 'write'){[IO.FileShare]::ReadWrite}else{[IO.FileShare]::Read}; $f=[IO.File]::Open($env:JOY_FOLDER_GUARD_PATH,[IO.FileMode]::Open,$a,$s); [Console]::Out.WriteLine('READY'); [Console]::ReadLine()|Out-Null; $f.Dispose()} catch {exit 31}";
    const child =
      process.platform === 'linux'
        ? spawn(
            'flock',
            [
              '-n',
              mode === 'write' ? '-x' : '-s',
              '/proc/self/fd/3',
              'sh',
              '-c',
              'printf READY; read line',
            ],
            { stdio: ['pipe', 'pipe', 'ignore', fd!] },
          )
        : spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
            stdio: ['pipe', 'pipe', 'ignore'],
            env: { ...process.env, JOY_FOLDER_GUARD_PATH: path, JOY_FOLDER_GUARD_MODE: mode },
          });
    const ready = await new Promise<boolean>((done) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          done(value);
        }
      };
      const timer = setTimeout(() => {
        child.kill();
        finish(false);
      }, 10000);
      child.once('error', () => finish(false));
      child.once('exit', () => finish(false));
      child.stdout!.once('data', (chunk) => finish(String(chunk).startsWith('READY')));
    });
    if (!ready) {
      if (fd !== undefined) closeSync(fd);
      return undefined;
    }
    return {
      close: async () => {
        child.stdin!.end('stop\\n');
        await new Promise<void>((done) => {
          if (child.exitCode !== null || child.signalCode !== null) return done();
          const timer = setTimeout(() => child.kill(), 5000);
          child.once('exit', () => {
            clearTimeout(timer);
            done();
          });
        });
        if (fd !== undefined) closeSync(fd);
      },
    };
  } catch {
    if (fd !== undefined) closeSync(fd);
    return undefined;
  }
}
function immutablePath(path: string): string {
  return pathToFileURL(path).href + '?immutable=1';
}

const qualifiedWin32DriveCache = new Map<string, boolean>();

function probeWin32DriveInfo(device: string): string {
  const command = `$ErrorActionPreference='Stop';$d=[System.IO.DriveInfo]'${device}';"$($d.DriveFormat):$([int]$d.DriveType)"`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  }).trim();
}

export function qualifyWin32Drive(
  device: string,
  probe: (targetDevice: string) => string = probeWin32DriveInfo,
  cache: Map<string, boolean> = qualifiedWin32DriveCache,
): boolean {
  const normalizedDevice = device.toUpperCase();
  const cached = cache.get(normalizedDevice);
  if (cached !== undefined) return cached;
  try {
    const output = probe(normalizedDevice).trim();
    const sepIndex = output.indexOf(':');
    const driveFormat = sepIndex === -1 ? '' : output.slice(0, sepIndex).trim();
    const driveType = sepIndex === -1 ? '' : output.slice(sepIndex + 1).trim();
    if (driveFormat.length === 0) {
      return false;
    }
    const ok = driveFormat === 'NTFS' && driveType === '3';
    cache.set(normalizedDevice, ok);
    return ok;
  } catch {
    return false;
  }
}

/** Restrict the implementation to the host/filesystem combination with a tested anchor. */
function qualified(root: string): boolean {
  if (process.platform === 'linux') {
    // Walk up past missing entries, symlinks, or non-directories so ENOENT/unsafe-path
    // surface from validateFolderPaths on qualified ext4 volumes rather than returning unsupported.
    let current = resolve(root);
    while (true) {
      let fd: number | undefined;
      try {
        fd = openSync(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        if (Number(statfsSync(`/proc/self/fd/${fd}`).type) !== 0xef53) return false;
        const info = readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
        const id = /^mnt_id:\s*(\d+)$/mu.exec(info)?.[1];
        if (!id) return false;
        const line = readFileSync('/proc/self/mountinfo', 'utf8')
          .split('\n')
          .find((entry) => entry.split(' ', 1)[0] === id);
        return line?.split(' - ')[1]?.split(' ', 1)[0] === 'ext4';
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') {
          const parent = dirname(current);
          if (parent === current) return false;
          current = parent;
          continue;
        }
        return false;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
  }
  if (process.platform !== 'win32') return false;
  const drive = parse(root).root;
  if (!/^[A-Za-z]:\\$/u.test(drive)) return false;
  return qualifyWin32Drive(drive.slice(0, 2).toUpperCase());
}

export function sameCanonicalRealPath(left: string, right: string): boolean {
  const norm = (value: string): string => {
    const resolved = resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(left) === norm(right);
}

/**
 * Walk every ancestor from filesystem root using lstatSync (rejecting symlinks and
 * Windows junctions) and return the canonical native realpath, safely handling
 * Windows drive/folder casing and 8.3 short names (e.g. `USERNA~1`).
 */
export function resolveNonSymlinkRealPath(rawPath: string): string {
  const resolved = resolve(rawPath);
  const parts: string[] = [];
  let cursor = resolved;
  for (;;) {
    parts.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  parts.reverse();
  let canonicalParent: string | undefined;
  for (let i = 0; i < parts.length; i++) {
    const segment = basename(parts[i]!);
    const candidate = canonicalParent === undefined ? parts[i]! : join(canonicalParent, segment);
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      throw new Error('Unsafe path');
    }
    if (i < parts.length - 1 && !stat.isDirectory()) {
      throw new Error('Unsafe path');
    }
    const real = realpathSync.native(candidate);
    const isWin32ShortName = process.platform === 'win32' && /~\d+/u.test(segment);
    if (
      !sameCanonicalRealPath(real, candidate) &&
      !(
        isWin32ShortName &&
        canonicalParent !== undefined &&
        sameCanonicalRealPath(dirname(real), canonicalParent)
      )
    ) {
      throw new Error('Unsafe path');
    }
    canonicalParent = real;
  }
  return canonicalParent!;
}

function readIdentity(path: string, directory: boolean): Identity {
  const info = lstatSync(path, { bigint: true });
  if (
    info.isSymbolicLink() ||
    (directory && !info.isDirectory()) ||
    info.ino === 0n ||
    info.dev === 0n ||
    info.birthtimeNs <= 0n
  )
    throw new Error('Unsafe path');
  resolveNonSymlinkRealPath(path);
  return { dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs };
}
function identity(path: string): Identity {
  return readIdentity(path, false);
}

function directoryIdentityKey(value: Identity): string {
  return `${value.dev}:${value.ino}:${value.birthtimeNs}`;
}

export function projectDirectoryIdentity(path: string): string | undefined {
  try {
    return directoryIdentityKey(readIdentity(path, true));
  } catch {
    return undefined;
  }
}

function equal(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}
function existsNoFollow(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}
function inspectWalHeader(
  path: string,
  expected: Identity,
): 'wal' | 'non-wal' | 'damaged' | 'changed' {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!equal(fstatSync(fd, { bigint: true }), expected)) return 'changed';
    const header = Buffer.alloc(100);
    if (
      readSync(fd, header, 0, header.length, 0) !== header.length ||
      !header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))
    )
      return 'damaged';
    if (header[18] === 2 && header[19] === 2) return 'wal';
    if (header[18] === 1 && header[19] === 1) return 'non-wal';
    return 'damaged';
  } finally {
    closeSync(fd);
  }
}

class FolderHandle implements ProjectFolderHandle {
  closed = false;
  private closing = false;
  private active = 0;
  private drain?: () => void;
  private closePromise?: Promise<void>;
  constructor(
    readonly root: string,
    readonly projectId: string,
    readonly mode: 'read-only' | 'write',
    readonly projectDb: DatabaseSync,
    private readonly lease: DatabaseSync,
    readonly ids: readonly Identity[],
    readonly rootFd?: number,
    readonly assetsFd?: number,
    private readonly guard?: ReadGuard,
  ) {}
  get databasePath(): string {
    return join(this.root, 'project.sqlite');
  }
  begin(): boolean {
    if (this.closing || this.closed) return false;
    this.active++;
    return true;
  }
  end(): void {
    this.active--;
    if (this.active === 0) this.drain?.();
  }
  valid(): boolean {
    try {
      const paths = [
        this.root,
        join(this.root, 'assets'),
        this.databasePath,
        join(this.root, 'assets', '.anchor.sqlite'),
      ];
      return paths.every((path, i) => equal(identity(path), this.ids[i]!));
    } catch {
      return false;
    }
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      if (this.active)
        await new Promise<void>((resolveDrain) => {
          this.drain = resolveDrain;
        });
      let failure: unknown;
      const attempt = (action: () => void) => {
        try {
          action();
        } catch (error) {
          failure ??= error;
        }
      };
      attempt(() => this.projectDb.close());
      if (this.mode === 'write') attempt(() => this.lease.exec('ROLLBACK'));
      attempt(() => this.lease.close());
      try {
        await this.guard?.close();
      } catch (error) {
        failure ??= error;
      }
      if (this.assetsFd !== undefined) attempt(() => closeSync(this.assetsFd!));
      if (this.rootFd !== undefined) attempt(() => closeSync(this.rootFd!));
      this.closed = true;
      if (failure !== undefined) throw failure;
    })();
    return this.closePromise;
  }
}
export function beginFolderOperation(
  handle: ProjectFolderHandle,
  write = false,
): FolderResult<() => void> {
  const state = states.get(handle);
  if (!state || !state.begin()) return folderError('closed', 'Project folder is closed');
  if (write && state.mode !== 'write') {
    state.end();
    return folderError('read-only', 'Project folder is read-only');
  }
  if (!state.valid()) {
    state.end();
    return folderError('unsafe-path', 'Project folder changed; close and reopen it');
  }
  try {
    const rows = state.projectDb
      .prepare('SELECT version,project_id FROM joy_folder_metadata')
      .all() as { version: number; project_id: string }[];
    if (rows.length !== 1 || rows[0]?.version !== 1) {
      state.end();
      return folderError('damaged', 'Invalid project folder metadata');
    }
    if (rows[0].project_id !== state.projectId) {
      state.end();
      return folderError('wrong-project', 'Project folder identity changed');
    }
  } catch {
    state.end();
    return folderError('damaged', 'Cannot read project database');
  }
  return { ok: true, value: () => state.end() };
}
export function validateFolderPaths(root: string): void {
  for (const path of [
    root,
    join(root, 'assets'),
    join(root, 'project.sqlite'),
    join(root, 'assets', '.anchor.sqlite'),
  ])
    identity(path);
}
function safeTitle(title: string): string {
  const base = Array.from(title, (c) =>
    c.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(c) ? ' ' : c,
  )
    .join('')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[. ]+$/u, '')
    .slice(0, 80)
    .trim();
  return !base
    ? 'Project'
    : /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(base)
      ? '_' + base
      : base;
}
export interface ProjectFolderCreation {
  readonly token: string;
  readonly operationDigest: string;
  readonly stagedMarker?: boolean;
}
export function projectFolderName(title: string, projectId: string): string {
  return (
    safeTitle(title) +
    '-' +
    createHash('sha256').update(projectId).digest('hex').slice(0, 16) +
    '.joyproj'
  );
}
function validCreation(c: ProjectFolderCreation | undefined): boolean {
  return (
    c === undefined ||
    (typeof c.token === 'string' &&
      ID.test(c.token) &&
      typeof c.operationDigest === 'string' &&
      ID.test(c.operationDigest) &&
      (c.stagedMarker === undefined || typeof c.stagedMarker === 'boolean'))
  );
}
function matchesCreationMarker(db: DatabaseSync, creation: ProjectFolderCreation): boolean {
  const marker = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='joy_folder_creation'")
    .get();
  if (!marker) return false;
  const columns = db
    .prepare('PRAGMA table_info(joy_folder_creation)')
    .all()
    .map((column) => column['name']);
  if (creation.stagedMarker && !columns.includes('marker_kind')) return false;
  const rows = db
    .prepare(
      'SELECT token,operation_digest' +
        (creation.stagedMarker ? ',marker_kind' : '') +
        ' FROM joy_folder_creation',
    )
    .all();
  return (
    rows.length === 1 &&
    rows[0]?.['token'] === creation.token &&
    rows[0]?.['operation_digest'] === creation.operationDigest &&
    (!creation.stagedMarker || rows[0]?.['marker_kind'] === 'staged-migration-v1')
  );
}
type PublishResult = 'ok' | 'exists' | 'unsupported' | 'io';
function publishStage(stage: string, target: string, parentFd?: number): PublishResult {
  if (process.platform === 'linux') {
    if (parentFd === undefined) return 'unsupported';
    const program =
      'import ctypes,os,sys\ntry: f=ctypes.CDLL(None,use_errno=True).renameat2\nexcept AttributeError: sys.exit(95)\nf.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]\nr=f(3,os.fsencode(sys.argv[1]),3,os.fsencode(sys.argv[2]),1)\ne=ctypes.get_errno() if r else 0\nsys.exit(0 if not r else 17 if e==17 else 95 if e in (22,38,95) else 74)';
    const child = spawnSync(
      '/usr/bin/python3',
      ['-I', '-c', program, basename(stage), basename(target)],
      { stdio: ['ignore', 'pipe', 'pipe', parentFd] },
    );
    if (child.status === 0) return 'ok';
    if (child.status === 17) return 'exists';
    if (child.error || child.status === 95) return 'unsupported';
    return 'io';
  }
  if (process.platform === 'win32') {
    const script =
      'try {[IO.Directory]::Move($env:JOY_STAGE_PATH,$env:JOY_TARGET_PATH);exit 0} catch {exit 17}';
    const child = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', env: { ...process.env, JOY_STAGE_PATH: stage, JOY_TARGET_PATH: target } },
    );
    if (child.status === 0) return 'ok';
    if (child.error) return 'unsupported';
    return existsNoFollow(target) ? 'exists' : 'io';
  }
  return 'unsupported';
}

export async function createProjectFolder(
  parent: string,
  title: string,
  projectId: string,
  creation?: ProjectFolderCreation,
  onReserved?: (binding: ProjectFolderBinding) => Promise<void> | void,
  expectedParentIdentity?: string,
): Promise<FolderResult<ProjectFolderHandle>> {
  if (!ID.test(projectId) || typeof title !== 'string' || !parent || !validCreation(creation))
    return folderError('invalid-input', 'Invalid folder input');
  const baseInput = resolve(parent);
  if (!qualified(baseInput))
    return folderError('unsupported', 'This drive is not qualified for project editing');
  let base: string;
  try {
    base = resolveNonSymlinkRealPath(baseInput);
  } catch {
    return folderError('unsafe-path', 'Project parent is an alias');
  }
  const root = join(base, projectFolderName(title, projectId));
  let stage = '';
  let stageFd: number | undefined;
  let assetsFd: number | undefined;
  let parentFd: number | undefined;
  let published = false;
  try {
    const parentIdentity = readIdentity(base, true);
    if (
      expectedParentIdentity !== undefined &&
      directoryIdentityKey(parentIdentity) !== expectedParentIdentity
    )
      return folderError('changed', 'The selected project location has changed');
    let privateParent = base;
    if (process.platform === 'linux') {
      parentFd = openSync(base, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (!equal(fstatSync(parentFd, { bigint: true }), parentIdentity))
        return folderError('changed', 'Project parent changed during creation');
      privateParent = `/proc/self/fd/${parentFd}`;
    }
    const privateStage = mkdtempSync(join(privateParent, '.joy-stage-'));
    stage = join(base, basename(privateStage));
    let stagedRoot = stage;
    const initial = identity(stage);
    if (process.platform === 'linux') {
      stageFd = openSync(
        privateStage,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      if (!equal(fstatSync(stageFd, { bigint: true }), initial))
        return creationRecovery(stage, projectId, creation);
      stagedRoot = `/proc/self/fd/${stageFd}`;
    }
    mkdirSync(join(stagedRoot, 'assets'));
    mkdirSync(join(stagedRoot, 'cache'));
    if (process.platform === 'linux')
      assetsFd = openSync(
        join(stagedRoot, 'assets'),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
    const stagedAssets =
      assetsFd === undefined ? join(stagedRoot, 'assets') : `/proc/self/fd/${assetsFd}`;
    const anchor = new DatabaseSync(join(stagedAssets, '.anchor.sqlite'));
    try {
      anchor.exec(
        'PRAGMA journal_mode=WAL; CREATE TABLE joy_anchor (version INTEGER NOT NULL); INSERT INTO joy_anchor VALUES (1)',
      );
    } finally {
      anchor.close();
    }
    const db = new DatabaseSync(join(stagedRoot, 'project.sqlite'));
    try {
      db.exec(
        'PRAGMA journal_mode=WAL; CREATE TABLE joy_folder_assets (asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, relative_path TEXT NOT NULL)',
      );
      if (creation?.stagedMarker) {
        const synchronous = db.prepare('PRAGMA synchronous').get()?.['synchronous'];
        if (synchronous !== 2 && synchronous !== 3)
          throw new Error('Migration marker requires durable SQLite settings');
        db.exec(
          'BEGIN IMMEDIATE; CREATE TABLE joy_folder_creation (token TEXT NOT NULL, operation_digest TEXT NOT NULL, marker_kind TEXT NOT NULL)',
        );
        db.prepare('INSERT INTO joy_folder_creation VALUES (?,?,?)').run(
          creation.token,
          creation.operationDigest,
          'staged-migration-v1',
        );
        db.exec('COMMIT');
      }
    } finally {
      db.close();
    }
    if (creation?.stagedMarker) {
      // Crash recovery authenticates this marker from the checkpointed base file.
      const check = new DatabaseSync(immutablePath(join(stagedRoot, 'project.sqlite')), {
        readOnly: true,
      });
      try {
        if (
          check.prepare('PRAGMA quick_check').get()?.['quick_check'] !== 'ok' ||
          !matchesCreationMarker(check, creation)
        )
          return creationRecovery(stage, projectId, creation);
      } finally {
        check.close();
      }
    }
    const stagedIds = [
      stage,
      join(stage, 'assets'),
      join(stage, 'project.sqlite'),
      join(stage, 'assets', '.anchor.sqlite'),
    ].map(identity);
    if (
      !equal(stagedIds[0]!, initial) ||
      (stageFd !== undefined && !equal(fstatSync(stageFd, { bigint: true }), stagedIds[0]!)) ||
      (assetsFd !== undefined && !equal(fstatSync(assetsFd, { bigint: true }), stagedIds[1]!))
    )
      return creationRecovery(stage, projectId, creation);
    if (stageFd !== undefined) fsyncSync(stageFd);
    const outcome = publishStage(privateStage, root, parentFd);
    if (outcome !== 'ok') {
      const details = {
        path: stage,
        projectId,
        operationId: creation?.token ?? projectId,
        action: 'Preserve the stage and inspect the target before retrying',
      };
      return folderError(
        outcome === 'exists' ? 'exists' : outcome === 'unsupported' ? 'unsupported' : 'recovery',
        outcome === 'exists'
          ? 'Project target already exists; staged data was preserved'
          : outcome === 'unsupported'
            ? 'Atomic publication is unavailable; staged data was preserved'
            : 'Project publication failed; staged data was preserved',
        details,
      );
    }
    published = true;
    if (parentFd !== undefined) fsyncSync(parentFd);
    if (existsNoFollow(stage)) return creationRecovery(stage, projectId, creation);
    const targetIds = [
      root,
      join(root, 'assets'),
      join(root, 'project.sqlite'),
      join(root, 'assets', '.anchor.sqlite'),
    ].map(identity);
    if (
      !equal(identity(base), parentIdentity) ||
      !stagedIds.every((entry, i) => equal(entry, targetIds[i]!)) ||
      (stageFd !== undefined && !equal(fstatSync(stageFd, { bigint: true }), targetIds[0]!)) ||
      (assetsFd !== undefined && !equal(fstatSync(assetsFd, { bigint: true }), targetIds[1]!))
    )
      return creationRecovery(root, projectId, creation);
    return await attach(
      root,
      projectId,
      'write',
      true,
      creation,
      onReserved,
      bindingFromIdentities(stagedIds),
    );
  } catch {
    return creationRecovery(published ? root : stage || root, projectId, creation);
  } finally {
    if (assetsFd !== undefined) {
      try {
        closeSync(assetsFd);
      } catch {
        /* best-effort cleanup */
      }
    }
    if (stageFd !== undefined) {
      try {
        closeSync(stageFd);
      } catch {
        /* best-effort cleanup */
      }
    }
    if (parentFd !== undefined) {
      try {
        closeSync(parentFd);
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}
async function attach(
  root: string,
  projectId: string | undefined,
  mode: 'read-only' | 'write',
  initialize: boolean,
  creation?: ProjectFolderCreation,
  onReserved?: (binding: ProjectFolderBinding) => Promise<void> | void,
  expectedBinding?: ProjectFolderBinding,
  resume = false,
): Promise<FolderResult<ProjectFolderHandle>> {
  let projectDb: DatabaseSync | undefined;
  let lease: DatabaseSync | undefined;
  let rootFd: number | undefined;
  let assetsFd: number | undefined;
  let guard: ReadGuard | undefined;
  try {
    const paths = [
      root,
      join(root, 'assets'),
      join(root, 'project.sqlite'),
      join(root, 'assets', '.anchor.sqlite'),
    ];
    const before = paths.map(identity);
    if (
      expectedBinding &&
      !sameProjectFolderBinding(bindingFromIdentities(before), expectedBinding)
    )
      return folderError('changed', 'Folder identity differs from the reserved creation');
    let databasePath = paths[2]!;
    let anchorPath = paths[3]!;
    if (process.platform === 'linux') {
      const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
      rootFd = openSync(root, flags);
      assetsFd = openSync(`/proc/self/fd/${rootFd}/assets`, flags);
      const rootStat = fstatSync(rootFd, { bigint: true });
      const assetsStat = fstatSync(assetsFd, { bigint: true });
      if (!equal(rootStat, before[0]!) || !equal(assetsStat, before[1]!))
        return folderError('unsafe-path', 'Project binding changed during open');
      databasePath = `/proc/self/fd/${rootFd}/project.sqlite`;
      anchorPath = `/proc/self/fd/${assetsFd}/.anchor.sqlite`;
    }
    guard = await acquireGuard(anchorPath, mode, before[3]!);
    if (!guard)
      return folderError('busy', 'Project is active or its inspection guard is unavailable');
    if (!paths.map(identity).every((entry, i) => equal(entry, before[i]!)))
      return folderError('changed', 'Project binding changed while acquiring access');
    if (process.platform === 'linux') {
      const dbHeader = inspectWalHeader(databasePath, before[2]!);
      const anchorHeader = inspectWalHeader(anchorPath, before[3]!);
      if (dbHeader === 'changed' || anchorHeader === 'changed')
        return folderError('changed', 'Project binding changed during open');
      if (dbHeader === 'damaged' || anchorHeader === 'damaged')
        return folderError('damaged', 'Project database header is invalid or corrupt');
      if (dbHeader === 'non-wal' || anchorHeader === 'non-wal')
        return folderError(
          'unsupported',
          'Project database requires WAL on a qualified ext4 volume',
        );
      for (const file of [databasePath, anchorPath]) {
        if (existsNoFollow(file + '-journal'))
          return folderError('recovery', 'Project has an unexpected rollback journal');
        for (const suffix of ['-wal', '-shm'])
          if (existsNoFollow(file + suffix) && lstatSync(file + suffix).isSymbolicLink())
            return folderError('unsafe-path', 'Project journal path is a link');
      }
    }
    if (mode === 'read-only') {
      for (const file of [databasePath, anchorPath])
        if (['-wal', '-shm', '-journal'].some((suffix) => existsNoFollow(file + suffix)))
          return folderError(
            'busy',
            'Project has an active or uncheckpointed journal; close or recover it before inspection',
          );
    }
    lease = new DatabaseSync(mode === 'read-only' ? immutablePath(anchorPath) : anchorPath, {
      readOnly: mode === 'read-only',
    });
    if (mode === 'write') {
      try {
        if (process.platform === 'linux')
          lease.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK; SELECT 1');
        lease.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      } catch (error) {
        if (
          (error as { errcode?: number }).errcode === 5 ||
          (error as { errcode?: number }).errcode === 6
        )
          return folderError('busy', 'Project is already open for writing or inspection');
        return folderError('io', 'Could not acquire project lease; check drive access');
      }
    }
    projectDb = new DatabaseSync(
      mode === 'read-only' ? immutablePath(databasePath) : databasePath,
      { readOnly: mode === 'read-only' },
    );
    projectDb.exec('PRAGMA busy_timeout = 5000');
    if (process.platform === 'linux' && mode === 'write') {
      const dbMode = projectDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      const leaseMode = lease.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      if (
        dbMode.journal_mode.toLowerCase() !== 'wal' ||
        leaseMode.journal_mode.toLowerCase() !== 'wal'
      )
        return folderError('unsupported', 'Project requires a qualified WAL folder');
      projectDb.exec('BEGIN IMMEDIATE; ROLLBACK; SELECT 1');
    }
    const after = paths.map(identity);
    if (!before.every((x, i) => equal(x, after[i]!)))
      return folderError('unsafe-path', 'Project folder changed during open');
    if (initialize) {
      if (projectId === undefined) return folderError('invalid-input', 'Project ID is required');
      if (
        resume &&
        creation?.stagedMarker &&
        projectDb.prepare('PRAGMA quick_check').get()?.['quick_check'] !== 'ok'
      )
        return folderError('damaged', 'Recovered migration folder failed integrity check');
      const metadata = projectDb
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='joy_folder_metadata'")
        .get();
      if (metadata && !(resume && creation?.stagedMarker))
        return folderError('changed', 'Folder metadata already exists; inspect its saved receipt');
      if (resume) {
        if (!creation || !expectedBinding)
          return folderError('invalid-input', 'Reserved creation identity is required');
        if (!matchesCreationMarker(projectDb, creation))
          return folderError(
            'wrong-project',
            'Creation marker does not match the reserved operation',
          );
      } else {
        if (creation?.stagedMarker) {
          if (!matchesCreationMarker(projectDb, creation))
            return folderError(
              'wrong-project',
              'Creation marker does not match the reserved operation',
            );
        }
        if (onReserved) await onReserved(bindingFromIdentities(after));
        if (!paths.map(identity).every((entry, i) => equal(entry, after[i]!)))
          return folderError('changed', 'Folder binding changed during reservation');
        if (!creation?.stagedMarker) {
          projectDb.exec(
            'BEGIN IMMEDIATE; CREATE TABLE joy_folder_creation (token TEXT NOT NULL, operation_digest TEXT NOT NULL)',
          );
          if (creation)
            projectDb
              .prepare('INSERT INTO joy_folder_creation VALUES (?,?)')
              .run(creation.token, creation.operationDigest);
          projectDb.exec('COMMIT');
        }
      }
      if (metadata) {
        const rows = projectDb
          .prepare('SELECT version,project_id FROM joy_folder_metadata')
          .all() as { version: number; project_id: string }[];
        if (rows.length !== 1 || rows[0]?.version !== 1 || rows[0]?.project_id !== projectId)
          return folderError(
            'wrong-project',
            'Existing migration metadata does not match the reserved operation',
          );
      } else {
        projectDb.exec(
          'BEGIN IMMEDIATE; CREATE TABLE joy_folder_metadata (version INTEGER NOT NULL, project_id TEXT NOT NULL)',
        );
        projectDb.prepare('INSERT INTO joy_folder_metadata VALUES (1,?)').run(projectId);
        projectDb.exec('COMMIT');
      }
    } else {
      const check = projectDb.prepare('PRAGMA quick_check').get() as { quick_check: string };
      if (check.quick_check !== 'ok')
        return folderError('damaged', 'Project database failed integrity check');
      const rows = projectDb
        .prepare('SELECT version,project_id FROM joy_folder_metadata')
        .all() as { version: number; project_id: string }[];
      if (rows.length !== 1 || rows[0]?.version !== 1)
        return folderError('damaged', 'Project folder is incomplete');
      if (!ID.test(rows[0].project_id))
        return folderError('damaged', 'Project folder identity is invalid');
      if (projectId !== undefined && rows[0].project_id !== projectId)
        return folderError('wrong-project', 'Project ID does not match folder');
      projectId = rows[0].project_id;
      if (creation) {
        if (!matchesCreationMarker(projectDb, creation))
          return folderError('wrong-project', 'Creation identity does not match folder');
      }
    }
    if (mode === 'write') {
      const cache = join(rootFd === undefined ? root : `/proc/self/fd/${rootFd}`, 'cache');
      try {
        mkdirSync(cache);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      }
      const info = lstatSync(cache);
      if (!info.isDirectory() || info.isSymbolicLink())
        return folderError('unsafe-path', 'Project cache path is unsafe');
      if (!paths.map(identity).every((entry, i) => equal(entry, after[i]!)))
        return folderError('changed', 'Folder binding changed during open');
    }
    if (projectId === undefined)
      return folderError('damaged', 'Project folder identity is missing');
    const handle = new FolderHandle(
      root,
      projectId,
      mode,
      projectDb,
      lease,
      after,
      rootFd,
      assetsFd,
      guard,
    );
    states.set(handle, handle);
    projectDb = undefined;
    lease = undefined;
    rootFd = undefined;
    assetsFd = undefined;
    guard = undefined;
    return { ok: true, value: handle };
  } catch {
    return initialize && projectId !== undefined
      ? creationRecovery(root, projectId, creation)
      : folderError('damaged', 'Project folder is incomplete or cannot be read');
  } finally {
    if (projectDb) {
      try {
        projectDb.close();
      } catch {
        /* best-effort cleanup */
      }
    }
    if (lease) {
      try {
        lease.close();
      } catch {
        /* best-effort cleanup */
      }
    }
    if (guard) {
      try {
        await guard.close();
      } catch {
        /* best-effort cleanup */
      }
    }
    if (assetsFd !== undefined) {
      try {
        closeSync(assetsFd);
      } catch {
        /* best-effort cleanup */
      }
    }
    if (rootFd !== undefined) {
      try {
        closeSync(rootFd);
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}
export async function openProjectFolder(
  root: string,
  projectId: string,
  mode: 'read-only' | 'write',
  creation?: ProjectFolderCreation,
  expectedBinding?: ProjectFolderBinding,
): Promise<FolderResult<ProjectFolderHandle>> {
  if (
    !ID.test(projectId) ||
    !root ||
    (mode !== 'read-only' && mode !== 'write') ||
    !validCreation(creation)
  )
    return folderError('invalid-input', 'Invalid folder input');
  const absolute = resolve(root);
  if (!basename(absolute).toLowerCase().endsWith('.joyproj'))
    return folderError('invalid-input', 'Expected a .joyproj folder');
  if (!qualified(absolute))
    return folderError('unsupported', 'This drive is not qualified for project access');
  try {
    validateFolderPaths(absolute);
  } catch (error) {
    return folderError(
      (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unsafe-path',
      'Project folder is missing or has an unsafe path',
    );
  }
  return attach(absolute, projectId, mode, false, creation, undefined, expectedBinding);
}

/** Discover the ID while retaining the same verified binding for subsequent operations. */
export async function openProjectFolderDiscover(
  root: string,
  mode: 'read-only' | 'write',
): Promise<FolderResult<ProjectFolderHandle>> {
  if (!root || (mode !== 'read-only' && mode !== 'write'))
    return folderError('invalid-input', 'Invalid folder input');
  const absolute = resolve(root);
  if (!basename(absolute).toLowerCase().endsWith('.joyproj'))
    return folderError('invalid-input', 'Expected a .joyproj folder');
  if (!qualified(absolute))
    return folderError('unsupported', 'This drive is not qualified for project access');
  try {
    validateFolderPaths(absolute);
  } catch (error) {
    return folderError(
      (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unsafe-path',
      'Project folder is missing or has an unsafe path',
    );
  }
  return attach(absolute, undefined, mode, false);
}

/** Keep the anchors alive around a trusted head-store operation for this project's identity. */
export async function withProjectFolderOperation<T>(
  handle: ProjectFolderHandle,
  projectId: string,
  write: boolean,
  action: (db: DatabaseSync) => Promise<T> | T,
): Promise<FolderResult<T>> {
  if (projectId !== handle.projectId)
    return folderError('wrong-project', 'Project ID does not match the open folder');
  const operation = beginFolderOperation(handle, write);
  if (!operation.ok) return operation;
  try {
    const state = states.get(handle)!;
    try {
      const value = await action(state.projectDb);
      if (!state.valid())
        return folderError(
          'changed',
          'Folder binding changed; inspect the operation receipt before retrying',
        );
      return { ok: true, value };
    } catch (error) {
      if (!state.valid())
        return folderError(
          'changed',
          'Folder binding changed; inspect the operation receipt before retrying',
        );
      throw error;
    }
  } finally {
    operation.value();
  }
}

/** Internal anchored assets directory, valid only while an operation token is held. */
export function folderAssetsPath(handle: ProjectFolderHandle): string {
  const state = states.get(handle);
  if (!state) throw new Error('Unknown folder handle');
  return state.assetsFd === undefined
    ? join(state.root, 'assets')
    : `/proc/self/fd/${state.assetsFd}`;
}

/** Internal use only while an operation token is held. */
export function folderDatabase(handle: ProjectFolderHandle): DatabaseSync {
  const state = states.get(handle);
  if (!state) throw new Error('Unknown folder handle');
  return state.projectDb;
}

/** Read a closed folder without changing its identity or journal files. */
export async function inspectProjectFolder(
  root: string,
): Promise<FolderResult<{ projectId: string }>> {
  const opened = await openProjectFolderDiscover(root, 'read-only');
  if (!opened.ok) return opened;
  try {
    return { ok: true, value: { projectId: opened.value.projectId } };
  } finally {
    await opened.value.close();
  }
}

/** Read one committed WAL snapshot under a catalog-verified binding. This is
 * deliberately separate from a folder handle and never acquires the writer lease. */
export function readBoundProjectFolderWalSnapshot<T>(
  root: string,
  projectId: string,
  expectedBinding: ProjectFolderBinding,
  read: (db: DatabaseSync) => T,
): FolderResult<T> {
  const absolute = resolve(root);
  if (!ID.test(projectId) || !basename(absolute).toLowerCase().endsWith('.joyproj'))
    return folderError('invalid-input', 'Expected a catalog ID and .joyproj folder');
  if (!qualified(absolute))
    return folderError('unsupported', 'This drive is not qualified for project access');
  const database = join(absolute, 'project.sqlite');
  const paths = [
    absolute,
    join(absolute, 'assets'),
    database,
    join(absolute, 'assets', '.anchor.sqlite'),
  ];
  const sidecars = [database + '-wal', database + '-shm'];
  let db: DatabaseSync | undefined;
  try {
    const bindingMatches = () =>
      sameProjectFolderBinding(bindingFromIdentities(paths.map(identity)), expectedBinding);
    if (!bindingMatches()) return folderError('changed', 'The catalog folder binding changed');
    const journalIsAbsent = () => !existsNoFollow(database + '-journal');
    if (!journalIsAbsent())
      return folderError('recovery', 'The project has an unexpected rollback journal');
    // Require existing regular sidecars so inspection does not provision journals.
    const sides = sidecars.map((path) => {
      if (!lstatSync(path).isFile()) throw new Error('Invalid SQLite sidecar');
      return identity(path);
    });
    if (inspectWalHeader(database, identity(database)) !== 'wal')
      return folderError('unsupported', 'The project database does not use WAL');
    db = new DatabaseSync(database, { readOnly: true, timeout: 500 });
    db.exec('PRAGMA query_only=ON; BEGIN');
    const rows = db.prepare('SELECT version, project_id FROM joy_folder_metadata').all();
    if (rows.length !== 1 || rows[0]?.version !== 1 || rows[0].project_id !== projectId)
      return folderError('wrong-project', 'The project ID does not match the catalog');
    const value = read(db);
    if (
      !bindingMatches() ||
      !journalIsAbsent() ||
      !sidecars.every((path, index) => equal(identity(path), sides[index]!))
    )
      return folderError('changed', 'The folder binding changed during inspection');
    return { ok: true, value };
  } catch {
    return folderError('busy', 'A stable read-only WAL snapshot was unavailable');
  } finally {
    db?.close();
  }
}

export interface ProjectFolderBinding {
  readonly version: 1;
  readonly scheme: 'win32-ntfs-dev-ino' | 'linux-ext4-dev-ino';
  readonly root: { readonly dev: string; readonly ino: string; readonly birthtimeNs: string };
  readonly assets: { readonly dev: string; readonly ino: string; readonly birthtimeNs: string };
  readonly database: { readonly dev: string; readonly ino: string; readonly birthtimeNs: string };
  readonly anchor: { readonly dev: string; readonly ino: string; readonly birthtimeNs: string };
}
function bindingFromIdentities(ids: readonly Identity[]): ProjectFolderBinding {
  const serial = (id: Identity) => ({
    dev: id.dev.toString(),
    ino: id.ino.toString(),
    birthtimeNs: id.birthtimeNs.toString(),
  });
  return {
    version: 1,
    scheme: process.platform === 'win32' ? 'win32-ntfs-dev-ino' : 'linux-ext4-dev-ino',
    root: serial(ids[0]!),
    assets: serial(ids[1]!),
    database: serial(ids[2]!),
    anchor: serial(ids[3]!),
  };
}
/** Verify the reservation on an immutable, guarded closed database before writable access. */
async function preflightReservation(
  root: string,
  projectId: string,
  creation: ProjectFolderCreation,
  expected: ProjectFolderBinding,
): Promise<FolderResult<true>> {
  let db: DatabaseSync | undefined;
  let guard: ReadGuard | undefined;
  let rootFd: number | undefined;
  let assetsFd: number | undefined;
  try {
    const paths = [
      root,
      join(root, 'assets'),
      join(root, 'project.sqlite'),
      join(root, 'assets', '.anchor.sqlite'),
    ];
    const ids = paths.map(identity);
    if (!sameProjectFolderBinding(bindingFromIdentities(ids), expected))
      return folderError('changed', 'Folder identity differs from the reserved creation');
    let databasePath = paths[2]!,
      anchorPath = paths[3]!;
    if (process.platform === 'linux') {
      const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
      rootFd = openSync(root, flags);
      assetsFd = openSync(`/proc/self/fd/${rootFd}/assets`, flags);
      if (
        !equal(fstatSync(rootFd, { bigint: true }), ids[0]!) ||
        !equal(fstatSync(assetsFd, { bigint: true }), ids[1]!)
      )
        return folderError('changed', 'Folder binding changed during recovery inspection');
      databasePath = `/proc/self/fd/${rootFd}/project.sqlite`;
      anchorPath = `/proc/self/fd/${assetsFd}/.anchor.sqlite`;
    }
    guard = await acquireGuard(anchorPath, 'read-only', ids[3]!);
    if (!guard) return creationRecovery(root, projectId, creation);
    if (!paths.map(identity).every((entry, i) => equal(entry, ids[i]!)))
      return folderError('changed', 'Folder binding changed during recovery inspection');
    for (const file of [databasePath, anchorPath]) {
      if (existsNoFollow(file + '-journal')) return creationRecovery(root, projectId, creation);
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = file + suffix;
        if (!existsNoFollow(sidecar)) continue;
        if (!creation.stagedMarker) return creationRecovery(root, projectId, creation);
        const info = lstatSync(sidecar);
        if (!info.isFile() || info.isSymbolicLink())
          return creationRecovery(root, projectId, creation);
      }
    }
    db = new DatabaseSync(immutablePath(databasePath), { readOnly: true });
    const check = db.prepare('PRAGMA quick_check').get() as { quick_check: string };
    const marker = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='joy_folder_creation'")
      .get();
    const metadata = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='joy_folder_metadata'")
      .get();
    if (check.quick_check !== 'ok' || !marker) return creationRecovery(root, projectId, creation);
    if (metadata && !creation.stagedMarker)
      return folderError('changed', 'Folder metadata already exists; inspect its saved receipt');
    if (!matchesCreationMarker(db, creation))
      return folderError('wrong-project', 'Creation marker does not match the reserved operation');
    if (!paths.map(identity).every((entry, i) => equal(entry, ids[i]!)))
      return folderError('changed', 'Folder binding changed during recovery inspection');
    return { ok: true, value: true };
  } catch {
    return creationRecovery(root, projectId, creation);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* best-effort cleanup */
      }
    }
    if (guard) {
      try {
        await guard.close();
      } catch {
        /* best-effort cleanup */
      }
    }
    if (assetsFd !== undefined) {
      try {
        closeSync(assetsFd);
      } catch {
        /* best-effort cleanup */
      }
    }
    if (rootFd !== undefined) {
      try {
        closeSync(rootFd);
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

/** Resume only the exact, machine-recorded reservation with its durable marker. */
export async function resumeProjectFolder(
  root: string,
  projectId: string,
  creation: ProjectFolderCreation,
  expectedBinding: ProjectFolderBinding,
): Promise<FolderResult<ProjectFolderHandle>> {
  if (!root || !ID.test(projectId) || !validCreation(creation) || !expectedBinding)
    return folderError('invalid-input', 'Reserved creation identity is required');
  const absolute = resolve(root);
  if (!qualified(absolute))
    return folderError('unsupported', 'This drive is not qualified for project access');
  try {
    validateFolderPaths(absolute);
  } catch {
    return creationRecovery(absolute, projectId, creation);
  }
  const preflight = await preflightReservation(absolute, projectId, creation, expectedBinding);
  if (!preflight.ok) return preflight;
  return attach(absolute, projectId, 'write', true, creation, undefined, expectedBinding, true);
}

/** Recover a published migration skeleton whose owner marker predates publication. */
export async function resumeUnboundMigrationFolder(
  root: string,
  projectId: string,
  creation: ProjectFolderCreation,
  onReserved: (binding: ProjectFolderBinding) => Promise<void> | void,
): Promise<FolderResult<ProjectFolderHandle>> {
  if (!root || !ID.test(projectId) || !validCreation(creation) || creation.stagedMarker !== true)
    return folderError('invalid-input', 'A staged migration owner is required');
  const absolute = resolve(root);
  if (!qualified(absolute))
    return folderError('unsupported', 'This drive is not qualified for project access');
  try {
    const paths = [
      absolute,
      join(absolute, 'assets'),
      join(absolute, 'project.sqlite'),
      join(absolute, 'assets', '.anchor.sqlite'),
    ];
    const binding = bindingFromIdentities(paths.map(identity));
    const check = await preflightReservation(absolute, projectId, creation, binding);
    if (!check.ok) return check;
    await onReserved(binding);
    return await resumeProjectFolder(absolute, projectId, creation, binding);
  } catch {
    return creationRecovery(absolute, projectId, creation);
  }
}

export function captureProjectFolderBinding(
  handle: ProjectFolderHandle,
): FolderResult<ProjectFolderBinding> {
  const operation = beginFolderOperation(handle);
  if (!operation.ok) return operation;
  try {
    return { ok: true, value: bindingFromIdentities(states.get(handle)!.ids) };
  } finally {
    operation.value();
  }
}
export function sameProjectFolderBinding(
  a: ProjectFolderBinding,
  b: ProjectFolderBinding,
): boolean {
  return (
    a.version === b.version &&
    a.scheme === b.scheme &&
    (['root', 'assets', 'database', 'anchor'] as const).every(
      (key) =>
        a[key].dev === b[key].dev &&
        a[key].ino === b[key].ino &&
        a[key].birthtimeNs === b[key].birthtimeNs,
    )
  );
}

function creationRecovery(
  path: string,
  projectId: string,
  creation?: ProjectFolderCreation,
): FolderResult<never> {
  return folderError(
    'recovery',
    'Creation interrupted; preserve the folder and use recovery for this operation',
    {
      path,
      projectId,
      operationId: creation?.token ?? projectId,
      action: 'Preserve the folder; resume only with its matching recorded reservation',
    },
  );
}
