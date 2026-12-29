import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  canonicalizeAcpModelId,
  isSyntheticOrInvalidUpstreamSessionId,
} from '../../store/acp-bindings.js';
import {
  AGENTS,
  codexLaunchEnv,
  keyFileRules,
  resolveAgentCli,
  sanitizeChildEnv,
  stopTree,
  type AcpConfigOption,
  type AcpMcpServerDescriptor,
  type AgentSessionInfo,
  type ExternalAcpAgentId,
} from './vendor/openfilm/agents.js';

export type CliStreamAgentId = 'claude' | 'qwen' | 'codex';

export function isCliStreamAgentId(id: string): id is CliStreamAgentId {
  return id === 'claude' || id === 'qwen' || id === 'codex';
}

export interface CliStreamSpawnAuditInfo {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly envKeys: readonly string[];
  readonly usedShellFallback: boolean;
}

export interface CliStreamSessionOptions {
  readonly agent: CliStreamAgentId;
  readonly cwd: string;
  readonly mcpServers?: readonly AcpMcpServerDescriptor[] | undefined;
  readonly systemGuidance?: string | undefined;
  readonly appHomes?: readonly (string | undefined)[] | undefined;
  readonly projectDirs?: readonly (string | undefined)[] | undefined;
  /** Optional durable upstream session ID to restore on the next CLI invocation. */
  readonly resumeSessionId?: string | null | undefined;
  /**
   * When true, `prompt()` MUST pass `--resume <resumeSessionId>` and verify the CLI confirms
   * the exact same `session_id` (failing closed instead of silently starting a new session).
   */
  readonly requireExactResume?: boolean | undefined;
  /**
   * Enforces strict zero-tool execution for remote Telegram turns:
   * `--tools ""`, `--permission-mode dont_ask`, `--strict-mcp-config` with an empty MCP config,
   * isolated `--setting-sources user` + deny-all/no-hooks `--settings`, zero JOY MCP, no shell
   * fallback, strict per-attempt initialization/evidence verification, and assistant-text-only
   * collection.
   */
  readonly remotePlanOnly?: boolean | undefined;
  /**
   * Optional system prompt override used only in `remotePlanOnly` mode (e.g., structured JSON
   * edit-planning instructions while preserving the exact zero-tool / closed-MCP process boundary).
   */
  readonly remoteSystemPromptOverride?: string | undefined;
  /** Optional allowlisted executable override (primarily for isolated offline tests). */
  readonly cliPathOverride?: string | undefined;
  readonly pathDirs?: readonly string[] | undefined;
  readonly home?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly onSpawnAudit?: ((info: CliStreamSpawnAuditInfo) => void) | undefined;
  readonly onUpdate?: ((update: Record<string, unknown>) => void) | undefined;
  readonly onExit?:
    ((info: { readonly code: number | null; readonly stderr: string }) => void) | undefined;
}

export type CliStreamAttemptState =
  'idle' | 'spawning' | 'initialized' | 'streaming' | 'completed' | 'failed' | 'cancelled';

const DEFAULT_REMOTE_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_REMOTE_TIMEOUT_MS = 180_000;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@~+-]{0,159}$/;
const REMOTE_PLAN_ONLY_SYSTEM_PROMPT =
  'You are continuing this JOY Media conversation via Telegram in replies-only text mode. All tools, memory tools, shell commands, file edits, and MCP servers are disabled for this turn. Reply directly in plain text without attempting any tool calls.';

/** Cache audited native Qwen CLI `--version` probes by (path + mtime + size) for offline safety. */
const verifiedQwenBinaryCache = new Map<
  string,
  { readonly ok: boolean; readonly version?: string }
>();

function normalizePermissionModeValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase().replace(/[_-]/g, '');
  return normalized.length > 0 ? normalized : null;
}

function normalizeRemoteModelKey(agent: CliStreamAgentId, raw: string): string {
  return canonicalizeAcpModelId(agent, raw).toLowerCase();
}

/**
 * Verifies the resolved Qwen CLI binary before spawning a restricted remote turn:
 * - Rejects missing or non-file paths.
 * - Rejects Windows batch shims that would require cmd.exe shell fallback (cannot preserve `""`).
 * - For native compiled executables (`.exe` / binary without JS target), independently verifies
 *   audited Qwen Code 1.x `--version` output offline before launching a turn.
 */
function verifyRemoteQwenExecutableBoundary(cliPath: string): void {
  let stats;
  try {
    stats = statSync(cliPath);
  } catch {
    throw Object.assign(new Error('Qwen Code executable is not accessible.'), {
      code: 'not-installed',
    });
  }
  if (!stats.isFile()) {
    throw Object.assign(new Error('Qwen Code path is not an executable file.'), {
      code: 'remote-policy-unsupported',
    });
  }
  const resolvedJs = resolveWindowsNpmCmdToJs(cliPath);
  const isFallbackBatch =
    process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cliPath) && resolvedJs === null;
  if (isFallbackBatch) {
    throw Object.assign(
      new Error(
        'Qwen Code executable requires cmd.exe shell fallback and cannot guarantee empty-argument tool restriction.',
      ),
      { code: 'remote-policy-unsupported' },
    );
  }
  // Native compiled binary check: skip for JS/script shims (used in offline fixtures / npm installs)
  // and independently check native `.exe` / ELF / Mach-O binary version via `--version`.
  const isScript = /\.(?:c|m)?js$/i.test(cliPath) || resolvedJs !== null;
  if (!isScript && (process.platform !== 'win32' || /\.exe$/i.test(cliPath))) {
    const cacheKey = `${cliPath}|${stats.mtimeMs}|${stats.size}`;
    let cached = verifiedQwenBinaryCache.get(cacheKey);
    if (cached === undefined) {
      try {
        const out = execFileSync(cliPath, ['--version'], {
          timeout: 5000,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        }).trim();
        const ok = /\b1\.\d+\.\d+/.test(out);
        cached = ok ? { ok: true, version: out.slice(0, 64) } : { ok: false };
      } catch {
        cached = { ok: false };
      }
      verifiedQwenBinaryCache.set(cacheKey, cached);
    }
    if (!cached.ok) {
      throw Object.assign(
        new Error('Qwen Code executable version could not be verified for restricted remote mode.'),
        { code: 'remote-policy-unsupported' },
      );
    }
  }
}

