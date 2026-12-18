import {
  JoyAgentPolicyError,
  type JoyAgentBudgetLedger,
  type JoyAgentBudgetUsageInput,
} from './policy.js';
import type { JoyCodePublicSession } from './parts.js';

export const JOY_COMPACTION_VERSION = 1 as const;
export const JOY_COMPACTION_TRIGGER_RATIO = 0.75 as const;
export const DEFAULT_COMPACTION_MAX_SUMMARY_BYTES = 16_384 as const;
export const DEFAULT_PRESERVE_RECENT_CLOSED_MESSAGES = 2 as const;

const utf8Encoder = new TextEncoder();

function byteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export interface JoyContextMessage {
  readonly id: string;
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
  /** Tool call IDs initiated by an assistant turn. */
  readonly toolCallIds?: readonly string[] | undefined;
  /** Tool call ID answered by a tool result message. */
  readonly toolCallId?: string | undefined;
  /** Optional explicit token count for this message; otherwise estimated conservatively from UTF-8 bytes. */
  readonly estimatedTokens?: number | undefined;
  /** Pinned system/constraint messages that compaction must preserve verbatim. */
  readonly pinned?: boolean | undefined;
}

export interface JoyPreservedApproval {
  readonly approvalId: string;
  readonly callId: string;
  readonly status: 'pending';
  readonly changeSetId?: string | undefined;
  readonly expiresAtMs?: number | undefined;
}

export interface JoyPreservedReceiptReference {
  readonly receiptId: string;
  readonly operationCount: number;
  readonly changes: readonly string[];
  readonly baseRevision?: string | undefined;
}

export interface JoyPreservedAuthority {
  readonly constraints: readonly string[];
  readonly activeEntities: readonly string[];
  readonly unresolvedApprovals: readonly JoyPreservedApproval[];
  readonly receiptReferences: readonly JoyPreservedReceiptReference[];
}

export interface JoyCompactionBudgetContext {
  /**
   * Provider/model context window in tokens. When `undefined` (unknown capacity),
   * compaction MUST NOT invent a threshold.
   */
  readonly knownContextTokens: number | undefined;
  /** Reserved output tokens subtracted before applying the 75% threshold. */
  readonly reservedResponseTokens: number;
  /** Measured or estimated current context tokens prior to compaction. */
  readonly currentUsedTokens: number;
  /** Defaults to `JOY_COMPACTION_TRIGGER_RATIO` (0.75). */
  readonly triggerRatio?: number | undefined;
}

export type JoyCompactionThresholdVerdict =
  | {
      readonly shouldCompact: false;
      readonly reason:
        'unknown-context-capacity' | 'insufficient-usable-window' | 'below-threshold';
      readonly usableWindowTokens?: number | undefined;
      readonly thresholdTokens?: number | undefined;
      readonly currentUsedTokens: number;
    }
  | {
      readonly shouldCompact: true;
      readonly usableWindowTokens: number;
      readonly thresholdTokens: number;
      readonly currentUsedTokens: number;
      readonly utilizationRatio: number;
    };

/**
 * Evaluates whether bounded public compaction should trigger at 75% of known
 * context after reserving response space. Unknown context capacity never
 * invents a fallback threshold.
 */
export function evaluateCompactionThreshold(
  context: JoyCompactionBudgetContext,
): JoyCompactionThresholdVerdict {
  const currentUsedTokens =
    typeof context.currentUsedTokens === 'number' &&
    Number.isFinite(context.currentUsedTokens) &&
    context.currentUsedTokens >= 0
      ? Math.floor(context.currentUsedTokens)
      : 0;
  const known = context.knownContextTokens;
  if (
    typeof known !== 'number' ||
    !Number.isFinite(known) ||
    !Number.isInteger(known) ||
    known <= 0
  ) {
    return Object.freeze({
      shouldCompact: false,
      reason: 'unknown-context-capacity',
      currentUsedTokens,
    });
  }
  const reserved =
    typeof context.reservedResponseTokens === 'number' &&
    Number.isFinite(context.reservedResponseTokens) &&
    context.reservedResponseTokens > 0
      ? Math.floor(context.reservedResponseTokens)
      : 0;
  const usableWindowTokens = known - reserved;
  if (usableWindowTokens <= 0) {
    return Object.freeze({
      shouldCompact: false,
      reason: 'insufficient-usable-window',
      usableWindowTokens: 0,
      currentUsedTokens,
    });
  }
  const ratio =
    typeof context.triggerRatio === 'number' &&
    Number.isFinite(context.triggerRatio) &&
    context.triggerRatio > 0 &&
    context.triggerRatio <= 1
      ? context.triggerRatio
      : JOY_COMPACTION_TRIGGER_RATIO;
  const thresholdTokens = Math.floor(usableWindowTokens * ratio);
  if (thresholdTokens <= 0 || currentUsedTokens < thresholdTokens) {
    return Object.freeze({
      shouldCompact: false,
      reason: 'below-threshold',
      usableWindowTokens,
      thresholdTokens,
      currentUsedTokens,
    });
  }
  return Object.freeze({
    shouldCompact: true,
    usableWindowTokens,
    thresholdTokens,
    currentUsedTokens,
    utilizationRatio: currentUsedTokens / usableWindowTokens,
  });
}

