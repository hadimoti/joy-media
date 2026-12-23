import {
  readJoyCodePublicHistory,
  type JoyCodePublicSession,
} from '@joy-media/joy-agent-engine/parts';
import type { JoyCodeProjectSession } from '@joy-media/project-persistence';
import {
  displayJoyCodeSessionMessages,
  getJoyCodePublicHistoryEvictedCount,
} from '../joy-code-session-project.js';

/** Maximum prior conversation rows reserved inside a bounded model context snapshot. */
export const JOY_AGENT_RESUME_MAX_ROWS = 8;
/** Per-row body character bound matching `context-snapshot.ts`. */
export const JOY_AGENT_RESUME_MAX_ROW_CHARS = 1_000;
/** Overall context snapshot UTF-8 byte ceiling matching `context-snapshot.ts`. */
export const JOY_AGENT_SNAPSHOT_MAX_BYTES = 60_000;
/** Default conversation byte ceiling leaving headroom for project metadata and omission labels. */
export const JOY_AGENT_RESUME_DEFAULT_MAX_BYTES = 48_000;

export const JOY_CODE_CREDENTIAL_PROMPT_PATTERN =
  /(?:bearer\s+[A-Za-z0-9._~+/=-]{12,}|basic\s+[A-Za-z0-9._~+/=-]{12,}|(?:x[-_]?api[-_]?key|api[_-]?key|authorization|bearer[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|password|secret|token)\s*[:=]\s*\S{8,}|\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|\bAIza[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{12,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\b\d{6,}:[A-Za-z0-9_-]{20,}\b)/i;

const UNSAFE_RESUME_CONTEXT_PATTERN =
  /(?:https?:\/\/|ftp:\/\/|blob:|data:|file:|opfs:|(?:[A-Za-z]:[\\/]|\\\\)[^\s]+|\/(?:Users|home|opt|tmp|var|etc)\/|(?:api[_-]?key|authorization|bearer|secret|token|password|private[_-]?key)\s*[:=]|bearer\s+[A-Za-z0-9._~+/=-]{12,}|basic\s+[A-Za-z0-9._~+/=-]{12,}|\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|\bAIza[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{12,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\b\d{6,}:[A-Za-z0-9_-]{20,}\b)/i;

const CLARIFICATION_REQUIRED_CONTEXT_MESSAGE =
  'Earlier conversation context could not fit safely within this turn budget. Please restate the key detail you want JOY to use and try again.';

export interface JoyCodeResumeMessage {
  readonly role: 'user' | 'assistant';
  readonly body: string;
}

export interface BuildJoyCodeResumeContextInput {
  readonly projectId: string;
  readonly session: JoyCodeProjectSession;
  /** Optional incoming prompt (prior-turn window is built before appending new input). */
  readonly currentPrompt?: string;
  /** Optional message IDs to exclude (for example, a newly persisted current user message). */
  readonly excludeMessageIds?: readonly string[];
  readonly maxRows?: number;
  readonly maxRowChars?: number;
  readonly maxBytes?: number;
  /**
   * When true, failing to retain any prior context produces a clarification prompt
   * instead of silently sending a context-free turn. Defaults to true whenever the
   * session already contains prior conversation history.
   */
  readonly requirePriorContext?: boolean;
}

export interface JoyCodeResumeContextResult {
  readonly projectId: string;
  readonly sessionId: string;
  readonly messages: readonly JoyCodeResumeMessage[];
  readonly totalEligibleRows: number;
  readonly omittedOlderRows: number;
  readonly filteredFailedOrPartialRows: number;
  readonly screenedSecretRows: number;
  readonly truncatedBodies: boolean;
  readonly evictedPublicMessages: number;
  readonly budgetExceeded: boolean;
  readonly requiredContextMissing: boolean;
  readonly clarificationMessage?: string;
}

export interface SelectNewestCompleteExchangesOptions {
  readonly maxRows?: number;
  readonly maxBytes?: number;
  readonly measureBytes?: (candidate: readonly JoyCodeResumeMessage[]) => number;
}

export interface SelectNewestCompleteExchangesResult {
  readonly messages: readonly JoyCodeResumeMessage[];
  readonly omittedCount: number;
  readonly budgetExceeded: boolean;
}

const utf8Encoder = new TextEncoder();

function jsonByteLength(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).byteLength;
}

/** True when a user prompt or model reply looks like it contains a credential or bot token. */
export function containsCredentialLikeSecret(text: string): boolean {
  return JOY_CODE_CREDENTIAL_PROMPT_PATTERN.test(text);
}

/** True when historical conversation text contains credentials, URLs, or local filesystem paths. */
export function containsUnsafeResumeContextText(text: string): boolean {
  return UNSAFE_RESUME_CONTEXT_PATTERN.test(text);
}

interface ExchangeUnit {
  readonly order: number;
  readonly complete: boolean;
  readonly rows: readonly JoyCodeResumeMessage[];
}

/**
 * Selects up to `maxRows` rows within `maxBytes`, preferring newest complete
 * `(user, assistant)` exchanges first and returning all selected rows in
 * chronological order.
 */
export function selectNewestCompleteExchanges(
  messages: readonly JoyCodeResumeMessage[],
  options: SelectNewestCompleteExchangesOptions = {},
): SelectNewestCompleteExchangesResult {
  const maxRows = Math.max(0, Math.floor(options.maxRows ?? JOY_AGENT_RESUME_MAX_ROWS));
  const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? JOY_AGENT_RESUME_DEFAULT_MAX_BYTES));
  const measureBytes = options.measureBytes ?? jsonByteLength;

  if (messages.length === 0 || maxRows === 0) {
    return Object.freeze({
      messages: Object.freeze([]),
      omittedCount: messages.length,
      budgetExceeded: false,
    });
  }

  const units: ExchangeUnit[] = [];
  for (let index = 0; index < messages.length;) {
    const current = messages[index]!;
    const next = messages[index + 1];
    if (current.role === 'user' && next?.role === 'assistant') {
      units.push({ order: index, complete: true, rows: [current, next] });
      index += 2;
    } else {
      units.push({ order: index, complete: false, rows: [current] });
      index += 1;
    }
  }

  const selectedUnits: ExchangeUnit[] = [];
  let selectedRowCount = 0;
  let budgetExceeded = false;

  const materialise = (candidateUnits: readonly ExchangeUnit[]): JoyCodeResumeMessage[] =>
    [...candidateUnits]
      .sort((left, right) => left.order - right.order)
      .flatMap((unit) => unit.rows);

  const tryAdd = (unit: ExchangeUnit): void => {
    if (selectedRowCount + unit.rows.length > maxRows) return;
    const nextUnits = [...selectedUnits, unit];
    const candidateRows = materialise(nextUnits);
    if (measureBytes(candidateRows) <= maxBytes) {
      selectedUnits.push(unit);
      selectedRowCount += unit.rows.length;
    } else {
      budgetExceeded = true;
    }
  };

  // Pass 1: newest complete `(user, assistant)` exchanges first.
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index]!;
    if (unit.complete) tryAdd(unit);
  }

  // Pass 2: newest standalone rows only if row and byte room remains.
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index]!;
    if (!unit.complete) tryAdd(unit);
  }

  const ordered = materialise(selectedUnits).map((row) =>
    Object.freeze({ role: row.role, body: row.body }),
  );

  return Object.freeze({
    messages: Object.freeze(ordered),
    omittedCount: messages.length - ordered.length,
    budgetExceeded,
  });
}