function writeTempJsonFile(prefix: string, payload: Record<string, unknown>): string {
  const dir = join(tmpdir(), 'joy-media-acp-mcp');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${prefix}-${randomUUID().slice(0, 12)}.json`);
  writeFileSync(file, JSON.stringify(payload, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  return file;
}

function writeTempMcpConfig(
  mcpServers: readonly AcpMcpServerDescriptor[] | undefined,
): string | null {
  if (!mcpServers || mcpServers.length === 0) return null;
  const servers: Record<string, Record<string, unknown>> = {};
  for (const srv of mcpServers) {
    if (srv.type === 'http' || srv.type === 'sse') {
      const headers: Record<string, string> = {};
      for (const h of srv.headers ?? []) headers[h.name] = h.value;
      servers[srv.name] = {
        type: srv.type,
        url: srv.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    } else if (srv.type === 'stdio' && srv.command) {
      const env: Record<string, string> = {};
      for (const e of srv.env ?? []) env[e.name] = e.value;
      servers[srv.name] = {
        type: 'stdio',
        command: srv.command,
        args: [...(srv.args ?? [])],
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    }
  }
  if (Object.keys(servers).length === 0) return null;
  return writeTempJsonFile('mcp', { mcpServers: servers });
}

function writeEmptyMcpConfig(): string {
  return writeTempJsonFile('mcp-empty', { mcpServers: {} });
}

function writeTempSettingsConfig(denyRules: readonly string[]): string | null {
  if (denyRules.length === 0) return null;
  return writeTempJsonFile('settings', { permissions: { deny: denyRules } });
}

function writeRemotePlanOnlySettingsConfig(): string {
  return writeTempJsonFile('settings-remote-plan-only', {
    permissions: {
      deny: ['*'],
      defaultMode: 'dont_ask',
    },
    disableAllHooks: true,
    hooks: {},
    enableAllProjectMcpServers: false,
    enabledMcpjsonServers: [],
    enabledPlugins: {},
  });
}

/**
 * Resolves a standard npm `.cmd` shim on Windows directly to its target `.js` script so we spawn
 * `process.execPath` directly without ever invoking `cmd.exe`.
 */
function resolveWindowsNpmCmdToJs(cmdPath: string): string | null {
  if (process.platform !== 'win32' || !/\.cmd$/i.test(cmdPath)) return null;
  try {
    const content = readFileSync(cmdPath, 'utf8');
    const match = /"%~?dp0%?\\([^"\r\n]+\.(?:c|m)?js)"/i.exec(content);
    if (!match?.[1]) return null;
    const candidate = resolve(dirname(cmdPath), match[1]);
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/** Quotes a fixed flag or path token for `cmd.exe /d /s /c` with `windowsVerbatimArguments: true`. */
function winCmdSafeArg(arg: string): string {
  return `"${arg.replace(/"/g, '""').replace(/%/g, '"^%"')}"`;
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function flattenPromptBlocks(blocks: readonly Record<string, unknown>[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      parts.push(block['text']);
    }
  }
  return parts.join('\n\n').trim();
}

/**
 * Lightweight zero-download session adapter for CLIs that ship native JSON streaming (`claude` with
 * CCSwitch proxy, `qwen` 1.0+, and `codex exec --json`) without requiring bulky external npm
 * wrapper packages. Emits the exact same `sessionUpdate` events as OpenFilm's `AgentSession`.
 */
function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (
          entry &&
          typeof entry === 'object' &&
          typeof (entry as Record<string, unknown>)['text'] === 'string'
        ) {
          return String((entry as Record<string, unknown>)['text']);
        }
        return '';
      })
      .filter((s) => s.length > 0)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if (typeof rec['text'] === 'string') return rec['text'];
    if (typeof rec['output'] === 'string') return rec['output'];
  }
  return '';
}

function isProcessPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

const SHELL_TOOL_NAME_RE =
  /^(?:bash|sh|shell|powershell|pwsh|cmd|run_shell_command|run_command|execute_command|exec_command|terminal)$/i;

/**
 * Determines whether a `tool_result` from a CLI coding harness (Qwen Code / Claude Code)
 * represents a background shell command whose child process is still running (`BUG-P11-JC-07`).
 * Prevents premature `completed` notifications before the background process exits.
 */
