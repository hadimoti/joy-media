import {
  joyCodeHistoryKey,
  type JoyCodeHistoryStorage,
  type JoyCodeThread,
} from '../joy-code-history.js';

export interface PersistedJoySessionRecord extends JoyCodeThread {
  readonly projectId: string;
  readonly archived: boolean;
  readonly archivedAt?: string | undefined;
}

export interface SessionSelectionResult {
  readonly switched: boolean;
  readonly selectedSessionId: string;
  readonly guardedReason?: 'active-run-in-progress' | 'not-found' | undefined;
  /** Draft belonging to the previous session is preserved in its own scope, never silently discarded. */
  readonly preservedPriorDraft?: string | undefined;
}

export interface SanitizedSessionDiagnostics {
  readonly projectId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly status: JoyCodeThread['status'];
  readonly archived: boolean;
  readonly messageCount: number;
  readonly updatedAt: string;
  /** Strictly zero provider-private continuation, signatures, tokens, or credentials (`6D-02`). */
  readonly containsProviderPrivateState: false;
}

const MAX_SESSIONS_PER_PROJECT = 60;
const MAX_TITLE_CHARS = 160;

function safeTitle(raw: string): string {
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_TITLE_CHARS) : 'Untitled conversation';
}

/**
 * Single persistence authority for project-scoped Joy Code session history (`6D-02`).
 * - Strictly isolates sessions by `projectId` (zero cross-project read/write leakage).
 * - Supports search, inline rename, archive/restore, delete, and deliberate on-demand
 *   sanitized diagnostics (zero provider-private continuation or secrets).
 * - Selecting a saved session NEVER silently discards an unsaved draft or executes/aborts
 *   an active run.
 */
export class ProjectScopedSessionHistoryStore {
  private readonly storage: JoyCodeHistoryStorage;
  private readonly projectId: string;
  private readonly now: () => string;

  constructor(options: {
    readonly storage: JoyCodeHistoryStorage;
    readonly projectId: string;
    readonly now?: (() => string) | undefined;
  }) {
    this.storage = options.storage;
    this.projectId = options.projectId;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private storageKey(): string {
    return `${joyCodeHistoryKey(this.projectId)}:sessions`;
  }

  loadAll(): readonly PersistedJoySessionRecord[] {
    const raw = this.storage.getItem(this.storageKey());
    if (raw === null || raw.trim().length === 0) return Object.freeze([]);
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return Object.freeze([]);
      const records: PersistedJoySessionRecord[] = [];
      for (const item of parsed) {
        if (
          typeof item !== 'object' ||
          item === null ||
          (item as { projectId?: unknown }).projectId !== this.projectId ||
          typeof (item as { id?: unknown }).id !== 'string' ||
          typeof (item as { title?: unknown }).title !== 'string'
        ) {
          continue;
        }
        const rec = item as PersistedJoySessionRecord;
        records.push(
          Object.freeze({
            id: rec.id,
            projectId: this.projectId,
            title: safeTitle(rec.title),
            createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : this.now(),
            updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : this.now(),
            status:
              rec.status === 'draft' ||
              rec.status === 'planning' ||
              rec.status === 'completed' ||
              rec.status === 'failed'
                ? rec.status
                : 'draft',
            messages: Array.isArray(rec.messages)
              ? Object.freeze([...rec.messages])
              : Object.freeze([]),
            archived: rec.archived === true,
            ...(typeof rec.archivedAt === 'string' ? { archivedAt: rec.archivedAt } : {}),
          }),
        );
      }
      return Object.freeze(records.slice(0, MAX_SESSIONS_PER_PROJECT));
    } catch {
      return Object.freeze([]);
    }
  }

  private saveAll(
    records: readonly PersistedJoySessionRecord[],
  ): readonly PersistedJoySessionRecord[] {
    const bounded = records.slice(0, MAX_SESSIONS_PER_PROJECT);
    this.storage.setItem(this.storageKey(), JSON.stringify(bounded));
    return Object.freeze(bounded);
  }