export interface OpenToolChainAnalysis {
  /** Call IDs emitted by an assistant turn without a matching completed tool result. */
  readonly unresolvedCallIds: ReadonlySet<string>;
  /** Earliest message index belonging to any unresolved call/result chain, or `messages.length` if all chains are closed. */
  readonly earliestUnresolvedIndex: number;
  /** True if every emitted tool call has a matching tool result. */
  readonly allChainsClosed: boolean;
}

/**
 * Inspects message history to identify any unresolved assistant->tool call/result
 * chains. Compaction must never cross `earliestUnresolvedIndex` and must never
 * fabricate interrupted tool results.
 */
export function analyzeOpenToolCallChains(
  messages: readonly JoyContextMessage[],
): OpenToolChainAnalysis {
  const pendingOriginIndex = new Map<string, number>();
  let earliestOrphanToolIndex = messages.length;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role === 'assistant' && msg.toolCallIds && msg.toolCallIds.length > 0) {
      for (const callId of msg.toolCallIds) {
        if (callId.trim().length > 0 && !pendingOriginIndex.has(callId)) {
          pendingOriginIndex.set(callId, i);
        }
      }
    } else if (msg.role === 'tool' && typeof msg.toolCallId === 'string') {
      if (pendingOriginIndex.has(msg.toolCallId)) {
        pendingOriginIndex.delete(msg.toolCallId);
      } else {
        earliestOrphanToolIndex = Math.min(earliestOrphanToolIndex, i);
      }
    }
  }

  let earliestUnresolvedIndex = earliestOrphanToolIndex;
  for (const idx of pendingOriginIndex.values()) {
    earliestUnresolvedIndex = Math.min(earliestUnresolvedIndex, idx);
  }
  const unresolvedCallIds = new Set<string>(pendingOriginIndex.keys());
  return Object.freeze({
    unresolvedCallIds,
    earliestUnresolvedIndex,
    allChainsClosed: unresolvedCallIds.size === 0 && earliestOrphanToolIndex === messages.length,
  });
}

/**
 * Computes closed atomic segments from `[start, limit)` so compaction never
 * splits a closed assistant tool-call message from its paired tool results.
 */
function findSafeClosedBoundary(
  messages: readonly JoyContextMessage[],
  startIndex: number,
  candidateEnd: number,
): number {
  let boundary = Math.max(startIndex, Math.min(candidateEnd, messages.length));
  // Walk backwards if boundary cuts through a closed assistant->tool group.
  while (boundary > startIndex) {
    const openBeforeBoundary = analyzeOpenToolCallChains(messages.slice(startIndex, boundary));
    if (openBeforeBoundary.allChainsClosed) {
      return boundary;
    }
    boundary = Math.max(startIndex, startIndex + openBeforeBoundary.earliestUnresolvedIndex);
    if (boundary === startIndex) break;
  }
  return boundary;
}

