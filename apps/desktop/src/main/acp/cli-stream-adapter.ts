import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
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

export interface CliStreamSessionOptions {
  readonly agent: CliStreamAgentId;
  readonly cwd: string;
  readonly mcpServers?: readonly AcpMcpServerDescriptor[] | undefined;
  readonly systemGuidance?: string | undefined;
  readonly appHomes?: readonly (string | undefined)[] | undefined;
  readonly projectDirs?: readonly (string | undefined)[] | undefined;
  readonly onUpdate?: ((update: Record<string, unknown>) => void) | undefined;
  readonly onExit?:
    ((info: { readonly code: number | null; readonly stderr: string }) => void) | undefined;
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
  const dir = join(tmpdir(), 'joy-media-acp-mcp');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `mcp-${randomUUID().slice(0, 12)}.json`);
  writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  return file;
}

function writeTempSettingsConfig(denyRules: readonly string[]): string | null {
  if (denyRules.length === 0) return null;
  const dir = join(tmpdir(), 'joy-media-acp-mcp');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `settings-${randomUUID().slice(0, 12)}.json`);
  writeFileSync(file, JSON.stringify({ permissions: { deny: denyRules } }, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  return file;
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
  private cancelled = false;
  private mcpConfigFile: string | null = null;
  private settingsConfigFile: string | null = null;

  constructor(opts: CliStreamSessionOptions) {
    this.opts = opts;
    this.spec = AGENTS[opts.agent as ExternalAcpAgentId];
  }

  async start(): Promise<AgentSessionInfo> {
    const cli = resolveAgentCli(this.opts.agent);
    if (!cli) {
      throw Object.assign(new Error(`${this.spec.label} is not installed on this computer.`), {
        code: 'not-installed',
      });
    }
    this.sessionId = `${this.opts.agent}-${randomUUID().slice(0, 10)}`;
    this.exited = null;
    this.info = {
      sessionId: this.sessionId,
      resumed: false,
      agentInfo: { name: this.spec.label, transport: 'cli-stream-json', cliPath: cli.path },
      configOptions: null,
      promptCapabilities: { image: false },
      steering: false,
    };
    return this.info;
  }

  async setConfigOption(id: string, value: string): Promise<AcpConfigOption[] | null> {
    const trimmed = value.trim();
    if (id === 'model' && trimmed.length > 0) {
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

  close(_opts?: { now?: boolean }): void {
    this.cancelled = true;
    if (this.child) {
      stopTree(this.child);
      this.child = null;
    }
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
    this.exited = { code: 0 };
  }

  async prompt(blocks: readonly Record<string, unknown>[]): Promise<string> {
    const cli = resolveAgentCli(this.opts.agent);
    if (!cli) {
      throw Object.assign(new Error(`${this.spec.label} is not installed on this computer.`), {
        code: 'not-installed',
      });
    }

    const promptText = flattenPromptBlocks(blocks);
    if (promptText.length === 0) {
      return 'end_turn';
    }

    this.cancelled = false;
    this.stderr = '';

    if (this.mcpConfigFile && existsSync(this.mcpConfigFile)) {
      try {
        rmSync(this.mcpConfigFile, { force: true });
      } catch {
        // Ignore stale temp cleanup errors.
      }
    }
    if (this.settingsConfigFile && existsSync(this.settingsConfigFile)) {
      try {
        rmSync(this.settingsConfigFile, { force: true });
      } catch {
        // Ignore stale temp cleanup errors.
      }
    }
    this.mcpConfigFile = writeTempMcpConfig(this.opts.mcpServers);
    const denyRules = keyFileRules(this.opts.appHomes ?? [], this.opts.projectDirs ?? []);
    this.settingsConfigFile =
      this.opts.agent === 'claude' || this.opts.agent === 'qwen'
        ? writeTempSettingsConfig(denyRules)
        : null;

    const { cmd, args, extraEnv, stdinText } = this.buildCommand(cli.path, promptText);
    const env = sanitizeChildEnv(this.opts.agent, process.env, {
      ...extraEnv,
      JOY_MEDIA_AGENT_NAME: this.spec.label,
    });

    return new Promise<string>((resolve, reject) => {
      const resolvedJs = resolveWindowsNpmCmdToJs(cmd);
      let spawnCmd = cmd;
      let spawnArgs = args;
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
        const line = [cmd, ...args].map(winCmdSafeArg).join(' ');
        spawnCmd = process.env['ComSpec'] || 'cmd.exe';
        spawnArgs = ['/d', '/s', '/c', `"${line}"`];
        spawnOpts.windowsVerbatimArguments = true;
      }
      const child = spawn(spawnCmd, spawnArgs, spawnOpts);
      this.child = child;
      child.stdin?.on('error', () => {
        // Ignore EPIPE when a child CLI exits early before consuming stdin.
      });
      child.stdin?.end(stdinText, 'utf8');

      let stdoutBuf = '';
      let emittedText = false;
      let streamedTextForCurrentMessage = false;
      let streamedThinkingForCurrentMessage = false;
      let pendingParagraphBreak = false;
      let lastStreamedTextChar = '';
      const emitTextChunk = (rawText: string) => {
        if (rawText.length === 0) return;
        let text = rawText;
        if (pendingParagraphBreak) {
          pendingParagraphBreak = false;
          if (lastStreamedTextChar !== '\n' && !text.startsWith('\n')) {
            text = `\n\n${text}`;
          }
        }
        emittedText = true;
        lastStreamedTextChar = text.slice(-1);
        this.opts.onUpdate?.({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        });
      };
      const codexTextLengths = new Map<string, number>();
      const codexReasoningLengths = new Map<string, number>();
      let lastErrorText: string | null = null;
      let sawAuthError = false;

      const handleLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line.startsWith('{')) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }

        // Capture real upstream session_id for multi-turn --resume
        if (typeof msg['session_id'] === 'string' && msg['session_id'].trim().length > 0) {
          this.sessionId = msg['session_id'].trim();
        }
        if (typeof msg['thread_id'] === 'string' && msg['thread_id'].trim().length > 0) {
          this.sessionId = msg['thread_id'].trim();
        }

        const type = String(msg['type'] ?? '');

        // Live partial token/thinking deltas from `--include-partial-messages`
        if (type === 'stream_event') {
          const event = msg['event'] as Record<string, unknown> | undefined;
          const evType = String(event?.['type'] ?? '');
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
            if (
              deltaType === 'text_delta' &&
              typeof delta?.['text'] === 'string' &&
              delta['text'].length > 0
            ) {
              streamedTextForCurrentMessage = true;
              emitTextChunk(delta['text']);
            } else if (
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
              } else if (item['type'] === 'thinking' && typeof item['thinking'] === 'string') {
                if (!streamedThinkingForCurrentMessage) {
                  this.opts.onUpdate?.({
                    sessionUpdate: 'agent_thought_chunk',
                    content: { type: 'text', text: item['thinking'] },
                  });
                }
              } else if (item['type'] === 'tool_use') {
                const callId = String(item['id'] ?? `tc-${randomUUID().slice(0, 8)}`);
                const name = String(item['name'] ?? 'tool');
                const input = item['input'];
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
          if (Array.isArray(content)) {
            for (const part of content) {
              const item = part as Record<string, unknown>;
              if (item['type'] === 'tool_result' && typeof item['tool_use_id'] === 'string') {
                this.opts.onUpdate?.({
                  sessionUpdate: 'tool_call_update',
                  toolCallId: item['tool_use_id'],
                  status: item['is_error'] === true ? 'failed' : 'completed',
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
            emittedText = true;
            this.opts.onUpdate?.({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: resultText },
            });
          }
          return;
        }

        // Codex `codex exec --json` NDJSON format
        if (type === 'item.completed' || type === 'item.updated') {
          const item = msg['item'] as Record<string, unknown> | undefined;
          const itemType = String(item?.['type'] ?? '');
          const itemId = String(item?.['id'] ?? itemType);
          if (itemType === 'agent_message' && typeof item?.['text'] === 'string') {
            const prevLen = codexTextLengths.get(itemId) ?? 0;
            const deltaText =
              item['text'].length > prevLen ? item['text'].slice(prevLen) : '';
            codexTextLengths.set(itemId, Math.max(prevLen, item['text'].length));
            if (deltaText.length > 0) {
              emittedText = true;
              this.opts.onUpdate?.({
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: deltaText },
              });
            }
          } else if (itemType === 'reasoning' && typeof item?.['text'] === 'string') {
            const prevLen = codexReasoningLengths.get(itemId) ?? 0;
            const deltaThought =
              item['text'].length > prevLen ? item['text'].slice(prevLen) : '';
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
                : 'Codex turn failed';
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
        this.child = null;
        reject(err);
      });

      child.once('exit', (code) => {
        if (stdoutBuf.trim().length > 0) handleLine(stdoutBuf);
        // Release pipe listeners without killing detached background grandchildren (BUG-QA-14).
        child.stdout?.removeAllListeners();
        child.stderr?.removeAllListeners();
        (child.stdout as { unref?: () => void } | null)?.unref?.();
        (child.stderr as { unref?: () => void } | null)?.unref?.();
        this.child = null;
        if (this.cancelled) {
          resolve('cancelled');
          return;
        }
        if (lastErrorText !== null) {
          const err = Object.assign(new Error(lastErrorText), {
            code: sawAuthError ? 'sign-in' : 'agent-error',
          });
          reject(err);
          return;
        }
        if (code !== 0 && !emittedText) {
          reject(
            new Error(
              this.stderr.trim() || `${this.spec.label} exited with code ${String(code ?? -1)}`,
            ),
          );
          return;
        }
        resolve('end_turn');
      });
    });
  }

  private buildCommand(
    cliPath: string,
    promptText: string,
  ): { cmd: string; args: string[]; extraEnv: Record<string, string>; stdinText: string } {
    const resumeId =
      this.sessionId &&
      !this.sessionId.startsWith(`${this.opts.agent}-`) &&
      /^[A-Za-z0-9_.-]+$/.test(this.sessionId)
        ? this.sessionId
        : null;
    const safeModel =
      this.selectedModel &&
      !this.selectedModel.startsWith('-') &&
      /^[A-Za-z0-9_.:/@~+-]+$/.test(this.selectedModel)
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
      if (this.mcpConfigFile) args.push('--mcp-config', this.mcpConfigFile);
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
      if (this.mcpConfigFile) args.push('--mcp-config', this.mcpConfigFile);
      if (this.opts.systemGuidance && !isFallbackBatch) {
        args.push('--append-system-prompt', this.opts.systemGuidance);
      }
      if (resumeId) args.push('--resume', resumeId);
      return { cmd: cliPath, args, extraEnv: {}, stdinText: combinedStdin };
    }

    // codex exec --json - (reads prompt safely from stdin)
    const env = codexLaunchEnv(cliPath);
    const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write'];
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
