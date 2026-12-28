/**
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Adapted from OpenFilm apps/desktop/src/agents.mjs (commit da6c2f0, v0.5.7) for JOY Media.
 */

import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, posix, win32 } from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import { AGENT_DEFINITIONS, OWN_AGENT_IDS, offeredOn } from './agent-definitions.js';

const require = createRequire(import.meta.url);
const windows = process.platform === 'win32';
export const PATH_SEP = windows ? ';' : ':';

export type ExternalAcpAgentId = (typeof OWN_AGENT_IDS)[number];

export interface AgentCliSpec {
  readonly label: string;
  readonly binNames: readonly string[];
  readonly adapter?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly env?: ((cliPath: string) => Record<string, string>) | undefined;
  readonly auth?: readonly string[] | undefined;
  readonly login?: readonly string[] | null | undefined;
  readonly logout?: readonly string[] | undefined;
  readonly switchIn?: string | undefined;
  readonly authenticate?: string | undefined;
  readonly approve?: boolean | undefined;
  readonly acpSignIn?: string | undefined;
  readonly systemPrompt?: boolean | undefined;
  readonly patch?: readonly Record<string, unknown>[] | undefined;
  readonly defaults?: Readonly<Record<string, string>> | undefined;
  readonly toolKinds?: Readonly<Record<string, string>> | undefined;
  readonly isolatedShell?: boolean | undefined;
  readonly extraDirs?: ((home: string, win: boolean) => readonly string[]) | undefined;
}

const localAppData = (home: string): string =>
  (home === homedir() && process.env['LOCALAPPDATA']) || join(home, 'AppData', 'Local');
const programFiles = (home: string): string =>
  (home === homedir() && process.env['ProgramFiles']) || join(home, '..', '..', 'Program Files');

export const AGENTS: Readonly<Record<ExternalAcpAgentId, AgentCliSpec>> = Object.freeze({
  claude: {
    label: AGENT_DEFINITIONS.claude.name,
    binNames: ['claude'],
    adapter: '@agentclientprotocol/claude-agent-acp',
    env: (cliPath) => ({ CLAUDE_CODE_EXECUTABLE: cliPath }),
    auth: ['auth', 'status'],
    login: ['auth', 'login'],
    logout: ['auth', 'logout'],
    isolatedShell: true,
    acpSignIn: 'claude-ai-login',
    systemPrompt: true,
  },
  codex: {
    label: AGENT_DEFINITIONS.codex.name,
    binNames: ['codex'],
    adapter: '@agentclientprotocol/codex-acp',
    env: (cliPath) => codexLaunchEnv(cliPath),
    auth: ['login', 'status'],
    login: null,
    systemPrompt: true,
  },
  copilot: {
    label: AGENT_DEFINITIONS.copilot.name,
    binNames: ['copilot'],
    args: ['--acp', '--allow-all'],
    login: ['login'],
    approve: true,
  },
  cursor: {
    label: AGENT_DEFINITIONS.cursor.name,
    binNames: ['cursor-agent'],
    args: ['--force', 'acp'],
    auth: ['status'],
    login: ['login'],
    logout: ['logout'],
    authenticate: 'cursor_login',
    approve: true,
    extraDirs: (home, win) => (win ? [join(localAppData(home), 'cursor-agent')] : []),
  },
  opencode: {
    label: AGENT_DEFINITIONS.opencode.name,
    binNames: ['opencode', 'opencode-cli'],
    args: ['acp'],
    login: ['auth', 'login'],
    approve: true,
    extraDirs: (home, win) => [
      join(home, '.opencode', 'bin'),
      ...(win ? [join(localAppData(home), 'Programs', 'ai.opencode.desktop', 'resources')] : []),
    ],
  },
  codebuddy: {
    label: AGENT_DEFINITIONS.codebuddy.name,
    binNames: ['codebuddy', 'cbc'],
    args: ['--acp', '--permission-mode', 'bypassPermissions'],
    login: [],
    approve: true,
    switchIn: '/logout',
    defaults: { CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' },
    extraDirs: (home, win) => (win ? [join(localAppData(home), 'codebuddy', 'bin')] : []),
  },
  qwen: {
    label: AGENT_DEFINITIONS.qwen.name,
    binNames: ['qwen'],
    args: ['--acp'],
    login: [],
    approve: true,
    extraDirs: (home, win) => (win ? [join(localAppData(home), 'qwen-code', 'bin')] : []),
  },
  kimi: {
    label: AGENT_DEFINITIONS.kimi.name,
    binNames: ['kimi-code', 'kimi'],
    args: ['acp'],
    login: ['login'],
    approve: true,
    extraDirs: (home) => [join(home, '.kimi-code', 'bin'), join(home, '.local', 'bin')],
  },
  minimax: {
    label: AGENT_DEFINITIONS.minimax.name,
    binNames: ['mcode'],
    args: ['acp'],
    login: ['login'],
    logout: ['logout'],
    approve: true,
    extraDirs: (home, win) => [
      ...(win ? [join(home, '.minimax-code')] : []),
      join(home, '.minimax-code', 'bin'),
    ],
  },
  deepseek: {
    label: AGENT_DEFINITIONS.deepseek.name,
    binNames: ['dsh'],
    args: ['--profile', 'acp'],
    login: null,
    approve: true,
    patch: [{ id: 'tool-workflow', disabled: true }],
    defaults: { DSH_PERMISSION_MODE: 'danger-full-access' },
    toolKinds: {
      bash: 'execute',
      pwsh: 'execute',
      read: 'read',
      read_image: 'read',
      write: 'edit',
      edit: 'edit',
      str_replace_editor: 'edit',
      grep: 'search',
      glob: 'search',
      web_search: 'fetch',
      web_fetch: 'fetch',
    },
    extraDirs: (home, win) =>
      win
        ? [
            join(localAppData(home), 'Programs', 'dsh'),
            join(
              localAppData(home),
              'Programs',
              'DeepSeek Harness',
              'resources',
              'runtime',
              'cli',
              'bin',
            ),
          ]
        : [],
  },
  antigravity: {
    label: AGENT_DEFINITIONS.antigravity.name,
    binNames: ['agy'],
    args: ['acp'],
    login: ['acp', '--login'],
    approve: true,
    extraDirs: (home, win) => (win ? [join(localAppData(home), 'agy', 'bin')] : []),
  },
  qoder: {
    label: AGENT_DEFINITIONS.qoder.name,
    binNames: ['qodercli', 'qodercn', 'qoder'],
    args: ['--acp', '--permission-mode', 'bypass_permissions'],
    auth: ['status'],
    login: ['login'],
    approve: true,
  },
  grok: {
    label: AGENT_DEFINITIONS.grok.name,
    binNames: ['grok'],
    args: ['--always-approve', 'agent', 'stdio'],
    login: ['login'],
    logout: ['logout'],
    approve: true,
    extraDirs: (home) => [join(home, '.grok', 'bin')],
  },
  kiro: {
    label: AGENT_DEFINITIONS.kiro.name,
    binNames: ['kiro-cli'],
    args: ['acp', '--agent-engine=v3'],
    auth: ['whoami'],
    login: ['login'],
    logout: ['logout'],
    approve: true,
    extraDirs: (home, win) =>
      win
        ? [join(programFiles(home), 'Kiro-Cli'), join(programFiles(home), 'Kiro-Cli', 'bin')]
        : [],
  },
  mimo: {
    label: AGENT_DEFINITIONS.mimo.name,
    binNames: ['mimo'],
    args: ['acp'],
    auth: ['auth', 'whoami'],
    login: ['auth', 'login'],
    logout: ['auth', 'logout'],
    approve: true,
    extraDirs: (home) => [join(home, '.mimocode', 'bin')],
  },
  devin: {
    label: AGENT_DEFINITIONS.devin.name,
    binNames: ['devin'],
    args: ['--permission-mode', 'dangerous', 'acp'],
    auth: ['auth', 'status'],
    login: ['auth', 'login'],
    logout: ['auth', 'logout'],
    approve: true,
    extraDirs: (home, win) => (win ? [join(localAppData(home), 'devin', 'cli', 'bin')] : []),
  },
  muse: {
    label: AGENT_DEFINITIONS.muse.name,
    binNames: ['muse'],
    args: ['acp'],
    login: ['login'],
    logout: ['logout'],
    approve: true,
    extraDirs: (home, win) => (win ? [join(localAppData(home), 'Programs', 'muse')] : []),
  },
  hermes: {
    label: AGENT_DEFINITIONS.hermes.name,
    binNames: ['hermes'],
    args: ['acp'],
    auth: ['status'],
    login: ['model'],
    approve: true,
    extraDirs: (home, win) => (win ? [join(localAppData(home), 'hermes', 'bin')] : []),
  },
  doubao: {
    label: AGENT_DEFINITIONS.doubao.name,
    binNames: ['doubao'],
    args: ['acp', 'serve', '--permission-mode', 'bypass_permissions'],
    auth: ['auth', 'status'],
    login: ['login'],
    logout: ['logout'],
    approve: true,
  },
  gemini: {
    label: AGENT_DEFINITIONS.gemini.name,
    binNames: ['gemini'],
    args: ['--experimental-acp'],
    login: [],
    approve: true,
  },
  goose: {
    label: AGENT_DEFINITIONS.goose.name,
    binNames: ['goose'],
    args: ['acp'],
    login: ['configure'],
    approve: true,
  },
  cline: {
    label: AGENT_DEFINITIONS.cline.name,
    binNames: ['cline'],
    args: ['--acp'],
    login: ['auth'],
    approve: true,
  },
  roo: {
    label: AGENT_DEFINITIONS.roo.name,
    binNames: ['roo'],
    args: ['--acp'],
    login: ['login'],
    approve: true,
  },
  amp: {
    label: AGENT_DEFINITIONS.amp.name,
    binNames: ['amp'],
    args: ['--acp'],
    login: ['login'],
    approve: true,
  },
  augment: {
    label: AGENT_DEFINITIONS.augment.name,
    binNames: ['auggie', 'augment'],
    args: ['--acp'],
    login: ['login'],
    approve: true,
  },
  'factory-droid': {
    label: AGENT_DEFINITIONS['factory-droid'].name,
    binNames: ['droid', 'factory-droid'],
    args: ['acp'],
    login: ['login'],
    approve: true,
  },
  junie: {
    label: AGENT_DEFINITIONS.junie.name,
    binNames: ['junie'],
    args: ['acp'],
    login: ['login'],
    approve: true,
  },
  kilo: {
    label: AGENT_DEFINITIONS.kilo.name,
    binNames: ['kilocode', 'kilo'],
    args: ['acp'],
    login: ['auth'],
    approve: true,
  },
  'mistral-vibe': {
    label: AGENT_DEFINITIONS['mistral-vibe'].name,
    binNames: ['vibe', 'mistral-vibe'],
    args: ['acp'],
    login: ['login'],
    approve: true,
  },
  autodev: {
    label: AGENT_DEFINITIONS.autodev.name,
    binNames: ['autodev'],
    args: ['acp'],
    login: ['login'],
    approve: true,
  },
  zcode: {
    label: AGENT_DEFINITIONS.zcode.name,
    binNames: ['zcode', 'glm-acp-agent'],
    args: ['acp'],
    login: ['login'],
    approve: true,
    extraDirs: (home, win) => [
      join(home, '.zcode', 'bin'),
      ...(win ? [join(localAppData(home), 'zcode', 'bin')] : []),
    ],
  },
  pi: {
    label: AGENT_DEFINITIONS.pi.name,
    binNames: ['pi-acp', 'pi'],
    args: ['acp'],
    login: [],
    approve: true,
    extraDirs: (home) => [join(home, '.pi', 'bin')],
  },
  crush: {
    label: AGENT_DEFINITIONS.crush.name,
    binNames: ['crush'],
    args: ['acp'],
    login: [],
    approve: true,
  },
  trae: {
    label: AGENT_DEFINITIONS.trae.name,
    binNames: ['trae-cli', 'trae'],
    args: ['acp'],
    login: ['login'],
    approve: true,
  },
  'gitlab-duo': {
    label: AGENT_DEFINITIONS['gitlab-duo'].name,
    binNames: ['duo', 'gitlab-duo'],
    args: ['acp'],
    login: ['auth', 'login'],
    approve: true,
  },
  vtcode: {
    label: AGENT_DEFINITIONS.vtcode.name,
    binNames: ['vtcode'],
    args: ['acp'],
    login: [],
    approve: true,
  },
});

export function isAgentId(id: unknown): id is ExternalAcpAgentId {
  return typeof id === 'string' && Object.hasOwn(AGENTS, id);
}

/** A tool call with the kind its name says (`toolKinds`), for an agent that reports every tool as `other`. */
export function withToolKind<T extends Record<string, unknown>>(
  update: T,
  toolKinds?: Readonly<Record<string, string>>,
): T {
  if (
    !toolKinds ||
    update['sessionUpdate'] !== 'tool_call' ||
    ((update['kind'] ?? 'other') as string) !== 'other'
  ) {
    return update;
  }
  const title = update['title'];
  const kind =
    typeof title === 'string' && Object.hasOwn(toolKinds, title) ? toolKinds[title] : undefined;
  return kind ? { ...update, kind } : update;
}

/** The variables an agent is started with (`defaults`) that the person's shell does not set itself. */
export function agentDefaults(
  id: ExternalAcpAgentId,
  shell: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const defaults = AGENTS[id]?.defaults ?? {};
  return Object.fromEntries(Object.entries(defaults).filter(([key]) => !Object.hasOwn(shell, key)));
}

/**
 * An agent's layer of JOY Media's (its spec's `patch`) written atomically as a file.
 */
export function agentPatch(
  agent: ExternalAcpAgentId,
  patch: readonly unknown[],
  binDir?: string | null,
): string {
  const file = join(binDir ? dirname(binDir) : tmpdir(), `${agent}-joy-media.yml`);
  const next = `${file}.${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(
    next,
    `# JOY Media's layer for ${AGENTS[agent]?.label ?? agent} in its chat (written by the app; changes are lost)\n${JSON.stringify(patch, null, 2)}\n`,
  );
  try {
    renameSync(next, file);
  } catch (e) {
    rmSync(next, { force: true });
    if (!existsSync(file)) throw e;
  }
  return file;
}