export function normalizePreservedAuthority(
  authority: Partial<JoyPreservedAuthority> | undefined,
): JoyPreservedAuthority {
  const dedupeStrings = (values: readonly string[] | undefined): readonly string[] => {
    if (!values) return Object.freeze([]);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of values) {
      const trimmed = raw.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return Object.freeze(out);
  };

  const approvalsById = new Map<string, JoyPreservedApproval>();
  for (const approval of authority?.unresolvedApprovals ?? []) {
    if (
      approval.status === 'pending' &&
      approval.approvalId.trim().length > 0 &&
      approval.callId.trim().length > 0
    ) {
      approvalsById.set(
        approval.approvalId,
        Object.freeze({
          approvalId: approval.approvalId.trim(),
          callId: approval.callId.trim(),
          status: 'pending' as const,
          ...(approval.changeSetId === undefined ? {} : { changeSetId: approval.changeSetId }),
          ...(approval.expiresAtMs === undefined ? {} : { expiresAtMs: approval.expiresAtMs }),
        }),
      );
    }
  }

  const receiptsById = new Map<string, JoyPreservedReceiptReference>();
  for (const receipt of authority?.receiptReferences ?? []) {
    if (receipt.receiptId.trim().length > 0) {
      receiptsById.set(
        receipt.receiptId,
        Object.freeze({
          receiptId: receipt.receiptId.trim(),
          operationCount: Math.max(0, Math.floor(receipt.operationCount)),
          changes: Object.freeze([...new Set(receipt.changes)]),
          ...(receipt.baseRevision === undefined ? {} : { baseRevision: receipt.baseRevision }),
        }),
      );
    }
  }

  return Object.freeze({
    constraints: dedupeStrings(authority?.constraints),
    activeEntities: dedupeStrings(authority?.activeEntities),
    unresolvedApprovals: Object.freeze([...approvalsById.values()]),
    receiptReferences: Object.freeze([...receiptsById.values()]),
  });
}

/**
 * Extracts unresolved approvals and committed receipt references directly from
 * a verified `JoyCodePublicSession` so compaction and continuation-expiry
 * recovery never drop public authority.
 */
export function extractPreservedAuthorityFromPublicSession(
  session: JoyCodePublicSession,
  extra?: {
    readonly constraints?: readonly string[] | undefined;
    readonly activeEntities?: readonly string[] | undefined;
  },
): JoyPreservedAuthority {
  const approvalStates = new Map<string, { readonly callId: string; readonly status: string }>();
  const receiptReferences: JoyPreservedReceiptReference[] = [];
  const activeEntities = new Set<string>(extra?.activeEntities ?? []);

  for (const msg of session.messages) {
    for (const part of msg.parts) {
      if (part.kind === 'approval') {
        approvalStates.set(part.approvalId, {
          callId: part.callId,
          status: part.status,
        });
      } else if (part.kind === 'receipt') {
        receiptReferences.push({
          receiptId: part.receiptId,
          operationCount: part.operationCount,
          changes: [...part.changes],
        });
      } else if (part.kind === 'media-reference') {
        activeEntities.add(`${part.mediaKind}:${part.referenceId}`);
      }
    }
  }

  const unresolvedApprovals: JoyPreservedApproval[] = [];
  for (const [approvalId, info] of approvalStates.entries()) {
    if (info.status === 'pending') {
      unresolvedApprovals.push({
        approvalId,
        callId: info.callId,
        status: 'pending',
      });
    }
  }

  return normalizePreservedAuthority({
    constraints: extra?.constraints ?? [],
    activeEntities: [...activeEntities],
    unresolvedApprovals,
    receiptReferences,
  });
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (byteLength(text) <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && byteLength(text.slice(0, end)) > maxBytes) {
    end = Math.floor(end * 0.9);
  }
  return text.slice(0, Math.max(0, end));
}