function deduplicateLegacyMessages(
  messages: JoyCodeProjectSession['conversation']['messages'],
): readonly JoyCodeProjectSession['conversation']['messages'][number][] {
  const latestIndexById = new Map<string, number>();
  messages.forEach((message, index) => {
    latestIndexById.set(message.id, index);
  });
  return messages.filter((message, index) => latestIndexById.get(message.id) === index);
}

function countNonCompletedPublicAttempts(restored: JoyCodePublicSession | undefined): number {
  if (restored === undefined) return 0;
  return restored.messages.filter(
    (message) => message.attempt !== undefined && message.attempt.status !== 'completed',
  ).length;
}

function isFailedOrPartialLegacyMessage(
  message: JoyCodeProjectSession['conversation']['messages'][number],
): boolean {
  if (message.failureKey !== undefined) return true;
  if (message.role !== 'user' && message.role !== 'assistant') return true;
  const trimmed = message.body.trim();
  if (trimmed.length === 0) return true;
  if (
    message.parts !== undefined &&
    message.parts.length > 0 &&
    message.parts.every(
      (part) =>
        part.kind === 'job' &&
        (part.state === 'failed' ||
          part.state === 'cancelled' ||
          part.state === 'abandoned-locally' ||
          part.state === 'timed-out'),
    )
  ) {
    return true;
  }
  return false;
}

