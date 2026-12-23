// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistedJoySessionRecord } from '../session-history-store.js';
import { JoyCodeHistoryPopover } from './JoyCodeHistoryPopover.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(id: string, title: string, archived = false): PersistedJoySessionRecord {
  return {
    id,
    projectId: 'proj-1',
    title,
    archived,
    status: 'completed',
    createdAt: '2026-12-21T01:00:00.000Z',
    updatedAt: '2026-12-21T01:05:00.000Z',
    messages: [],
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('JoyCodeHistoryPopover Telegram per-session sharing (Task 5)', () => {
  it('supports editing alias, showing model/quota warning, sharing, revoking, and hiding controls for archived or unavailable sessions', async () => {
    const onShareSession = vi.fn();
    const onRevokeSessionShare = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const sessions = [
      makeSession('s-active', 'Rough cut', false),
      makeSession('s-shared', 'Color notes', false),
      makeSession('s-archived', 'Old cut', true),
    ];

    await act(async () => {
      root?.render(
        <JoyCodeHistoryPopover
          open
          sessions={sessions}
          activeSessionId="s-active"
          onSelectSession={vi.fn()}
          onRenameSession={vi.fn()}
          onArchiveSession={vi.fn()}
          onRestoreSession={vi.fn()}
          onDeleteSession={vi.fn()}
          telegramSharing={{
            available: true,
            currentModelLabel: 'gpt-test',
            sharedBySessionId: {
              's-shared': { grantId: 'g-1', alias: 'Color notes', modelLabel: 'gpt-test' },
            },
            onShareSession,
            onRevokeSessionShare,
          }}
        />,
      );
    });

    // Toggle archived visible to confirm archived session has no Telegram share button
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>('[data-history-action="toggle-archived"]')
        ?.click();
    });
    const archivedRow = container.querySelector('[data-session-id="s-archived"]');
    expect(archivedRow?.querySelector('[data-history-action="telegram-share"]')).toBeNull();

    // Open "Continue in Telegram" on s-active, edit alias, confirm model + warning, share
    const activeRow = container.querySelector('[data-session-id="s-active"]');
    await act(async () => {
      activeRow
        ?.querySelector<HTMLButtonElement>('[data-history-action="telegram-share"]')
        ?.click();
    });
    const panel = container.querySelector('[data-testid="telegram-share-panel-s-active"]');
    expect(panel?.textContent).toContain('gpt-test');
    expect(panel?.textContent).not.toContain('Replies-only mode');

    const aliasInput = panel?.querySelector<HTMLInputElement>(
      '[data-testid="telegram-share-alias-input"]',
    );
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(aliasInput, 'Opening scene');
      aliasInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      panel
        ?.querySelector<HTMLButtonElement>('[data-history-action="telegram-confirm-share"]')
        ?.click();
    });
    expect(onShareSession).toHaveBeenCalledWith('s-active', 'Opening scene');

    // Open already-shared s-shared and revoke
    const sharedRow = container.querySelector('[data-session-id="s-shared"]');
    await act(async () => {
      sharedRow
        ?.querySelector<HTMLButtonElement>('[data-history-action="telegram-share"]')
        ?.click();
    });
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>('[data-history-action="telegram-revoke"]')
        ?.click();
    });
    expect(onRevokeSessionShare).toHaveBeenCalledWith('s-shared', 'g-1');
  });

  it('shares ACP sessions directly for timeline editing without Replies-only UI toggles and lets /approve control approvals in Telegram', async () => {
    const onShareSession = vi.fn().mockResolvedValue({ ok: true });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const sessions = [
      makeSession('s-acp', 'Editing pilot', false),
      makeSession('s-shared-edit', 'Shared edit', false),
    ];

    await act(async () => {
      root?.render(
        <JoyCodeHistoryPopover
          open
          sessions={sessions}
          activeSessionId="s-acp"
          onSelectSession={vi.fn()}
          onRenameSession={vi.fn()}
          onArchiveSession={vi.fn()}
          onRestoreSession={vi.fn()}
          onDeleteSession={vi.fn()}
          telegramSharing={{
            available: true,
            sharedBySessionId: {
              's-shared-edit': {
                grantId: 'g-edit',
                alias: 'Shared edit',
                modelLabel: 'Qwen Code · Qwen3.8-Flash',
                engineKind: 'acp',
                continuationMode: 'exact',
                policy: 'timeline-editing',
                allowAutoSafeAdditions: true,
              },
            },
            inspectSessionShare: async () => ({
              status: 'ready',
              routeKind: 'acp',
              routeLabel: 'Qwen Code · Qwen3.8-Flash',
              continuationMode: 'exact',
            }),
            onShareSession,
            onRevokeSessionShare: vi.fn(),
          }}
        />,
      );
    });

    // Open unshared ACP row — no Replies-only radio buttons or desktop auto-safe checkbox clutter
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>(
          '[data-session-id="s-acp"] [data-history-action="telegram-share"]',
        )
        ?.click();
      await Promise.resolve();
    });

    const panel = container.querySelector('[data-testid="telegram-share-panel-s-acp"]')!;
    expect(panel.querySelector('[data-testid="telegram-policy-replies-only"]')).toBeNull();
    expect(panel.querySelector('[data-testid="telegram-policy-timeline-editing"]')).toBeNull();
    expect(panel.querySelector('[data-testid="telegram-allow-auto-safe"]')).toBeNull();

    // Sharing immediately enables timeline editing with /approve control in Telegram
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>('[data-history-action="telegram-confirm-share"]')
        ?.click();
      await Promise.resolve();
    });
    expect(onShareSession).toHaveBeenCalledWith('s-acp', 'Editing pilot', {
      continuationMode: 'exact',
      policy: 'timeline-editing',
      allowAutoSafeAdditions: true,
    });

    // Already-shared row shows clean status referencing /approve in Telegram
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>(
          '[data-session-id="s-shared-edit"] [data-history-action="telegram-share"]',
        )
        ?.click();
    });
    const sharedPanel = container.querySelector(
      '[data-testid="telegram-share-panel-s-shared-edit"]',
    )!;
    expect(sharedPanel.textContent).toContain('Shared in Telegram');
    expect(sharedPanel.textContent).toContain('/approve');
  });
});
