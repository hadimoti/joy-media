import {
  readJoyCodePublicHistory,
  type JoyCodePublicHistory,
} from '@joy-media/joy-agent-engine/parts';

/** Browser-safe strict shape validation for the v3 Joy Code session contract. */
export const JOY_CODE_SESSION_CONTRACT_VERSION = 3 as const;
export const JOY_CODE_SESSION_VALIDATION_MAX_BYTES = 2 * 1024 * 1024;
export const JOY_CODE_SESSION_VALIDATION_MAX_SESSIONS = 20;
export const JOY_CODE_SESSION_VALIDATION_MAX_EVENTS = 200;
export const JOY_CODE_SESSION_VALIDATION_MAX_MESSAGES = 120;
export const JOY_CODE_SESSION_VALIDATION_MAX_BODY_CHARS = 64_000;
export const JOY_CODE_SESSION_RECEIPT_LIMIT = 256 as const;
const MAX_MESSAGES = JOY_CODE_SESSION_VALIDATION_MAX_MESSAGES;
const UTF8_ENCODER = new TextEncoder();

export interface JoyCodeSessionReceiptCapacity {
  readonly used: number;
  readonly limit: number;
  readonly remaining: number;
}

export function isJoyCodeSessionReceiptCapacity(
  value: unknown,
): value is JoyCodeSessionReceiptCapacity {
  if (!isRecord(value) || !hasExactKeys(value, ['used', 'limit', 'remaining'])) return false;
  const { used, limit, remaining } = value;
  return (
    typeof used === 'number' &&
    typeof limit === 'number' &&
    typeof remaining === 'number' &&
    Number.isSafeInteger(used) &&
    Number.isSafeInteger(limit) &&
    Number.isSafeInteger(remaining) &&
    limit === JOY_CODE_SESSION_RECEIPT_LIMIT &&
    used >= 0 &&
    remaining === Math.max(0, limit - used)
  );
}

export type JoyCodeSessionEventKind =
  | 'session.created'
  | 'session.activated'
  | 'session.renamed'
  | 'session.archived'
  | 'session.restored'
  | 'plan.approved'
  | 'plan.applied'
  | 'run.failed'
  | 'run.cancelled'
  | 'migration.completed';

export type JoyCodeSessionSummaryCode =
  | 'session-lifecycle'
  | 'text-edit'
  | 'timeline-edit'
  | 'audio-edit'
  | 'asset-reference'
  | 'quality-review'
  | 'workflow-run'
  | 'migration';

export interface JoyCodeSessionArtifactReference {
  readonly id: string;
  readonly kind: 'creative' | 'look' | 'render' | 'media';
}

export interface JoyCodeSessionEvent {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly sequence: number;
  readonly revision: number;
  readonly at: string;
  readonly kind: JoyCodeSessionEventKind;
  readonly summaryCode: JoyCodeSessionSummaryCode;
  readonly runId?: string;
  readonly baseRevision?: string;
  readonly resultRevision?: string;
  readonly operationCount?: number;
  readonly artifactRefs?: readonly JoyCodeSessionArtifactReference[];
}

export type JoyCodeSessionJobState =
  | 'queued'
  | 'running'
  | 'downloading'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'abandoned-locally'
  | 'timed-out';

export interface JoyCodeSessionExportReceipt {
  readonly exportId: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly createdAtMs?: number;
}

export type JoyCodeSessionConversationPart =
  | {
      readonly kind: 'edit-receipt';
      readonly version: 1;
      readonly changes: readonly (
        'timeline' | 'text' | 'caption' | 'transition' | 'motion' | 'scene'
      )[];
    }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'image' | 'video'; readonly jobId: string; readonly label?: string }
  | {
      readonly kind: 'job';
      readonly jobId: string;
      readonly mediaKind: 'image' | 'video';
      readonly state: JoyCodeSessionJobState;
      readonly startedAt: string;
      readonly endedAt?: string;
      readonly reason?: string;
    }
  | {
      readonly kind: 'acp-activity';
      readonly version: 1;
      readonly outcome?: 'completed' | 'failed' | 'cancelled';
      readonly toolCount: number;
      readonly tools: readonly {
        readonly label: string;
        readonly status: 'completed' | 'failed';
      }[];
      readonly reasoning?: string;
      readonly exports?: readonly JoyCodeSessionExportReceipt[];
    };

