import { createHash } from 'node:crypto';
import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  closeSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, extname, isAbsolute, normalize, parse, resolve, sep } from 'node:path';
import type { JoyMcpGeometrySidecarCapability } from '@joy-media/agent-tools';
import {
  spawnManagedTreeProcess,
  terminateProcessTree,
  type ManagedChildProcess,
} from '@joy-media/joy-agent-engine/node';

export type GeometrySidecarTier = 'unavailable' | 'supervised' | 'managed';

export type GeometryNetworkIsolation =
  'none' | 'discouraged-flags-env' | 'os-egress-policy-verified';

export type GeometrySidecarErrorCode =
  | 'SIDECAR_UNAVAILABLE'
  | 'SIDECAR_UNTRUSTED_PATH'
  | 'SIDECAR_PROBE_FAILED'
  | 'SIDECAR_TIMEOUT'
  | 'SIDECAR_NON_STRICT'
  | 'SIDECAR_INVALID_OUTPUT'
  | 'SIDECAR_PREFLIGHT_FAILED'
  | 'SIDECAR_EXEC_FAILED';

export interface GeometrySidecarDiscoveryResult {
  readonly id: 'sculta';
  readonly capability: 'geometry';
  readonly licenseBoundary: 'external-process-mit-firewall';
  readonly configured: boolean;
  readonly available: boolean;
  readonly tier: GeometrySidecarTier;
  readonly networkIsolation: GeometryNetworkIsolation;
  readonly probesAttempted: number;
  readonly probeCached: boolean;
  readonly canonicalPath: string | null;
  readonly version: string | null;
  readonly sha256: string | null;
  readonly policyVerified: boolean;
  readonly reasonCode: GeometrySidecarErrorCode | null;
  readonly reason: string;
}

export interface DiscoverGeometrySidecarOptions {
  readonly explicitBin?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly projectRoots?: readonly (string | undefined)[] | undefined;
  readonly managedPolicyPath?: string | undefined;
  readonly probeTimeoutMs?: number | undefined;
  /**
   * Internal TypeScript unit-test hook ONLY (never exposed via CLI, env, or MCP).
   * Even when true, project-writable roots, symlinks/junctions, non-regular files,
   * shell wrappers, relative paths, and ambient PATH lookups remain rejected.
   */
  readonly allowTempDirForUnitTest?: boolean | undefined;
}

interface CachedProbeEntry {
  readonly ok: boolean;
  readonly version: string | null;
  readonly sha256: string;
  readonly reasonCode: GeometrySidecarErrorCode | null;
  readonly reason: string;
}

interface ManagedEgressPolicyFile {
  readonly version: 1;
  readonly egressMode: 'os-enforced-outbound-block';
  readonly binaryPath: string;
  readonly binarySha256: string;
  readonly windowsFirewallRuleName?: string | undefined;
}

export const DEFAULT_GEOMETRY_PROBE_TIMEOUT_MS = 750;
const MAX_PROBE_STDIO_BYTES = 8 * 1024;
const PROBE_GRACE_MS = 150;

const WRAPPER_EXTENSIONS = new Set([
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.psd1',
  '.sh',
  '.bash',
  '.zsh',
  '.csh',
  '.ksh',
  '.vbs',
  '.vbe',
  '.js',
  '.mjs',
  '.cjs',
  '.jse',
  '.wsf',
  '.wsh',
  '.py',
  '.pyw',
  '.rb',
  '.pl',
  '.php',
  '.hta',
  '.com',
  '.scr',
  '.lnk',
  '.url',
]);

const STRIPPED_WIN_SYSTEM_ENV_KEYS = ['SYSTEMROOT', 'WINDIR', 'OS'] as const;

const sessionProbeCache = new Map<string, CachedProbeEntry>();

export function clearGeometrySidecarProbeCacheForTests(): void {
  sessionProbeCache.clear();
}

