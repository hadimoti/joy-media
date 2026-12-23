/**
 * Project-authorized coding workspace boundary & compact repository context loader.
 *
 * Workspace-context patterns adapted from Hermes Agent
 * (NousResearch/hermes-agent, MIT License, rev d02acbd7034a7ee0ef091ba471968e53535ae990; see THIRD_PARTY_NOTICES.md).
 */
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  promises as fsp,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { redactDiagnosticText } from '@joy-media/provider-sdk';

export interface AuthorizedWorkspaceRecord {
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly rootPath: string;
  readonly displayName: string;
  readonly authorizedAt: string;
}

export interface WorkspaceValidationOptions {
  /** Forbidden directories (e.g., JOY install dir, app resources, process.cwd(), .joyproj store). */
  readonly forbiddenRoots?: readonly string[] | undefined;
}

export type WorkspaceValidationResult =
  | { readonly ok: true; readonly canonicalRoot: string; readonly displayName: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface CodingContextSnapshot {
  readonly displayName: string;
  readonly languageHint: string;
  readonly scripts: Readonly<Record<string, string>>;
  readonly agentsGuidance?: string | undefined;
  readonly topLevelEntries: readonly string[];
  readonly gitStatus?: string | undefined;
  readonly isGitRepo: boolean;
  readonly summaryText: string;
}

const IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.cache',
  'coverage',
]);

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^credentials(?:\.json)?$/i,
  /^secrets?(?:\.(?:json|ya?ml|toml|txt))?$/i,
  /\.sqlite3?(?:-wal|-shm)?$/i,
];

function normalizeForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Returns a canonical normalized map key for a workspace root path so distinct
 * executors targeting the same folder (even via symlinks or differing casing on Windows)
 * share the same per-root write lock.
 */
export function normalizeWorkspaceRootKey(rootPath: string): string {
  try {
    return normalizeForCompare(realpathSync(rootPath));
  } catch {
    return normalizeForCompare(rootPath);
  }
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const c = normalizeForCompare(candidate);
  const p = normalizeForCompare(parent);
  if (c === p) return true;
  const prefix = p.endsWith(sep) ? p : `${p}${sep}`;
  return c.startsWith(prefix);
}

function isFilesystemRoot(dirPath: string): boolean {
  const resolved = resolve(dirPath);
  return dirname(resolved) === resolved;
}

function looksLikeJoyProjInternal(dirPath: string): boolean {
  const normalized = dirPath.replace(/\\/g, '/').toLowerCase();
  return normalized.endsWith('.joyproj') || normalized.includes('.joyproj/');
}

/**
 * Checks whether a filename or path segment refers to a sensitive credential/secret file that
 * must never be read or exfiltrated by the coding harness.
 */
export function isSensitiveWorkspaceFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === '.git') return true;
    for (const pattern of SENSITIVE_FILE_PATTERNS) {
      if (pattern.test(seg)) return true;
    }
  }
  return false;
}

/**
 * Validates that an explicitly user-selected directory is safe to authorize as a coding workspace.
 * Never infers a root from JOY's install folder, `process.cwd()`, chat text, or `.joyproj` bundles.
 */
export function validateAuthorizedWorkspaceRoot(
  candidatePath: string,
  options: WorkspaceValidationOptions = {},
): WorkspaceValidationResult {
  const trimmed = candidatePath.trim();
  if (trimmed.length === 0) {
    return { ok: false, code: 'EMPTY_PATH', message: 'Select a valid source folder on desktop.' };
  }
  if (!isAbsolute(trimmed)) {
    return {
      ok: false,
      code: 'RELATIVE_PATH',
      message: 'Workspace root must be an explicit absolute folder chosen on desktop.',
    };
  }
  if (!existsSync(trimmed)) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      message: 'Selected workspace folder does not exist.',
    };
  }
  let canonicalRoot: string;
  try {
    const stat = statSync(trimmed);
    if (!stat.isDirectory()) {
      return {
        ok: false,
        code: 'NOT_DIRECTORY',
        message: 'Selected workspace path must be a folder.',
      };
    }
    canonicalRoot = realpathSync(trimmed);
  } catch {
    return {
      ok: false,
      code: 'UNREADABLE',
      message: 'Unable to inspect the selected workspace folder.',
    };
  }

  if (isFilesystemRoot(canonicalRoot)) {
    return {
      ok: false,
      code: 'FILESYSTEM_ROOT',
      message: 'Refused filesystem root as workspace. Select a specific project folder.',
    };
  }

  if (looksLikeJoyProjInternal(canonicalRoot)) {
    return {
      ok: false,
      code: 'INTERNAL_JOYPROJ',
      message: 'Cannot use an internal .joyproj bundle as a coding workspace.',
    };
  }

  const forbidden = options.forbiddenRoots ?? [];
  for (const rawForbidden of forbidden) {
    if (!rawForbidden || rawForbidden.trim().length === 0) continue;
    let canonicalForbidden = resolve(rawForbidden);
    try {
      if (existsSync(canonicalForbidden)) {
        canonicalForbidden = realpathSync(canonicalForbidden);
      }
    } catch {
      // Keep resolved path.
    }
    if (isSameOrInside(canonicalRoot, canonicalForbidden)) {
      return {
        ok: false,
        code: 'FORBIDDEN_ROOT',
        message: 'Refused JOY application or internal runtime folder as a coding workspace.',
      };
    }
  }

  return {
    ok: true,
    canonicalRoot,
    displayName: basename(canonicalRoot) || 'workspace',
  };
}

