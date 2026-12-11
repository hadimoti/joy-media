import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  DEFAULT_COOPERATIVE_ABORT_GRACE_MS,
  spawnManagedTreeProcess,
  terminateProcessTree,
  type ManagedChildProcess,
  type ProcessTreeKillResult,
} from '@joy-media/joy-agent-engine/node';
import {
  buildStrippedSidecarEnv,
  isPathInsideOrEqual,
  type GeometrySidecarErrorCode,
} from './discovery.js';

export const DEFAULT_SCULTA_TIMEOUT_MS = 5_000;
export const MAX_SCULTA_SOURCE_BYTES = 256 * 1024;
export const MAX_SCULTA_STDIO_BYTES = 64 * 1024;
export const MAX_SCULTA_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface DescendantProcessSnapshotEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly createdMs: number;
}

export interface ScultaTerminationRecord {
  readonly triggered: boolean;
  readonly reason: 'timeout' | 'abort' | null;
  readonly mechanism:
    | 'windows-taskkill-tree-and-descendant-reap'
    | 'posix-process-group-sigkill'
    | 'none';
  readonly rootPid: number | null;
  readonly descendantSnapshot: readonly DescendantProcessSnapshotEntry[];
  readonly survivingDescendantsAfterKill: readonly number[];
  readonly exitedCleanly: boolean;
  readonly treeKilled: boolean;
  readonly pidReusedGuardTriggered: boolean;
  readonly reaped: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface RunScultaSupervisedOptions {
  readonly canonicalBinPath: string;
  readonly sourceText: string;
  readonly remainingBudgetMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly cooperativeGraceMs?: number | undefined;
  readonly extraOfflineFlags?: readonly string[] | undefined;
}

export interface RunScultaSupervisedResult {
  readonly ok: boolean;
  readonly errorCode: GeometrySidecarErrorCode | null;
  readonly error: string | null;
  readonly argv: readonly string[];
  readonly elapsedMs: number;
  readonly deadlineMs: number;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly glbBytes: Uint8Array | null;
  readonly outputSha256: string | null;
  readonly outputByteLength: number | null;
  readonly scratchDir: string;
  readonly scratchCleaned: boolean;
  readonly termination: ScultaTerminationRecord;
}

const ALLOWED_OFFLINE_FLAGS = new Set(['--offline', '--no-network']);

function defaultEmptyTermination(rootPid: number | null = null): ScultaTerminationRecord {
  return {
    triggered: false,
    reason: null,
    mechanism: 'none',
    rootPid,
    descendantSnapshot: [],
    survivingDescendantsAfterKill: [],
    exitedCleanly: false,
    treeKilled: false,
    pidReusedGuardTriggered: false,
    reaped: rootPid === null,
    exitCode: null,
    signal: null,
  };
}

function buildArgv(
  jobOutputGlbPath: string,
  jobSourcePath: string,
  extraOfflineFlags?: readonly string[],
): string[] {
  const argv: string[] = ['eval', '--strict', '--scene'];
  for (const flag of extraOfflineFlags ?? []) {
    if (ALLOWED_OFFLINE_FLAGS.has(flag)) {
      argv.push(flag);
    }
  }
  argv.push('--out', jobOutputGlbPath, jobSourcePath);
  return argv;
}

async function runSimpleReadOnlyHelper(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ readonly exitCode: number | null; readonly stdout: string }> {
  return await new Promise((resolveRun) => {
    let settled = false;
    let stdout = '';
    let child: ReturnType<typeof spawn> | undefined;
    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      resolveRun({ exitCode: null, stdout: '' });
      return;
    }

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        child?.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolveRun({ exitCode: null, stdout });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 256 * 1024) {
        stdout += chunk.toString('utf8');
      }
    });

    child.once('error', () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolveRun({ exitCode: null, stdout });
    });

    child.once('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolveRun({ exitCode: code, stdout });
    });
  });
}

