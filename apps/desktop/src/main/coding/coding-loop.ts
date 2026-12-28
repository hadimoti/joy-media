/**
 * Hermes-style bounded multi-step coding loop with ordered segmented execution
 * (bounded-concurrency reads with strict write/command barriers), call-identity-preserving
 * directive parsing, malformed action rejection, JOY policy tool-slot budgeting,
 * cross-tool repeated-failure guardrails, post-edit verification evidence,
 * loop-level cancellation/pre-commit rechecks, and exact-resume / pruned-history context.
 *
 * Loop, segmented dispatch, guardrail, context-pruning & verification patterns adapted from
 * Hermes Agent (`agent/conversation_loop.py`, `agent/tool_dispatch_helpers.py`,
 * `agent/tool_call_batches.py`, `agent/tool_guardrails.py`, `agent/turn_tool_validation.py`,
 * `agent/verification_evidence.py`, `agent/verification_stop.py`,
 * `agent/context_compressor_prune.py`,
 * NousResearch/hermes-agent, MIT License, rev b1645bc40fa632d9a2abc3f683c8be608e53487f; see THIRD_PARTY_NOTICES.md)
 * and JOY's `bounded-tool-loop.ts` + `@joy-media/joy-agent-engine`.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  CEILING_JOY_AGENT_POLICY,
  DEFAULT_JOY_AGENT_POLICY,
  ReadConcurrencyGate,
} from '@joy-media/joy-agent-engine';
import type { CodingContextSnapshot } from './workspace-boundary.js';
import {
  DEFAULT_CODING_HISTORY_MAX_BYTES,
  elideOutputMiddle,
  truncateUtf8Bytes,
  utf8ByteLength,
} from './context-window.js';
import {
  classifyCodingAction,
  type CodingActionKind,
  type CodingActionRequest,
  type CodingActionRisk,
  type CodingToolResult,
  type WorkspaceToolExecutor,
} from './workspace-tools.js';
import {
  FULL_SUITE_RUNNER_FAMILIES,
  commandRunnerFamily,
  inferVerificationCategory,
  inferVerificationScope,
  isEffectivePassingCheck,
  isNonCodePath,
  isVerificationCheckCommand,
  isVerificationEvidenceCommand,
  isZeroTestDiscoveryCheck,
  normalizeMutationPath,
  normalizeRelativeCwd,
  isSameOrAncestorCwd,
  verificationCheckKey,
  parseRealTestCounts,
  type CodingCheckCategory,
  type CodingExecutionReport,
  type CodingFailedMutationRecord,
  type CodingParsedTestCounts,
  type CodingVerificationCheckRecord,
  type CodingVerificationScope,
  type CodingVerificationStatus,
} from './verification-evidence.js';
import {
  extractRequestedCheckCategories,
  isAdvisoryOrExamplePrompt,
  isVerificationExecutionRequest,
} from './verification-intent.js';
import {
  buildExecutionReport as buildExecutionReportFromState,
  buildFactualOutcomeSummary as buildFactualOutcomeSummaryFromState,
  claimsFullSuiteVerification,
  claimsPassedVerification,
  composeVerifiedFullReply,
  computeVerificationStatus,
  extractStructuredFinalExplanation,
  hasFullCheckForAllCategories,
  hasUnquotedZeroActionPassClaim,
  type CodingExecutionStateSnapshot,
} from './execution-report.js';

export {
  extractRequestedCheckCategories,
  isVerificationExecutionRequest,
  parseRealTestCounts,
  type CodingCheckCategory,
  type CodingExecutionReport,
  type CodingFailedMutationRecord,
  type CodingParsedTestCounts,
  type CodingVerificationCheckRecord,
  type CodingVerificationScope,
  type CodingVerificationStatus,
};

export type CodingActionWithIdentity = CodingActionRequest & {
  readonly callId?: string | undefined;
};

export interface CodingTaskItem {
  readonly id: string;
  readonly title: string;
  readonly status: 'pending' | 'in_progress' | 'done' | 'blocked';
}

export interface CodingStepResultRecord {
  readonly step: number;
  readonly kind: CodingActionKind;
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly exitCode?: number | null | undefined;
  readonly summary: string;
  readonly output: string;
  readonly changedFiles?: readonly string[] | undefined;
  readonly commandDisplay?: string | undefined;
  readonly guardrailNotice?: string | undefined;
}

export interface CodingStepHistoryEntry {
  readonly step: number;
  readonly results: readonly CodingStepResultRecord[];
  readonly notes: readonly string[];
}

export interface CodingStepPromptContext {
  readonly step: number;
  readonly maxSteps: number;
  readonly workspaceDisplayName: string;
  readonly userPrompt: string;
  readonly activeGoal?: string | undefined;
  readonly continuationMode?: 'exact' | 'history' | undefined;
  readonly tasks: readonly CodingTaskItem[];
  readonly steeringNotes: readonly string[];
  readonly newSteeringNotes: readonly string[];
  readonly changedFiles: readonly string[];
  readonly failedMutations?: readonly CodingFailedMutationRecord[] | undefined;
  readonly stepHistory: readonly CodingStepHistoryEntry[];
  readonly latestVerificationCheck?: CodingVerificationCheckRecord | undefined;
  readonly latestUnresolvedFailure?: CodingVerificationCheckRecord | undefined;
  readonly unresolvedFailures?: readonly CodingVerificationCheckRecord[] | undefined;
  readonly verificationStatus: CodingVerificationStatus;
  readonly pendingNotice?: string | undefined;
}

export interface PendingCodingApprovalRequest {
  readonly actionId: string;
  readonly actionDigest: string;
  readonly kind: CodingActionKind;
  readonly risk: CodingActionRisk;
  readonly destructive: boolean;
  readonly summary: string;
  readonly reason: string;
  readonly workspaceDisplayName: string;
  readonly affectedFiles: readonly string[];
  readonly commandDisplay?: string | undefined;
  readonly cwdRelative?: string | undefined;
  readonly diffPreview?: string | undefined;
}

export interface CodingLoopStepProgress {
  readonly step: number;
  readonly maxSteps: number;
  readonly phase: 'thinking' | 'running-tools' | 'awaiting-approval' | 'completed';
  readonly summary: string;
  readonly tasks: readonly CodingTaskItem[];
  readonly recentToolResults: readonly {
    readonly kind: CodingActionKind;
    readonly ok: boolean;
    readonly summary: string;
  }[];
}

export interface CodingModelStepOutput {
  readonly ok: true;
  readonly text: string;
  readonly modelId?: string | undefined;
  readonly bindingRefId?: string | undefined;
  readonly bindingRevision?: number | undefined;
  readonly continuationMode?: 'exact' | 'history' | undefined;
}

export type CodingModelStepResult =
  | CodingModelStepOutput
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly cancelled?: boolean | undefined;
    };

export interface CodingLoopOptions {
  readonly workspaceRoot: string;
  readonly workspaceContext: CodingContextSnapshot;
  readonly userPrompt: string;
  readonly executor: WorkspaceToolExecutor;
  readonly initialTasks?: readonly CodingTaskItem[] | undefined;
  readonly activeGoal?: string | undefined;
  /** When true, keeps JOY's timeline `edit_plan` v1 schema available in the same session. */
  readonly allowTimelineEditPlan?: boolean | undefined;
  /** Plan-only mode (`/plan`): allows read-only inspection only, refuses writes & commands. */
  readonly planOnly?: boolean | undefined;
  readonly maxSteps?: number | undefined;
  readonly maxToolCalls?: number | undefined;
  readonly maxConcurrentReads?: number | undefined;
  readonly maxIdenticalFailures?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /**
   * Optional ownership/cancellation pre-commit recheck invoked around awaits and
   * immediately before executing any mutation after approval resolves.
   */
  readonly assertCanCommit?:
    | (() => {
        readonly ok: boolean;
        readonly code?: string | undefined;
        readonly message?: string | undefined;
      })
    | undefined;
  /** Optional custom step-prompt builder (allows external context-window integration). */
  readonly buildStepPrompt?: ((ctx: CodingStepPromptContext) => string) | undefined;
  /** Invokes one model step with the current prompt + coding system prompt. */
  readonly runModelStep: (input: {
    readonly step: number;
    readonly promptText: string;
    readonly systemPrompt: string;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<CodingModelStepResult>;
  /**
   * Decides whether a mutating/command action may proceed.
   * For desktop: can return `{ approved: true }` immediately or prompt desktop UI.
   * For Telegram: honors `/approve` mode & sends an explicit review card with `Approve once`/`Deny`.
   */
  readonly requestApproval: (
    request: PendingCodingApprovalRequest,
  ) => Promise<{ readonly approved: boolean; readonly reason?: string | undefined }>;
  /** Optional live steering hook drained before each subsequent loop step. */
  readonly consumeSteering?: (() => readonly string[]) | undefined;
  readonly onProgress?: ((progress: CodingLoopStepProgress) => void) | undefined;
  readonly onTasksUpdated?: ((tasks: readonly CodingTaskItem[]) => void) | undefined;
}

export type CodingLoopOutcome =
  | {
      readonly ok: true;
      readonly kind: 'answer' | 'timeline-edit-plan';
      readonly text: string;
      readonly stepsExecuted: number;
      readonly tasks: readonly CodingTaskItem[];
      readonly changedFiles: readonly string[];
      readonly checkpointIds: readonly string[];
      readonly lastDiff: string;
      readonly verificationStatus?: CodingVerificationStatus | undefined;
      readonly verificationSummary?: string | undefined;
      readonly verificationChecks?: readonly CodingVerificationCheckRecord[] | undefined;
      readonly executionReport?: CodingExecutionReport | undefined;
      readonly modelId?: string | undefined;
      readonly bindingRefId?: string | undefined;
      readonly bindingRevision?: number | undefined;
      readonly continuationMode?: 'exact' | 'history' | undefined;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly cancelled?: boolean | undefined;
      readonly stepsExecuted: number;
      readonly tasks: readonly CodingTaskItem[];
      readonly changedFiles: readonly string[];
      readonly checkpointIds: readonly string[];
      readonly lastDiff?: string | undefined;
      readonly verificationStatus?: CodingVerificationStatus | undefined;
      readonly verificationSummary?: string | undefined;
      readonly verificationChecks?: readonly CodingVerificationCheckRecord[] | undefined;
      readonly executionReport?: CodingExecutionReport | undefined;
    };

const VALID_ACTION_KINDS: ReadonlySet<string> = new Set<CodingActionKind>([
  'list_files',
  'search_text',
  'read_file',
  'patch_file',
  'patch_files',
  'write_file',
  'diff',
  'git_status',
  'run_command',
  'job_status',
  'job_tail',
  'job_stop',
  'update_tasks',
]);

const PARALLEL_SAFE_READ_KINDS: ReadonlySet<CodingActionKind> = new Set<CodingActionKind>([
  'list_files',
  'search_text',
  'read_file',
  'diff',
  'git_status',
  'job_status',
  'job_tail',
]);

const MUTATING_FILE_KINDS: ReadonlySet<CodingActionKind> = new Set<CodingActionKind>([
  'patch_file',
  'patch_files',
  'write_file',
]);

const PRUNABLE_READ_RESULT_MIN_CHARS = 400;
const MAX_STEP_RESULT_OUTPUT_BYTES = 6_000;
const MAX_HISTORY_PRIOR_BYTES = 12_000;
const MAX_MALFORMED_DIRECTIVE_RETRIES = 2;

function hasNonEmptyTimelineOperations(rawText: string): boolean {
  const { candidates } = extractDirectiveCandidates(rawText);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate.text) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      if (!isJoyTimelineEditPlan(rec)) continue;
      const ops = Array.isArray(rec['operations'])
        ? rec['operations']
        : Array.isArray(rec['ops'])
          ? rec['ops']
          : [];
      if (ops.length > 0) return true;
    } catch {
      // Ignore non-JSON candidate spans.
    }
  }
  return false;
}

function clampPositiveInt(
  requested: number | undefined,
  fallback: number,
  ceiling: number,
): number {
  if (
    typeof requested !== 'number' ||
    !Number.isFinite(requested) ||
    !Number.isInteger(requested) ||
    requested < 1
  ) {
    return Math.min(fallback, ceiling);
  }
  return Math.min(requested, ceiling);
}

interface TextSpanCandidate {
  readonly kind: 'json' | 'xml';
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function extractBalancedObjectBoundsAt(
  rawText: string,
  startIndex: number,
): { readonly end: number; readonly text: string } | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < rawText.length; i += 1) {
    const ch = rawText[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return { end: i + 1, text: rawText.slice(startIndex, i + 1) };
      }
    }
  }
  return undefined;
}