export interface JoyCodeSessionMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly body: string;
  readonly createdAt: string;
  readonly failureKey?: string;
  readonly parts?: readonly JoyCodeSessionConversationPart[];
}

export type JoyCodeSessionEntityKind =
  | 'timeline-composition'
  | 'timeline-track'
  | 'timeline-video-clip'
  | 'timeline-composition-clip'
  | 'visual-composition'
  | 'visual-track'
  | 'visual-video-clip'
  | 'visual-composition-clip'
  | 'visual-caption-clip'
  | 'visual-text'
  | 'visual-image'
  | 'visual-shape'
  | 'visual-null'
  | 'visual-camera'
  | 'visual-html-scene'
  | 'asset-video'
  | 'asset-audio'
  | 'asset-image'
  | 'asset-lut'
  | 'asset-other'
  | 'caption-document'
  | 'marker'
  | 'chapter-marker'
  | 'transition'
  | 'property-animation'
  | 'audio-clip'
  | 'audio-bus'
  | 'audio-effect';

export interface JoyCodeSessionEntityReference {
  readonly version: 1;
  readonly projectId: string;
  readonly executionId: string;
  readonly resultRevision: string;
  readonly entityId: string;
  readonly entityKind: JoyCodeSessionEntityKind;
  readonly label: string;
}

export interface JoyCodeSessionConversation {
  readonly version: 1;
  readonly id: string;
  readonly status: 'draft' | 'planning' | 'completed' | 'failed';
  readonly messages: readonly JoyCodeSessionMessage[];
  readonly updatedAt: string;
  readonly recentEntityReferences?: readonly JoyCodeSessionEntityReference[];
}

export interface JoyCodeProjectSession {
  readonly id: string;
  readonly legacyThreadId?: string;
  readonly title?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt?: string;
  /** Unsent, user-authored composer text; bounded and stored only with this session. */
  readonly draft?: string;
  readonly conversation: JoyCodeSessionConversation;
  /** Public Worker answers and admitted host attempt transitions in the same CAS row. */
  readonly publicHistory?: JoyCodePublicHistory;
}

export interface JoyCodeProjectSessionContract {
  readonly schemaVersion: typeof JOY_CODE_SESSION_CONTRACT_VERSION;
  readonly projectId: string;
  readonly revision: number;
  readonly activeSessionId: string;
  readonly sessions: readonly JoyCodeProjectSession[];
  readonly events: readonly JoyCodeSessionEvent[];
}

export type JoyCodeSessionValidationResult =
  | { readonly valid: true; readonly record: JoyCodeProjectSessionContract }
  | {
      readonly valid: false;
      readonly code: 'invalid-record' | 'project-mismatch' | 'session-missing';
    };

const EVENT_KINDS: readonly JoyCodeSessionEventKind[] = [
  'session.created',
  'session.activated',
  'session.renamed',
  'session.archived',
  'session.restored',
  'plan.approved',
  'plan.applied',
  'run.failed',
  'run.cancelled',
  'migration.completed',
];

const SUMMARY_CODES: readonly JoyCodeSessionSummaryCode[] = [
  'session-lifecycle',
  'text-edit',
  'timeline-edit',
  'audio-edit',
  'asset-reference',
  'quality-review',
  'workflow-run',
  'migration',
];

const JOB_STATES: readonly JoyCodeSessionJobState[] = [
  'queued',
  'running',
  'downloading',
  'completed',
  'failed',
  'cancelled',
  'abandoned-locally',
  'timed-out',
];

const ARTIFACT_KINDS: readonly JoyCodeSessionArtifactReference['kind'][] = [
  'creative',
  'look',
  'render',
  'media',
];

