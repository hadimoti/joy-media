// @vitest-environment jsdom
import { Fragment, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIGN_IN_WAIT_MS, createConnectionDescriptor } from '@joy-media/provider-sdk';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { AppDialogHost } from './AppDialogs.js';
import { JoyAgentSettingsDialog } from './JoyAgentSettingsDialog.js';
import { ProviderSignInPanel } from './ProviderSignInPanel.js';
import type { JoyAgentEngineClient } from './joy-agent/engine-client.js';
import { AgentRunUsageLedger, TransferControlGuard } from './joy-agent/transfer-controls.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RISK_NOTICE =
  'Sign-in uses a public app ID from another tool, and the provider may stop it at any time. An API key is the dependable way to connect.';

describe('ProviderSignInPanel', () => {
  const global = globalThis as { window?: unknown };
  const originalWindow = window;
  const originalDesktopBridge = originalWindow.joyDesktop;
  let root: Root | undefined;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
  });

  afterEach(() => {
    if (root !== undefined) act(() => root?.unmount());
    root = undefined;
    container.remove();
    if (originalDesktopBridge === undefined) delete originalWindow.joyDesktop;
    else originalWindow.joyDesktop = originalDesktopBridge;
    global.window = originalWindow;
    vi.restoreAllMocks();
  });

  function installDesktopBridge(host?: Window) {
    const invoke = vi
      .fn()
      .mockImplementation(async (channel: string, request?: { provider?: string }) => {
        if (channel === 'desktop.provider-profile.sign-in') {
          return {
            id: 'profile-' + (request?.provider ?? 'unknown'),
            provider: request?.provider ?? 'xai',
            baseUrl: 'https://api.x.ai/v1',
            modelId: 'grok-model',
          };
        }
        if (channel === 'desktop.provider.models') {
          const draft = (request as { draft?: { provider?: string } } | undefined)?.draft;
          if (draft?.provider === 'kimi') {
            return [{ id: 'moonshot-v1-8k', name: 'moonshot-v1-8k' }];
          }
          if (draft?.provider === 'xai') {
            return [{ id: 'grok-model', name: 'grok-model' }];
          }
          return [];
        }
        if (channel === 'desktop.provider-profile.save') {
          return {
            id: 'profile-saved',
            provider: request?.provider ?? 'xai',
            baseUrl: 'https://api.x.ai/v1',
            modelId: 'grok-model',
          };
        }
        return undefined;
      });
    const joyDesktop = {
      channels: [
        'desktop.provider-profile.sign-in',
        'desktop.provider-profile.save',
        'desktop.provider.models',
      ],
      invoke,
    };
    global.window = host === undefined ? { joyDesktop } : Object.assign(host, { joyDesktop });
    return invoke;
  }

  async function mount(
    onSignedIn = vi.fn(),
    onSaved = vi.fn(),
    signedInProviderIds?: readonly string[],
  ): Promise<void> {
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ProviderSignInPanel
          onSignedIn={onSignedIn}
          onSaved={onSaved}
          signedInProviderIds={signedInProviderIds}
        />,
      );
    });
  }

  async function openAccordion(provider: string): Promise<void> {
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle ' + provider + ' connection routes"]',
    );
    if (button === null) throw new Error('Expected ' + provider + ' route accordion');
    await act(async () => button.click());
  }

  function route(provider: string, name: 'API-key' | 'OAuth'): HTMLElement {
    const element = container.querySelector<HTMLElement>(
      'section[aria-label="' + provider + ' ' + name + ' route"]',
    );
    if (element === null) throw new Error('Expected ' + provider + ' ' + name + ' route');
    return element;
  }

  function setInputValue(input: HTMLInputElement, value: string): void {
    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    nativeValueSetter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  it('renders Connections Hub safely on non-desktop web hosts while guarding Electron browser OAuth accordions (AI-01 R2 Defect 1)', async () => {
    global.window = undefined;
    const markup = renderToStaticMarkup(<ProviderSignInPanel onSignedIn={() => undefined} />);
    expect(markup).toContain('Connections Hub');
    expect(markup).toContain('1 endpoint');
    expect(markup).not.toContain('Toggle ChatGPT connection routes');
    expect(markup).not.toContain('Toggle Kimi connection routes');

    // Interactive category filters work on web hosts (window present without joyDesktop)
    global.window = originalWindow;
    if (typeof global.window === 'object' && global.window !== null) {
      delete (global.window as { joyDesktop?: unknown }).joyDesktop;
    }
    root = createRoot(container);
    await act(async () => {
      root?.render(<ProviderSignInPanel onSignedIn={() => undefined} />);
    });
    const hubTrigger = container.querySelector<HTMLButtonElement>(
      '.joy-connections-hub-accordion > .joy-accordion-trigger',
    );
    expect(hubTrigger).not.toBeNull();
    await act(async () => hubTrigger?.click());
    expect(container.textContent).toContain('Local loopback model runtime');
    const localFilterBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('.joy-connections-category-filters button'),
    ].find((b) => b.textContent?.trim() === 'Local endpoints');
    expect(localFilterBtn).toBeDefined();
    await act(async () => localFilterBtn?.click());
    expect(container.querySelector('section[aria-label="Local model endpoints"]')).not.toBeNull();
    expect(container.querySelector('section[aria-label="API-key connections (BYOK)"]')).toBeNull();
  });

  it('shows only the three OAuth provider accordions and no API-key-only provider', () => {
    global.window = { joyDesktop: {} };
    const markup = renderToStaticMarkup(<ProviderSignInPanel onSignedIn={() => undefined} />);
    const headers = [
      'Toggle ChatGPT connection routes',
      'Toggle Kimi connection routes',
      'Toggle xAI connection routes',
    ];
    const positions = headers.map((header) => markup.indexOf(header));

    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((first, second) => first - second));
    expect(markup).not.toContain('MiniMax');
    expect(markup).not.toContain('OpenRouter');
    expect(markup).not.toContain('DeepSeek');
  });

  it('connects every provider accordion trigger to its route content', async () => {
    global.window = { joyDesktop: {} };
    await mount();

    const triggers = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '.joy-accordion-trigger[aria-controls^="joy-provider-routes-"]',
      ),
    ];
    expect(triggers).toHaveLength(3);

    for (const trigger of triggers) await act(async () => trigger.click());

    for (const trigger of triggers) {
      const contentId = trigger.getAttribute('aria-controls');
      expect(contentId).not.toBeNull();
      expect(contentId === null ? null : document.getElementById(contentId)).not.toBeNull();
    }
  });

  it('shows the API key as the main route for every provider, with the sign-in second (T-F09)', async () => {
    installDesktopBridge();
    await mount();

    for (const provider of ['ChatGPT', 'Kimi', 'xAI']) {
      await openAccordion(provider);
      const signInRoute = route(provider, 'OAuth');
      expect(signInRoute.querySelector('h4')?.textContent).toBe('Sign-in');
      expect(signInRoute.querySelector('button')?.textContent?.trim()).toBe(
        'Sign in with ' + provider,
      );
      // The sign-in is the quiet second route: a secondary button, not the gold action.
      expect(signInRoute.querySelector('button')?.className).toContain('button-secondary');
      expect(route(provider, 'API-key').querySelector('h4')?.textContent).toBe('API key');

      const card = container
        .querySelector('button[aria-label="Toggle ' + provider + ' connection routes"]')
        ?.closest('.joy-accordion-item');
      expect(
        [...(card?.querySelectorAll('section[aria-label$="route"]') ?? [])].map((section) =>
          section.getAttribute('aria-label'),
        ),
      ).toEqual([provider + ' API-key route', provider + ' OAuth route']);
      expect(
        container.querySelector('button[aria-label="Toggle ' + provider + ' sign-in route"]'),
      ).toBeNull();
    }
  });

  it('shows the risk notice under the sign-in button of every OAuth route (T-F09)', async () => {
    installDesktopBridge();
    await mount();

    for (const provider of ['ChatGPT', 'Kimi', 'xAI']) await openAccordion(provider);

    for (const provider of ['ChatGPT', 'Kimi', 'xAI']) {
      const signInButton = route(provider, 'OAuth').querySelector('button');
      expect(signInButton?.nextElementSibling?.tagName).toBe('P');
      expect(signInButton?.nextElementSibling?.textContent).toBe(RISK_NOTICE);
    }
    expect(
      [...container.querySelectorAll('p')].filter(
        (paragraph) => paragraph.textContent === RISK_NOTICE,
      ),
    ).toHaveLength(3);
  });

  it('shows "Signed in." and "Sign in again" only on the route whose provider has a saved profile', async () => {
    installDesktopBridge();
    await mount(vi.fn(), vi.fn(), ['kimi']);

    for (const provider of ['ChatGPT', 'Kimi', 'xAI']) await openAccordion(provider);

    const kimiRoute = route('Kimi', 'OAuth');
    expect(kimiRoute.querySelector('.joy-provider-signed-in')?.textContent).toBe('Signed in.');
    expect(kimiRoute.querySelector('button')?.textContent?.trim()).toBe('Sign in again');
    expect(route('ChatGPT', 'OAuth').querySelector('.joy-provider-signed-in')).toBeNull();
    expect(route('ChatGPT', 'OAuth').querySelector('button')?.textContent?.trim()).toBe(
      'Sign in with ChatGPT',
    );
    expect(route('xAI', 'OAuth').querySelector('button')?.textContent?.trim()).toBe(
      'Sign in with xAI',
    );
    expect(container.textContent?.match(/Signed in\./g)).toHaveLength(1);
  });

  it('keeps the sign-in button and its risk notice in place when the provider is signed in', async () => {
    installDesktopBridge();
    await mount(vi.fn(), vi.fn(), ['xai']);
    await openAccordion('xAI');

    const signInButton = route('xAI', 'OAuth').querySelector('button');
    expect(signInButton?.className).toContain('button-secondary');
    expect(signInButton?.disabled).toBe(false);
    expect(signInButton?.nextElementSibling?.textContent).toBe(RISK_NOTICE);
  });

  it('starts the sign-in from "Sign in again" with the same action as before', async () => {
    const invoke = installDesktopBridge();
    const onSignedIn = vi.fn();
    await mount(onSignedIn, vi.fn(), ['kimi']);
    await openAccordion('Kimi');

    const button = route('Kimi', 'OAuth').querySelector<HTMLButtonElement>('button');
    await act(async () => button?.click());

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.sign-in', { provider: 'kimi' });
    expect(onSignedIn).toHaveBeenCalledTimes(1);
  });

  it('says on the ChatGPT card that an OpenAI API key is billed separately (T-F09)', async () => {
    installDesktopBridge();
    await mount();

    await openAccordion('ChatGPT');

    expect(route('ChatGPT', 'API-key').textContent).toContain(
      'An OpenAI API key is billed separately from ChatGPT.',
    );
  });

  it('gives every key route a "Get a key" and an "API docs" link that open the right pages (T-F09)', async () => {
    installDesktopBridge();
    await mount();

    for (const provider of ['ChatGPT', 'Kimi', 'xAI']) await openAccordion(provider);

    const expected = {
      ChatGPT: ['https://platform.openai.com/api-keys', 'https://developers.openai.com'],
      Kimi: [
        'https://platform.kimi.ai/console/api-keys',
        'https://platform.kimi.ai/docs/guide/start-using-kimi-api',
      ],
      xAI: ['https://console.x.ai', 'https://docs.x.ai/docs/api-reference'],
    } as const;
    for (const provider of ['ChatGPT', 'Kimi', 'xAI'] as const) {
      const links = [...route(provider, 'API-key').querySelectorAll<HTMLAnchorElement>('a')];
      expect(links.map((link) => link.textContent)).toEqual(['Get a key', 'API docs']);
      expect(links.map((link) => link.getAttribute('href'))).toEqual(expected[provider]);
      for (const link of links) {
        expect(link.target).toBe('_blank');
        expect(link.rel).toBe('noreferrer');
      }
    }
  });

  it('follows the Kimi region choice in its key and docs links (T-F09)', async () => {
    installDesktopBridge();
    await mount();
    await openAccordion('Kimi');

    const select = route('Kimi', 'API-key').querySelector<HTMLSelectElement>('select');
    if (select === null) throw new Error('Expected the Kimi region select');
    select.value = 'china';
    await act(async () => select.dispatchEvent(new Event('change', { bubbles: true })));

    expect(
      [...route('Kimi', 'API-key').querySelectorAll<HTMLAnchorElement>('a')].map((link) =>
        link.getAttribute('href'),
      ),
    ).toEqual([
      'https://platform.kimi.com/console/api-keys',
      'https://platform.kimi.com/docs/get-api-key',
    ]);
  });

  it('keeps no MiniMax sign-in route in the panel (D23)', async () => {
    installDesktopBridge();
    await mount();
    expect(container.textContent).not.toContain('MiniMax');
    expect(container.querySelector('[aria-label^="MiniMax"]')).toBeNull();
  });

  it('says on the ChatGPT card that the sign-in cannot make pictures, and on no other card', async () => {
    installDesktopBridge();
    await mount();

    for (const provider of ['ChatGPT', 'Kimi', 'xAI']) await openAccordion(provider);

    const note = 'ChatGPT sign-in cannot make pictures. Use MiniMax or an API key.';
    const chatGptCard = container
      .querySelector('button[aria-label="Toggle ChatGPT connection routes"]')
      ?.closest('.joy-accordion-item');
    expect(chatGptCard?.textContent).toContain(note);
    expect(
      [...container.querySelectorAll('p')].filter((paragraph) => paragraph.textContent === note),
    ).toHaveLength(1);
    expect(container.textContent).not.toContain('Kimi cannot make');
    expect(container.textContent).not.toContain('xAI cannot make');
    expect(container.textContent).not.toContain('Can make:');
  });

  it('signs in with xAI from the primary route and reports the result there', async () => {
    const invoke = installDesktopBridge();
    const onSignedIn = vi.fn();
    await mount(onSignedIn);
    await openAccordion('xAI');

    const button = route('xAI', 'OAuth').querySelector<HTMLButtonElement>('button');
    if (button === null) throw new Error('Expected the xAI sign-in button');
    await act(async () => {
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.sign-in', { provider: 'xai' });
    expect(onSignedIn).toHaveBeenCalledWith(expect.objectContaining({ provider: 'xai' }));
    expect(route('xAI', 'OAuth').querySelector('[role="status"]')?.textContent).toBe(
      'Signed in to xAI.',
    );
    expect(route('xAI', 'API-key').querySelector('[role="status"]')).toBeNull();
  });

  it('shows a failed xAI sign-in inside the primary route', async () => {
    const invoke = installDesktopBridge();
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.sign-in') {
        throw new Error('xAI sign-in was refused.');
      }
      return undefined;
    });
    const onSignedIn = vi.fn();
    await mount(onSignedIn);
    await openAccordion('xAI');

    const button = route('xAI', 'OAuth').querySelector<HTMLButtonElement>('button');
    if (button === null) throw new Error('Expected the xAI sign-in button');
    await act(async () => {
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(onSignedIn).not.toHaveBeenCalled();
    expect(route('xAI', 'OAuth').querySelector('[role="status"]')?.textContent).toBe(
      'xAI sign-in was refused.',
    );
    expect(route('xAI', 'API-key').querySelector('[role="status"]')).toBeNull();
  });

  it('shows the timeout message with a way to start again when the sign-in wait runs out', async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const invoke = installDesktopBridge();
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.sign-in') {
        clock += SIGN_IN_WAIT_MS;
        throw new Error('xAI device authorization timed out.');
      }
      return undefined;
    });
    const onSignedIn = vi.fn();
    await mount(onSignedIn);
    await openAccordion('xAI');

    const button = route('xAI', 'OAuth').querySelector<HTMLButtonElement>('button');
    if (button === null) throw new Error('Expected the xAI sign-in button');
    await act(async () => {
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(onSignedIn).not.toHaveBeenCalled();
    expect(route('xAI', 'OAuth').querySelector('[role="status"]')?.textContent).toBe(
      'The xAI sign-in ran out of time. Sign in again to start over.',
    );
    expect(route('xAI', 'OAuth').querySelector<HTMLButtonElement>('button')?.disabled).toBe(false);
  });

  it('uses only API-key regions for the API-key route and keeps OAuth-only bases out of it', async () => {
    installDesktopBridge();
    await mount();

    for (const provider of ['ChatGPT', 'Kimi', 'xAI']) await openAccordion(provider);

    const expectedBases = [
      ['Kimi', 'https://api.moonshot.ai/v1'],
      ['xAI', 'https://api.x.ai/v1'],
    ] as const;
    const expectedKeyUrls = {
      Kimi: 'https://platform.kimi.ai/console/api-keys',
      xAI: 'https://console.x.ai',
    };
    for (const [provider, baseUrl] of expectedBases) {
      expect(
        route(provider, 'API-key').querySelector<HTMLInputElement>('input[readonly]')?.value,
      ).toBe(baseUrl);
      const keyLink = route(provider, 'API-key').querySelector<HTMLAnchorElement>('a');
      expect(keyLink?.getAttribute('href')).toBe(expectedKeyUrls[provider]);
      expect(keyLink?.target).toBe('_blank');
    }

    const chatGptKeyRoute = route('ChatGPT', 'API-key');
    expect(chatGptKeyRoute.querySelector('input[type="password"]')).toBeNull();

    const kimiKeyRoute = route('Kimi', 'API-key');
    expect(kimiKeyRoute.textContent).not.toContain('https://api.kimi.ai/coding/v1');
    const kimiRegionSelect = kimiKeyRoute.querySelector<HTMLSelectElement>(
      'select[aria-label="Kimi API key region"]',
    );
    expect([...(kimiRegionSelect?.options ?? [])].map((option) => option.value)).toEqual([
      'international',
      'china',
    ]);

    const xaiKeyRoute = route('xAI', 'API-key');
    expect(xaiKeyRoute.textContent).not.toContain('https://cli-chat-proxy.grok.com/v1');
    expect(xaiKeyRoute.querySelector('select[aria-label="xAI API key region"]')).toBeNull();
    expect(xaiKeyRoute.querySelector('select[aria-label="xAI Model ID"]')).not.toBeNull();
    expect(xaiKeyRoute.querySelectorAll('input[readonly]')).toHaveLength(1);
  });

  it('saves the selected provider and region through the desktop bridge without logging the key', async () => {
    const invoke = installDesktopBridge();
    const onSaved = vi.fn();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await mount(vi.fn(), onSaved);
    const cases: readonly {
      readonly provider: string;
      readonly id: string;
      readonly region?: string;
      readonly baseUrl: string;
      readonly modelId: string;
    }[] = [
      {
        provider: 'Kimi',
        id: 'kimi',
        baseUrl: 'https://api.moonshot.ai/v1',
        modelId: 'moonshot-v1-8k',
      },
      {
        provider: 'xAI',
        id: 'xai',
        baseUrl: 'https://api.x.ai/v1',
        modelId: 'grok-model',
      },
    ];

    for (let index = 0; index < cases.length; index += 1) {
      const item = cases[index]!;
      await openAccordion(item.provider);
      if (item.region !== undefined) {
        const region = route(item.provider, 'API-key').querySelector<HTMLSelectElement>(
          'select[aria-label="' + item.provider + ' API key region"]',
        );
        if (region === null) throw new Error('Expected ' + item.provider + ' API key region');
        region.value = item.region;
        await act(async () => region.dispatchEvent(new Event('change', { bubbles: true })));
      }

      const key = route(item.provider, 'API-key').querySelector<HTMLInputElement>(
        'input[aria-label="' + item.provider + ' API key"]',
      );
      const model = route(item.provider, 'API-key').querySelector<HTMLSelectElement>(
        'select[aria-label="' + item.provider + ' Model ID"]',
      );
      const fetchBtn = route(item.provider, 'API-key').querySelector<HTMLButtonElement>(
        'button[aria-label="Fetch ' + item.provider + ' models"]',
      );
      const save = [...route(item.provider, 'API-key').querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Save API key',
      );
      if (key === null || model === null || fetchBtn === null || save === undefined)
        throw new Error('Expected ' + item.provider + ' API key form');
      await act(async () => {
        setInputValue(key, 'secret-test-key');
      });
      await act(async () => {
        fetchBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(model.value).toBe(item.modelId);
      await act(async () => {
        save.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.save', {
        provider: item.id,
        baseUrl: item.baseUrl,
        modelId: item.modelId,
        cachedModels: [item.modelId],
        apiKey: 'secret-test-key',
      });
      expect(key.value).toBe('');
    }

    expect(onSaved).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('secret-test-key');
    expect(consoleLog).not.toHaveBeenCalled();
  });

  it('refuses to save an API key until a model ID is entered', async () => {
    const invoke = installDesktopBridge();
    await mount();
    await openAccordion('Kimi');

    const key = route('Kimi', 'API-key').querySelector<HTMLInputElement>(
      'input[aria-label="Kimi API key"]',
    );
    const save = [...route('Kimi', 'API-key').querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Save API key',
    );
    if (key === null || save === undefined) throw new Error('Expected Kimi key form');
    await act(async () => setInputValue(key, 'key-without-model'));

    await act(async () => save.click());

    expect(route('Kimi', 'API-key').textContent).toContain('Enter a model ID before saving.');
    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.save', expect.anything());
  });

  it('clears a synthetic API key when its route is closed before save', async () => {
    const invoke = installDesktopBridge();
    await mount();
    await openAccordion('Kimi');

    const key = route('Kimi', 'API-key').querySelector<HTMLInputElement>(
      'input[aria-label="Kimi API key"]',
    );
    if (key === null) throw new Error('Expected Kimi API key field');
    await act(async () => setInputValue(key, 'synthetic-unsaved-key-canary'));
    expect(key.value).toBe('synthetic-unsaved-key-canary');

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Kimi connection routes"]',
    );
    if (toggle === null) throw new Error('Expected Kimi routes toggle');
    await act(async () => toggle.click());

    expect(container.textContent).not.toContain('synthetic-unsaved-key-canary');
    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.save', expect.anything());
    await act(async () => toggle.click());
    const reopened = route('Kimi', 'API-key').querySelector<HTMLInputElement>(
      'input[aria-label="Kimi API key"]',
    );
    expect(reopened?.value).toBe('');
  });

  it('renders Connections Hub categories, model/effort controls, 6 modalities, disclosures, logout/delete actions, transfer privacy, and per-run cost summary without JOY account login (AI-01-T3)', async () => {
    installDesktopBridge();
    const onSelectModel = vi.fn();
    const onSelectEffort = vi.fn();
    const onLogout = vi.fn();
    const onDeleteCredentials = vi.fn();
    const onToggleFullOriginal = vi.fn();
    const onRevokeTransfers = vi.fn();

    const guard = new TransferControlGuard({
      runId: 'run-ui-1',
      projectId: 'proj-ui-1',
      allowRemoteTransfer: true,
    });
    guard.authorizeAndRecordTransfer({
      runId: 'run-ui-1',
      host: 'api.openai.com',
      modality: 'frame',
      payloadKind: 'excerpt',
      bytes: 16_384,
      assetIds: ['asset-a'],
      now: '2026-12-09T14:00:00.000Z',
    });

    const ledger = new AgentRunUsageLedger();
    ledger.recordJobDispatch({
      runId: 'run-ui-1',
      requestId: 'req-1',
      idempotencyKey: 'idem-1',
      connectionId: 'openai-byok',
      routeKind: 'paid',
      capability: 'image',
      modelId: 'gpt-4o',
      estimatedCostUsd: 0.05,
      outcome: 'succeeded',
    });
    // Retry keeps billableJobs at 1
    ledger.recordJobDispatch({
      runId: 'run-ui-1',
      requestId: 'req-2',
      idempotencyKey: 'idem-1',
      connectionId: 'openai-byok',
      routeKind: 'paid',
      capability: 'image',
      modelId: 'gpt-4o',
      estimatedCostUsd: 0.05,
      outcome: 'succeeded',
    });

    const connections = [
      createConnectionDescriptor({
        id: 'openai-byok',
        category: 'api-key',
        routeKind: 'api-key',
        providerId: 'openai',
        displayName: 'OpenAI Key',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-4o',
        availableModels: ['gpt-4o', 'gpt-4.1'],
        effort: 'medium',
        advertisedCapabilities: ['text', 'speech', 'image', 'search'],
      }),
      createConnectionDescriptor({
        id: 'chatgpt-oauth',
        category: 'subscription-oauth',
        routeKind: 'oauth',
        providerId: 'chatgpt',
        displayName: 'ChatGPT Plus',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-5-codex',
        availableModels: ['gpt-5-codex', 'o3'],
        effort: 'high',
        advertisedCapabilities: ['text', 'search'],
      }),
      createConnectionDescriptor({
        id: 'local-ollama',
        category: 'local-endpoint',
        routeKind: 'local-loopback',
        providerId: 'openai-compatible',
        displayName: 'Local Ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'qwen2.5:7b',
        availableModels: ['qwen2.5:7b'],
        effort: 'low',
        advertisedCapabilities: ['text'],
      }),
    ];

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ProviderSignInPanel
          onSignedIn={vi.fn()}
          connectionsHub={{
            connections,
            selectedConnectionId: 'chatgpt-oauth',
            onSelectConnection: vi.fn(),
            onSelectModel,
            onSelectEffort,
            onLogout,
            onDeleteCredentials,
            transferSummary: guard.getSummary(),
            transferRecords: guard.getTransferRecords(),
            onToggleFullOriginal,
            onRevokeTransfers,
            usageSummary: ledger.getRunSummary('run-ui-1'),
          }}
        />,
      );
    });

    const hubTrigger = container.querySelector<HTMLButtonElement>(
      '.joy-connections-hub-accordion > .joy-accordion-trigger',
    );
    expect(hubTrigger).not.toBeNull();
    await act(async () => hubTrigger?.click());

    const hub = container.querySelector<HTMLElement>('.joy-connections-hub');
    expect(hub).not.toBeNull();
    expect(hub?.getAttribute('dir')).toBe('ltr');
    expect(hub?.textContent).not.toMatch(/JOY Account|Community login|Joy Pro/i);

    // Three separate categories
    expect(
      container.querySelector('section[aria-label="API-key connections (BYOK)"]')?.textContent,
    ).toContain('OpenAI Key');
    expect(
      container.querySelector('section[aria-label="Subscription, OAuth, and CLI connections"]')
        ?.textContent,
    ).toContain('ChatGPT Plus');
    expect(
      container.querySelector('section[aria-label="Local model endpoints"]')?.textContent,
    ).toContain('Local Ollama');

    // All 6 modality badges rendered with explicit unavailable reasons
    const chatGptCard = container.querySelector('article[data-connection-id="chatgpt-oauth"]');
    expect(chatGptCard?.querySelectorAll('[data-modality]')).toHaveLength(6);
    expect(chatGptCard?.textContent).toContain('OpenAI refuses image and video tools');

    // Model and effort selectors work
    const modelSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="OpenAI Key model"]',
    );
    if (modelSelect === null) throw new Error('Expected OpenAI Key model selector');
    modelSelect.value = 'gpt-4.1';
    await act(async () => modelSelect.dispatchEvent(new Event('change', { bubbles: true })));
    expect(onSelectModel).toHaveBeenCalledWith('openai-byok', 'gpt-4.1');

    const effortSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="OpenAI Key effort level"]',
    );
    if (effortSelect === null) throw new Error('Expected OpenAI Key effort selector');
    effortSelect.value = 'high';
    await act(async () => effortSelect.dispatchEvent(new Event('change', { bubbles: true })));
    expect(onSelectEffort).toHaveBeenCalledWith('openai-byok', 'high');

    // Logout & delete credentials buttons
    const logoutBtn = [...(chatGptCard?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent?.trim() === 'Log out',
    );
    await act(async () => logoutBtn?.click());
    expect(onLogout).toHaveBeenCalledWith('chatgpt-oauth');

    const openAiCard = container.querySelector('article[data-connection-id="openai-byok"]');
    const deleteBtn = [...(openAiCard?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent?.trim() === 'Delete credentials',
    );
    await act(async () => deleteBtn?.click());
    expect(onDeleteCredentials).toHaveBeenCalledWith('openai-byok');

    // Excerpt-by-default & transfer controls + usage ledger visible
    const transferPanel = container.querySelector(
      'section[aria-label="Transfer controls and privacy"]',
    );
    expect(transferPanel?.textContent).toContain('Excerpt-only by default');
    expect(transferPanel?.textContent).toContain('api.openai.com');
    expect(transferPanel?.textContent).toContain('16.0 KiB');

    const optInCheckbox = transferPanel?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(optInCheckbox?.checked).toBe(false);
    await act(async () => optInCheckbox?.click());
    expect(onToggleFullOriginal).toHaveBeenCalledWith(true);

    const revokeBtn = [...(transferPanel?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent?.trim() === 'Revoke transfer consent',
    );
    await act(async () => revokeBtn?.click());
    expect(onRevokeTransfers).toHaveBeenCalledTimes(1);

    const usagePanel = container.querySelector(
      'section[aria-label="Per-run usage and cost ledger"]',
    );
    expect(usagePanel?.textContent).toContain('1 billable job');
    expect(usagePanel?.textContent).toContain('1 retry');
    expect(usagePanel?.textContent).toContain('$0.05');
  });

  it('mounts ConnectionsHubView inside JoyAgentSettingsDialog on both desktop and web hosts with LTR layout and transfer controls (AI-01 R2 Defect 1)', async () => {
    const fakeEngineClient: JoyAgentEngineClient = {
      configure: vi.fn().mockResolvedValue({
        provider: 'openrouter',
        modelId: 'openrouter/verified-model',
        capability: 'tool-loop',
      }),
      testConnection: vi.fn().mockResolvedValue({
        provider: 'openrouter',
        modelId: 'openrouter/verified-model',
        capability: 'tool-loop',
      }),
      probeMediaCapabilities: vi.fn().mockResolvedValue({
        modelId: 'openrouter/verified-model',
        image: 'supported',
        audio: 'unavailable',
        video: 'supported',
        modalities: ['image', 'video'],
      }),
      startRun: vi.fn(),
      cancel: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn(),
      dispose: vi.fn(),
      getStatus: () => ({
        provider: 'openrouter',
        modelId: 'openrouter/verified-model',
        capability: 'tool-loop',
      }),
      getMediaCapabilities: () => undefined,
      registerObservationReviewLease: vi.fn(),
      sendApprovedImageObservation: vi.fn(),
    } as unknown as JoyAgentEngineClient;

    // 1. Desktop host inside JoyAgentSettingsDialog
    installDesktopBridge(originalWindow);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Fragment>
          <JoyAgentSettingsDialog
            policy={DEFAULT_AGENT_POLICY}
            onPolicyChange={vi.fn()}
            engineClient={fakeEngineClient}
            status={{
              provider: 'openrouter',
              modelId: 'openrouter/verified-model',
              capability: 'tool-loop',
            }}
            onClose={vi.fn()}
          />
          <AppDialogHost />
        </Fragment>,
      );
      await Promise.resolve();
    });

    const desktopHubTrigger = container.querySelector<HTMLButtonElement>(
      '.joy-connections-hub-accordion > .joy-accordion-trigger',
    );
    expect(desktopHubTrigger).not.toBeNull();
    await act(async () => desktopHubTrigger?.click());

    const desktopHub = container.querySelector<HTMLElement>('.joy-connections-hub');
    expect(desktopHub).not.toBeNull();
    expect(desktopHub?.getAttribute('dir')).toBe('ltr');
    expect(desktopHub?.textContent).toContain('Local loopback model runtime');
    expect(
      container.querySelector('section[aria-label="Transfer controls and privacy"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('section[aria-label="Per-run usage and cost ledger"]'),
    ).not.toBeNull();

    // Toggle full-original transfer opt-in then revoke inside live dialog wiring
    const transferOptIn = container.querySelector<HTMLInputElement>(
      'section[aria-label="Transfer controls and privacy"] input[type="checkbox"]',
    );
    expect(transferOptIn).not.toBeNull();
    expect(transferOptIn?.checked).toBe(false);
    await act(async () => transferOptIn?.click());
    expect(transferOptIn?.checked).toBe(true);

    const revokeBtn = [
      ...container.querySelectorAll<HTMLButtonElement>(
        'section[aria-label="Transfer controls and privacy"] button',
      ),
    ].find((b) => b.textContent?.trim() === 'Revoke transfer consent');
    expect(revokeBtn).toBeDefined();
    await act(async () => revokeBtn?.click());
    expect(
      container.querySelector('section[aria-label="Transfer controls and privacy"]')?.textContent,
    ).toContain('Transfer consent revoked');

    // 2. Web / non-desktop host (window present without joyDesktop) inside JoyAgentSettingsDialog
    await act(async () => root?.unmount());
    delete (global.window as { joyDesktop?: unknown }).joyDesktop;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Fragment>
          <JoyAgentSettingsDialog
            policy={DEFAULT_AGENT_POLICY}
            onPolicyChange={vi.fn()}
            engineClient={fakeEngineClient}
            onClose={vi.fn()}
          />
          <AppDialogHost />
        </Fragment>,
      );
      await Promise.resolve();
    });

    const webHubTrigger = container.querySelector<HTMLButtonElement>(
      '.joy-connections-hub-accordion > .joy-accordion-trigger',
    );
    expect(webHubTrigger).not.toBeNull();
    await act(async () => webHubTrigger?.click());

    const webHub = container.querySelector<HTMLElement>('.joy-connections-hub');
    expect(webHub).not.toBeNull();
    expect(webHub?.getAttribute('dir')).toBe('ltr');
    expect(webHub?.textContent).toContain('Local loopback model runtime');
    expect(container.querySelector('.joy-provider-signin-panel button[aria-controls]')).toBeNull();
  });
});