function normalizePromptCompare(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/**
 * Builds the bounded prior-turn conversation window for one verified project
 * session BEFORE appending the incoming prompt.
 *
 * - Strictly scopes `publicHistory` to `(projectId, session.id)`
 * - Merges completed public text via `displayJoyCodeSessionMessages`
 * - Deduplicates legacy IDs and never reads `session.draft` or approvals
 * - Filters failed/partial attempts and screens credentials, URLs, and paths
 * - Reserves up to 8 recent rows (preferring newest complete exchanges) in
 *   chronological order within byte and per-row limits
 */
export function buildJoyCodeResumeContext(
  input: BuildJoyCodeResumeContextInput,
): JoyCodeResumeContextResult {
  const { projectId, session } = input;
  if (
    projectId.trim().length === 0 ||
    session.id.trim().length === 0 ||
    session.conversation.id !== session.id
  ) {
    throw new RangeError('JoyCode resume context scope mismatch');
  }

  const maxRows = Math.min(
    JOY_AGENT_RESUME_MAX_ROWS,
    Math.max(1, Math.floor(input.maxRows ?? JOY_AGENT_RESUME_MAX_ROWS)),
  );
  const maxRowChars = Math.min(
    JOY_AGENT_RESUME_MAX_ROW_CHARS,
    Math.max(1, Math.floor(input.maxRowChars ?? JOY_AGENT_RESUME_MAX_ROW_CHARS)),
  );
  const maxBytes = Math.min(
    JOY_AGENT_SNAPSHOT_MAX_BYTES,
    Math.max(0, Math.floor(input.maxBytes ?? JOY_AGENT_RESUME_DEFAULT_MAX_BYTES)),
  );

  const restoredPublic =
    session.publicHistory === undefined
      ? undefined
      : readJoyCodePublicHistory(session.publicHistory, projectId, session.id);
  const evictedPublicMessages =
    restoredPublic === undefined ? 0 : getJoyCodePublicHistoryEvictedCount(session.publicHistory);

  const deduplicatedConversation = {
    ...session.conversation,
    messages: deduplicateLegacyMessages(session.conversation.messages),
  };

  const merged = displayJoyCodeSessionMessages(restoredPublic, deduplicatedConversation);
  const excludeIds = new Set(input.excludeMessageIds ?? []);

  let filteredFailedOrPartialRows = countNonCompletedPublicAttempts(restoredPublic);
  let screenedSecretRows = 0;
  let truncatedBodies = false;

  const eligible: JoyCodeResumeMessage[] = [];
  for (const message of merged) {
    if (excludeIds.has(message.id)) continue;
    if (isFailedOrPartialLegacyMessage(message)) {
      filteredFailedOrPartialRows += 1;
      continue;
    }
    const trimmed = message.body.trim();
    if (containsUnsafeResumeContextText(trimmed)) {
      screenedSecretRows += 1;
      continue;
    }
    const bounded = trimmed.length > maxRowChars ? trimmed.slice(0, maxRowChars) : trimmed;
    if (trimmed.length > maxRowChars) truncatedBodies = true;
    eligible.push({ role: message.role, body: bounded });
  }

  // Never duplicate the incoming prompt if it was already persisted as the
  // trailing unanswered user message (for example during a retry).
  const normalizedCurrentPrompt =
    typeof input.currentPrompt === 'string' ? normalizePromptCompare(input.currentPrompt) : '';
  if (normalizedCurrentPrompt.length > 0 && eligible.length > 0) {
    const trailing = eligible.at(-1);
    if (
      trailing?.role === 'user' &&
      normalizePromptCompare(trailing.body) === normalizedCurrentPrompt
    ) {
      eligible.pop();
    }
  }

  const selection = selectNewestCompleteExchanges(eligible, { maxRows, maxBytes });
  const hadPriorContext =
    eligible.length > 0 ||
    screenedSecretRows > 0 ||
    evictedPublicMessages > 0 ||
    input.requirePriorContext === true;
  const requirePriorContext = input.requirePriorContext ?? eligible.length > 0;
  const requiredContextMissing =
    hadPriorContext &&
    requirePriorContext &&
    selection.messages.length === 0 &&
    (selection.budgetExceeded || eligible.length > 0 || input.requirePriorContext === true);

  return Object.freeze({
    projectId,
    sessionId: session.id,
    messages: selection.messages,
    totalEligibleRows: eligible.length,
    omittedOlderRows: selection.omittedCount,
    filteredFailedOrPartialRows,
    screenedSecretRows,
    truncatedBodies,
    evictedPublicMessages,
    budgetExceeded: selection.budgetExceeded,
    requiredContextMissing,
    ...(requiredContextMissing
      ? { clarificationMessage: CLARIFICATION_REQUIRED_CONTEXT_MESSAGE }
      : {}),
  });
}