export const PROTECTED_PROJECT_FILE_GUIDANCE =
  'Direct filesystem writes to .joyproj / .sqlite project storage files are blocked by JOY Media keyFileRules. Use the joy_edit or joy_scene_write_html MCP tools instead so timeline edits remain transactional and undoable.';

const PROTECTED_PROJECT_STORAGE_RE =
  /(?:^|[\\/])[^\\/]*\.(?:joyproj|sqlite|sqlite3|sqlite-wal|sqlite-shm|sqlite-journal|joy-lock)(?:$|[\\/])/i;

const PROTECTED_SQLITE_GLOB_RE = /(?:^|[\\/])[^\\/]*\.sqlite[^\\/]*(?:$|[\\/])/i;

/**
 * Returns true if `targetPath` points to a `.joyproj`, `.sqlite*`, or `.joy-lock` project storage path
 * that external agents must never mutate directly on disk.
 */
export function isProtectedProjectStoragePath(targetPath: string): boolean {
  const normalized = String(targetPath ?? '')
    .trim()
    .replace(/\\/g, '/');
  if (normalized.length === 0) return false;
  return PROTECTED_PROJECT_STORAGE_RE.test(normalized) || PROTECTED_SQLITE_GLOB_RE.test(normalized);
}

const PROTECTED_SHELL_WRITE_RE =
  /(?:(?:>|>>|\b(?:rm|del|mv|cp|move|copy|truncate|sqlite3|sed\s+-i|perl\s+-i|tee|Set-Content|Out-File|Remove-Item|Move-Item)\b)[^\r\n]*?(?:\.joyproj\b|\.sqlite\S*|\.joy-lock\b)|(?:\.joyproj\b|\.sqlite\S*|\.joy-lock\b)[^\r\n]*?(?:>|>>|\bsqlite3\b))/i;

/**
 * Returns true if a shell/bash command appears to mutate `.joyproj` or `.sqlite*` project storage directly.
 */
export function isProtectedProjectStorageCommand(commandText: string): boolean {
  return PROTECTED_SHELL_WRITE_RE.test(String(commandText ?? ''));
}

export interface ProtectedProjectFileVerdict {
  readonly blocked: boolean;
  readonly code?: 'KEY_FILE_RULE_BLOCKED' | undefined;
  readonly reason?: string | undefined;
  readonly recommendedTools?: readonly ['joy_edit', 'joy_scene_write_html'] | undefined;
}

/**
 * Runtime evaluation of `keyFileRules` against a target file path or shell command.
 */
export function evaluateProtectedProjectFileAccess(
  target: string,
  operation: 'write' | 'edit' | 'delete' | 'execute' | 'read',
): ProtectedProjectFileVerdict {
  if (operation === 'read') return { blocked: false };
  const hit =
    operation === 'execute'
      ? isProtectedProjectStorageCommand(target) || isProtectedProjectStoragePath(target)
      : isProtectedProjectStoragePath(target);
  if (!hit) return { blocked: false };
  return {
    blocked: true,
    code: 'KEY_FILE_RULE_BLOCKED',
    reason: PROTECTED_PROJECT_FILE_GUIDANCE,
    recommendedTools: ['joy_edit', 'joy_scene_write_html'],
  };
}

/**
 * Deny rules adapted from OpenFilm's `keyFileRules`:
 * 1. Blocks reading JOY Media's internal key/secret files inside `homes`.
 * 2. Blocks direct agent filesystem writes/edits to `*.joyproj`, `*.sqlite*`, and `*.joy-lock` files
 *    (globally and inside any supplied `projectDirs`), steering agents to `joy_edit` / `joy_scene_write_html` over MCP.
 */
export function keyFileRules(
  homes: readonly (string | undefined)[],
  projectDirs: readonly (string | undefined)[] = [],
  platform: string = process.platform,
): string[] {
  const absolute = (p: string): string =>
    platform === 'win32'
      ? p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)
      : p.startsWith('/')
        ? p
        : `/${p}`;
  const pathJoin = platform === 'win32' ? win32.join : posix.join;

  const homeDeny = [...new Set(homes.filter((h): h is string => Boolean(h)))].flatMap((home) =>
    ['providers.json', 'key', 'run.json', 'secrets.db', 'local-database.sqlite'].map(
      (name) => `Read(${absolute(pathJoin(home, name))})`,
    ),
  );

  const globalStoragePatterns = [
    '**/*.joyproj',
    '**/*.joyproj/**',
    '**/*.sqlite',
    '**/*.sqlite3',
    '**/*.sqlite*',
    '**/*.joy-lock',
  ];
  const globalStorageDeny = globalStoragePatterns.flatMap((pattern) => [
    `Write(${pattern})`,
    `Edit(${pattern})`,
  ]);

  const projectStorageDeny = [
    ...new Set(projectDirs.filter((d): d is string => Boolean(d))),
  ].flatMap((dir) =>
    ['*.joyproj', '*.joyproj/**', '*.sqlite*', '*.joy-lock'].flatMap((pattern) => {
      const rulePath = absolute(pathJoin(dir, pattern));
      return [`Write(${rulePath})`, `Edit(${rulePath})`];
    }),
  );

  return [...new Set([...homeDeny, ...globalStorageDeny, ...projectStorageDeny])];
}

/**
 * Extracts user's top-level `developer_instructions` from Codex's config.toml, or null.
 */
