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

  setAutoApprove(enabled: boolean): void {
    const current = this.#selection;
    if (current === null) return;
    this.select({
      ...current,
      autoApprove: enabled,
      writeApprovalPolicy: enabled ? 'auto-apply-reversible' : 'staged-proposal',
    });
  }
}

export const acpSelectionStore = new AcpSelectionStore();

export function useAcpSelection(): AcpSelectionState | null {
  return useSyncExternalStore(acpSelectionStore.subscribe, acpSelectionStore.getSnapshot);
}

const ACP_AGENT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  qwen: 'Qwen Code',
  grok: 'Grok Build',
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Google Antigravity',
  kilo: 'Kilo Code',
  cursor: 'Cursor',
  minimax: 'MiniMax Code',
  kimi: 'Kimi Code',
  opencode: 'OpenCode',
  zcode: 'ZCode',
  deepseek: 'DeepSeek Harness',
  gemini: 'Gemini CLI',
  hermes: 'Hermes Agent',
  'mistral-vibe': 'Mistral Vibe',
};

export const ACP_ACTIVE_BANNER_STATUS = 'Local coding harness (ACP) active';

export function formatAcpAgentName(selection: AcpSelectionState): string {
  if (selection.agentName?.trim()) return selection.agentName.trim();
  return ACP_AGENT_DISPLAY_NAMES[selection.agentId] ?? selection.agentId;
}

export function formatAcpDisconnectedNotice(selection: AcpSelectionState): string {
  return `Disconnected ${formatAcpAgentName(selection)} (ACP).`;
}

export function formatAcpSlotOverrideTitle(label: string): string {
  return `Saved slot preset — currently overridden by ${label} (ACP)`;
}