/**
 * Resolves a relative path strictly inside an authorized canonical workspace root.
 * Rejects `..` traversal, absolute paths outside the root, symlink escapes, and sensitive files.
 */
export function resolvePathInsideWorkspace(
  canonicalRoot: string,
  targetPath: string,
  options: { readonly allowMissing?: boolean; readonly allowRoot?: boolean } = {},
):
  | { readonly ok: true; readonly absolutePath: string; readonly relativePath: string }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  const rootReal = realpathSync(canonicalRoot);
  const raw = targetPath.trim();
  if (raw.length === 0 || raw === '.') {
    if (options.allowRoot) {
      return { ok: true, absolutePath: rootReal, relativePath: '.' };
    }
    return { ok: false, code: 'INVALID_PATH', message: 'A relative file path is required.' };
  }
  if (raw.includes('\0')) {
    return { ok: false, code: 'INVALID_PATH', message: 'Path contains invalid characters.' };
  }

  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(rootReal, raw);
  if (!isSameOrInside(candidate, rootReal)) {
    return {
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
      message: 'Path escapes the authorized workspace root.',
    };
  }

  // Verify realpath containment for existing path or nearest existing ancestor (prevents symlink escape).
  let checkPath = candidate;
  if (!existsSync(checkPath)) {
    if (!options.allowMissing) {
      return { ok: false, code: 'NOT_FOUND', message: `File not found: ${raw}` };
    }
    while (!existsSync(checkPath)) {
      const parent = dirname(checkPath);
      if (parent === checkPath) break;
      checkPath = parent;
    }
  }
  try {
    // Reject dangling or escaping symlink itself when target exists as a link.
    if (existsSync(candidate)) {
      const lstat = lstatSync(candidate);
      if (lstat.isSymbolicLink()) {
        const realTarget = realpathSync(candidate);
        if (!isSameOrInside(realTarget, rootReal)) {
          return {
            ok: false,
            code: 'SYMLINK_ESCAPE',
            message: 'Symlink points outside the authorized workspace root.',
          };
        }
      }
    }
    const ancestorReal = realpathSync(checkPath);
    if (!isSameOrInside(ancestorReal, rootReal)) {
      return {
        ok: false,
        code: 'SYMLINK_ESCAPE',
        message: 'Path traverses a symlink outside the authorized workspace root.',
      };
    }
  } catch {
    return {
      ok: false,
      code: 'INVALID_PATH',
      message: 'Unable to verify workspace containment for path.',
    };
  }

  const rel = relative(rootReal, candidate).replace(/\\/g, '/');
  if (rel.startsWith('../') || rel === '..') {
    return {
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
      message: 'Path escapes the authorized workspace root.',
    };
  }
  if (rel.length > 0 && isSensitiveWorkspaceFile(rel)) {
    return {
      ok: false,
      code: 'SENSITIVE_FILE',
      message: `Access to sensitive file "${rel}" is blocked by privacy policy.`,
    };
  }

  return {
    ok: true,
    absolutePath: candidate,
    relativePath: rel.length === 0 ? '.' : rel,
  };
}

function scrubWorkspaceOutput(text: string, canonicalRoot: string): string {
  const safeRootName = basename(canonicalRoot) || 'workspace';
  let out = text.split(canonicalRoot).join(`<workspace:${safeRootName}>`);
  const slashRoot = canonicalRoot.replace(/\\/g, '/');
  if (slashRoot !== canonicalRoot) {
    out = out.split(slashRoot).join(`<workspace:${safeRootName}>`);
  }
  return redactDiagnosticText(out);
}

