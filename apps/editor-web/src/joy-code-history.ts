export type JoyCodeMessageRole = 'user' | 'assistant';
export type JoyCodeThreadStatus = 'draft' | 'planning' | 'completed' | 'failed';

/** The state of a generation job, as the main process names it (apps/desktop generation-job-store). */
export type JoyCodeJobState =
  | 'queued'
  | 'running'
  | 'downloading'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'abandoned-locally'
  | 'timed-out';

export const JOY_CODE_JOB_STATES: readonly JoyCodeJobState[] = [
  'queued',
  'running',
  'downloading',
  'completed',
  'failed',
  'cancelled',
  'abandoned-locally',
  'timed-out',
];

export interface JoyCodeExportReceipt {
  readonly exportId: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly createdAtMs?: number;
}

/**
 * One piece of a message. Media is named by job id only: the bytes are read
 * from the main process when shown, never by file path, and nothing here
 * carries a path, link or key.
 */
export type JoyCodeMessagePart =
  | {
      readonly kind: 'edit-receipt';
      readonly version: 1;
      readonly changes: readonly (
        'timeline' | 'text' | 'caption' | 'transition' | 'motion' | 'scene'
      )[];
    }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'image'; readonly jobId: string; readonly label?: string }
  | { readonly kind: 'video'; readonly jobId: string; readonly label?: string }
  | {
      readonly kind: 'job';
      readonly jobId: string;
      readonly mediaKind: 'image' | 'video';
      readonly state: JoyCodeJobState;
      /** ISO time the job started; elapsed time counts from here. */
      readonly startedAt: string;
      /** ISO time the job ended; absent while it is still working. */
      readonly endedAt?: string;
      /** One short plain sentence for a failed job. */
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
      readonly exports?: readonly JoyCodeExportReceipt[];
    };

export interface JoyCodeMessage {
  readonly id: string;
  readonly role: JoyCodeMessageRole;
  readonly body: string;
  readonly createdAt: string;
  /**
   * A failure shown as one card: the key of its entry in the Joy Code message
   * table (joy-code-messages.ts). The card renders from the table, not the body.
   */
  readonly failureKey?: string;
  /**
   * Text, pictures, videos and job cards in order. Absent on every message
   * written before T-C05: those show their body as before.
   */
  readonly parts?: readonly JoyCodeMessagePart[];
}

export interface JoyCodeThread {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: JoyCodeThreadStatus;
  readonly messages: readonly JoyCodeMessage[];
}

export interface JoyCodeHistoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const MAX_THREADS = 30;
const MAX_MESSAGES_PER_THREAD = 120;
const MAX_THREAD_ID_CHARS = 128;
const MAX_THREAD_TITLE_CHARS = 160;
const MAX_MESSAGE_ID_CHARS = 128;
const MAX_MESSAGE_BODY_CHARS = 64_000;
const MAX_TIMESTAMP_CHARS = 64;
const MAX_FAILURE_KEY_CHARS = 64;
const MAX_PARTS_PER_MESSAGE = 16;
const MAX_PART_LABEL_CHARS = 200;
export const JOY_CODE_HISTORY_PREFIX = 'joy-media.joy-code-history.v1';

export function joyCodeHistoryKey(projectId: string): string {
  return `${JOY_CODE_HISTORY_PREFIX}:${projectId}`;
}

export function createJoyCodeThread(id: string, now: string): JoyCodeThread {
  return {
    id,
    title: 'New task',
    createdAt: now,
    updatedAt: now,
    status: 'draft',
    messages: [],
  };
}

export function addJoyCodeMessage(
  threads: readonly JoyCodeThread[],
  threadId: string,
  message: JoyCodeMessage,
): readonly JoyCodeThread[] {
  const updated = threads.map((thread) => {
    if (thread.id !== threadId) return thread;
    const messages = [...thread.messages, message].slice(-MAX_MESSAGES_PER_THREAD);
    const firstPrompt = messages.find((candidate) => candidate.role === 'user')?.body;
    return {
      ...thread,
      title: firstPrompt === undefined ? thread.title : titleFromPrompt(firstPrompt),
      updatedAt: message.createdAt,
      messages,
    };
  });
  return sortAndLimit(updated);
}

export function setJoyCodeThreadStatus(
  threads: readonly JoyCodeThread[],
  threadId: string,
  status: JoyCodeThreadStatus,
  now: string,
): readonly JoyCodeThread[] {
  return sortAndLimit(
    threads.map((thread) =>
      thread.id === threadId ? { ...thread, status, updatedAt: now } : thread,
    ),
  );
}