async function listSystemProcesses(): Promise<readonly DescendantProcessSnapshotEntry[]> {
  if (process.platform === 'win32') {
    const systemRoot = process.env['SystemRoot'] || process.env['SYSTEMROOT'] || 'C:\\Windows';
    const powershellExe = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    if (!existsSync(powershellExe)) {
      return [];
    }
    const psScript = [
      '$p = Get-CimInstance Win32_Process | ForEach-Object {',
      '  [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; createdMs = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 } }',
      '};',
      '$p | ConvertTo-Json -Compress',
    ].join(' ');
    const res = await runSimpleReadOnlyHelper(
      powershellExe,
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      1_500,
    );
    if (res.exitCode !== 0 || res.stdout.trim().length === 0) {
      return [];
    }
    try {
      const parsed = JSON.parse(res.stdout.trim()) as
        | DescendantProcessSnapshotEntry
        | readonly DescendantProcessSnapshotEntry[];
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      return arr.filter(
        (entry): entry is DescendantProcessSnapshotEntry =>
          typeof entry?.pid === 'number' &&
          typeof entry?.ppid === 'number' &&
          typeof entry?.createdMs === 'number',
      );
    } catch {
      return [];
    }
  }

  const res = await runSimpleReadOnlyHelper('ps', ['-eo', 'pid=,ppid='], 1_000);
  if (res.exitCode !== 0 || res.stdout.trim().length === 0) {
    return [];
  }
  const entries: DescendantProcessSnapshotEntry[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!match) {
      continue;
    }
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      createdMs: 0,
    });
  }
  return entries;
}

async function snapshotDescendants(rootPid: number): Promise<readonly DescendantProcessSnapshotEntry[]> {
  const all = await listSystemProcesses();
  if (all.length === 0) {
    return [];
  }
  const byParent = new Map<number, DescendantProcessSnapshotEntry[]>();
  for (const entry of all) {
    const list = byParent.get(entry.ppid);
    if (list) {
      list.push(entry);
    } else {
      byParent.set(entry.ppid, [entry]);
    }
  }
  const descendants: DescendantProcessSnapshotEntry[] = [];
  const visited = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = byParent.get(current) ?? [];
    for (const child of children) {
      if (visited.has(child.pid)) {
        continue;
      }
      visited.add(child.pid);
      descendants.push(child);
      queue.push(child.pid);
    }
  }
  return descendants;
}

async function killAndVerifyDescendantsReaped(
  snapshot: readonly DescendantProcessSnapshotEntry[],
): Promise<readonly number[]> {
  if (snapshot.length === 0) {
    return [];
  }
  const liveBefore = await listSystemProcesses();
  const liveMap = new Map<number, DescendantProcessSnapshotEntry>();
  for (const entry of liveBefore) {
    liveMap.set(entry.pid, entry);
  }

  const matchingSurvivors: DescendantProcessSnapshotEntry[] = [];
  for (const snapped of snapshot) {
    const live = liveMap.get(snapped.pid);
    if (!live) {
      continue;
    }
    const sameProcess =
      snapped.createdMs === 0 ||
      live.createdMs === 0 ||
      Math.abs(live.createdMs - snapped.createdMs) <= 2_500;
    if (sameProcess) {
      matchingSurvivors.push(snapped);
    }
  }

  if (matchingSurvivors.length === 0) {
    return [];
  }

  for (const target of matchingSurvivors) {
    if (process.platform === 'win32') {
      const systemRoot = process.env['SystemRoot'] || process.env['SYSTEMROOT'] || 'C:\\Windows';
      await runSimpleReadOnlyHelper(
        `${systemRoot}\\System32\\taskkill.exe`,
        ['/F', '/PID', String(target.pid)],
        1_500,
      );
    } else {
      try {
        process.kill(target.pid, 'SIGKILL');
      } catch {
        // ignore ESRCH
      }
    }
  }

  await new Promise((resolveDelay) => setTimeout(resolveDelay, 75));
  const liveAfter = await listSystemProcesses();
  const afterMap = new Map<number, DescendantProcessSnapshotEntry>();
  for (const entry of liveAfter) {
    afterMap.set(entry.pid, entry);
  }

  const remaining: number[] = [];
  for (const snapped of matchingSurvivors) {
    const live = afterMap.get(snapped.pid);
    if (!live) {
      continue;
    }
    const sameProcess =
      snapped.createdMs === 0 ||
      live.createdMs === 0 ||
      Math.abs(live.createdMs - snapped.createdMs) <= 2_500;
    if (sameProcess) {
      remaining.push(snapped.pid);
    }
  }
  return remaining;
}

