import { useSyncExternalStore } from 'react';
import type { AcpSelectionState } from './ui/AcpHarnessesAccordion.js';

const STORAGE_KEY = 'joy-media.acp-selection.v1';

type Listener = () => void;

class AcpSelectionStore {
  #selection: AcpSelectionState | null = null;
  readonly #listeners = new Set<Listener>();

  constructor() {
    if (typeof window !== 'undefined') {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as AcpSelectionState;
          if (parsed && typeof parsed.agentId === 'string') {
            this.#selection = parsed;
          }
        }
      } catch {
        // Ignore unreadable localStorage.
      }
    }
  }

  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): AcpSelectionState | null => this.#selection;

  select(next: AcpSelectionState | null): void {
    this.#selection = next;
    if (typeof window !== 'undefined') {
      try {
        if (next === null) window.localStorage.removeItem(STORAGE_KEY);
        else window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors.
      }
    }
    for (const listener of this.#listeners) listener();
  }
}

export const acpSelectionStore = new AcpSelectionStore();

export function useAcpSelection(): AcpSelectionState | null {
  return useSyncExternalStore(acpSelectionStore.subscribe, acpSelectionStore.getSnapshot);
}