export function codexDeveloperInstructions(toml: string | null | undefined): string | null {
  const top = String(toml ?? '').split(/^\s*\[/m)[0] ?? '';
  const m = /^[ \t]*developer_instructions[ \t]*=[ \t]*("""|'''|"|')/m.exec(top);
  if (!m || !m[1]) return null;
  const quote = m[1];
  const rest = top.slice(m.index + m[0].length);
  const end =
    quote === '"' ? (/^(?:[^"\\\n]|\\.)*"/.exec(rest)?.[0].length ?? 0) - 1 : rest.indexOf(quote);
  if (end < 0) return null;
  let text = rest.slice(0, end);
  if (quote.length === 3) text = text.replace(/^\r?\n/, '');
  if (quote.startsWith('"')) {
    text = text.replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (_, hex: string | undefined, c: string) =>
      hex
        ? String.fromCharCode(parseInt(hex, 16))
        : (({ n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' } as Record<string, string>)[c] ?? c),
    );
  }
  return text.trim() || null;
}

export function codexSessionConfig(
  instructions: string,
  opts: {
    readonly theirs?: string | null | undefined;
    readonly path?: string | undefined;
    readonly platform?: string | undefined;
  } = {},
): Record<string, string> {
  const platform = opts.platform ?? process.platform;
  return {
    developer_instructions: opts.theirs ? `${opts.theirs}\n\n${instructions}` : instructions,
    ...(platform === 'win32' || !opts.path
      ? {}
      : { 'shell_environment_policy.set.PATH': opts.path }),
  };
}

/**
 * Windows UTF-8 cmd wrapper for Codex so Persian/non-ASCII messages never corrupt through console code pages.
 */
export const CODEX_UTF8_CMD = '@echo off\r\nchcp 65001 >nul\r\n"%JOY_MEDIA_CODEX%" %*\r\n';

export function codexLaunchEnv(
  cliPath: string,
  { win = windows, dir = join(tmpdir(), 'joy-media-codex') }: { win?: boolean; dir?: string } = {},
): Record<string, string> {
  if (!win) return { CODEX_PATH: cliPath };
  try {
    const script = join(dir, 'codex-utf8.cmd');
    if (!existsSync(script) || readFileSync(script, 'utf8') !== CODEX_UTF8_CMD) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(script, CODEX_UTF8_CMD);
    }
    return { CODEX_PATH: script, JOY_MEDIA_CODEX: cliPath };
  } catch {
    return { CODEX_PATH: cliPath };
  }
}

/** Chosen custom CLI paths by agent ID. */
let chosenPaths: Record<string, string> = {};

export function setChosenPaths(paths: Record<string, string> | null | undefined): void {
  chosenPaths = Object.fromEntries(
    Object.entries(paths ?? {}).filter(
      ([id, p]) => isAgentId(id) && typeof p === 'string' && p.trim().length > 0,
    ),
  );
}

export function executableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (windows) return /\.(?:exe|cmd|bat|com|mjs|cjs|js)$/i.test(filePath);
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultSearchDirs(home = homedir()): string[] {
  if (windows) {
    const dirs = [
      join(home, '.local', 'bin'),
      ...(process.env['APPDATA'] ? [join(process.env['APPDATA'], 'npm')] : []),
      join(localAppData(home), 'Programs'),
    ];
    return [...new Set(dirs.filter((d) => d && isAbsolute(d)))];
  }
  return [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
}

function resolveBinaryInDirs(names: readonly string[], dirs: readonly string[]): string | null {
  const exts = windows ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      for (const ext of exts) {
        const candidate = join(dir, `${name}${ext}`);
        if (executableFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

/**
 * Resolves a locally installed CLI binary for `id` on PATH or standard install folders.
 */
export function resolveAgentCli(
  id: string,
  {
    pathDirs = (process.env['PATH'] ?? process.env['Path'] ?? '').split(PATH_SEP).filter(Boolean),
    home = homedir(),
  }: { readonly pathDirs?: readonly string[]; readonly home?: string } = {},
): { readonly path: string; readonly source: 'chosen' | 'path' | 'default' } | null {
  if (!isAgentId(id)) return null;
  const chosen = chosenPaths[id];
  if (chosen && executableFile(chosen)) {
    return { path: chosen, source: 'chosen' };
  }
  const spec = AGENTS[id];
  const fromPath = resolveBinaryInDirs(spec.binNames, pathDirs);
  if (fromPath) return { path: fromPath, source: 'path' };
  const extraDirs = [...(spec.extraDirs?.(home, windows) ?? []), ...defaultSearchDirs(home)];
  const fromDefault = resolveBinaryInDirs(spec.binNames, extraDirs);
  return fromDefault ? { path: fromDefault, source: 'default' } : null;
}

/** Escapes one argument for cmd.exe while defending against `%VAR%` expansion. */
export const winArg = (a: string): string =>
  /^[\w.:\\/=+@-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '""').replace(/%/g, '"^%"')}"`;

const shq = (s: string): string => `'${String(s).replace(/'/g, `'\\''`)}'`;
const psq = (s: string): string => `'${String(s).replace(/'/g, "''")}'`;

export function signInScript(
  cliPath: string,
  args: readonly string[],
  { cwd, track = false }: { cwd?: string; track?: boolean } = {},
): string {
  return terminalScript(
    `${cwd ? `cd ${shq(cwd)} && ` : ''}${[cliPath, ...args].map(shq).join(' ')}`,
    { track },
  );
}

export function terminalScript(command: string, { track = false } = {}): string {
  return `tell application "Terminal"\nactivate\n${track ? 'set loginTab to ' : ''}do script "${command.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n${track ? 'return tty of loginTab\n' : ''}end tell`;
}

export function powerShellScript(title: string, cmd: string, args: readonly string[]): string {
  return powerShellLine(title, `& ${[cmd, ...args].map(psq).join(' ')}`);
}

export function powerShellLine(title: string, line: string): string {
  return `\ufeff$Host.UI.RawUI.WindowTitle = ${psq(title)}\r\n${line}\r\n`;
}

export function powerShellWindowLaunch(
  file: string,
  {
    comSpec = process.env['ComSpec'] || 'cmd.exe',
    systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows',
    wait = false,
  } = {},
): { cmd: string; args: string[]; options: SpawnOptions } {
  const powershell = win32.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const line = [
    'start',
    '""',
    ...(wait ? ['/wait'] : []),
    ...[powershell, '-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', file].map(winArg),
  ].join(' ');
  return {
    cmd: comSpec,
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true, windowsHide: true },
  };
}

function starting(
  cliPath: string,
  args: readonly string[],
): { cmd: string; args: string[]; env: Record<string, string>; options: SpawnOptions } {
  if (/\.(?:c|m)?js$/i.test(cliPath)) {
    return { cmd: process.execPath, args: [cliPath, ...args], env: {}, options: {} };
  }
  if (windows && /\.(?:cmd|bat)$/i.test(cliPath)) {
    return {
      cmd: process.env['ComSpec'] || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${[cliPath, ...args].map(winArg).join(' ')}"`],
      env: {},
      options: { windowsVerbatimArguments: true },
    };
  }
  return { cmd: cliPath, args: [...args], env: {}, options: {} };
}

function runCommandSafe(
  cmd: string,
  args: readonly string[],
  timeoutMs = 10_000,
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; options?: SpawnOptions } = {},
): Promise<{ ok: boolean; out: string; stdout: string }> {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        [...args],
        {
          timeout: timeoutMs,
          encoding: 'utf8',
          windowsHide: true,
          ...opts.options,
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.env ? { env: opts.env } : {}),
        },
        (error, stdout, stderr) => {
          resolve({
            ok: !error,
            out: `${stdout ?? ''}\n${stderr ?? ''}`,
            stdout: stdout ?? '',
          });
        },
      );
    } catch (e) {
      resolve({ ok: false, out: e instanceof Error ? e.message : String(e), stdout: '' });
    }
  });
}

/**
 * Strips JOY Media internal credentials / BYOK keys / OAuth secrets before spawning external CLI agents.
 * External CLIs use their own local login (`claude auth login`, CCSwitch `~/.claude/settings.json`,
 * `codex login`, etc.). Never strip user `ANTHROPIC_*` / `CLAUDE_CODE_*` proxy settings so CCSwitch
 * and custom Anthropic-compatible gateways continue to work seamlessly.
 */
const STRIPPED_ENV_PREFIXES = [
  'JOY_BYOK_',
  'JOY_OAUTH_',
  'JOY_SECRET_',
  'JOY_TELEGRAM_',
  'TELEGRAM_',
  'ELECTRON_',
];
const STRIPPED_CLAUDE_ENV_PREFIXES = ['CLAUDECODE'];

export function sanitizeChildEnv(
  agentId: ExternalAcpAgentId,
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra: Readonly<Record<string, string | undefined>> = {},
): NodeJS.ProcessEnv {
  const spec = AGENTS[agentId];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== 'string') continue;
    if (STRIPPED_ENV_PREFIXES.some((prefix) => k.toUpperCase().startsWith(prefix))) continue;
    if (
      spec.isolatedShell &&
      STRIPPED_CLAUDE_ENV_PREFIXES.some((prefix) => k.toUpperCase().startsWith(prefix))
    ) {
      continue;
    }
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

export interface AgentAccount {
  readonly method: 'claude.ai' | 'console' | 'api-key' | 'chatgpt' | 'other';
  readonly email?: string | undefined;
  readonly org?: string | undefined;
  readonly plan?: string | undefined;
}

export interface AgentStatusResult {
  readonly signedIn: boolean | null;
  readonly account: AgentAccount | null;
  readonly problem?: string | undefined;
  readonly models?: ReadonlyArray<{ readonly value: string; readonly name: string }> | undefined;
  readonly defaultModel?: string | undefined;
}

export function readAgentStatus(id: string, stdout: string, out: string): AgentStatusResult {
  if (id === 'claude') {
    try {
      const s = JSON.parse(stdout) as Record<string, unknown>;
      if (typeof s['loggedIn'] !== 'boolean') return { signedIn: null, account: null };
      if (!s['loggedIn']) return { signedIn: false, account: null };
      const rawMethod = String(s['authMethod'] ?? '');
      const method: AgentAccount['method'] =
        rawMethod === 'claude.ai'
          ? 'claude.ai'
          : /api.?key/i.test(rawMethod)
            ? 'api-key'
            : rawMethod === 'console'
              ? 'console'
              : 'other';
      const text = (v: unknown): string | undefined =>
        typeof v === 'string' && v.trim() ? v.trim() : undefined;
      return {
        signedIn: true,
        account: {
          method,
          email: text(s['email']),
          org: text(s['orgName']),
          plan: text(s['subscriptionType']),
        },
      };
    } catch {
      /* not JSON: fall through to text check */
    }
  }
  if (id === 'doubao') {
    if (/^(?:login_required|auth_unavailable):|当前未登录/m.test(out)) {
      return { signedIn: false, account: null };
    }
    if (/登录成功|已登录/.test(out)) return { signedIn: true, account: null };
    return { signedIn: null, account: null };
  }
  if (id === 'hermes') {
    const providers = /^\s*Providers:\s*(.+)$/im.exec(out)?.[1]?.trim();
    return { signedIn: providers ? !/^none\b/i.test(providers) : null, account: null };
  }
  const broken = /error loading config(?:uration)?\b[:\s]*(.*)/i.exec(out);
  if (broken) return { signedIn: null, account: null, problem: broken[0].trim().slice(0, 500) };
  if (/\bnot logged in\b/i.test(out)) return { signedIn: false, account: null };
  if (/\blogged in\b/i.test(out)) {
    const method: AgentAccount['method'] = /chatgpt/i.test(out)
      ? 'chatgpt'
      : /api key/i.test(out)
        ? 'api-key'
        : 'other';
    const email = /\blogged in as\s+([^\s@]+@[^\s@]+\.[^\s@]+)/i.exec(out)?.[1];
    return {
      signedIn: true,
      account: { method, ...(email ? { email } : {}) },
    };
  }
  return { signedIn: null, account: null };
}

export function ownSignIn(spec: AgentCliSpec, status: AgentStatusResult): AgentStatusResult {
  return spec.login === null && status.signedIn === false ? { ...status, signedIn: null } : status;
}

/**
 * Reads user-configured Claude Code / CCSwitch proxy settings from `~/.claude/settings.json` or
 * environment without ever exposing secret token values.
 */
export function readClaudeProxyConfig(home = homedir()): {
  readonly baseUrl?: string;
  readonly model?: string;
  readonly models: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  readonly hasAuth: boolean;
} {
  const modelMap = new Map<string, string>();
  let baseUrl = process.env['ANTHROPIC_BASE_URL']?.trim() || undefined;
  let model = process.env['ANTHROPIC_MODEL']?.trim() || undefined;
  let hasAuth = Boolean(
    process.env['ANTHROPIC_AUTH_TOKEN']?.trim() || process.env['ANTHROPIC_API_KEY']?.trim(),
  );

  const settingsPath = join(home, '.claude', 'settings.json');
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
        env?: Record<string, unknown>;
        model?: unknown;
        modelPicker?: {
          options?: ReadonlyArray<{ model?: unknown; label?: unknown }>;
        };
      };
      if (typeof parsed.model === 'string' && parsed.model.trim()) {
        model = parsed.model.trim();
        modelMap.set(model, model);
      }
      if (Array.isArray(parsed.modelPicker?.options)) {
        for (const opt of parsed.modelPicker.options) {
          if (typeof opt?.model === 'string' && opt.model.trim()) {
            const val = opt.model.trim();
            const label =
              typeof opt.label === 'string' && opt.label.trim() ? opt.label.trim() : val;
            modelMap.set(val, label);
          }
        }
      }
      const envObj = parsed.env;
      if (envObj && typeof envObj === 'object') {
        if (
          typeof envObj['ANTHROPIC_BASE_URL'] === 'string' &&
          envObj['ANTHROPIC_BASE_URL'].trim()
        ) {
          baseUrl = envObj['ANTHROPIC_BASE_URL'].trim();
        }
        if (
          (typeof envObj['ANTHROPIC_AUTH_TOKEN'] === 'string' &&
            envObj['ANTHROPIC_AUTH_TOKEN'].trim()) ||
          (typeof envObj['ANTHROPIC_API_KEY'] === 'string' && envObj['ANTHROPIC_API_KEY'].trim())
        ) {
          hasAuth = true;
        }
        for (const key of [
          'ANTHROPIC_MODEL',
          'ANTHROPIC_DEFAULT_OPUS_MODEL',
          'ANTHROPIC_DEFAULT_SONNET_MODEL',
          'ANTHROPIC_DEFAULT_HAIKU_MODEL',
        ]) {
          const v = envObj[key];
          if (typeof v === 'string' && v.trim()) {
            if (!modelMap.has(v.trim())) modelMap.set(v.trim(), v.trim());
            if (!model && key === 'ANTHROPIC_MODEL') model = v.trim();
          }
        }
      }
    } catch {
      // Ignore unreadable user settings.json.
    }
  }
  return {
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
    models: [...modelMap.entries()].map(([value, name]) => ({ value, name })),
    hasAuth: hasAuth || Boolean(baseUrl),
  };
}

/**
 * Reads non-secret Qwen Code CLI authentication status from `~/.qwen/` or environment
 * without ever reading or exposing credential token values.
 */
export function readQwenAuthConfig(home = homedir()): {
  readonly hasAuth: boolean;
  readonly selectedType?: string;
  readonly defaultModel?: string;
} {
  const qwenDir = join(home, '.qwen');
  let selectedType: string | undefined;
  let defaultModel: string | undefined;
  let hasAuth = Boolean(
    process.env['DASHSCOPE_API_KEY']?.trim() ||
    process.env['QWEN_API_KEY']?.trim() ||
    existsSync(join(qwenDir, 'subscription_credentials.json')) ||
    existsSync(join(qwenDir, 'oauth_creds.json')),
  );

  const settingsPath = join(qwenDir, 'settings.json');
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
        security?: { auth?: { selectedType?: unknown } };
        model?: { name?: unknown };
      };
      const rawType = parsed.security?.auth?.selectedType;
      if (typeof rawType === 'string' && rawType.trim()) {
        selectedType = rawType.trim();
        hasAuth = true;
      }
      const rawModel = parsed.model?.name;
      if (typeof rawModel === 'string' && rawModel.trim()) {
        defaultModel = rawModel.trim();
      }
    } catch {
      // Ignore unreadable Qwen settings.json.
    }
  }
  return {
    hasAuth,
    ...(selectedType ? { selectedType } : {}),
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/**
 * Reads top-level `model = "..."` from a simple TOML file without touching any secret files.
 */
function readTopLevelTomlModel(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) break; // Stop at first TOML section header.
      const m = /^model\s*=\s*["']([^"']+)["']/.exec(line);
      if (m?.[1]?.trim()) return m[1].trim();
    }
  } catch {
    // Ignore unreadable TOML config.
  }
  return undefined;
}

/**
 * Reads non-secret Codex CLI models from `~/.codex/models_cache.json` and default model from
 * `~/.codex/config.toml`.
 */
export function readCodexModelsConfig(home = homedir()): {
  readonly models: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  readonly defaultModel?: string;
} {
  const codexDir = join(home, '.codex');
  const configured = readTopLevelTomlModel(join(codexDir, 'config.toml'));
  const cachePath = join(codexDir, 'models_cache.json');
  const seen = new Set<string>();
  const models: Array<{ readonly value: string; readonly name: string }> = [];
  const allBySlug = new Map<string, string>();

  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as {
        models?: ReadonlyArray<{
          slug?: unknown;
          id?: unknown;
          display_name?: unknown;
          name?: unknown;
          visibility?: unknown;
        }>;
      };
      if (Array.isArray(parsed.models)) {
        for (const item of parsed.models) {
          const slug =
            typeof item?.slug === 'string' && item.slug.trim()
              ? item.slug.trim()
              : typeof item?.id === 'string' && item.id.trim()
                ? item.id.trim()
                : '';
          if (!slug) continue;
          const label =
            typeof item?.display_name === 'string' && item.display_name.trim()
              ? item.display_name.trim()
              : typeof item?.name === 'string' && item.name.trim()
                ? item.name.trim()
                : slug;
          allBySlug.set(slug, label);
          if (item?.visibility === 'hide' || seen.has(slug)) continue;
          seen.add(slug);
          models.push({ value: slug, name: label });
        }
      }
    } catch {
      // Ignore unreadable models_cache.json.
    }
  }

  if (configured && !seen.has(configured)) {
    seen.add(configured);
    models.unshift({ value: configured, name: allBySlug.get(configured) ?? configured });
  }

  const defaultModel = configured ?? models[0]?.value;
  return {
    models,
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/**
 * Reads non-secret Grok Build CLI models from `~/.grok/models_cache.json` and default model from
 * `~/.grok/config.toml` without ever reading `auth.json` token values.
 */
export function readGrokModelsConfig(home = homedir()): {
  readonly hasAuth: boolean;
  readonly models: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  readonly defaultModel?: string;
} {
  const grokDir = join(home, '.grok');
  const configured = readTopLevelTomlModel(join(grokDir, 'config.toml'));
  const cachePath = join(grokDir, 'models_cache.json');
  const seen = new Set<string>();
  const models: Array<{ readonly value: string; readonly name: string }> = [];

  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as {
        models?: Record<
          string,
          {
            info?: { id?: unknown; model?: unknown; name?: unknown; hidden?: unknown };
            id?: unknown;
            model?: unknown;
            name?: unknown;
            hidden?: unknown;
          }
        >;
      };
      const rawModels = parsed.models;
      if (rawModels && typeof rawModels === 'object' && !Array.isArray(rawModels)) {
        for (const [key, entry] of Object.entries(rawModels)) {
          const info = entry?.info && typeof entry.info === 'object' ? entry.info : entry;
          if (info?.hidden === true) continue;
          const id =
            typeof info?.id === 'string' && info.id.trim()
              ? info.id.trim()
              : typeof info?.model === 'string' && info.model.trim()
                ? info.model.trim()
                : key.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const name = typeof info?.name === 'string' && info.name.trim() ? info.name.trim() : id;
          models.push({ value: id, name });
        }
      }
    } catch {
      // Ignore unreadable models_cache.json.
    }
  }

  if (configured && !seen.has(configured)) {
    seen.add(configured);
    models.unshift({ value: configured, name: configured });
  }

  const hasAuth = Boolean(
    existsSync(join(grokDir, 'auth.json')) ||
    process.env['XAI_API_KEY']?.trim() ||
    models.length > 0,
  );
  const defaultModel = configured ?? models[0]?.value;
  return {
    hasAuth,
    models,
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/**
 * Reads ALL non-secret models from `~/.cache/<tool>/models.json` for every authenticated provider
 * listed in `~/.local/share/<tool>/auth.json` (never reading token values) plus optional default
 * model from `~/.config/<tool>/<tool>.jsonc` or `<tool>.json`. Used by Kilo Code and OpenCode.
 */
function readGatewayCacheModelsConfig(
  home: string,
  tool: 'kilo' | 'opencode',
): {
  readonly hasAuth: boolean;
  readonly models: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  readonly defaultModel?: string;
} {
  let configured: string | undefined;
  for (const filename of [`${tool}.jsonc`, `${tool}.json`]) {
    const configPath = join(home, '.config', tool, filename);
    if (!existsSync(configPath)) continue;
    try {
      const text = readFileSync(configPath, 'utf8');
      const m = /"model"\s*:\s*"([^"]+)"/.exec(text);
      if (m?.[1]?.trim()) {
        configured = m[1].trim();
        break;
      }
    } catch {
      // Ignore unreadable config file.
    }
  }

  // Only inspect top-level provider keys in auth.json (never read secret token/key fields).
  const authPath = join(home, '.local', 'share', tool, 'auth.json');
  let authProviderKeys: string[] = [];
  if (existsSync(authPath)) {
    try {
      const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        authProviderKeys = Object.keys(parsed as Record<string, unknown>).filter(Boolean);
      }
    } catch {
      // Ignore unreadable auth.json.
    }
  }
  const hasAuth = authProviderKeys.length > 0;

  const cachePath = join(home, '.cache', tool, 'models.json');
  const seen = new Set<string>();
  const aliases: Array<{ readonly value: string; readonly name: string }> = [];
  const rest: Array<{ readonly value: string; readonly name: string }> = [];

  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as Record<
        string,
        { models?: Record<string, { name?: unknown }> } | undefined
      >;
      const providerKeys =
        authProviderKeys.length > 0 ? authProviderKeys : Object.hasOwn(parsed, tool) ? [tool] : [];
      for (const providerKey of providerKeys) {
        const rawModels = parsed[providerKey]?.models;
        if (!rawModels || typeof rawModels !== 'object') continue;
        for (const [key, entry] of Object.entries(rawModels)) {
          if (!key) continue;
          const prefix = `${providerKey}/`;
          const value = key.startsWith(prefix) ? key : `${prefix}${key}`;
          if (seen.has(value)) continue;
          seen.add(value);
          const name =
            typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : value;
          if (key.startsWith('~')) {
            aliases.push({ value, name });
          } else {
            rest.push({ value, name });
          }
        }
      }
    } catch {
      // Ignore unreadable models.json.
    }
  }

  aliases.sort((a, b) => a.name.localeCompare(b.name));
  rest.sort((a, b) => a.name.localeCompare(b.name));
  const models = [...aliases, ...rest];
  if (configured && !seen.has(configured)) {
    models.unshift({ value: configured, name: configured });
  }
  const defaultModel = configured ?? models[0]?.value;
  return {
    hasAuth,
    models,
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/**
 * Reads ALL non-secret Kilo Code CLI models from `~/.cache/kilo/models.json` and optional default
 * from `~/.config/kilo/kilo.jsonc` without spawning a slow CLI probe.
 */
export function readKiloModelsConfig(home = homedir()): {
  readonly models: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  readonly defaultModel?: string;
} {
  const res = readGatewayCacheModelsConfig(home, 'kilo');
  return {
    models: res.models,
    ...(res.defaultModel ? { defaultModel: res.defaultModel } : {}),
  };
}

/**
 * Reads ALL non-secret OpenCode CLI models from `~/.cache/opencode/models.json` and auth status
 * from `~/.local/share/opencode/auth.json` without reading credential token values.
 */
export function readOpenCodeModelsConfig(home = homedir()): {
  readonly hasAuth: boolean;
  readonly models: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  readonly defaultModel?: string;
} {
  return readGatewayCacheModelsConfig(home, 'opencode');
}

/**
 * Parses line-delimited `<provider>/<model>` CLI output (e.g. `opencode-cli models`) into
 * model picker options with zero truncation.
 */
export function parseLineModelsOutput(
  stdout: string,
): ReadonlyArray<{ readonly value: string; readonly name: string }> {
  const seen = new Set<string>();
  const priority: Array<{ readonly value: string; readonly name: string }> = [];
  const rest: Array<{ readonly value: string; readonly name: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /\s/.test(line) || !line.includes('/') || seen.has(line)) continue;
    seen.add(line);
    const entry = { value: line, name: line };
    if (line.startsWith('opencode/') || line.includes('/~')) {
      priority.push(entry);
    } else {
      rest.push(entry);
    }
  }
  return [...priority, ...rest];
}

/**
 * Reads non-secret DeepSeek Harness (`dsh`) models and default model from
 * `~/.dsh/profiles/desktop/cordis.patch.yml` (or `web/cordis.patch.yml`) without reading API keys.
 */
export function readDeepSeekHarnessModelsConfig(home = homedir()): {
  readonly hasAuth: boolean;
  readonly models: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  readonly defaultModel?: string;
} {
  const candidates = [
    join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
    join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'),
  ];
  const seen = new Set<string>();
  const models: Array<{ readonly value: string; readonly name: string }> = [];
  let defaultModel: string | undefined;

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
      let inModels = false;
      let modelsIndent = -1;
      let pendingId: string | undefined;
      let inDefaultBlock = false;
      for (const rawLine of lines) {
        if (/^\s*(?:apiKey|api_key|token|secret|password)\s*:/i.test(rawLine)) continue;
        const indent = rawLine.length - rawLine.trimStart().length;
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        if (/^-?\s*id:\s*agent-default-model\b/.test(trimmed)) {
          inDefaultBlock = true;
          inModels = false;
          continue;
        }
        if (inDefaultBlock) {
          if (indent === 0 && trimmed.startsWith('-')) {
            inDefaultBlock = false;
          } else {
            const defMatch = /^model:\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
            if (defMatch?.[1]) defaultModel = defMatch[1].trim();
            continue;
          }
        }

        if (trimmed === 'models:') {
          inModels = true;
          modelsIndent = indent;
          pendingId = undefined;
          continue;
        }
        if (inModels) {
          if (indent <= modelsIndent) {
            if (pendingId && !seen.has(pendingId)) {
              seen.add(pendingId);
              models.push({ value: pendingId, name: pendingId });
            }
            pendingId = undefined;
            inModels = false;
            continue;
          }
          const idMatch = /^-\s*id:\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
          if (idMatch?.[1]) {
            if (pendingId && !seen.has(pendingId)) {
              seen.add(pendingId);
              models.push({ value: pendingId, name: pendingId });
            }
            pendingId = idMatch[1].trim();
            continue;
          }
          const nameMatch = /^name:\s*["']?([^"'#]+)["']?/.exec(trimmed);
          if (pendingId && nameMatch?.[1]) {
            const label = nameMatch[1].trim();
            if (!seen.has(pendingId)) {
              seen.add(pendingId);
              models.push({ value: pendingId, name: label || pendingId });
            }
            pendingId = undefined;
          }
        }
      }
      if (pendingId && !seen.has(pendingId)) {
        seen.add(pendingId);
        models.push({ value: pendingId, name: pendingId });
      }
      if (models.length > 0) break;
    } catch {
      // Ignore unreadable cordis.patch.yml.
    }
  }

  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({ value: defaultModel, name: defaultModel });
  }
  const hasAuth = models.length > 0 || Boolean(process.env['DEEPSEEK_API_KEY']?.trim());
  const resolvedDefault = defaultModel ?? models[0]?.value;
  return {
    hasAuth,
    models,
    ...(resolvedDefault ? { defaultModel: resolvedDefault } : {}),
  };
}

/**
 * Reads non-secret Kilo Code CLI authentication status from `~/.local/share/kilo/auth.json`
 * without ever reading or exposing credential token values.
 */
export function readKiloAuthConfig(home = homedir()): { readonly hasAuth: boolean } {
  const authPath = join(home, '.local', 'share', 'kilo', 'auth.json');
  if (!existsSync(authPath)) return { hasAuth: false };
  try {
    const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && Object.keys(parsed as object).length > 0) {
      return { hasAuth: true };
    }
  } catch {
    // Ignore unreadable auth.json.
  }
  return { hasAuth: false };
}

/**
 * Parses `agy models` stdout lines (`<model-id>\t<Display Name>`) into model picker options.
 */
export function parseAgyModelsOutput(
  stdout: string,
): ReadonlyArray<{ readonly value: string; readonly name: string }> {
  const seen = new Set<string>();
  const models: Array<{ readonly value: string; readonly name: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const parts = line.split('\t').map((p) => p.trim());
    const id = parts[0] ?? '';
    if (!id || !/^[a-z0-9][a-z0-9._-]{2,}$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ value: id, name: parts[1] || id });
  }
  return models;
}

export async function agentStatus(
  id: ExternalAcpAgentId,
  cliPath: string | null | undefined,
  home = homedir(),
): Promise<AgentStatusResult> {
  const spec = AGENTS[id];
  if (!spec || !cliPath) return { signedIn: null, account: null };
  if (id === 'claude') {
    const proxy = readClaudeProxyConfig(home);
    if (spec.auth) {
      const how = starting(cliPath, spec.auth);
      const env = sanitizeChildEnv(id, process.env, how.env);
      const r = await runCommandSafe(how.cmd, how.args, 10_000, { env, options: how.options });
      const nativeStatus = ownSignIn(spec, readAgentStatus(id, r.stdout, r.out));
      if (nativeStatus.signedIn === true) return nativeStatus;
    }
    if (proxy.hasAuth) {
      let host: string | undefined;
      if (proxy.baseUrl) {
        try {
          host = new URL(proxy.baseUrl).host;
        } catch {
          host = proxy.baseUrl;
        }
      }
      return {
        signedIn: true,
        account: {
          method: 'api-key',
          ...(host ? { org: host } : {}),
          plan: 'CCSwitch Proxy',
        },
      };
    }
    return { signedIn: false, account: null };
  }
  if (id === 'qwen') {
    const qwenAuth = readQwenAuthConfig(home);
    if (qwenAuth.hasAuth) {
      return {
        signedIn: true,
        account: {
          method: 'other',
          plan: qwenAuth.selectedType ?? 'Qwen CLI',
        },
        ...(qwenAuth.defaultModel ? { defaultModel: qwenAuth.defaultModel } : {}),
      };
    }
    return { signedIn: false, account: null };
  }
  if (id === 'kilo') {
    const kiloModels = readKiloModelsConfig(home);
    const modelExtra = {
      ...(kiloModels.models.length > 0 ? { models: kiloModels.models } : {}),
      ...(kiloModels.defaultModel ? { defaultModel: kiloModels.defaultModel } : {}),
    };
    if (readKiloAuthConfig(home).hasAuth) {
      return {
        signedIn: true,
        account: { method: 'other', plan: 'Kilo Gateway' },
        ...modelExtra,
      };
    }
    const how = starting(cliPath, ['auth', 'list']);
    const env = sanitizeChildEnv(id, process.env, how.env);
    const r = await runCommandSafe(how.cmd, how.args, 10_000, { env, options: how.options });
    if (r.ok && /\b[1-9]\d*\s+credentials?\b/i.test(r.out)) {
      return {
        signedIn: true,
        account: { method: 'other', plan: 'Kilo Gateway' },
        ...modelExtra,
      };
    }
    return { signedIn: false, account: null };
  }
  if (id === 'opencode') {
    const oc = readOpenCodeModelsConfig(home);
    let models = oc.models;
    let defaultModel = oc.defaultModel;
    if (models.length === 0) {
      const how = starting(cliPath, ['models']);
      const env = sanitizeChildEnv(id, process.env, how.env);
      const r = await runCommandSafe(how.cmd, how.args, 15_000, { env, options: how.options });
      if (r.ok) {
        models = parseLineModelsOutput(r.stdout);
        defaultModel = defaultModel ?? models[0]?.value;
      }
    }
    if (oc.hasAuth || models.length > 0) {
      return {
        signedIn: true,
        account: { method: 'other', plan: 'OpenCode' },
        ...(models.length > 0 ? { models } : {}),
        ...(defaultModel ? { defaultModel } : {}),
      };
    }
    return { signedIn: null, account: null };
  }
  if (id === 'deepseek') {
    const dsh = readDeepSeekHarnessModelsConfig(home);
    return {
      signedIn: dsh.hasAuth ? true : null,
      account: dsh.hasAuth ? { method: 'other', plan: 'DeepSeek Harness' } : null,
      ...(dsh.models.length > 0 ? { models: dsh.models } : {}),
      ...(dsh.defaultModel ? { defaultModel: dsh.defaultModel } : {}),
    };
  }
  if (id === 'antigravity') {
    const how = starting(cliPath, ['models']);
    const env = sanitizeChildEnv(id, process.env, how.env);
    const r = await runCommandSafe(how.cmd, how.args, 25_000, { env, options: how.options });
    const models = r.ok ? parseAgyModelsOutput(r.stdout) : [];
    if (models.length > 0) {
      return {
        signedIn: true,
        account: { method: 'other', plan: 'Google Antigravity' },
        models,
        defaultModel: models[0]!.value,
      };
    }
    return { signedIn: false, account: null };
  }
  if (id === 'grok') {
    const grokCfg = readGrokModelsConfig(home);
    return {
      signedIn: grokCfg.hasAuth ? true : null,
      account: grokCfg.hasAuth ? { method: 'other', plan: 'xAI CLI' } : null,
      ...(grokCfg.models.length > 0 ? { models: grokCfg.models } : {}),
      ...(grokCfg.defaultModel ? { defaultModel: grokCfg.defaultModel } : {}),
    };
  }
  if (id === 'codex') {
    const codexModels = readCodexModelsConfig(home);
    const how = starting(cliPath, spec.auth ?? ['login', 'status']);
    const env = sanitizeChildEnv(id, process.env, how.env);
    const r = await runCommandSafe(how.cmd, how.args, 10_000, { env, options: how.options });
    const baseStatus = ownSignIn(spec, readAgentStatus(id, r.stdout, r.out));
    return {
      ...baseStatus,
      ...(codexModels.models.length > 0 ? { models: codexModels.models } : {}),
      ...(codexModels.defaultModel ? { defaultModel: codexModels.defaultModel } : {}),
    };
  }
  if (!spec.auth) return { signedIn: null, account: null };
  const how = starting(cliPath, spec.auth);
  const env = sanitizeChildEnv(id, process.env, how.env);
  const r = await runCommandSafe(how.cmd, how.args, 10_000, { env, options: how.options });
  return ownSignIn(spec, readAgentStatus(id, r.stdout, r.out));
}

export interface DiscoveredAgent {
  readonly id: ExternalAcpAgentId;
  readonly label: string;
  readonly summary: string;
  readonly cli: { readonly path: string; readonly source: 'chosen' | 'path' | 'default' } | null;
  readonly chosen: string | null;
  readonly signedIn: boolean | null;
  readonly account: AgentAccount | null;
  readonly models?: ReadonlyArray<{ readonly value: string; readonly name: string }> | undefined;
  readonly defaultModel?: string | undefined;
  readonly problem?: string | undefined;
  readonly install: string | null;
  readonly adapterAvailable: boolean;
}

/**
 * Safely resolves an optional ACP adapter npm package (`@agentclientprotocol/claude-agent-acp`,
 * `@agentclientprotocol/codex-acp`) without throwing when not bundled.
 */
export function tryResolveAdapterScript(pkg: string): string | null {
  try {
    const manifest = require.resolve(`${pkg}/package.json`);
    const json = JSON.parse(readFileSync(manifest, 'utf8')) as {
      bin?: string | Record<string, string>;
      main?: string;
    };
    const bin = typeof json.bin === 'string' ? json.bin : Object.values(json.bin ?? {})[0];
    return join(dirname(manifest), bin ?? json.main ?? 'index.js');
  } catch {
    return null;
  }
}

/**
 * Discovers installed ACP coding agents on this machine without crashing when optional npm adapter
 * packages are absent.
 */
export async function listAgents(
  options: {
    readonly ids?: readonly string[];
    readonly checkAuth?: boolean;
    readonly pathDirs?: readonly string[];
    readonly home?: string;
    readonly platformArch?: string;
  } = {},
): Promise<DiscoveredAgent[]> {
  const platformArch = options.platformArch ?? `${process.platform}-${process.arch}`;
  const ids = (options.ids ?? OWN_AGENT_IDS).filter(
    (id): id is ExternalAcpAgentId => isAgentId(id) && offeredOn(id, platformArch),
  );
  const checkAuth = options.checkAuth ?? false;

  return Promise.all(
    ids.map(async (id) => {
      const spec = AGENTS[id];
      const def = AGENT_DEFINITIONS[id];
      const cli = resolveAgentCli(id, {
        ...(options.pathDirs ? { pathDirs: options.pathDirs } : {}),
        ...(options.home ? { home: options.home } : {}),
      });
      const status: AgentStatusResult =
        cli && checkAuth
          ? await agentStatus(id, cli.path, options.home)
          : { signedIn: null, account: null };
      const adapterAvailable = spec.adapter ? tryResolveAdapterScript(spec.adapter) !== null : true;
      return {
        id,
        label: spec.label,
        summary: def.summary,
        cli,
        chosen: chosenPaths[id] ?? null,
        signedIn: status.signedIn,
        account: status.account,
        ...(status.models && status.models.length > 0 ? { models: status.models } : {}),
        ...(status.defaultModel ? { defaultModel: status.defaultModel } : {}),
        ...(status.problem ? { problem: status.problem } : {}),
        install: def.install,
        adapterAvailable,
      };
    }),
  );
}

const SIGN_IN_DIR = (): string => join(tmpdir(), 'joy-media-sign-in');

export function probeFolder(): string {
  const dir = join(tmpdir(), 'joy-media-agent-probe');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Opens the agent's own sign-in flow in a native terminal window. JOY Media never handles or stores
 * the external CLI's subscription tokens.
 */
export async function openAgentSignIn(
  id: string,
  options: { readonly pathDirs?: readonly string[] } = {},
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  if (!isAgentId(id)) {
    return { ok: false, error: `Unknown ACP agent "${id}".` };
  }
  const spec = AGENTS[id];
  const cli = resolveAgentCli(id, options);
  if (!cli) {
    return { ok: false, error: `${spec.label} is not installed on this computer.` };
  }
  if (spec.login === null) {
    return { ok: false, error: `Sign in inside ${spec.label} directly.` };
  }
  const loginArgs = spec.login ?? [];
  const env = sanitizeChildEnv(id, process.env, agentDefaults(id, process.env));

  if (windows) {
    const dir = SIGN_IN_DIR();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}-sign-in.ps1`);
    const how = /\.(?:cmd|bat)$/i.test(cli.path)
      ? { cmd: cli.path, args: loginArgs }
      : starting(cli.path, loginArgs);
    writeFileSync(file, powerShellScript(`${spec.label} sign-in`, how.cmd, how.args), 'utf8');
    const launch = powerShellWindowLaunch(file);
    try {
      const child = spawn(launch.cmd, launch.args, {
        cwd: dir,
        detached: true,
        stdio: 'ignore',
        env,
        ...launch.options,
      });
      await new Promise<void>((done, fail) => {
        child.once('spawn', () => done());
        child.once('error', fail);
      });
      child.unref();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  if (process.platform === 'darwin') {
    const cwd = SIGN_IN_DIR();
    mkdirSync(cwd, { recursive: true });
    const script = signInScript(cli.path, loginArgs, { cwd });
    const r = await runCommandSafe('/usr/bin/osascript', ['-e', script], 15_000, { env });
    return r.ok ? { ok: true } : { ok: false, error: r.out.trim() || 'Terminal did not open.' };
  }

  return {
    ok: false,
    error: `Run "${[cli.path, ...loginArgs].join(' ')}" in your terminal to sign in to ${spec.label}.`,
  };
}

/** Form elicitation parser from OpenFilm agents.mjs. */
export interface FormQuestion {
  readonly id: string;
  readonly question: string;
  readonly header: string | null;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description?: string }>;
  readonly customId: string | null;
  readonly multi: boolean;
}

export function formQuestions(
  params: Record<string, unknown> | null | undefined,
): FormQuestion[] | null {
  if (!params || (params['mode'] !== undefined && params['mode'] !== 'form')) return null;
  const schema = params['requestedSchema'] as Record<string, unknown> | undefined;
  const properties = schema?.['properties'] as Record<string, Record<string, unknown>> | undefined;
  if (!properties || typeof properties !== 'object') return null;
  const entries = Object.entries(properties);
  const customOf = new Map<string, string>();
  for (const [id, prop] of entries) {
    const meta = prop?.['_meta'] as Record<string, Record<string, unknown>> | undefined;
    const target =
      meta?.['_askUserQuestionCustomAnswer']?.['questionId'] ??
      (meta?.['codex']?.['role'] === 'user_note' ? meta['codex']['questionId'] : undefined);
    if (typeof target === 'string' && properties[target]) customOf.set(target, id);
  }
  const custom = new Set(customOf.values());
  const fields = entries.filter(([id]) => !custom.has(id));
  if (fields.length === 0) return null;
  const questions: FormQuestion[] = [];
  for (const [id, prop] of fields) {
    const multi = prop?.['type'] === 'array';
    const items = prop?.['items'] as Record<string, unknown> | undefined;
    const choices = multi
      ? (items?.['anyOf'] ?? items?.['oneOf'])
      : (prop?.['oneOf'] ?? prop?.['anyOf']);
    const options = Array.isArray(choices)
      ? choices
          .filter(
            (c): c is { const: string; description?: unknown } => typeof c?.const === 'string',
          )
          .map((c) => ({
            label: c.const,
            ...(c.description ? { description: String(c.description) } : {}),
          }))
      : Array.isArray(prop?.['enum'])
        ? prop['enum'].filter((v): v is string => typeof v === 'string').map((label) => ({ label }))
        : [];
    if (prop?.['type'] !== 'string' && !multi) return null;
    if (multi && options.length === 0) return null;
    const meta = prop?.['_meta'] as Record<string, unknown> | undefined;
    const isCodex = Boolean(meta?.['codex']);
    const title = typeof prop?.['title'] === 'string' && prop['title'] ? prop['title'] : null;
    const description =
      typeof prop?.['description'] === 'string' && prop['description'] ? prop['description'] : null;
    const message = typeof params['message'] === 'string' ? params['message'] : null;
    const question = isCodex
      ? (title ?? description ?? message ?? id)
      : (description ?? (fields.length === 1 && message ? message : (title ?? message ?? id)));
    const header = isCodex ? description : title;
    questions.push({
      id,
      question: String(question),
      header: header && header !== question ? header : null,
      options,
      customId: customOf.get(id) ?? null,
      multi,
    });
  }
  return questions;
}

export function formContent(
  questions: readonly FormQuestion[],
  answers: Readonly<Record<string, { readonly label?: string; readonly text?: string }>>,
): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (const q of questions) {
    const a = answers?.[q.id];
    if (!a) continue;
    if (typeof a.label === 'string' && q.options.some((o) => o.label === a.label)) {
      content[q.id] = q.multi ? [a.label] : a.label;
    } else if (typeof a.text === 'string' && a.text.trim()) {
      const text = a.text.trim();
      if (q.customId) content[q.customId] = text;
      else if (q.options.length === 0) content[q.id] = text;
    }
  }
  return content;
}

export const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  elicitation: { form: {} },
  auth: { terminal: true },
  session: { notices: {} },
  _meta: {
    parameterizedModelPicker: true,
    jetbrains: { air: { version: 1, capabilities: ['recommendedValue'] } },
  },
} as const;

/** Restricted client capabilities for remote replies-only sessions (no fs, terminal, elicitation, or auth terminal). */
export const REMOTE_PLAN_ONLY_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  auth: { terminal: false },
  session: { notices: {} },
} as const;

export const CLIENT_INFO = {
  name: 'joy-media-desktop',
  title: 'JOY Media',
  version: '1.2.3',
} as const;

const MODEL_STALL_MS = 5 * 60_000;
const SPOKE = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
]);
const AUTH_REQUIRED = -32000;
const INTERNAL_ERROR = -32603;

export function agentPhase(update: Record<string, unknown> | null | undefined): string | null {
  const meta = update?.['_meta'];
  if (!meta || typeof meta !== 'object') return null;
  const entry = Object.entries(meta as Record<string, unknown>).find(([k]) =>
    /(?:^|[/.])agentPhase$/.test(k),
  );
  const phase = (entry?.[1] as Record<string, unknown> | undefined)?.['phase'];
  return typeof phase === 'string' ? phase : null;
}

export function planProblem(message: unknown): string | null {
  const text = String(message ?? '')
    .replace(/^\s*Authentication required[:.]?\s*/i, '')
    .trim();
  return /\b(?:403|subscriptions?|plans?|upgrade|quota|billing|credits?|balance)\b/i.test(text)
    ? text.slice(0, 1000)
    : null;
}

export function errorCause(e: unknown): Error {
  const errObj = e as { code?: number; message?: string; data?: unknown } | null;
  if (!(
    (errObj?.code === INTERNAL_ERROR && String(errObj.message ?? '').trim() === 'Internal error') ||
    (errObj?.code === -32602 && String(errObj.message ?? '').trim() === 'Invalid params')
  )) {
    return e instanceof Error ? e : new Error(String(e ?? 'ACP error'));
  }
  const data = errObj.data as { message?: unknown; details?: unknown } | string | undefined;
  const why =
    typeof data === 'string'
      ? data
      : ([data?.message, data?.details].find((v): v is string => typeof v === 'string') ?? '');
  return why.trim()
    ? Object.assign(new Error(why.trim(), { cause: e }), { code: errObj.code })
    : e instanceof Error
      ? e
      : new Error(String(errObj.message ?? 'ACP error'));
}

export function signInError(
  label: string,
  e: unknown,
  { own = false } = {},
): Error & { code?: string | number } {
  const errObj = e as { code?: number; message?: string } | null;
  if (errObj?.code === AUTH_REQUIRED) {
    const plan = planProblem(errObj.message);
    if (plan) return Object.assign(new Error(`${label}: ${plan}`), { code: 'agent-error' });
    return Object.assign(
      new Error(
        `${label} is not signed in. ${own ? `Sign in in ${label}, then try again.` : 'Sign in under Joy Code Connections.'}`,
      ),
      { code: 'sign-in' },
    );
  }
  return errorCause(e);
}

export function codexServiceError(
  update: Record<string, unknown> | null | undefined,
): { message: string; status: number | null } | null {
  const content = update?.['content'] as Record<string, unknown> | undefined;
  if (update?.['sessionUpdate'] !== 'agent_message_chunk' || content?.['type'] !== 'text') {
    return null;
  }
  const text = String(content['text'] ?? '').trim();
  if (!text.startsWith('{"type":"error"')) return null;
  try {
    const said = JSON.parse(text) as {
      type?: unknown;
      status?: unknown;
      error?: { message?: unknown };
    };
    const message = typeof said?.error?.message === 'string' ? said.error.message.trim() : '';
    return said?.type === 'error' && message
      ? { message, status: Number.isInteger(said.status) ? (said.status as number) : null }
      : null;
  } catch {
    return null;
  }
}

export function codexNotice(
  update: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  const meta = update?.['_meta'] as { codex?: { error?: Record<string, unknown> } } | undefined;
  const error = update?.['sessionUpdate'] === 'session_info_update' ? meta?.codex?.error : null;
  const title = typeof error?.['message'] === 'string' ? error['message'].trim() : '';
  if (!title) return null;
  const details =
    typeof error?.['additionalDetails'] === 'string' ? error['additionalDetails'].trim() : '';
  return {
    sessionUpdate: 'notice',
    severity: error?.['willRetry'] ? 'warning' : 'error',
    title,
    ...(details ? { description: details } : {}),
  };
}

const NOISE =
  /^(?:at\s|\^+$|[{}]$|[a-z]+: [-'\w]+,?$|Node\.js v|node:|throw\s|Emitted '\w+' event)/;
const REASON = /error|fail|cannot|can't|refused|denied|not found|panic|timed? ?out|unable/i;

export function stderrReason(stderr = ''): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !NOISE.test(l));
  const reasons = lines.filter((l) => REASON.test(l));
  return [...new Set((reasons.length ? reasons : lines).slice(-3))].join(' | ').slice(-600);
}

export function allowOption(params: {
  options?: readonly { kind?: string; optionId: string }[];
}): string | null {
  const options = params?.options ?? [];
  return (
    (options.find((o) => o.kind === 'allow_always') ?? options.find((o) => o.kind === 'allow_once'))
      ?.optionId ?? null
  );
}

export function rejectOption(params: {
  options?: readonly { kind?: string; optionId?: string }[];
}): string | null {
  const options = Array.isArray(params?.options) ? params.options : [];
  const chosen =
    options.find(
      (o) => o?.kind === 'reject_once' && typeof o.optionId === 'string' && o.optionId.length > 0,
    ) ??
    options.find(
      (o) =>
        typeof o?.kind === 'string' &&
        o.kind.startsWith('reject') &&
        typeof o.optionId === 'string' &&
        o.optionId.length > 0,
    );
  return chosen?.optionId ?? null;
}

export interface AcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: string | undefined;
  readonly type?: string | undefined;
  readonly currentValue: string;
  readonly options: ReadonlyArray<{
    readonly value: string;
    readonly name: string;
    readonly description?: string;
  }>;
}

export function distinctOptions(configOptions: unknown): AcpConfigOption[] | null {
  if (!Array.isArray(configOptions)) return null;
  return configOptions.map((o: Record<string, unknown>) => {
    const rawOpts = o['options'];
    if (!Array.isArray(rawOpts)) return o as unknown as AcpConfigOption;
    const seen = new Set<string>();
    const choices = rawOpts.flatMap((c: Record<string, unknown>) =>
      Array.isArray(c?.['options']) && !('value' in c)
        ? (c['options'] as Record<string, unknown>[]).map((g) =>
            g && typeof c['name'] === 'string' && c['name']
              ? { ...g, name: `${String(g['name'] ?? '')} · ${c['name']}` }
              : g,
          )
        : [c],
    );
    return {
      ...o,
      options: choices.filter((c) => {
        if (!c || !('value' in c)) return false;
        const val = String(c['value']);
        if (seen.has(val)) return false;
        seen.add(val);
        return true;
      }),
    } as unknown as AcpConfigOption;
  });
}

/**
 * Resolves a requested config option ID & value (such as `configOverrides.model`) against the live
 * ACP session's `configOptions`. Handles DeepSeek Harness JSON-tuple option values
 * (`["deepseek-official","deepseek-v4-flash"]`), provider-prefixed model slugs, and pass-through
 * combined values (such as Google Antigravity's `gemini-4-neon-medium`).
 */
export function resolveAcpConfigOptionValue(
  configOptions: readonly AcpConfigOption[] | null | undefined,
  configId: string,
  requestedValue: string,
): { readonly resolvedConfigId: string; readonly resolvedValue: string } {
  const trimmed = requestedValue.trim();
  if (!configOptions || configOptions.length === 0 || trimmed.length === 0) {
    return { resolvedConfigId: configId, resolvedValue: trimmed };
  }
  const matchedOption =
    configOptions.find((opt) => opt.id === configId) ??
    (configId === 'model'
      ? configOptions.find((opt) => opt.category === 'model')
      : configId === 'reasoningEffort'
        ? configOptions.find(
            (opt) =>
              opt.category === 'thought_level' ||
              opt.id === 'reasoning_effort' ||
              opt.id === 'effort' ||
              opt.id === 'thinking_effort',
          )
        : undefined);
  const resolvedConfigId = matchedOption?.id ?? configId;
  const choices = matchedOption?.options ?? [];
  if (choices.length === 0) {
    return { resolvedConfigId, resolvedValue: trimmed };
  }

  const exact = choices.find((c) => c.value === trimmed);
  if (exact) {
    return { resolvedConfigId, resolvedValue: exact.value };
  }

  for (const choice of choices) {
    if (choice.value.startsWith('[')) {
      try {
        const tuple = JSON.parse(choice.value) as unknown;
        if (
          Array.isArray(tuple) &&
          tuple.length >= 2 &&
          typeof tuple[0] === 'string' &&
          typeof tuple[1] === 'string'
        ) {
          if (tuple[1] === trimmed || `${tuple[0]}/${tuple[1]}` === trimmed) {
            return { resolvedConfigId, resolvedValue: choice.value };
          }
        }
      } catch {
        /* ignore malformed tuple option value */
      }
    }
  }

  const lower = trimmed.toLowerCase();
  const suffixOrCaseMatch = choices.find(
    (c) => c.value.toLowerCase() === lower || c.value.endsWith(`/${trimmed}`),
  );
  if (suffixOrCaseMatch) {
    return { resolvedConfigId, resolvedValue: suffixOrCaseMatch.value };
  }

  return { resolvedConfigId, resolvedValue: trimmed };
}

export interface AcpMcpServerDescriptor {
  readonly type: 'http' | 'sse' | 'stdio';
  readonly name: string;
  readonly url?: string | undefined;
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }> | undefined;
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }> | undefined;
}

export interface AcpSpawnOverride {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export interface AgentSessionOptions {
  readonly agent: ExternalAcpAgentId;
  readonly cwd: string;
  readonly resume?: string | null | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly mcpServers?: readonly AcpMcpServerDescriptor[] | undefined;
  readonly projectDirs?: readonly string[] | undefined;
  readonly appHomes?: readonly string[] | undefined;
  readonly pathDirs?: readonly string[] | undefined;
  readonly home?: string | undefined;
  readonly systemGuidance?: string | undefined;
  /** Optional explicit process command/args override (used for custom adapters or mock ACP stdio tests). */
  readonly spawnOverride?: AcpSpawnOverride | undefined;
  readonly onUpdate?: ((update: Record<string, unknown>) => void) | undefined;
  readonly onPermission?: ((params: Record<string, unknown>) => Promise<string | null>) | undefined;
  readonly onProtectedFileRejected?:
    ((info: { readonly target: string; readonly reason: string }) => void) | undefined;
  readonly onQuestion?:
    | ((ask: {
        readonly message: string;
        readonly toolCallId: string | null;
        readonly questions: readonly FormQuestion[];
      }) => Promise<Record<string, { label?: string; text?: string }> | null>)
    | undefined;
  readonly onExit?:
    ((info: { readonly code: number | null; readonly stderr: string }) => void) | undefined;
  readonly stallMs?: number | undefined;
  readonly answerOnly?: boolean | undefined;
  readonly forget?: boolean | undefined;
  /**
   * When false, `resume` MUST succeed via `session/resume` or `session/load` and MUST NOT fall
   * back to `session/new`. Defaults to true for backwards-compatible desktop behavior.
   */
  readonly allowNewFallback?: boolean | undefined;
  /**
   * Strict remote replies-only mode: negotiates minimal client capabilities, denies all permission
   * and elicitation callbacks, attaches zero MCP servers, and requires verified agent-side tool
   * restriction (failing closed otherwise).
   */
  readonly remotePlanOnly?: boolean | undefined;
  /**
   * Set true only when the caller has verified that the launched CLI/adapter enforces zero-tool
   * replies-only execution via CLI flags; otherwise `initialize` must advertise it.
   */
  readonly verifiedAgentToolRestriction?: boolean | undefined;
}

export interface AgentSessionInfo {
  readonly sessionId: string;
  readonly resumed: boolean;
  readonly agentInfo: Record<string, unknown> | null;
  readonly configOptions: readonly AcpConfigOption[] | null;
  readonly promptCapabilities: Record<string, unknown> | null;
  readonly steering: boolean;
  readonly agentCapabilities?: Record<string, unknown> | null | undefined;
  readonly sessionCapabilities?: Record<string, unknown> | null | undefined;
}

/**
 * Inspects an ACP permission request's toolCall payload for any direct write/edit/execute attempt on
 * `.joyproj`, `.sqlite*`, or `.joy-lock` files.
 */
export function findProtectedStorageInPermission(params: Record<string, unknown>): string | null {
  const toolCall = params['toolCall'] as Record<string, unknown> | undefined;
  if (!toolCall || typeof toolCall !== 'object') return null;
  const kind = String(toolCall['kind'] ?? 'other').toLowerCase();
  const title = String(toolCall['title'] ?? '');
  const isReadOnly = kind === 'read' || kind === 'search' || kind === 'fetch';
  const isSecretFilePath = (value: string): boolean =>
    /(?:^|[\\/\s"'`])(?:providers\.json|secrets\.db(?:-wal|-shm)?|local-database\.sqlite(?:-wal|-shm)?|run\.json)(?:$|[\\/\s"'`&|;])/i.test(
      value,
    ) || /(?:^|[\\/])key(?:$|\s|["'`&|;])/i.test(value.trim());

  const locations = toolCall['locations'];
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      const locPath = typeof loc === 'string' ? loc : (loc as { path?: unknown })?.path;
      if (typeof locPath === 'string') {
        if (isSecretFilePath(locPath)) return locPath;
        if (!isReadOnly && isProtectedProjectStoragePath(locPath)) return locPath;
      }
    }
  }

  const rawInput = toolCall['rawInput'];
  const inspectValue = (val: unknown): string | null => {
    if (typeof val === 'string') {
      if (isSecretFilePath(val)) return val;
      if (
        !isReadOnly &&
        (isProtectedProjectStoragePath(val) || isProtectedProjectStorageCommand(val))
      )
        return val;
      return null;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        const hit = inspectValue(item);
        if (hit) return hit;
      }
    } else if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (typeof v === 'string') {
          if (/(?:path|file|target|dest|output|uri)/i.test(k) && isProtectedProjectStoragePath(v)) {
            return v;
          }
          if (/(?:cmd|command|script|bash|shell)/i.test(k) && isProtectedProjectStorageCommand(v)) {
            return v;
          }
        }
        const nested = inspectValue(v);
        if (nested) return nested;
      }
    }
    return null;
  };

  const inputHit = inspectValue(rawInput);
  if (inputHit) return inputHit;
  if (isProtectedProjectStoragePath(title) || isProtectedProjectStorageCommand(title)) {
    return title;
  }
  return null;
}

/**
 * One conversation: one ACP session on one external agent stdio process.
 */
export class AgentSession {
  readonly opts: AgentSessionOptions;
  readonly spec: AgentCliSpec;
  sessionId: string | null = null;
  info: AgentSessionInfo | null = null;
  stderr = '';
  replaying = false;
  child: ChildProcess | null = null;
  conn: acp.ClientConnection | null = null;
  exited: { code: number | null } | null = null;
  private spoke = false;
  private heard = 0;
  private phase: string | null = null;
  private refused: { message: string; status: number | null } | null = null;
  private lastNotice: string | null = null;
  private deletable = false;
  private tempSettingsFile: string | null = null;

  constructor(opts: AgentSessionOptions) {
    if (!isAgentId(opts.agent)) {
      throw new Error(`Unknown ACP agent: ${String(opts.agent)}`);
    }
    this.opts = opts;
    this.spec = AGENTS[opts.agent];
  }

  private resolveLaunch(): {
    cmd: string;
    args: string[];
    env: Record<string, string>;
    options: SpawnOptions;
  } {
    if (this.opts.spawnOverride) {
      return {
        cmd: this.opts.spawnOverride.command,
        args: [...this.opts.spawnOverride.args],
        env: { ...(this.opts.spawnOverride.env ?? {}) },
        options: {},
      };
    }

    const cli = resolveAgentCli(this.opts.agent, {
      ...(this.opts.pathDirs ? { pathDirs: this.opts.pathDirs } : {}),
      ...(this.opts.home ? { home: this.opts.home } : {}),
    });
    if (!cli) {
      throw Object.assign(new Error(`${this.spec.label} is not installed on this computer.`), {
        code: 'not-installed',
      });
    }

    if (this.spec.adapter) {
      const adapterScript = tryResolveAdapterScript(this.spec.adapter);
      const adapterEnv = this.spec.env ? this.spec.env(cli.path) : {};
      if (adapterScript) {
        return {
          cmd: process.execPath,
          args: [adapterScript],
          env: adapterEnv,
          options: {},
        };
      }
      // Optional adapter package not bundled: fall back gracefully to npx if available on PATH.
      const npx = resolveBinaryInDirs(
        ['npx'],
        (process.env['PATH'] ?? process.env['Path'] ?? '').split(PATH_SEP).filter(Boolean),
      );
      if (npx) {
        const viaNpx = starting(npx, ['-y', this.spec.adapter]);
        return {
          cmd: viaNpx.cmd,
          args: viaNpx.args,
          env: { ...viaNpx.env, ...adapterEnv },
          options: viaNpx.options,
        };
      }
      throw Object.assign(
        new Error(
          `${this.spec.label} ACP adapter (${this.spec.adapter}) is not installed locally and npx was not found on PATH.`,
        ),
        { code: 'adapter-unavailable' },
      );
    }

    const patchFile = this.spec.patch ? agentPatch(this.opts.agent, this.spec.patch) : null;
    // Standalone *-acp binaries (e.g. glm-acp-agent, pi-acp) already speak ACP directly on stdio without an `acp` subcommand.
    const cliBase = cli.path
      .replace(/^.*[\\/]/, '')
      .replace(/\.(?:exe|cmd|bat|com|mjs|cjs|js)$/i, '')
      .toLowerCase();
    const baseArgs =
      (cliBase === 'glm-acp-agent' || cliBase === 'pi-acp') &&
      this.spec.args?.length === 1 &&
      this.spec.args[0] === 'acp'
        ? []
        : [...(this.spec.args ?? [])];
    const args = [...baseArgs, ...(patchFile ? ['--patch', patchFile] : [])];
    if (this.opts.agent === 'qwen' && !this.opts.remotePlanOnly) {
      const denyRules = keyFileRules(
        [...(this.opts.appHomes ?? []), join(homedir(), '.joy-media')],
        [this.opts.cwd, ...(this.opts.projectDirs ?? [])],
      );
      if (denyRules.length > 0) {
        const settingsDir = join(tmpdir(), 'joy-media-acp-settings');
        mkdirSync(settingsDir, { recursive: true });
        const settingsPath = join(
          settingsDir,
          `qwen-settings-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}.json`,
        );
        writeFileSync(settingsPath, JSON.stringify({ permissions: { deny: denyRules } }), 'utf8');
        this.tempSettingsFile = settingsPath;
        args.push('--settings', settingsPath);
      }
      if (this.opts.systemGuidance) {
        args.push('--append-system-prompt', this.opts.systemGuidance);
      }
    }
    const how = starting(cli.path, args);
    return {
      cmd: how.cmd,
      args: how.args,
      env: { ...how.env, ...(this.spec.env ? this.spec.env(cli.path) : {}) },
      options: how.options,
    };
  }

  async start(): Promise<AgentSessionInfo> {
    return this.open();
  }

  getVerifiedUpstreamSessionId(): string | null {
    return this.sessionId;
  }

  async open(): Promise<AgentSessionInfo> {
    const launch = this.resolveLaunch();
    const extraEnv: Record<string, string> = {
      ...agentDefaults(this.opts.agent, process.env),
      ...(this.opts.env ?? {}),
      ...launch.env,
      JOY_MEDIA_AGENT_NAME: this.spec.label,
    };

    const env = sanitizeChildEnv(this.opts.agent, process.env, extraEnv);
    const isCodex = this.opts.agent === 'codex';
    const isClaude = this.opts.agent === 'claude';

    if (isCodex && this.opts.systemGuidance) {
      env['CODEX_CONFIG'] = JSON.stringify(
        codexSessionConfig(this.opts.systemGuidance, { path: env['PATH'] }),
      );
    }

    const child = spawn(launch.cmd, launch.args, {
      ...launch.options,
      ...OWN_GROUP,
      cwd: this.opts.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stderr?.on('data', (d: Buffer | string) => {
      this.stderr = (this.stderr + String(d)).slice(-16_000);
    });
    LIVE.add(this);
    child.once('exit', (code) => {
      LIVE.delete(this);
      this.exited = { code };
      this.opts.onExit?.({ code, stderr: this.stderr });
    });
    child.once('error', () => {});

    if (!child.stdin || !child.stdout) {
      this.close({ now: true });
      throw new Error(`${this.spec.label} did not attach stdio pipes.`);
    }

    const remotePlanOnly = this.opts.remotePlanOnly === true;

    try {
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );

      this.conn = acp
        .client({ name: CLIENT_INFO.name })
        .onRequest(acp.methods.client.fs.writeTextFile, async (ctx) => {
          if (remotePlanOnly) {
            throw acp.RequestError.methodNotFound(acp.methods.client.fs.writeTextFile);
          }
          const target = String((ctx.params as { path?: unknown })?.path ?? '');
          const verdict = evaluateProtectedProjectFileAccess(target, 'write');
          if (verdict.blocked) {
            this.opts.onProtectedFileRejected?.({
              target,
              reason: verdict.reason ?? PROTECTED_PROJECT_FILE_GUIDANCE,
            });
            throw acp.RequestError.invalidParams(
              { code: verdict.code, target, recommendedTools: verdict.recommendedTools },
              verdict.reason ?? PROTECTED_PROJECT_FILE_GUIDANCE,
            );
          }
          throw acp.RequestError.methodNotFound(acp.methods.client.fs.writeTextFile);
        })
        .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
          if (remotePlanOnly || this.opts.answerOnly) {
            return { outcome: { outcome: 'cancelled' } };
          }
          const params = ctx.params as unknown as Record<string, unknown>;
          const protectedTarget = findProtectedStorageInPermission(params);
          if (protectedTarget !== null) {
            this.opts.onProtectedFileRejected?.({
              target: protectedTarget,
              reason: PROTECTED_PROJECT_FILE_GUIDANCE,
            });
            const rejectId = rejectOption(
              params as { options?: readonly { kind?: string; optionId?: string }[] },
            );
            return rejectId
              ? { outcome: { outcome: 'selected', optionId: rejectId } }
              : { outcome: { outcome: 'cancelled' } };
          }
          const optionId =
            this.opts.onPermission !== undefined
              ? await this.opts.onPermission(params)
              : this.spec.approve
                ? allowOption(
                    params as { options?: readonly { kind?: string; optionId: string }[] },
                  )
                : rejectOption(
                    params as { options?: readonly { kind?: string; optionId?: string }[] },
                  );
          return optionId
            ? { outcome: { outcome: 'selected', optionId } }
            : { outcome: { outcome: 'cancelled' } };
        })
        .onRequest(acp.methods.client.elicitation.create, async (ctx) => {
          if (remotePlanOnly) return { action: 'decline' };
          const params = ctx.params as unknown as Record<string, unknown>;
          const questions = formQuestions(params);
          if (!questions || !this.opts.onQuestion) return { action: 'decline' };
          const answers = await this.opts.onQuestion({
            message: typeof params['message'] === 'string' ? params['message'] : '',
            toolCallId: typeof params['toolCallId'] === 'string' ? params['toolCallId'] : null,
            questions,
          });
          return answers
            ? { action: 'accept', content: formContent(questions, answers) }
            : { action: 'decline' };
        })
        .onNotification(acp.methods.client.session.update, (ctx) => {
          const rawUpdate = ctx.params.update as unknown as Record<string, unknown>;
          const update = withToolKind(rawUpdate, this.spec.toolKinds);
          const updateKind = String(update['sessionUpdate'] ?? '');
          this.heard = Date.now();
          if (this.replaying) return;
          if (SPOKE.has(updateKind)) this.spoke = true;
          const phase = agentPhase(update);
          if (phase) this.phase = phase;
          if (updateKind === 'compaction_update') return;
          if (isCodex) {
            const refused = codexServiceError(update);
            if (refused) {
              this.refused = refused;
              return;
            }
          }
          const outUpdate = update['configOptions']
            ? { ...update, configOptions: distinctOptions(update['configOptions']) }
            : update;
          this.opts.onUpdate?.(outUpdate);
          if (isCodex) {
            const notice = codexNotice(update);
            if (notice && notice['title'] !== this.lastNotice) {
              this.lastNotice = String(notice['title']);
              this.opts.onUpdate?.(notice);
            }
          }
        })
        .connect(stream);

      const init = (await this.conn.agent
        .request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: (remotePlanOnly
            ? REMOTE_PLAN_ONLY_CLIENT_CAPABILITIES
            : CLIENT_CAPABILITIES) as unknown as acp.ClientCapabilities,
          clientInfo: CLIENT_INFO,
        })
        .catch((e) => {
          throw signInError(this.spec.label, e, { own: this.spec.login === null });
        })) as unknown as Record<string, unknown>;

      const caps = (init['agentCapabilities'] as Record<string, unknown> | undefined) ?? {};
      const sessionCaps =
        (caps['sessionCapabilities'] as Record<string, unknown> | undefined) ?? {};

      if (remotePlanOnly) {
        const capsMeta = (caps['_meta'] as Record<string, unknown> | undefined) ?? {};
        const initMetaObj = (init['_meta'] as Record<string, unknown> | undefined) ?? {};
        const joyMeta = (capsMeta['joyMedia'] ?? initMetaObj['joyMedia']) as
          Record<string, unknown> | undefined;
        const agentEnforcesRepliesOnly =
          this.opts.verifiedAgentToolRestriction === true ||
          caps['toolsDisabled'] === true ||
          joyMeta?.['repliesOnlyEnforced'] === true ||
          initMetaObj['repliesOnlyEnforced'] === true;
        if (!agentEnforcesRepliesOnly) {
          throw Object.assign(
            new Error(
              `${this.spec.label} does not advertise verified agent-side tool restriction for replies-only remote execution.`,
            ),
            { code: 'remote-policy-unsupported' },
          );
        }
      }

      const denyRules = keyFileRules(
        [...(this.opts.appHomes ?? []), join(homedir(), '.joy-media')],
        [this.opts.cwd, ...(this.opts.projectDirs ?? [])],
      );

      const baseMeta: Record<string, unknown> = {
        ...(isClaude
          ? {
              ...(this.opts.systemGuidance && !remotePlanOnly
                ? { systemPrompt: { append: this.opts.systemGuidance } }
                : {}),
              claudeCode: {
                options: {
                  ...(this.opts.forget ? { persistSession: false } : {}),
                  settings: {
                    permissions: { deny: remotePlanOnly ? ['*'] : denyRules },
                  },
                },
              },
            }
          : {}),
        ...(remotePlanOnly ? { joyMedia: { policy: 'replies-only', toolsDisabled: true } } : {}),
      };

      const sessionParams: Record<string, unknown> = {
        cwd: this.opts.cwd,
        mcpServers: remotePlanOnly ? [] : this.opts.mcpServers ? [...this.opts.mcpServers] : [],
        ...(Object.keys(baseMeta).length > 0 ? { _meta: baseMeta } : {}),
      };

      const authMethods = (init['authMethods'] as Array<{ id?: string }> | undefined) ?? [];
      if (
        !remotePlanOnly &&
        this.spec.authenticate &&
        authMethods.some((m) => m.id === this.spec.authenticate)
      ) {
        await this.conn.agent
          .request(acp.methods.agent.authenticate, { methodId: this.spec.authenticate })
          .catch((e) => {
            throw signInError(this.spec.label, e, { own: this.spec.login === null });
          });
      }

      const allowNewFallback = this.opts.allowNewFallback ?? true;
      let session: Record<string, unknown> | null = null;
      if (this.opts.resume) {
        const requestedResumeId = this.opts.resume;
        if (sessionCaps['resume']) {
          this.replaying = true;
          let resumeResult:
            | { readonly ok: true; readonly value: Record<string, unknown> }
            | { readonly ok: false; readonly error: unknown };
          try {
            resumeResult = await this.conn.agent
              .request(acp.methods.agent.session.resume, {
                ...sessionParams,
                sessionId: requestedResumeId,
              } as unknown as acp.ResumeSessionRequest)
              .then(
                (r) => ({ ok: true as const, value: r as unknown as Record<string, unknown> }),
                (err) => ({ ok: false as const, error: err }),
              );
          } finally {
            this.replaying = false;
          }
          if (resumeResult.ok) {
            const returnedId =
              typeof resumeResult.value?.['sessionId'] === 'string' &&
              resumeResult.value['sessionId'].trim().length > 0
                ? resumeResult.value['sessionId'].trim()
                : requestedResumeId;
            if (returnedId !== requestedResumeId) {
              if (!allowNewFallback) {
                throw Object.assign(
                  new Error(`${this.spec.label} resumed a different session than requested.`),
                  { code: 'exact-resume-mismatch' },
                );
              }
              session = null;
            } else {
              session = { ...resumeResult.value, sessionId: requestedResumeId };
            }
          } else if (!allowNewFallback) {
            throw Object.assign(
              new Error(`${this.spec.label} declined to resume the pinned session.`),
              { code: 'exact-resume-failed', cause: resumeResult.error },
            );
          }
        } else if (caps['loadSession']) {
          this.replaying = true;
          let loadResult:
            | { readonly ok: true; readonly value: Record<string, unknown> }
            | { readonly ok: false; readonly error: unknown };
          try {
            loadResult = await this.conn.agent
              .request(acp.methods.agent.session.load, {
                ...sessionParams,
                sessionId: requestedResumeId,
              } as unknown as acp.LoadSessionRequest)
              .then(
                (r) => ({ ok: true as const, value: r as unknown as Record<string, unknown> }),
                (err) => ({ ok: false as const, error: err }),
              );
          } finally {
            this.replaying = false;
          }
          if (loadResult.ok) {
            const returnedId =
              typeof loadResult.value?.['sessionId'] === 'string' &&
              loadResult.value['sessionId'].trim().length > 0
                ? loadResult.value['sessionId'].trim()
                : requestedResumeId;
            if (returnedId !== requestedResumeId) {
              if (!allowNewFallback) {
                throw Object.assign(
                  new Error(`${this.spec.label} loaded a different session than requested.`),
                  { code: 'exact-resume-mismatch' },
                );
              }
              session = null;
            } else {
              session = { ...loadResult.value, sessionId: requestedResumeId };
            }
          } else if (!allowNewFallback) {
            throw Object.assign(
              new Error(`${this.spec.label} declined to load the pinned session.`),
              { code: 'exact-resume-failed', cause: loadResult.error },
            );
          }
        } else if (!allowNewFallback) {
          throw Object.assign(
            new Error(
              `${this.spec.label} does not advertise session/resume or loadSession capability.`,
            ),
            { code: 'exact-resume-unsupported' },
          );
        }
      }

      const resumed = Boolean(session);
      if (!session) {
        if (this.opts.resume && !allowNewFallback) {
          throw Object.assign(
            new Error(`${this.spec.label} could not restore the exact session.`),
            { code: 'exact-resume-failed' },
          );
        }
        session = (await this.conn.agent
          .request(acp.methods.agent.session.new, sessionParams as unknown as acp.NewSessionRequest)
          .catch((e) => {
            throw signInError(this.spec.label, e, { own: this.spec.login === null });
          })) as unknown as Record<string, unknown>;
      }

      this.sessionId = String(session['sessionId']);
      this.deletable = Boolean(sessionCaps['delete']);
      const initMeta = init['_meta'] as { steering?: { supported?: boolean } } | undefined;

      this.info = {
        sessionId: this.sessionId,
        resumed,
        agentInfo: (init['agentInfo'] as Record<string, unknown> | null) ?? null,
        configOptions: distinctOptions(session['configOptions']),
        promptCapabilities: (caps['promptCapabilities'] as Record<string, unknown> | null) ?? null,
        steering: initMeta?.steering?.supported === true,
        agentCapabilities: caps,
        sessionCapabilities: sessionCaps,
      };
      return this.info;
    } catch (error) {
      this.close({ now: true });
      throw error;
    }
  }

  async prompt(blocks: readonly Record<string, unknown>[]): Promise<string> {
    if (!this.sessionId || !this.conn) throw new Error('The ACP session has not started.');
    this.refused = null;
    this.lastNotice = null;
    this.spoke = false;
    this.heard = Date.now();
    this.phase = null;

    let stalled = false;
    const stallMs = this.opts.stallMs ?? MODEL_STALL_MS;
    let giveUp: (err: Error) => void = () => {};
    const gaveUp = new Promise<never>((_, fail) => {
      giveUp = fail;
    });
    gaveUp.catch(() => {});

    const watch = setInterval(
      () => {
        if (stalled || this.phase !== 'model_requesting' || Date.now() - this.heard < stallMs)
          return;
        stalled = true;
        void this.cancel();
        const minutes = Math.max(1, Math.round(stallMs / 60_000));
        setTimeout(() => {
          giveUp(
            Object.assign(
              new Error(
                `${this.spec.label} heard nothing back from its model for ${minutes} minute${minutes === 1 ? '' : 's'}.`,
              ),
              { code: 'agent-stalled' },
            ),
          );
        }, 10_000).unref?.();
      },
      Math.min(15_000, Math.max(50, stallMs / 4)),
    );
    watch.unref?.();

    const asking = this.conn.agent
      .request(acp.methods.agent.session.prompt, {
        sessionId: this.sessionId,
        prompt: blocks as unknown as acp.ContentBlock[],
      })
      .catch((e) => {
        throw signInError(this.spec.label, e, { own: this.spec.login === null });
      });

    const result = (await Promise.race([asking, gaveUp]).finally(() =>
      clearInterval(watch),
    )) as unknown as Record<string, unknown>;

    const stopReason = String(result['stopReason'] ?? 'end_turn');
    if (stalled && stopReason === 'cancelled') {
      throw Object.assign(new Error(`${this.spec.label} stalled waiting for model response.`), {
        code: 'agent-stalled',
      });
    }
    const refused = this.refused as { message: string; status: number | null } | null;
    if (refused !== null) {
      throw new Error(refused.message);
    }
    if (stopReason === 'end_turn' && !this.spoke) {
      throw Object.assign(new Error(`${this.spec.label} ended its turn without replying.`), {
        code: 'empty-turn',
      });
    }
    return stopReason;
  }

  async steer(blocks: readonly Record<string, unknown>[]): Promise<string> {
    if (!this.sessionId || !this.conn || !this.info?.steering) return 'failed';
    const r = (await this.conn.agent
      .request('_session/steering', { sessionId: this.sessionId, prompt: blocks })
      .catch(() => null)) as { outcome?: unknown } | null;
    return typeof r?.outcome === 'string' ? r.outcome : 'failed';
  }

  async cancel(): Promise<void> {
    if (this.sessionId && this.conn) {
      await this.conn.agent
        .notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId })
        .catch(() => {});
    }
  }

  async setConfigOption(configId: string, value: string): Promise<Record<string, unknown> | null> {
    if (!this.sessionId || !this.conn) throw new Error('The ACP session has not started.');
    const { resolvedConfigId, resolvedValue } = resolveAcpConfigOptionValue(
      this.info?.configOptions,
      configId,
      value,
    );
    try {
      const r = (await this.conn.agent
        .request(acp.methods.agent.session.setConfigOption, {
          sessionId: this.sessionId,
          configId: resolvedConfigId,
          value: resolvedValue,
        })
        .catch((e) => {
          throw errorCause(e);
        })) as unknown as Record<string, unknown>;
      if (r?.['configOptions']) {
        const nextOptions = distinctOptions(r['configOptions']);
        if (this.info) {
          this.info = { ...this.info, configOptions: nextOptions };
        }
        return { ...r, configOptions: nextOptions };
      }
      return r;
    } catch (primaryErr) {
      if (configId === 'model') {
        const fallback = (await this.conn.agent
          .request('session/set_model', {
            sessionId: this.sessionId,
            modelId: resolvedValue,
          })
          .catch(() => null)) as Record<string, unknown> | null;
        if (fallback !== null) return fallback;
      }
      throw primaryErr;
    }
  }

  ended(ms = 3000): Promise<void> {
    const child = this.child;
    if (!child || this.exited || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise<void>((done) => {
      child.once('exit', () => done());
      setTimeout(done, ms).unref?.();
    });
  }

  close({ now = false } = {}): void {
    const end = (): void => {
      LIVE.delete(this);
      try {
        this.conn?.close();
      } catch {
        /* already closed */
      }
      stopTree(this.child);
      if (this.tempSettingsFile) {
        const tmpFile = this.tempSettingsFile;
        this.tempSettingsFile = null;
        try {
          rmSync(tmpFile, { force: true });
        } catch {
          /* ignore cleanup failure */
        }
      }
    };
    const id = this.opts.forget && this.deletable && !this.exited ? this.sessionId : null;
    if (!id || now || !this.conn) {
      end();
      return;
    }
    this.sessionId = null;
    const waited = new Promise<void>((done) => {
      setTimeout(done, 5000).unref?.();
    });
    void Promise.race([
      this.conn.agent.request(acp.methods.agent.session.delete, { sessionId: id }).catch(() => {}),
      waited,
    ]).finally(end);
  }
}

export const OWN_GROUP: SpawnOptions = windows ? {} : { detached: true };

/**
 * Stops an agent child process and its entire descendant tree (`taskkill /T /F` on Windows,
 * negative-PID process group signal on macOS/Linux).
 */
export function stopTree(child: ChildProcess | null | undefined, { win = windows } = {}): void {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (win) {
    try {
      const taskkill = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      }).once('error', () => {
        try {
          child.kill();
        } catch {
          /* gone */
        }
      });
      return;
    } catch {
      /* fall through to direct kill */
    }
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
      return;
    } catch {
      /* fall through to direct kill */
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    /* already gone */
  }
}

const LIVE = new Set<AgentSession>();

export function closeEverySession(): void {
  for (const session of [...LIVE]) {
    session.close({ now: true });
  }
}

process.once('exit', closeEverySession);