export function isBackgroundToolResultStillRunning(options: {
  readonly requestedBackground: boolean;
  readonly rawOutput: unknown;
  readonly toolName?: string | undefined;
  readonly checkPidAlive?: ((pid: number) => boolean) | undefined;
}): boolean {
  if (
    !options.requestedBackground &&
    typeof options.toolName === 'string' &&
    !SHELL_TOOL_NAME_RE.test(options.toolName.trim())
  ) {
    return false;
  }
  const text = extractToolResultText(options.rawOutput);
  const indicatesBackgroundStart =
    options.requestedBackground ||
    /\b(?:started|running|launched)\s+in\s+(?:the\s+)?background\b|\bbackground\s+(?:task|process|shell|job|command)\s+(?:started|launched|id|pid)\b/i.test(
      text,
    );
  if (!indicatesBackgroundStart) return false;
  const indicatesExited =
    /\b(?:exited\s+with|exit\s+code\s*[:=]?\s*\d+|process\s+(?:exited|ended|finished|completed)|completed\s+with\s+exit|terminated)\b/i.test(
      text,
    );
  if (indicatesExited) return false;
  const pidMatch = /\bpid\s*[:=#]?\s*(\d{2,9})\b/i.exec(text);
  const pid = pidMatch ? Number(pidMatch[1]) : undefined;
  if (pid !== undefined) {
    const checkAlive = options.checkPidAlive ?? isProcessPidAlive;
    return checkAlive(pid);
  }
  return true;
}

export class CliStreamSession {
  readonly opts: CliStreamSessionOptions;
  readonly spec = AGENTS['claude'];
  sessionId: string | null = null;
  info: AgentSessionInfo | null = null;
  stderr = '';
  child: ChildProcess | null = null;
  exited: { code: number | null } | null = null;
  private selectedModel: string | null = null;
  private selectedReasoningEffort: 'off' | 'low' | 'medium' | 'high' | null = null;
  private verifiedUpstreamSessionId: string | null = null;
  private observedModel: string | null = null;
  private observedInitModel: string | null = null;
  private observedModels: string[] = [];
  private sawAmbiguousModel = false;
  private attemptState: CliStreamAttemptState = 'idle';
  private lastCollectedText = '';
  private sawUnexpectedToolUse = false;
  private sawNonEmptyRemoteTools = false;
  private sawInitEvent = false;
  private upstreamStarted = false;
  private cancelled = false;
  private mcpConfigFile: string | null = null;
  private settingsConfigFile: string | null = null;

  constructor(opts: CliStreamSessionOptions) {
    this.opts = opts;
    this.spec = AGENTS[opts.agent as ExternalAcpAgentId];
    if (
      opts.resumeSessionId &&
      !isSyntheticOrInvalidUpstreamSessionId(opts.resumeSessionId, opts.agent)
    ) {
      this.verifiedUpstreamSessionId = opts.resumeSessionId;
      this.sessionId = opts.resumeSessionId;
    }
  }

  getVerifiedUpstreamSessionId(): string | null {
    return this.verifiedUpstreamSessionId;
  }

  getObservedModel(): string | null {
    return this.observedModel;
  }

  getObservedInitModel(): string | null {
    return this.observedInitModel;
  }

  getObservedModels(): readonly string[] {
    return [...this.observedModels];
  }

  didObserveAmbiguousModel(): boolean {
    return this.sawAmbiguousModel;
  }

  getAttemptState(): CliStreamAttemptState {
    return this.attemptState;
  }

  didReceiveValidInit(): boolean {
    return this.sawInitEvent;
  }

  getSelectedModel(): string | null {
    return this.selectedModel;
  }

  getSelectedReasoningEffort(): 'off' | 'low' | 'medium' | 'high' | null {
    return this.selectedReasoningEffort;
  }

  getCollectedText(): string {
    return this.lastCollectedText;
  }

  didObserveUnexpectedToolUse(): boolean {
    return this.sawUnexpectedToolUse;
  }

  didSeeNonEmptyRemoteTools(): boolean {
    return this.sawNonEmptyRemoteTools;
  }

  wasUpstreamStarted(): boolean {
    return this.upstreamStarted;
  }

  private resolveCliPath(): string | null {
    if (this.opts.cliPathOverride) {
      return existsSync(this.opts.cliPathOverride) ? this.opts.cliPathOverride : null;
    }
    const cli = resolveAgentCli(this.opts.agent, {
      ...(this.opts.pathDirs ? { pathDirs: this.opts.pathDirs } : {}),
      ...(this.opts.home ? { home: this.opts.home } : {}),
    });
    return cli?.path ?? null;
  }

  private cleanupTempFiles(): void {
    if (this.mcpConfigFile && existsSync(this.mcpConfigFile)) {
      try {
        rmSync(this.mcpConfigFile, { force: true });
      } catch {
        // Ignore temp file cleanup errors.
      }
      this.mcpConfigFile = null;
    }
    if (this.settingsConfigFile && existsSync(this.settingsConfigFile)) {
      try {
        rmSync(this.settingsConfigFile, { force: true });
      } catch {
        // Ignore temp file cleanup errors.
      }
      this.settingsConfigFile = null;
    }
  }

  async start(): Promise<AgentSessionInfo> {
    const cliPath = this.resolveCliPath();
    if (!cliPath) {
      throw Object.assign(new Error(`${this.spec.label} is not installed on this computer.`), {
        code: 'not-installed',
      });
    }
    if (this.opts.remotePlanOnly) {
      if (this.opts.agent !== 'qwen') {
        throw Object.assign(
          new Error(
            `${this.spec.label} does not support verified replies-only CLI remote execution.`,
          ),
          { code: 'remote-policy-unsupported' },
        );
      }
      verifyRemoteQwenExecutableBoundary(cliPath);
    }
    if (!this.sessionId) {
      this.sessionId = `${this.opts.agent}-${randomUUID().slice(0, 10)}`;
    }
    this.exited = null;
    this.info = {
      sessionId: this.sessionId,
      resumed: false,
      agentInfo: { name: this.spec.label, transport: 'cli-stream-json', cliPath },
      configOptions: null,
      promptCapabilities: { image: false },
      steering: false,
    };
    return this.info;
  }

  async setConfigOption(id: string, value: string): Promise<AcpConfigOption[] | null> {
    const trimmed = value.trim();
    if (id === 'model' && trimmed.length > 0) {
      if (this.opts.remotePlanOnly && !SAFE_MODEL_RE.test(trimmed)) {
        throw Object.assign(new Error('Invalid ACP model identifier.'), { code: 'invalid-model' });
      }
      this.selectedModel = trimmed;
    } else if (
      (id === 'reasoningEffort' || id === 'reasoning_effort' || id === 'effort') &&
      (trimmed === 'off' || trimmed === 'low' || trimmed === 'medium' || trimmed === 'high')
    ) {
      this.selectedReasoningEffort = trimmed;
    }
    return null;
  }

  async steer(_blocks: readonly Record<string, unknown>[]): Promise<'injected' | 'unsupported'> {
    return 'unsupported';
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    if (this.child) {
      stopTree(this.child);
      this.child = null;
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

  close(_opts?: { now?: boolean }): void {
    this.cancelled = true;
    if (this.child) {
      stopTree(this.child);
      this.child = null;
    }
    this.cleanupTempFiles();
    this.exited = { code: 0 };
  }

  async prompt(blocks: readonly Record<string, unknown>[]): Promise<string> {
    const cliPath = this.resolveCliPath();
    if (!cliPath) {
      throw Object.assign(new Error(`${this.spec.label} is not installed on this computer.`), {
        code: 'not-installed',
      });
    }

    const promptText = flattenPromptBlocks(blocks);
    if (promptText.length === 0) {
      if (this.opts.remotePlanOnly) {
        throw Object.assign(new Error('Prompt text is empty.'), { code: 'empty-turn' });
      }
      return 'end_turn';
    }

    const remotePlanOnly = this.opts.remotePlanOnly === true;
    const requireExactResume = this.opts.requireExactResume === true;
    const expectedResumeId = requireExactResume
      ? (this.opts.resumeSessionId ?? this.verifiedUpstreamSessionId)
      : null;

    if (requireExactResume) {
      if (
        !expectedResumeId ||
        isSyntheticOrInvalidUpstreamSessionId(expectedResumeId, this.opts.agent)
      ) {
        throw Object.assign(
          new Error('Exact resume requires a verified non-synthetic upstream session ID.'),
          { code: 'exact-resume-failed' },
        );
      }
    }

    if (remotePlanOnly) {
      if (this.opts.agent !== 'qwen') {
        throw Object.assign(
          new Error(
            `${this.spec.label} does not support verified replies-only CLI remote execution.`,
          ),
          { code: 'remote-policy-unsupported' },
        );
      }
      verifyRemoteQwenExecutableBoundary(cliPath);
    }

    this.cancelled = false;
    this.stderr = '';
    this.lastCollectedText = '';
    this.sawUnexpectedToolUse = false;
    this.sawNonEmptyRemoteTools = false;
    this.sawInitEvent = false;
    this.observedModel = null;
    this.observedInitModel = null;
    this.observedModels = [];
    this.sawAmbiguousModel = false;
    this.attemptState = 'spawning';
    this.upstreamStarted = false;

    this.cleanupTempFiles();

    if (remotePlanOnly) {
      this.mcpConfigFile = writeEmptyMcpConfig();
      this.settingsConfigFile = writeRemotePlanOnlySettingsConfig();
      // Independently confirm the written MCP config contains zero servers before spawn.
      try {
        const parsedEmpty = JSON.parse(readFileSync(this.mcpConfigFile, 'utf8')) as {
          mcpServers?: Record<string, unknown>;
        };
        if (
          !parsedEmpty ||
          typeof parsedEmpty.mcpServers !== 'object' ||
          parsedEmpty.mcpServers === null ||
          Object.keys(parsedEmpty.mcpServers).length !== 0
        ) {
          this.cleanupTempFiles();
          throw Object.assign(new Error('Isolated MCP config verification failed.'), {
            code: 'remote-policy-unsupported',
          });
        }
      } catch (err) {
        this.cleanupTempFiles();
        throw err;
      }
    } else {
      this.mcpConfigFile = writeTempMcpConfig(this.opts.mcpServers);
      const denyRules = keyFileRules(this.opts.appHomes ?? [], this.opts.projectDirs ?? []);
      this.settingsConfigFile =
        this.opts.agent === 'claude' || this.opts.agent === 'qwen'
          ? writeTempSettingsConfig(denyRules)
          : null;
    }

    let built: { cmd: string; args: string[]; extraEnv: Record<string, string>; stdinText: string };
    try {
      built = remotePlanOnly
        ? this.buildRemotePlanOnlyCommand(cliPath, promptText, expectedResumeId)
        : this.buildCommand(cliPath, promptText);
    } catch (error) {
      this.cleanupTempFiles();
      throw error;
    }

    const { cmd, args, extraEnv, stdinText } = built;
    const env = sanitizeChildEnv(this.opts.agent, process.env, {
      ...extraEnv,
      JOY_MEDIA_AGENT_NAME: this.spec.label,
    });

    return new Promise<string>((resolvePromise, rejectPromise) => {
      const resolvedJs = resolveWindowsNpmCmdToJs(cmd);
      let spawnCmd = cmd;
      let spawnArgs = args;
      let usedShellFallback = false;
      const spawnOpts: SpawnOptions = {
        cwd: this.opts.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      };
      if (resolvedJs) {
        spawnCmd = process.execPath;
        spawnArgs = [resolvedJs, ...args];
        if (process.versions['electron']) {
          spawnOpts.env = { ...env, ELECTRON_RUN_AS_NODE: '1' };
        }
      } else if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmd)) {
        if (remotePlanOnly) {
          this.cleanupTempFiles();
          this.attemptState = 'failed';
          rejectPromise(
            Object.assign(
              new Error(
                `${this.spec.label} cannot run in replies-only mode via cmd.exe shell fallback.`,
              ),
              { code: 'remote-policy-unsupported' },
            ),
          );
          return;
        }
        usedShellFallback = true;
        const line = [cmd, ...args].map(winCmdSafeArg).join(' ');
        spawnCmd = process.env['ComSpec'] || 'cmd.exe';
        spawnArgs = ['/d', '/s', '/c', `"${line}"`];
        spawnOpts.windowsVerbatimArguments = true;
      }

      if (remotePlanOnly) {
        const toolsIdx = spawnArgs.indexOf('--tools');
        const permIdx = spawnArgs.indexOf('--permission-mode');
        const sourcesIdx = spawnArgs.indexOf('--setting-sources');
        const validArgs =
          !usedShellFallback &&
          toolsIdx >= 0 &&
          spawnArgs[toolsIdx + 1] === '' &&
          permIdx >= 0 &&
          spawnArgs[permIdx + 1] === 'dont_ask' &&
          sourcesIdx >= 0 &&
          spawnArgs[sourcesIdx + 1] === 'user' &&
          spawnArgs.includes('--strict-mcp-config');
        if (!validArgs) {
          this.cleanupTempFiles();
          this.attemptState = 'failed';
          rejectPromise(
            Object.assign(new Error('Restricted remote CLI arguments failed verification.'), {
              code: 'remote-policy-unsupported',
            }),
          );
          return;
        }
      }

      this.opts.onSpawnAudit?.({
        cmd: spawnCmd,
        args: [...spawnArgs],
        cwd: this.opts.cwd,
        envKeys: Object.keys(spawnOpts.env ?? env).sort(),
        usedShellFallback,
      });

      const child = spawn(spawnCmd, spawnArgs, spawnOpts);
      this.child = child;
      child.once('spawn', () => {
        this.upstreamStarted = true;
      });
      child.stdin?.on('error', () => {
        // Ignore EPIPE when a child CLI exits early before consuming stdin.
      });
      child.stdin?.end(stdinText, 'utf8');

      let stdoutBuf = '';
      let emittedText = false;
      let collectedText = '';
      let collectedBytes = 0;
      let streamedTextForCurrentMessage = false;
      let streamedThinkingForCurrentMessage = false;
      let pendingParagraphBreak = false;
      let lastStreamedTextChar = '';
      let confirmedExactResumeId: string | null = null;
      let confirmedAttemptSessionId: string | null = null;
      let resumeMismatchError: string | null = null;
      let protocolFailure: { readonly code: string; readonly message: string } | null = null;
      let outputLimitExceeded = false;
      let timedOut = false;
      let settled = false;
      const maxOutputBytes = this.opts.maxOutputBytes ?? DEFAULT_REMOTE_MAX_OUTPUT_BYTES;

      const failAttemptProtocol = (code: string, message: string): void => {
        if (protocolFailure === null) {
          protocolFailure = { code, message };
        }
        this.attemptState = 'failed';
        collectedText = '';
        this.lastCollectedText = '';
        if (this.child) stopTree(this.child);
      };

      const timeoutMs =
        this.opts.timeoutMs ?? (remotePlanOnly ? DEFAULT_REMOTE_TIMEOUT_MS : undefined);
      const timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              if (this.child) {
                stopTree(this.child);
              }
            }, timeoutMs)
          : null;
      timer?.unref?.();

      const clearTimer = () => {
        if (timer) clearTimeout(timer);
      };

      const emitTextChunk = (rawText: string) => {
        if (rawText.length === 0) return;
        if (remotePlanOnly && (!this.sawInitEvent || protocolFailure !== null)) return;
        let text = rawText;
        if (pendingParagraphBreak) {
          pendingParagraphBreak = false;
          if (lastStreamedTextChar !== '\n' && !text.startsWith('\n')) {
            text = `\n\n${text}`;
          }
        }
        if (remotePlanOnly) {
          collectedBytes += Buffer.byteLength(text, 'utf8');
          if (collectedBytes > maxOutputBytes) {
            outputLimitExceeded = true;
            if (this.child) stopTree(this.child);
            return;
          }
        }
        emittedText = true;
        collectedText += text;
        this.lastCollectedText = collectedText;
        lastStreamedTextChar = text.slice(-1);
        this.opts.onUpdate?.({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        });
      };

      const codexTextLengths = new Map<string, number>();
      const codexReasoningLengths = new Map<string, number>();
      const backgroundToolCallIds = new Set<string>();
      const toolNameByCallId = new Map<string, string>();
      let lastErrorText: string | null = null;
      let sawAuthError = false;

      const captureSessionId = (rawCandidate: unknown, isInit = false) => {
        if (typeof rawCandidate !== 'string') return;
        const candidate = rawCandidate.trim();
        if (candidate.length === 0) return;
        if (requireExactResume && expectedResumeId) {
          if (candidate !== expectedResumeId) {
            resumeMismatchError = 'CLI returned a different session identifier than requested.';
            this.attemptState = 'failed';
            collectedText = '';
            this.lastCollectedText = '';
            if (this.child) stopTree(this.child);
            return;
          }
          confirmedExactResumeId = candidate;
        }
        if (remotePlanOnly) {
          if (confirmedAttemptSessionId !== null && candidate !== confirmedAttemptSessionId) {
            resumeMismatchError = 'CLI changed session identifier mid-turn.';
            this.attemptState = 'failed';
            collectedText = '';
            this.lastCollectedText = '';
            if (this.child) stopTree(this.child);
            return;
          }
          if (isInit) {
            confirmedAttemptSessionId = candidate;
          }
        }
        this.sessionId = candidate;
        if (!isSyntheticOrInvalidUpstreamSessionId(candidate, this.opts.agent)) {
          this.verifiedUpstreamSessionId = candidate;
        }
      };

      const recordObservedModel = (rawModel: unknown): string | null => {
        if (rawModel === undefined) return null;
        if (typeof rawModel !== 'string' || rawModel.trim().length === 0) {
          if (remotePlanOnly) {
            this.sawAmbiguousModel = true;
            failAttemptProtocol(
              'model-mismatch',
              `${this.spec.label} emitted a malformed or empty model identifier.`,
            );
          }
          return null;
        }
        const trimmed = rawModel.trim();
        this.observedModel = trimmed;
        this.observedModels.push(trimmed);
        if (remotePlanOnly) {
          const observedKey = normalizeRemoteModelKey(this.opts.agent, trimmed);
          if (observedKey.length === 0 || observedKey === 'unknown' || observedKey === 'default') {
            this.sawAmbiguousModel = true;
            failAttemptProtocol(
              'model-mismatch',
              `${this.spec.label} reported an unknown or ambiguous effective model identity.`,
            );
            return null;
          }
          if (this.selectedModel !== null) {
            const expectedKey = normalizeRemoteModelKey(this.opts.agent, this.selectedModel);
            if (observedKey !== expectedKey) {
              failAttemptProtocol(
                'model-mismatch',
                `${this.spec.label} reported a different model than the pinned Telegram route.`,
              );
              return null;
            }
          }
          if (this.observedInitModel !== null) {
            const initKey = normalizeRemoteModelKey(this.opts.agent, this.observedInitModel);
            if (observedKey !== initKey) {
              failAttemptProtocol(
                'model-mismatch',
                `${this.spec.label} reported conflicting models during the same turn.`,
              );
              return null;
            }
          }
        }
        return trimmed;
      };

      const captureModel = (msg: Record<string, unknown>) => {
        if ('model' in msg) {
          recordObservedModel(msg['model']);
        }
        const message = msg['message'] as Record<string, unknown> | undefined;
        if (message && typeof message === 'object' && 'model' in message) {
          recordObservedModel(message['model']);
        }
        const event = msg['event'] as Record<string, unknown> | undefined;
        const eventMessage = event?.['message'] as Record<string, unknown> | undefined;
        if (eventMessage && typeof eventMessage === 'object' && 'model' in eventMessage) {
          recordObservedModel(eventMessage['model']);
        }
      };

      const handleLine = (rawLine: string) => {
        this.upstreamStarted = true;
        if (outputLimitExceeded || resumeMismatchError || timedOut || protocolFailure !== null) {
          return;
        }
        const line = rawLine.trim();
        if (!line.startsWith('{')) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }

        const type = String(msg['type'] ?? '');
        const subtype = typeof msg['subtype'] === 'string' ? msg['subtype'] : '';

        if (remotePlanOnly && type === 'system' && subtype === 'init') {
          if (this.sawInitEvent) {
            failAttemptProtocol(
              'duplicate-init',
              `${this.spec.label} emitted duplicate initialization events during one turn.`,
            );
            return;
          }
          if (this.attemptState !== 'spawning') {
            failAttemptProtocol(
              'premature-output',
              `${this.spec.label} emitted initialization after output had already begun.`,
            );
            return;
          }

          const rawSessionId =
            typeof msg['session_id'] === 'string'
              ? msg['session_id'].trim()
              : typeof msg['thread_id'] === 'string'
                ? msg['thread_id'].trim()
                : '';
          if (
            rawSessionId.length === 0 ||
            isSyntheticOrInvalidUpstreamSessionId(rawSessionId, this.opts.agent)
          ) {
            failAttemptProtocol(
              'init-invalid',
              `${this.spec.label} initialization lacked a valid non-synthetic session identifier.`,
            );
            return;
          }
          captureSessionId(rawSessionId, true);
          if (resumeMismatchError) return;

          // Finding 1: Require explicit, empty array evidence for BOTH tools and mcp_servers.
          const initTools = msg['tools'];
          const initMcpServers = msg['mcp_servers'];
          if (
            !Array.isArray(initTools) ||
            initTools.length > 0 ||
            !Array.isArray(initMcpServers) ||
            initMcpServers.length > 0
          ) {
            this.sawNonEmptyRemoteTools = true;
            failAttemptProtocol(
              'remote-policy-breach',
              `${this.spec.label} failed to prove empty tools and MCP servers in system.init.`,
            );
            return;
          }

          // Require explicit, consistent `dont_ask` / `dontAsk` permission mode evidence.
          const hasCamelPerm = 'permissionMode' in msg && msg['permissionMode'] !== undefined;
          const hasSnakePerm = 'permission_mode' in msg && msg['permission_mode'] !== undefined;
          const camelPerm = hasCamelPerm
            ? normalizePermissionModeValue(msg['permissionMode'])
            : null;
          const snakePerm = hasSnakePerm
            ? normalizePermissionModeValue(msg['permission_mode'])
            : null;
          if (
            (hasCamelPerm && camelPerm === null) ||
            (hasSnakePerm && snakePerm === null) ||
            (camelPerm !== null && snakePerm !== null && camelPerm !== snakePerm)
          ) {
            this.sawNonEmptyRemoteTools = true;
            failAttemptProtocol(
              'remote-policy-breach',
              `${this.spec.label} reported invalid or contradictory permission mode evidence in system.init.`,
            );
            return;
          }
          const effectivePerm = camelPerm ?? snakePerm;
          if (effectivePerm !== 'dontask') {
            this.sawNonEmptyRemoteTools = true;
            failAttemptProtocol(
              'remote-policy-breach',
              `${this.spec.label} did not confirm dont_ask permission mode in system.init.`,
            );
            return;
          }

          // Finding 2: Require affirmative effective model identity in system.init.
          const initModel = recordObservedModel(msg['model']);
          if (protocolFailure !== null) return;
          if (initModel === null) {
            failAttemptProtocol(
              'model-identity-missing',
              `${this.spec.label} omitted effective model identity during initialization.`,
            );
            return;
          }
          this.observedInitModel = initModel;
          this.sawInitEvent = true;
          this.attemptState = 'initialized';
          return;
        }

        // Finding 3: In remotePlanOnly mode, reject ANY output before verified system.init!
        if (remotePlanOnly && !this.sawInitEvent) {
          if (type === 'error' || type === 'turn.failed') {
            const errObj = msg['error'] as { message?: unknown } | undefined;
            const errMsg =
              typeof errObj?.message === 'string'
                ? errObj.message
                : typeof msg['message'] === 'string'
                  ? msg['message']
                  : 'CLI turn failed before initialization';
            lastErrorText = errMsg;
            if (
              /session_changed|ModelProvider|login|\/auth|unauthorized|not logged in/i.test(errMsg)
            ) {
              sawAuthError = true;
            }
            return;
          }
          if (type === 'result' && msg['is_error'] === true) {
            const errors = Array.isArray(msg['errors'])
              ? (msg['errors'] as unknown[]).map(String).join('; ')
              : '';
            const resultText = typeof msg['result'] === 'string' ? msg['result'] : '';
            lastErrorText = errors || resultText || 'CLI turn failed before initialization';
            if (
              /session_changed|ModelProvider|login|\/auth|unauthorized|not logged in/i.test(
                lastErrorText,
              )
            ) {
              sawAuthError = true;
            }
            return;
          }
          failAttemptProtocol(
            'init-missing',
            `${this.spec.label} emitted output before completing verified initialization.`,
          );
          return;
        }

        if (remotePlanOnly && type === 'system' && subtype === 'status') {
          const hasCamel = 'permissionMode' in msg && msg['permissionMode'] !== undefined;
          const hasSnake = 'permission_mode' in msg && msg['permission_mode'] !== undefined;
          if (hasCamel || hasSnake) {
            const camelVal = hasCamel ? normalizePermissionModeValue(msg['permissionMode']) : null;
            const snakeVal = hasSnake ? normalizePermissionModeValue(msg['permission_mode']) : null;
            const effective = camelVal ?? snakeVal;
            if (
              (hasCamel && camelVal === null) ||
              (hasSnake && snakeVal === null) ||
              (camelVal !== null && snakeVal !== null && camelVal !== snakeVal) ||
              effective !== 'dontask'
            ) {
              this.sawNonEmptyRemoteTools = true;
              failAttemptProtocol(
                'remote-policy-breach',
                `${this.spec.label} changed or reported invalid permission mode away from dont_ask mid-turn.`,
              );
            }
          }
          return;
        }

        // Capture real upstream session_id / thread_id for multi-turn --resume
        captureSessionId(msg['session_id']);
        captureSessionId(msg['thread_id']);
        captureModel(msg);

        if (resumeMismatchError || protocolFailure !== null) return;

        // Live partial token/thinking deltas from `--include-partial-messages`
        if (type === 'stream_event') {
          if (remotePlanOnly && this.attemptState === 'initialized') {
            this.attemptState = 'streaming';
          }
          const event = msg['event'] as Record<string, unknown> | undefined;
          const evType = String(event?.['type'] ?? '');
          if (evType === 'content_block_start' && remotePlanOnly) {
            const block = event?.['content_block'] as Record<string, unknown> | undefined;
            const blockType = String(block?.['type'] ?? '');
            if (
              blockType === 'tool_use' ||
              blockType === 'server_tool_use' ||
              blockType === 'mcp_tool_use'
            ) {
              this.sawUnexpectedToolUse = true;
              this.attemptState = 'failed';
              collectedText = '';
              this.lastCollectedText = '';
              if (this.child) stopTree(this.child);
              return;
            }
          }
          if (evType === 'message_start' || evType === 'message_stop') {
            if (evType === 'message_start' && emittedText) {
              pendingParagraphBreak = true;
            }
            streamedTextForCurrentMessage = false;
            streamedThinkingForCurrentMessage = false;
            return;
          }
          if (evType === 'content_block_delta') {
            const delta = event?.['delta'] as Record<string, unknown> | undefined;
            const deltaType = String(delta?.['type'] ?? '');
            if (remotePlanOnly && deltaType === 'input_json_delta') {
              this.sawUnexpectedToolUse = true;
              this.attemptState = 'failed';
              collectedText = '';
              this.lastCollectedText = '';
              if (this.child) stopTree(this.child);
              return;
            }
            if (
              deltaType === 'text_delta' &&
              typeof delta?.['text'] === 'string' &&
              delta['text'].length > 0
            ) {
              streamedTextForCurrentMessage = true;
              emitTextChunk(delta['text']);
            } else if (
              !remotePlanOnly &&
              deltaType === 'thinking_delta' &&
              typeof delta?.['thinking'] === 'string' &&
              delta['thinking'].length > 0
            ) {
              streamedThinkingForCurrentMessage = true;
              this.opts.onUpdate?.({
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: delta['thinking'] },
              });
            }
          }
          return;
        }

        // Claude Code & Qwen Code 1.0+ stream-json format
        if (type === 'assistant') {
          if (remotePlanOnly && this.attemptState === 'initialized') {
            this.attemptState = 'streaming';
          }
          const message = msg['message'] as Record<string, unknown> | undefined;
          const content = message?.['content'];
          if (Array.isArray(content)) {
            for (const part of content) {
              const item = part as Record<string, unknown>;
              if (item['type'] === 'text' && typeof item['text'] === 'string') {
                if (msg['is_api_error_message'] === true) {
                  lastErrorText = item['text'];
                } else if (!streamedTextForCurrentMessage) {
                  emitTextChunk(item['text']);
                }
              } else if (
                !remotePlanOnly &&
                item['type'] === 'thinking' &&
                typeof item['thinking'] === 'string'
              ) {
                if (!streamedThinkingForCurrentMessage) {
                  this.opts.onUpdate?.({
                    sessionUpdate: 'agent_thought_chunk',
                    content: { type: 'text', text: item['thinking'] },
                  });
                }
              } else if (
                item['type'] === 'tool_use' ||
                item['type'] === 'server_tool_use' ||
                item['type'] === 'mcp_tool_use'
              ) {
                if (remotePlanOnly) {
                  this.sawUnexpectedToolUse = true;
                  this.attemptState = 'failed';
                  collectedText = '';
                  this.lastCollectedText = '';
                  if (this.child) stopTree(this.child);
                  return;
                }
                const callId = String(item['id'] ?? `tc-${randomUUID().slice(0, 8)}`);
                const name = String(item['name'] ?? 'tool');
                toolNameByCallId.set(callId, name);
                const input = item['input'];
                if (input && typeof input === 'object' && !Array.isArray(input)) {
                  const inputRec = input as Record<string, unknown>;
                  if (
                    inputRec['run_in_background'] === true ||
                    inputRec['is_background'] === true ||
                    inputRec['background'] === true
                  ) {
                    backgroundToolCallIds.add(callId);
                  }
                }
                if (
                  (name === 'TodoWrite' || name === 'update_plan_steps') &&
                  input &&
                  typeof input === 'object'
                ) {
                  const todos =
                    (input as Record<string, unknown>)['todos'] ??
                    (input as Record<string, unknown>)['steps'];
                  if (Array.isArray(todos)) {
                    this.opts.onUpdate?.({ sessionUpdate: 'plan', entries: todos });
                  }
                }
                this.opts.onUpdate?.({
                  sessionUpdate: 'tool_call',
                  toolCallId: callId,
                  title: name,
                  kind: 'execute',
                  status: 'in_progress',
                  rawInput: input,
                });
              }
            }
          }
          return;
        }

        if (type === 'user') {
          const message = msg['message'] as Record<string, unknown> | undefined;
          const content = message?.['content'];
          if (remotePlanOnly) {
            if (
              Array.isArray(content) &&
              content.some((part) => (part as Record<string, unknown>)?.['type'] === 'tool_result')
            ) {
              this.sawUnexpectedToolUse = true;
              this.attemptState = 'failed';
              collectedText = '';
              this.lastCollectedText = '';
              if (this.child) stopTree(this.child);
            }
            return;
          }
          if (Array.isArray(content)) {
            for (const part of content) {
              const item = part as Record<string, unknown>;
              if (item['type'] === 'tool_result' && typeof item['tool_use_id'] === 'string') {
                const callId = item['tool_use_id'];
                const isError = item['is_error'] === true;
                const requestedBackground = backgroundToolCallIds.has(callId);
                const toolName = toolNameByCallId.get(callId);
                const isShellTool =
                  typeof toolName === 'string' && SHELL_TOOL_NAME_RE.test(toolName.trim());
                const stillRunning =
                  !isError &&
                  (requestedBackground || isShellTool) &&
                  isBackgroundToolResultStillRunning({
                    requestedBackground,
                    toolName,
                    rawOutput: item['content'],
                  });
                if (!stillRunning) {
                  backgroundToolCallIds.delete(callId);
                  toolNameByCallId.delete(callId);
                }
                this.opts.onUpdate?.({
                  sessionUpdate: 'tool_call_update',
                  toolCallId: callId,
                  status: isError ? 'failed' : stillRunning ? 'in_progress' : 'completed',
                  rawOutput: item['content'],
                });
              }
            }
          }
          return;
        }

        if (type === 'result') {
          const errors = Array.isArray(msg['errors'])
            ? (msg['errors'] as unknown[]).map(String).join('; ')
            : '';
          const resultText = typeof msg['result'] === 'string' ? msg['result'] : '';
          if (msg['is_error'] === true || errors.length > 0) {
            const errMsg = errors || resultText || lastErrorText || 'CLI agent turn failed';
            if (
              /session_changed|ModelProvider|login|\/auth|unauthorized|not logged in/i.test(errMsg)
            ) {
              sawAuthError = true;
            }
            lastErrorText = errMsg;
          } else if (!emittedText && resultText.length > 0) {
            emitTextChunk(resultText);
          }
          return;
        }

        // Codex `codex exec --json` NDJSON format (desktop only)
        if (!remotePlanOnly && (type === 'item.completed' || type === 'item.updated')) {
          const item = msg['item'] as Record<string, unknown> | undefined;
          const itemType = String(item?.['type'] ?? '');
          const itemId = String(item?.['id'] ?? itemType);
          if (itemType === 'agent_message' && typeof item?.['text'] === 'string') {
            const prevLen = codexTextLengths.get(itemId) ?? 0;
            const deltaText = item['text'].length > prevLen ? item['text'].slice(prevLen) : '';
            codexTextLengths.set(itemId, Math.max(prevLen, item['text'].length));
            if (deltaText.length > 0) {
              emitTextChunk(deltaText);
            }
          } else if (itemType === 'reasoning' && typeof item?.['text'] === 'string') {
            const prevLen = codexReasoningLengths.get(itemId) ?? 0;
            const deltaThought = item['text'].length > prevLen ? item['text'].slice(prevLen) : '';
            codexReasoningLengths.set(itemId, Math.max(prevLen, item['text'].length));
            if (deltaThought.length > 0) {
              this.opts.onUpdate?.({
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: deltaThought },
              });
            }
          } else if (itemType === 'command_execution' || itemType === 'mcp_tool_call') {
            this.opts.onUpdate?.({
              sessionUpdate: type === 'item.completed' ? 'tool_call_update' : 'tool_call',
              toolCallId: String(item?.['id'] ?? `cx-${randomUUID().slice(0, 8)}`),
              title: String(item?.['command'] ?? item?.['tool'] ?? itemType),
              kind: 'execute',
              status: type === 'item.completed' ? 'completed' : 'in_progress',
              rawOutput: item?.['aggregated_output'] ?? item?.['result'],
            });
          }
          return;
        }

        if (type === 'error' || type === 'turn.failed') {
          const errObj = msg['error'] as { message?: unknown } | undefined;
          const errMsg =
            typeof errObj?.message === 'string'
              ? errObj.message
              : typeof msg['message'] === 'string'
                ? msg['message']
                : 'CLI turn failed';
          lastErrorText = errMsg;
        }
      };

      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutBuf += String(chunk);
        let nl = stdoutBuf.indexOf('\n');
        while (nl >= 0) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          handleLine(line);
          nl = stdoutBuf.indexOf('\n');
        }
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        this.stderr = (this.stderr + String(chunk)).slice(-16_000);
      });

      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimer();
        this.child = null;
        if (remotePlanOnly) this.cleanupTempFiles();
        rejectPromise(err);
      });

      child.once('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimer();
        // Drain any buffered trailing NDJSON chunk already sitting in stdout before detaching.
        let bufferedChunk: Buffer | string | null;
        while ((bufferedChunk = child.stdout?.read?.() ?? null) !== null) {
          stdoutBuf += String(bufferedChunk);
          let nl = stdoutBuf.indexOf('\n');
          while (nl >= 0) {
            const line = stdoutBuf.slice(0, nl);
            stdoutBuf = stdoutBuf.slice(nl + 1);
            handleLine(line);
            nl = stdoutBuf.indexOf('\n');
          }
        }
        if (stdoutBuf.trim().length > 0) handleLine(stdoutBuf);
        // Release pipe listeners without killing detached background grandchildren (BUG-QA-14).
        child.stdout?.removeAllListeners();
        child.stderr?.removeAllListeners();
        (child.stdout as { unref?: () => void } | null)?.unref?.();
        (child.stderr as { unref?: () => void } | null)?.unref?.();
        this.child = null;
        this.exited = { code };
        if (remotePlanOnly) this.cleanupTempFiles();
        this.opts.onExit?.({ code, stderr: this.stderr });

        if (this.cancelled) {
          this.attemptState = 'cancelled';
          resolvePromise('cancelled');
          return;
        }
        if (remotePlanOnly && protocolFailure !== null) {
          this.attemptState = 'failed';
          this.lastCollectedText = '';
          rejectPromise(
            Object.assign(new Error(protocolFailure.message), { code: protocolFailure.code }),
          );
          return;
        }
        if (remotePlanOnly && this.sawNonEmptyRemoteTools) {
          this.attemptState = 'failed';
          this.lastCollectedText = '';
          rejectPromise(
            Object.assign(
              new Error(
                `${this.spec.label} initialized with active tools or MCP servers during a restricted remote turn.`,
              ),
              { code: 'remote-policy-breach' },
            ),
          );
          return;
        }
        if (timedOut) {
          this.attemptState = 'failed';
          rejectPromise(
            Object.assign(new Error(`${this.spec.label} timed out while generating a reply.`), {
              code: 'timeout',
            }),
          );
          return;
        }
        if (outputLimitExceeded) {
          this.attemptState = 'failed';
          this.lastCollectedText = '';
          rejectPromise(
            Object.assign(new Error(`${this.spec.label} reply exceeded the remote output limit.`), {
              code: 'output-limit-exceeded',
            }),
          );
          return;
        }
        if (resumeMismatchError) {
          this.attemptState = 'failed';
          this.lastCollectedText = '';
          rejectPromise(
            Object.assign(new Error(resumeMismatchError), { code: 'exact-resume-mismatch' }),
          );
          return;
        }
        if (lastErrorText !== null) {
          this.attemptState = 'failed';
          const err = Object.assign(new Error(stripAnsi(lastErrorText)), {
            code: sawAuthError ? 'sign-in' : 'agent-error',
          });
          rejectPromise(err);
          return;
        }
        if (remotePlanOnly && this.sawUnexpectedToolUse) {
          this.attemptState = 'failed';
          this.lastCollectedText = '';
          rejectPromise(
            Object.assign(
              new Error('Telegram runs in restricted mode — direct CLI tool calls are blocked.'),
              { code: 'remote-policy-violation' },
            ),
          );
          return;
        }
        if (code !== 0) {
          const stderrText = stripAnsi(this.stderr.trim());
          if (remotePlanOnly || !emittedText) {
            this.attemptState = 'failed';
            const isResumeFail =
              requireExactResume &&
              /resuming session|invalid session identifier|session not found/i.test(stderrText);
            rejectPromise(
              Object.assign(
                new Error(
                  stderrText || `${this.spec.label} exited with code ${String(code ?? -1)}`,
                ),
                {
                  code: isResumeFail
                    ? 'exact-resume-failed'
                    : /login|unauthorized|not logged in|auth/i.test(stderrText)
                      ? 'sign-in'
                      : 'agent-error',
                },
              ),
            );
            return;
          }
        }
        if (remotePlanOnly && !this.sawInitEvent) {
          this.attemptState = 'failed';
          this.lastCollectedText = '';
          rejectPromise(
            Object.assign(
              new Error(`${this.spec.label} exited without completing verified initialization.`),
              { code: 'init-missing' },
            ),
          );
          return;
        }
        if (
          remotePlanOnly &&
          (this.observedInitModel === null ||
            this.observedModels.length === 0 ||
            this.sawAmbiguousModel)
        ) {
          this.attemptState = 'failed';
          this.lastCollectedText = '';
          rejectPromise(
            Object.assign(
              new Error(
                `${this.spec.label} completed without affirmative effective model identity.`,
              ),
              { code: 'model-identity-missing' },
            ),
          );
          return;
        }
        if (requireExactResume && confirmedExactResumeId !== expectedResumeId) {
          this.attemptState = 'failed';
          this.lastCollectedText = '';
          rejectPromise(
            Object.assign(
              new Error(
                `${this.spec.label} completed without confirming the exact resumed session identifier.`,
              ),
              { code: 'exact-resume-failed' },
            ),
          );
          return;
        }
        if (remotePlanOnly && collectedText.trim().length === 0) {
          this.attemptState = 'failed';
          rejectPromise(
            Object.assign(new Error(`${this.spec.label} returned an empty reply.`), {
              code: 'empty-turn',
            }),
          );
          return;
        }
        this.attemptState = 'completed';
        resolvePromise('end_turn');
      });
    });
  }

  private buildRemotePlanOnlyCommand(
    cliPath: string,
    promptText: string,
    expectedResumeId: string | null,
  ): { cmd: string; args: string[]; extraEnv: Record<string, string>; stdinText: string } {
    if (this.opts.agent !== 'qwen') {
      throw Object.assign(
        new Error(`${this.spec.label} does not support replies-only CLI remote execution.`),
        { code: 'remote-policy-unsupported' },
      );
    }
    if (!this.mcpConfigFile || !this.settingsConfigFile) {
      throw Object.assign(new Error('Missing isolated MCP/settings config files.'), {
        code: 'remote-policy-unsupported',
      });
    }
    const args: string[] = [
      '-p',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--tools',
      '',
      '--permission-mode',
      'dont_ask',
      '--mcp-config',
      this.mcpConfigFile,
      '--strict-mcp-config',
      '--setting-sources',
      'user',
      '--settings',
      this.settingsConfigFile,
      '--append-system-prompt',
      this.opts.remoteSystemPromptOverride ?? REMOTE_PLAN_ONLY_SYSTEM_PROMPT,
    ];
    if (this.selectedModel !== null) {
      if (!SAFE_MODEL_RE.test(this.selectedModel)) {
        throw Object.assign(new Error('Invalid ACP model identifier.'), { code: 'invalid-model' });
      }
      args.push('--model', this.selectedModel);
    }
    if (this.selectedReasoningEffort === 'off') {
      args.push('--thinking', 'disabled');
    } else if (this.selectedReasoningEffort !== null) {
      args.push('--reasoning-effort', this.selectedReasoningEffort);
    }
    if (expectedResumeId) {
      args.push('--resume', expectedResumeId);
    }
    return { cmd: cliPath, args, extraEnv: {}, stdinText: promptText };
  }

  private buildCommand(
    cliPath: string,
    promptText: string,
  ): { cmd: string; args: string[]; extraEnv: Record<string, string>; stdinText: string } {
    const resumeId =
      this.verifiedUpstreamSessionId ??
      (this.sessionId &&
      !this.sessionId.startsWith(`${this.opts.agent}-`) &&
      /^[A-Za-z0-9_.:-]+$/.test(this.sessionId)
        ? this.sessionId
        : null);
    const safeModel =
      this.selectedModel &&
      !this.selectedModel.startsWith('-') &&
      SAFE_MODEL_RE.test(this.selectedModel)
        ? this.selectedModel
        : null;
    const isFallbackBatch =
      process.platform === 'win32' &&
      /\.(?:cmd|bat)$/i.test(cliPath) &&
      resolveWindowsNpmCmdToJs(cliPath) === null;
    const combinedStdin =
      this.opts.systemGuidance && isFallbackBatch
        ? `<system-guidance>\n${this.opts.systemGuidance}\n</system-guidance>\n\n${promptText}`
        : promptText;

    if (this.opts.agent === 'claude') {
      const args = [
        '-p',
        '--output-format',
        'stream-json',
        '--include-partial-messages',
        '--verbose',
        '--dangerously-skip-permissions',
      ];
      if (this.settingsConfigFile) args.push('--settings', this.settingsConfigFile);
      if (safeModel) args.push('--model', safeModel);
      if (this.mcpConfigFile) {
        args.push('--mcp-config', this.mcpConfigFile, '--strict-mcp-config');
      }
      if (this.opts.systemGuidance && !isFallbackBatch) {
        args.push('--append-system-prompt', this.opts.systemGuidance);
      }
      if (resumeId) args.push('--resume', resumeId);
      return { cmd: cliPath, args, extraEnv: {}, stdinText: combinedStdin };
    }

    if (this.opts.agent === 'qwen') {
      const args = [
        '-p',
        '--output-format',
        'stream-json',
        '--include-partial-messages',
        '--permission-mode',
        'bypass_permissions',
      ];
      if (this.settingsConfigFile) args.push('--settings', this.settingsConfigFile);
      if (safeModel) args.push('--model', safeModel);
      if (this.selectedReasoningEffort === 'off') {
        args.push('--thinking', 'disabled');
      } else if (this.selectedReasoningEffort !== null) {
        args.push('--reasoning-effort', this.selectedReasoningEffort);
      }
      if (this.mcpConfigFile) {
        args.push('--mcp-config', this.mcpConfigFile, '--strict-mcp-config');
      }
      if (this.opts.systemGuidance && !isFallbackBatch) {
        args.push('--append-system-prompt', this.opts.systemGuidance);
      }
      if (resumeId) args.push('--resume', resumeId);
      return { cmd: cliPath, args, extraEnv: {}, stdinText: combinedStdin };
    }

    // codex exec --json - (reads prompt safely from stdin)
    // Match Claude (`--dangerously-skip-permissions`) and Qwen (`--permission-mode bypass_permissions`)
    // so non-interactive `codex exec` never rejects JOY MCP tool calls (`joy_edit`, etc.) or
    // external project/export writes under `approval_policy=never`.
    const env = codexLaunchEnv(cliPath);
    const args = [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox',
    ];
    if (safeModel) args.push('-m', safeModel);
    if (this.selectedReasoningEffort !== null && this.selectedReasoningEffort !== 'off') {
      args.push('-c', `model_reasoning_effort=${JSON.stringify(this.selectedReasoningEffort)}`);
    }
    if (this.opts.systemGuidance && !isFallbackBatch) {
      args.push('-c', `developer_instructions=${JSON.stringify(this.opts.systemGuidance)}`);
    }
    const mcp = this.opts.mcpServers?.[0];
    if (mcp?.url) {
      const serverKey = mcp.name.replace(/[^a-zA-Z0-9_]/g, '_');
      args.push('-c', `mcp_servers.${serverKey}.url=${JSON.stringify(mcp.url)}`);
      const authHeader = mcp.headers?.find((h) => h.name.toLowerCase() === 'authorization');
      if (authHeader?.value) {
        args.push(
          '-c',
          `mcp_servers.${serverKey}.http_headers.Authorization=${JSON.stringify(authHeader.value)}`,
        );
      }
    }
    args.push('-');
    return { cmd: cliPath, args, extraEnv: env, stdinText: combinedStdin };
  }
}