export function loadJoyCodeThreads(
  storage: JoyCodeHistoryStorage,
  projectId: string,
): readonly JoyCodeThread[] {
  const raw = storage.getItem(joyCodeHistoryKey(projectId));
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sortAndLimit(parsed.filter(isJoyCodeThread));
  } catch {
    return [];
  }
}

export function saveJoyCodeThreads(
  storage: JoyCodeHistoryStorage,
  projectId: string,
  threads: readonly JoyCodeThread[],
): void {
  storage.setItem(joyCodeHistoryKey(projectId), JSON.stringify(sortAndLimit(threads)));
}

export function removeJoyCodeThreads(
  storage: JoyCodeHistoryStorage & { removeItem?: (key: string) => void },
  projectId: string,
): void {
  storage.removeItem?.(joyCodeHistoryKey(projectId));
}

export function matchJoyCodeIntentId(prompt: string): string | undefined {
  const normalized = prompt.toLowerCase().trim().replace(/\s+/g, ' ');
  const slashCommand = normalized.split(' ')[0];
  const slashCommands: Readonly<Record<string, string>> = {
    '/split': 'split-at-playhead',
    '/recipe': 'recipe-split-trim',
    '/shorten': 'shorten-intro',
    '/move': 'move-to-playhead',
    '/remove': 'remove-selected',
    '/delete': 'remove-selected',
    '/join': 'join-with-next',
    '/insert': 'insert-test-clip',
  };
  if (slashCommand !== undefined && slashCommands[slashCommand] !== undefined) {
    return slashCommands[slashCommand];
  }
  if (normalized.includes('shorten') && normalized.includes('intro')) return 'shorten-intro';
  if (
    normalized.includes('split') &&
    (normalized.includes('trim') || normalized.includes('recipe'))
  ) {
    return 'recipe-split-trim';
  }
  if (normalized.includes('split')) return 'split-at-playhead';
  if (normalized.includes('move') && normalized.includes('playhead')) return 'move-to-playhead';
  if (normalized.includes('remove') || normalized.includes('delete')) return 'remove-selected';
  if (normalized.includes('join')) return 'join-with-next';
  if (normalized.includes('insert')) return 'insert-test-clip';
  return undefined;
}

function titleFromPrompt(prompt: string): string {
  const clean = prompt.trim().replace(/\s+/g, ' ');
  return clean.length <= 52 ? clean : `${clean.slice(0, 49).trimEnd()}…`;
}

function sortAndLimit(threads: readonly JoyCodeThread[]): readonly JoyCodeThread[] {
  return [...threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_THREADS);
}

function isJoyCodeThread(value: unknown): value is JoyCodeThread {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<JoyCodeThread>;
  if (
    typeof candidate.id !== 'string' ||
    typeof candidate.title !== 'string' ||
    typeof candidate.createdAt !== 'string' ||
    typeof candidate.updatedAt !== 'string' ||
    !['draft', 'planning', 'completed', 'failed'].includes(candidate.status ?? '') ||
    !Array.isArray(candidate.messages)
  ) {
    return false;
  }
  if (
    candidate.id.length > MAX_THREAD_ID_CHARS ||
    candidate.title.length > MAX_THREAD_TITLE_CHARS ||
    candidate.createdAt.length > MAX_TIMESTAMP_CHARS ||
    candidate.updatedAt.length > MAX_TIMESTAMP_CHARS
  ) {
    return false;
  }
  return candidate.messages.every(isJoyCodeMessage);
}