/**
 * Replaces single-backtick inline code spans (not triple-backtick code fences) with spaces
 * of identical length so prose referencing `` `{"joy_actions": ...}` `` or `` `<tool_call>` ``
 * is never misidentified as a malformed directive, while preserving character indices.
 */
function maskInlineBacktickSpans(rawText: string): string {
  const chars = Array.from(rawText);
  let i = 0;
  while (i < rawText.length) {
    if (rawText[i] === '`') {
      if (rawText.startsWith('```', i)) {
        // Skip past opening fence marker; fenced blocks are NOT masked because
        // models legitimately wrap JSON action envelopes inside ```json ... ``` fences.
        i += 3;
        continue;
      }
      const closeIdx = rawText.indexOf('`', i + 1);
      if (closeIdx !== -1 && !rawText.slice(i + 1, closeIdx).includes('\n')) {
        for (let j = i; j <= closeIdx; j += 1) {
          chars[j] = ' ';
        }
        i = closeIdx + 1;
        continue;
      }
    }
    i += 1;
  }
  return chars.join('');
}

function extractDirectiveCandidates(rawText: string): {
  readonly candidates: readonly TextSpanCandidate[];
  readonly malformedReasons: readonly string[];
} {
  const out: TextSpanCandidate[] = [];
  const seenSpans = new Set<string>();
  const malformedReasons: string[] = [];
  const maskedText = maskInlineBacktickSpans(rawText);

  const addCandidate = (candidate: TextSpanCandidate): void => {
    const key = `${candidate.kind}:${candidate.start}:${candidate.end}`;
    if (seenSpans.has(key)) return;
    seenSpans.add(key);
    out.push(candidate);
  };

  // 1. Full trimmed JSON object.
  const firstNonWs = rawText.search(/\S/);
  if (firstNonWs !== -1) {
    let lastNonWs = rawText.length - 1;
    while (lastNonWs > firstNonWs && /\s/.test(rawText[lastNonWs]!)) {
      lastNonWs -= 1;
    }
    if (rawText[firstNonWs] === '{' && rawText[lastNonWs] === '}') {
      // Only treat the whole document as one JSON object when the opening `{` closes at
      // `lastNonWs + 1` (or is unbalanced/truncated); adjacent bare objects `{...}\n{...}`
      // are extracted individually in Step 3 instead of failing as a single invalid span.
      const fullBalanced = extractBalancedObjectBoundsAt(rawText, firstNonWs);
      if (fullBalanced === undefined || fullBalanced.end === lastNonWs + 1) {
        addCandidate({
          kind: 'json',
          start: firstNonWs,
          end: lastNonWs + 1,
          text: rawText.slice(firstNonWs, lastNonWs + 1),
        });
      }
    }
  }

  // 2. Fenced JSON blocks (```json ... ``` or ``` ... ```).
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(rawText)) !== null) {
    const fullMatch = match[0] ?? '';
    const innerRaw = match[1] ?? '';
    const innerOffsetInMatch = fullMatch.indexOf(innerRaw);
    const innerTrimStart = innerRaw.search(/\S/);
    if (innerTrimStart === -1) continue;
    let innerTrimEnd = innerRaw.length - 1;
    while (innerTrimEnd > innerTrimStart && /\s/.test(innerRaw[innerTrimEnd]!)) {
      innerTrimEnd -= 1;
    }
    const trimmedInner = innerRaw.slice(innerTrimStart, innerTrimEnd + 1);
    const absStart = match.index + innerOffsetInMatch + innerTrimStart;
    const absEnd = match.index + innerOffsetInMatch + innerTrimEnd + 1;
    if (trimmedInner.startsWith('{') && trimmedInner.endsWith('}')) {
      addCandidate({ kind: 'json', start: absStart, end: absEnd, text: trimmedInner });
    } else if (/\{\s*"(?:joy_action|joy_actions)"\s*:/.test(trimmedInner)) {
      malformedReasons.push('Truncated or unbalanced joy_actions JSON inside code fence.');
    }
  }

  // 3. Inline JSON directive objects preceded or followed by prose or <tool_call> tags.
  const inlineStartRe = /\{\s*"(?:joy_action|joy_actions|actions|version|kind|final)"\s*:/g;
  while ((match = inlineStartRe.exec(maskedText)) !== null) {
    const balanced = extractBalancedObjectBoundsAt(rawText, match.index);
    if (balanced !== undefined) {
      addCandidate({
        kind: 'json',
        start: match.index,
        end: balanced.end,
        text: balanced.text,
      });
    } else if (/^\{\s*"(?:joy_action|joy_actions)"\s*:/.test(match[0] ?? '')) {
      malformedReasons.push('Truncated or unbalanced joy_actions JSON envelope.');
    }
  }

  // 4. XML <function=...>...</function> tool calls.
  if (/<function\s*=/i.test(maskedText) || /<tool_call\b/i.test(maskedText)) {
    const fnRe = /<function\s*=\s*["']?([a-zA-Z0-9_]+)["']?\s*>([\s\S]*?)<\/function>/gi;
    let fnMatch: RegExpExecArray | null;
    while ((fnMatch = fnRe.exec(maskedText)) !== null) {
      addCandidate({
        kind: 'xml',
        start: fnMatch.index,
        end: fnMatch.index + fnMatch[0].length,
        text: rawText.slice(fnMatch.index, fnMatch.index + fnMatch[0].length),
      });
    }

    const openFnCount = (maskedText.match(/<function\s*=/gi) ?? []).length;
    const closeFnCount = (maskedText.match(/<\/function\s*>/gi) ?? []).length;
    if (openFnCount > closeFnCount) {
      malformedReasons.push('Unclosed <function=...> tool call tag.');
    }

    const openToolCallCount = (maskedText.match(/<tool_call\b[^>]*>/gi) ?? []).length;
    const closeToolCallCount = (maskedText.match(/<\/tool_call\s*>/gi) ?? []).length;
    if (openToolCallCount > closeToolCallCount) {
      malformedReasons.push('Unclosed <tool_call> tag.');
    }
  }

  // Sort in exact document order; when two spans start at the same offset, prefer the outer span.
  out.sort((a, b) => (a.start !== b.start ? a.start - b.start : b.end - a.end));
  return { candidates: out, malformedReasons };
}

function isJoyTimelineEditPlan(obj: Record<string, unknown>): boolean {
  return obj['kind'] === 'edit_plan' && obj['version'] === 1;
}

function isOptionalNonEmptyString(value: unknown, maxLen = 4_096): boolean {
  return (
    value === undefined ||
    (typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen)
  );
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalPositiveInt(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 1)
  );
}

function isOptionalNonNegativeInt(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0)
  );
}

function validateCodingActionShape(
  raw: unknown,
):
  | { readonly ok: true; readonly action: CodingActionWithIdentity }
  | { readonly ok: false; readonly reason: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'Action entry must be a JSON object.' };
  }
  const rec = raw as Record<string, unknown>;
  const kind = rec['kind'];
  if (typeof kind !== 'string' || !VALID_ACTION_KINDS.has(kind)) {
    return { ok: false, reason: `Unknown or missing action kind "${String(kind ?? '')}".` };
  }
  if (rec['callId'] !== undefined && !isOptionalNonEmptyString(rec['callId'], 128)) {
    return {
      ok: false,
      reason: `Action "${kind}" has invalid callId (must be a non-empty string <= 128 chars).`,
    };
  }

  switch (kind as CodingActionKind) {
    case 'list_files':
      if (
        !isOptionalString(rec['path']) ||
        !isOptionalString(rec['glob']) ||
        !isOptionalNonNegativeInt(rec['offset']) ||
        !isOptionalPositiveInt(rec['maxResults'])
      ) {
        return { ok: false, reason: 'Invalid list_files arguments.' };
      }
      break;
    case 'search_text':
      if (
        typeof rec['query'] !== 'string' ||
        rec['query'].trim().length === 0 ||
        !isOptionalString(rec['path']) ||
        !isOptionalString(rec['glob']) ||
        (rec['regex'] !== undefined && typeof rec['regex'] !== 'boolean') ||
        !isOptionalNonNegativeInt(rec['offset']) ||
        !isOptionalPositiveInt(rec['maxResults'])
      ) {
        return {
          ok: false,
          reason: 'Invalid search_text arguments (requires non-empty string query).',
        };
      }
      break;
    case 'read_file':
      if (
        typeof rec['path'] !== 'string' ||
        rec['path'].trim().length === 0 ||
        !isOptionalPositiveInt(rec['startLine']) ||
        !isOptionalPositiveInt(rec['endLine'])
      ) {
        return {
          ok: false,
          reason: 'Invalid read_file arguments (requires non-empty string path).',
        };
      }
      break;
    case 'patch_file':
      if (
        typeof rec['path'] !== 'string' ||
        rec['path'].trim().length === 0 ||
        typeof rec['oldText'] !== 'string' ||
        typeof rec['newText'] !== 'string' ||
        !isOptionalString(rec['expectedHash']) ||
        !isOptionalString(rec['summary'])
      ) {
        return {
          ok: false,
          reason: 'Invalid patch_file arguments (requires string path, oldText, newText).',
        };
      }
      break;
    case 'patch_files':
      if (
        !Array.isArray(rec['edits']) ||
        rec['edits'].length === 0 ||
        !isOptionalString(rec['summary'])
      ) {
        return {
          ok: false,
          reason: 'Invalid patch_files arguments (requires non-empty edits array).',
        };
      }
      for (const edit of rec['edits']) {
        if (typeof edit !== 'object' || edit === null || Array.isArray(edit)) {
          return { ok: false, reason: 'Invalid edit entry inside patch_files.edits.' };
        }
        const e = edit as Record<string, unknown>;
        if (
          typeof e['path'] !== 'string' ||
          e['path'].trim().length === 0 ||
          typeof e['oldText'] !== 'string' ||
          typeof e['newText'] !== 'string' ||
          !isOptionalString(e['expectedHash'])
        ) {
          return {
            ok: false,
            reason: 'Each patch_files edit requires string path, oldText, and newText.',
          };
        }
      }
      break;
    case 'write_file':
      if (
        typeof rec['path'] !== 'string' ||
        rec['path'].trim().length === 0 ||
        typeof rec['content'] !== 'string' ||
        !isOptionalString(rec['expectedHash']) ||
        !isOptionalString(rec['summary'])
      ) {
        return {
          ok: false,
          reason: 'Invalid write_file arguments (requires string path and content).',
        };
      }
      break;
    case 'diff':
      if (!isOptionalString(rec['path'])) {
        return { ok: false, reason: 'Invalid diff arguments (path must be a string).' };
      }
      break;
    case 'git_status':
      break;
    case 'run_command':
      if (
        typeof rec['command'] !== 'string' ||
        rec['command'].trim().length === 0 ||
        (rec['args'] !== undefined &&
          (!Array.isArray(rec['args']) ||
            !rec['args'].every((item) => typeof item === 'string'))) ||
        !isOptionalString(rec['cwd']) ||
        (rec['timeoutMs'] !== undefined &&
          (typeof rec['timeoutMs'] !== 'number' ||
            !Number.isFinite(rec['timeoutMs']) ||
            rec['timeoutMs'] <= 0))
      ) {
        return {
          ok: false,
          reason:
            'Invalid run_command arguments (command must be a non-empty string and args must be a string array).',
        };
      }
      break;
    case 'job_status':
      if (!isOptionalString(rec['jobId'])) {
        return { ok: false, reason: 'Invalid job_status arguments (jobId must be a string).' };
      }
      break;
    case 'job_tail':
      if (
        typeof rec['jobId'] !== 'string' ||
        rec['jobId'].trim().length === 0 ||
        !isOptionalPositiveInt(rec['lines'])
      ) {
        return {
          ok: false,
          reason: 'Invalid job_tail arguments (requires non-empty string jobId).',
        };
      }
      break;
    case 'job_stop':
      if (typeof rec['jobId'] !== 'string' || rec['jobId'].trim().length === 0) {
        return {
          ok: false,
          reason: 'Invalid job_stop arguments (requires non-empty string jobId).',
        };
      }
      break;
    case 'update_tasks':
      if (!Array.isArray(rec['tasks'])) {
        return { ok: false, reason: 'Invalid update_tasks arguments (requires tasks array).' };
      }
      for (const item of rec['tasks']) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          return { ok: false, reason: 'Each update_tasks item must be an object.' };
        }
        const t = item as Record<string, unknown>;
        if (
          typeof t['title'] !== 'string' ||
          t['title'].trim().length === 0 ||
          !isOptionalString(t['id']) ||
          !isOptionalString(t['status'])
        ) {
          return { ok: false, reason: 'Each update_tasks item requires a non-empty string title.' };
        }
      }
      break;
  }

  return { ok: true, action: rec as unknown as CodingActionWithIdentity };
}