const ENTITY_LABELS: Readonly<Record<string, string>> = {
  'timeline-composition': 'Timeline composition',
  'timeline-track': 'Timeline track',
  'timeline-video-clip': 'Timeline video clip',
  'timeline-composition-clip': 'Timeline composition clip',
  'visual-composition': 'Visual composition',
  'visual-track': 'Visual track',
  'visual-video-clip': 'Visual video clip',
  'visual-composition-clip': 'Visual composition clip',
  'visual-caption-clip': 'Caption clip',
  'visual-text': 'Text layer',
  'visual-image': 'Image layer',
  'visual-shape': 'Shape layer',
  'visual-null': 'Null layer',
  'visual-camera': 'Camera layer',
  'visual-html-scene': 'Scene layer',
  'asset-video': 'Video asset',
  'asset-audio': 'Audio asset',
  'asset-image': 'Image asset',
  'asset-lut': 'LUT asset',
  'asset-other': 'Other asset',
  'caption-document': 'Caption document',
  marker: 'Marker',
  'chapter-marker': 'Chapter marker',
  transition: 'Transition',
  'property-animation': 'Property animation',
  'audio-clip': 'Audio clip',
  'audio-bus': 'Audio bus',
  'audio-effect': 'Audio effect',
};

export function validateJoyCodeProjectSessionRecord(
  value: unknown,
  expectedProjectId: string,
  expectedSessionId: string,
): JoyCodeSessionValidationResult {
  if (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    value.projectId !== expectedProjectId
  )
    return { valid: false, code: 'project-mismatch' };
  if (!isJoyCodeProjectSessionContract(value, expectedProjectId))
    return { valid: false, code: 'invalid-record' };
  if (!value.sessions.some((session) => session.id === expectedSessionId))
    return { valid: false, code: 'session-missing' };
  return { valid: true, record: value };
}

export function isJoyCodeProjectSessionContract(
  value: unknown,
  expectedProjectId?: string,
): value is JoyCodeProjectSessionContract {
  if (!isRecord(value)) return false;
  if (
    !hasExactKeys(value, [
      'schemaVersion',
      'projectId',
      'revision',
      'activeSessionId',
      'sessions',
      'events',
    ]) ||
    value.schemaVersion !== JOY_CODE_SESSION_CONTRACT_VERSION ||
    !isBoundedProjectId(value.projectId) ||
    (expectedProjectId !== undefined && value.projectId !== expectedProjectId) ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 0 ||
    !isBoundedId(value.activeSessionId) ||
    !Array.isArray(value.sessions) ||
    value.sessions.length === 0 ||
    value.sessions.length > JOY_CODE_SESSION_VALIDATION_MAX_SESSIONS ||
    !Array.isArray(value.events) ||
    value.events.length > JOY_CODE_SESSION_VALIDATION_MAX_EVENTS
  )
    return false;

  const sessions = value.sessions;
  if (!sessions.every((session) => isJoyCodeProjectSession(session, value.projectId as string)))
    return false;
  const sessionIds = new Set(sessions.map((session) => (session as JoyCodeProjectSession).id));
  if (sessionIds.size !== sessions.length || !sessionIds.has(value.activeSessionId)) return false;
  if (!value.events.every((event) => isJoyCodeSessionEvent(event, value.projectId as string)))
    return false;
  const events = value.events as JoyCodeSessionEvent[];
  if (
    new Set(events.map((event) => event.id)).size !== events.length ||
    events.some(
      (event, index) =>
        !sessionIds.has(event.sessionId) ||
        (index > 0 &&
          (event.sequence !== events[index - 1]!.sequence + 1 ||
            event.revision <= events[index - 1]!.revision)),
    ) ||
    (events.length > 0 && events[events.length - 1]!.revision > (value.revision as number))
  )
    return false;
  const serialized = JSON.stringify(value);
  return (
    serialized.length * 2 <= JOY_CODE_SESSION_VALIDATION_MAX_BYTES &&
    UTF8_ENCODER.encode(serialized).byteLength <= JOY_CODE_SESSION_VALIDATION_MAX_BYTES
  );
}