export function normalizeComparablePath(targetPath: string): string {
  const resolved = normalize(resolve(targetPath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInsideOrEqual(candidatePath: string, rootPath: string): boolean {
  const candidate = normalizeComparablePath(candidatePath);
  const root = normalizeComparablePath(rootPath);
  if (candidate === root) {
    return true;
  }
  const rootWithSep = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(rootWithSep);
}

export function buildStrippedSidecarEnv(
  scratchTempDir: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const cleanTemp = resolve(scratchTempDir);
  if (process.platform === 'win32') {
    const systemRoot = sourceEnv['SystemRoot'] || sourceEnv['SYSTEMROOT'] || 'C:\\Windows';
    const env: NodeJS.ProcessEnv = {
      PATH: `${systemRoot}\\System32;${systemRoot}`,
      TEMP: cleanTemp,
      TMP: cleanTemp,
      TMPDIR: cleanTemp,
      NO_NETWORK: '1',
      SCULTA_NO_NETWORK: '1',
      SCULTA_OFFLINE: '1',
      LC_ALL: 'C.UTF-8',
      LANG: 'C.UTF-8',
    };
    for (const key of STRIPPED_WIN_SYSTEM_ENV_KEYS) {
      const value = sourceEnv[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        env[key] = value;
      }
    }
    if (!env['SYSTEMROOT']) {
      env['SYSTEMROOT'] = systemRoot;
    }
    env['SystemRoot'] = env['SYSTEMROOT'];
    return env;
  }

  return {
    PATH: '/usr/bin:/bin',
    TMPDIR: cleanTemp,
    TEMP: cleanTemp,
    TMP: cleanTemp,
    NO_NETWORK: '1',
    SCULTA_NO_NETWORK: '1',
    SCULTA_OFFLINE: '1',
    LC_ALL: 'C.UTF-8',
    LANG: 'C.UTF-8',
  };
}

function unavailableResult(
  configured: boolean,
  reasonCode: GeometrySidecarErrorCode,
  reason: string,
  extra?: Partial<
    Pick<
      GeometrySidecarDiscoveryResult,
      'probesAttempted' | 'probeCached' | 'canonicalPath' | 'sha256'
    >
  >,
): GeometrySidecarDiscoveryResult {
  return {
    id: 'sculta',
    capability: 'geometry',
    licenseBoundary: 'external-process-mit-firewall',
    configured,
    available: false,
    tier: 'unavailable',
    networkIsolation: 'none',
    probesAttempted: extra?.probesAttempted ?? 0,
    probeCached: extra?.probeCached ?? false,
    canonicalPath: extra?.canonicalPath ?? null,
    version: null,
    sha256: extra?.sha256 ?? null,
    policyVerified: false,
    reasonCode,
    reason,
  };
}

function hasControlOrInvalidPathSyntax(rawPath: string): string | null {
  if (rawPath.length === 0) {
    return 'Empty sidecar path is rejected.';
  }
  for (let index = 0; index < rawPath.length; index += 1) {
    const code = rawPath.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return 'Sidecar path contains forbidden control characters.';
    }
  }
  if (/^\\\\[.?]\\/.test(rawPath) || /^(\\\\|\/\/)/.test(rawPath)) {
    return 'UNC and device namespace paths are forbidden for sidecar binaries.';
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath) && !/^[a-zA-Z]:[\\/]/.test(rawPath)) {
    return 'URI schemes and Windows drive-relative paths are forbidden for sidecar binaries.';
  }
  if (!isAbsolute(rawPath)) {
    return 'Relative paths and bare command names are forbidden; an explicit absolute binary path is required.';
  }
  const segments = rawPath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return 'Unnormalized traversal segments (. or ..) are forbidden in sidecar paths.';
  }
  return null;
}

function collectForbiddenTempRoots(env: NodeJS.ProcessEnv): string[] {
  const roots = new Set<string>();
  for (const candidate of [tmpdir(), env['TEMP'], env['TMP'], env['TMPDIR']]) {
    if (
      typeof candidate === 'string' &&
      candidate.trim().length > 0 &&
      isAbsolute(candidate.trim())
    ) {
      const resolved = resolve(candidate.trim());
      roots.add(resolved);
      try {
        if (existsSync(resolved)) {
          roots.add(realpathSync.native(resolved));
        }
      } catch {
        // Best effort expansion of temp root canonical path.
      }
    }
  }
  return [...roots];
}

function collectForbiddenProjectRoots(
  projectRoots: readonly (string | undefined)[] | undefined,
): string[] {
  const roots = new Set<string>();
  for (const candidate of projectRoots ?? []) {
    if (
      typeof candidate === 'string' &&
      candidate.trim().length > 0 &&
      isAbsolute(candidate.trim())
    ) {
      const resolved = resolve(candidate.trim());
      roots.add(resolved);
      try {
        if (existsSync(resolved)) {
          roots.add(realpathSync.native(resolved));
        }
      } catch {
        // Best effort canonicalization of project root.
      }
    }
  }
  return [...roots];
}