function extractActionsFromEnvelope(raw: unknown): {
  readonly actions: CodingActionWithIdentity[];
  readonly invalidReasons: string[];
} {
  if (Array.isArray(raw)) {
    const list: CodingActionWithIdentity[] = [];
    const invalidReasons: string[] = [];
    for (const item of raw) {
      const sub = extractActionsFromEnvelope(item);
      list.push(...sub.actions);
      invalidReasons.push(...sub.invalidReasons);
    }
    return { actions: list, invalidReasons };
  }
  if (typeof raw !== 'object' || raw === null) {
    return { actions: [], invalidReasons: ['Action entry must be a JSON object.'] };
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec['kind'] === 'string' && VALID_ACTION_KINDS.has(rec['kind'])) {
    const validated = validateCodingActionShape(rec);
    return validated.ok
      ? { actions: [validated.action], invalidReasons: [] }
      : { actions: [], invalidReasons: [validated.reason] };
  }
  if (Array.isArray(rec['actions'])) {
    return extractActionsFromEnvelope(rec['actions']);
  }
  if (Array.isArray(rec['joy_actions'])) {
    return extractActionsFromEnvelope(rec['joy_actions']);
  }
  if (rec['joy_action'] !== undefined) {
    return extractActionsFromEnvelope(rec['joy_action']);
  }
  return {
    actions: [],
    invalidReasons: [`Unknown or malformed action entry (kind: "${String(rec['kind'] ?? '')}").`],
  };
}

export type ParsedModelDirective =
  | { readonly type: 'actions'; readonly actions: readonly CodingActionWithIdentity[] }
  | { readonly type: 'timeline-edit-plan'; readonly rawText: string }
  | { readonly type: 'final'; readonly text: string }
  | { readonly type: 'malformed'; readonly rawText: string; readonly reason: string };

function parseSingleXmlToolCallAction(xmlBlock: string): {
  readonly action?: CodingActionWithIdentity | undefined;
  readonly invalidReason?: string | undefined;
} {
  const fnRe = /^<function\s*=\s*["']?([a-zA-Z0-9_]+)["']?\s*>([\s\S]*?)<\/function>$/i;
  const fnMatch = fnRe.exec(xmlBlock.trim());
  if (!fnMatch) {
    return { invalidReason: 'Malformed XML <function> tool call.' };
  }
  const kind = (fnMatch[1] ?? '').trim();
  if (!VALID_ACTION_KINDS.has(kind)) {
    return { invalidReason: `Unknown XML tool action kind "${kind}".` };
  }
  const body = fnMatch[2] ?? '';
  const actionObj: Record<string, unknown> = { kind };
  const paramRe = /<parameter\s+name\s*=\s*["']?([a-zA-Z0-9_]+)["']?\s*>([\s\S]*?)<\/parameter>/gi;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = paramRe.exec(body)) !== null) {
    const key = (pMatch[1] ?? '').trim();
    const rawVal = (pMatch[2] ?? '').trim();
    if (!key) continue;
    if (
      (rawVal.startsWith('[') && rawVal.endsWith(']')) ||
      (rawVal.startsWith('{') && rawVal.endsWith('}')) ||
      rawVal === 'true' ||
      rawVal === 'false' ||
      /^-?\d+(?:\.\d+)?$/.test(rawVal)
    ) {
      try {
        actionObj[key] = JSON.parse(rawVal);
        continue;
      } catch {
        // Fall back to string value.
      }
    }
    actionObj[key] = rawVal;
  }
  const validated = validateCodingActionShape(actionObj);
  if (!validated.ok) {
    return { invalidReason: validated.reason };
  }
  return { action: validated.action };
}

function getActionCallId(action: CodingActionWithIdentity): string | undefined {
  const raw = action.callId;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Parses model output into typed coding actions (`joy_action` / `joy_actions`),
 * a JOY timeline `edit_plan` v1 passthrough, a malformed-envelope diagnostic,
 * or a final plain-text answer.
 *
 * Preserves exact model call order and distinct repeated calls (e.g.
 * `[run_command(test), patch_file, run_command(test)]`). Deduplicates ONLY
 * overlapping parser source spans or explicit transport replays sharing the
 * same non-empty `callId`.
 */
export function parseCodingModelDirective(rawText: string): ParsedModelDirective {
  const { candidates, malformedReasons } = extractDirectiveCandidates(rawText);
  const collectedActions: CodingActionWithIdentity[] = [];
  const consumedSpans: Array<{ readonly start: number; readonly end: number }> = [];
  const seenCallIds = new Map<string, string>();
  const envelopeErrors: string[] = [...malformedReasons];
  let explicitFinal: string | undefined;

  const overlapsConsumed = (start: number, end: number): boolean =>
    consumedSpans.some((span) => start < span.end && end > span.start);

  const pushActions = (actions: readonly CodingActionWithIdentity[]): void => {
    for (const act of actions) {
      const callId = getActionCallId(act);
      if (callId !== undefined) {
        const digest = actionSignature(act);
        const existingDigest = seenCallIds.get(callId);
        if (existingDigest !== undefined) {
          if (existingDigest !== digest) {
            envelopeErrors.push(
              `Conflicting reuse of callId "${callId}" for different action payloads in the same response.`,
            );
          }
          continue;
        }
        seenCallIds.set(callId, digest);
      }
      collectedActions.push(act);
    }
  };

  for (const candidate of candidates) {
    if (overlapsConsumed(candidate.start, candidate.end)) continue;

    if (candidate.kind === 'xml') {
      const parsedXml = parseSingleXmlToolCallAction(candidate.text);
      consumedSpans.push({ start: candidate.start, end: candidate.end });
      if (parsedXml.action !== undefined) {
        pushActions([parsedXml.action]);
      } else if (parsedXml.invalidReason !== undefined) {
        envelopeErrors.push(parsedXml.invalidReason);
      }
      continue;
    }

    const looksLikeJoyEnvelope = /"\s*(?:joy_action|joy_actions)\s*"\s*:/.test(candidate.text);
    try {
      const parsed = JSON.parse(candidate.text) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      if (isJoyTimelineEditPlan(rec)) {
        return { type: 'timeline-edit-plan', rawText };
      }

      let foundEnvelope = false;
      const candidateActions: CodingActionWithIdentity[] = [];
      const candidateInvalidReasons: string[] = [];

      if (rec['joy_action'] !== undefined) {
        foundEnvelope = true;
        const extracted = extractActionsFromEnvelope(rec['joy_action']);
        candidateActions.push(...extracted.actions);
        candidateInvalidReasons.push(...extracted.invalidReasons);
      }
      if (rec['joy_actions'] !== undefined) {
        foundEnvelope = true;
        if (!Array.isArray(rec['joy_actions']) || rec['joy_actions'].length === 0) {
          candidateInvalidReasons.push('joy_actions must be a non-empty array of action objects.');
        } else {
          const extracted = extractActionsFromEnvelope(rec['joy_actions']);
          candidateActions.push(...extracted.actions);
          candidateInvalidReasons.push(...extracted.invalidReasons);
        }
      }
      if (
        Array.isArray(rec['actions']) &&
        rec['joy_action'] === undefined &&
        rec['joy_actions'] === undefined
      ) {
        const extracted = extractActionsFromEnvelope(rec['actions']);
        if (extracted.actions.length > 0) {
          foundEnvelope = true;
          candidateActions.push(...extracted.actions);
          candidateInvalidReasons.push(...extracted.invalidReasons);
        }
      }

      if (foundEnvelope) {
        consumedSpans.push({ start: candidate.start, end: candidate.end });
        if (candidateInvalidReasons.length > 0 || candidateActions.length === 0) {
          envelopeErrors.push(
            candidateInvalidReasons[0] ??
              'Malformed or invalid action entry inside joy_actions envelope.',
          );
        } else {
          pushActions(candidateActions);
        }
        continue;
      }

      if (typeof rec['final'] === 'string' && rec['final'].trim().length > 0) {
        consumedSpans.push({ start: candidate.start, end: candidate.end });
        explicitFinal = rec['final'].trim();
      }
    } catch {
      if (looksLikeJoyEnvelope) {
        consumedSpans.push({ start: candidate.start, end: candidate.end });
        envelopeErrors.push('Invalid JSON syntax inside joy_actions envelope.');
      }
    }
  }

  // Catch <tool_call>...</tool_call> blocks that contained no valid actions.
  const maskedText = maskInlineBacktickSpans(rawText);
  if (
    collectedActions.length === 0 &&
    /<tool_call\b[^>]*>[\s\S]*?<\/tool_call\s*>/i.test(maskedText)
  ) {
    envelopeErrors.push('Malformed <tool_call> block contained no valid coding actions.');
  }

  if (envelopeErrors.length > 0) {
    return {
      type: 'malformed',
      rawText,
      reason: envelopeErrors[0]!,
    };
  }
  if (collectedActions.length > 0) {
    return { type: 'actions', actions: collectedActions };
  }
  if (explicitFinal !== undefined) {
    return { type: 'final', text: explicitFinal };
  }
  return { type: 'final', text: rawText.trim() };
}

/**
 * Builds the stable, cache-friendly system prompt for the coding harness.
 * Volatile per-step data (checklist updates, tool results, steering, verification nudges)
 * is delivered in the step prompt via `buildCodingStepPrompt`.
 */
export function buildCodingHarnessSystemPrompt(input: {
  readonly workspaceContext: CodingContextSnapshot;
  readonly tasks?: readonly CodingTaskItem[] | undefined;
  readonly activeGoal?: string | undefined;
  readonly planOnly?: boolean | undefined;
  readonly allowTimelineEditPlan?: boolean | undefined;
}): string {
  const lines: string[] = [
    'You are JoyCode running inside JOY Media with a trusted host coding harness.',
    'You do NOT have direct CLI tools; instead request typed host actions by replying with ONLY a raw JSON object (no prose, no <tool_call> tags):',
    '{"joy_actions": [ {"kind": "...", ...} ]}',
    'Always use top-level {"joy_actions": [ ... ]} even for a single action, and you may batch update_tasks with read/run actions in the same array.',
    '',
    'Available actions:',
    '- Read-only (adjacent reads run with bounded concurrency):',
    '  • list_files: {"kind":"list_files","path":".","glob":"**/*.ts"}',
    '  • search_text: {"kind":"search_text","query":"foo","path":"."}',
    '  • read_file: {"kind":"read_file","path":"src/app.ts","startLine":1,"endLine":120}',
    '  • diff: {"kind":"diff"}  |  git_status: {"kind":"git_status"}',
    '  • job_status: {"kind":"job_status"}  |  job_tail: {"kind":"job_tail","jobId":"...","lines":40}',
    '  • update_tasks: {"kind":"update_tasks","tasks":[{"title":"Reproduce failing test","status":"in_progress"}]}',
    ...(input.planOnly
      ? [
          '(PLAN-ONLY MODE: Do NOT request patch_file, patch_files, write_file, or run_command. Inspect files and return a concise plan.)',
        ]
      : [
          '- Mutations & verification (ordered barriers, host-checkpointed & approval-checked):',
          '  • patch_file: {"kind":"patch_file","path":"src/a.js","oldText":"...","newText":"...","expectedHash":"<hash from read_file>","summary":"Fix bug"}',
          '  • patch_files: {"kind":"patch_files","edits":[{"path":"...","oldText":"...","newText":"..."}],"summary":"..."}',
          '  • write_file: {"kind":"write_file","path":"src/new.js","content":"...","summary":"..."}',
          '  • run_command: {"kind":"run_command","command":"node","args":["--test"],"cwd":"."}',
          '  • job_stop: {"kind":"job_stop","jobId":"..."}',
        ]),
    '',
    'Workflow rules:',
    '1. Actions execute in exact array order: contiguous reads may run in parallel, while writes, commands, and job_stop act as strict ordering barriers.',
    '2. For bug fixes or code tasks: update a short task checklist, reproduce the failing check first, read the relevant files, apply minimal precise patches using expectedHash, rerun the smallest verifying test AFTER your last edit, and check diff.',
    '3. When completely done (or blocked/clarifying), reply in clean plain Markdown text WITHOUT a joy_action wrapper. Include actual diff summary and real test exit code/output.',
    '4. Never fabricate file contents, patches, or test results, and never claim tests pass when the latest post-edit check failed or has not run.',
    ...(input.allowTimelineEditPlan
      ? [
          '5. If the user asks to edit the JOY Media video timeline (clips, markers, title cards), return a JOY timeline {"version":1,"kind":"edit_plan",...} JSON instead of coding actions.',
        ]
      : []),
    '',
    'Workspace context:',
    input.workspaceContext.summaryText,
  ];
  if (input.activeGoal && input.activeGoal.trim().length > 0) {
    lines.push('', `Active session goal: ${input.activeGoal.trim()}`);
  }
  return lines.join('\n');
}

function canonicalizeForHash(value: unknown, skipCallId = false): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForHash(item, false));
  }
  if (typeof value === 'object' && value !== null) {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      if (skipCallId && key === 'callId') continue;
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) {
        sorted[key] = canonicalizeForHash(val, false);
      }
    }
    return sorted;
  }
  return value;
}