export function isJoyCodeSessionEvent(
  value: unknown,
  expectedProjectId?: string,
): value is JoyCodeSessionEvent {
  if (!isRecord(value)) return false;
  if (
    !hasOnlyKeys(value, [
      'schemaVersion',
      'id',
      'projectId',
      'sessionId',
      'sequence',
      'revision',
      'at',
      'kind',
      'summaryCode',
      'runId',
      'baseRevision',
      'resultRevision',
      'operationCount',
      'artifactRefs',
    ]) ||
    value.schemaVersion !== 1 ||
    !isSafeId(value.id) ||
    !isBoundedProjectId(value.projectId) ||
    (expectedProjectId !== undefined && value.projectId !== expectedProjectId) ||
    !isBoundedId(value.sessionId) ||
    !Number.isSafeInteger(value.sequence) ||
    (value.sequence as number) < 1 ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 1 ||
    !isTimestamp(value.at) ||
    !EVENT_KINDS.includes(value.kind as JoyCodeSessionEventKind) ||
    !SUMMARY_CODES.includes(value.summaryCode as JoyCodeSessionSummaryCode) ||
    (value.runId !== undefined && !isSafeId(value.runId)) ||
    (value.baseRevision !== undefined && !isSafeRevision(value.baseRevision)) ||
    (value.resultRevision !== undefined && !isSafeRevision(value.resultRevision)) ||
    (value.operationCount !== undefined &&
      (!Number.isSafeInteger(value.operationCount) ||
        (value.operationCount as number) < 0 ||
        (value.operationCount as number) > 24))
  )
    return false;
  if (
    value.kind === 'plan.approved' &&
    (value.runId === undefined ||
      value.baseRevision === undefined ||
      value.operationCount === undefined)
  )
    return false;
  if (
    value.kind === 'plan.applied' &&
    (value.runId === undefined ||
      value.baseRevision === undefined ||
      value.resultRevision === undefined ||
      value.operationCount === undefined)
  )
    return false;
  if (value.artifactRefs !== undefined) {
    if (
      !Array.isArray(value.artifactRefs) ||
      value.artifactRefs.length > 20 ||
      !value.artifactRefs.every(
        (reference) =>
          isRecord(reference) &&
          hasExactKeys(reference, ['id', 'kind']) &&
          isSafeId(reference.id) &&
          ARTIFACT_KINDS.includes(reference.kind as JoyCodeSessionArtifactReference['kind']),
      )
    )
      return false;
  }
  return true;
}

function isJoyCodeProjectSession(
  value: unknown,
  expectedProjectId: string,
): value is JoyCodeProjectSession {
  if (!isRecord(value)) return false;
  if (
    !hasOnlyKeys(value, [
      'id',
      'legacyThreadId',
      'title',
      'createdAt',
      'updatedAt',
      'archivedAt',
      'draft',
      'conversation',
      'publicHistory',
    ]) ||
    !isBoundedId(value.id) ||
    (value.legacyThreadId !== undefined && !isBoundedId(value.legacyThreadId)) ||
    (value.title !== undefined && (typeof value.title !== 'string' || value.title.length > 120)) ||
    !isTimestamp(value.createdAt) ||
    !isTimestamp(value.updatedAt) ||
    (value.archivedAt !== undefined && !isTimestamp(value.archivedAt)) ||
    (value.draft !== undefined &&
      (typeof value.draft !== 'string' ||
        value.draft.length > JOY_CODE_SESSION_VALIDATION_MAX_BODY_CHARS)) ||
    !isJoyCodeSessionConversation(value.conversation, expectedProjectId)
  )
    return false;
  return (
    value.conversation.id === value.id &&
    (value.publicHistory === undefined ||
      readJoyCodePublicHistory(value.publicHistory, expectedProjectId, value.id) !== undefined)
  );
}