function isShortString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function isJoyCodeMessagePart(value: unknown): value is JoyCodeMessagePart {
  if (typeof value !== 'object' || value === null) return false;
  const part = value as Record<string, unknown>;
  switch (part.kind) {
    case 'edit-receipt':
      return (
        Object.keys(part).every((key) => ['kind', 'version', 'changes'].includes(key)) &&
        part.version === 1 &&
        Array.isArray(part.changes) &&
        part.changes.length > 0 &&
        part.changes.length <= 16 &&
        part.changes.every((kind) =>
          ['timeline', 'text', 'caption', 'transition', 'motion', 'scene'].includes(kind),
        )
      );
    case 'text':
      return isShortString(part.text, MAX_MESSAGE_BODY_CHARS);
    case 'image':
    case 'video':
      return (
        isShortString(part.jobId, MAX_MESSAGE_ID_CHARS) &&
        (part.label === undefined || isShortString(part.label, MAX_PART_LABEL_CHARS))
      );
    case 'job':
      return (
        isShortString(part.jobId, MAX_MESSAGE_ID_CHARS) &&
        (part.mediaKind === 'image' || part.mediaKind === 'video') &&
        JOY_CODE_JOB_STATES.includes(part.state as JoyCodeJobState) &&
        isShortString(part.startedAt, MAX_TIMESTAMP_CHARS) &&
        (part.endedAt === undefined || isShortString(part.endedAt, MAX_TIMESTAMP_CHARS)) &&
        (part.reason === undefined || isShortString(part.reason, MAX_PART_LABEL_CHARS))
      );
    case 'acp-activity':
      return (
        Object.keys(part).every((key) =>
          ['kind', 'version', 'outcome', 'toolCount', 'tools', 'reasoning', 'exports'].includes(
            key,
          ),
        ) &&
        part.version === 1 &&
        (part.outcome === undefined ||
          part.outcome === 'completed' ||
          part.outcome === 'failed' ||
          part.outcome === 'cancelled') &&
        typeof part.toolCount === 'number' &&
        Number.isSafeInteger(part.toolCount) &&
        part.toolCount >= 0 &&
        part.toolCount <= 2000 &&
        Array.isArray(part.tools) &&
        part.tools.length <= 32 &&
        part.tools.every(
          (item) =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as Record<string, unknown>).label === 'string' &&
            ((item as Record<string, unknown>).label as string).length > 0 &&
            ((item as Record<string, unknown>).label as string).length <= 160 &&
            ((item as Record<string, unknown>).status === 'completed' ||
              (item as Record<string, unknown>).status === 'failed'),
        ) &&
        (part.reasoning === undefined || isShortString(part.reasoning, 2_000)) &&
        (part.exports === undefined ||
          (Array.isArray(part.exports) &&
            part.exports.length <= 8 &&
            part.exports.every(isJoyCodeExportReceipt)))
      );
    default:
      return false;
  }
}

function isJoyCodeExportReceipt(value: unknown): value is JoyCodeExportReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    Object.keys(r).every((k) =>
      [
        'exportId',
        'fileName',
        'bytes',
        'durationSec',
        'width',
        'height',
        'fps',
        'createdAtMs',
      ].includes(k),
    ) &&
    typeof r.exportId === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(r.exportId) &&
    typeof r.fileName === 'string' &&
    r.fileName.length > 0 &&
    r.fileName.length <= 200 &&
    !r.fileName.includes('/') &&
    !r.fileName.includes('\\') &&
    [...r.fileName].every((ch) => ch.charCodeAt(0) >= 32) &&
    typeof r.bytes === 'number' &&
    Number.isSafeInteger(r.bytes) &&
    r.bytes >= 0 &&
    r.bytes <= 100 * 1024 * 1024 * 1024 &&
    typeof r.durationSec === 'number' &&
    Number.isFinite(r.durationSec) &&
    r.durationSec >= 0 &&
    r.durationSec <= 86_400 &&
    typeof r.width === 'number' &&
    Number.isSafeInteger(r.width) &&
    r.width >= 0 &&
    r.width <= 16_384 &&
    typeof r.height === 'number' &&
    Number.isSafeInteger(r.height) &&
    r.height >= 0 &&
    r.height <= 16_384 &&
    typeof r.fps === 'number' &&
    Number.isFinite(r.fps) &&
    r.fps >= 0 &&
    r.fps <= 240 &&
    (r.createdAtMs === undefined ||
      (typeof r.createdAtMs === 'number' &&
        Number.isSafeInteger(r.createdAtMs) &&
        r.createdAtMs >= 0))
  );
}

/** True when `parts` is absent (an older message) or a short list of valid parts. */
export function isJoyCodeMessageParts(parts: unknown): boolean {
  return (
    parts === undefined ||
    (Array.isArray(parts) &&
      parts.length <= MAX_PARTS_PER_MESSAGE &&
      parts.every(isJoyCodeMessagePart))
  );
}

function isJoyCodeMessage(value: unknown): value is JoyCodeMessage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<JoyCodeMessage>;
  return (
    typeof candidate.id === 'string' &&
    (candidate.role === 'user' || candidate.role === 'assistant') &&
    typeof candidate.body === 'string' &&
    typeof candidate.createdAt === 'string' &&
    candidate.id.length <= MAX_MESSAGE_ID_CHARS &&
    candidate.body.length <= MAX_MESSAGE_BODY_CHARS &&
    candidate.createdAt.length <= MAX_TIMESTAMP_CHARS &&
    (candidate.failureKey === undefined ||
      (typeof candidate.failureKey === 'string' &&
        candidate.failureKey.length <= MAX_FAILURE_KEY_CHARS)) &&
    isJoyCodeMessageParts(candidate.parts)
  );
}