function actionSignature(action: CodingActionWithIdentity): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalizeForHash(action, true)))
    .digest('hex')
    .slice(0, 16);
}

function extractDiagnosticTail(output: string, maxLines = 5, maxChars = 400): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return '';
  return lines.slice(-maxLines).join('\n').slice(-maxChars);
}

function computeFailureSignature(action: CodingActionWithIdentity, res: CodingToolResult): string {
  const payloadDigest = actionSignature(action);
  if (action.kind === 'run_command') {
    const exitPart = res.timedOut
      ? 'timed-out'
      : res.exitCode !== undefined && res.exitCode !== null
        ? `exit_${res.exitCode}`
        : (res.code ?? 'err');
    const tail = extractDiagnosticTail(res.output, 5, 500);
    const tailHash = createHash('sha256').update(tail).digest('hex').slice(0, 12);
    return `${payloadDigest}:${exitPart}:${tailHash}`;
  }
  return `${payloadDigest}:${res.code ?? res.summary}`;
}

async function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly value: T }> {
  if (signal?.aborted) {
    void promise.catch(() => {});
    return { aborted: true };
  }
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  return new Promise<{ readonly aborted: true } | { readonly aborted: false; readonly value: T }>(
    (resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        void promise.catch(() => {});
        resolve({ aborted: true });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve({ aborted: false, value });
        },
        (error) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    },
  );
}

function formatResultBlock(
  rec: CodingStepResultRecord,
  pruneLargeRead: boolean,
  maxOutputBytes = MAX_STEP_RESULT_OUTPUT_BYTES,
): string {
  const statusTag = rec.ok
    ? 'ok'
    : `error:${rec.code ?? (rec.exitCode !== undefined && rec.exitCode !== null ? `exit_${rec.exitCode}` : 'failed')}`;
  const isPrunableRead =
    pruneLargeRead &&
    rec.ok &&
    PARALLEL_SAFE_READ_KINDS.has(rec.kind) &&
    rec.output.length > PRUNABLE_READ_RESULT_MIN_CHARS;
  if (isPrunableRead) {
    return `[Action ${rec.kind} (${statusTag}) — prior output pruned (${rec.output.length} chars): ${rec.summary}]`;
  }
  const truncatedOut = elideOutputMiddle(rec.output, maxOutputBytes);
  const lines = [`[Action ${rec.kind} (${statusTag})]`, `Summary: ${rec.summary}`, truncatedOut];
  if (rec.guardrailNotice) {
    lines.push(rec.guardrailNotice);
  }
  return lines.join('\n');
}

function formatTasksSection(tasks: readonly CodingTaskItem[]): string | undefined {
  if (tasks.length === 0) return undefined;
  return `Current checklist:\n${tasks.map((t, i) => `${i + 1}. [${t.status}] ${t.title}`).join('\n')}`;
}

/**
 * Default step prompt builder supporting:
 * 1. Confirmed exact-resume delta mode (`continuationMode === 'exact'`): sends ONLY
 *    unseen tool results from the previous step, newly arrived steering notes, and any
 *    active guardrail/verification notice.
 * 2. Bounded coherent history fallback (`continuationMode !== 'exact'`): preserves user
 *    goal, all steering notes, touched files, unresolved failing checks, checklist,
 *    compact 1-line stubs for older large read outputs, and full latest-step results,
 *    strictly enforced within `DEFAULT_CODING_HISTORY_MAX_BYTES` UTF-8 bytes.
 */
export function buildCodingStepPrompt(ctx: CodingStepPromptContext): string {
  const trailer =
    'Continue to the next host action using raw JSON {"joy_actions":[...]} or provide your final verified plain-Markdown summary.';

  if (ctx.step === 1) {
    const parts: string[] = [
      `[JOY Trusted Host Coding Harness — workspace "${ctx.workspaceDisplayName}"]\nTo call host tools (list_files, search_text, read_file, patch_file, write_file, diff, run_command, update_tasks), reply with ONLY raw JSON {"joy_actions":[{"kind":"...",...}]} (do NOT use XML <tool_call> tags). For JOY video timeline edits, reply with JOY timeline {"version":1,"kind":"edit_plan",...} JSON.`,
    ];
    const tasksSection = formatTasksSection(ctx.tasks);
    if (tasksSection) parts.push(tasksSection);
    if (ctx.steeringNotes.length > 0) {
      parts.push(`User steering:\n${ctx.steeringNotes.map((s) => `- ${s}`).join('\n')}`);
    }
    parts.push(ctx.userPrompt.trim());
    return parts.join('\n\n');
  }

  const latestStepEntry = ctx.stepHistory.at(-1);

  if (ctx.continuationMode === 'exact') {
    const deltaParts: string[] = [];
    if (ctx.newSteeringNotes.length > 0) {
      deltaParts.push(
        `User steering received mid-task:\n${ctx.newSteeringNotes.map((s) => `- ${s}`).join('\n')}`,
      );
    }
    if (latestStepEntry) {
      const fixedOverhead =
        utf8ByteLength(deltaParts.join('\n\n')) +
        utf8ByteLength(trailer) +
        (ctx.pendingNotice ? utf8ByteLength(ctx.pendingNotice) : 0) +
        512;
      const availableLatestBytes = Math.max(512, DEFAULT_CODING_HISTORY_MAX_BYTES - fixedOverhead);
      const perEntryMaxBytes = Math.max(
        256,
        Math.min(
          MAX_STEP_RESULT_OUTPUT_BYTES,
          Math.floor(availableLatestBytes / Math.max(1, latestStepEntry.results.length)) - 128,
        ),
      );
      const resultBlocks = latestStepEntry.results.map((r) =>
        formatResultBlock(r, false, Math.max(256, perEntryMaxBytes)),
      );
      const allLines =
        ctx.pendingNotice && latestStepEntry.results.length === 0
          ? []
          : [...resultBlocks, ...latestStepEntry.notes];
      if (allLines.length > 0) {
        deltaParts.push(
          `Step ${latestStepEntry.step} host tool results:\n${allLines.join('\n\n')}`,
        );
      }
    }
    if (ctx.pendingNotice) {
      deltaParts.push(ctx.pendingNotice);
    }
    deltaParts.push(trailer);
    const assembled = deltaParts.join('\n\n');
    if (utf8ByteLength(assembled) <= DEFAULT_CODING_HISTORY_MAX_BYTES) {
      return assembled;
    }
    const trailerBytes = utf8ByteLength(trailer) + 8;
    return `${elideOutputMiddle(assembled, Math.max(256, DEFAULT_CODING_HISTORY_MAX_BYTES - trailerBytes))}\n\n${trailer}`;
  }

  // Bounded coherent history mode: preserve goal, steering, edits, unresolved failures,
  // compact stubs for earlier large reads, and latest step results within exact UTF-8 byte budget.
  const headerParts: string[] = [`User request:\n${ctx.userPrompt.trim()}`];

  if (ctx.steeringNotes.length > 0) {
    headerParts.push(
      `User steering received mid-task:\n${ctx.steeringNotes.map((s) => `- ${s}`).join('\n')}`,
    );
  }

  const tasksSection = formatTasksSection(ctx.tasks);
  if (tasksSection) {
    headerParts.push(tasksSection);
  }

  const unresolvedList =
    ctx.unresolvedFailures && ctx.unresolvedFailures.length > 0
      ? ctx.unresolvedFailures
      : ctx.latestUnresolvedFailure
        ? [ctx.latestUnresolvedFailure]
        : [];
  const failedMutationList = ctx.failedMutations ?? [];

  if (ctx.changedFiles.length > 0 || unresolvedList.length > 0 || failedMutationList.length > 0) {
    const stateLines: string[] = [];
    if (ctx.changedFiles.length > 0) {
      stateLines.push(`Workspace state: modified ${ctx.changedFiles.join(', ')}.`);
      if (
        ctx.latestVerificationCheck &&
        ctx.latestVerificationCheck.ok &&
        ctx.latestVerificationCheck.isTestEvidence !== false &&
        unresolvedList.length === 0 &&
        failedMutationList.length === 0
      ) {
        stateLines.push(
          `Latest post-edit check (${ctx.latestVerificationCheck.scope}): \`${ctx.latestVerificationCheck.command}\` -> PASSED (exit ${ctx.latestVerificationCheck.exitCode ?? 0}).`,
        );
      } else if (unresolvedList.length === 0 && failedMutationList.length === 0) {
        stateLines.push('Latest post-edit check: none run after last edit.');
      }
    }
    if (failedMutationList.length > 0) {
      stateLines.push('Unresolved failed edit(s):');
      for (const failMut of failedMutationList.slice(-6)) {
        stateLines.push(
          `- ${failMut.path} (${failMut.kind} failed: ${failMut.code ?? failMut.summary}; not modified)`,
        );
      }
    }
    if (unresolvedList.length > 0) {
      stateLines.push('Unresolved failing check(s):');
      for (const fail of unresolvedList.slice(-4)) {
        stateLines.push(
          `- \`${fail.command}\` (${fail.scope}, cwd=${fail.cwd}) -> FAILED (exit ${fail.exitCode ?? 'null'})`,
        );
        if (fail.outputExcerpt) {
          stateLines.push(`  Diagnostic:\n${elideOutputMiddle(fail.outputExcerpt, 800)}`);
        }
      }
    }
    headerParts.push(stateLines.join('\n'));
  }

  const headerBlock = headerParts.join('\n\n');
  const tailParts = [...(ctx.pendingNotice ? [ctx.pendingNotice] : []), trailer];
  const tailBlock = tailParts.join('\n\n');
  const fixedBytes = utf8ByteLength(headerBlock) + utf8ByteLength(tailBlock) + 128;

  const middleParts: string[] = [];

  const priorSteps = ctx.stepHistory.slice(0, -1);
  if (priorSteps.length > 0) {
    const priorLines: string[] = [];
    for (const entry of priorSteps) {
      for (const r of entry.results) {
        priorLines.push(`Step ${entry.step}: ${formatResultBlock(r, true, 1_500)}`);
      }
      for (const note of entry.notes) {
        priorLines.push(`Step ${entry.step}: ${note}`);
      }
    }
    const maxPriorBytes = Math.min(
      MAX_HISTORY_PRIOR_BYTES,
      Math.max(1_024, Math.floor((DEFAULT_CODING_HISTORY_MAX_BYTES - fixedBytes) * 0.35)),
    );
    let priorText = priorLines.join('\n');
    while (priorLines.length > 1 && utf8ByteLength(priorText) > maxPriorBytes) {
      priorLines.shift();
      priorText = `(earlier steps condensed)\n${priorLines.join('\n')}`;
    }
    if (utf8ByteLength(priorText) > maxPriorBytes) {
      priorText = elideOutputMiddle(priorText, maxPriorBytes);
    }
    if (priorText.length > 0) {
      middleParts.push(`Prior step summary:\n${priorText}`);
    }
  }

  if (latestStepEntry) {
    const priorSectionBytes =
      middleParts.length > 0 ? utf8ByteLength(middleParts.join('\n\n')) + 32 : 0;
    const availableLatestBytes = Math.max(
      512,
      DEFAULT_CODING_HISTORY_MAX_BYTES - fixedBytes - priorSectionBytes - 128,
    );
    const resultCount = Math.max(1, latestStepEntry.results.length);
    const perEntryOverheadBytes = 160;
    const perEntryMaxBytes = Math.max(
      256,
      Math.min(
        MAX_STEP_RESULT_OUTPUT_BYTES,
        Math.floor(availableLatestBytes / resultCount) - perEntryOverheadBytes,
      ),
    );
    const latestBlocks = latestStepEntry.results.map((r) =>
      formatResultBlock(r, false, perEntryMaxBytes),
    );
    const latestLines = [...latestBlocks, ...latestStepEntry.notes];
    if (latestLines.length > 0) {
      middleParts.push(
        `Step ${latestStepEntry.step} host tool results:\n${latestLines.join('\n\n')}`,
      );
    }
  }

  let assembled =
    middleParts.length > 0
      ? `${headerBlock}\n\n${middleParts.join('\n\n')}\n\n${tailBlock}`
      : `${headerBlock}\n\n${tailBlock}`;

  // Final hard UTF-8 byte invariant: NEVER exceed DEFAULT_CODING_HISTORY_MAX_BYTES (48,000 bytes),
  // preserving steering and failure evidence in `headerBlock` + `tailBlock`.
  if (utf8ByteLength(assembled) > DEFAULT_CODING_HISTORY_MAX_BYTES) {
    const middleBlock = middleParts.join('\n\n');
    const separatorBytes = 8; // '\n\n' x 2
    const middleBudget =
      DEFAULT_CODING_HISTORY_MAX_BYTES -
      utf8ByteLength(headerBlock) -
      utf8ByteLength(tailBlock) -
      separatorBytes;
    if (middleBudget >= 128 && middleBlock.length > 0) {
      const clampedMiddle = elideOutputMiddle(middleBlock, middleBudget);
      assembled = `${headerBlock}\n\n${clampedMiddle}\n\n${tailBlock}`;
    } else {
      assembled = `${headerBlock}\n\n${tailBlock}`;
    }
    if (utf8ByteLength(assembled) > DEFAULT_CODING_HISTORY_MAX_BYTES) {
      const remainingForHeader = Math.max(
        256,
        DEFAULT_CODING_HISTORY_MAX_BYTES - utf8ByteLength(tailBlock) - 4,
      );
      assembled = `${truncateUtf8Bytes(headerBlock, remainingForHeader)}\n\n${tailBlock}`;
    }
    if (utf8ByteLength(assembled) > DEFAULT_CODING_HISTORY_MAX_BYTES) {
      assembled = truncateUtf8Bytes(assembled, DEFAULT_CODING_HISTORY_MAX_BYTES);
    }
  }
  return assembled;
}