function isJoyCodeSessionConversation(
  value: unknown,
  expectedProjectId: string,
): value is JoyCodeSessionConversation {
  if (!isRecord(value)) return false;
  return (
    hasOnlyKeys(value, [
      'version',
      'id',
      'status',
      'messages',
      'updatedAt',
      'recentEntityReferences',
    ]) &&
    value.version === 1 &&
    isBoundedId(value.id) &&
    ['draft', 'planning', 'completed', 'failed'].includes(String(value.status)) &&
    isTimestamp(value.updatedAt) &&
    Array.isArray(value.messages) &&
    value.messages.length <= MAX_MESSAGES &&
    value.messages.every(isJoyCodeSessionMessage) &&
    (value.recentEntityReferences === undefined ||
      (Array.isArray(value.recentEntityReferences) &&
        value.recentEntityReferences.length <= 24 &&
        value.recentEntityReferences.every((reference) =>
          isJoyCodeSessionEntityReference(reference, expectedProjectId),
        )))
  );
}

/** Retain the newest valid legacy rows in display order for read-only projection. */
export function recoverJoyCodeSessionMessages(
  messages: readonly unknown[],
): readonly JoyCodeSessionMessage[] {
  const recovered: JoyCodeSessionMessage[] = [];
  const seen = new Set<string>();
  for (let index = messages.length - 1; index >= 0 && recovered.length < MAX_MESSAGES; index--) {
    const message = messages[index];
    if (!isJoyCodeSessionMessage(message) || seen.has(message.id)) continue;
    seen.add(message.id);
    recovered.push(message);
  }
  return recovered.reverse();
}

function isJoyCodeSessionMessage(value: unknown): value is JoyCodeSessionMessage {
  if (!isRecord(value)) return false;
  return (
    hasOnlyKeys(value, ['id', 'role', 'body', 'createdAt', 'failureKey', 'parts']) &&
    isBoundedId(value.id) &&
    (value.role === 'user' || value.role === 'assistant') &&
    typeof value.body === 'string' &&
    value.body.length <= JOY_CODE_SESSION_VALIDATION_MAX_BODY_CHARS &&
    isTimestamp(value.createdAt) &&
    (value.failureKey === undefined ||
      (typeof value.failureKey === 'string' && value.failureKey.length <= 64)) &&
    (value.parts === undefined ||
      (Array.isArray(value.parts) &&
        value.parts.length <= 16 &&
        value.parts.every(isJoyCodeSessionConversationPart)))
  );
}

function isJoyCodeSessionConversationPart(value: unknown): value is JoyCodeSessionConversationPart {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'edit-receipt':
      return (
        hasExactKeys(value, ['kind', 'version', 'changes']) &&
        value.version === 1 &&
        Array.isArray(value.changes) &&
        value.changes.length > 0 &&
        value.changes.length <= 16 &&
        value.changes.every((kind) =>
          ['timeline', 'text', 'caption', 'transition', 'motion', 'scene'].includes(kind),
        )
      );
    case 'text':
      return (
        hasExactKeys(value, ['kind', 'text']) &&
        typeof value.text === 'string' &&
        value.text.length <= JOY_CODE_SESSION_VALIDATION_MAX_BODY_CHARS
      );
    case 'image':
    case 'video':
      return (
        hasOnlyKeys(value, ['kind', 'jobId', 'label']) &&
        isBoundedId(value.jobId) &&
        (value.label === undefined ||
          (typeof value.label === 'string' && value.label.length <= 200))
      );
    case 'job':
      return (
        hasOnlyKeys(value, [
          'kind',
          'jobId',
          'mediaKind',
          'state',
          'startedAt',
          'endedAt',
          'reason',
        ]) &&
        isBoundedId(value.jobId) &&
        (value.mediaKind === 'image' || value.mediaKind === 'video') &&
        JOB_STATES.includes(value.state as JoyCodeSessionJobState) &&
        isTimestamp(value.startedAt) &&
        (value.endedAt === undefined || isTimestamp(value.endedAt)) &&
        (value.reason === undefined ||
          (typeof value.reason === 'string' && value.reason.length <= 200))
      );
    case 'acp-activity':
      return (
        hasOnlyKeys(value, [
          'kind',
          'version',
          'outcome',
          'toolCount',
          'tools',
          'reasoning',
          'exports',
        ]) &&
        value.version === 1 &&
        (value.outcome === undefined ||
          value.outcome === 'completed' ||
          value.outcome === 'failed' ||
          value.outcome === 'cancelled') &&
        typeof value.toolCount === 'number' &&
        Number.isSafeInteger(value.toolCount) &&
        value.toolCount >= 0 &&
        value.toolCount <= 2000 &&
        Array.isArray(value.tools) &&
        value.tools.length <= 32 &&
        value.tools.every(
          (item) =>
            isRecord(item) &&
            hasExactKeys(item, ['label', 'status']) &&
            typeof item.label === 'string' &&
            item.label.length > 0 &&
            item.label.length <= 160 &&
            (item.status === 'completed' || item.status === 'failed'),
        ) &&
        (value.reasoning === undefined ||
          (typeof value.reasoning === 'string' && value.reasoning.length <= 2_000)) &&
        (value.exports === undefined ||
          (Array.isArray(value.exports) &&
            value.exports.length <= 8 &&
            value.exports.every(isJoyCodeSessionExportReceipt)))
      );
    default:
      return false;
  }
}