function readConfinedScratchOutputGlb(
  outputGlbPath: string,
  scratchDirReal: string,
  maxOutputBytes: number,
):
  | { readonly ok: true; readonly bytes: Uint8Array; readonly sha256: string }
  | { readonly ok: false; readonly errorCode: GeometrySidecarErrorCode; readonly error: string } {
  let lstatInfo;
  try {
    lstatInfo = lstatSync(outputGlbPath);
  } catch {
    return {
      ok: false,
      errorCode: 'SIDECAR_INVALID_OUTPUT',
      error: `sculta exited 0 without producing expected output artifact "${outputGlbPath}".`,
    };
  }

  if (lstatInfo.isSymbolicLink() || !lstatInfo.isFile()) {
    return {
      ok: false,
      errorCode: 'SIDECAR_INVALID_OUTPUT',
      error: 'sculta output artifact must be a regular non-symlink file.',
    };
  }

  let canonicalOutput: string;
  try {
    canonicalOutput = realpathSync.native(outputGlbPath);
  } catch (error) {
    return {
      ok: false,
      errorCode: 'SIDECAR_INVALID_OUTPUT',
      error: `Failed to resolve sculta output artifact: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isPathInsideOrEqual(canonicalOutput, scratchDirReal)) {
    return {
      ok: false,
      errorCode: 'SIDECAR_INVALID_OUTPUT',
      error: 'sculta output artifact resolved outside confined scratch directory.',
    };
  }

  const oNoFollow = (fsConstants as Record<string, number | undefined>)['O_NOFOLLOW'] ?? 0;
  let fd: number | undefined;
  try {
    fd = openSync(canonicalOutput, fsConstants.O_RDONLY | oNoFollow);
    const fstatInfo = fstatSync(fd);
    if (!fstatInfo.isFile()) {
      return {
        ok: false,
        errorCode: 'SIDECAR_INVALID_OUTPUT',
        error: 'sculta output handle is not a regular file.',
      };
    }
    if (fstatInfo.size <= 0) {
      return {
        ok: false,
        errorCode: 'SIDECAR_INVALID_OUTPUT',
        error: 'sculta produced an empty 0-byte .glb artifact.',
      };
    }
    if (fstatInfo.size > maxOutputBytes) {
      return {
        ok: false,
        errorCode: 'SIDECAR_INVALID_OUTPUT',
        error: `sculta output .glb (${fstatInfo.size} bytes) exceeds ${maxOutputBytes}-byte ceiling.`,
      };
    }

    const buffer = Buffer.allocUnsafe(fstatInfo.size);
    let offset = 0;
    while (offset < fstatInfo.size) {
      const n = readSync(fd, buffer, offset, fstatInfo.size - offset, offset);
      if (n <= 0) {
        break;
      }
      offset += n;
    }
    if (offset !== fstatInfo.size) {
      return {
        ok: false,
        errorCode: 'SIDECAR_INVALID_OUTPUT',
        error: `sculta output size changed while reading (${offset} !== ${fstatInfo.size}).`,
      };
    }

    if (
      buffer.length < 12 ||
      buffer.readUInt32LE(0) !== 0x46546c67 ||
      buffer.readUInt32LE(4) !== 2
    ) {
      return {
        ok: false,
        errorCode: 'SIDECAR_INVALID_OUTPUT',
        error: 'sculta output does not begin with a valid GLB v2 (glTF) binary header.',
      };
    }

    const sha256 = createHash('sha256').update(buffer).digest('hex');
    return { ok: true, bytes: buffer, sha256 };
  } catch (error) {
    return {
      ok: false,
      errorCode: 'SIDECAR_INVALID_OUTPUT',
      error: `Failed to read sculta output artifact: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export async function runScultaSupervised(
  options: RunScultaSupervisedOptions,
): Promise<RunScultaSupervisedResult> {
  const startedAt = Date.now();
  const deadlineMs = Math.max(
    1,
    Math.min(DEFAULT_SCULTA_TIMEOUT_MS, options.remainingBudgetMs ?? DEFAULT_SCULTA_TIMEOUT_MS),
  );
  const maxOutputBytes = Math.min(
    MAX_SCULTA_OUTPUT_BYTES,
    Math.max(1, options.maxOutputBytes ?? MAX_SCULTA_OUTPUT_BYTES),
  );
  const graceMs = Math.max(50, Math.min(1_000, options.cooperativeGraceMs ?? DEFAULT_COOPERATIVE_ABORT_GRACE_MS));

  if (options.signal?.aborted) {
    return {
      ok: false,
      errorCode: 'SIDECAR_TIMEOUT',
      error: 'sculta execution aborted before launch.',
      argv: [],
      elapsedMs: 0,
      deadlineMs,
      exitCode: null,
      exitSignal: null,
      timedOut: false,
      aborted: true,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      glbBytes: null,
      outputSha256: null,
      outputByteLength: null,
      scratchDir: '',
      scratchCleaned: true,
      termination: {
        ...defaultEmptyTermination(null),
        triggered: true,
        reason: 'abort',
        reaped: true,
      },
    };
  }

  if (options.sourceText.includes('\0')) {
    return {
      ok: false,
      errorCode: 'SIDECAR_INVALID_OUTPUT',
      error: 'sculta source text contains forbidden NUL byte.',
      argv: [],
      elapsedMs: 0,
      deadlineMs,
      exitCode: null,
      exitSignal: null,
      timedOut: false,
      aborted: false,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      glbBytes: null,
      outputSha256: null,
      outputByteLength: null,
      scratchDir: '',
      scratchCleaned: true,
      termination: defaultEmptyTermination(null),
    };
  }

  const sourceByteLength = Buffer.byteLength(options.sourceText, 'utf8');
  if (sourceByteLength === 0 || options.sourceText.trim().length === 0) {
    return {
      ok: false,
      errorCode: 'SIDECAR_INVALID_OUTPUT',
      error: 'sculta source text must be non-empty.',
      argv: [],
      elapsedMs: 0,
      deadlineMs,
      exitCode: null,
      exitSignal: null,
      timedOut: false,
      aborted: false,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      glbBytes: null,
      outputSha256: null,
      outputByteLength: null,
      scratchDir: '',
      scratchCleaned: true,
      termination: defaultEmptyTermination(null),
    };
  }

  if (sourceByteLength > MAX_SCULTA_SOURCE_BYTES) {
    return {
      ok: false,
      errorCode: 'SIDECAR_INVALID_OUTPUT',
      error: `sculta source text (${sourceByteLength} bytes) exceeds ${MAX_SCULTA_SOURCE_BYTES}-byte cap.`,
      argv: [],
      elapsedMs: 0,
      deadlineMs,
      exitCode: null,
      exitSignal: null,
      timedOut: false,
      aborted: false,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      glbBytes: null,
      outputSha256: null,
      outputByteLength: null,
      scratchDir: '',
      scratchCleaned: true,
      termination: defaultEmptyTermination(null),
    };
  }

  const jobScratchDir = mkdtempSync(`${tmpdir()}${sep}joy-sculta-job-`);
  const jobScratchDirReal = realpathSync.native(jobScratchDir);
  if (process.platform !== 'win32') {
    try {
      chmodSync(jobScratchDirReal, 0o700);
    } catch {
      // ignore chmod failures on restricted FS
    }
  }

  const jobSourcePath = join(jobScratchDirReal, 'source.sculta');
  const jobOutputGlbPath = join(jobScratchDirReal, 'output.glb');
  const argv = buildArgv(jobOutputGlbPath, jobSourcePath, options.extraOfflineFlags);
  let result: Omit<RunScultaSupervisedResult, 'scratchCleaned'>;

  try {
    writeFileSync(jobSourcePath, options.sourceText, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const cleanEnv = buildStrippedSidecarEnv(jobScratchDirReal, options.env);

    let managed: ManagedChildProcess;
    try {
      managed = spawnManagedTreeProcess(options.canonicalBinPath, argv, {
        cwd: jobScratchDirReal,
        env: cleanEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      result = {
        ok: false,
        errorCode: 'SIDECAR_EXEC_FAILED',
        error: `Failed to spawn sculta process: ${error instanceof Error ? error.message : String(error)}`,
        argv,
        elapsedMs: Date.now() - startedAt,
        deadlineMs,
        exitCode: null,
        exitSignal: null,
        timedOut: false,
        aborted: false,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        glbBytes: null,
        outputSha256: null,
        outputByteLength: null,
        scratchDir: jobScratchDirReal,
        termination: defaultEmptyTermination(null),
      };
      return attachScratchCleanup(result, jobScratchDirReal);
    }

    const child = managed.child;
    const rootPid = managed.pid ?? null;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_SCULTA_STDIO_BYTES) {
        stdoutTruncated = true;
        return;
      }
      const remaining = MAX_SCULTA_STDIO_BYTES - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutTruncated = true;
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_SCULTA_STDIO_BYTES) {
        stderrTruncated = true;
        return;
      }
      const remaining = MAX_SCULTA_STDIO_BYTES - stderrBytes;
      if (chunk.length > remaining) {
        stderrTruncated = true;
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    let timedOut = false;
    let aborted = false;
    let terminationRecord: ScultaTerminationRecord = defaultEmptyTermination(rootPid);
    let terminationInFlight: Promise<ProcessTreeKillResult> | undefined;

    const triggerTermination = (reason: 'timeout' | 'abort'): Promise<ProcessTreeKillResult> => {
      if (terminationInFlight) {
        return terminationInFlight;
      }
      if (reason === 'timeout') {
        timedOut = true;
      } else {
        aborted = true;
      }
      terminationInFlight = (async () => {
        const snapshot = rootPid !== null ? await snapshotDescendants(rootPid) : [];
        const killResult = await terminateProcessTree({
          child,
          ...(rootPid === null ? {} : { pid: rootPid }),
          spawnedAtMs: managed.spawnedAtMs,
          graceMs,
          treeKillTimeoutMs: 4_000,
          exitPromise: managed.exitPromise,
          requestCooperativeStop: () => {
            if (process.platform === 'win32') {
              try {
                child.stdin?.end();
              } catch {
                // ignore
              }
            } else if (rootPid !== null) {
              try {
                process.kill(-rootPid, 'SIGTERM');
              } catch {
                // ignore
              }
            }
          },
        });
        const survivingAfter = await killAndVerifyDescendantsReaped(snapshot);
        terminationRecord = {
          triggered: true,
          reason,
          mechanism:
            process.platform === 'win32'
              ? 'windows-taskkill-tree-and-descendant-reap'
              : 'posix-process-group-sigkill',
          rootPid,
          descendantSnapshot: snapshot,
          survivingDescendantsAfterKill: survivingAfter,
          exitedCleanly: killResult.exitedCleanly,
          treeKilled: killResult.treeKilled,
          pidReusedGuardTriggered: killResult.pidReusedGuardTriggered,
          reaped: killResult.reaped && survivingAfter.length === 0,
          exitCode: killResult.exitCode,
          signal: killResult.signal,
        };
        return killResult;
      })();
      return terminationInFlight;
    };

    const runOutcome = await new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
      (resolveWait) => {
        let settled = false;
        const onAbort = () => {
          void triggerTermination('abort').finally(() => {
            if (!settled) {
              settled = true;
              resolveWait({
                code: terminationRecord.exitCode,
                signal: terminationRecord.signal,
              });
            }
          });
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
          void triggerTermination('timeout').finally(() => {
            options.signal?.removeEventListener('abort', onAbort);
            if (!settled) {
              settled = true;
              resolveWait({
                code: terminationRecord.exitCode,
                signal: terminationRecord.signal,
              });
            }
          });
        }, deadlineMs);
        timer.unref?.();

        void managed.exitPromise.then((exitInfo) => {
          if (terminationInFlight) {
            return;
          }
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            terminationRecord = {
              ...defaultEmptyTermination(rootPid),
              reaped: true,
              exitCode: exitInfo.code,
              signal: exitInfo.signal,
            };
            resolveWait(exitInfo);
          }
        });
      },
    );

    const stdout = Buffer.concat(stdoutChunks).toString('utf8');
    const stderr = Buffer.concat(stderrChunks).toString('utf8');
    const elapsedMs = Date.now() - startedAt;

    if (timedOut) {
      result = {
        ok: false,
        errorCode: 'SIDECAR_TIMEOUT',
        error: `sculta exceeded ${deadlineMs} ms budget and process tree was terminated.`,
        argv,
        elapsedMs,
        deadlineMs,
        exitCode: runOutcome.code,
        exitSignal: runOutcome.signal,
        timedOut: true,
        aborted: false,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        glbBytes: null,
        outputSha256: null,
        outputByteLength: null,
        scratchDir: jobScratchDirReal,
        termination: terminationRecord,
      };
      return attachScratchCleanup(result, jobScratchDirReal);
    }

    if (aborted) {
      result = {
        ok: false,
        errorCode: 'SIDECAR_TIMEOUT',
        error: 'sculta execution aborted and process tree was terminated.',
        argv,
        elapsedMs,
        deadlineMs,
        exitCode: runOutcome.code,
        exitSignal: runOutcome.signal,
        timedOut: false,
        aborted: true,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        glbBytes: null,
        outputSha256: null,
        outputByteLength: null,
        scratchDir: jobScratchDirReal,
        termination: terminationRecord,
      };
      return attachScratchCleanup(result, jobScratchDirReal);
    }

    if (runOutcome.code !== 0) {
      const diagnostic = stderr.trim() || stdout.trim();
      const nonStrict =
        /\bstrict\b.*\b(fail|error|violation|warning)\b|\bfailed solids?\b|\bnon-manifold\b/i.test(
          diagnostic,
        );
      result = {
        ok: false,
        errorCode: nonStrict ? 'SIDECAR_NON_STRICT' : 'SIDECAR_EXEC_FAILED',
        error: `sculta exited with code ${runOutcome.code ?? 'null'}${diagnostic ? `: ${diagnostic.slice(0, 300)}` : ''}.`,
        argv,
        elapsedMs,
        deadlineMs,
        exitCode: runOutcome.code,
        exitSignal: runOutcome.signal,
        timedOut: false,
        aborted: false,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        glbBytes: null,
        outputSha256: null,
        outputByteLength: null,
        scratchDir: jobScratchDirReal,
        termination: terminationRecord,
      };
      return attachScratchCleanup(result, jobScratchDirReal);
    }

    const readResult = readConfinedScratchOutputGlb(
      jobOutputGlbPath,
      jobScratchDirReal,
      maxOutputBytes,
    );
    if (!readResult.ok) {
      result = {
        ok: false,
        errorCode: readResult.errorCode,
        error: readResult.error,
        argv,
        elapsedMs,
        deadlineMs,
        exitCode: runOutcome.code,
        exitSignal: runOutcome.signal,
        timedOut: false,
        aborted: false,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        glbBytes: null,
        outputSha256: null,
        outputByteLength: null,
        scratchDir: jobScratchDirReal,
        termination: terminationRecord,
      };
      return attachScratchCleanup(result, jobScratchDirReal);
    }

    result = {
      ok: true,
      errorCode: null,
      error: null,
      argv,
      elapsedMs,
      deadlineMs,
      exitCode: runOutcome.code,
      exitSignal: runOutcome.signal,
      timedOut: false,
      aborted: false,
      stdout,
      stderr,
      stdoutTruncated,
      stderrTruncated,
      glbBytes: readResult.bytes,
      outputSha256: readResult.sha256,
      outputByteLength: readResult.bytes.byteLength,
      scratchDir: jobScratchDirReal,
      termination: terminationRecord,
    };
    return attachScratchCleanup(result, jobScratchDirReal);
  } catch (error) {
    const fallbackError: Omit<RunScultaSupervisedResult, 'scratchCleaned'> = {
      ok: false,
      errorCode: 'SIDECAR_EXEC_FAILED',
      error: `Unexpected sculta runner failure: ${error instanceof Error ? error.message : String(error)}`,
      argv,
      elapsedMs: Date.now() - startedAt,
      deadlineMs,
      exitCode: null,
      exitSignal: null,
      timedOut: false,
      aborted: false,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      glbBytes: null,
      outputSha256: null,
      outputByteLength: null,
      scratchDir: jobScratchDirReal,
      termination: defaultEmptyTermination(null),
    };
    return attachScratchCleanup(fallbackError, jobScratchDirReal);
  }
}

function attachScratchCleanup(
  partial: Omit<RunScultaSupervisedResult, 'scratchCleaned'>,
  scratchDirReal: string,
): RunScultaSupervisedResult {
  try {
    rmSync(scratchDirReal, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 50,
    });
  } catch {
    // checked below via existsSync
  }
  return {
    ...partial,
    scratchCleaned: !existsSync(scratchDirReal),
  };
}
