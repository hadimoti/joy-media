/**
 * Hermes-Agent-inspired semantic tool step formatter, structured permission
 * summary builder, and clean conversation auto-title helper for Joy Code.
 *
 * Raw tool identifiers (`Read`, `Bash`, `Grep`, `TaskCreate`, `TaskUpdate`,
 * `CodeMode`, `CodeModeWait`, `joy_edit`, etc.) are mapped to semantic verbs
 * plus concise inline targets, line ranges, exit codes, and readable previews
 * while redacting local directory prefixes and secret tokens.
 */

export type ToolStepKind =
  'read' | 'write' | 'search' | 'run' | 'task' | 'timeline' | 'render' | 'web' | 'wait' | 'error';

export interface FormattedToolStep {
  readonly kind: ToolStepKind;
  readonly verb: string;
  readonly target?: string | undefined;
  readonly badge?: string | undefined;
  readonly badgeTone?: 'ok' | 'fail' | 'neutral' | undefined;
  readonly secondary?: string | undefined;
  readonly fullTitle: string;
  readonly commandPreview?: string | undefined;
}

export interface ToolStepInput {
  readonly label: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly argsSummary?: string | undefined;
  readonly resultSummary?: string | undefined;
  readonly errorDetail?: string | undefined;
}

export interface PermissionRequestSummaryInput {
  readonly title: string;
  readonly toolKind: string;
  readonly toolName?: string | undefined;
  readonly summary?: string | undefined;
  readonly destructive?: boolean | undefined;
  readonly arguments?: unknown;
}

export interface PermissionDetailRow {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean | undefined;
}