function validateNoSymlinkChainAndResolve(
  targetPath: string,
  expectedKind: 'file' | 'dir',
):
  | { readonly ok: true; readonly canonicalPath: string; readonly stat: Stats }
  | { readonly ok: false; readonly reason: string } {
  const normalizedTarget = normalize(resolve(targetPath));
  const parsed = parse(normalizedTarget);
  const relativeRemainder = normalizedTarget.slice(parsed.root.length);
  const parts = relativeRemainder.split(/[\\/]+/).filter((part) => part.length > 0);

  let current = parsed.root;
  try {
    const rootStat = lstatSync(current);
    if (rootStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: `Sidecar root "${current}" must not be a symlink or reparse point.`,
      };
    }
  } catch (error) {
    return {
      ok: false,
      reason: `Sidecar root "${current}" cannot be inspected: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  for (let index = 0; index < parts.length; index += 1) {
    current = joinSegment(current, parts[index]!);
    let stat: Stats;
    try {
      stat = lstatSync(current);
    } catch (error) {
      return {
        ok: false,
        reason: `Sidecar path segment "${current}" cannot be inspected: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        reason: `Symlinks, junctions, and reparse points are forbidden in sidecar path chain ("${current}").`,
      };
    }
    const isLast = index === parts.length - 1;
    if (!isLast && !stat.isDirectory()) {
      return { ok: false, reason: `Non-directory parent segment in sidecar path ("${current}").` };
    }
    if (isLast) {
      if (expectedKind === 'dir' && !stat.isDirectory()) {
        return { ok: false, reason: `Configured allowlist entry "${current}" is not a directory.` };
      }
      if (expectedKind === 'file' && !stat.isFile()) {
        return { ok: false, reason: `Sidecar target "${current}" must be a regular file.` };
      }
      if (process.platform !== 'win32' && expectedKind === 'file' && (stat.mode & 0o002) !== 0) {
        return { ok: false, reason: `Sidecar executable "${current}" must not be world-writable.` };
      }
    }
  }

  let canonicalPath: string;
  let finalStat: Stats;
  try {
    canonicalPath = realpathSync.native(normalizedTarget);
    finalStat = lstatSync(canonicalPath);
  } catch (error) {
    return {
      ok: false,
      reason: `Sidecar realpath inspection failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (normalizeComparablePath(canonicalPath) !== normalizeComparablePath(normalizedTarget)) {
    return {
      ok: false,
      reason: `Sidecar canonical path "${canonicalPath}" does not match configured path "${normalizedTarget}" (reparse/symlink mismatch).`,
    };
  }

  if (expectedKind === 'file' && (!finalStat.isFile() || finalStat.isSymbolicLink())) {
    return {
      ok: false,
      reason: `Canonical sidecar path "${canonicalPath}" is not a regular file.`,
    };
  }
  if (expectedKind === 'dir' && (!finalStat.isDirectory() || finalStat.isSymbolicLink())) {
    return {
      ok: false,
      reason: `Canonical allowlist directory "${canonicalPath}" is not a directory.`,
    };
  }

  return { ok: true, canonicalPath, stat: finalStat };
}

function joinSegment(baseDir: string, part: string): string {
  return baseDir.endsWith(sep) ? `${baseDir}${part}` : `${baseDir}${sep}${part}`;
}

function checkForbiddenRoots(
  candidatePath: string,
  forbiddenProjectRoots: readonly string[],
  forbiddenTempRoots: readonly string[],
  allowTempDirForUnitTest: boolean,
): string | null {
  for (const projectRoot of forbiddenProjectRoots) {
    if (isPathInsideOrEqual(candidatePath, projectRoot)) {
      return `Sidecar path "${candidatePath}" inside project-writable root "${projectRoot}" is strictly forbidden.`;
    }
  }
  if (!allowTempDirForUnitTest) {
    for (const tempRoot of forbiddenTempRoots) {
      if (isPathInsideOrEqual(candidatePath, tempRoot)) {
        return `Sidecar path "${candidatePath}" inside temp directory "${tempRoot}" is forbidden.`;
      }
    }
  }
  return null;
}

function inspectExecutableFileHeaderAndHash(
  canonicalPath: string,
  expectedStat: Stats,
):
  | { readonly ok: true; readonly sha256: string }
  | { readonly ok: false; readonly reasonCode: GeometrySidecarErrorCode; readonly reason: string } {
  const oNoFollow = (fsConstants as Record<string, number | undefined>)['O_NOFOLLOW'] ?? 0;
  const openFlags = fsConstants.O_RDONLY | oNoFollow;
  let fd: number | undefined;
  try {
    fd = openSync(canonicalPath, openFlags);
    const header = Buffer.alloc(64);
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 2) {
      return {
        ok: false,
        reasonCode: 'SIDECAR_UNTRUSTED_PATH',
        reason: `Sidecar file "${canonicalPath}" is too small (${bytesRead} bytes) to be a native executable.`,
      };
    }
    if (header[0] === 0x23 && header[1] === 0x21) {
      return {
        ok: false,
        reasonCode: 'SIDECAR_UNTRUSTED_PATH',
        reason: `Script wrapper with shebang (#!) rejected at "${canonicalPath}".`,
      };
    }
    if (process.platform === 'win32') {
      if (header[0] !== 0x4d || header[1] !== 0x5a) {
        return {
          ok: false,
          reasonCode: 'SIDECAR_UNTRUSTED_PATH',
          reason: `Sidecar binary "${canonicalPath}" is missing a valid Windows PE/MZ executable header.`,
        };
      }
    } else {
      const isElf =
        bytesRead >= 4 &&
        header[0] === 0x7f &&
        header[1] === 0x45 &&
        header[2] === 0x4c &&
        header[3] === 0x46;
      const isMachO =
        bytesRead >= 4 &&
        ((header[0] === 0xfe &&
          header[1] === 0xed &&
          header[2] === 0xfa &&
          (header[3] === 0xce || header[3] === 0xcf)) ||
          ((header[0] === 0xce || header[0] === 0xcf) &&
            header[1] === 0xfa &&
            header[2] === 0xed &&
            header[3] === 0xfe) ||
          (header[0] === 0xca && header[1] === 0xfe && header[2] === 0xba && header[3] === 0xbe));
      if (!isElf && !isMachO) {
        return {
          ok: false,
          reasonCode: 'SIDECAR_UNTRUSTED_PATH',
          reason: `Sidecar binary "${canonicalPath}" is not a recognized native ELF/Mach-O executable.`,
        };
      }
    }

    const hash = createHash('sha256');
    hash.update(header.subarray(0, bytesRead));
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let offset = bytesRead;
    let totalBytes = bytesRead;
    while (true) {
      const nextRead = readSync(fd, chunk, 0, chunk.length, offset);
      if (nextRead <= 0) {
        break;
      }
      hash.update(chunk.subarray(0, nextRead));
      offset += nextRead;
      totalBytes += nextRead;
    }
    if (totalBytes !== expectedStat.size) {
      return {
        ok: false,
        reasonCode: 'SIDECAR_UNTRUSTED_PATH',
        reason: `Sidecar binary size changed while reading "${canonicalPath}".`,
      };
    }
    return { ok: true, sha256: hash.digest('hex') };
  } catch (error) {
    return {
      ok: false,
      reasonCode: 'SIDECAR_UNTRUSTED_PATH',
      reason: `Failed to inspect sidecar binary "${canonicalPath}": ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure on read descriptor
      }
    }
  }
}

function validateCandidateFilePath(
  rawPath: string,
  forbiddenProjectRoots: readonly string[],
  forbiddenTempRoots: readonly string[],
  allowTempDirForUnitTest: boolean,
):
  | { readonly ok: true; readonly canonicalPath: string; readonly stat: Stats }
  | { readonly ok: false; readonly reason: string } {
  const syntaxError = hasControlOrInvalidPathSyntax(rawPath);
  if (syntaxError !== null) {
    return { ok: false, reason: syntaxError };
  }

  const resolved = resolve(rawPath);
  const ext = extname(resolved).toLowerCase();
  if (WRAPPER_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `Shell/script wrapper extension "${ext}" is forbidden for sidecar binaries.`,
    };
  }
  if (process.platform === 'win32' && ext !== '.exe') {
    return {
      ok: false,
      reason: `Sidecar binary on Windows must use native .exe extension (got "${ext || '<none>'}").`,
    };
  }

  const earlyRootError = checkForbiddenRoots(
    resolved,
    forbiddenProjectRoots,
    forbiddenTempRoots,
    allowTempDirForUnitTest,
  );
  if (earlyRootError !== null) {
    return { ok: false, reason: earlyRootError };
  }

  const chainCheck = validateNoSymlinkChainAndResolve(resolved, 'file');
  if (!chainCheck.ok) {
    return chainCheck;
  }

  const canonicalRootError = checkForbiddenRoots(
    chainCheck.canonicalPath,
    forbiddenProjectRoots,
    forbiddenTempRoots,
    allowTempDirForUnitTest,
  );
  if (canonicalRootError !== null) {
    return { ok: false, reason: canonicalRootError };
  }

  return chainCheck;
}

function resolveConfiguredBinaryCandidate(
  options: DiscoverGeometrySidecarOptions,
  env: NodeJS.ProcessEnv,
  forbiddenProjectRoots: readonly string[],
  forbiddenTempRoots: readonly string[],
  allowTempDirForUnitTest: boolean,
):
  | { readonly configured: false }
  | { readonly configured: true; readonly ok: false; readonly reason: string }
  | {
      readonly configured: true;
      readonly ok: true;
      readonly canonicalPath: string;
      readonly stat: Stats;
    } {
  if (options.explicitBin !== undefined) {
    const trimmed = options.explicitBin.trim();
    const validation = validateCandidateFilePath(
      trimmed,
      forbiddenProjectRoots,
      forbiddenTempRoots,
      allowTempDirForUnitTest,
    );
    return validation.ok
      ? {
          configured: true,
          ok: true,
          canonicalPath: validation.canonicalPath,
          stat: validation.stat,
        }
      : { configured: true, ok: false, reason: validation.reason };
  }

  const envBin = env['JOY_SCULTA_BIN'];
  if (typeof envBin === 'string' && envBin.trim().length > 0) {
    const validation = validateCandidateFilePath(
      envBin.trim(),
      forbiddenProjectRoots,
      forbiddenTempRoots,
      allowTempDirForUnitTest,
    );
    return validation.ok
      ? {
          configured: true,
          ok: true,
          canonicalPath: validation.canonicalPath,
          stat: validation.stat,
        }
      : { configured: true, ok: false, reason: validation.reason };
  }

  const allowlistRaw = env['JOY_SCULTA_ALLOWLIST_DIRS'];
  if (typeof allowlistRaw !== 'string' || allowlistRaw.trim().length === 0) {
    return { configured: false };
  }

  const allowlistEntries = allowlistRaw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (allowlistEntries.length === 0) {
    return { configured: false };
  }

  const expectedExeName = process.platform === 'win32' ? 'sculta.exe' : 'sculta';
  const rejectionReasons: string[] = [];

  for (const dirEntry of allowlistEntries) {
    const dirSyntaxError = hasControlOrInvalidPathSyntax(dirEntry);
    if (dirSyntaxError !== null) {
      rejectionReasons.push(dirSyntaxError);
      continue;
    }
    const dirRootError = checkForbiddenRoots(
      dirEntry,
      forbiddenProjectRoots,
      forbiddenTempRoots,
      allowTempDirForUnitTest,
    );
    if (dirRootError !== null) {
      rejectionReasons.push(dirRootError);
      continue;
    }
    const dirChain = validateNoSymlinkChainAndResolve(dirEntry, 'dir');
    if (!dirChain.ok) {
      rejectionReasons.push(dirChain.reason);
      continue;
    }
    const candidateFile = joinSegment(dirChain.canonicalPath, expectedExeName);
    if (!existsSync(candidateFile)) {
      continue;
    }
    const fileValidation = validateCandidateFilePath(
      candidateFile,
      forbiddenProjectRoots,
      forbiddenTempRoots,
      allowTempDirForUnitTest,
    );
    if (fileValidation.ok) {
      return {
        configured: true,
        ok: true,
        canonicalPath: fileValidation.canonicalPath,
        stat: fileValidation.stat,
      };
    }
    rejectionReasons.push(fileValidation.reason);
  }

  if (rejectionReasons.length > 0) {
    return { configured: true, ok: false, reason: rejectionReasons[0]! };
  }
  return {
    configured: true,
    ok: false,
    reason: `No ${expectedExeName} executable found inside configured JOY_SCULTA_ALLOWLIST_DIRS.`,
  };
}

async function runBoundedProcessWithTimeout(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  maxBytes: number,
): Promise<{
  readonly timedOut: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  let managed: ManagedChildProcess;
  try {
    managed = spawnManagedTreeProcess(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    return {
      timedOut: false,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }

  const child = managed.child;
  try {
    child.stdin?.end();
  } catch {
    // ignore closed stdin
  }

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;

  child.stdout?.on('data', (chunk: Buffer) => {
    if (stdoutBytes >= maxBytes) {
      return;
    }
    const remaining = maxBytes - stdoutBytes;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    stdoutChunks.push(slice);
    stdoutBytes += slice.length;
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrBytes >= maxBytes) {
      return;
    }
    const remaining = maxBytes - stderrBytes;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    stderrChunks.push(slice);
    stderrBytes += slice.length;
  });

  let timedOut = false;
  let settled = false;
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveWait) => {
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        timedOut = true;
        void terminateProcessTree({
          child,
          ...(managed.pid === undefined ? {} : { pid: managed.pid }),
          spawnedAtMs: managed.spawnedAtMs,
          graceMs: PROBE_GRACE_MS,
          exitPromise: managed.exitPromise,
          requestCooperativeStop: () => {
            if (process.platform === 'win32') {
              try {
                child.stdin?.end();
              } catch {
                // ignore
              }
            } else if (managed.pid !== undefined) {
              try {
                process.kill(-managed.pid, 'SIGTERM');
              } catch {
                // ignore
              }
            }
          },
        }).finally(() => {
          if (!settled) {
            settled = true;
            resolveWait({ code: null, signal: 'SIGKILL' });
          }
        });
      }, timeoutMs);
      timer.unref?.();

      void managed.exitPromise.then((exitInfo) => {
        if (settled) {
          return;
        }
        clearTimeout(timer);
        settled = true;
        resolveWait(exitInfo);
      });
    },
  );

  return {
    timedOut,
    exitCode: result.code,
    signal: result.signal,
    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
    stderr: Buffer.concat(stderrChunks).toString('utf8'),
  };
}

async function probeScultaBinaryOnce(
  canonicalPath: string,
  sha256: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<CachedProbeEntry> {
  const probeScratchDir = mkdtempSync(`${tmpdir()}${sep}joy-sculta-probe-`);
  try {
    const cleanEnv = buildStrippedSidecarEnv(probeScratchDir, env);
    const run = await runBoundedProcessWithTimeout(
      canonicalPath,
      ['--version'],
      probeScratchDir,
      cleanEnv,
      timeoutMs,
      MAX_PROBE_STDIO_BYTES,
    );

    if (run.timedOut) {
      return {
        ok: false,
        version: null,
        sha256,
        reasonCode: 'SIDECAR_TIMEOUT',
        reason: `sculta --version probe timed out after ${timeoutMs} ms.`,
      };
    }

    if (run.exitCode !== 0) {
      const detail = run.stderr.trim() || run.stdout.trim();
      return {
        ok: false,
        version: null,
        sha256,
        reasonCode: 'SIDECAR_PROBE_FAILED',
        reason: `sculta --version probe exited with code ${run.exitCode ?? 'null'}${detail ? `: ${detail.slice(0, 200)}` : ''}.`,
      };
    }

    const firstLine = run.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);

    if (!firstLine) {
      return {
        ok: false,
        version: null,
        sha256,
        reasonCode: 'SIDECAR_PROBE_FAILED',
        reason: 'sculta --version produced empty output.',
      };
    }

    const sanitizedVersion = [...firstLine]
      .filter((ch) => {
        const code = ch.charCodeAt(0);
        return code >= 0x20 && code !== 0x7f;
      })
      .join('')
      .slice(0, 128);
    return {
      ok: true,
      version: sanitizedVersion,
      sha256,
      reasonCode: null,
      reason: `Verified external sculta binary (${sanitizedVersion}).`,
    };
  } finally {
    try {
      rmSync(probeScratchDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup of ephemeral probe directory
    }
  }
}

async function verifyManagedEgressPolicy(
  policyPathRaw: string | undefined,
  canonicalBinaryPath: string,
  binarySha256: string,
  forbiddenProjectRoots: readonly string[],
  forbiddenTempRoots: readonly string[],
  allowTempDirForUnitTest: boolean,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (typeof policyPathRaw !== 'string' || policyPathRaw.trim().length === 0) {
    return false;
  }
  const policyPath = policyPathRaw.trim();
  if (hasControlOrInvalidPathSyntax(policyPath) !== null) {
    return false;
  }
  const resolvedPolicyPath = resolve(policyPath);
  if (
    checkForbiddenRoots(
      resolvedPolicyPath,
      forbiddenProjectRoots,
      forbiddenTempRoots,
      allowTempDirForUnitTest,
    ) !== null
  ) {
    return false;
  }
  const chainCheck = validateNoSymlinkChainAndResolve(resolvedPolicyPath, 'file');
  if (!chainCheck.ok) {
    return false;
  }

  let parsed: Partial<ManagedEgressPolicyFile>;
  try {
    const raw = readFileSync(chainCheck.canonicalPath, 'utf8');
    parsed = JSON.parse(raw) as Partial<ManagedEgressPolicyFile>;
  } catch {
    return false;
  }

  if (
    parsed.version !== 1 ||
    parsed.egressMode !== 'os-enforced-outbound-block' ||
    typeof parsed.binaryPath !== 'string' ||
    typeof parsed.binarySha256 !== 'string'
  ) {
    return false;
  }

  if (
    normalizeComparablePath(parsed.binaryPath) !== normalizeComparablePath(canonicalBinaryPath) ||
    parsed.binarySha256.toLowerCase() !== binarySha256.toLowerCase()
  ) {
    return false;
  }

  if (process.platform === 'win32') {
    const ruleName = parsed.windowsFirewallRuleName;
    if (typeof ruleName !== 'string' || !/^[A-Za-z0-9 ._:-]{1,128}$/.test(ruleName)) {
      return false;
    }
    const systemRoot = env['SystemRoot'] || env['SYSTEMROOT'] || 'C:\\Windows';
    const netshExe = `${systemRoot}\\System32\\netsh.exe`;
    if (!existsSync(netshExe)) {
      return false;
    }
    const scratch = mkdtempSync(`${tmpdir()}${sep}joy-sculta-fw-`);
    try {
      const result = await runBoundedProcessWithTimeout(
        netshExe,
        ['advfirewall', 'firewall', 'show', 'rule', `name=${ruleName}`, 'verbose'],
        scratch,
        buildStrippedSidecarEnv(scratch, env),
        DEFAULT_GEOMETRY_PROBE_TIMEOUT_MS,
        32 * 1024,
      );
      if (result.timedOut || result.exitCode !== 0) {
        return false;
      }
      const lines = result.stdout.split(/\r?\n/);
      const enabledYes = lines.some((line) => /^Enabled:\s*Yes\s*$/i.test(line.trim()));
      const directionOut = lines.some((line) => /^Direction:\s*Out\s*$/i.test(line.trim()));
      const actionBlock = lines.some((line) => /^Action:\s*Block\s*$/i.test(line.trim()));
      const programLine = lines.find((line) => /^Program:\s*/i.test(line.trim()));
      const programValue = programLine?.replace(/^Program:\s*/i, '').trim() ?? '';
      const programMatches =
        programValue.length > 0 &&
        normalizeComparablePath(programValue) === normalizeComparablePath(canonicalBinaryPath);
      return enabledYes && directionOut && actionBlock && programMatches;
    } finally {
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
    }
  }

  // On non-Windows hosts, refuse to assert OS-enforced egress isolation without an explicit verified host mechanism.
  return false;
}

export async function discoverGeometrySidecar(
  options: DiscoverGeometrySidecarOptions = {},
): Promise<GeometrySidecarDiscoveryResult> {
  const env = options.env ?? process.env;
  const allowTempDirForUnitTest = options.allowTempDirForUnitTest === true;
  const probeTimeoutMs = Math.max(
    50,
    Math.min(
      DEFAULT_GEOMETRY_PROBE_TIMEOUT_MS,
      options.probeTimeoutMs ?? DEFAULT_GEOMETRY_PROBE_TIMEOUT_MS,
    ),
  );
  const forbiddenProjectRoots = collectForbiddenProjectRoots(options.projectRoots);
  const forbiddenTempRoots = collectForbiddenTempRoots(env);

  const candidate = resolveConfiguredBinaryCandidate(
    options,
    env,
    forbiddenProjectRoots,
    forbiddenTempRoots,
    allowTempDirForUnitTest,
  );

  if (!candidate.configured) {
    return unavailableResult(
      false,
      'SIDECAR_UNAVAILABLE',
      'sculta geometry sidecar is not configured (zero probes attempted).',
    );
  }

  if (!candidate.ok) {
    return unavailableResult(true, 'SIDECAR_UNTRUSTED_PATH', candidate.reason);
  }

  const headerCheck = inspectExecutableFileHeaderAndHash(candidate.canonicalPath, candidate.stat);
  if (!headerCheck.ok) {
    return unavailableResult(true, headerCheck.reasonCode, headerCheck.reason, {
      canonicalPath: candidate.canonicalPath,
    });
  }

  const cacheKey = `${candidate.canonicalPath}|${candidate.stat.size}|${Math.trunc(candidate.stat.mtimeMs)}`;
  let cached = sessionProbeCache.get(cacheKey);
  let probesAttempted = 0;
  let probeCached = false;

  if (cached !== undefined && cached.sha256 === headerCheck.sha256) {
    probeCached = true;
  } else {
    probesAttempted = 1;
    cached = await probeScultaBinaryOnce(
      candidate.canonicalPath,
      headerCheck.sha256,
      probeTimeoutMs,
      env,
    );
    sessionProbeCache.set(cacheKey, cached);
  }

  if (!cached.ok) {
    return unavailableResult(true, cached.reasonCode ?? 'SIDECAR_PROBE_FAILED', cached.reason, {
      probesAttempted,
      probeCached,
      canonicalPath: candidate.canonicalPath,
      sha256: headerCheck.sha256,
    });
  }

  const policyPath = options.managedPolicyPath ?? env['JOY_SCULTA_MANAGED_POLICY'];
  const policyVerified = await verifyManagedEgressPolicy(
    policyPath,
    candidate.canonicalPath,
    headerCheck.sha256,
    forbiddenProjectRoots,
    forbiddenTempRoots,
    allowTempDirForUnitTest,
    env,
  );

  const tier: GeometrySidecarTier = policyVerified ? 'managed' : 'supervised';
  const networkIsolation: GeometryNetworkIsolation = policyVerified
    ? 'os-egress-policy-verified'
    : 'discouraged-flags-env';

  return {
    id: 'sculta',
    capability: 'geometry',
    licenseBoundary: 'external-process-mit-firewall',
    configured: true,
    available: true,
    tier,
    networkIsolation,
    probesAttempted,
    probeCached,
    canonicalPath: candidate.canonicalPath,
    version: cached.version,
    sha256: headerCheck.sha256,
    policyVerified,
    reasonCode: null,
    reason: policyVerified
      ? `${cached.reason} Egress isolation verified by host OS policy.`
      : `${cached.reason} Supervised execution only (discouraged-flags-env; no OS egress firewall verified).`,
  };
}

export function toMcpGeometrySidecarCapability(
  discovery: GeometrySidecarDiscoveryResult,
): JoyMcpGeometrySidecarCapability {
  return {
    id: 'geometry',
    sidecar: 'sculta',
    licenseBoundary: 'external-mit-firewall',
    boundaryArtifact: 'glb-v2',
    tier: discovery.tier,
    available: discovery.available,
    configured: discovery.configured,
    networkIsolation: discovery.networkIsolation,
    probesAttempted: discovery.probesAttempted,
    cacheHit: discovery.probeCached,
    ...(discovery.canonicalPath === null ? {} : { executablePath: discovery.canonicalPath }),
    ...(discovery.version === null ? {} : { version: discovery.version }),
    ...(discovery.reasonCode === null ? {} : { reasonCode: discovery.reasonCode }),
    reason: discovery.reason,
    maxSourceBytes: 256 * 1024,
    maxOutputGlbBytes: 16 * 1024 * 1024,
    executionTimeoutMs: 5_000,
    note: discovery.available
      ? `External sculta sidecar verified (${discovery.tier}); networkIsolation=${discovery.networkIsolation}.`
      : 'Optional external sculta sidecar is disabled/unconfigured; zero ambient PATH probes executed. Built-in MIT presets remain available offline.',
  };
}
