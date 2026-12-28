/**
 * Trusted host workspace tools, owned background job manager, and coding action risk classifier.
 *
 * File/search/process tool designs adapted from Hermes Agent
 * (`tools/builtin/files/`, `tools/terminal_tool.py`, `tools/process_manage_tool.py`,
 * NousResearch/hermes-agent, MIT License, rev d02acbd7034a7ee0ef091ba471968e53535ae990; see THIRD_PARTY_NOTICES.md).
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fsp } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { stopTree } from '../acp/vendor/openfilm/agents.js';
import { computeUnifiedDiff, sha256Text, type WorkspaceCheckpointManager } from './checkpoints.js';
import {
  IGNORED_DIRS,
  isSensitiveWorkspaceFile,
  normalizeWorkspaceRootKey,
  resolvePathInsideWorkspace,
  scrubWorkspaceOutput,
} from './workspace-boundary.js';

export type CodingActionKind =
  | 'list_files'
  | 'search_text'
  | 'read_file'
  | 'patch_file'
  | 'patch_files'
  | 'write_file'
  | 'diff'
  | 'git_status'
  | 'run_command'
  | 'job_status'
  | 'job_tail'
  | 'job_stop'
  | 'update_tasks';

export type CodingActionRisk = 'read-only' | 'workspace-write' | 'safe-command' | 'destructive';

export interface PatchEditSpec {
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
  readonly expectedHash?: string | undefined;
}

export interface CodingActionRequest {
  readonly kind: CodingActionKind;
  readonly path?: string | undefined;
  readonly glob?: string | undefined;
  readonly query?: string | undefined;
  readonly regex?: boolean | undefined;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly oldText?: string | undefined;
  readonly newText?: string | undefined;
  readonly expectedHash?: string | undefined;
  readonly content?: string | undefined;
  readonly edits?: readonly PatchEditSpec[] | undefined;
  readonly summary?: string | undefined;
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly jobId?: string | undefined;
  readonly lines?: number | undefined;
  readonly maxResults?: number | undefined;
  readonly offset?: number | undefined;
  readonly tasks?:
    | readonly {
        readonly id?: string | undefined;
        readonly title: string;
        readonly status: 'pending' | 'in_progress' | 'done' | 'blocked';
      }[]
    | undefined;
}

export interface CodingToolResult {
  readonly ok: boolean;
  readonly kind: CodingActionKind;
  readonly code?: string | undefined;
  readonly summary: string;
  readonly output: string;
  readonly fileHash?: string | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly checkpointId?: string | undefined;
  readonly diff?: string | undefined;
  readonly exitCode?: number | null | undefined;
  readonly timedOut?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
  readonly durationMs?: number | undefined;
  readonly jobId?: string | undefined;
  readonly truncated?: boolean | undefined;
  readonly hasMore?: boolean | undefined;
  readonly nextOffset?: number | undefined;
  readonly scannedFiles?: number | undefined;
  readonly skippedFiles?: number | undefined;
}

export interface OwnedCodingJobSummary {
  readonly jobId: string;
  readonly commandDisplay: string;
  readonly cwdRelative: string;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled' | 'timed-out';
  readonly exitCode: number | null;
  readonly startedAt: string;
  readonly finishedAt?: string | undefined;
  readonly durationMs: number;
  readonly outputTail: string;
}

/**
 * Bounded command output buffer that preserves BOTH an opening excerpt (head)
 * AND a true rolling tail (so final diagnostics and exit summaries are never lost
 * even on 100KB+ test runs).
 */
export class BoundedRollingOutputBuffer {
  private readonly headMaxChars: number;
  private readonly tailMaxChars: number;
  private readonly stderrTailMaxChars = 4_000;
  private head = '';
  private tail = '';
  private stderrTail = '';
  private totalCharsCount = 0;
  private omittedCharsCount = 0;

  constructor(headMaxChars = 4_000, tailMaxChars = 28_000) {
    this.headMaxChars = Math.max(0, headMaxChars);
    this.tailMaxChars = Math.max(1, tailMaxChars);
  }

  get totalChars(): number {
    return this.totalCharsCount;
  }

  get omittedChars(): number {
    return this.omittedCharsCount;
  }

  get truncated(): boolean {
    return this.omittedCharsCount > 0;
  }

  append(text: string): void {
    if (text.length === 0) return;
    this.totalCharsCount += text.length;
    let remaining = text;
    if (this.head.length < this.headMaxChars) {
      const take = Math.min(remaining.length, this.headMaxChars - this.head.length);
      this.head += remaining.slice(0, take);
      remaining = remaining.slice(take);
    }
    if (remaining.length === 0) return;

    if (this.tail.length + remaining.length <= this.tailMaxChars) {
      this.tail += remaining;
      return;
    }

    const overflow = this.tail.length + remaining.length - this.tailMaxChars;
    this.omittedCharsCount += overflow;
    if (remaining.length >= this.tailMaxChars) {
      this.tail = remaining.slice(-this.tailMaxChars);
    } else {
      this.tail = this.tail.slice(overflow) + remaining;
    }
  }

  appendStderr(text: string): void {
    if (text.length === 0) return;
    this.append(text);
    const combined = this.stderrTail + text;
    this.stderrTail =
      combined.length > this.stderrTailMaxChars
        ? combined.slice(-this.stderrTailMaxChars)
        : combined;
  }

  private getMissingStderrTail(): string {
    if (this.omittedCharsCount === 0) return '';
    const trimmed = this.stderrTail.trim();
    if (trimmed.length === 0) return '';
    if (this.head.includes(trimmed) || this.tail.includes(trimmed)) return '';
    return trimmed;
  }

  format(): string {
    if (this.omittedCharsCount === 0) {
      return this.head + this.tail;
    }
    const separator = `\n[... ${this.omittedCharsCount} chars omitted ...]\n`;
    const missingStderr = this.getMissingStderrTail();
    const stderrSection = missingStderr.length > 0 ? `\n[stderr tail]\n${missingStderr}` : '';
    if (this.head.length === 0) {
      return `${separator.trimStart()}${this.tail}${stderrSection}`;
    }
    return `${this.head}${separator}${this.tail}${stderrSection}`;
  }

  getTail(maxChars: number): string {
    const limit = Math.max(0, maxChars);
    if (limit === 0) return '';
    if (this.omittedCharsCount === 0) {
      const combined = this.head + this.tail;
      return combined.slice(-limit);
    }
    return this.tail.slice(-limit);
  }

  getTailLines(maxLines: number): { readonly text: string; readonly linesShown: number } {
    const n = Math.max(1, maxLines);
    const baseSource = this.omittedCharsCount === 0 ? this.head + this.tail : this.tail;
    const missingStderr = this.getMissingStderrTail();
    const source =
      missingStderr.length > 0
        ? `${baseSource}${baseSource.length > 0 ? '\n' : ''}[stderr tail]\n${missingStderr}`
        : baseSource;
    if (source.length === 0) {
      return { text: '', linesShown: 0 };
    }
    const split = source.split(/\r?\n/);
    const sliced = split.slice(-n);
    return { text: sliced.join('\n'), linesShown: sliced.length };
  }
}

