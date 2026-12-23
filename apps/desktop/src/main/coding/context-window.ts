/**
 * Bounded context-window manager for JoyCode's multi-step coding loop.
 *
 * Eliminates quadratic transcript replay by supporting:
 * 1. Confirmed exact-resume delta mode: when the prior model step succeeded with
 *    `continuationMode === 'exact'` and a continuous `bindingRefId`, emits ONLY
 *    unseen tool results and newly arrived user steering since the last acknowledged step.
 * 2. History & recovery mode: keeps the immediately preceding step's tool results verbatim
 *    while pruning older steps' large read/search/listing outputs into compact 1-line stubs
 *    (adapted from Hermes Agent `agent/context_compressor_prune.py`, MIT License,
 *    rev b1645bc40fa632d9a2abc3f683c8be608e53487f), always preserving the user goal,
 *    constraints, all user steering notes, changed files, unresolved failing checks, and
 *    last verified state within `@joy-media/joy-agent-engine` byte budgets.
 */
import {
  DEFAULT_COMPACTION_MAX_SUMMARY_BYTES,
  DEFAULT_JOY_AGENT_POLICY,
} from '@joy-media/joy-agent-engine';
import type { CodingActionKind, CodingActionRequest, CodingToolResult } from './workspace-tools.js';

export const DEFAULT_CODING_HISTORY_MAX_BYTES = Math.min(
  DEFAULT_JOY_AGENT_POLICY.contextBytes,
  48_000,
);
export const DEFAULT_CODING_OLDER_SUMMARY_MAX_BYTES = DEFAULT_COMPACTION_MAX_SUMMARY_BYTES;
export const DEFAULT_CODING_RECENT_RESULT_MAX_CHARS = 8_000;
export const DEFAULT_CODING_EXACT_RESULT_MAX_CHARS = 8_000;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function avoidSplitSurrogateEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end;
  const code = text.charCodeAt(end - 1);
  // High surrogate at end - 1 would be split from its low surrogate at end.
  if (code >= 0xd800 && code <= 0xdbff) {
    return end - 1;
  }
  return end;
}

function avoidSplitSurrogateStart(text: string, start: number): number {
  if (start <= 0 || start >= text.length) return start;
  const code = text.charCodeAt(start);
  // Low surrogate at start would be split from its high surrogate at start - 1.
  if (code >= 0xdc00 && code <= 0xdfff) {
    return start + 1;
  }
  return start;
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, avoidSplitSurrogateEnd(text, lo));
}

export function sliceTailUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = Math.max(0, text.length - maxBytes);
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (utf8ByteLength(text.slice(mid)) <= maxBytes) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return text.slice(avoidSplitSurrogateStart(text, hi));
}

function oneLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 3))}...`;
}

function lastNonEmptyLine(text: string, maxChars: number): string {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length > 0) {
      return oneLine(trimmed, maxChars);
    }
  }
  return '';
}

/**
 * Elides the middle of `text` so the returned string strictly fits within `maxBytes` UTF-8 bytes
 * (preserving both opening context and trailing diagnostics across ASCII and multibyte text).
 */
export function elideOutputMiddle(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  const totalBytes = utf8ByteLength(text);
  if (totalBytes <= maxBytes) return text;
  const markerReserve = 64;
  if (maxBytes <= markerReserve + 32) {
    return sliceTailUtf8Bytes(text, maxBytes);
  }
  const headBudget = Math.floor((maxBytes - markerReserve) * 0.25);
  const tailBudget = maxBytes - markerReserve - headBudget;
  const head = truncateUtf8Bytes(text, headBudget);
  const tail = sliceTailUtf8Bytes(text, tailBudget);
  const omittedChars = Math.max(0, text.length - head.length - tail.length);
  const marker = `\n[... ${omittedChars} chars omitted ...]\n`;
  let assembled = `${head}${marker}${tail}`;
  if (utf8ByteLength(assembled) > maxBytes) {
    const adjustedTailBudget = Math.max(
      0,
      maxBytes - utf8ByteLength(head) - utf8ByteLength(marker),
    );
    assembled = `${head}${marker}${sliceTailUtf8Bytes(text, adjustedTailBudget)}`;
  }
  if (utf8ByteLength(assembled) > maxBytes) {
    return truncateUtf8Bytes(assembled, maxBytes);
  }
  return assembled;
}

export type CodingContinuationMode = 'exact' | 'history' | undefined;

export interface CodingStepToolEntry {
  readonly kind: CodingActionKind;
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly summary: string;
  readonly output: string;
  readonly path?: string | undefined;
  readonly query?: string | undefined;
  readonly command?: string | undefined;
  readonly fileHash?: string | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly diff?: string | undefined;
  readonly exitCode?: number | null | undefined;
  readonly timedOut?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
  readonly declined?: boolean | undefined;
  readonly refused?: boolean | undefined;
  readonly truncated?: boolean | undefined;
  readonly nextOffset?: number | undefined;
}

export interface CodingVerificationCheckRecord {
  readonly step: number;
  readonly command: string;
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly summary: string;
  readonly diagnosticTail: string;
}

export interface CodingStepRecord {
  readonly step: number;
  readonly entries: readonly CodingStepToolEntry[];
  readonly steeringBeforeStep: readonly string[];
  readonly changedFiles: readonly string[];
  readonly compactStubs: readonly string[];
}

export interface CodingContinuationState {
  readonly lastAcknowledgedStep: number;
  readonly acknowledgedToolStep: number;
  readonly lastBindingRefId?: string | undefined;
  readonly lastContinuationMode?: 'exact' | 'history' | undefined;
  readonly exactResumeEligible: boolean;
  readonly recoveryReason?: string | undefined;
}

export interface CodingContextLedgerInit {
  readonly workspaceDisplayName: string;
  readonly userPrompt: string;
  readonly activeGoal?: string | undefined;
  readonly constraints?: readonly string[] | undefined;
  readonly planOnly?: boolean | undefined;
  readonly allowTimelineEditPlan?: boolean | undefined;
  readonly maxHistoryBytes?: number | undefined;
  readonly maxOlderSummaryBytes?: number | undefined;
  readonly maxRecentResultChars?: number | undefined;
  readonly maxExactResultChars?: number | undefined;
}

export interface BuildStepPromptOptions {
  /** Override automatic mode selection (e.g. force `'history'` for diagnostics or recovery). */
  readonly forceMode?: 'exact' | 'history' | undefined;
}

export interface BuildStepPromptResult {
  readonly mode: 'initial' | 'exact-delta' | 'history-summary' | 'history-recovery';
  readonly promptText: string;
  readonly includedSteps: readonly number[];
  readonly prunedSteps: readonly number[];
  readonly byteLength: number;
}

const MUTATING_FILE_KINDS: ReadonlySet<CodingActionKind> = new Set([
  'patch_file',
  'patch_files',
  'write_file',
]);

/**
 * Helper to construct a structured `CodingStepToolEntry` from an action request and tool result.
 */
export function createStepToolEntry(
  action: CodingActionRequest,
  result: CodingToolResult,
  extra?: { readonly declined?: boolean | undefined; readonly refused?: boolean | undefined },
): CodingStepToolEntry {
  const commandDisplay =
    action.kind === 'run_command'
      ? [action.command ?? '', ...(action.args ?? [])].join(' ').trim()
      : undefined;
  return {
    kind: result.kind,
    ok: result.ok,
    ...(result.code !== undefined ? { code: result.code } : {}),
    summary: result.summary,
    output: result.output,
    ...(action.path !== undefined ? { path: action.path } : {}),
    ...(action.query !== undefined ? { query: action.query } : {}),
    ...(commandDisplay ? { command: commandDisplay } : {}),
    ...(result.fileHash !== undefined ? { fileHash: result.fileHash } : {}),
    ...(result.changedFiles !== undefined ? { changedFiles: result.changedFiles } : {}),
    ...(result.diff !== undefined ? { diff: result.diff } : {}),
    ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
    ...(result.timedOut !== undefined ? { timedOut: result.timedOut } : {}),
    ...(result.cancelled !== undefined ? { cancelled: result.cancelled } : {}),
    ...(extra?.declined ? { declined: true } : {}),
    ...(extra?.refused ? { refused: true } : {}),
    ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
    ...(result.nextOffset !== undefined ? { nextOffset: result.nextOffset } : {}),
  };
}

/**
 * Produces a compact 1-line stub for an older step's tool result without replaying raw file
 * contents or large search dumps (inspired by Hermes `context_compressor_prune.py`).
 */
export function buildCompactToolStub(entry: CodingStepToolEntry): string {
  if (entry.declined) {
    return `[Earlier ${entry.kind} DECLINED: ${oneLine(entry.summary, 140)}]`;
  }
  if (entry.refused) {
    return `[Earlier ${entry.kind} REFUSED: ${oneLine(entry.summary, 140)}]`;
  }

  switch (entry.kind) {
    case 'read_file': {
      const pathLabel = entry.path?.trim() || 'file';
      if (!entry.ok) {
        return `[Earlier read_file ${pathLabel} FAILED (${entry.code ?? 'error'}): ${oneLine(entry.summary, 120)}]`;
      }
      const linesMatch = /^lines:\s*([0-9]+-[0-9]+\/[0-9]+)/m.exec(entry.output);
      const rangePart = linesMatch?.[1] ? ` lines ${linesMatch[1]}` : '';
      const hashPart = entry.fileHash ? ` hash ${entry.fileHash.slice(0, 8)}` : '';
      return `[Earlier read_file ${pathLabel}${rangePart}${hashPart} — omitted to save context; re-read if needed]`;
    }
    case 'search_text': {
      const queryLabel = entry.query ? `"${oneLine(entry.query, 40)}"` : 'query';
      const pathPart = entry.path ? ` in ${entry.path}` : '';
      if (!entry.ok) {
        return `[Earlier search_text ${queryLabel}${pathPart} FAILED (${entry.code ?? 'error'}): ${oneLine(entry.summary, 120)}]`;
      }
      const truncPart = entry.truncated ? ' (truncated)' : '';
      return `[Earlier search_text ${queryLabel}${pathPart} -> ${oneLine(entry.summary, 120)}${truncPart} — matches omitted; re-run if needed]`;
    }
    case 'list_files': {
      const pathLabel = entry.path?.trim() || '.';
      if (!entry.ok) {
        return `[Earlier list_files ${pathLabel} FAILED (${entry.code ?? 'error'}): ${oneLine(entry.summary, 120)}]`;
      }
      const truncPart = entry.truncated ? ' (truncated)' : '';
      return `[Earlier list_files ${pathLabel} -> ${oneLine(entry.summary, 120)}${truncPart} — listing omitted]`;
    }
    case 'patch_file':
    case 'patch_files':
    case 'write_file': {
      if (!entry.ok) {
        return `[Earlier ${entry.kind} FAILED (${entry.code ?? 'error'}): ${oneLine(entry.summary, 140)}]`;
      }
      const filesLabel =
        entry.changedFiles && entry.changedFiles.length > 0
          ? entry.changedFiles.join(', ')
          : (entry.path ?? 'workspace');
      return `[Earlier ${entry.kind} OK: ${filesLabel} — ${oneLine(entry.summary, 120)}]`;
    }
    case 'run_command': {
      const cmdLabel = oneLine(entry.command ?? entry.summary, 100);
      if (entry.ok) {
        return `[Earlier run_command OK (exit ${entry.exitCode ?? 0}): ${cmdLabel}]`;
      }
      const exitLabel = entry.timedOut
        ? 'timed-out'
        : entry.cancelled
          ? 'cancelled'
          : `exit ${entry.exitCode ?? 'err'}`;
      const tailLine = lastNonEmptyLine(entry.output, 140);
      const tailPart = tailLine.length > 0 ? ` | last: ${tailLine}` : '';
      return `[Earlier run_command FAILED (${exitLabel}): ${cmdLabel}${tailPart}]`;
    }
    default:
      return `[Earlier ${entry.kind} (${entry.ok ? 'ok' : (entry.code ?? 'failed')}): ${oneLine(entry.summary, 140)}]`;
  }
}

/**
 * Formats a full (bounded) tool result block for the immediately preceding step or exact delta.
 * Preserves head + tail when output exceeds `maxOutputChars` so trailing failure diagnostics survive.
 */
export function formatToolResultBlock(
  entry: CodingStepToolEntry,
  maxOutputChars = DEFAULT_CODING_RECENT_RESULT_MAX_CHARS,
): string {
  if (entry.declined) {
    return `[Action ${entry.kind} DECLINED]\n${entry.output}`;
  }
  if (entry.refused) {
    return `[Action ${entry.kind} REFUSED]\n${entry.output}`;
  }
  const statusTag = entry.ok
    ? 'ok'
    : `error:${entry.code ?? (entry.exitCode !== undefined && entry.exitCode !== null ? `exit_${entry.exitCode}` : 'failed')}`;
  const boundedOutput = elideOutputMiddle(entry.output, maxOutputChars);
  const includeSummaryLine =
    MUTATING_FILE_KINDS.has(entry.kind) || entry.kind === 'run_command' || !entry.ok;
  return includeSummaryLine
    ? `[Action ${entry.kind} (${statusTag})]\nSummary: ${entry.summary}\n${boundedOutput}`
    : `[Action ${entry.kind} (${statusTag})]\n${boundedOutput}`;
}

const CONTINUE_TRAILER =
  'Continue to the next host action using raw JSON {"joy_actions":[...]} or provide your final verified plain-Markdown summary.';

/**
 * Stateful, bounded transcript ledger for one coding turn.
 * Tracks executed steps, user steering, changed files, verification/failure state,
 * and provider continuation acknowledgments to eliminate quadratic context replay.
 */
export class CodingContextLedger {
  private readonly workspaceDisplayName: string;
  private readonly userPrompt: string;
  private readonly activeGoal: string | undefined;
  private readonly constraints: readonly string[];
  private readonly planOnly: boolean;
  private readonly allowTimelineEditPlan: boolean;
  private readonly maxHistoryBytes: number;
  private readonly maxOlderSummaryBytes: number;
  private readonly maxRecentResultChars: number;
  private readonly maxExactResultChars: number;

  private readonly steps: CodingStepRecord[] = [];
  private readonly allSteering: Array<{ readonly step: number; readonly text: string }> = [];
  private readonly changedFiles = new Set<string>();
  private readonly unresolvedFailures = new Map<string, CodingVerificationCheckRecord>();
  private lastVerifiedCheck: CodingVerificationCheckRecord | undefined;
  private lastEditStep = 0;

  private lastAcknowledgedStep = 0;
  private acknowledgedToolStep = 0;
  private acknowledgedSteeringCount = 0;
  private lastBindingRefId: string | undefined;
  private lastContinuationMode: 'exact' | 'history' | undefined;
  private exactResumeEligible = false;
  private recoveryReason: string | undefined;

  private pendingDelivery:
    | {
        readonly step: number;
        readonly maxToolStepIncluded: number;
        readonly steeringCountIncluded: number;
      }
    | undefined;

  constructor(init: CodingContextLedgerInit) {
    this.workspaceDisplayName = init.workspaceDisplayName;
    this.userPrompt = init.userPrompt.trim();
    this.activeGoal = init.activeGoal?.trim() || undefined;
    this.constraints = (init.constraints ?? []).map((c) => c.trim()).filter(Boolean);
    this.planOnly = init.planOnly === true;
    this.allowTimelineEditPlan = init.allowTimelineEditPlan === true;
    this.maxHistoryBytes = Math.max(
      4_096,
      Math.min(
        Math.floor(init.maxHistoryBytes ?? DEFAULT_CODING_HISTORY_MAX_BYTES),
        DEFAULT_JOY_AGENT_POLICY.contextBytes,
      ),
    );
    this.maxOlderSummaryBytes = Math.max(
      1_024,
      Math.min(
        Math.floor(init.maxOlderSummaryBytes ?? DEFAULT_CODING_OLDER_SUMMARY_MAX_BYTES),
        this.maxHistoryBytes,
      ),
    );
    this.maxRecentResultChars = Math.max(
      1_000,
      Math.floor(init.maxRecentResultChars ?? DEFAULT_CODING_RECENT_RESULT_MAX_CHARS),
    );
    this.maxExactResultChars = Math.max(
      1_000,
      Math.floor(init.maxExactResultChars ?? DEFAULT_CODING_EXACT_RESULT_MAX_CHARS),
    );
  }

  /** Records user steering notes drained before `step`. */
  addSteering(step: number, notes: readonly string[]): void {
    for (const raw of notes) {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        this.allSteering.push({ step, text: trimmed });
      }
    }
  }

  /** Records the host tool outcomes produced during `step`. */
  recordStepResults(step: number, entries: readonly CodingStepToolEntry[]): CodingStepRecord {
    const stepChanged: string[] = [];
    const compactStubs: string[] = [];

    for (const entry of entries) {
      compactStubs.push(buildCompactToolStub(entry));
      if (entry.ok && entry.changedFiles && entry.changedFiles.length > 0) {
        for (const file of entry.changedFiles) {
          this.changedFiles.add(file);
          if (!stepChanged.includes(file)) stepChanged.push(file);
        }
        if (MUTATING_FILE_KINDS.has(entry.kind)) {
          this.lastEditStep = Math.max(this.lastEditStep, step);
        }
      }

      if (entry.kind === 'run_command' && !entry.declined && !entry.refused && !entry.cancelled) {
        const commandLabel = oneLine(entry.command ?? entry.summary, 160);
        const key = commandLabel.toLowerCase();
        const checkRecord: CodingVerificationCheckRecord = {
          step,
          command: commandLabel,
          ok: entry.ok,
          exitCode: entry.exitCode ?? null,
          summary: entry.summary,
          diagnosticTail: lastNonEmptyLine(entry.output, 220),
        };
        if (entry.ok) {
          this.unresolvedFailures.delete(key);
          this.lastVerifiedCheck = checkRecord;
        } else {
          this.unresolvedFailures.set(key, checkRecord);
        }
      }
    }

    const steeringBeforeStep = this.allSteering.filter((s) => s.step === step).map((s) => s.text);

    const record: CodingStepRecord = {
      step,
      entries: [...entries],
      steeringBeforeStep,
      changedFiles: stepChanged,
      compactStubs,
    };
    this.steps.push(record);
    return record;
  }

  /**
   * Call after a model step succeeds so the ledger knows which tool results and steering
   * notes have been confirmed received and whether exact-resume delta mode is safe next step.
   */
  recordModelStepAck(ack: {
    readonly step: number;
    readonly bindingRefId?: string | undefined;
    readonly continuationMode?: 'exact' | 'history' | undefined;
  }): void {
    const binding = ack.bindingRefId?.trim() || undefined;
    const isExact = ack.continuationMode === 'exact' && binding !== undefined;

    if (isExact) {
      const continuousBinding =
        this.lastBindingRefId === undefined ||
        this.lastBindingRefId === binding ||
        this.recoveryReason !== undefined;
      if (continuousBinding) {
        this.exactResumeEligible = true;
        this.recoveryReason = undefined;
      } else {
        this.exactResumeEligible = false;
        this.recoveryReason = 'binding-changed';
      }
    } else {
      this.exactResumeEligible = false;
      this.recoveryReason = undefined;
    }

    this.lastAcknowledgedStep = ack.step;
    this.lastBindingRefId = binding;
    this.lastContinuationMode = ack.continuationMode;

    if (this.pendingDelivery !== undefined && this.pendingDelivery.step === ack.step) {
      this.acknowledgedToolStep = Math.max(
        this.acknowledgedToolStep,
        this.pendingDelivery.maxToolStepIncluded,
      );
      this.acknowledgedSteeringCount = Math.max(
        this.acknowledgedSteeringCount,
        this.pendingDelivery.steeringCountIncluded,
      );
      this.pendingDelivery = undefined;
    }
  }

  /**
   * Call when an exact-resume step fails, times out, or the provider session resets so the
   * next step automatically rebuilds a bounded coherent recovery history prompt.
   */
  markContinuationInterrupted(reason: string): void {
    this.exactResumeEligible = false;
    this.recoveryReason = reason.trim() || 'interrupted-step';
    this.pendingDelivery = undefined;
  }

  getContinuationState(): CodingContinuationState {
    return {
      lastAcknowledgedStep: this.lastAcknowledgedStep,
      acknowledgedToolStep: this.acknowledgedToolStep,
      ...(this.lastBindingRefId !== undefined ? { lastBindingRefId: this.lastBindingRefId } : {}),
      ...(this.lastContinuationMode !== undefined
        ? { lastContinuationMode: this.lastContinuationMode }
        : {}),
      exactResumeEligible: this.exactResumeEligible,
      ...(this.recoveryReason !== undefined ? { recoveryReason: this.recoveryReason } : {}),
    };
  }

  getSteps(): readonly CodingStepRecord[] {
    return this.steps;
  }

  getChangedFiles(): readonly string[] {
    return Array.from(this.changedFiles);
  }

  getUnresolvedFailures(): readonly CodingVerificationCheckRecord[] {
    return Array.from(this.unresolvedFailures.values());
  }

  getLastVerifiedCheck():
    (CodingVerificationCheckRecord & { readonly verifiedAfterLastEdit: boolean }) | undefined {
    if (!this.lastVerifiedCheck) return undefined;
    return {
      ...this.lastVerifiedCheck,
      verifiedAfterLastEdit:
        this.lastEditStep === 0 || this.lastVerifiedCheck.step >= this.lastEditStep,
    };
  }

  getAllSteering(): readonly { readonly step: number; readonly text: string }[] {
    return this.allSteering;
  }

  /**
   * Builds the prompt text for `step`:
   * - Step 1 (no prior steps): initial framing + user request (+ constraints/steering).
   * - Confirmed exact resume: delta-only unseen tool results + new user steering.
   * - History / recovery mode: bounded summary preserving goal, constraints, steering,
   *   changed files, unresolved failing checks, last verified state, compact stubs for
   *   older steps, and full verbatim tool results for the immediately preceding step.
   */
  buildStepPrompt(step: number, options?: BuildStepPromptOptions): BuildStepPromptResult {
    const latestStepNum = this.steps.length > 0 ? this.steps[this.steps.length - 1]!.step : 0;

    if (step === 1 && this.steps.length === 0) {
      const sections: string[] = [
        `[JOY Trusted Host Coding Harness — workspace "${this.workspaceDisplayName}"]\nTo call host tools (list_files, search_text, read_file, patch_file, write_file, diff, run_command, update_tasks), reply with ONLY raw JSON {"joy_actions":[{"kind":"...",...}]} (do NOT use XML <tool_call> tags).${this.allowTimelineEditPlan ? ' For JOY video timeline edits, reply with JOY timeline {"version":1,"kind":"edit_plan",...} JSON.' : ''}`,
      ];
      if (this.constraints.length > 0) {
        sections.push(`Constraints:\n${this.constraints.map((c) => `- ${c}`).join('\n')}`);
      }
      sections.push(this.userPrompt);
      if (this.allSteering.length > 0) {
        sections.push(`User steering:\n${this.allSteering.map((s) => `- ${s.text}`).join('\n')}`);
      }
      const promptText = sections.join('\n\n');
      this.pendingDelivery = {
        step,
        maxToolStepIncluded: 0,
        steeringCountIncluded: this.allSteering.length,
      };
      return {
        mode: 'initial',
        promptText,
        includedSteps: [],
        prunedSteps: [],
        byteLength: utf8ByteLength(promptText),
      };
    }

    const canUseExactDelta =
      options?.forceMode !== 'history' &&
      (options?.forceMode === 'exact' ||
        (this.exactResumeEligible &&
          this.recoveryReason === undefined &&
          this.lastAcknowledgedStep === step - 1));

    if (canUseExactDelta) {
      return this.buildExactDeltaPrompt(step, latestStepNum);
    }
    return this.buildHistoryPrompt(step, latestStepNum);
  }

  private buildExactDeltaPrompt(step: number, latestStepNum: number): BuildStepPromptResult {
    const unseenSteps = this.steps.filter((rec) => rec.step > this.acknowledgedToolStep);
    const unseenSteering = this.allSteering.slice(this.acknowledgedSteeringCount);

    const blocks: string[] = [];
    for (const rec of unseenSteps) {
      const formatted = rec.entries.map((entry) =>
        formatToolResultBlock(entry, this.maxExactResultChars),
      );
      blocks.push(`Step ${rec.step} host tool results:\n${formatted.join('\n\n')}`);
    }
    if (unseenSteering.length > 0) {
      blocks.push(
        `User steering received mid-task:\n${unseenSteering.map((s) => `- ${s.text}`).join('\n')}`,
      );
    }
    if (blocks.length === 0) {
      blocks.push(
        `Step ${step}: no new host tool results since step ${this.lastAcknowledgedStep}.`,
      );
    }
    blocks.push(CONTINUE_TRAILER);

    let promptText = blocks.join('\n\n');
    if (utf8ByteLength(promptText) > this.maxHistoryBytes) {
      const trailerReserve = utf8ByteLength(`\n\n${CONTINUE_TRAILER}`);
      const bodyBudget = Math.max(0, this.maxHistoryBytes - trailerReserve);
      promptText = `${truncateUtf8Bytes(promptText, bodyBudget)}\n\n${CONTINUE_TRAILER}`;
      if (utf8ByteLength(promptText) > this.maxHistoryBytes) {
        promptText = truncateUtf8Bytes(promptText, this.maxHistoryBytes);
      }
    }

    this.pendingDelivery = {
      step,
      maxToolStepIncluded: latestStepNum,
      steeringCountIncluded: this.allSteering.length,
    };
    return {
      mode: 'exact-delta',
      promptText,
      includedSteps: unseenSteps.map((s) => s.step),
      prunedSteps: [],
      byteLength: utf8ByteLength(promptText),
    };
  }

  private buildHistoryPrompt(step: number, latestStepNum: number): BuildStepPromptResult {
    const isRecovery = this.recoveryReason !== undefined;
    const latestRecord = this.steps.length > 0 ? this.steps[this.steps.length - 1] : undefined;
    const olderRecords = this.steps.length > 1 ? this.steps.slice(0, -1) : [];

    // 1. Preserved invariant header (NEVER pruned: goal, constraints, steering, changes, failures, verified state)
    const preservedHeaderParts: string[] = [];
    if (isRecovery) {
      preservedHeaderParts.push(
        `[Context recovery: ${this.recoveryReason} — continuing from verified host state without replaying committed edits or fabricating interrupted calls]`,
      );
    }
    preservedHeaderParts.push(`User request:\n${this.userPrompt}`);
    if (this.activeGoal && this.activeGoal !== this.userPrompt) {
      preservedHeaderParts.push(`Active goal: ${this.activeGoal}`);
    }
    const effectiveConstraints = [
      ...this.constraints,
      ...(this.planOnly
        ? ['Plan-only mode (/plan): inspect only; do not modify files or run commands.']
        : []),
    ];
    if (effectiveConstraints.length > 0) {
      preservedHeaderParts.push(
        `Constraints:\n${effectiveConstraints.map((c) => `- ${c}`).join('\n')}`,
      );
    }
    if (this.allSteering.length > 0) {
      preservedHeaderParts.push(
        `User steering (preserve all):\n${this.allSteering.map((s) => `- [step ${s.step}] ${s.text}`).join('\n')}`,
      );
    }

    const stateLines: string[] = [];
    if (this.changedFiles.size > 0) {
      stateLines.push(`Changed files: ${Array.from(this.changedFiles).join(', ')}`);
    }
    if (this.unresolvedFailures.size > 0) {
      stateLines.push('Unresolved failing checks:');
      for (const fail of this.unresolvedFailures.values()) {
        const tail = fail.diagnosticTail ? ` | last: ${fail.diagnosticTail}` : '';
        stateLines.push(
          `- [step ${fail.step}] ${fail.command} -> exit ${fail.exitCode ?? 'err'}${tail}`,
        );
      }
    }
    const verified = this.getLastVerifiedCheck();
    if (verified) {
      const freshness = verified.verifiedAfterLastEdit
        ? 'verified after last edit'
        : `stale (edited at step ${this.lastEditStep} after check at step ${verified.step})`;
      stateLines.push(
        `Last verified check: [step ${verified.step}] ${verified.command} -> exit ${verified.exitCode ?? 0} (${freshness})`,
      );
    } else if (this.lastEditStep > 0) {
      stateLines.push(`Last verified check: none since edits at step ${this.lastEditStep}`);
    }
    if (stateLines.length > 0) {
      preservedHeaderParts.push(`Workspace state:\n${stateLines.join('\n')}`);
    }

    const headerText = preservedHeaderParts.join('\n\n');

    // 2. Older steps pruned to compact 1-line stubs (bounded to `maxOlderSummaryBytes`)
    let olderSection = '';
    const prunedStepNums: number[] = [];
    if (olderRecords.length > 0) {
      const olderLines: string[] = [];
      for (const rec of olderRecords) {
        prunedStepNums.push(rec.step);
        for (const stub of rec.compactStubs) {
          olderLines.push(`- Step ${rec.step}: ${stub}`);
        }
      }
      olderSection = this.fitOlderStubLines(olderLines, this.maxOlderSummaryBytes);
    }

    // 3. Immediately preceding step's tool results kept in FULL (bounded per entry & total budget)
    let latestSection = '';
    const includedSteps: number[] = [];
    if (latestRecord) {
      includedSteps.push(latestRecord.step);
      const overheadBytes =
        utf8ByteLength(headerText) +
        utf8ByteLength(olderSection) +
        utf8ByteLength(CONTINUE_TRAILER) +
        256;
      let availableForLatest = this.maxHistoryBytes - overheadBytes;

      // If older stubs crowd out the latest step, shrink older stubs first (never the preserved header!).
      if (availableForLatest < 2_048 && olderSection.length > 0) {
        const trimmedOlderBudget = Math.max(512, Math.floor(this.maxOlderSummaryBytes / 4));
        olderSection = this.fitOlderStubLines(
          olderRecords.flatMap((r) => r.compactStubs.map((s) => `- Step ${r.step}: ${s}`)),
          trimmedOlderBudget,
        );
        availableForLatest =
          this.maxHistoryBytes -
          utf8ByteLength(headerText) -
          utf8ByteLength(olderSection) -
          utf8ByteLength(CONTINUE_TRAILER) -
          256;
      }

      const perEntryBudget = Math.max(
        512,
        Math.min(
          this.maxRecentResultChars,
          Math.floor(
            Math.max(1_024, availableForLatest) / Math.max(1, latestRecord.entries.length),
          ),
        ),
      );
      const formattedEntries = latestRecord.entries.map((entry) =>
        formatToolResultBlock(entry, perEntryBudget),
      );
      latestSection = `Step ${latestRecord.step} host tool results (latest, verbatim):\n${formattedEntries.join('\n\n')}`;
    }

    const assembledParts = [headerText];
    if (olderSection.length > 0) assembledParts.push(olderSection);
    if (latestSection.length > 0) assembledParts.push(latestSection);
    assembledParts.push(CONTINUE_TRAILER);

    let promptText = assembledParts.join('\n\n');
    if (utf8ByteLength(promptText) > this.maxHistoryBytes) {
      // Hard safety cap: keep preserved header + trailer intact and clamp the middle body.
      const fixedBytes = utf8ByteLength(headerText) + utf8ByteLength(CONTINUE_TRAILER) + 8;
      const bodyBudget = Math.max(0, this.maxHistoryBytes - fixedBytes);
      const middle = [olderSection, latestSection].filter(Boolean).join('\n\n');
      promptText =
        bodyBudget >= 128 && middle.length > 0
          ? `${headerText}\n\n${truncateUtf8Bytes(middle, bodyBudget)}\n\n${CONTINUE_TRAILER}`
          : `${headerText}\n\n${CONTINUE_TRAILER}`;
      if (utf8ByteLength(promptText) > this.maxHistoryBytes) {
        promptText = truncateUtf8Bytes(promptText, this.maxHistoryBytes);
      }
    }

    this.pendingDelivery = {
      step,
      maxToolStepIncluded: latestStepNum,
      steeringCountIncluded: this.allSteering.length,
    };

    return {
      mode: isRecovery ? 'history-recovery' : 'history-summary',
      promptText,
      includedSteps,
      prunedSteps: prunedStepNums,
      byteLength: utf8ByteLength(promptText),
    };
  }

  private fitOlderStubLines(lines: readonly string[], maxBytes: number): string {
    const title = 'Earlier steps (pruned summary — re-read files if needed):';
    const full = `${title}\n${lines.join('\n')}`;
    if (utf8ByteLength(full) <= maxBytes) {
      return full;
    }
    // Keep the most recent older stubs within budget, noting how many earliest entries were folded.
    const kept: string[] = [];
    let usedBytes = utf8ByteLength(
      `${title}\n[... ${lines.length} earlier stub(s) compacted ...]\n`,
    );
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      const lineBytes = utf8ByteLength(line) + 1;
      if (usedBytes + lineBytes > maxBytes) break;
      kept.unshift(line);
      usedBytes += lineBytes;
    }
    const omittedCount = lines.length - kept.length;
    const body =
      omittedCount > 0
        ? `[... ${omittedCount} earlier action stub(s) compacted ...]\n${kept.join('\n')}`
        : kept.join('\n');
    return `${title}\n${body}`;
  }
}

/**
 * Convenience functional wrapper around `CodingContextLedger.buildStepPrompt`.
 */
export function buildStepPromptForMode(
  ledger: CodingContextLedger,
  step: number,
  options?: BuildStepPromptOptions,
): BuildStepPromptResult {
  return ledger.buildStepPrompt(step, options);
}
