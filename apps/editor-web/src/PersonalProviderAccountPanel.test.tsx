// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PersonalProviderAccountPanel,
  type PersonalProviderAccountEntry,
} from './PersonalProviderAccountPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('PersonalProviderAccountPanel (PA-U-01 / PA-U-04)', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('keeps ChatGPT sign-in separate, separates OAuth/credit disclosures, disables HOLD connectors, and routes account controls cleanly', () => {
    const providers: PersonalProviderAccountEntry[] = [
      {
        providerId: 'runway-hold',
        displayName: 'Runway (PA-FR HOLD)',
        status: 'hold-disabled',
        accounts: [],
        oauthDisclosure: 'OAuth disabled while provider eligibility is on HOLD.',
        creditDisclosure: 'No credit spending authorized.',
        reason: 'Connector disabled under PA-FR-04 HOLD decision.',
      },
      {
        providerId: 'generic-personal',
        displayName: 'Personal Media Studio · استودیو شخصی',
        status: 'connected',
        activeAccountRefId: 'acct-1',
        accounts: [
          {
            accountRefId: 'acct-1',
            workspaceLabel: 'Studio A',
            connectionGeneration: 2,
            creditClass: 'personal-paid',
          },
          {
            accountRefId: 'acct-2',
            workspaceLabel: 'Studio B',
            connectionGeneration: 1,
            creditClass: 'personal-paid',
          },
        ],
        oauthDisclosure: 'Scoped to media generation jobs only.',
        creditDisclosure: 'Generation charges use personal credits shown before approval.',
      },
    ];

    const onConnect = vi.fn();
    const onRefresh = vi.fn();
    const onReconnect = vi.fn();
    const onSwitchAccount = vi.fn();
    const onDisconnect = vi.fn();

    act(() => {
      root.render(
        <PersonalProviderAccountPanel
          providers={providers}
          onConnect={onConnect}
          onRefresh={onRefresh}
          onReconnect={onReconnect}
          onSwitchAccount={onSwitchAccount}
          onDisconnect={onDisconnect}
        />,
      );
    });

    expect(host.querySelector('[data-testid="personal-provider-account-panel"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-provider-status="hold-disabled"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="pa-chatgpt-separation-note"]')?.textContent).toMatch(
      /separate.*ChatGPT/i,
    );

    // HOLD connector stays strictly disabled and cannot connect.
    const holdBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="pa-provider-connect-runway-hold"]',
    )!;
    expect(holdBtn.disabled).toBe(true);
    act(() => holdBtn.click());
    expect(onConnect).not.toHaveBeenCalled();

    // OAuth and credit disclosures stay distinct.
    expect(
      host.querySelector('[data-testid="pa-oauth-disclosure-generic-personal"]')?.textContent,
    ).toContain('OAuth:');
    expect(
      host.querySelector('[data-testid="pa-credit-disclosure-generic-personal"]')?.textContent,
    ).toContain('Credits:');

    // Refresh, Reconnect, Disconnect route with exact opaque accountRefId.
    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="pa-provider-refresh-generic-personal"]')!
        .click();
      host
        .querySelector<HTMLButtonElement>('[data-testid="pa-provider-reconnect-generic-personal"]')!
        .click();
      host
        .querySelector<HTMLButtonElement>(
          '[data-testid="pa-provider-disconnect-generic-personal"]',
        )!
        .click();
    });
    expect(onRefresh).toHaveBeenCalledWith('generic-personal', 'acct-1');
    expect(onReconnect).toHaveBeenCalledWith('generic-personal', 'acct-1');
    expect(onDisconnect).toHaveBeenCalledWith('generic-personal', 'acct-1');
  });
});