interface OwnedJobInternal {
  readonly jobId: string;
  readonly commandDisplay: string;
  readonly cwdRelative: string;
  readonly startedAtMs: number;
  readonly startedAt: string;
  finishedAt?: string | undefined;
  status: OwnedCodingJobSummary['status'];
  exitCode: number | null;
  readonly output: BoundedRollingOutputBuffer;
  child?: ChildProcess | undefined;
  cancel: () => void;
}

const MAX_READ_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 8 * 1024 * 1024;
const MAX_READ_OUTPUT_CHARS = 28_000;
const MAX_WALK_FILES = 20_000;
const WALK_YIELD_INTERVAL = 32;
const MAX_OUTPUT_CHARS = 32_000;
const COMMAND_HEAD_EXCERPT_CHARS = 4_000;
const COMMAND_TAIL_ROLLING_CHARS = 28_000;
const MAX_COMMAND_TIMEOUT_MS = 120_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/**
 * Module-level per-canonical-workspace-root async mutex registry so distinct
 * `WorkspaceToolExecutor` instances (e.g., from separate conversations) targeting
 * the same folder serialize mutations safely while distinct folders run concurrently.
 */
const sharedWorkspaceMutationTails = new Map<string, Promise<void>>();

function createToolAbortError(): Error {
  const err = new Error('Coding tool action was cancelled.');
  err.name = 'AbortError';
  return err;
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || (error as NodeJS.ErrnoException).code === 'ABORT_ERR';
}

function cancelledResult(kind: CodingActionKind, summary?: string): CodingToolResult {
  const msg = summary ?? `Cancelled ${kind}.`;
  return {
    ok: false,
    kind,
    code: 'CANCELLED',
    cancelled: true,
    summary: msg,
    output: msg,
  };
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolveYield) => {
    setImmediate(resolveYield);
  });
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function execGitAsync(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolveOut, rejectOut) => {
    if (signal?.aborted) {
      rejectOut(createToolAbortError());
      return;
    }
    execFile(
      'git',
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        ...(signal !== undefined ? { signal } : {}),
      },
      (error, stdout) => {
        if (error) {
          rejectOut(error);
          return;
        }
        resolveOut(typeof stdout === 'string' ? stdout : String(stdout));
      },
    );
  });
}

async function waitForPromiseOrAbort(
  promise: Promise<void>,
  signal?: AbortSignal,
): Promise<'ready' | 'aborted'> {
  if (signal?.aborted) return 'aborted';
  if (signal === undefined) {
    await promise;
    return 'ready';
  }
  return new Promise<'ready' | 'aborted'>((resolveWait) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolveWait('aborted');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.finally(() => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolveWait(signal.aborted ? 'aborted' : 'ready');
    });
  });
}

const SAFE_TEST_BINARIES: ReadonlySet<string> = new Set([
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'vitest',
  'jest',
  'tsc',
  'eslint',
  'prettier',
  'python',
  'python3',
  'pytest',
  'cargo',
  'go',
  'git',
]);

const DESTRUCTIVE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'push',
  'reset',
  'clean',
  'rebase',
  'merge',
  'checkout',
  'switch',
  'branch',
  'rm',
  'filter-branch',
  'gc',
]);

const DESTRUCTIVE_BINARIES: ReadonlySet<string> = new Set([
  'rm',
  'rmdir',
  'del',
  'erase',
  'rd',
  'format',
  'shutdown',
  'reboot',
  'diskpart',
  'reg',
  'curl',
  'wget',
  'ssh',
  'scp',
  'powershell',
  'pwsh',
  'cmd',
  'bash',
  'sh',
  'zsh',
]);