export interface FormattedPermissionSummary {
  readonly heading: string;
  readonly operationBadge?: string | undefined;
  readonly riskLabel: 'Destructive edit' | 'Edit action' | 'Tool action';
  readonly isDestructive: boolean;
  readonly rows: readonly PermissionDetailRow[];
  readonly jsonPreview?: string | undefined;
}

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/Bearer\s+[A-Za-z0-9._-]{6,}/giu, 'Bearer [redacted]'],
  [/sk-[A-Za-z0-9]{12,}/gu, '[redacted-key]'],
  [/local-revision:v\d+:[^\s"',;)]+/giu, '[revision]'],
];

const ABS_PATH_RE =
  /(?:[A-Za-z]:[\\/][^\s"'`(),;]+|\/(?:Users|home|var|private|Volumes|tmp|opt|etc)\/[^\s"'`(),;]+)/gu;

function stripSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function truncate(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

/** Extracts a concise, privacy-safe basename or short relative tail from a filesystem path. */
export function compactDisplayPath(raw: string): string {
  const trimmed = raw.trim().replace(/^["'`]+|["'`]+$/gu, '');
  if (trimmed.length === 0) return '';
  const normalized = trimmed.replace(/\\/gu, '/').replace(/^\/+/u, '').replace(/\/+$/u, '');
  const parts = normalized.split('/').filter((segment) => segment.length > 0);
  if (parts.length === 0) return normalized;
  const last = parts[parts.length - 1] ?? normalized;
  if (/^(?:[A-Za-z]:|Users|home|var|private|Volumes)$/iu.test(parts[0] ?? '') && parts.length > 2) {
    const parent = parts[parts.length - 2] ?? '';
    return parent && parent.length <= 20 ? `${parent}/${last}` : last;
  }
  if (parts.length >= 2 && `${parts[parts.length - 2]}/${last}`.length <= 40) {
    return `${parts[parts.length - 2]}/${last}`;
  }
  return truncate(last, 44);
}

/** Replace raw filesystem paths inside short UI previews with compact basenames. */
function compactPathsInText(text: string): string {
  return stripSecrets(text)
    .replace(ABS_PATH_RE, (match) => compactDisplayPath(match))
    .replace(/\b(File|Read|Write|Edit)\s+\/+(?=[A-Za-z0-9._-])/gu, '$1 ');
}

function parseRecord(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function firstString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (obj === undefined) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

function firstNumber(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): number | undefined {
  if (obj === undefined) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return undefined;
}

function formatLineRange(args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined) return undefined;
  const start = firstNumber(args, ['start_line', 'StartLine', 'startLine', 'offset', 'fromLine']);
  const end = firstNumber(args, ['end_line', 'EndLine', 'endLine', 'toLine']);
  const limit = firstNumber(args, ['limit', 'lineCount', 'maxLines']);
  if (start !== undefined && end !== undefined) {
    return `L${Math.floor(start)}–L${Math.floor(end)}`;
  }
  if (start !== undefined && limit !== undefined && limit > 0) {
    const s = Math.max(1, Math.floor(start));
    return `L${s}–L${s + Math.floor(limit) - 1}`;
  }
  if (start !== undefined) {
    return `L${Math.floor(start)}`;
  }
  if (limit !== undefined && limit > 0) {
    return `${Math.floor(limit)} lines`;
  }
  return undefined;
}

function extractExitCode(
  resultRaw: string | undefined,
  errorRaw: string | undefined,
): number | undefined {
  const rec = parseRecord(resultRaw) ?? parseRecord(errorRaw);
  const direct = firstNumber(rec, ['exitCode', 'exit_code', 'code', 'statusCode']);
  if (direct !== undefined && Number.isInteger(direct)) return direct;
  const probe = `${resultRaw ?? ''}\n${errorRaw ?? ''}`;
  const match = /\b(?:exit(?:ed\s+with)?(?:\s+code)?|status)\s*[:=]?\s*(-?\d+)\b/iu.exec(probe);
  if (match?.[1] !== undefined) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isInteger(parsed)) return parsed;
  }
  return undefined;
}

function formatDurationMicros(us: number): string {
  const seconds = us / 1_000_000;
  const formattedSeconds = Number.isInteger(seconds)
    ? `${seconds.toFixed(1)}s`
    : `${seconds.toFixed(2).replace(/0$/u, '')}s`;
  return `${formattedSeconds} (${Math.round(us).toLocaleString('en-US')} µs)`;
}

function readOperationSummary(args: Record<string, unknown> | undefined): {
  readonly kind?: string;
  readonly detail?: string;
} {
  if (args === undefined) return {};
  const op =
    args['operation'] !== null &&
    typeof args['operation'] === 'object' &&
    !Array.isArray(args['operation'])
      ? (args['operation'] as Record<string, unknown>)
      : args;
  const kind = firstString(op, ['kind', 'type', 'op', 'action']);
  const durationUs = firstNumber(op, ['durationUs', 'duration_us']);
  const targetClip = firstString(op, ['clipId', 'clip_id', 'targetId', 'target']);
  const track = firstString(op, ['trackId', 'track_id', 'track']);
  const name = firstString(op, ['name', 'title', 'label']);
  const parts: string[] = [];
  if (durationUs !== undefined) {
    const secs = durationUs / 1_000_000;
    parts.push(`${secs.toFixed(1)}s`);
  }
  if (track !== undefined) parts.push(track);
  if (targetClip !== undefined) parts.push(targetClip);
  if (name !== undefined && parts.length === 0) parts.push(truncate(name, 28));
  return {
    ...(kind !== undefined ? { kind } : {}),
    ...(parts.length > 0 ? { detail: parts.join(' · ') } : {}),
  };
}

function isRawJsBoilerplateLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return true;
  if (
    /^(?:const|let|var|import|export|async|function|try|catch|finally|for|while|if|else|switch|return|throw|new|class)\b/u.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (/^(?:await\s+)?Promise\./u.test(trimmed)) return true;
  if (/^[[{()}\];,]/u.test(trimmed)) return true;
  if (/[[{(,;=>]$/u.test(trimmed)) return true;
  if (
    trimmed.includes('=>') ||
    trimmed.includes('JSON.stringify(') ||
    trimmed.includes('require(')
  ) {
    return true;
  }
  return false;
}

function summarizeCodeScriptTarget(code: string): string | undefined {
  const lines = code
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith('//') &&
        !line.startsWith('#') &&
        !line.startsWith('/*') &&
        !line.startsWith('*'),
    );
  const firstCodeLine = lines[0];
  if (firstCodeLine !== undefined && !isRawJsBoilerplateLine(firstCodeLine)) {
    return truncate(compactPathsInText(firstCodeLine), 48);
  }
  const lowerCode = code.toLowerCase();
  const isParallel = /\bpromise\.all(?:settled)?\s*\(/iu.test(code);
  const touchesTimeline =
    /\bjoy_edit\b|\bmedia\.import\b|\btext\.inserttemplate\b|\bcomposition\.|\btimeline\./iu.test(
      lowerCode,
    );
  const touchesRender = /\bffmpeg\b|\bffprobe\b|\brender\.mjs\b|\bjoy_render\b/iu.test(lowerCode);
  const touchesFs = /\breadfilesync\b|\bwritefilesync\b|\bfs\.promises\b|\bfs\./iu.test(lowerCode);

  if (touchesTimeline) {
    return isParallel ? 'parallel timeline edits' : 'timeline operations';
  }
  if (touchesRender) {
    return isParallel ? 'parallel media & render tasks' : 'media & render script';
  }
  if (isParallel) {
    return 'parallel tool batch';
  }
  if (touchesFs) {
    return 'workspace file script';
  }
  return undefined;
}

function finish(step: Omit<FormattedToolStep, 'fullTitle'>): FormattedToolStep {
  const bits = [step.verb];
  if (step.target) bits.push(step.target);
  if (step.badge) bits.push(`· ${step.badge}`);
  return {
    ...step,
    fullTitle: bits.join(' '),
  };
}

/**
 * Formats any ACP/MCP/Claude/Qwen/Codex/JOY tool invocation into a compact,
 * Hermes-Agent-inspired human-readable step row.
 */
export function formatToolStep(tool: ToolStepInput): FormattedToolStep {
  const rawLabel = tool.label.trim();
  const lower = rawLabel.toLowerCase();
  const normalized = lower.replace(/^(?:mcp__[^_]+__|joy-media__)/iu, '');
  const args = parseRecord(tool.argsSummary);
  const failed = tool.status === 'failed';
  const exitCode = extractExitCode(tool.resultSummary, tool.errorDetail);
  const exitBadge =
    exitCode !== undefined
      ? {
          badge: `exit ${exitCode}`,
          badgeTone: exitCode === 0 ? ('ok' as const) : ('fail' as const),
        }
      : failed
        ? { badge: 'failed', badgeTone: 'fail' as const }
        : {};

  // Existing Joy Code internal context probe wording (preserved for backward parity).
  if (
    args !== undefined &&
    typeof args['domain'] === 'string' &&
    args['domain'].trim().length > 0
  ) {
    const domain = args['domain'].trim();
    const query = typeof args['query'] === 'string' ? args['query'].trim() : '';
    if (query.length > 0) {
      return finish({
        kind: failed ? 'error' : 'search',
        verb: 'Searched',
        target: `${domain} · "${truncate(query, 36)}"`,
      });
    }
    return finish({
      kind: failed ? 'error' : 'read',
      verb: 'Analyzed',
      target: domain,
    });
  }

  // Read / View file tools
  if (
    normalized === 'read' ||
    normalized === 'read_file' ||
    normalized === 'readfile' ||
    normalized === 'view_file' ||
    normalized === 'view' ||
    normalized === 'open_file'
  ) {
    const pathVal = firstString(args, ['file_path', 'path', 'Path', 'filePath', 'file', 'target']);
    const lineRange = formatLineRange(args);
    return finish({
      kind: failed ? 'error' : 'read',
      verb: 'Read',
      target: pathVal ? compactDisplayPath(pathVal) : 'file',
      ...(lineRange ? { badge: lineRange, badgeTone: 'neutral' as const } : {}),
    });
  }

  // Write / Create file tools
  if (
    normalized === 'write' ||
    normalized === 'write_file' ||
    normalized === 'writefile' ||
    normalized === 'create_file' ||
    normalized === 'save_file'
  ) {
    const pathVal = firstString(args, [
      'file_path',
      'path',
      'Path',
      'filePath',
      'TargetFile',
      'file',
    ]);
    return finish({
      kind: failed ? 'error' : 'write',
      verb: 'Write',
      target: pathVal ? compactDisplayPath(pathVal) : 'file',
      ...(failed ? { badge: 'failed', badgeTone: 'fail' as const } : {}),
    });
  }

  // Edit / Patch tools
  if (
    normalized === 'edit' ||
    normalized === 'edit_file' ||
    normalized === 'multiedit' ||
    normalized === 'multi_edit' ||
    normalized === 'patch' ||
    normalized === 'apply_patch' ||
    normalized === 'str_replace' ||
    normalized === 'replace_file_content' ||
    normalized === 'notebookedit'
  ) {
    const pathVal = firstString(args, [
      'file_path',
      'path',
      'Path',
      'filePath',
      'TargetFile',
      'file',
    ]);
    return finish({
      kind: failed ? 'error' : 'write',
      verb: 'Edit',
      target: pathVal ? compactDisplayPath(pathVal) : 'file',
      ...(failed ? { badge: 'failed', badgeTone: 'fail' as const } : {}),
    });
  }

  // Search / Grep tools
  if (
    normalized === 'grep' ||
    normalized === 'grep_search' ||
    normalized === 'ripgrep' ||
    normalized === 'rg' ||
    normalized === 'search_files' ||
    normalized === 'search'
  ) {
    const pattern = firstString(args, ['pattern', 'query', 'Query', 'regex', 'needle', 'text']);
    const scope = firstString(args, ['path', 'SearchPath', 'dir', 'directory', 'glob', 'include']);
    const targetParts: string[] = [];
    if (pattern) targetParts.push(`"${truncate(pattern, 32)}"`);
    if (scope) targetParts.push(`in ${compactDisplayPath(scope)}`);
    return finish({
      kind: failed ? 'error' : 'search',
      verb: 'Search',
      target: targetParts.length > 0 ? targetParts.join(' ') : 'workspace',
    });
  }

  // Glob / Find / Directory listing
  if (
    normalized === 'glob' ||
    normalized === 'find_files' ||
    normalized === 'find_by_name' ||
    normalized === 'list_dir' ||
    normalized === 'ls' ||
    normalized === 'listdir'
  ) {
    const pattern = firstString(args, ['pattern', 'Pattern', 'glob', 'query']);
    const dir = firstString(args, ['path', 'SearchDirectory', 'DirectoryPath', 'dir', 'directory']);
    const isList = normalized === 'list_dir' || normalized === 'ls' || normalized === 'listdir';
    return finish({
      kind: failed ? 'error' : 'search',
      verb: isList ? 'List' : 'Find',
      target: pattern
        ? truncate(pattern, 40)
        : dir
          ? compactDisplayPath(dir)
          : isList
            ? 'directory'
            : 'files',
    });
  }

  // Shell / Bash / Terminal execution
  if (
    normalized === 'bash' ||
    normalized === 'run_command' ||
    normalized === 'shell' ||
    normalized === 'terminal' ||
    normalized === 'execute' ||
    normalized === 'exec' ||
    normalized === 'cmd' ||
    normalized === 'powershell' ||
    normalized === 'command_execution'
  ) {
    const cmd = firstString(args, ['command', 'CommandLine', 'cmd', 'script']);
    const desc = firstString(args, ['description', 'toolSummary', 'summary', 'title']);
    const preview = cmd ? truncate(compactPathsInText(cmd), 56) : undefined;
    const target = desc ? truncate(compactPathsInText(desc), 48) : (preview ?? 'command');
    return finish({
      kind: failed ? 'error' : 'run',
      verb: 'Run',
      target,
      ...(preview ? { commandPreview: preview } : {}),
      ...exitBadge,
    });
  }

  // TaskCreate / TaskUpdate / TodoWrite
  if (normalized === 'taskcreate' || normalized === 'create_task' || normalized === 'task_create') {
    const title = firstString(args, ['subject', 'title', 'name', 'content', 'description', 'task']);
    return finish({
      kind: failed ? 'error' : 'task',
      verb: 'Create task',
      target: title ? truncate(compactPathsInText(title), 48) : 'new step',
      ...(failed ? { badge: 'failed', badgeTone: 'fail' as const } : {}),
    });
  }

  if (normalized === 'taskupdate' || normalized === 'update_task' || normalized === 'task_update') {
    const title = firstString(args, ['subject', 'title', 'name', 'content', 'task']);
    const taskId = firstString(args, ['taskId', 'task_id', 'id']);
    const status = firstString(args, ['status', 'state']);
    const target = title
      ? truncate(compactPathsInText(title), 42)
      : taskId
        ? `task #${taskId}`
        : 'task status';
    const badgeTone =
      status === 'completed' || status === 'done'
        ? ('ok' as const)
        : status === 'failed'
          ? ('fail' as const)
          : ('neutral' as const);
    return finish({
      kind: failed ? 'error' : 'task',
      verb: 'Update task',
      target,
      ...(status ? { badge: status.replace(/_/gu, ' '), badgeTone } : {}),
    });
  }

  if (
    normalized === 'todowrite' ||
    normalized === 'todo_write' ||
    normalized === 'update_plan_steps' ||
    normalized === 'plan'
  ) {
    const list = args?.['todos'] ?? args?.['steps'];
    const count = Array.isArray(list) ? list.length : undefined;
    return finish({
      kind: failed ? 'error' : 'task',
      verb: 'Update plan',
      target: count !== undefined ? `${count} ${count === 1 ? 'step' : 'steps'}` : 'checklist',
    });
  }

  // CodeMode / CodeModeWait / execute_code
  if (
    normalized === 'codemode' ||
    normalized === 'code_mode' ||
    normalized === 'execute_code' ||
    normalized === 'codemode_exec'
  ) {
    const desc = firstString(args, ['description', 'summary', 'title', 'label']);
    const code = firstString(args, ['code', 'script']);
    const preview = desc
      ? truncate(compactPathsInText(desc), 48)
      : code
        ? summarizeCodeScriptTarget(code)
        : undefined;
    return finish({
      kind: failed ? 'error' : 'run',
      verb: 'Execute timeline script',
      ...(preview ? { target: preview } : {}),
      ...exitBadge,
    });
  }

  if (
    normalized === 'codemodewait' ||
    normalized === 'code_mode_wait' ||
    normalized === 'wait' ||
    normalized === 'task_wait'
  ) {
    const taskId = firstString(args, ['description', 'taskId', 'task_id', 'id', 'jobId', 'name']);
    return finish({
      kind: failed ? 'error' : 'wait',
      verb: 'Wait for background task',
      ...(taskId ? { target: truncate(taskId, 32) } : {}),
      ...exitBadge,
    });
  }

  // JOY live MCP tools
  if (normalized === 'joy_edit') {
    const op = readOperationSummary(args);
    const targetParts = [op.kind, op.detail].filter((part): part is string => Boolean(part));
    return finish({
      kind: failed ? 'error' : 'timeline',
      verb: 'Timeline edit',
      target: targetParts.length > 0 ? targetParts.join(' · ') : 'composition',
      ...(failed ? { badge: 'failed', badgeTone: 'fail' as const } : {}),
    });
  }

  if (normalized === 'joy_undo') {
    return finish({
      kind: failed ? 'error' : 'timeline',
      verb: 'Undo timeline edit',
      ...(failed ? { badge: 'failed', badgeTone: 'fail' as const } : {}),
    });
  }

  if (normalized === 'joy_project_inspect' || normalized === 'joy_targets_discover') {
    const domain = firstString(args, ['domain', 'scope', 'projectId']);
    return finish({
      kind: failed ? 'error' : 'read',
      verb:
        normalized === 'joy_targets_discover'
          ? 'Discover timeline targets'
          : 'Inspect live project',
      ...(domain ? { target: truncate(domain, 32) } : {}),
    });
  }

  if (normalized.startsWith('joy_scene_')) {
    const action = normalized.slice('joy_scene_'.length).replace(/_/gu, ' ');
    return finish({
      kind: failed ? 'error' : 'render',
      verb: `Scene · ${action}`,
      ...(failed ? { badge: 'failed', badgeTone: 'fail' as const } : {}),
    });
  }

  if (normalized.startsWith('joy_render') || normalized === 'render') {
    const target = firstString(args, ['outputPath', 'output', 'target', 'compositionId']);
    return finish({
      kind: failed ? 'error' : 'render',
      verb: 'Render',
      ...(target ? { target: compactDisplayPath(target) } : {}),
      ...exitBadge,
    });
  }

  // Web fetch / search
  if (normalized === 'webfetch' || normalized === 'web_fetch' || normalized === 'fetch_url') {
    const rawUrl = firstString(args, ['url', 'Url', 'href']);
    let host = rawUrl ? truncate(rawUrl, 36) : 'page';
    if (rawUrl) {
      try {
        host = new URL(rawUrl).hostname;
      } catch {
        host = truncate(rawUrl, 36);
      }
    }
    return finish({
      kind: failed ? 'error' : 'web',
      verb: 'Fetch',
      target: host,
    });
  }

  if (normalized === 'websearch' || normalized === 'web_search' || normalized === 'search_web') {
    const query = firstString(args, ['query', 'Query', 'q']);
    return finish({
      kind: failed ? 'error' : 'search',
      verb: 'Search web',
      target: query ? `"${truncate(query, 40)}"` : 'query',
    });
  }

  // Command-like raw label (e.g. `ffmpeg -i frames/%04d.png`)
  if (
    /^(?:ffmpeg|ffprobe|node|python|pnpm|npm|git|pwsh|powershell|curl|ls|dir|cat)\b/iu.test(
      rawLabel,
    )
  ) {
    const compact = truncate(compactPathsInText(rawLabel), 56);
    return finish({
      kind: failed ? 'error' : 'run',
      verb: 'Run',
      target: compact,
      commandPreview: compact,
      ...exitBadge,
    });
  }

  if (failed) {
    return finish({
      kind: 'error',
      verb: truncate(compactPathsInText(rawLabel), 56),
      ...exitBadge,
    });
  }

  if (
    lower.startsWith('reading ') ||
    lower.startsWith('inspecting ') ||
    lower.startsWith('checked ')
  ) {
    return finish({ kind: 'read', verb: compactPathsInText(rawLabel) });
  }
  if (lower.startsWith('searching ') || lower.startsWith('finding ')) {
    return finish({ kind: 'search', verb: compactPathsInText(rawLabel) });
  }

  // Guard against raw JS snippets sent directly as a tool label (BUG-P11-JC-05)
  const embeddedScript = rawLabel.replace(/^execute timeline script\s+/iu, '');
  if (isRawJsBoilerplateLine(embeddedScript)) {
    const summary = summarizeCodeScriptTarget(embeddedScript);
    return finish({
      kind: failed ? 'error' : 'run',
      verb: 'Execute timeline script',
      ...(summary ? { target: summary } : {}),
      ...exitBadge,
    });
  }

  return finish({
    kind: 'run',
    verb: truncate(compactPathsInText(rawLabel), 64),
    ...exitBadge,
  });
}

function redactPayloadForPermission(value: unknown): unknown {
  if (typeof value === 'string') return compactPathsInText(value);
  if (Array.isArray(value)) return value.slice(0, 16).map(redactPayloadForPermission);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(?:api[_-]?key|secret|token|password|authorization|credential)/iu.test(k)) {
        out[k] = '[redacted]';
      } else {
        out[k] = redactPayloadForPermission(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Formats an incoming ACP / live-MCP permission request with human-readable
 * heading, risk classification, structured key-value rows (duration, target,
 * operation, revision), and a safe expandable JSON preview.
 */
export function formatPermissionRequestSummary(
  input: PermissionRequestSummaryInput,
): FormattedPermissionSummary {
  const argsObj =
    input.arguments !== null &&
    typeof input.arguments === 'object' &&
    !Array.isArray(input.arguments)
      ? (input.arguments as Record<string, unknown>)
      : undefined;

  const opObj =
    argsObj?.['operation'] !== null &&
    typeof argsObj?.['operation'] === 'object' &&
    !Array.isArray(argsObj?.['operation'])
      ? (argsObj['operation'] as Record<string, unknown>)
      : argsObj;

  const inferredToolName =
    input.toolName ?? (/^([a-z0-9_.:-]+)\s*:/iu.exec(input.title)?.[1]?.trim() || undefined);
  const titleOpMatch = /\(([a-z0-9_.-]+)\)/iu.exec(input.title)?.[1];
  const operationKind = firstString(opObj, ['kind', 'type', 'op', 'action']) ?? titleOpMatch;

  const isDestructive =
    input.destructive === true ||
    /destructive/iu.test(input.title) ||
    /destructive/iu.test(input.summary ?? '') ||
    /(?:delete|remove|setduration|clear|overwrite|truncate|replace)/iu.test(operationKind ?? '');

  const rows: PermissionDetailRow[] = [];
  if (inferredToolName !== undefined) {
    rows.push({ label: 'Tool', value: inferredToolName, mono: true });
  }
  if (operationKind !== undefined) {
    rows.push({ label: 'Operation', value: operationKind, mono: true });
  }

  const durationUs = firstNumber(opObj, ['durationUs', 'duration_us']);
  if (durationUs !== undefined) {
    rows.push({ label: 'Duration', value: formatDurationMicros(durationUs), mono: true });
  }
  const prevDurationUs = firstNumber(opObj, ['previousDurationUs', 'fromDurationUs']);
  if (prevDurationUs !== undefined && durationUs !== undefined) {
    rows[rows.length - 1] = {
      label: 'Duration',
      value: `${(prevDurationUs / 1_000_000).toFixed(1)}s → ${formatDurationMicros(durationUs)}`,
      mono: true,
    };
  }

  const targetClip = firstString(opObj, ['clipId', 'clip_id', 'targetId']);
  if (targetClip !== undefined) {
    rows.push({ label: 'Target clip', value: targetClip, mono: true });
  }
  const track = firstString(opObj, ['trackId', 'track_id', 'track']);
  if (track !== undefined) {
    rows.push({ label: 'Track', value: track, mono: true });
  }
  const composition = firstString(opObj, ['compositionId', 'composition_id']);
  if (composition !== undefined) {
    rows.push({ label: 'Composition', value: composition, mono: true });
  }
  const expectedRevision = firstString(argsObj, ['expectedRevision', 'baseRevision', 'revision']);
  if (expectedRevision !== undefined) {
    rows.push({ label: 'CAS revision', value: truncate(expectedRevision, 36), mono: true });
  }
  const filePath = firstString(argsObj, ['file_path', 'path', 'Path', 'TargetFile']);
  if (filePath !== undefined) {
    rows.push({ label: 'File', value: compactDisplayPath(filePath), mono: true });
  }
  const command = firstString(argsObj, ['command', 'CommandLine', 'cmd']);
  if (command !== undefined) {
    rows.push({ label: 'Command', value: truncate(compactPathsInText(command), 90), mono: true });
  }

  const heading =
    inferredToolName === 'joy_edit' && operationKind
      ? `Timeline edit · ${operationKind}`
      : inferredToolName === 'joy_scene_write_html'
        ? 'Write 3D HTML scene'
        : operationKind
          ? `${inferredToolName ?? 'Tool action'} · ${operationKind}`
          : compactPathsInText(input.summary ?? input.title);

  let jsonPreview: string | undefined;
  if (input.arguments !== undefined) {
    try {
      const pretty = JSON.stringify(redactPayloadForPermission(input.arguments), null, 2);
      if (pretty && pretty !== '{}' && pretty !== '[]') {
        jsonPreview = pretty.length > 1600 ? `${pretty.slice(0, 1597)}…` : pretty;
      }
    } catch {
      jsonPreview = compactPathsInText(String(input.arguments)).slice(0, 400);
    }
  }

  return {
    heading,
    ...(operationKind ? { operationBadge: operationKind } : {}),
    riskLabel: isDestructive
      ? 'Destructive edit'
      : input.toolKind === 'edit' || inferredToolName === 'joy_edit'
        ? 'Edit action'
        : 'Tool action',
    isDestructive,
    rows,
    ...(jsonPreview ? { jsonPreview } : {}),
  };
}

/**
 * Derives a clean, human-readable thread auto-title from the first user prompt
 * by stripping inline markdown tokens (`**`, `*`, `` ` ``) and collapsing raw
 * absolute filesystem paths (`C:/Users/.../project5/BRIEF.md` -> `BRIEF.md`).
 */
export function deriveCleanConversationTitle(
  explicitTitle: string | undefined,
  messages: readonly { readonly role: string; readonly body: string }[],
): string {
  if (explicitTitle !== undefined && explicitTitle.trim().length > 0) {
    return explicitTitle.trim();
  }
  const firstUser = messages.find((msg) => msg.role === 'user' && msg.body.trim().length > 0);
  if (firstUser === undefined) return 'New conversation';

  // Pick the first substantive line (skip bare markdown separators or empty headings).
  const candidateLine =
    firstUser.body
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.replace(/^[#>*\-\s`]+/u, '').length > 0) ?? firstUser.body;

  let cleaned = candidateLine
    .replace(/^#{1,6}\s+/u, '')
    .replace(/^[-*+•>]\s+/u, '')
    .replace(/`([^`]*)`/gu, '$1')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/\*([^*]+)\*/gu, '$1')
    .replace(ABS_PATH_RE, (match) => compactDisplayPath(match))
    .replace(/[`'"]+/gu, (quote) => (quote.includes('`') ? '' : quote))
    .replace(/\s+/gu, ' ')
    .trim();

  // If the first path was truncated or stripped to just a verb like "Read", keep a clean fallback.
  if (cleaned.length === 0) cleaned = 'New conversation';
  return cleaned.length > 48 ? `${cleaned.slice(0, 47).trimEnd()}…` : cleaned;
}