function createBoundaryAbortError(): Error {
  const err = new Error('Workspace context load was aborted.');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createBoundaryAbortError();
  }
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function execGitStatusAsync(cwd: string, signal?: AbortSignal): Promise<string> {
  return new Promise<string>((resolveOut, rejectOut) => {
    if (signal?.aborted) {
      rejectOut(createBoundaryAbortError());
      return;
    }
    execFile(
      'git',
      ['status', '--short', '--untracked-files=normal'],
      {
        cwd,
        timeout: 3_000,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 256 * 1024,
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

function assembleCodingContextSnapshot(input: {
  readonly displayName: string;
  readonly topLevelEntries: readonly string[];
  readonly scripts: Readonly<Record<string, string>>;
  readonly languages: readonly string[];
  readonly agentsGuidance?: string | undefined;
  readonly gitStatus?: string | undefined;
  readonly isGitRepo: boolean;
}): CodingContextSnapshot {
  const languageHint = input.languages.length > 0 ? input.languages.join(', ') : 'General';
  const lines: string[] = [
    `Workspace: ${input.displayName} (${languageHint})`,
    `Top-level entries: ${input.topLevelEntries.join(', ') || '(empty)'}`,
  ];
  const scriptKeys = Object.keys(input.scripts);
  if (scriptKeys.length > 0) {
    lines.push(`Scripts: ${scriptKeys.map((k) => `${k}="${input.scripts[k]}"`).join(' | ')}`);
  }
  if (input.gitStatus !== undefined) {
    lines.push(`Working changes:\n${input.gitStatus}`);
  }
  if (input.agentsGuidance !== undefined) {
    lines.push(`AGENTS.md:\n${input.agentsGuidance}`);
  }

  return {
    displayName: input.displayName,
    languageHint,
    scripts: input.scripts,
    ...(input.agentsGuidance !== undefined ? { agentsGuidance: input.agentsGuidance } : {}),
    topLevelEntries: input.topLevelEntries,
    ...(input.gitStatus !== undefined ? { gitStatus: input.gitStatus } : {}),
    isGitRepo: input.isGitRepo,
    summaryText: lines.join('\n').slice(0, 3_600),
  };
}

/**
 * Loads a tight, secret-scrubbed repository summary (AGENTS.md, scripts, language, git status)
 * so the model understands the project immediately without bloating prompt tokens.
 */
export function loadCodingContextSnapshot(canonicalRoot: string): CodingContextSnapshot {
  const rootReal = realpathSync(canonicalRoot);
  const displayName = basename(rootReal) || 'workspace';

  let topLevelEntries: string[] = [];
  try {
    topLevelEntries = readdirSync(rootReal, { withFileTypes: true })
      .filter((entry) => !IGNORED_DIRS.has(entry.name) && !isSensitiveWorkspaceFile(entry.name))
      .slice(0, 40)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
  } catch {
    topLevelEntries = [];
  }

  const scripts: Record<string, string> = {};
  const languages: string[] = [];

  const pkgPath = join(rootReal, 'package.json');
  if (existsSync(pkgPath)) {
    languages.push(
      existsSync(join(rootReal, 'tsconfig.json')) ? 'TypeScript/Node.js' : 'JavaScript/Node.js',
    );
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, unknown>;
      };
      if (parsed.scripts && typeof parsed.scripts === 'object') {
        for (const [key, val] of Object.entries(parsed.scripts).slice(0, 15)) {
          if (typeof val === 'string') {
            scripts[key] = scrubWorkspaceOutput(val.slice(0, 120), rootReal);
          }
        }
      }
    } catch {
      // Ignore malformed package.json.
    }
  }
  if (
    existsSync(join(rootReal, 'pyproject.toml')) ||
    existsSync(join(rootReal, 'requirements.txt'))
  ) {
    languages.push('Python');
  }
  if (existsSync(join(rootReal, 'Cargo.toml'))) {
    languages.push('Rust');
  }
  if (existsSync(join(rootReal, 'go.mod'))) {
    languages.push('Go');
  }

  let agentsGuidance: string | undefined;
  const agentsPath = join(rootReal, 'AGENTS.md');
  if (existsSync(agentsPath)) {
    try {
      const raw = readFileSync(agentsPath, 'utf8').trim();
      if (raw.length > 0) {
        agentsGuidance = scrubWorkspaceOutput(raw.slice(0, 1_400), rootReal);
      }
    } catch {
      // Ignore unreadable AGENTS.md.
    }
  }

  const isGitRepo = existsSync(join(rootReal, '.git'));
  let gitStatus: string | undefined;
  if (isGitRepo) {
    try {
      const out = execFileSync('git', ['status', '--short', '--untracked-files=normal'], {
        cwd: rootReal,
        timeout: 3_000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }).trim();
      if (out.length > 0) {
        gitStatus = scrubWorkspaceOutput(out.slice(0, 800), rootReal);
      }
    } catch {
      // Git unavailable or not a clean repo.
    }
  }

  return assembleCodingContextSnapshot({
    displayName,
    topLevelEntries,
    scripts,
    languages,
    agentsGuidance,
    gitStatus,
    isGitRepo,
  });
}

/**
 * Non-blocking async variant of `loadCodingContextSnapshot` for the Electron main thread.
 * Uses `fs.promises` and async `execFile('git', ...)` with optional `AbortSignal` support.
 */
export async function loadCodingContextSnapshotAsync(
  canonicalRoot: string,
  signal?: AbortSignal,
): Promise<CodingContextSnapshot> {
  throwIfAborted(signal);
  const rootReal = await fsp.realpath(canonicalRoot);
  throwIfAborted(signal);
  const displayName = basename(rootReal) || 'workspace';

  const pkgPath = join(rootReal, 'package.json');
  const agentsPath = join(rootReal, 'AGENTS.md');

  const [
    topLevelEntries,
    hasPkg,
    hasTsConfig,
    hasPyproject,
    hasRequirements,
    hasCargo,
    hasGoMod,
    hasAgents,
    isGitRepo,
  ] = await Promise.all([
    fsp
      .readdir(rootReal, { withFileTypes: true })
      .then((entries) =>
        entries
          .filter((entry) => !IGNORED_DIRS.has(entry.name) && !isSensitiveWorkspaceFile(entry.name))
          .slice(0, 40)
          .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)),
      )
      .catch(() => [] as string[]),
    pathExistsAsync(pkgPath),
    pathExistsAsync(join(rootReal, 'tsconfig.json')),
    pathExistsAsync(join(rootReal, 'pyproject.toml')),
    pathExistsAsync(join(rootReal, 'requirements.txt')),
    pathExistsAsync(join(rootReal, 'Cargo.toml')),
    pathExistsAsync(join(rootReal, 'go.mod')),
    pathExistsAsync(agentsPath),
    pathExistsAsync(join(rootReal, '.git')),
  ]);

  throwIfAborted(signal);

  const scripts: Record<string, string> = {};
  const languages: string[] = [];
  if (hasPkg) {
    languages.push(hasTsConfig ? 'TypeScript/Node.js' : 'JavaScript/Node.js');
  }
  if (hasPyproject || hasRequirements) {
    languages.push('Python');
  }
  if (hasCargo) {
    languages.push('Rust');
  }
  if (hasGoMod) {
    languages.push('Go');
  }

  const readOpts =
    signal !== undefined ? { encoding: 'utf8' as const, signal } : { encoding: 'utf8' as const };

  const [pkgRaw, agentsRaw, gitStatusRaw] = await Promise.all([
    hasPkg
      ? fsp.readFile(pkgPath, readOpts).catch((err: unknown) => {
          if (signal?.aborted) throw createBoundaryAbortError();
          void err;
          return undefined;
        })
      : Promise.resolve(undefined),
    hasAgents
      ? fsp.readFile(agentsPath, readOpts).catch((err: unknown) => {
          if (signal?.aborted) throw createBoundaryAbortError();
          void err;
          return undefined;
        })
      : Promise.resolve(undefined),
    isGitRepo
      ? execGitStatusAsync(rootReal, signal).catch((err: unknown) => {
          if (signal?.aborted) throw createBoundaryAbortError();
          void err;
          return undefined;
        })
      : Promise.resolve(undefined),
  ]);

  throwIfAborted(signal);

  if (typeof pkgRaw === 'string') {
    try {
      const parsed = JSON.parse(pkgRaw) as { scripts?: Record<string, unknown> };
      if (parsed.scripts && typeof parsed.scripts === 'object') {
        for (const [key, val] of Object.entries(parsed.scripts).slice(0, 15)) {
          if (typeof val === 'string') {
            scripts[key] = scrubWorkspaceOutput(val.slice(0, 120), rootReal);
          }
        }
      }
    } catch {
      // Ignore malformed package.json.
    }
  }

  let agentsGuidance: string | undefined;
  if (typeof agentsRaw === 'string') {
    const trimmed = agentsRaw.trim();
    if (trimmed.length > 0) {
      agentsGuidance = scrubWorkspaceOutput(trimmed.slice(0, 1_400), rootReal);
    }
  }

  let gitStatus: string | undefined;
  if (typeof gitStatusRaw === 'string') {
    const trimmed = gitStatusRaw.trim();
    if (trimmed.length > 0) {
      gitStatus = scrubWorkspaceOutput(trimmed.slice(0, 800), rootReal);
    }
  }

  return assembleCodingContextSnapshot({
    displayName,
    topLevelEntries,
    scripts,
    languages,
    agentsGuidance,
    gitStatus,
    isGitRepo,
  });
}

/**
 * Persists explicitly authorized workspace roots per `(profileId, catalogProjectId, timelineProjectId)`
 * inside the desktop profile directory (never inside `.joyproj` or JOY's install folder).
 */
export class AuthorizedWorkspaceRegistry {
  private readonly storePath: string | undefined;
  private readonly records = new Map<string, AuthorizedWorkspaceRecord>();
  private readonly forbiddenRoots: readonly string[];

  constructor(
    options: {
      readonly storeFilePath?: string | undefined;
      readonly forbiddenRoots?: readonly string[] | undefined;
    } = {},
  ) {
    this.storePath = options.storeFilePath;
    this.forbiddenRoots = options.forbiddenRoots ?? [];
    this.loadFromDisk();
  }

  private keyFor(profileId: string, catalogProjectId: string, timelineProjectId: string): string {
    return `${profileId}::${catalogProjectId}::${timelineProjectId}`;
  }

  private loadFromDisk(): void {
    if (!this.storePath || !existsSync(this.storePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (
          typeof item === 'object' &&
          item !== null &&
          typeof (item as Record<string, unknown>)['profileId'] === 'string' &&
          typeof (item as Record<string, unknown>)['catalogProjectId'] === 'string' &&
          typeof (item as Record<string, unknown>)['timelineProjectId'] === 'string' &&
          typeof (item as Record<string, unknown>)['rootPath'] === 'string'
        ) {
          const rec = item as AuthorizedWorkspaceRecord;
          const valid = validateAuthorizedWorkspaceRoot(rec.rootPath, {
            forbiddenRoots: this.forbiddenRoots,
          });
          if (valid.ok) {
            this.records.set(
              this.keyFor(rec.profileId, rec.catalogProjectId, rec.timelineProjectId),
              {
                ...rec,
                rootPath: valid.canonicalRoot,
                displayName: valid.displayName,
              },
            );
          }
        }
      }
    } catch {
      // Ignore corrupt workspace cache file.
    }
  }

  private saveToDisk(): void {
    if (!this.storePath) return;
    try {
      mkdirSync(dirname(this.storePath), { recursive: true });
      writeFileSync(
        this.storePath,
        JSON.stringify(Array.from(this.records.values()), null, 2),
        'utf8',
      );
    } catch {
      // Best-effort persistence.
    }
  }

  setWorkspace(input: {
    readonly profileId: string;
    readonly catalogProjectId: string;
    readonly timelineProjectId: string;
    readonly rootPath: string;
  }):
    | { readonly ok: true; readonly record: AuthorizedWorkspaceRecord }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const valid = validateAuthorizedWorkspaceRoot(input.rootPath, {
      forbiddenRoots: this.forbiddenRoots,
    });
    if (!valid.ok) return valid;

    const record: AuthorizedWorkspaceRecord = {
      profileId: input.profileId,
      catalogProjectId: input.catalogProjectId,
      timelineProjectId: input.timelineProjectId,
      rootPath: valid.canonicalRoot,
      displayName: valid.displayName,
      authorizedAt: new Date().toISOString(),
    };
    this.records.set(
      this.keyFor(input.profileId, input.catalogProjectId, input.timelineProjectId),
      record,
    );
    this.saveToDisk();
    return { ok: true, record };
  }

  getWorkspace(
    profileId: string,
    catalogProjectId: string,
    timelineProjectId: string,
  ): AuthorizedWorkspaceRecord | undefined {
    const rec = this.records.get(this.keyFor(profileId, catalogProjectId, timelineProjectId));
    if (!rec) return undefined;
    const valid = validateAuthorizedWorkspaceRoot(rec.rootPath, {
      forbiddenRoots: this.forbiddenRoots,
    });
    if (!valid.ok) {
      this.records.delete(this.keyFor(profileId, catalogProjectId, timelineProjectId));
      this.saveToDisk();
      return undefined;
    }
    return rec;
  }

  clearWorkspace(profileId: string, catalogProjectId: string, timelineProjectId: string): boolean {
    const deleted = this.records.delete(
      this.keyFor(profileId, catalogProjectId, timelineProjectId),
    );
    if (deleted) this.saveToDisk();
    return deleted;
  }
}

export { IGNORED_DIRS, scrubWorkspaceOutput };