const SHELL_META_RE = /[|&;<>`$()]/;

const SENSITIVE_ENV_KEY_RE =
  /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|PRIVATE|DATABASE_URL)/i;

function sanitizeCommandEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_KEY_RE.test(k)) continue;
    if (k.toUpperCase().startsWith('TELEGRAM_')) continue;
    out[k] = v;
  }
  out['CI'] = '1';
  out['NO_COLOR'] = '1';
  return out;
}

/**
 * Parses a command specification safely into `{ bin, args }` WITHOUT invoking a raw shell.
 * Rejects shell chaining / piping / subshell metacharacters for Telegram safety.
 */
export function parseSafeCommandSpec(
  command: string,
  explicitArgs?: readonly string[],
):
  | {
      readonly ok: true;
      readonly bin: string;
      readonly args: readonly string[];
      readonly display: string;
    }
  | { readonly ok: false; readonly message: string } {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: 'Command cannot be empty.' };
  }
  if (explicitArgs !== undefined) {
    if (!Array.isArray(explicitArgs) || !explicitArgs.every((a) => typeof a === 'string')) {
      return {
        ok: false,
        message: 'Command args must be an array of strings.',
      };
    }
    if (SHELL_META_RE.test(trimmed)) {
      return { ok: false, message: 'Shell metacharacters are not allowed in command binary.' };
    }
    const cleanArgs = explicitArgs.map((a) => String(a));
    return {
      ok: true,
      bin: trimmed,
      args: cleanArgs,
      display: [trimmed, ...cleanArgs].join(' '),
    };
  }

  if (SHELL_META_RE.test(trimmed)) {
    return {
      ok: false,
      message:
        'Shell pipes, redirects, and chaining are not allowed; pass a single command with args.',
    };
  }
  // Simple quote-aware tokenizer (single/double quotes, no shell expansion).
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (quote !== null) {
    return { ok: false, message: 'Unterminated quote in command.' };
  }
  if (cur.length > 0) tokens.push(cur);
  if (tokens.length === 0) {
    return { ok: false, message: 'Command cannot be empty.' };
  }
  return {
    ok: true,
    bin: tokens[0]!,
    args: tokens.slice(1),
    display: tokens.join(' '),
  };
}

/**
 * Classifies a coding action so approval boundaries stay crystal clear:
 * - Read-only actions never need approval.
 * - Workspace writes & allowlisted verification commands (`node --test`, `npm test`, `vitest`, etc.)
 *   are NEVER silently auto-approved by timeline `/approve auto`.
 * - Destructive or unrecognized shell commands ALWAYS require explicit one-time approval.
 */
export function classifyCodingAction(action: CodingActionRequest): {
  readonly risk: CodingActionRisk;
  readonly destructive: boolean;
  readonly reason: string;
} {
  switch (action.kind) {
    case 'list_files':
    case 'search_text':
    case 'read_file':
    case 'diff':
    case 'git_status':
    case 'job_status':
    case 'job_tail':
    case 'update_tasks':
      return { risk: 'read-only', destructive: false, reason: 'Read-only workspace inspection.' };
    case 'job_stop':
      return { risk: 'read-only', destructive: false, reason: 'Stops owned background job.' };
    case 'patch_file':
    case 'patch_files':
    case 'write_file':
      return {
        risk: 'workspace-write',
        destructive: false,
        reason: 'Modifies file(s) inside the authorized workspace (checkpointed before write).',
      };
    case 'run_command': {
      const spec = parseSafeCommandSpec(action.command ?? '', action.args);
      if (!spec.ok) {
        return { risk: 'destructive', destructive: true, reason: spec.message };
      }
      const binBase = spec.bin.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
      if (DESTRUCTIVE_BINARIES.has(binBase)) {
        return {
          risk: 'destructive',
          destructive: true,
          reason: `Command "${spec.bin}" is restricted and requires explicit approval.`,
        };
      }
      if (binBase === 'git') {
        const sub = (spec.args[0] ?? '').toLowerCase();
        if (sub.length === 0 || DESTRUCTIVE_GIT_SUBCOMMANDS.has(sub)) {
          return {
            risk: 'destructive',
            destructive: true,
            reason: `Git subcommand "${sub || '(none)'}" may modify repository state.`,
          };
        }
        return {
          risk: 'safe-command',
          destructive: false,
          reason: `Read-only git command: git ${sub}`,
        };
      }
      if (SAFE_TEST_BINARIES.has(binBase)) {
        // Check for obvious eval / destructive flags even on safe binaries.
        const joinedArgs = spec.args.join(' ').toLowerCase();
        if (
          /\b(?:rm|unlink|rmdir|publish|deploy|push|reset)\b/.test(joinedArgs) ||
          (binBase === 'node' &&
            spec.args.some((a) => a === '-e' || a === '--eval' || a === '-p' || a === '--print')) ||
          ((binBase === 'python' || binBase === 'python3') && spec.args.some((a) => a === '-c'))
        ) {
          return {
            risk: 'destructive',
            destructive: true,
            reason: 'Command arguments may perform destructive or arbitrary execution.',
          };
        }
        return {
          risk: 'safe-command',
          destructive: false,
          reason: `Runs project command inside workspace: ${spec.display}`,
        };
      }
      return {
        risk: 'destructive',
        destructive: true,
        reason: `Unrecognized command "${spec.bin}" requires explicit one-time approval.`,
      };
    }
  }
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__DOUBLE_STAR__/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

interface AsyncWalkResult {
  readonly files: string[];
  readonly truncated: boolean;
  readonly skippedUnreadableDirs: number;
}

async function walkWorkspaceFilesAsync(
  workspaceRoot: string,
  subDirAbs: string,
  options: {
    readonly maxFiles: number;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<AsyncWalkResult> {
  const files: string[] = [];
  let truncated = false;
  let skippedUnreadableDirs = 0;
  let opsSinceYield = 0;

  // Explicit DFS stack keeps lexicographical traversal order identical to recursive walk
  // while remaining fully async, cancellable, and periodically yielding to the event loop.
  const stack: string[] = [subDirAbs];

  while (stack.length > 0) {
    if (options.signal?.aborted) {
      throw createToolAbortError();
    }
    const currentDir = stack.pop()!;
    let entries;
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch {
      skippedUnreadableDirs += 1;
      continue;
    }

    opsSinceYield += 1;
    if (opsSinceYield >= WALK_YIELD_INTERVAL) {
      opsSinceYield = 0;
      await yieldToEventLoop();
      if (options.signal?.aborted) {
        throw createToolAbortError();
      }
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    const childDirs: string[] = [];
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const abs = join(currentDir, entry.name);
      const rel = relative(workspaceRoot, abs).replace(/\\/g, '/');
      if (isSensitiveWorkspaceFile(rel)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        childDirs.push(abs);
      } else if (entry.isFile()) {
        if (files.length >= options.maxFiles) {
          truncated = true;
          return { files, truncated, skippedUnreadableDirs };
        }
        files.push(rel);
      }
    }
    // Push subdirectories in reverse sorted order so DFS pops them in ascending alphabetical order.
    for (let i = childDirs.length - 1; i >= 0; i -= 1) {
      stack.push(childDirs[i]!);
    }
  }

  return { files, truncated, skippedUnreadableDirs };
}

/**
 * Trusted desktop-host workspace tool executor with:
 * - Cancellable async non-blocking reads, searches, and Git queries
 * - Shared per-canonical-workspace-root serialized write/command mutex
 * - Automatic pre-write checkpoints
 * - Owned background job tracking with opening excerpt + true rolling tail
 */
export class WorkspaceToolExecutor {
  private readonly checkpoints: WorkspaceCheckpointManager;
  private readonly jobs = new Map<string, OwnedJobInternal>();

  constructor(checkpoints: WorkspaceCheckpointManager) {
    this.checkpoints = checkpoints;
  }

  /**
   * Serializes mutations targeting the same canonical workspace root across ALL
   * `WorkspaceToolExecutor` instances, while allowing distinct folders to run in parallel.
   * Aborts cleanly before queuing, while queued, and immediately after acquiring the lock.
   */
  async runSerializedMutation<T>(
    workspaceRoot: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw createToolAbortError();
    }
    const rootKey = normalizeWorkspaceRootKey(workspaceRoot);
    const prev = sharedWorkspaceMutationTails.get(rootKey) ?? Promise.resolve();
    let releaseSelf!: () => void;
    const selfDone = new Promise<void>((resolveSelf) => {
      releaseSelf = resolveSelf;
    });
    // Subsequent waiters wait on BOTH `prev` AND `selfDone`, so cancelling while queued
    // never lets a later waiter overlap with the currently running mutation.
    const nextTail = prev.then(() => selfDone);
    sharedWorkspaceMutationTails.set(rootKey, nextTail);
    void nextTail.finally(() => {
      if (sharedWorkspaceMutationTails.get(rootKey) === nextTail) {
        sharedWorkspaceMutationTails.delete(rootKey);
      }
    });

    const waitStatus = await waitForPromiseOrAbort(prev, signal);
    if (waitStatus === 'aborted' || signal?.aborted) {
      releaseSelf();
      throw createToolAbortError();
    }

    try {
      return await fn();
    } finally {
      releaseSelf();
    }
  }

  listJobs(): readonly OwnedCodingJobSummary[] {
    const nowMs = Date.now();
    return Array.from(this.jobs.values()).map((j) => ({
      jobId: j.jobId,
      commandDisplay: j.commandDisplay,
      cwdRelative: j.cwdRelative,
      status: j.status,
      exitCode: j.exitCode,
      startedAt: j.startedAt,
      ...(j.finishedAt !== undefined ? { finishedAt: j.finishedAt } : {}),
      durationMs:
        j.finishedAt !== undefined
          ? new Date(j.finishedAt).getTime() - j.startedAtMs
          : nowMs - j.startedAtMs,
      outputTail: j.output.getTail(2_000),
    }));
  }

  stopJob(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'running') return false;
    job.cancel();
    return true;
  }

  stopAllRunningJobs(): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'running') {
        job.cancel();
        count += 1;
      }
    }
    return count;
  }

  /**
   * Executes one or more independent read-only actions concurrently, or one mutating action
   * serially under the shared per-canonical-root workspace mutex.
   */
  async execute(
    workspaceRoot: string,
    action: CodingActionRequest,
    signal?: AbortSignal,
  ): Promise<CodingToolResult> {
    if (signal?.aborted) {
      return cancelledResult(action.kind);
    }
    const risk = classifyCodingAction(action);
    if (risk.risk === 'read-only') {
      try {
        return await this.executeReadAction(workspaceRoot, action, signal);
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          return cancelledResult(action.kind);
        }
        const msg = error instanceof Error ? error.message : 'Read action failed.';
        return { ok: false, kind: action.kind, code: 'READ_ERROR', summary: msg, output: msg };
      }
    }
    try {
      return await this.runSerializedMutation(
        workspaceRoot,
        () => this.executeMutatingAction(workspaceRoot, action, signal),
        signal,
      );
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        return cancelledResult(action.kind);
      }
      const msg = error instanceof Error ? error.message : 'Mutating action failed.';
      return { ok: false, kind: action.kind, code: 'MUTATION_ERROR', summary: msg, output: msg };
    }
  }

  private async executeReadAction(
    workspaceRoot: string,
    action: CodingActionRequest,
    signal?: AbortSignal,
  ): Promise<CodingToolResult> {
    if (signal?.aborted) {
      return cancelledResult(action.kind);
    }
    switch (action.kind) {
      case 'list_files': {
        const sub = resolvePathInsideWorkspace(workspaceRoot, action.path ?? '.', {
          allowRoot: true,
        });
        if (!sub.ok) {
          return {
            ok: false,
            kind: 'list_files',
            code: sub.code,
            summary: sub.message,
            output: sub.message,
          };
        }
        const offset = Math.max(0, Math.floor(action.offset ?? 0));
        const max = Math.min(Math.max(1, Math.floor(action.maxResults ?? 200)), 1_000);
        const matcher = action.glob ? globToRegExp(action.glob) : undefined;
        // Without a glob, we only need offset + max + 1 entries to know whether more files exist.
        const walkLimit = matcher ? MAX_WALK_FILES : Math.min(MAX_WALK_FILES, offset + max + 1);
        const walked = await walkWorkspaceFilesAsync(workspaceRoot, sub.absolutePath, {
          maxFiles: walkLimit,
          signal,
        });
        const filtered = matcher ? walked.files.filter((f) => matcher.test(f)) : walked.files;
        const sliced = filtered.slice(offset, offset + max);
        const hitSafetyCap = walked.truncated && walked.files.length >= MAX_WALK_FILES;
        const hasMore = filtered.length > offset + sliced.length || walked.truncated;
        const truncated = hasMore || hitSafetyCap;
        const nextOffset = hasMore ? offset + sliced.length : undefined;

        const notes: string[] = [];
        if (hasMore && nextOffset !== undefined) {
          notes.push(
            `Truncated: showing ${sliced.length} file(s) from offset ${offset}; more files exist. Re-run list_files with offset=${nextOffset} to continue.`,
          );
        }
        if (hitSafetyCap) {
          notes.push(
            `Reached workspace traversal safety cap (${MAX_WALK_FILES} files). Narrow path or glob.`,
          );
        }
        if (walked.skippedUnreadableDirs > 0) {
          notes.push(`Skipped ${walked.skippedUnreadableDirs} unreadable directory(ies).`);
        }

        const body = sliced.length > 0 ? sliced.join('\n') : '(no matching files)';
        const output = scrubWorkspaceOutput(
          notes.length > 0 ? `${body}\n\n[${notes.join(' ')}]` : body,
          workspaceRoot,
        );
        const summaryParts: string[] = [`Listed ${sliced.length} file(s)`];
        if (truncated) {
          summaryParts.push(
            nextOffset !== undefined
              ? `truncated; use offset=${nextOffset} for more`
              : `truncated at ${MAX_WALK_FILES}-file cap`,
          );
        }
        if (walked.skippedUnreadableDirs > 0) {
          summaryParts.push(`skipped ${walked.skippedUnreadableDirs} unreadable dir(s)`);
        }

        return {
          ok: true,
          kind: 'list_files',
          summary:
            summaryParts.length > 1
              ? `${summaryParts[0]} (${summaryParts.slice(1).join('; ')})`
              : summaryParts[0]!,
          output,
          truncated,
          hasMore,
          ...(nextOffset !== undefined ? { nextOffset } : {}),
          scannedFiles: walked.files.length,
          skippedFiles: walked.skippedUnreadableDirs,
        };
      }

      case 'search_text': {
        const query = (action.query ?? '').trim();
        if (query.length === 0) {
          return {
            ok: false,
            kind: 'search_text',
            code: 'EMPTY_QUERY',
            summary: 'Empty search query.',
            output: 'Empty search query.',
          };
        }
        const sub = resolvePathInsideWorkspace(workspaceRoot, action.path ?? '.', {
          allowRoot: true,
        });
        if (!sub.ok) {
          return {
            ok: false,
            kind: 'search_text',
            code: sub.code,
            summary: sub.message,
            output: sub.message,
          };
        }
        let matcher: RegExp;
        try {
          matcher = action.regex
            ? new RegExp(query, 'i')
            : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        } catch {
          return {
            ok: false,
            kind: 'search_text',
            code: 'BAD_REGEX',
            summary: 'Invalid regex.',
            output: 'Invalid regex.',
          };
        }
        const offset = Math.max(0, Math.floor(action.offset ?? 0));
        const maxMatches = Math.min(Math.max(1, Math.floor(action.maxResults ?? 60)), 500);
        const globMatcher = action.glob ? globToRegExp(action.glob) : undefined;
        const walked = await walkWorkspaceFilesAsync(workspaceRoot, sub.absolutePath, {
          maxFiles: MAX_WALK_FILES,
          signal,
        });
        const candidates = globMatcher
          ? walked.files.filter((f) => globMatcher.test(f))
          : walked.files;

        const hits: string[] = [];
        let totalMatchedSeen = 0;
        let hasMoreMatches = false;
        let scannedFiles = 0;
        let skippedBinary = 0;
        let skippedOversized = 0;
        let skippedUnreadable = 0;
        let opsSinceYield = 0;

        for (const rel of candidates) {
          if (signal?.aborted) {
            return cancelledResult('search_text');
          }
          opsSinceYield += 1;
          if (opsSinceYield >= WALK_YIELD_INTERVAL) {
            opsSinceYield = 0;
            await yieldToEventLoop();
            if (signal?.aborted) {
              return cancelledResult('search_text');
            }
          }

          const abs = join(workspaceRoot, rel);
          try {
            const st = await fsp.stat(abs);
            if (!st.isFile()) continue;
            if (st.size > MAX_SEARCH_FILE_BYTES) {
              skippedOversized += 1;
              continue;
            }
            const buf = await fsp.readFile(abs, signal ? { signal } : undefined);
            if (buf.includes(0)) {
              skippedBinary += 1;
              continue;
            }
            scannedFiles += 1;
            const raw = buf.toString('utf8');
            const lines = raw.split(/\r?\n/);
            for (let i = 0; i < lines.length; i += 1) {
              if (matcher.test(lines[i]!)) {
                if (totalMatchedSeen < offset) {
                  totalMatchedSeen += 1;
                  continue;
                }
                if (hits.length < maxMatches) {
                  hits.push(`${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 180)}`);
                  totalMatchedSeen += 1;
                } else {
                  hasMoreMatches = true;
                  break;
                }
              }
            }
            if (hasMoreMatches) break;
          } catch (error) {
            if (signal?.aborted || isAbortError(error)) {
              return cancelledResult('search_text');
            }
            skippedUnreadable += 1;
          }
        }

        const skippedFiles =
          skippedBinary + skippedOversized + skippedUnreadable + walked.skippedUnreadableDirs;
        const truncated = hasMoreMatches || walked.truncated;
        const hasMore = hasMoreMatches;
        const nextOffset = hasMoreMatches ? offset + hits.length : undefined;

        const notes: string[] = [];
        if (hasMoreMatches && nextOffset !== undefined) {
          notes.push(
            `Truncated at maxResults=${maxMatches} (offset ${offset}); more matches exist. Re-run search_text with offset=${nextOffset} to continue.`,
          );
        }
        if (walked.truncated) {
          notes.push(
            `Incomplete search: workspace traversal hit safety cap (${MAX_WALK_FILES} files). Narrow path or glob.`,
          );
        }
        if (skippedFiles > 0) {
          const skipDetail: string[] = [];
          if (skippedBinary > 0) skipDetail.push(`${skippedBinary} binary`);
          if (skippedOversized > 0)
            skipDetail.push(
              `${skippedOversized} oversized >${Math.round(MAX_SEARCH_FILE_BYTES / (1024 * 1024))}MB`,
            );
          if (skippedUnreadable > 0) skipDetail.push(`${skippedUnreadable} unreadable`);
          if (walked.skippedUnreadableDirs > 0)
            skipDetail.push(`${walked.skippedUnreadableDirs} unreadable dir(s)`);
          notes.push(`Skipped ${skippedFiles} item(s) (${skipDetail.join(', ')}).`);
        }

        const rawBody = hits.length > 0 ? hits.join('\n') : '(no matches)';
        const output = scrubWorkspaceOutput(
          notes.length > 0 ? `${rawBody}\n\n[${notes.join(' ')}]` : rawBody,
          workspaceRoot,
        );

        const summaryParts: string[] = [
          `Found ${hits.length} match(es) for "${query.slice(0, 40)}" across ${scannedFiles} file(s)`,
        ];
        if (hasMoreMatches && nextOffset !== undefined) {
          summaryParts.push(`truncated; use offset=${nextOffset} for more`);
        } else if (walked.truncated) {
          summaryParts.push(`incomplete: hit ${MAX_WALK_FILES}-file cap`);
        }
        if (skippedFiles > 0) {
          summaryParts.push(`skipped ${skippedFiles} file(s)`);
        }

        return {
          ok: true,
          kind: 'search_text',
          summary:
            summaryParts.length > 1
              ? `${summaryParts[0]} (${summaryParts.slice(1).join('; ')})`
              : summaryParts[0]!,
          output,
          truncated,
          hasMore,
          ...(nextOffset !== undefined ? { nextOffset } : {}),
          scannedFiles,
          skippedFiles,
        };
      }

      case 'read_file': {
        const resolved = resolvePathInsideWorkspace(workspaceRoot, action.path ?? '');
        if (!resolved.ok) {
          return {
            ok: false,
            kind: 'read_file',
            code: resolved.code,
            summary: resolved.message,
            output: resolved.message,
          };
        }
        try {
          const st = await fsp.stat(resolved.absolutePath);
          if (!st.isFile()) {
            return {
              ok: false,
              kind: 'read_file',
              code: 'NOT_FILE',
              summary: 'Target is not a file.',
              output: 'Target is not a file.',
            };
          }
          if (st.size > MAX_READ_FILE_BYTES) {
            return {
              ok: false,
              kind: 'read_file',
              code: 'TOO_LARGE',
              summary: `File exceeds ${MAX_READ_FILE_BYTES} bytes.`,
              output: `File exceeds ${MAX_READ_FILE_BYTES} bytes (${st.size} bytes); inspect with search_text or targeted tooling.`,
            };
          }
          if (signal?.aborted) {
            return cancelledResult('read_file');
          }
          const buf = await fsp.readFile(resolved.absolutePath, signal ? { signal } : undefined);
          if (buf.includes(0)) {
            return {
              ok: false,
              kind: 'read_file',
              code: 'BINARY_FILE',
              summary: `Cannot read binary file ${resolved.relativePath}.`,
              output: `BINARY_FILE: ${resolved.relativePath} contains NUL bytes and cannot be read as UTF-8 text.`,
            };
          }
          const raw = buf.toString('utf8');
          const fileHash = sha256Text(raw);
          const allLines = raw.replace(/\r\n/g, '\n').split('\n');
          const totalLines = allLines.length;
          const start = Math.max(1, Math.min(Math.floor(action.startLine ?? 1), totalLines));
          const requestedEnd =
            action.endLine !== undefined
              ? Math.max(start, Math.min(Math.floor(action.endLine), totalLines))
              : Math.min(totalLines, start + 249);

          const formattedLines: string[] = [];
          let charCount = 0;
          let actualEnd = start - 1;
          let charBudgetHit = false;
          for (let lineNo = start; lineNo <= requestedEnd; lineNo += 1) {
            let lineText = allLines[lineNo - 1] ?? '';
            const prefix = `${lineNo}: `;
            const remainingBudget = MAX_READ_OUTPUT_CHARS - charCount;
            if (
              formattedLines.length > 0 &&
              prefix.length + lineText.length + 1 > remainingBudget
            ) {
              charBudgetHit = true;
              break;
            }
            if (prefix.length + lineText.length > MAX_READ_OUTPUT_CHARS) {
              const keep = Math.max(64, MAX_READ_OUTPUT_CHARS - prefix.length - 32);
              lineText = `${lineText.slice(0, keep)} [... line truncated ...]`;
              charBudgetHit = true;
            }
            const formatted = `${prefix}${lineText}`;
            formattedLines.push(formatted);
            charCount += formatted.length + 1;
            actualEnd = lineNo;
            if (charBudgetHit) break;
          }

          if (actualEnd < start) {
            actualEnd = start;
          }

          const hasMore = actualEnd < totalLines;
          const truncated = charBudgetHit || (action.endLine === undefined && hasMore);
          const nextOffset = hasMore ? actualEnd + 1 : undefined;
          const numbered = formattedLines.join('\n');
          const footer =
            charBudgetHit && nextOffset !== undefined
              ? `\n[Truncated at char budget; continue with startLine=${nextOffset}]`
              : '';

          return {
            ok: true,
            kind: 'read_file',
            fileHash,
            truncated,
            hasMore,
            ...(nextOffset !== undefined ? { nextOffset } : {}),
            summary: `Read ${resolved.relativePath} (lines ${start}-${actualEnd} of ${totalLines}, hash ${fileHash.slice(0, 10)}${charBudgetHit ? ', char-capped' : ''})`,
            output: `file: ${resolved.relativePath}\nhash: ${fileHash}\nlines: ${start}-${actualEnd}/${totalLines}\n---\n${scrubWorkspaceOutput(numbered, workspaceRoot)}${footer}`,
          };
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) {
            return cancelledResult('read_file');
          }
          const msg = error instanceof Error ? error.message : 'Unable to read file.';
          return { ok: false, kind: 'read_file', code: 'READ_ERROR', summary: msg, output: msg };
        }
      }

      case 'diff': {
        const isGit = await pathExistsAsync(join(workspaceRoot, '.git'));
        let diffText = '';
        if (isGit) {
          try {
            const args = ['diff'];
            if (action.path) {
              const target = resolvePathInsideWorkspace(workspaceRoot, action.path, {
                allowMissing: true,
              });
              if (target.ok) args.push('--', target.relativePath);
            }
            diffText = (await execGitAsync(workspaceRoot, args, 5_000, signal)).trim();
          } catch (error) {
            if (signal?.aborted || isAbortError(error)) {
              return cancelledResult('diff');
            }
            diffText = '';
          }
        }
        if (diffText.length === 0) {
          diffText = this.checkpoints.buildCombinedDiff(workspaceRoot);
        }
        const diffTruncated = diffText.length > MAX_OUTPUT_CHARS;
        const scrubbed = scrubWorkspaceOutput(diffText.slice(0, MAX_OUTPUT_CHARS), workspaceRoot);
        return {
          ok: true,
          kind: 'diff',
          diff: scrubbed,
          truncated: diffTruncated,
          summary: scrubbed.length > 0 ? 'Retrieved workspace diff' : 'No uncommitted changes',
          output: scrubbed.length > 0 ? scrubbed : '(no changes)',
        };
      }

      case 'git_status': {
        const isGit = await pathExistsAsync(join(workspaceRoot, '.git'));
        if (isGit) {
          try {
            const out = (
              await execGitAsync(workspaceRoot, ['status', '--short'], 4_000, signal)
            ).trim();
            return {
              ok: true,
              kind: 'git_status',
              summary: out.length > 0 ? 'Working tree has changes' : 'Working tree clean',
              output: out.length > 0 ? scrubWorkspaceOutput(out, workspaceRoot) : '(clean)',
            };
          } catch (error) {
            if (signal?.aborted || isAbortError(error)) {
              return cancelledResult('git_status');
            }
            // Fall through to checkpoint summary.
          }
        }
        const touched = Array.from(
          new Set(
            this.checkpoints
              .listCheckpoints(workspaceRoot)
              .flatMap((c) => c.files.map((f) => `M ${f.relativePath}`)),
          ),
        );
        return {
          ok: true,
          kind: 'git_status',
          summary: touched.length > 0 ? `${touched.length} modified file(s)` : 'No tracked changes',
          output: touched.length > 0 ? touched.join('\n') : '(clean)',
        };
      }

      case 'job_status': {
        const list = this.listJobs();
        const filtered = action.jobId ? list.filter((j) => j.jobId === action.jobId) : list;
        const lines = filtered.map(
          (j) =>
            `${j.jobId} · ${j.status} · exit=${j.exitCode ?? 'running'} · ${Math.round(j.durationMs / 100) / 10}s · ${j.commandDisplay}`,
        );
        return {
          ok: true,
          kind: 'job_status',
          summary: `${filtered.length} job(s)`,
          output: lines.length > 0 ? lines.join('\n') : '(no jobs)',
        };
      }

      case 'job_tail': {
        const job = action.jobId ? this.jobs.get(action.jobId) : undefined;
        if (!job) {
          return {
            ok: false,
            kind: 'job_tail',
            code: 'NOT_FOUND',
            summary: 'Job not found.',
            output: 'Job not found.',
          };
        }
        const n = Math.min(Math.max(1, action.lines ?? 40), 200);
        const { text: tailLines, linesShown } = job.output.getTailLines(n);
        const prefix =
          job.output.omittedChars > 0
            ? `[... ${job.output.omittedChars} earlier chars omitted; showing last ${linesShown} line(s) ...]\n`
            : '';
        const exitPart = job.exitCode !== null ? `, exit=${job.exitCode}` : '';
        return {
          ok: true,
          kind: 'job_tail',
          jobId: job.jobId,
          exitCode: job.exitCode,
          truncated: job.output.truncated,
          summary: `Tail of ${job.jobId} (${job.status}${exitPart})`,
          output: scrubWorkspaceOutput(
            tailLines.length > 0 ? `${prefix}${tailLines}` : '(no output yet)',
            workspaceRoot,
          ),
        };
      }

      case 'job_stop': {
        if (!action.jobId) {
          return {
            ok: false,
            kind: 'job_stop',
            code: 'MISSING_JOB',
            summary: 'Missing jobId.',
            output: 'Missing jobId.',
          };
        }
        const stopped = this.stopJob(action.jobId);
        return {
          ok: stopped,
          kind: 'job_stop',
          jobId: action.jobId,
          summary: stopped ? `Stopped job ${action.jobId}` : `Job ${action.jobId} is not running`,
          output: stopped ? `Stopped job ${action.jobId}.` : `Job ${action.jobId} is not running.`,
        };
      }

      case 'update_tasks': {
        return {
          ok: true,
          kind: 'update_tasks',
          summary: `Updated task checklist (${action.tasks?.length ?? 0} item(s))`,
          output:
            (action.tasks ?? []).map((t) => `[${t.status}] ${t.title}`).join('\n') || '(empty)',
        };
      }

      default:
        return {
          ok: false,
          kind: action.kind,
          code: 'UNSUPPORTED',
          summary: 'Unsupported read action.',
          output: 'Unsupported read action.',
        };
    }
  }

  private async executeMutatingAction(
    workspaceRoot: string,
    action: CodingActionRequest,
    signal?: AbortSignal,
  ): Promise<CodingToolResult> {
    if (signal?.aborted) {
      return cancelledResult(action.kind);
    }

    if (action.kind === 'patch_file' || action.kind === 'patch_files') {
      const edits: readonly PatchEditSpec[] =
        action.kind === 'patch_files'
          ? (action.edits ?? [])
          : action.path !== undefined &&
              action.oldText !== undefined &&
              action.newText !== undefined
            ? [
                {
                  path: action.path,
                  oldText: action.oldText,
                  newText: action.newText,
                  ...(action.expectedHash !== undefined
                    ? { expectedHash: action.expectedHash }
                    : {}),
                },
              ]
            : [];

      if (edits.length === 0) {
        return {
          ok: false,
          kind: action.kind,
          code: 'INVALID_PATCH',
          summary: 'Patch requires path, oldText, and newText.',
          output: 'Patch requires path, oldText, and newText.',
        };
      }

      // Stage & validate ALL edits in memory BEFORE writing any file (atomic multi-file validation!).
      const stagedByAbs = new Map<string, { rel: string; content: string }>();
      for (const edit of edits) {
        if (signal?.aborted) {
          return cancelledResult(action.kind);
        }
        const resolved = resolvePathInsideWorkspace(workspaceRoot, edit.path);
        if (!resolved.ok) {
          return {
            ok: false,
            kind: action.kind,
            code: resolved.code,
            summary: resolved.message,
            output: resolved.message,
          };
        }
        const existing = stagedByAbs.get(resolved.absolutePath);
        const currentContent =
          existing !== undefined
            ? existing.content
            : await fsp.readFile(
                resolved.absolutePath,
                signal ? { encoding: 'utf8', signal } : 'utf8',
              );

        if (edit.expectedHash !== undefined && existing === undefined) {
          const liveHash = sha256Text(currentContent);
          if (liveHash !== edit.expectedHash && !liveHash.startsWith(edit.expectedHash)) {
            return {
              ok: false,
              kind: action.kind,
              code: 'STALE_FILE',
              fileHash: liveHash,
              summary: `Stale patch for ${resolved.relativePath}; file changed (current hash ${liveHash.slice(0, 10)}). Re-read before patching.`,
              output: `STALE_FILE: ${resolved.relativePath} changed on disk (current hash ${liveHash}). Re-read the file before patching.`,
            };
          }
        }

        const firstIdx = currentContent.indexOf(edit.oldText);
        if (firstIdx === -1) {
          return {
            ok: false,
            kind: action.kind,
            code: 'STALE_FILE',
            fileHash: sha256Text(currentContent),
            summary: `Target snippet not found in ${resolved.relativePath}; re-read the file.`,
            output: `STALE_FILE: Target oldText was not found in ${resolved.relativePath}. Re-read the file before patching.`,
          };
        }
        const secondIdx = currentContent.indexOf(
          edit.oldText,
          firstIdx + Math.max(1, edit.oldText.length),
        );
        if (secondIdx !== -1) {
          return {
            ok: false,
            kind: action.kind,
            code: 'AMBIGUOUS_PATCH',
            summary: `Target snippet appears multiple times in ${resolved.relativePath}; include more surrounding context.`,
            output: `AMBIGUOUS_PATCH: oldText matched more than once in ${resolved.relativePath}. Include more surrounding lines.`,
          };
        }

        const nextContent =
          currentContent.slice(0, firstIdx) +
          edit.newText +
          currentContent.slice(firstIdx + edit.oldText.length);
        stagedByAbs.set(resolved.absolutePath, {
          rel: resolved.relativePath,
          content: nextContent,
        });
      }

      if (signal?.aborted) {
        return cancelledResult(action.kind);
      }

      const relPaths = Array.from(stagedByAbs.values()).map((v) => v.rel);
      const summary = action.summary?.trim() || `Patch ${relPaths.join(', ')}`;
      const checkpoint = this.checkpoints.beginCheckpoint(workspaceRoot, relPaths, summary);
      try {
        for (const [absPath, item] of stagedByAbs) {
          await fsp.writeFile(absPath, item.content, 'utf8');
        }
        const diff = scrubWorkspaceOutput(
          this.checkpoints.finalizeCheckpoint(checkpoint.checkpointId),
          workspaceRoot,
        );
        return {
          ok: true,
          kind: action.kind,
          checkpointId: checkpoint.checkpointId,
          changedFiles: relPaths,
          diff,
          summary: `Patched ${relPaths.join(', ')} (checkpoint ${checkpoint.checkpointId})`,
          output: diff || `Patched ${relPaths.join(', ')}.`,
        };
      } catch (error) {
        this.checkpoints.restoreCheckpoint(checkpoint.checkpointId, { allowConflicts: true });
        this.checkpoints.discardCheckpoint(checkpoint.checkpointId);
        const msg = error instanceof Error ? error.message : 'Patch write failed.';
        return { ok: false, kind: action.kind, code: 'WRITE_ERROR', summary: msg, output: msg };
      }
    }

    if (action.kind === 'write_file') {
      if (!action.path || typeof action.content !== 'string') {
        return {
          ok: false,
          kind: 'write_file',
          code: 'INVALID_WRITE',
          summary: 'write_file requires path and content.',
          output: 'write_file requires path and content.',
        };
      }
      const resolved = resolvePathInsideWorkspace(workspaceRoot, action.path, {
        allowMissing: true,
      });
      if (!resolved.ok) {
        return {
          ok: false,
          kind: 'write_file',
          code: resolved.code,
          summary: resolved.message,
          output: resolved.message,
        };
      }
      if (action.expectedHash !== undefined && (await pathExistsAsync(resolved.absolutePath))) {
        const liveContent = await fsp.readFile(
          resolved.absolutePath,
          signal ? { encoding: 'utf8', signal } : 'utf8',
        );
        const liveHash = sha256Text(liveContent);
        if (liveHash !== action.expectedHash && !liveHash.startsWith(action.expectedHash)) {
          return {
            ok: false,
            kind: 'write_file',
            code: 'STALE_FILE',
            fileHash: liveHash,
            summary: `Stale write for ${resolved.relativePath}; re-read first.`,
            output: `STALE_FILE: ${resolved.relativePath} changed on disk (hash ${liveHash}).`,
          };
        }
      }
      if (signal?.aborted) {
        return cancelledResult('write_file');
      }
      const summary = action.summary?.trim() || `Write ${resolved.relativePath}`;
      const checkpoint = this.checkpoints.beginCheckpoint(
        workspaceRoot,
        [resolved.relativePath],
        summary,
      );
      try {
        await fsp.mkdir(dirname(resolved.absolutePath), { recursive: true });
        await fsp.writeFile(resolved.absolutePath, action.content, 'utf8');
        const diff = scrubWorkspaceOutput(
          this.checkpoints.finalizeCheckpoint(checkpoint.checkpointId),
          workspaceRoot,
        );
        return {
          ok: true,
          kind: 'write_file',
          checkpointId: checkpoint.checkpointId,
          changedFiles: [resolved.relativePath],
          fileHash: sha256Text(action.content),
          diff,
          summary: `Wrote ${resolved.relativePath} (checkpoint ${checkpoint.checkpointId})`,
          output: diff || `Wrote ${resolved.relativePath}.`,
        };
      } catch (error) {
        this.checkpoints.restoreCheckpoint(checkpoint.checkpointId, { allowConflicts: true });
        this.checkpoints.discardCheckpoint(checkpoint.checkpointId);
        const msg = error instanceof Error ? error.message : 'File write failed.';
        return { ok: false, kind: 'write_file', code: 'WRITE_ERROR', summary: msg, output: msg };
      }
    }

    if (action.kind === 'run_command') {
      if (signal?.aborted) {
        return cancelledResult('run_command');
      }
      const spec = parseSafeCommandSpec(action.command ?? '', action.args);
      if (!spec.ok) {
        return {
          ok: false,
          kind: 'run_command',
          code: 'INVALID_COMMAND',
          summary: spec.message,
          output: spec.message,
        };
      }
      const cwdResolved = resolvePathInsideWorkspace(workspaceRoot, action.cwd ?? '.', {
        allowRoot: true,
      });
      if (!cwdResolved.ok) {
        return {
          ok: false,
          kind: 'run_command',
          code: cwdResolved.code,
          summary: cwdResolved.message,
          output: cwdResolved.message,
        };
      }
      const timeoutMs = Math.min(
        Math.max(1_000, action.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS),
        MAX_COMMAND_TIMEOUT_MS,
      );

      return this.spawnOwnedCommand({
        workspaceRoot,
        cwdAbs: cwdResolved.absolutePath,
        cwdRelative: cwdResolved.relativePath,
        bin: spec.bin,
        args: spec.args,
        display: spec.display,
        timeoutMs,
        signal,
      });
    }

    return {
      ok: false,
      kind: action.kind,
      code: 'UNSUPPORTED',
      summary: 'Unsupported mutating action.',
      output: 'Unsupported mutating action.',
    };
  }

  /** Computes an exact preview diff for a proposed patch/write BEFORE modifying disk. */
  async previewMutation(
    workspaceRoot: string,
    action: CodingActionRequest,
  ): Promise<{
    readonly ok: boolean;
    readonly summary: string;
    readonly affectedFiles: readonly string[];
    readonly diffPreview?: string | undefined;
    readonly commandDisplay?: string | undefined;
    readonly cwdRelative?: string | undefined;
  }> {
    if (action.kind === 'run_command') {
      const spec = parseSafeCommandSpec(action.command ?? '', action.args);
      const cwd = resolvePathInsideWorkspace(workspaceRoot, action.cwd ?? '.', { allowRoot: true });
      return {
        ok: spec.ok && cwd.ok,
        summary: spec.ok ? `Run: ${spec.display}` : spec.message,
        affectedFiles: [],
        ...(spec.ok ? { commandDisplay: spec.display } : {}),
        ...(cwd.ok ? { cwdRelative: cwd.relativePath } : {}),
      };
    }
    if (action.kind === 'write_file' && action.path && typeof action.content === 'string') {
      const resolved = resolvePathInsideWorkspace(workspaceRoot, action.path, {
        allowMissing: true,
      });
      if (!resolved.ok) {
        return { ok: false, summary: resolved.message, affectedFiles: [] };
      }
      const before = existsSync(resolved.absolutePath)
        ? await fsp.readFile(resolved.absolutePath, 'utf8')
        : undefined;
      return {
        ok: true,
        summary:
          action.summary?.trim() ||
          `${before === undefined ? 'Create' : 'Update'} ${resolved.relativePath}`,
        affectedFiles: [resolved.relativePath],
        diffPreview: scrubWorkspaceOutput(
          computeUnifiedDiff(resolved.relativePath, before, action.content),
          workspaceRoot,
        ),
      };
    }
    if (action.kind === 'patch_file' || action.kind === 'patch_files') {
      const edits: readonly PatchEditSpec[] =
        action.kind === 'patch_files'
          ? (action.edits ?? [])
          : action.path !== undefined &&
              action.oldText !== undefined &&
              action.newText !== undefined
            ? [{ path: action.path, oldText: action.oldText, newText: action.newText }]
            : [];
      const diffs: string[] = [];
      const files: string[] = [];
      for (const edit of edits) {
        const resolved = resolvePathInsideWorkspace(workspaceRoot, edit.path);
        if (!resolved.ok) {
          return { ok: false, summary: resolved.message, affectedFiles: [] };
        }
        const before = await fsp.readFile(resolved.absolutePath, 'utf8');
        const idx = before.indexOf(edit.oldText);
        if (idx === -1) {
          return {
            ok: false,
            summary: `Snippet not found in ${resolved.relativePath}`,
            affectedFiles: [resolved.relativePath],
          };
        }
        const after = before.slice(0, idx) + edit.newText + before.slice(idx + edit.oldText.length);
        files.push(resolved.relativePath);
        diffs.push(computeUnifiedDiff(resolved.relativePath, before, after));
      }
      const uniqueFiles = Array.from(new Set(files));
      return {
        ok: uniqueFiles.length > 0,
        summary: action.summary?.trim() || `Patch ${uniqueFiles.join(', ')}`,
        affectedFiles: uniqueFiles,
        diffPreview: scrubWorkspaceOutput(diffs.join('\n\n'), workspaceRoot),
      };
    }
    return { ok: true, summary: action.kind, affectedFiles: [] };
  }

  private spawnOwnedCommand(input: {
    readonly workspaceRoot: string;
    readonly cwdAbs: string;
    readonly cwdRelative: string;
    readonly bin: string;
    readonly args: readonly string[];
    readonly display: string;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal | undefined;
  }): Promise<CodingToolResult> {
    return new Promise<CodingToolResult>((resolveResult) => {
      if (input.signal?.aborted) {
        resolveResult(cancelledResult('run_command', `Cancelled: ${input.display}`));
        return;
      }

      const jobId = `job_${randomBytes(5).toString('hex')}`;
      const startedAtMs = Date.now();
      let settled = false;
      let timedOut = false;
      let cancelled = false;

      // On Windows, resolve npm/pnpm/npx .cmd shims cleanly via `.cmd` without arbitrary shell chaining.
      const useWinCmdBin =
        process.platform === 'win32' &&
        (input.bin === 'npm' ||
          input.bin === 'npx' ||
          input.bin === 'pnpm' ||
          input.bin === 'yarn');
      const spawnBin = useWinCmdBin ? `${input.bin}.cmd` : input.bin;

      let child: ChildProcess;
      try {
        child = spawn(spawnBin, [...input.args], {
          cwd: input.cwdAbs,
          env: sanitizeCommandEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Failed to start command.';
        resolveResult({
          ok: false,
          kind: 'run_command',
          code: 'SPAWN_ERROR',
          summary: `Failed to start ${input.display}: ${msg}`,
          output: scrubWorkspaceOutput(msg, input.workspaceRoot),
          exitCode: null,
          durationMs: Date.now() - startedAtMs,
          jobId,
        });
        return;
      }

      const job: OwnedJobInternal = {
        jobId,
        commandDisplay: input.display,
        cwdRelative: input.cwdRelative,
        startedAtMs,
        startedAt: new Date(startedAtMs).toISOString(),
        status: 'running',
        exitCode: null,
        output: new BoundedRollingOutputBuffer(
          COMMAND_HEAD_EXCERPT_CHARS,
          COMMAND_TAIL_ROLLING_CHARS,
        ),
        child,
        cancel: () => {
          if (settled) return;
          cancelled = true;
          stopTree(child);
        },
      };
      this.jobs.set(jobId, job);

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      child.stdout?.on('data', (chunk: Buffer) => {
        job.output.append(stdoutDecoder.write(chunk));
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        job.output.appendStderr(stderrDecoder.write(chunk));
      });

      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        stopTree(child);
      }, input.timeoutMs);

      const onAbort = (): void => {
        if (settled) return;
        cancelled = true;
        stopTree(child);
      };
      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const finish = (exitCode: number | null, errorMsg?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (input.signal) {
          input.signal.removeEventListener('abort', onAbort);
        }
        // Flush any remaining partial UTF-8 bytes from decoders.
        const flushedOut = stdoutDecoder.end();
        if (flushedOut.length > 0) job.output.append(flushedOut);
        const flushedErr = stderrDecoder.end();
        if (flushedErr.length > 0) job.output.appendStderr(flushedErr);

        const durationMs = Date.now() - startedAtMs;
        job.finishedAt = new Date().toISOString();
        job.exitCode = exitCode;
        if (errorMsg) {
          job.output.append((job.output.totalChars > 0 ? '\n' : '') + errorMsg);
        }
        job.status = cancelled
          ? 'cancelled'
          : timedOut
            ? 'timed-out'
            : exitCode === 0
              ? 'completed'
              : 'failed';
        job.child = undefined;

        const cleanOut = scrubWorkspaceOutput(job.output.format(), input.workspaceRoot);
        const ok = !cancelled && !timedOut && exitCode === 0;
        resolveResult({
          ok,
          kind: 'run_command',
          ...(cancelled ? { code: 'CANCELLED' } : timedOut ? { code: 'TIMED_OUT' } : {}),
          jobId,
          exitCode,
          timedOut,
          cancelled,
          truncated: job.output.truncated,
          durationMs,
          summary: cancelled
            ? `Cancelled: ${input.display}`
            : timedOut
              ? `Timed out (${Math.round(input.timeoutMs / 1000)}s): ${input.display}`
              : `Exit ${exitCode ?? 'null'} (${Math.round(durationMs / 100) / 10}s): ${input.display}`,
          output: cleanOut || '(no output)',
        });
      };

      let processExited = false;
      let exitedCode: number | null = null;
      let stdioClosed = false;

      child.on('error', (err) => finish(null, err.message));
      // BUG-P11-JC-07: Track process exit explicitly so a premature stdio `close` event can
      // never report job completion while the child process is still running.
      child.once('exit', (code) => {
        processExited = true;
        exitedCode = code;
        if (stdioClosed) {
          finish(code);
        }
      });
      child.once('close', (code) => {
        stdioClosed = true;
        if (processExited || child.exitCode !== null || child.signalCode !== null) {
          finish(exitedCode ?? code ?? child.exitCode);
        }
      });
    });
  }
}