type OrderedActionSegment =
  | { readonly kind: 'parallel-reads'; readonly actions: readonly CodingActionWithIdentity[] }
  | { readonly kind: 'serial'; readonly action: CodingActionWithIdentity };

function partitionOrderedActionSegments(
  actions: readonly CodingActionWithIdentity[],
): OrderedActionSegment[] {
  const segments: OrderedActionSegment[] = [];
  for (const action of actions) {
    if (PARALLEL_SAFE_READ_KINDS.has(action.kind)) {
      const last = segments.at(-1);
      if (last !== undefined && last.kind === 'parallel-reads') {
        (last.actions as CodingActionWithIdentity[]).push(action);
      } else {
        segments.push({ kind: 'parallel-reads', actions: [action] });
      }
    } else {
      segments.push({ kind: 'serial', action });
    }
  }
  return segments;
}

function normalizeTaskList(rawTasks: NonNullable<CodingActionRequest['tasks']>): CodingTaskItem[] {
  return rawTasks.slice(0, 12).map((item, idx) => {
    const rawStatus = String(item.status ?? 'pending')
      .toLowerCase()
      .trim();
    const status: CodingTaskItem['status'] =
      rawStatus === 'done' ||
      rawStatus === 'completed' ||
      rawStatus === 'complete' ||
      rawStatus === 'finished'
        ? 'done'
        : rawStatus === 'in_progress' ||
            rawStatus === 'in-progress' ||
            rawStatus === 'running' ||
            rawStatus === 'active'
          ? 'in_progress'
          : rawStatus === 'blocked' || rawStatus === 'failed'
            ? 'blocked'
            : 'pending';
    return {
      id: item.id?.trim() || `t${idx + 1}`,
      title: String(item.title ?? '')
        .trim()
        .slice(0, 140),
      status,
    };
  });
}