function buildDeterministicPublicSummary(
  closedMessages: readonly JoyContextMessage[],
  authority: JoyPreservedAuthority,
  maxBytes: number,
  extraDigest?: string,
): string {
  const lines: string[] = [
    `[JOY Public Compaction v${JOY_COMPACTION_VERSION}]`,
    `Compacted closed messages: ${closedMessages.length}`,
  ];
  if (authority.constraints.length > 0) {
    lines.push(`Constraints: ${authority.constraints.join(' | ')}`);
  }
  if (authority.activeEntities.length > 0) {
    lines.push(`Active entities: ${authority.activeEntities.join(', ')}`);
  }
  if (authority.unresolvedApprovals.length > 0) {
    lines.push(
      `Pending approvals (requires explicit user decision, never auto-approved): ${authority.unresolvedApprovals
        .map(
          (a) =>
            `${a.approvalId}(call=${a.callId}${a.changeSetId ? `,changeSet=${a.changeSetId}` : ''})`,
        )
        .join(', ')}`,
    );
  }
  if (authority.receiptReferences.length > 0) {
    lines.push(
      `Committed receipts: ${authority.receiptReferences
        .map((r) => `${r.receiptId}(ops=${r.operationCount},changes=${r.changes.join('+')})`)
        .join(', ')}`,
    );
  }
  const authorityHeader = lines.join('\n');
  const remainingBytes = Math.max(0, maxBytes - byteLength(authorityHeader) - 64);
  if (remainingBytes > 32) {
    const digest =
      extraDigest !== undefined && extraDigest.trim().length > 0
        ? extraDigest.trim()
        : closedMessages
            .map(
              (m) => `${m.role}[${m.id}]: ${m.content.replace(/\s+/g, ' ').trim().slice(0, 160)}`,
            )
            .join('\n');
    if (digest.length > 0) {
      return `${authorityHeader}\nClosed context digest:\n${truncateUtf8(digest, remainingBytes)}`;
    }
  }
  return truncateUtf8(authorityHeader, maxBytes);
}

export interface CompactClosedContextInput {
  /** Immutable input message history; accepted provider history is never mutated in place. */
  readonly messages: readonly JoyContextMessage[];
  /** Authoritative constraints, active entities, unresolved approvals, and committed receipt refs. */
  readonly authority?: Partial<JoyPreservedAuthority> | undefined;
  /** Context window and token accounting for the 75% threshold check. */
  readonly budgetContext: JoyCompactionBudgetContext;
  /** Optional shared budget ledger; compaction charges `compactions`, `bytes`, and `usage`. */
  readonly ledger?: JoyAgentBudgetLedger | undefined;
  /** Number of trailing closed messages to retain verbatim (default 2). */
  readonly preserveRecentClosedMessages?: number | undefined;
  /** Hard UTF-8 byte cap for the public compaction summary message (default 16 KiB). */
  readonly maxSummaryBytes?: number | undefined;
  /** Optional deterministic or model-backed summarizer; receives ONLY closed public messages. */
  readonly summarize?: (
    closedMessages: readonly JoyContextMessage[],
    authority: JoyPreservedAuthority,
  ) =>
    | Promise<{ readonly text: string; readonly usage?: JoyAgentBudgetUsageInput | undefined }>
    | { readonly text: string; readonly usage?: JoyAgentBudgetUsageInput | undefined };
  /** Stable identifier for the emitted compaction summary message. */
  readonly summaryMessageId?: string | undefined;
}

export type CompactClosedContextResult =
  | {
      readonly compacted: false;
      readonly reason:
        | 'unknown-context-capacity'
        | 'insufficient-usable-window'
        | 'below-threshold'
        | 'unresolved-call-chain'
        | 'nothing-compactable';
      readonly threshold: JoyCompactionThresholdVerdict;
      readonly messages: readonly JoyContextMessage[];
      readonly preservedAuthority: JoyPreservedAuthority;
      readonly unresolvedCallIds: readonly string[];
      readonly compactedMessageCount: 0;
      readonly fabricatedToolResults: 0;
    }
  | {
      readonly compacted: true;
      readonly threshold: Extract<JoyCompactionThresholdVerdict, { readonly shouldCompact: true }>;
      /** New compacted public message projection; original provider history remains untouched. */
      readonly messages: readonly JoyContextMessage[];
      readonly summaryMessage: JoyContextMessage;
      readonly preservedAuthority: JoyPreservedAuthority;
      readonly unresolvedCallIds: readonly string[];
      readonly compactedMessageIds: readonly string[];
      readonly compactedMessageCount: number;
      readonly summaryBytes: number;
      readonly fabricatedToolResults: 0;
    };

/**
 * Compacts ONLY closed context chains at >=75% of known context after reserving
 * response space, without rewriting accepted provider history, without compacting
 * unresolved call/result chains, without fabricating interrupted tool results,
 * and while preserving constraints, active entities, unresolved approvals, and
 * committed receipt references. Consumes declared ledger budgets.
 */
