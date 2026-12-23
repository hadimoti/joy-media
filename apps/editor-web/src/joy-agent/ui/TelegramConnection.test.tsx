// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopJoyBridge, DesktopTelegramStatus } from '../../desktop-client.js';
import { TelegramConnection } from './TelegramConnection.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TELEGRAM_CHANNELS = [
  'desktop.telegram.status',
  'desktop.telegram.connect',
  'desktop.telegram.pause',
  'desktop.telegram.resume',
  'desktop.telegram.disconnect',
  'desktop.telegram.set-local-only',
  'desktop.telegram.pairing.begin',
  'desktop.telegram.pairing.confirm',
  'desktop.telegram.pairing.cancel',
  'desktop.telegram.pairing.revoke',
  'desktop.telegram.grants.list',
  'desktop.telegram.grants.share',
  'desktop.telegram.grants.revoke',
  'desktop.telegram.editor.register',
  'desktop.telegram.editor.unregister',
  'desktop.telegram.editor.local-switch',
  'desktop.telegram.channel.outcome',
] as const;

const SYNTHETIC_TOKEN = '999888777:AAFakeSyntheticTestToken_1234567890abcd';

function makeStatus(overrides: Partial<DesktopTelegramStatus> = {}): DesktopTelegramStatus {
  return {
    enabled: false,
    paused: false,
    connected: false,
    polling: false,
    localOnly: false,
    grantGeneration: 0,
    editorGeneration: 1,
    editorRegistered: true,
    pairing: {
      confirmed: false,
      challenge: { status: 'idle' },
    },
    activeGrantCount: 0,
    ...overrides,
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function installDesktopMock(initialStatus: DesktopTelegramStatus = makeStatus()) {
  let currentStatus = initialStatus;
  const statusListeners = new Set<(status: DesktopTelegramStatus) => void>();
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    switch (channel) {
      case 'desktop.telegram.status':
        return currentStatus;
      case 'desktop.telegram.connect': {
        const token = (payload as { token: string }).token;
        if (token.includes('INVALID')) {
          return {
            ok: false,
            code: 'UNAUTHORIZED',
            message: `Unauthorized call to https://api.telegram.org/bot${token}/getMe`,
          };
        }
        currentStatus = makeStatus({
          enabled: true,
          connected: true,
          polling: true,
          bot: { id: '999888777', username: 'joy_test_bot', firstName: 'JOY Test Bot' },
        });
        return {
          ok: true,
          bot: { id: '999888777', username: 'joy_test_bot', firstName: 'JOY Test Bot' },
          tokenReplaced: false,
        };
      }
      case 'desktop.telegram.pairing.begin':
        currentStatus = makeStatus({
          ...currentStatus,
          pairing: {
            confirmed: false,
            challenge: {
              status: 'challenge-active',
              challengeId: 'ch-1',
              confirmationCode: '482-915',
              expiresAtMs: Date.now() + 300_000,
            },
          },
        });
        return {
          ok: true,
          challengeId: 'ch-1',
          startToken: 'tok_start_123',
          deepLinkUrl: 'https://t.me/joy_test_bot?start=tok_start_123',
          confirmationCode: '482-915',
          expiresAtMs: Date.now() + 300_000,
        };
      case 'desktop.telegram.pairing.confirm':
        currentStatus = makeStatus({
          ...currentStatus,
          pairing: {
            confirmed: true,
            senderLabel: '@filmmaker',
            pairedAt: '2026-12-21T02:00:00.000Z',
            challenge: { status: 'idle' },
          },
        });
        return {
          ok: true,
          pairing: {
            chatId: '424242',
            senderId: '424242',
            senderLabel: '@filmmaker',
            confirmedAtMs: Date.now(),
          },
        };
      case 'desktop.telegram.pause':
        currentStatus = { ...currentStatus, paused: true, polling: false };
        return currentStatus;
      case 'desktop.telegram.resume':
        currentStatus = { ...currentStatus, paused: false, polling: true };
        return { ok: true, status: currentStatus };
      case 'desktop.telegram.disconnect':
        currentStatus = makeStatus();
        return currentStatus;
      case 'desktop.telegram.set-local-only': {
        const nextLocalOnly = Boolean((payload as { localOnly?: boolean } | undefined)?.localOnly);
        if (nextLocalOnly) {
          const nextPaused = currentStatus.enabled ? true : currentStatus.paused;
          const nextPauseReason = currentStatus.paused
            ? (currentStatus.pauseReason ?? 'manual')
            : currentStatus.enabled
              ? ('local-only' as const)
              : undefined;
          currentStatus = {
            ...currentStatus,
            localOnly: true,
            paused: nextPaused,
            ...(nextPauseReason !== undefined ? { pauseReason: nextPauseReason } : {}),
            polling: false,
          };
        } else {
          currentStatus = {
            ...currentStatus,
            localOnly: false,
            polling: false,
          };
        }
        return currentStatus;
      }
      default:
        return currentStatus;
    }
  });

  const bridge: DesktopJoyBridge = {
    channels: [...TELEGRAM_CHANNELS],
    invoke,
    onTelegramStatus: (listener) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
  };
  window.joyDesktop = bridge;

  return {
    invoke,
    emitStatus(next: DesktopTelegramStatus) {
      currentStatus = next;
      for (const listener of statusListeners) listener(next);
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  delete window.joyDesktop;
});

describe('TelegramConnection settings panel (Task 4)', () => {
  it('stays off and shows desktop-only refusal with zero token input in browser mode', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<TelegramConnection defaultOpen activeModelLabel="gpt-test" />);
    });

    expect(container.querySelector('[data-testid="telegram-status-tag"]')?.textContent).toBe(
      'Desktop only',
    );
    expect(container.querySelector('[data-testid="telegram-desktop-only-notice"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="telegram-token-input"]')).toBeNull();
  });

  it('keeps the token transient, scrubs errors, discloses both destinations, pairs with desktop confirm, and disconnects cleanly', async () => {
    const mock = installDesktopMock();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<TelegramConnection defaultOpen activeModelLabel="gpt-test" />);
      await Promise.resolve();
    });

    // Discloses both outbound destinations, Telegram payload scope, OS-encrypted token storage, and active model quota
    const disclosure = container.querySelector('[data-testid="telegram-data-disclosure"]');
    expect(disclosure?.textContent).toContain('gpt-test');
    expect(disclosure?.textContent).toContain('Two outbound destinations');
    expect(disclosure?.textContent).toMatch(/Telegram servers carry your messages/i);
    expect(disclosure?.textContent).toMatch(/screened replies/i);
    expect(disclosure?.textContent).toMatch(/diffs/i);
    expect(disclosure?.textContent).toMatch(/action summaries/i);
    expect(disclosure?.textContent).toMatch(/approval details/i);
    expect(disclosure?.textContent).toMatch(/OS-encrypted local storage/i);
    expect(disclosure?.textContent).toMatch(/selected provider or local harness/i);
    expect(disclosure?.textContent).not.toMatch(
      /Telegram receives only the session label, status, and screened replies/i,
    );

    // Error response containing a synthetic token is scrubbed before reaching DOM
    const invalidToken = '123456789:INVALIDSyntheticToken_1234567890abcd';
    const tokenInput = container.querySelector<HTMLInputElement>(
      '[data-testid="telegram-token-input"]',
    );
    expect(tokenInput?.type).toBe('password');
    await act(async () => {
      setInputValue(tokenInput!, invalidToken);
    });
    const form = container.querySelector<HTMLFormElement>('[data-testid="telegram-connect-form"]');
    await act(async () => {
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(tokenInput?.value).toBe('');
    expect(container.textContent).not.toContain(invalidToken);
    expect(container.textContent).not.toContain(encodeURIComponent(invalidToken));

    // Valid connect clears token immediately and displays @botUsername
    await act(async () => {
      setInputValue(tokenInput!, SYNTHETIC_TOKEN);
    });
    await act(async () => {
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="telegram-bot-identity"]')?.textContent).toContain(
      '@joy_test_bot',
    );
    expect(container.textContent).not.toContain(SYNTHETIC_TOKEN);

    // Begin pairing shows single-use deep link + confirmation code
    const beginBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="telegram-begin-pairing-btn"]',
    );
    await act(async () => {
      beginBtn?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="telegram-pairing-link"]')?.value,
    ).toBe('https://t.me/joy_test_bot?start=tok_start_123');
    expect(container.querySelector('[data-testid="telegram-confirmation-code"]')?.textContent).toBe(
      '482-915',
    );

    // Inbound /start arrives -> awaiting desktop confirmation
    await act(async () => {
      mock.emitStatus(
        makeStatus({
          enabled: true,
          connected: true,
          polling: true,
          bot: { id: '999888777', username: 'joy_test_bot', firstName: 'JOY Test Bot' },
          pairing: {
            confirmed: false,
            challenge: {
              status: 'awaiting-confirmation',
              challengeId: 'ch-1',
              confirmationCode: '482-915',
              expiresAtMs: Date.now() + 250_000,
              pendingSender: {
                chatId: '424242',
                senderId: '424242',
                senderLabel: '@filmmaker',
              },
            },
          },
        }),
      );
    });

    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="telegram-confirm-pairing-btn"]',
    );
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="telegram-paired-state"]')?.textContent).toContain(
      '@filmmaker',
    );

    // Pause -> Resume -> Disconnect with explicit already-delivered warning
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="telegram-pause-btn"]')?.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="telegram-status-tag"]')?.textContent).toBe(
      'Paused',
    );

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="telegram-resume-btn"]')?.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="telegram-status-tag"]')?.textContent).toBe(
      'Paired',
    );

    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>('[data-testid="telegram-disconnect-btn"]')
        ?.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="telegram-status-tag"]')?.textContent).toBe('Off');
    expect(container.querySelector('[data-testid="telegram-notice"]')?.textContent).toContain(
      'remain outside JOY’s control',
    );
    expect(container.textContent).not.toContain(SYNTHETIC_TOKEN);
  });

  it('syncs desktop.telegram.set-local-only when localOnly changes in Settings even with no open project', async () => {
    const mock = installDesktopMock(
      makeStatus({
        enabled: true,
        connected: true,
        polling: true,
        localOnly: false,
        bot: { id: '999888777', username: 'joy_test_bot', firstName: 'JOY Test Bot' },
      }),
    );
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TelegramConnection defaultOpen localOnly={false} activeModelLabel="gpt-test" />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Already in sync (false === false): zero set-local-only IPC calls on initial load.
    expect(
      mock.invoke.mock.calls.filter(([channel]) => channel === 'desktop.telegram.set-local-only'),
    ).toHaveLength(0);

    // Toggle Local-only ON in Settings (no open project required)
    await act(async () => {
      root?.render(<TelegramConnection defaultOpen localOnly={true} activeModelLabel="gpt-test" />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mock.invoke).toHaveBeenCalledWith('desktop.telegram.set-local-only', {
      localOnly: true,
    });
    expect(container.querySelector('[data-testid="telegram-local-only-notice"]')).not.toBeNull();

    // Toggle Local-only OFF again
    await act(async () => {
      root?.render(
        <TelegramConnection defaultOpen localOnly={false} activeModelLabel="gpt-test" />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mock.invoke).toHaveBeenCalledWith('desktop.telegram.set-local-only', {
      localOnly: false,
    });
    expect(container.querySelector('[data-testid="telegram-local-only-notice"]')).toBeNull();
  });

  it('R3: reveals Confirm pairing button immediately on pushed Start status without reopening settings and ignores delayed stale getStatus responses', async () => {
    let resolveDelayedInitial!: (value: DesktopTelegramStatus) => void;
    const delayedInitial = new Promise<DesktopTelegramStatus>((resolve) => {
      resolveDelayedInitial = resolve;
    });
    const statusListeners = new Set<(status: DesktopTelegramStatus) => void>();
    const challengeActiveStatus = makeStatus({
      enabled: true,
      connected: true,
      polling: true,
      bot: { id: '999888777', username: 'joy_test_bot', firstName: 'JOY Test Bot' },
      pairing: {
        confirmed: false,
        challenge: {
          status: 'challenge-active',
          challengeId: 'ch-live-1',
          confirmationCode: '731-204',
          expiresAtMs: Date.now() + 300_000,
        },
      },
    });
    const awaitingConfirmStatus = makeStatus({
      ...challengeActiveStatus,
      pairing: {
        confirmed: false,
        challenge: {
          status: 'awaiting-confirmation',
          challengeId: 'ch-live-1',
          confirmationCode: '731-204',
          expiresAtMs: Date.now() + 300_000,
          pendingSender: { chatId: '111', senderId: '111', senderLabel: 'Hadi' },
        },
      },
    });
    const confirmedStatus = makeStatus({
      ...challengeActiveStatus,
      pairing: {
        confirmed: true,
        pairingId: 'pair_live_1',
        senderLabel: 'Hadi',
        pairedAt: '2026-12-21T03:00:00.000Z',
        challenge: { status: 'idle' },
      },
    });

    let currentStatus = challengeActiveStatus;
    let statusCalls = 0;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'desktop.telegram.status') {
        statusCalls += 1;
        return statusCalls === 1 ? delayedInitial : currentStatus;
      }
      if (channel === 'desktop.telegram.pairing.confirm') {
        currentStatus = confirmedStatus;
        return {
          ok: true,
          pairing: {
            chatId: '111',
            senderId: '111',
            senderLabel: 'Hadi',
            confirmedAtMs: Date.now(),
          },
        };
      }
      return currentStatus;
    });
    window.joyDesktop = {
      channels: [...TELEGRAM_CHANNELS],
      invoke,
      onTelegramStatus: (listener) => {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
    };

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<TelegramConnection defaultOpen activeModelLabel="gpt-test" />);
      await Promise.resolve();
    });

    // Push awaiting-confirmation event BEFORE the delayed initial getStatus resolves!
    await act(async () => {
      currentStatus = awaitingConfirmStatus;
      for (const listener of statusListeners) listener(awaitingConfirmStatus);
    });

    // Confirm button MUST appear immediately without remounting or refreshing settings!
    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="telegram-confirm-pairing-btn"]',
    );
    expect(confirmBtn).not.toBeNull();
    expect(container.querySelector('[data-testid="telegram-paired-state"]')).toBeNull();

    // Delayed earlier challenge-active response resolves now -> MUST NOT overwrite newer awaiting-confirmation!
    await act(async () => {
      resolveDelayedInitial(challengeActiveStatus);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="telegram-confirm-pairing-btn"]')).not.toBeNull();

    // Confirm succeeds only after explicit local click
    await act(async () => {
      confirmBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="telegram-paired-state"]')?.textContent).toContain(
      'Hadi',
    );
  });

  it('R6: offers an explicit enabled Resume control after leaving local-only mode and returns to Listening on click', async () => {
    const mock = installDesktopMock(
      makeStatus({
        enabled: true,
        connected: true,
        polling: true,
        paused: false,
        localOnly: false,
        bot: { id: '999888777', username: 'joy_test_bot', firstName: 'JOY Test Bot' },
        pairing: {
          confirmed: true,
          pairingId: 'pair_r6',
          senderLabel: 'Hadi',
          challenge: { status: 'idle' },
        },
      }),
    );
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TelegramConnection defaultOpen localOnly={false} activeModelLabel="gpt-test" />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="telegram-pause-btn"]')).not.toBeNull();

    // Enable local-only -> stops polling and disables Resume while blocked
    await act(async () => {
      root?.render(<TelegramConnection defaultOpen localOnly={true} activeModelLabel="gpt-test" />);
      await Promise.resolve();
      await Promise.resolve();
    });
    const disabledResume = container.querySelector<HTMLButtonElement>(
      '[data-testid="telegram-resume-btn"]',
    );
    expect(disabledResume).not.toBeNull();
    expect(disabledResume?.disabled).toBe(true);

    // Disable local-only -> Resume is immediately offered and enabled (NOT Pause!)
    await act(async () => {
      root?.render(
        <TelegramConnection defaultOpen localOnly={false} activeModelLabel="gpt-test" />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const enabledResume = container.querySelector<HTMLButtonElement>(
      '[data-testid="telegram-resume-btn"]',
    );
    expect(enabledResume).not.toBeNull();
    expect(enabledResume?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="telegram-pause-btn"]')).toBeNull();

    // Deliberate click on Resume restarts polling and restores Pause control
    await act(async () => {
      enabledResume?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mock.invoke).toHaveBeenCalledWith('desktop.telegram.resume');
    expect(container.querySelector('[data-testid="telegram-pause-btn"]')).not.toBeNull();
  });

  it('displays the active ACP route, readiness, replies-only limits, and local quota disclosure instead of "no tested model selected yet"', async () => {
    installDesktopMock(
      makeStatus({
        enabled: true,
        connected: true,
        polling: true,
        bot: { id: '999888777', username: 'joy_test_bot', firstName: 'JOY Test Bot' },
        pairing: {
          confirmed: true,
          pairingId: 'pair_acp_1',
          senderLabel: '@filmmaker',
          challenge: { status: 'idle' },
        },
      }),
    );
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TelegramConnection
          defaultOpen
          activeRoute={{
            kind: 'acp',
            label: 'Qwen Code · Qwen3.8-Flash (ACP · replies-only)',
            readiness: 'ready',
            detail:
              'Ready for per-conversation Telegram continuation in replies-only mode (no remote edits or tools). Replies may use your local agent account quota.',
          }}
        />,
      );
      await Promise.resolve();
    });

    const routeLine = container.querySelector('[data-testid="telegram-active-route"]');
    expect(routeLine?.textContent).toContain('Qwen Code · Qwen3.8-Flash (ACP · replies-only)');
    expect(routeLine?.textContent).toContain('Ready');
    const disclosure = container.querySelector('[data-testid="telegram-data-disclosure"]');
    expect(disclosure?.textContent).toContain('Qwen Code · Qwen3.8-Flash (ACP · replies-only)');
    expect(disclosure?.textContent).toContain('tools disabled');
    expect(disclosure?.textContent).toContain('local agent account quota');
    expect(disclosure?.textContent).not.toContain('no tested model selected yet');

    // Unavailable ACP route explains why cleanly
    await act(async () => {
      root?.render(
        <TelegramConnection
          defaultOpen
          activeRoute={{
            kind: 'acp',
            label: 'Qwen Code · Qwen3.8-Flash (ACP · replies-only)',
            readiness: 'needs-auth',
            detail: 'Sign in to Qwen Code before sharing conversations to Telegram.',
          }}
        />,
      );
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="telegram-active-route"]')?.textContent).toContain(
      'Sign-in required',
    );
    expect(container.querySelector('[data-testid="telegram-active-route"]')?.textContent).toContain(
      'Sign in to Qwen Code',
    );
  });
});
