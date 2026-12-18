export type ComposerTextDirection = 'auto' | 'ltr' | 'rtl';

export interface ComposerDraftSelection {
  readonly start: number;
  readonly end: number;
  readonly direction: 'forward' | 'backward' | 'none';
}

export interface ComposerDraftEntry {
  readonly scopeKey: string;
  readonly text: string;
  readonly selection: ComposerDraftSelection;
  readonly textDirection: ComposerTextDirection;
}

const LRI = '\u2066';
const PDI = '\u2069';

/**
 * Isolates LTR technical tokens (filenames, timecodes, pixel dimensions, fps units)
 * inside mixed Persian/RTL + English prose using Unicode LRI/PDI isolates (`6C-02`).
 */
export function isolateLtrToken(token: string): string {
  if (token.length === 0) return token;
  if (token.startsWith(LRI) && token.endsWith(PDI)) return token;
  return `${LRI}${token}${PDI}`;
}

/**
 * Returns true while an IME composition is active so Enter / Tab / mention
 * shortcuts never prematurely submit or corrupt Persian/CJK/IME text (`6C-02`).
 */
export function isImeComposingKeyEvent(
  event: { readonly nativeEvent?: { readonly isComposing?: boolean }; readonly keyCode?: number },
  composingActive = false,
): boolean {
  return composingActive || event.nativeEvent?.isComposing === true || event.keyCode === 229;
}

/**
 * Returns true when Space inside an editable composer target must stay local
 * to text entry and NEVER trigger global timeline transport play/pause (`6C-02`).
 */
export function shouldBlockTextareaSpaceFromTransport(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') return false;
  const el = target as { readonly tagName?: string; readonly isContentEditable?: boolean };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return tag === 'TEXTAREA' || tag === 'INPUT' || el.isContentEditable === true;
}

export function composerDraftScopeKey(projectId: string, sessionId: string): string {
  return `${projectId}::${sessionId}`;
}

function clampSelection(
  text: string,
  selection?: Partial<ComposerDraftSelection>,
): ComposerDraftSelection {
  const max = text.length;
  const start = Math.max(0, Math.min(max, Math.floor(selection?.start ?? max)));
  const end = Math.max(start, Math.min(max, Math.floor(selection?.end ?? start)));
  const direction =
    selection?.direction === 'forward' ||
    selection?.direction === 'backward' ||
    selection?.direction === 'none'
      ? selection.direction
      : 'none';
  return Object.freeze({ start, end, direction });
}

/**
 * Shared draft, caret, and bidi ownership store (`6C-02`) usable by both the
 * docked Joy Code composer and the future floating contextual pause host.
 * Preserves drafts & carets across dock reparenting, remounts, paste, and errors,
 * while strictly isolating drafts across project/session switches.
 */
export class JoyComposerDraftStore {
  private readonly drafts = new Map<string, ComposerDraftEntry>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  getDraft(scopeKey: string): ComposerDraftEntry {
    return (
      this.drafts.get(scopeKey) ??
      Object.freeze({
        scopeKey,
        text: '',
        selection: Object.freeze({ start: 0, end: 0, direction: 'none' as const }),
        textDirection: 'auto' as const,
      })
    );
  }

  setText(
    scopeKey: string,
    text: string,
    selection?: Partial<ComposerDraftSelection>,
  ): ComposerDraftEntry {
    const existing = this.getDraft(scopeKey);
    const next: ComposerDraftEntry = Object.freeze({
      scopeKey,
      text,
      selection: clampSelection(text, selection ?? existing.selection),
      textDirection: existing.textDirection,
    });
    this.drafts.set(scopeKey, next);
    this.notify();
    return next;
  }

  setSelection(scopeKey: string, selection: Partial<ComposerDraftSelection>): ComposerDraftEntry {
    const existing = this.getDraft(scopeKey);
    const next: ComposerDraftEntry = Object.freeze({
      ...existing,
      selection: clampSelection(existing.text, selection),
    });
    this.drafts.set(scopeKey, next);
    this.notify();
    return next;
  }

  setTextDirection(scopeKey: string, textDirection: ComposerTextDirection): ComposerDraftEntry {
    const existing = this.getDraft(scopeKey);
    const next: ComposerDraftEntry = Object.freeze({
      ...existing,
      textDirection,
    });
    this.drafts.set(scopeKey, next);
    this.notify();
    return next;
  }

  /** Clears draft strictly for the named scope (e.g. after accepted submit); unrelated sessions untouched. */
  clearDraft(scopeKey: string): void {
    const existing = this.getDraft(scopeKey);
    this.drafts.set(
      scopeKey,
      Object.freeze({
        scopeKey,
        text: '',
        selection: Object.freeze({ start: 0, end: 0, direction: 'none' as const }),
        textDirection: existing.textDirection,
      }),
    );
    this.notify();
  }

  /** Restores draft & caret intact after a submit/network failure so user text is never lost. */
  preserveOnError(
    scopeKey: string,
    text: string,
    selection?: Partial<ComposerDraftSelection>,
  ): ComposerDraftEntry {
    return this.setText(scopeKey, text, selection);
  }
}