function isJoyCodeSessionExportReceipt(value: unknown): value is JoyCodeSessionExportReceipt {
  if (!isRecord(value)) return false;
  return (
    hasOnlyKeys(value, [
      'exportId',
      'fileName',
      'bytes',
      'durationSec',
      'width',
      'height',
      'fps',
      'createdAtMs',
    ]) &&
    isSafeId(value.exportId) &&
    typeof value.fileName === 'string' &&
    value.fileName.length > 0 &&
    value.fileName.length <= 200 &&
    !value.fileName.includes('/') &&
    !value.fileName.includes('\\') &&
    [...value.fileName].every((character) => character.charCodeAt(0) >= 32) &&
    typeof value.bytes === 'number' &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0 &&
    value.bytes <= 100 * 1024 * 1024 * 1024 &&
    typeof value.durationSec === 'number' &&
    Number.isFinite(value.durationSec) &&
    value.durationSec >= 0 &&
    value.durationSec <= 86_400 &&
    typeof value.width === 'number' &&
    Number.isSafeInteger(value.width) &&
    value.width >= 0 &&
    value.width <= 16_384 &&
    typeof value.height === 'number' &&
    Number.isSafeInteger(value.height) &&
    value.height >= 0 &&
    value.height <= 16_384 &&
    typeof value.fps === 'number' &&
    Number.isFinite(value.fps) &&
    value.fps >= 0 &&
    value.fps <= 240 &&
    (value.createdAtMs === undefined ||
      (typeof value.createdAtMs === 'number' &&
        Number.isSafeInteger(value.createdAtMs) &&
        value.createdAtMs >= 0))
  );
}

function isJoyCodeSessionEntityReference(
  value: unknown,
  expectedProjectId: string,
): value is JoyCodeSessionEntityReference {
  if (!isRecord(value)) return false;
  return (
    hasExactKeys(value, [
      'version',
      'projectId',
      'executionId',
      'resultRevision',
      'entityId',
      'entityKind',
      'label',
    ]) &&
    value.version === 1 &&
    value.projectId === expectedProjectId &&
    isSafeEntityOpaqueId(value.executionId) &&
    isSafeEntityOpaqueId(value.resultRevision) &&
    isSafeEntityOpaqueId(value.entityId) &&
    typeof value.entityKind === 'string' &&
    ENTITY_LABELS[value.entityKind] !== undefined &&
    value.label === ENTITY_LABELS[value.entityKind]
  );
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

function isBoundedId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    [...value].every((character) => character.charCodeAt(0) >= 32)
  );
}

function isSafeEntityOpaqueId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._:=-]{0,127}$/.test(value) &&
    !/(?:bearer\s+|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|https?:\/\/|ftp:\/\/|blob:|data:|file:|opfs:|(?:[A-Za-z]:[\\/]|\\\\)[^\s]+|\/(?:Users|home|opt|tmp|var|etc)\/|(?:api[_-]?key|authorization|secret|token|password|credential|private[_-]?key)\s*[:=]?)/i.test(
      value,
    )
  );
}

function isSafeRevision(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.includes('/') &&
    !value.includes('\\') &&
    [...value].every((character) => character.charCodeAt(0) >= 32)
  );
}

function isBoundedProjectId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