  upsertSession(input: {
    readonly id: string;
    readonly title: string;
    readonly status?: JoyCodeThread['status'] | undefined;
    readonly messages?: JoyCodeThread['messages'] | undefined;
  }): readonly PersistedJoySessionRecord[] {
    const existing = this.loadAll();
    const timestamp = this.now();
    const found = existing.find((item) => item.id === input.id);
    const nextRecord: PersistedJoySessionRecord = Object.freeze({
      id: input.id,
      projectId: this.projectId,
      title: safeTitle(input.title),
      createdAt: found?.createdAt ?? timestamp,
      updatedAt: timestamp,
      status: input.status ?? found?.status ?? 'draft',
      messages: Object.freeze([...(input.messages ?? found?.messages ?? [])]),
      archived: found?.archived ?? false,
      ...(found?.archivedAt === undefined ? {} : { archivedAt: found.archivedAt }),
    });
    const others = existing.filter((item) => item.id !== input.id);
    return this.saveAll([nextRecord, ...others]);
  }

  searchSessions(
    query: string,
    options?: { readonly includeArchived?: boolean | undefined },
  ): readonly PersistedJoySessionRecord[] {
    const needle = query.trim().toLowerCase();
    const includeArchived = options?.includeArchived === true;
    return Object.freeze(
      this.loadAll().filter((record) => {
        if (!includeArchived && record.archived) return false;
        if (needle.length === 0) return true;
        if (record.title.toLowerCase().includes(needle)) return true;
        return record.messages.some((m) => m.body.toLowerCase().includes(needle));
      }),
    );
  }

  renameSession(sessionId: string, nextTitle: string): readonly PersistedJoySessionRecord[] {
    const updated = this.loadAll().map((record) =>
      record.id === sessionId
        ? Object.freeze({ ...record, title: safeTitle(nextTitle), updatedAt: this.now() })
        : record,
    );
    return this.saveAll(updated);
  }

  archiveSession(sessionId: string): readonly PersistedJoySessionRecord[] {
    const timestamp = this.now();
    const updated = this.loadAll().map((record) =>
      record.id === sessionId
        ? Object.freeze({ ...record, archived: true, archivedAt: timestamp, updatedAt: timestamp })
        : record,
    );
    return this.saveAll(updated);
  }

  restoreSession(sessionId: string): readonly PersistedJoySessionRecord[] {
    const timestamp = this.now();
    const updated = this.loadAll().map((record) => {
      if (record.id !== sessionId) return record;
      const { archivedAt: _archivedAt, ...rest } = record;
      return Object.freeze({ ...rest, archived: false, updatedAt: timestamp });
    });
    return this.saveAll(updated);
  }

  deleteSession(sessionId: string): readonly PersistedJoySessionRecord[] {
    return this.saveAll(this.loadAll().filter((record) => record.id !== sessionId));
  }

  /**
   * Guards session selection against active runs and unsaved drafts (`6D-02`).
   * Selecting a saved session never executes it and never silently drops an active run or draft.
   */
  selectSession(
    targetSessionId: string,
    context: {
      readonly currentSessionId: string;
      readonly hasActiveRun: boolean;
      readonly currentDraft?: string | undefined;
    },
  ): SessionSelectionResult {
    const target = this.loadAll().find((item) => item.id === targetSessionId);
    if (target === undefined) {
      return Object.freeze({
        switched: false,
        selectedSessionId: context.currentSessionId,
        guardedReason: 'not-found' as const,
        ...(context.currentDraft === undefined
          ? {}
          : { preservedPriorDraft: context.currentDraft }),
      });
    }
    if (context.hasActiveRun && targetSessionId !== context.currentSessionId) {
      return Object.freeze({
        switched: false,
        selectedSessionId: context.currentSessionId,
        guardedReason: 'active-run-in-progress' as const,
        ...(context.currentDraft === undefined
          ? {}
          : { preservedPriorDraft: context.currentDraft }),
      });
    }
    return Object.freeze({
      switched: true,
      selectedSessionId: target.id,
      ...(context.currentDraft === undefined ? {} : { preservedPriorDraft: context.currentDraft }),
    });
  }

  /** Builds on-demand sanitized diagnostics containing strictly zero provider-private state (`6D-02`). */
  buildSanitizedDiagnostics(sessionId: string): SanitizedSessionDiagnostics | undefined {
    const record = this.loadAll().find((item) => item.id === sessionId);
    if (record === undefined) return undefined;
    return Object.freeze({
      projectId: record.projectId,
      sessionId: record.id,
      title: record.title,
      status: record.status,
      archived: record.archived,
      messageCount: record.messages.length,
      updatedAt: record.updatedAt,
      containsProviderPrivateState: false as const,
    });
  }
}