export async function runCodingHarnessTurn(options: CodingLoopOptions): Promise<CodingLoopOutcome> {
  const maxSteps = clampPositiveInt(options.maxSteps, 10, CEILING_JOY_AGENT_POLICY.maxExchanges);
  const maxToolCalls = clampPositiveInt(
    options.maxToolCalls,
    DEFAULT_JOY_AGENT_POLICY.maxToolCalls,
    CEILING_JOY_AGENT_POLICY.maxToolCalls,
  );
  const maxConcurrentReads = clampPositiveInt(
    options.maxConcurrentReads,
    DEFAULT_JOY_AGENT_POLICY.maxConcurrentReads,
    CEILING_JOY_AGENT_POLICY.maxConcurrentReads,
  );
  const maxIdenticalFailures = Math.max(1, Math.floor(options.maxIdenticalFailures ?? 2));
  const readGate = new ReadConcurrencyGate(maxConcurrentReads);

  let tasks: CodingTaskItem[] = [...(options.initialTasks ?? [])];
  const changedFiles = new Set<string>();
  const checkpointIds: string[] = [];
  const recentToolResults: Array<{
    readonly kind: CodingActionKind;
    readonly ok: boolean;
    readonly summary: string;
  }> = [];
  let lastDiff = '';
  let stepsExecuted = 0;
  let toolCallsReserved = 0;

  // Repeated unchanged failure tracker across all action kinds.
  const failureCounts = new Map<string, number>();

  // Malformed directive retry counter (resets on valid directive).
  let consecutiveMalformedCount = 0;

  // Verification evidence state tied to actual edits, per-path mutation outcomes, checks, scope & cwd.
  let editRevision = 0;
  const verificationChecks: CodingVerificationCheckRecord[] = [];
  const unresolvedFailures = new Map<string, CodingVerificationCheckRecord>();
  const failedMutationsByPath = new Map<string, CodingFailedMutationRecord>();
  let nudgedEditRevision = -1;
  let nudgedClaimKey = '';

  // Cross-step explicit callId ledger for one logical turn (deduplicates transport replays,
  // rejects conflicting payload reuse for an existing callId).
  const executedCallIds = new Map<
    string,
    {
      readonly payloadDigest: string;
      readonly record: CodingStepResultRecord;
    }
  >();

  // Context history & steering state.
  const allSteeringNotes: string[] = [];
  const stepHistory: CodingStepHistoryEntry[] = [];
  let pendingNotice: string | undefined;

  let latestModelId: string | undefined;
  let latestBindingRefId: string | undefined;
  let latestBindingRevision: number | undefined;
  let latestContinuationMode: 'exact' | 'history' | undefined;

  // Build stable system prompt once so provider prompt caches stay warm across steps.
  const stableSystemPrompt = buildCodingHarnessSystemPrompt({
    workspaceContext: options.workspaceContext,
    activeGoal: options.activeGoal,
    planOnly: options.planOnly,
    allowTimelineEditPlan: options.allowTimelineEditPlan,
  });

  const getPostEditChecks = (): readonly CodingVerificationCheckRecord[] => {
    if (editRevision === 0) return [];
    return verificationChecks.filter((chk) => chk.editRevision === editRevision);
  };

  const getPostEditVerificationEvidenceChecks = (): readonly CodingVerificationCheckRecord[] => {
    if (editRevision === 0) return [];
    return verificationChecks.filter(
      (chk) => chk.editRevision === editRevision && isEffectivePassingCheck(chk),
    );
  };

  const getPostEditUnresolvedFailures = (): readonly CodingVerificationCheckRecord[] => {
    if (editRevision === 0) return [];
    return Array.from(unresolvedFailures.values()).filter(
      (chk) => chk.editRevision === editRevision,
    );
  };

  const getAllUnresolvedFailures = (): readonly CodingVerificationCheckRecord[] =>
    Array.from(unresolvedFailures.values());

  const getFailedMutations = (): readonly CodingFailedMutationRecord[] =>
    Array.from(failedMutationsByPath.values());

  const requestedChecks = extractRequestedCheckCategories(
    options.userPrompt,
    options.planOnly === true,
  );
  const verificationRequested = requestedChecks.length > 0;

  const getLatestCheckAfterLastEdit = (): CodingVerificationCheckRecord | undefined => {
    const postUnresolved = getPostEditUnresolvedFailures();
    if (postUnresolved.length > 0) return postUnresolved.at(-1);
    const postEvidence = getPostEditVerificationEvidenceChecks();
    if (postEvidence.length > 0) return postEvidence.at(-1);
    return getPostEditChecks().at(-1);
  };

  const getLatestUnresolvedFailure = (): CodingVerificationCheckRecord | undefined =>
    getAllUnresolvedFailures().at(-1);

  const getExecutionState = (): CodingExecutionStateSnapshot => ({
    editRevision,
    changedFiles: Array.from(changedFiles),
    failedMutations: getFailedMutations(),
    unresolvedFailures: getAllUnresolvedFailures(),
    verificationChecks,
    requestedChecks,
  });

  const getVerificationStatus = (): CodingVerificationStatus =>
    computeVerificationStatus(getExecutionState());

  const buildFactualOutcomeSummary = (opts?: {
    readonly includeDiagnostic?: boolean;
    readonly extraNote?: string;
    readonly maxChars?: number;
  }): string => buildFactualOutcomeSummaryFromState(getExecutionState(), opts);

  const buildExecutionReport = (opts?: {
    readonly extraNote?: string;
    readonly statusOverride?: CodingVerificationStatus;
  }): CodingExecutionReport => buildExecutionReportFromState(getExecutionState(), opts);

  const getVerificationSummary = (): string => {
    const status = getVerificationStatus();
    if (status === 'not-applicable') {
      return 'No workspace files were modified.';
    }
    return buildFactualOutcomeSummary();
  };

  const recordVerificationCheck = (chk: CodingVerificationCheckRecord): void => {
    const withId: CodingVerificationCheckRecord =
      chk.id !== undefined ? chk : { ...chk, id: `chk_${verificationChecks.length + 1}` };
    verificationChecks.push(withId);
    const key = verificationCheckKey(withId);
    if (!withId.ok) {
      unresolvedFailures.set(key, withId);
      return;
    }
    // A zero-test discovery run (e.g. `node --test` exiting 0 with 0 tests found) never clears
    // prior failing checks.
    if (isZeroTestDiscoveryCheck(chk)) {
      return;
    }
    // A passing check resolves ONLY the exact matching (command, scope, cwd) failure, OR when an
    // unfiltered FULL suite check from a recognized test runner family passes, failures from the
    // same family in same/child cwd. Filtered runs and non-test scripts never clear other failures.
    unresolvedFailures.delete(key);
    if (chk.scope === 'full' && chk.isTestEvidence !== false) {
      const passedFamily = chk.runnerFamily ?? commandRunnerFamily(chk.command);
      if (FULL_SUITE_RUNNER_FAMILIES.has(passedFamily)) {
        for (const [failKey, existing] of unresolvedFailures.entries()) {
          const existingFamily = existing.runnerFamily ?? commandRunnerFamily(existing.command);
          if (isSameOrAncestorCwd(chk.cwd, existing.cwd) && existingFamily === passedFamily) {
            unresolvedFailures.delete(failKey);
          }
        }
      }
    }
  };

  const buildFailureOutcome = (
    code: string,
    baseMessage: string,
    opts?: {
      readonly cancelled?: boolean | undefined;
      readonly includeCommittedNote?: boolean | undefined;
      readonly verificationStatusOverride?: CodingVerificationStatus | undefined;
      readonly executionReport?: CodingExecutionReport | undefined;
    },
  ): CodingLoopOutcome => {
    const committed = Array.from(changedFiles);
    const shouldIncludeNote = opts?.includeCommittedNote ?? Boolean(opts?.cancelled);
    const committedNote =
      shouldIncludeNote && committed.length > 0
        ? ` Already committed before stop: ${committed.join(', ')}${checkpointIds.length > 0 ? ` (checkpoints: ${checkpointIds.join(', ')})` : ''}.`
        : '';
    const computedStatus = opts?.verificationStatusOverride ?? getVerificationStatus();
    const report =
      opts?.executionReport ?? buildExecutionReport({ statusOverride: computedStatus });
    const computedSummary =
      opts?.verificationStatusOverride !== undefined ? baseMessage : getVerificationSummary();
    return {
      ok: false,
      code,
      message: `${baseMessage}${committedNote}`,
      ...(opts?.cancelled ? { cancelled: true } : {}),
      stepsExecuted,
      tasks,
      changedFiles: committed,
      checkpointIds: [...checkpointIds],
      ...(lastDiff.length > 0 ? { lastDiff } : {}),
      verificationStatus: computedStatus,
      verificationSummary: computedSummary,
      verificationChecks: [...verificationChecks],
      executionReport: report,
    };
  };

  const checkAbortOrOwnership = (): CodingLoopOutcome | undefined => {
    if (options.signal?.aborted) {
      return buildFailureOutcome('CANCELLED', 'Coding task was stopped.', {
        cancelled: true,
        includeCommittedNote: true,
      });
    }
    const commitCheck = options.assertCanCommit?.();
    if (commitCheck && !commitCheck.ok) {
      const code = commitCheck.code?.trim() || 'COMMIT_BLOCKED';
      const isCancelled = code === 'CANCELLED';
      return buildFailureOutcome(
        code,
        commitCheck.message?.trim() || 'Coding task ownership changed before commit.',
        { cancelled: isCancelled, includeCommittedNote: true },
      );
    }
    return undefined;
  };

  const emitProgress = (
    phase: CodingLoopStepProgress['phase'],
    summary: string,
    step: number,
  ): void => {
    options.onProgress?.({
      step,
      maxSteps,
      phase,
      summary,
      tasks: [...tasks],
      recentToolResults: recentToolResults.slice(-5),
    });
  };

  const recordToolFailureAndCheckBreaker = (
    action: CodingActionWithIdentity,
    res: CodingToolResult,
  ): {
    readonly halted?: CodingLoopOutcome | undefined;
    readonly guardrailNotice?: string | undefined;
  } => {
    const failKey = computeFailureSignature(action, res);
    const nextCount = (failureCounts.get(failKey) ?? 0) + 1;
    failureCounts.set(failKey, nextCount);
    if (nextCount >= maxIdenticalFailures) {
      return {
        halted: buildFailureOutcome(
          'REPEATED_FAILURE_BUDGET',
          `Stopped after ${nextCount} identical failures on ${action.kind}: ${res.summary}`,
        ),
      };
    }
    if (nextCount === maxIdenticalFailures - 1) {
      return {
        guardrailNotice: `[Guardrail] This exact ${action.kind} action failed (${nextCount}/${maxIdenticalFailures}). Change approach, inspect or fix the underlying cause, or explain why you are blocked instead of repeating the identical call.`,
      };
    }
    return {};
  };

  for (let step = 1; step <= maxSteps; step += 1) {
    const preStepStop = checkAbortOrOwnership();
    if (preStepStop) return preStepStop;

    // Drain any live steering sent via `/steer` before the next step.
    const newSteeringNotes = [...(options.consumeSteering?.() ?? [])];
    if (newSteeringNotes.length > 0) {
      allSteeringNotes.push(...newSteeringNotes);
    }

    stepsExecuted = step;
    emitProgress(
      'thinking',
      step === 1
        ? 'Analyzing task & workspace...'
        : `Step ${step}/${maxSteps}: Planning next action...`,
      step,
    );

    const promptCtx: CodingStepPromptContext = {
      step,
      maxSteps,
      workspaceDisplayName: options.workspaceContext.displayName,
      userPrompt: options.userPrompt,
      activeGoal: options.activeGoal,
      continuationMode: latestContinuationMode,
      tasks,
      steeringNotes: allSteeringNotes,
      newSteeringNotes,
      changedFiles: Array.from(changedFiles),
      failedMutations: getFailedMutations(),
      stepHistory,
      latestVerificationCheck: getLatestCheckAfterLastEdit(),
      latestUnresolvedFailure: getLatestUnresolvedFailure(),
      unresolvedFailures: getAllUnresolvedFailures(),
      verificationStatus: getVerificationStatus(),
      pendingNotice,
    };
    const stepPrompt = options.buildStepPrompt
      ? options.buildStepPrompt(promptCtx)
      : buildCodingStepPrompt(promptCtx);
    pendingNotice = undefined;

    let racedModel:
      | { readonly aborted: true }
      | { readonly aborted: false; readonly value: CodingModelStepResult };
    try {
      racedModel = await raceWithAbortSignal(
        options.runModelStep({
          step,
          promptText: stepPrompt,
          systemPrompt: stableSystemPrompt,
          signal: options.signal,
        }),
        options.signal,
      );
    } catch (error) {
      const abortOutcome = checkAbortOrOwnership();
      if (abortOutcome) return abortOutcome;
      const errMsg = error instanceof Error ? error.message : String(error);
      return buildFailureOutcome('MODEL_STEP_ERROR', `Model step failed: ${errMsg}`, {
        includeCommittedNote: true,
      });
    }
    if (racedModel.aborted) {
      const abortOutcome = checkAbortOrOwnership();
      if (abortOutcome) return abortOutcome;
      return buildFailureOutcome('CANCELLED', 'Coding task was stopped.', {
        cancelled: true,
        includeCommittedNote: true,
      });
    }
    const modelRes = racedModel.value;

    if (!modelRes.ok) {
      return buildFailureOutcome(modelRes.code, modelRes.message, {
        cancelled: modelRes.cancelled,
        includeCommittedNote: Boolean(modelRes.cancelled),
      });
    }

    const postModelStop = checkAbortOrOwnership();
    if (postModelStop) return postModelStop;

    if (modelRes.modelId !== undefined) latestModelId = modelRes.modelId;
    const bindingChanged =
      latestBindingRefId !== undefined &&
      modelRes.bindingRefId !== undefined &&
      modelRes.bindingRefId !== latestBindingRefId;
    if (modelRes.bindingRefId !== undefined) latestBindingRefId = modelRes.bindingRefId;
    if (modelRes.bindingRevision !== undefined) latestBindingRevision = modelRes.bindingRevision;
    if (bindingChanged) {
      // Provider session binding changed mid-turn: force bounded coherent history recovery next step.
      latestContinuationMode = 'history';
    } else if (modelRes.continuationMode !== undefined) {
      latestContinuationMode = modelRes.continuationMode;
    }

    const directive = parseCodingModelDirective(modelRes.text);

    if (directive.type === 'malformed') {
      consecutiveMalformedCount += 1;
      const errMsg = `Malformed action envelope: ${directive.reason}`;
      stepHistory.push({
        step,
        results: [],
        notes: [
          `[Protocol error] ${errMsg} Reply with a complete valid JSON object {"joy_actions":[...]} or a plain Markdown final answer without partial action wrappers.`,
        ],
      });
      if (consecutiveMalformedCount >= MAX_MALFORMED_DIRECTIVE_RETRIES || step >= maxSteps) {
        return buildFailureOutcome(
          'MALFORMED_ACTION',
          `${errMsg} (stopped after ${consecutiveMalformedCount} malformed directive attempt(s)).`,
        );
      }
      pendingNotice = `[Protocol repair required] Your previous response contained a malformed or truncated action envelope (${directive.reason}). Emit complete valid JSON {"joy_actions":[...]} or a clean plain Markdown reply.`;
      continue;
    }

    if (directive.type === 'timeline-edit-plan' || directive.type === 'final') {
      consecutiveMalformedCount = 0;
      const preReturnStop = checkAbortOrOwnership();
      if (preReturnStop) return preReturnStop;

      const replyText =
        directive.type === 'timeline-edit-plan' ? directive.rawText : directive.text;
      const verificationStatus = getVerificationStatus();
      const verificationSummary = getVerificationSummary();
      const allUnresolved = getAllUnresolvedFailures();
      const failedMutations = getFailedMutations();
      const touchedFiles = Array.from(changedFiles);
      const hasEdits = touchedFiles.length > 0;
      const hasCodeChanges = touchedFiles.some((f) => !isNonCodePath(f));
      const relevantEffectiveChecks = hasEdits
        ? getPostEditVerificationEvidenceChecks()
        : verificationChecks.filter((chk) => isEffectivePassingCheck(chk));
      const hasRelevantPass = relevantEffectiveChecks.length > 0;
      const hasRelevantFull = hasFullCheckForAllCategories(relevantEffectiveChecks);
      const claimsPassed = claimsPassedVerification(replyText);
      const claimsFullSuite = claimsFullSuiteVerification(replyText);

      const buildAnswerOutcome = (
        text: string,
        report: CodingExecutionReport,
        progressLabel: string,
        kind: 'answer' | 'timeline-edit-plan' = 'answer',
      ): CodingLoopOutcome => {
        emitProgress('completed', progressLabel, step);
        return {
          ok: true,
          kind,
          text,
          stepsExecuted,
          tasks,
          changedFiles: touchedFiles,
          checkpointIds: [...checkpointIds],
          lastDiff,
          verificationStatus,
          verificationSummary: kind === 'timeline-edit-plan' ? verificationSummary : report.summary,
          verificationChecks: [...verificationChecks],
          executionReport: report,
          ...(latestModelId !== undefined ? { modelId: latestModelId } : {}),
          ...(latestBindingRefId !== undefined ? { bindingRefId: latestBindingRefId } : {}),
          ...(latestBindingRevision !== undefined
            ? { bindingRevision: latestBindingRevision }
            : {}),
          ...(latestContinuationMode !== undefined
            ? { continuationMode: latestContinuationMode }
            : {}),
        };
      };

      // Case 1 & Case 2: Execution records are strictly authoritative whenever ANY unresolved
      // failing check OR failed file mutation exists (including timeline-edit-plan replies).
      if (allUnresolved.length > 0) {
        const gateKey = `fail::${editRevision}::${allUnresolved.map((c) => verificationCheckKey(c)).join('|')}::${failedMutations.map((m) => m.path).join('|')}`;
        if (nudgedClaimKey !== gateKey && step < maxSteps && !options.planOnly) {
          nudgedClaimKey = gateKey;
          const primaryFail = allUnresolved.at(-1)!;
          const diagPart = primaryFail.outputExcerpt
            ? `\nLast failing output:\n${primaryFail.outputExcerpt}`
            : '';
          const unresolvedDesc = allUnresolved
            .map((c) => `\`${c.command}\` (${c.scope}, cwd=${c.cwd}, exit ${c.exitCode ?? 'null'})`)
            .join(', ');
          pendingNotice =
            `[Verification gate] Unresolved failing check(s): ${unresolvedDesc}.${diagPart}\n` +
            'A filtered subset or informational script does not clear a failing check. Fix the issue and rerun a covering check so it exits 0, or stop so the host can report the factual failure summary.';
          stepHistory.push({
            step,
            results: [],
            notes: [
              `[Verification gate held completion with unresolved failure(s): ${unresolvedDesc}]`,
            ],
          });
          continue;
        }
        return buildFailureOutcome(
          'VERIFICATION_FAILED',
          buildFactualOutcomeSummary({ includeDiagnostic: true }),
        );
      }

      if (failedMutations.length > 0) {
        const gateKey = `mut::${editRevision}::${failedMutations.map((m) => `${m.path}:${m.code ?? ''}`).join('|')}`;
        if (nudgedClaimKey !== gateKey && step < maxSteps && !options.planOnly) {
          nudgedClaimKey = gateKey;
          const failedDesc = failedMutations
            .map((m) => `${m.path} (${m.kind} failed: ${m.code ?? m.summary}; not modified)`)
            .join('; ');
          pendingNotice =
            `[Verification gate] Failed edit(s) remain unresolved: ${failedDesc}. ` +
            (hasEdits ? `Committed: ${touchedFiles.join(', ')}. ` : 'Zero files were modified. ') +
            'Retry the failed edit or stop so the host can report the factual partial/failed edit summary.';
          stepHistory.push({
            step,
            results: [],
            notes: [`[Verification gate held completion with failed edit path(s): ${failedDesc}]`],
          });
          continue;
        }
        const failureCode = hasEdits ? 'PARTIAL_EDIT_FAILED' : 'UNVERIFIED_CLAIM';
        return buildFailureOutcome(failureCode, buildFactualOutcomeSummary());
      }

      const executionReport = buildExecutionReport();

      // Pure timeline-edit-plan allowed only with zero workspace edits/checks in this turn.
      const canReturnPureTimelinePlan =
        directive.type === 'timeline-edit-plan' &&
        options.allowTimelineEditPlan === true &&
        !hasEdits &&
        verificationChecks.length === 0 &&
        (!verificationRequested ||
          (hasNonEmptyTimelineOperations(directive.rawText) &&
            !hasUnquotedZeroActionPassClaim(directive.rawText)));

      if (canReturnPureTimelinePlan) {
        return buildAnswerOutcome(
          directive.rawText,
          executionReport,
          'Prepared JOY timeline edit proposal',
          'timeline-edit-plan',
        );
      }

      // Unified completion boundary for BOTH edited-workspace and read-only turns.
      const hasMissingRequested = executionReport.missingRequestedChecks.length > 0;
      const hasNoTestsFound = executionReport.noTestsFound === true;

      // A. Missing requested checks (even if another check passed): nudge once, else UNVERIFIED_CLAIM.
      if (hasRelevantPass && hasMissingRequested) {
        const missingKey = `missing::${editRevision}::${executionReport.missingRequestedChecks.join(',')}`;
        if (nudgedClaimKey !== missingKey && step < maxSteps && !options.planOnly) {
          nudgedClaimKey = missingKey;
          pendingNotice =
            `[Verification gate] Requested check(s) did not run${hasEdits ? ' after your last edit' : ''}: ${executionReport.missingRequestedChecks.join(', ')}. ` +
            'Run the missing check(s) via run_command, or stop so the host can report what actually ran.';
          stepHistory.push({
            step,
            results: [],
            notes: [
              `[Verification gate requested missing check(s): ${executionReport.missingRequestedChecks.join(', ')}]`,
            ],
          });
          continue;
        }
        const missingReport = buildExecutionReport({ statusOverride: 'unverified' });
        return buildFailureOutcome('UNVERIFIED_CLAIM', missingReport.summary, {
          verificationStatusOverride: 'unverified',
          executionReport: missingReport,
        });
      }

      // B. Effective passing verification ran with zero missing requested checks.
      if (hasRelevantPass) {
        if (!hasRelevantFull) {
          if (claimsFullSuite) {
            if (
              hasEdits &&
              nudgedEditRevision < editRevision &&
              step < maxSteps &&
              !options.planOnly
            ) {
              nudgedEditRevision = editRevision;
              pendingNotice =
                '[Verification gate] Only a targeted check passed after your last edit; do not claim that all tests passed without running the full suite. Either run the full suite or stop so the host can report the targeted result.';
              stepHistory.push({
                step,
                results: [],
                notes: [
                  '[Verification gate rejected full-suite claim backed only by targeted check]',
                ],
              });
              continue;
            }
            const unverifiedReport = buildExecutionReport({
              extraNote: 'Full test suite was not run.',
              statusOverride: 'unverified',
            });
            return buildFailureOutcome('UNVERIFIED_CLAIM', unverifiedReport.summary, {
              verificationStatusOverride: 'unverified',
              executionReport: unverifiedReport,
            });
          }
          return buildAnswerOutcome(
            executionReport.summary,
            executionReport,
            hasEdits
              ? 'Completed task (targeted verification passed)'
              : 'Completed task (targeted check passed)',
          );
        }

        // Full verification passed: host-authoritative reply composer prevents unexecuted
        // category/command claims, unsupported counts, or hidden skips while preserving clean prose.
        const finalVerifiedText = composeVerifiedFullReply(replyText, executionReport);
        return buildAnswerOutcome(
          finalVerifiedText,
          executionReport,
          executionReport.hasSkippedTests === true
            ? 'Completed task (verification passed with skips)'
            : hasEdits
              ? 'Completed task (full verification passed)'
              : 'Completed task (full check passed)',
        );
      }

      // C. Zero effective passing verification checks (edits made without valid check, zero tests
      //    discovered/passed, verification requested, or unquoted zero-action pass claim).
      const unverifiedZeroActionClaim =
        !hasEdits &&
        !isAdvisoryOrExamplePrompt(options.userPrompt, options.planOnly === true) &&
        hasUnquotedZeroActionPassClaim(replyText);

      if (hasEdits) {
        if (
          (hasCodeChanges ||
            verificationRequested ||
            claimsPassed ||
            hasMissingRequested ||
            hasNoTestsFound) &&
          nudgedEditRevision < editRevision &&
          step < maxSteps &&
          !options.planOnly
        ) {
          nudgedEditRevision = editRevision;
          pendingNotice = hasNoTestsFound
            ? '[Verification gate] Your test command exited 0 but discovered 0 runnable/passing tests. ' +
              'Run a real test check via run_command, or stop so the host can report that no tests were found.'
            : `[Verification gate] You modified ${touchedFiles.join(', ')} without running a verification check after the last edit.` +
              ' Run the smallest relevant check via run_command, or stop so the host can report the unverified edit accurately.';
          stepHistory.push({
            step,
            results: [],
            notes: [
              hasNoTestsFound
                ? '[Verification gate held completion because 0 tests ran]'
                : `[Verification gate requested post-edit verification for ${touchedFiles.join(', ')}]`,
            ],
          });
          continue;
        }

        if (
          verificationRequested ||
          verificationChecks.length > 0 ||
          claimsPassed ||
          hasMissingRequested ||
          hasNoTestsFound
        ) {
          return buildFailureOutcome('UNVERIFIED_CLAIM', executionReport.summary, {
            executionReport,
          });
        }
        return buildAnswerOutcome(
          executionReport.summary,
          executionReport,
          'Completed task (unverified edits)',
        );
      }

      if (hasNoTestsFound || verificationRequested || unverifiedZeroActionClaim) {
        const claimKey = hasNoTestsFound
          ? `no-tests-ro::${verificationChecks.length}`
          : `unrun-verify::${verificationChecks.length}`;
        if (nudgedClaimKey !== claimKey && step < maxSteps && !options.planOnly) {
          nudgedClaimKey = claimKey;
          pendingNotice = hasNoTestsFound
            ? '[Verification gate] Your test command exited 0 but found 0 runnable/passing tests. ' +
              'Run a real test check via run_command, or stop so the host can report that no tests were found.'
            : '[Verification gate] No verification check has run in this turn. ' +
              'Run the relevant check via run_command, or stop so the host can report that no verification ran.';
          stepHistory.push({
            step,
            results: [],
            notes: [
              hasNoTestsFound
                ? '[Verification gate held completion because 0 tests ran]'
                : '[Verification gate held completion because no verification ran]',
            ],
          });
          continue;
        }
        const unrunReport = buildExecutionReport({
          ...(hasNoTestsFound ? {} : { extraNote: 'No verification check ran in this turn.' }),
          statusOverride: 'unverified',
        });
        return buildFailureOutcome('UNVERIFIED_CLAIM', unrunReport.summary, {
          verificationStatusOverride: 'unverified',
          executionReport: unrunReport,
        });
      }

      // Ordinary conversation, programming advice, code explanation, quoted examples, or planning.
      const ordinaryStructured = extractStructuredFinalExplanation(replyText);
      return buildAnswerOutcome(
        ordinaryStructured !== undefined
          ? ordinaryStructured.length > 0
            ? ordinaryStructured
            : executionReport.summary
          : replyText,
        executionReport,
        'Completed task',
      );
    }

    // Validate explicit callIds across steps BEFORE reserving slots or executing any action:
    // conflicting reuse of an already-executed callId with a different payload rejects the entire batch.
    let conflictingCallIdError: string | undefined;
    for (const act of directive.actions) {
      const callId = getActionCallId(act);
      if (callId === undefined) continue;
      const prior = executedCallIds.get(callId);
      if (prior !== undefined && prior.payloadDigest !== actionSignature(act)) {
        conflictingCallIdError = `Conflicting reuse of callId "${callId}" for a different action payload than previously executed in this turn.`;
        break;
      }
    }
    if (conflictingCallIdError !== undefined) {
      consecutiveMalformedCount += 1;
      stepHistory.push({
        step,
        results: [],
        notes: [`[Protocol error] ${conflictingCallIdError}`],
      });
      if (consecutiveMalformedCount >= MAX_MALFORMED_DIRECTIVE_RETRIES || step >= maxSteps) {
        return buildFailureOutcome('CONFLICTING_CALL_ID', conflictingCallIdError, {
          includeCommittedNote: true,
        });
      }
      pendingNotice = `[Protocol repair required] ${conflictingCallIdError} Emit a fresh distinct callId (or omit callId) for new actions.`;
      continue;
    }
    consecutiveMalformedCount = 0;

    // Count only non-replayed calls toward the tool-call budget.
    const freshCallCount = directive.actions.reduce((count, act) => {
      const callId = getActionCallId(act);
      if (callId !== undefined && executedCallIds.has(callId)) return count;
      return count + 1;
    }, 0);
    const remainingToolCalls = maxToolCalls - toolCallsReserved;
    if (freshCallCount > remainingToolCalls) {
      return buildFailureOutcome(
        'TOOL_BUDGET_EXCEEDED',
        `Requested ${freshCallCount} tool action(s) in step ${step}, exceeding remaining tool-call budget (${remainingToolCalls}/${maxToolCalls}).`,
      );
    }
    toolCallsReserved += freshCallCount;

    // Partition actions into ordered segments: contiguous independent read-only actions
    // run in parallel with bounded concurrency (ReadConcurrencyGate), while writes,
    // commands, job_stop, and update_tasks execute serially in exact model order.
    const segments = partitionOrderedActionSegments(directive.actions);
    const stepRecords: CodingStepResultRecord[] = [];
    const stepNotes: string[] = [];

    try {
      for (const segment of segments) {
        const preSegmentStop = checkAbortOrOwnership();
        if (preSegmentStop) return preSegmentStop;

        if (segment.kind === 'parallel-reads') {
          emitProgress(
            'running-tools',
            `Step ${step}: Running ${segment.actions.map((a) => a.kind).join(', ')}`,
            step,
          );
          const readOutcomes = await Promise.all(
            segment.actions.map(
              async (
                act,
              ): Promise<{
                readonly action: CodingActionWithIdentity;
                readonly result?: CodingToolResult | undefined;
                readonly replayedRecord?: CodingStepResultRecord | undefined;
                readonly aborted?: boolean | undefined;
              }> => {
                const callId = getActionCallId(act);
                if (callId !== undefined) {
                  const prior = executedCallIds.get(callId);
                  if (prior !== undefined && prior.payloadDigest === actionSignature(act)) {
                    return { action: act, replayedRecord: prior.record };
                  }
                }
                return readGate.run(async () => {
                  if (options.signal?.aborted || options.assertCanCommit?.().ok === false) {
                    return { action: act, aborted: true };
                  }
                  const res = await options.executor.execute(
                    options.workspaceRoot,
                    act,
                    options.signal,
                  );
                  return { action: act, result: res };
                });
              },
            ),
          );

          // Process outcomes in deterministic original model order.
          for (const item of readOutcomes) {
            if (item.replayedRecord) {
              stepRecords.push({
                ...item.replayedRecord,
                step,
                summary: `${item.replayedRecord.summary} (replayed callId; reused prior result)`,
              });
              continue;
            }
            if (item.aborted || !item.result) {
              const abortOutcome = checkAbortOrOwnership();
              if (abortOutcome) return abortOutcome;
              return buildFailureOutcome('CANCELLED', 'Coding task was stopped.', {
                cancelled: true,
                includeCommittedNote: true,
              });
            }
            const res = item.result;
            recentToolResults.push({ kind: res.kind, ok: res.ok, summary: res.summary });
            if (res.diff && res.diff.length > 0) lastDiff = res.diff;

            let guardrailNotice: string | undefined;
            if (!res.ok) {
              if (res.cancelled) {
                return buildFailureOutcome('CANCELLED', 'Coding task was stopped.', {
                  cancelled: true,
                  includeCommittedNote: true,
                });
              }
              const breaker = recordToolFailureAndCheckBreaker(item.action, res);
              if (breaker.halted) return breaker.halted;
              guardrailNotice = breaker.guardrailNotice;
            } else {
              // Clear any prior failure count specifically for this exact read payload if it now succeeded.
              const payloadPrefix = `${actionSignature(item.action)}:`;
              for (const key of failureCounts.keys()) {
                if (key.startsWith(payloadPrefix)) failureCounts.delete(key);
              }
            }

            const record: CodingStepResultRecord = {
              step,
              kind: res.kind,
              ok: res.ok,
              ...(res.code !== undefined ? { code: res.code } : {}),
              summary: res.summary,
              output: res.output,
              ...(guardrailNotice !== undefined ? { guardrailNotice } : {}),
            };
            const callId = getActionCallId(item.action);
            if (callId !== undefined) {
              executedCallIds.set(callId, {
                payloadDigest: actionSignature(item.action),
                record,
              });
            }
            stepRecords.push(record);
          }

          const postReadStop = checkAbortOrOwnership();
          if (postReadStop) return postReadStop;
          continue;
        }

        // Serial barrier action: update_tasks, job_stop, workspace write, or run_command.
        const serialAction = segment.action;
        const serialCallId = getActionCallId(serialAction);
        const serialDigest = actionSignature(serialAction);
        if (serialCallId !== undefined) {
          const prior = executedCallIds.get(serialCallId);
          if (prior !== undefined && prior.payloadDigest === serialDigest) {
            stepRecords.push({
              ...prior.record,
              step,
              summary: `${prior.record.summary} (replayed callId; reused prior result)`,
            });
            continue;
          }
        }

        if (serialAction.kind === 'update_tasks') {
          if (Array.isArray(serialAction.tasks)) {
            tasks = normalizeTaskList(serialAction.tasks);
            options.onTasksUpdated?.(tasks);
          }
          const res = await options.executor.execute(
            options.workspaceRoot,
            serialAction,
            options.signal,
          );
          recentToolResults.push({ kind: res.kind, ok: res.ok, summary: res.summary });
          const record: CodingStepResultRecord = {
            step,
            kind: res.kind,
            ok: res.ok,
            ...(res.code !== undefined ? { code: res.code } : {}),
            summary: res.summary,
            output: res.output,
          };
          if (serialCallId !== undefined) {
            executedCallIds.set(serialCallId, { payloadDigest: serialDigest, record });
          }
          stepRecords.push(record);
          const postTasksStop = checkAbortOrOwnership();
          if (postTasksStop) return postTasksStop;
          continue;
        }

        const risk = classifyCodingAction(serialAction);
        if (risk.risk === 'read-only') {
          // Barrier read-only action (e.g., job_stop) — runs serially without approval.
          emitProgress('running-tools', `Step ${step}: Running ${serialAction.kind}`, step);
          const res = await options.executor.execute(
            options.workspaceRoot,
            serialAction,
            options.signal,
          );
          recentToolResults.push({ kind: res.kind, ok: res.ok, summary: res.summary });
          let guardrailNotice: string | undefined;
          if (!res.ok) {
            const breaker = recordToolFailureAndCheckBreaker(serialAction, res);
            if (breaker.halted) return breaker.halted;
            guardrailNotice = breaker.guardrailNotice;
          } else if (serialAction.kind === 'job_stop') {
            failureCounts.clear();
          }
          const record: CodingStepResultRecord = {
            step,
            kind: res.kind,
            ok: res.ok,
            ...(res.code !== undefined ? { code: res.code } : {}),
            summary: res.summary,
            output: res.output,
            ...(guardrailNotice !== undefined ? { guardrailNotice } : {}),
          };
          if (serialCallId !== undefined) {
            executedCallIds.set(serialCallId, { payloadDigest: serialDigest, record });
          }
          stepRecords.push(record);
          const postBarrierStop = checkAbortOrOwnership();
          if (postBarrierStop) return postBarrierStop;
          continue;
        }

        if (options.planOnly) {
          const deniedMsg = 'Plan-only mode (/plan): writes and commands are disabled.';
          recentToolResults.push({ kind: serialAction.kind, ok: false, summary: deniedMsg });
          const record: CodingStepResultRecord = {
            step,
            kind: serialAction.kind,
            ok: false,
            code: 'PLAN_ONLY',
            summary: deniedMsg,
            output: deniedMsg,
          };
          if (serialCallId !== undefined) {
            executedCallIds.set(serialCallId, { payloadDigest: serialDigest, record });
          }
          stepRecords.push(record);
          continue;
        }

        const preview = await options.executor.previewMutation(options.workspaceRoot, serialAction);
        const actionId = `act_${randomBytes(6).toString('hex')}`;

        emitProgress('awaiting-approval', `Waiting for approval: ${preview.summary}`, step);
        const decision = await options.requestApproval({
          actionId,
          actionDigest: serialDigest,
          kind: serialAction.kind,
          risk: risk.risk,
          destructive: risk.destructive,
          summary: preview.summary,
          reason: risk.reason,
          workspaceDisplayName: options.workspaceContext.displayName,
          affectedFiles: preview.affectedFiles,
          ...(preview.commandDisplay !== undefined
            ? { commandDisplay: preview.commandDisplay }
            : {}),
          ...(preview.cwdRelative !== undefined ? { cwdRelative: preview.cwdRelative } : {}),
          ...(preview.diffPreview !== undefined ? { diffPreview: preview.diffPreview } : {}),
        });

        // CRITICAL pre-commit recheck: if aborted or ownership changed while awaiting approval,
        // NEVER execute the mutation even if the approval callback resolved `{ approved: true }`!
        const postApprovalStop = checkAbortOrOwnership();
        if (postApprovalStop) return postApprovalStop;

        if (!decision.approved) {
          const denyReason = decision.reason ?? 'Declined by user.';
          recentToolResults.push({
            kind: serialAction.kind,
            ok: false,
            summary: `Declined: ${preview.summary}`,
          });
          if (MUTATING_FILE_KINDS.has(serialAction.kind)) {
            const declinedPaths = new Set<string>();
            if (serialAction.kind === 'patch_files' && Array.isArray(serialAction.edits)) {
              for (const e of serialAction.edits) {
                if (typeof e.path === 'string' && e.path.trim().length > 0)
                  declinedPaths.add(e.path.trim());
              }
            }
            if (typeof serialAction.path === 'string' && serialAction.path.trim().length > 0) {
              declinedPaths.add(serialAction.path.trim());
            }
            for (const f of preview.affectedFiles) {
              if (f.trim().length > 0) declinedPaths.add(f.trim());
            }
            for (const targetPath of declinedPaths) {
              failedMutationsByPath.set(normalizeMutationPath(targetPath), {
                path: targetPath,
                kind: serialAction.kind,
                code: 'DECLINED',
                summary: `Declined: ${preview.summary}`,
                editRevision,
              });
            }
          }
          const declineRes: CodingToolResult = {
            ok: false,
            kind: serialAction.kind,
            code: 'DECLINED',
            summary: `Declined: ${preview.summary}`,
            output: `${denyReason} Do not retry this exact action without user instruction.`,
          };
          const breaker = recordToolFailureAndCheckBreaker(serialAction, declineRes);
          if (breaker.halted) return breaker.halted;
          const record: CodingStepResultRecord = {
            step,
            kind: serialAction.kind,
            ok: false,
            code: 'DECLINED',
            summary: declineRes.summary,
            output: declineRes.output,
            ...(breaker.guardrailNotice !== undefined
              ? { guardrailNotice: breaker.guardrailNotice }
              : {}),
          };
          if (serialCallId !== undefined) {
            executedCallIds.set(serialCallId, { payloadDigest: serialDigest, record });
          }
          stepRecords.push(record);
          continue;
        }

        emitProgress('running-tools', `Step ${step}: ${preview.summary}`, step);
        const res: CodingToolResult = await options.executor.execute(
          options.workspaceRoot,
          serialAction,
          options.signal,
        );

        // Record any committed mutation state FIRST so cancellation or unexpected failure
        // immediately after a real disk write still accurately reports changedFiles and checkpointIds.
        recentToolResults.push({ kind: res.kind, ok: res.ok, summary: res.summary });
        const committedFilesInAction = res.changedFiles ?? [];
        if (committedFilesInAction.length > 0) {
          for (const f of committedFilesInAction) changedFiles.add(f);
        }
        if (res.checkpointId) checkpointIds.push(res.checkpointId);
        if (res.diff && res.diff.length > 0) lastDiff = res.diff;

        if (MUTATING_FILE_KINDS.has(serialAction.kind)) {
          const committedNormSet = new Set(
            committedFilesInAction.map((f) => normalizeMutationPath(f)),
          );
          for (const normPath of committedNormSet) {
            failedMutationsByPath.delete(normPath);
          }
          if (res.ok && committedFilesInAction.length > 0) {
            editRevision += 1;
            // Real file edit counts as progress: reset repeated-failure counters.
            failureCounts.clear();
          } else if (!res.ok && !res.cancelled) {
            // Collect the union of all attempted paths so atomic `patch_files` failures record
            // every unwritten file, not just the first failing edit returned by `previewMutation`.
            const targetPaths = new Set<string>();
            if (serialAction.kind === 'patch_files' && Array.isArray(serialAction.edits)) {
              for (const e of serialAction.edits) {
                if (typeof e.path === 'string' && e.path.trim().length > 0)
                  targetPaths.add(e.path.trim());
              }
            }
            if (typeof serialAction.path === 'string' && serialAction.path.trim().length > 0) {
              targetPaths.add(serialAction.path.trim());
            }
            for (const f of preview.affectedFiles) {
              if (f.trim().length > 0) targetPaths.add(f.trim());
            }
            if (targetPaths.size === 0) targetPaths.add('<unknown>');
            for (const targetPath of targetPaths) {
              const normPath = normalizeMutationPath(targetPath);
              if (committedNormSet.has(normPath)) continue;
              failedMutationsByPath.set(normPath, {
                path: targetPath,
                kind: serialAction.kind,
                ...(res.code !== undefined ? { code: res.code } : {}),
                summary: res.summary,
                editRevision,
              });
            }
          }
        }

        if (serialAction.kind === 'run_command' && !res.cancelled) {
          const commandDisplay =
            preview.commandDisplay ??
            [serialAction.command ?? '', ...(serialAction.args ?? [])].join(' ').trim();
          const cwdNormalized = normalizeRelativeCwd(
            preview.cwdRelative ?? serialAction.cwd ?? '.',
          );
          const inferredScope = inferVerificationScope(
            serialAction.command ?? '',
            serialAction.args,
            cwdNormalized,
          );
          const runnerFamily = commandRunnerFamily(serialAction.command ?? '', serialAction.args);
          const category = inferVerificationCategory(serialAction.command ?? '', serialAction.args);
          const candidateKey = verificationCheckKey({
            command: commandDisplay,
            scope: inferredScope,
            cwd: cwdNormalized,
          });
          const matchesPriorFailure = unresolvedFailures.has(candidateKey);
          const isVerifyCmd = isVerificationCheckCommand(serialAction);
          const isEvidence = isVerificationEvidenceCommand(
            serialAction.command ?? '',
            serialAction.args,
            matchesPriorFailure,
          );
          if (isVerifyCmd || !res.ok) {
            const parsedCounts = isEvidence ? parseRealTestCounts(res.output) : undefined;
            recordVerificationCheck({
              command: commandDisplay,
              cwd: cwdNormalized,
              scope: inferredScope,
              ok: res.ok,
              exitCode: res.exitCode ?? null,
              editRevision,
              summary: res.summary,
              isTestEvidence: isEvidence,
              runnerFamily,
              category,
              ...(parsedCounts !== undefined ? { parsedCounts } : {}),
              ...(res.ok ? {} : { outputExcerpt: extractDiagnosticTail(res.output, 8, 600) }),
            });
          }
          if (res.ok) {
            failureCounts.clear();
          }
        }

        // Check cancellation/ownership immediately after executing the mutation/command.
        if (res.cancelled) {
          return buildFailureOutcome('CANCELLED', 'Coding task was stopped.', {
            cancelled: true,
            includeCommittedNote: true,
          });
        }
        const postExecStop = checkAbortOrOwnership();
        if (postExecStop) return postExecStop;

        let guardrailNotice: string | undefined;
        if (!res.ok) {
          const breaker = recordToolFailureAndCheckBreaker(serialAction, res);
          if (breaker.halted) return breaker.halted;
          guardrailNotice = breaker.guardrailNotice;
        } else if (MUTATING_FILE_KINDS.has(serialAction.kind)) {
          failureCounts.clear();
        }

        const record: CodingStepResultRecord = {
          step,
          kind: res.kind,
          ok: res.ok,
          ...(res.code !== undefined ? { code: res.code } : {}),
          ...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}),
          summary: res.summary,
          output: res.output,
          ...(committedFilesInAction.length > 0 ? { changedFiles: committedFilesInAction } : {}),
          ...(preview.commandDisplay !== undefined
            ? { commandDisplay: preview.commandDisplay }
            : {}),
          ...(guardrailNotice !== undefined ? { guardrailNotice } : {}),
        };
        if (serialCallId !== undefined) {
          executedCallIds.set(serialCallId, { payloadDigest: serialDigest, record });
        }
        stepRecords.push(record);
      }
    } catch (error) {
      const abortOutcome = checkAbortOrOwnership();
      if (abortOutcome) return abortOutcome;
      const errMsg = error instanceof Error ? error.message : String(error);
      return buildFailureOutcome(
        'TOOL_EXECUTION_ERROR',
        `Unexpected error during coding action execution: ${errMsg}`,
        { includeCommittedNote: true },
      );
    }

    stepHistory.push({ step, results: stepRecords, notes: stepNotes });
  }

  const recentProgress = recentToolResults
    .slice(-5)
    .map((r) => `• ${r.kind}: ${r.summary}`)
    .join('\n');
  return buildFailureOutcome(
    'STEP_BUDGET_EXCEEDED',
    `Reached the step budget (${maxSteps} steps) before completion.${recentProgress.length > 0 ? ` Recent progress:\n${recentProgress}` : ''}`,
    { includeCommittedNote: true },
  );
}