export async function compactClosedContextChains(
  input: CompactClosedContextInput,
): Promise<CompactClosedContextResult> {
  const preservedAuthority = normalizePreservedAuthority(input.authority);
  const threshold = evaluateCompactionThreshold(input.budgetContext);
  const openChains = analyzeOpenToolCallChains(input.messages);
  const unresolvedCallIds = Object.freeze([...openChains.unresolvedCallIds]);

  if (!threshold.shouldCompact) {
    return Object.freeze({
      compacted: false,
      reason: threshold.reason,
      threshold,
      messages: input.messages,
      preservedAuthority,
      unresolvedCallIds,
      compactedMessageCount: 0,
      fabricatedToolResults: 0,
    });
  }

  // Keep leading pinned messages and leading non-compaction system prompts intact.
  // Prior compaction summaries explicitly set `pinned: false` so subsequent compactions
  // fold them cleanly instead of stacking duplicate summary messages.
  let prefixEnd = 0;
  while (
    prefixEnd < input.messages.length &&
    (input.messages[prefixEnd]!.pinned === true ||
      (input.messages[prefixEnd]!.role === 'system' && input.messages[prefixEnd]!.pinned !== false))
  ) {
    prefixEnd += 1;
  }

  // Never compact any message belonging to an unresolved call/result chain OR
  // referencing a pending approval callId.
  const pendingApprovalCallIds = new Set(
    preservedAuthority.unresolvedApprovals.map((a) => a.callId),
  );
  let earliestProtectedIndex = openChains.earliestUnresolvedIndex;
  for (let i = prefixEnd; i < earliestProtectedIndex; i += 1) {
    const msg = input.messages[i]!;
    const touchesPendingApproval =
      (msg.toolCallId !== undefined && pendingApprovalCallIds.has(msg.toolCallId)) ||
      (msg.toolCallIds?.some((id) => pendingApprovalCallIds.has(id)) ?? false);
    if (touchesPendingApproval) {
      earliestProtectedIndex = i;
      break;
    }
  }

  const preserveTail = Math.max(
    0,
    Math.floor(input.preserveRecentClosedMessages ?? DEFAULT_PRESERVE_RECENT_CLOSED_MESSAGES),
  );
  const tailBoundary = Math.max(prefixEnd, input.messages.length - preserveTail);
  const rawCompactEnd = Math.min(earliestProtectedIndex, tailBoundary);
  const safeCompactEnd = findSafeClosedBoundary(input.messages, prefixEnd, rawCompactEnd);

  if (safeCompactEnd <= prefixEnd) {
    const reason =
      !openChains.allChainsClosed || earliestProtectedIndex <= prefixEnd
        ? 'unresolved-call-chain'
        : 'nothing-compactable';
    return Object.freeze({
      compacted: false,
      reason,
      threshold,
      messages: input.messages,
      preservedAuthority,
      unresolvedCallIds,
      compactedMessageCount: 0,
      fabricatedToolResults: 0,
    });
  }

  const closedSlice = input.messages.slice(prefixEnd, safeCompactEnd);
  const maxSummaryBytes = Math.max(
    512,
    Math.floor(input.maxSummaryBytes ?? DEFAULT_COMPACTION_MAX_SUMMARY_BYTES),
  );

  // Fail closed on timer/compaction budget BEFORE invoking any summarizer callback.
  if (input.ledger !== undefined) {
    input.ledger.checkTimers();
    if (input.ledger.snapshot().compactions >= input.ledger.policy.maxCompactions) {
      throw new JoyAgentPolicyError('JOY_AGENT_BUDGET_EXHAUSTED', 'max-compactions-exceeded');
    }
  }

  let customDigest: string | undefined;
  let summarizerUsage: JoyAgentBudgetUsageInput | undefined;
  if (input.summarize !== undefined) {
    const summaryResult = await input.summarize(closedSlice, preservedAuthority);
    customDigest = summaryResult.text;
    summarizerUsage = summaryResult.usage;
  }

  const summaryText = buildDeterministicPublicSummary(
    closedSlice,
    preservedAuthority,
    maxSummaryBytes,
    customDigest,
  );
  const summaryBytes = byteLength(summaryText);

  // Charge declared ledger budgets BEFORE publishing the compacted projection.
  if (input.ledger !== undefined) {
    input.ledger.recordCompaction({
      bytes: summaryBytes,
      ...(summarizerUsage === undefined ? {} : { usage: summarizerUsage }),
    });
  }

  const summaryMessage: JoyContextMessage = Object.freeze({
    id: input.summaryMessageId ?? `joy-compaction-v${JOY_COMPACTION_VERSION}-${safeCompactEnd}`,
    role: 'system',
    content: summaryText,
    estimatedTokens: Math.ceil(summaryBytes / 4),
    pinned: false,
  });

  const nextMessages = Object.freeze([
    ...input.messages.slice(0, prefixEnd),
    summaryMessage,
    ...input.messages.slice(safeCompactEnd),
  ]);

  return Object.freeze({
    compacted: true,
    threshold,
    messages: nextMessages,
    summaryMessage,
    preservedAuthority,
    unresolvedCallIds,
    compactedMessageIds: Object.freeze(closedSlice.map((m) => m.id)),
    compactedMessageCount: closedSlice.length,
    summaryBytes,
    fabricatedToolResults: 0,
  });
}

export interface ContinuationExpiryRecoveryInput {
  readonly reason: 'expired' | 'evicted' | 'account-changed' | 'restarted';
  readonly session: JoyCodePublicSession;
  readonly constraints?: readonly string[] | undefined;
  readonly activeEntities?: readonly string[] | undefined;
  readonly interruptedCallIds?: readonly string[] | undefined;
  readonly ledger?: JoyAgentBudgetLedger | undefined;
  readonly maxSummaryBytes?: number | undefined;
}

export interface ContinuationExpiryRecoveryResult {
  readonly recovered: true;
  readonly reason: ContinuationExpiryRecoveryInput['reason'];
  readonly cleanContinuationRequired: true;
  readonly sideEffectsReplayed: 0;
  readonly fabricatedToolResults: 0;
  readonly preservedAuthority: JoyPreservedAuthority;
  readonly interruptedCallIds: readonly string[];
  readonly recoveryMessage: JoyContextMessage;
}

/**
 * Recovers cleanly after provider private continuation expiry, eviction,
 * restart, or credential/account rotation by building a verified public
 * continuation checkpoint that preserves constraints, active entities,
 * pending approvals (for explicit revalidation), and committed receipts
 * without replaying side effects or fabricating interrupted tool results.
 */
export function recoverFromExpiredContinuation(
  input: ContinuationExpiryRecoveryInput,
): ContinuationExpiryRecoveryResult {
  const preservedAuthority = extractPreservedAuthorityFromPublicSession(input.session, {
    constraints: input.constraints,
    activeEntities: input.activeEntities,
  });
  const interruptedCallIds = Object.freeze([
    ...new Set((input.interruptedCallIds ?? []).map((id) => id.trim()).filter(Boolean)),
  ]);
  const maxSummaryBytes = Math.max(
    512,
    Math.floor(input.maxSummaryBytes ?? DEFAULT_COMPACTION_MAX_SUMMARY_BYTES),
  );
  const extraLines: string[] = [
    `Recovery trigger: ${input.reason}`,
    'Continuation reset: start a fresh provider turn from verified public state; do not replay previously committed edits.',
  ];
  if (interruptedCallIds.length > 0) {
    extraLines.push(
      `Interrupted tool calls (no fabricated results; re-inspect before acting): ${interruptedCallIds.join(', ')}`,
    );
  }
  const content = buildDeterministicPublicSummary(
    [],
    preservedAuthority,
    maxSummaryBytes,
    extraLines.join('\n'),
  );
  const bytes = byteLength(content);
  if (input.ledger !== undefined) {
    try {
      input.ledger.recordCompaction({ bytes });
    } catch (error) {
      if (error instanceof JoyAgentPolicyError) throw error;
      throw error;
    }
  }
  const recoveryMessage: JoyContextMessage = Object.freeze({
    id: `joy-continuation-recovery-${input.reason}`,
    role: 'system',
    content,
    estimatedTokens: Math.ceil(bytes / 4),
    pinned: false,
  });
  return Object.freeze({
    recovered: true,
    reason: input.reason,
    cleanContinuationRequired: true,
    sideEffectsReplayed: 0,
    fabricatedToolResults: 0,
    preservedAuthority,
    interruptedCallIds,
    recoveryMessage,
  });
}
