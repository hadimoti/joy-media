// @vitest-environment jsdom
import { act, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findRegistryProvider, USAGE_LIMIT_MESSAGE } from '@joy-media/provider-sdk';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { AppDialogHost } from './AppDialogs.js';
import { getAppDialogQueue, settleAppDialog } from './app-dialogs.js';
import { JoyAgentSettingsDialog } from './JoyAgentSettingsDialog.js';
import { acpSelectionStore } from './joy-agent/acp-selection-store.js';
import { resetAcpHarnessesCacheForTests } from './joy-agent/ui/AcpHarnessesAccordion.js';
import type { JoyAgentEngineClient } from './joy-agent/engine-client.js';
import type { ByokSessionStatus, JoyAgentMediaCapabilityReport } from './joy-agent/protocol.js';
import { resetCustomEndpointAcknowledgementsForTests } from './custom-endpoint-acknowledgement.js';
import { SETTINGS_MODELS } from './settings-wording.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const readyStatus: ByokSessionStatus = {
  provider: 'openrouter',
  modelId: 'openrouter/verified-model',
  capability: 'tool-loop',
};

const mediaReport: JoyAgentMediaCapabilityReport = {
  modelId: 'openrouter/verified-model',
  image: 'supported',
  audio: 'unavailable',
  video: 'supported',
  modalities: ['image', 'video'],
};

function client(overrides: Partial<JoyAgentEngineClient> = {}): JoyAgentEngineClient {
  return {
    configure: vi.fn().mockResolvedValue(readyStatus),
    testConnection: vi.fn().mockResolvedValue(readyStatus),
    probeMediaCapabilities: vi.fn().mockResolvedValue(mediaReport),
    startRun: vi.fn(),
    cancel: vi.fn().mockResolvedValue(undefined),
    clear: vi.fn(),
    dispose: vi.fn(),
    getStatus: vi.fn(() => undefined),
    getMediaCapabilities: vi.fn(() => undefined),
    ...overrides,
  } as JoyAgentEngineClient;
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

async function render(
  engineClient: JoyAgentEngineClient,
  status?: ByokSessionStatus,
  onStatusChange?: (status: ByokSessionStatus | undefined) => void,
): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <Fragment>
        <JoyAgentSettingsDialog
          policy={DEFAULT_AGENT_POLICY}
          onPolicyChange={vi.fn()}
          engineClient={engineClient}
          {...(onStatusChange === undefined ? {} : { onStatusChange })}
          {...(status === undefined ? {} : { status })}
          onClose={vi.fn()}
        />
        <AppDialogHost />
      </Fragment>,
    );
  });
  // AI Models cards start closed by default in the redesigned UI; expand the
  // saved-profiles, endpoint, and media accordions so behavior tests can interact with them.
  // Leave "Models found on this service" closed because discovery tests click it open themselves.
  const autoExpandTitles = [
    SETTINGS_MODELS.savedConnections,
    SETTINGS_MODELS.connectionTitle,
    'Media support check',
  ];
  for (const trigger of [
    ...container.querySelectorAll<HTMLButtonElement>('.joy-accordion-trigger'),
  ].filter(
    (candidate) =>
      candidate.getAttribute('aria-expanded') === 'false' &&
      autoExpandTitles.some((title) => candidate.textContent?.includes(title)),
  )) {
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
  }
  return container;
}

/** Clicks the button with this text in the open confirm dialog, then lets the pending sign-out work run. */
async function answerDialog(rendered: HTMLElement, text: string): Promise<void> {
  const button = [
    ...rendered.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
  ].find((candidate) => candidate.textContent === text);
  if (button === undefined) throw new Error(`Expected dialog button "${text}"`);
  await act(async () => {
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function buttonByText(rendered: HTMLElement, text: string): HTMLButtonElement {
  const button = [...rendered.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.textContent?.trim() === text ||
      candidate.querySelector('strong')?.textContent?.trim() === text,
  );
  if (button === undefined) throw new Error(`Expected button "${text}"`);
  return button;
}

async function selectCustomPreset(rendered: HTMLElement): Promise<void> {
  const customPreset = buttonByText(rendered, SETTINGS_MODELS.presetTitle);
  await act(async () => {
    customPreset.click();
    await Promise.resolve();
  });
}

/**
 * No provider is preselected (PLAN-v4 §6d-1 rule 3), so a test that connects picks one first, as the owner does.
 */
async function chooseProvider(rendered: HTMLElement, provider: string): Promise<void> {
  await act(async () => {
    const select = [...rendered.querySelectorAll<HTMLSelectElement>('select')].find((candidate) =>
      [...candidate.options].some((option) => option.value === 'openrouter'),
    );
    if (select === undefined) throw new Error('Expected provider select dropdown');
    select.value = provider;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const nativeValueSetter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  nativeValueSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setModelSelectValue(select: HTMLSelectElement, value: string): void {
  if (![...select.options].some((option) => option.value === value)) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    select.append(option);
  }
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

afterEach(async () => {
  for (const entry of getAppDialogQueue()) settleAppDialog(entry.id, null);
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
  resetCustomEndpointAcknowledgementsForTests();
  acpSelectionStore.select(null);
  resetAcpHarnessesCacheForTests();
  delete (window as { joyDesktop?: unknown }).joyDesktop;
});

function countLeafTextMatches(rendered: HTMLElement, expression: RegExp): number {
  return [...rendered.querySelectorAll<HTMLElement>('*')].filter(
    (element) =>
      expression.test(element.textContent ?? '') &&
      ![...element.children].some((child) => expression.test(child.textContent ?? '')),
  ).length;
}

/**
 * The desktop host, as the connection tests need it: a save returns the profile id, and the list shows what was saved,
 * so the read after a save finds the profile. The key is never part of the list.
 */
function installDesktopBridge(): void {
  let stored: readonly Record<string, unknown>[] = [];
  window.joyDesktop = {
    channels: ['desktop.provider-profile.list', 'desktop.provider-profile.save'],
    invoke: vi.fn().mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === 'desktop.provider-profile.list') return stored;
      if (channel === 'desktop.provider-profile.save') {
        const input = payload as Record<string, unknown>;
        const saved = {
          id: 'prof-test',
          ...input,
          createdAt: '2026-10-28T00:00:00.000Z',
          updatedAt: '2026-10-28T00:00:00.000Z',
        };
        stored = [
          {
            id: 'prof-test',
            provider: input.provider,
            name: input.name,
            baseUrl: input.baseUrl,
            modelId: input.modelId,
            bound: true,
            createdAt: saved.createdAt,
            updatedAt: saved.updatedAt,
          },
        ];
        return saved;
      }
      return undefined;
    }),
  } as unknown as NonNullable<typeof window.joyDesktop>;
}

describe('JOY Agent Settings connection status', () => {
  it('identifies the current settings page as navigation changes', async () => {
    const rendered = await render(client());
    const current = () => rendered.querySelectorAll('nav button[aria-current="page"]');
    expect(current()).toHaveLength(1);
    expect(current()[0]?.textContent?.trim()).toBe('AI models');

    await act(async () => buttonByText(rendered, 'Safety and limits').click());

    expect(current()).toHaveLength(1);
    expect(current()[0]?.textContent?.trim()).toBe('Safety and limits');
  });

  beforeEach(() => {
    installDesktopBridge();
  });
  afterEach(() => {
    delete (window as { joyDesktop?: unknown }).joyDesktop;
  });

  async function connectWithKey(rendered: HTMLElement): Promise<HTMLInputElement> {
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    // The form preselects no provider, so the owner picks one before connecting.
    await chooseProvider(rendered, 'openrouter');
    await act(async () => {
      setInputValue(key, 'connection-test-key');
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });
    return key;
  }

  it('offers API-key providers without retired provider or account-plan prompts', async () => {
    const rendered = await render(client());
    await selectCustomPreset(rendered);

    const providerSelect = [...rendered.querySelectorAll<HTMLSelectElement>('select')].find(
      (select) => [...select.options].some((option) => option.value === 'openrouter'),
    );
    expect(providerSelect).toBeTruthy();
    const options = [...(providerSelect?.options ?? [])].map((option) => option.value);
    expect(options).toEqual(expect.arrayContaining(['openrouter', 'openai-compatible']));
    expect(options).toEqual(
      expect.arrayContaining(['openai', 'claude', 'gemini', 'deepseek', 'minimax']),
    );
    expect(options).not.toContain('kilo');
    expect(options).not.toContain('grok');
    expect(options).not.toContain('kimi');
    expect(options).not.toContain('xai');
    expect(providerSelect?.closest('.joy-settings-form-grid')?.textContent).not.toContain(
      'Signing in uses a third-party public app, and the provider may disable it in the future. An API key is the better, more dependable way to connect.',
    );
    expect(options).not.toContain('joy-hosted');
    expect(rendered.textContent).not.toMatch(/Joy Pro|Sign In with JOY Account|quota|plan limits/i);
  });

  it('preselects no provider, and refuses to connect until the owner chooses one', async () => {
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await selectCustomPreset(rendered);

    const providerSelect = [...rendered.querySelectorAll<HTMLSelectElement>('select')].find(
      (select) => [...select.options].some((option) => option.value === 'openrouter'),
    );
    // No provider is preselected, and OpenRouter is never a default (PLAN-v4 §6d-1 rule 3).
    expect(providerSelect?.value).toBe('');
    expect(
      rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]')?.value,
    ).toBe('');

    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });

    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain('Choose a provider before connecting.');
  });

  it('does not preselect OpenRouter for another connected provider', async () => {
    // The status type allows every JoyAgentProvider. Only the two transports a session runs on keep a provider.
    const otherStatus: ByokSessionStatus = {
      provider: 'kilo',
      modelId: '',
      capability: 'tool-loop',
    };
    const rendered = await render(client(), otherStatus);
    await selectCustomPreset(rendered);

    const providerSelect = [...rendered.querySelectorAll<HTMLSelectElement>('select')].find(
      (select) => [...select.options].some((option) => option.value === 'openrouter'),
    );
    expect(providerSelect?.value).toBe('');
    expect(
      rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]')?.value,
    ).toBe('');
    const modelInput = rendered.querySelector<HTMLSelectElement>('select[aria-label="Model ID"]');
    expect(modelInput?.value).toBe('');
  });

  it('keeps a connected openai-compatible session and adds no OpenRouter model', async () => {
    const compatibleStatus: ByokSessionStatus = {
      provider: 'openai-compatible',
      modelId: '',
      capability: 'tool-loop',
    };
    const rendered = await render(client(), compatibleStatus);
    await selectCustomPreset(rendered);

    const providerSelect = [...rendered.querySelectorAll<HTMLSelectElement>('select')].find(
      (select) => [...select.options].some((option) => option.value === 'openrouter'),
    );
    expect(providerSelect?.value).toBe('openai-compatible');
    expect(
      rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]')?.value,
    ).toBe('');
    const modelInput = rendered.querySelector<HTMLSelectElement>('select[aria-label="Model ID"]');
    expect(modelInput?.value).toBe('');
  });

  it('shows a connected custom endpoint as the openai-compatible choice', async () => {
    const customStatus: ByokSessionStatus = {
      provider: 'custom',
      modelId: 'local-model',
      capability: 'tool-loop',
    };
    const rendered = await render(client(), customStatus);
    await selectCustomPreset(rendered);

    const providerSelect = [...rendered.querySelectorAll<HTMLSelectElement>('select')].find(
      (select) => [...select.options].some((option) => option.value === 'openrouter'),
    );
    expect(providerSelect?.value).toBe('openai-compatible');
    expect(
      rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]')?.value,
    ).toBe('');
    const modelInput = rendered.querySelector<HTMLSelectElement>('select[aria-label="Model ID"]');
    expect(modelInput?.value).toBe('local-model');
  });

  it('shows tool-loop readiness and the connection notice in the dialog', async () => {
    const rendered = await render(client(), undefined);

    await selectCustomPreset(rendered);
    await connectWithKey(rendered);

    expect(rendered.querySelector('[role="status"]')?.textContent).toContain(
      SETTINGS_MODELS.readyToEdit,
    );
    expect(countLeafTextMatches(rendered, /Ready to edit your project/)).toBe(1);
    expect(rendered.textContent).toContain(
      'Connected successfully. JOY is ready to edit in this session.',
    );
  });

  it('shows plan-only readiness in the dialog', async () => {
    const planOnlyStatus: ByokSessionStatus = {
      provider: 'openrouter',
      modelId: 'openrouter/verified-model',
      capability: 'plan-only',
    };
    const rendered = await render(
      client({ testConnection: vi.fn().mockResolvedValue(planOnlyStatus) }),
      undefined,
    );

    await selectCustomPreset(rendered);
    await connectWithKey(rendered);

    expect(rendered.querySelector('[role="status"]')?.textContent).toContain(
      SETTINGS_MODELS.briefOnly,
    );
    expect(countLeafTextMatches(rendered, /Can plan, but can't edit the project/)).toBe(1);
    expect(rendered.textContent).toContain('Connected successfully in plan-only mode.');
  });

  it('shows a resolved provider failure with one redacted error in the dialog', async () => {
    const privateKey = 'connection-test-key';
    const incompatibleStatus: ByokSessionStatus = {
      provider: 'openrouter',
      modelId: 'openrouter/verified-model',
      capability: 'incompatible',
      message: `Provider authentication failed for ${privateKey}`,
    };
    const rendered = await render(
      client({ testConnection: vi.fn().mockResolvedValue(incompatibleStatus) }),
      undefined,
    );

    await selectCustomPreset(rendered);
    const key = await connectWithKey(rendered);
    const dialog = rendered.querySelector('[role="dialog"]');
    if (dialog === null) throw new Error('Expected settings dialog');

    expect(dialog.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(countLeafTextMatches(dialog as HTMLElement, /authentication failed/i)).toBe(1);
    expect(dialog.textContent).not.toContain(privateKey);
    expect(key.value).toBe('');
  });

  it('shows the provider failure message in the dialog without rendering the API key', async () => {
    const rendered = await render(
      client({
        testConnection: vi
          .fn()
          .mockRejectedValue(new Error('authentication failed for connection-test-key')),
      }),
      undefined,
    );

    await selectCustomPreset(rendered);
    const key = await connectWithKey(rendered);

    expect(rendered.querySelector('[role="alert"]')?.textContent).toContain(
      'authentication failed',
    );
    expect(rendered.textContent).not.toContain('connection-test-key');
    expect(key.value).toBe('');
  });

  it('shows a usage limit as the plain usage-limit notice, not as a connection failure', async () => {
    const limited: ByokSessionStatus = {
      provider: 'openrouter',
      modelId: 'openrouter/verified-model',
      capability: 'incompatible',
      message: USAGE_LIMIT_MESSAGE,
      reason: 'rate-limited',
    };
    const rendered = await render(
      client({ testConnection: vi.fn().mockResolvedValue(limited) }),
      undefined,
    );

    await selectCustomPreset(rendered);
    await connectWithKey(rendered);

    const notice = rendered.querySelector('[role="alert"]');
    expect(notice?.textContent).toContain(USAGE_LIMIT_MESSAGE);
    expect(rendered.textContent).not.toContain('Connection failed');
    expect(rendered.querySelector('.joy-settings-active-state')?.textContent).toBe(
      SETTINGS_MODELS.usageLimitReached,
    );
  });

  it('keeps the usage-limit notice when the connection check rejects with a usage-limit error', async () => {
    const onStatusChange = vi.fn();
    const limitError = Object.assign(new Error(USAGE_LIMIT_MESSAGE), {
      code: 'JOY_AGENT_RATE_LIMITED',
    });
    const rendered = await render(
      client({ testConnection: vi.fn().mockRejectedValue(limitError) }),
      undefined,
      onStatusChange,
    );

    await selectCustomPreset(rendered);
    await connectWithKey(rendered);

    const notice = rendered.querySelector('[role="alert"]');
    expect(notice?.textContent).toContain(USAGE_LIMIT_MESSAGE);
    expect(rendered.textContent).not.toContain('Connection failed:');
    expect(onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ capability: 'incompatible', reason: 'rate-limited' }),
    );
  });

  it('keeps the Connection failed prefix for a rejection that is not a usage limit', async () => {
    const onStatusChange = vi.fn();
    const rendered = await render(
      client({
        testConnection: vi
          .fn()
          .mockRejectedValue(new Error('The provider responded with an error.')),
      }),
      undefined,
      onStatusChange,
    );

    await selectCustomPreset(rendered);
    await connectWithKey(rendered);

    expect(rendered.querySelector('[role="alert"]')?.textContent).toContain(
      'Connection failed: The provider responded with an error.',
    );
    expect(onStatusChange).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ reason: 'rate-limited' }),
    );
  });

  it('refuses model discovery in the browser build without sending the key', async () => {
    delete (window as { joyDesktop?: unknown }).joyDesktop;
    const privateKey = 'browser-discovery-key';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const rendered = await render(client(), undefined);
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    const openDrawer = rendered.querySelector<HTMLButtonElement>('.joy-settings-text-btn');
    if (key === null || openDrawer === null) {
      throw new Error('Expected key and model drawer controls');
    }
    setInputValue(key, privateKey);

    await act(async () => {
      openDrawer.click();
      await Promise.resolve();
    });

    expect(rendered.textContent).toContain('Live model discovery requires Joy Media Desktop.');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rendered.textContent).not.toContain(privateKey);
  });

  it('redacts the API key from desktop model discovery errors', async () => {
    const privateKey = 'discovery-test-key';
    const invoke = vi.fn((channel: string) =>
      channel === 'desktop.provider.models'
        ? Promise.reject(new Error(`Provider rejected key ${privateKey}`))
        : Promise.resolve([]),
    );
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider.models'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const rendered = await render(client(), undefined);
    await selectCustomPreset(rendered);
    await chooseProvider(rendered, 'openrouter');
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    const openDrawer = rendered.querySelector<HTMLButtonElement>('.joy-settings-text-btn');
    if (key === null || openDrawer === null) {
      throw new Error('Expected key and model drawer controls');
    }
    setInputValue(key, privateKey);

    await act(async () => {
      openDrawer.click();
      await Promise.resolve();
    });

    expect(rendered.textContent).toContain('Provider rejected key [redacted]');
    expect(rendered.textContent).not.toContain(privateKey);
  });
});

describe('JOY Agent Settings media capability probe', () => {
  beforeEach(() => {
    installDesktopBridge();
  });
  afterEach(() => {
    delete (window as { joyDesktop?: unknown }).joyDesktop;
  });

  it('does not probe on mount or connection test, then explicitly sends the check and preserves the connection success notice', async () => {
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await selectCustomPreset(rendered);
    // The form preselects no provider, so the owner picks one before connecting.
    await chooseProvider(rendered, 'openrouter');
    const probe = vi.mocked(engineClient.probeMediaCapabilities);
    const configure = vi.mocked(engineClient.configure);
    const testConnection = vi.mocked(engineClient.testConnection);

    expect(probe).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain('three tiny test clips');
    expect(rendered.textContent).toContain('never your project or media');
    expect(rendered.textContent).toContain('Your provider may charge for them');

    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    await act(async () => {
      setInputValue(key, 'session-only-test-key');
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });

    expect(configure).toHaveBeenCalledTimes(1);
    expect(testConnection).toHaveBeenCalledTimes(1);
    expect(probe).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain(
      'Connected successfully. JOY is ready to edit in this session.',
    );
    expect(key.value).toBe('');

    await act(async () => {
      buttonByText(rendered, 'Check media support').click();
      await Promise.resolve();
    });

    expect(probe).toHaveBeenCalledTimes(1);
    expect(rendered.textContent).toContain(
      'Media support check complete for openrouter/verified-model.',
    );
    const mediaResult = rendered.querySelector('.agent-media-capability-result');
    expect(mediaResult?.textContent).toContain('ImageSupported');
    expect(mediaResult?.textContent).toContain('AudioUnavailable');
    expect(mediaResult?.textContent).toContain('VideoSupported');
    expect(rendered.textContent).toContain(
      'Connected successfully. JOY is ready to edit in this session.',
    );
    expect(rendered.textContent).not.toContain('session-only-test-key');
  });

  it('uses a redacted failure message and never renders a provider error, endpoint, or session key', async () => {
    const privateKey = 'sk-never-render-this';
    const privateEndpoint = 'https://private.example/v1/chat/completions';
    const engineClient = client({
      probeMediaCapabilities: vi
        .fn()
        .mockRejectedValue(new Error(`provider said ${privateKey} at ${privateEndpoint}`)),
    });
    const rendered = await render(engineClient, readyStatus);

    await act(async () => {
      buttonByText(rendered, 'Check media support').click();
      await Promise.resolve();
    });

    expect(rendered.textContent).toContain(
      'Media support check could not be completed. Reconnect the model and try again.',
    );
    expect(rendered.textContent).not.toContain(privateKey);
    expect(rendered.textContent).not.toContain(privateEndpoint);
    expect(rendered.textContent).not.toContain('provider said');
  });

  it('renders only a validated redacted session report and never probes to obtain it', async () => {
    const privateValue = 'api-key-should-not-render';
    const engineClient = client({
      getMediaCapabilities: vi.fn(
        () =>
          ({ ...mediaReport, apiKey: privateValue }) as unknown as JoyAgentMediaCapabilityReport,
      ),
    });
    const rendered = await render(engineClient, readyStatus);

    expect(engineClient.probeMediaCapabilities).not.toHaveBeenCalled();
    expect(rendered.textContent).not.toContain(privateValue);
    // The unvalidated report must not render at all, not merely omit a string
    // that never appears (the component renders "ImageSupported", no space).
    expect(rendered.querySelector('.agent-media-capability-result')).toBeNull();
  });

  it('renders a matching cached session report without a provider request', async () => {
    const engineClient = client({ getMediaCapabilities: vi.fn(() => mediaReport) });
    const rendered = await render(engineClient, readyStatus);

    expect(engineClient.probeMediaCapabilities).not.toHaveBeenCalled();
    const mediaResult = rendered.querySelector('.agent-media-capability-result');
    expect(mediaResult?.textContent).toContain('Configured model: openrouter/verified-model');
    expect(mediaResult?.textContent).toContain('ImageSupported');
  });

  it('rejects a cached report for a different configured model without probing', async () => {
    const engineClient = client({
      getMediaCapabilities: vi.fn(() => ({ ...mediaReport, modelId: 'openrouter/other-model' })),
    });
    const rendered = await render(engineClient, readyStatus);

    expect(engineClient.probeMediaCapabilities).not.toHaveBeenCalled();
    expect(rendered.querySelector('.agent-media-capability-result')).toBeNull();
  });

  it('ignores a late probe result after the user clears the configured session', async () => {
    let resolveReport: (report: JoyAgentMediaCapabilityReport) => void = () => undefined;
    const pendingReport = new Promise<JoyAgentMediaCapabilityReport>((resolve) => {
      resolveReport = resolve;
    });
    const engineClient = client({ probeMediaCapabilities: vi.fn(() => pendingReport) });
    const rendered = await render(engineClient, readyStatus);

    await act(async () => {
      buttonByText(rendered, 'Check media support').click();
      await Promise.resolve();
    });

    const clear = buttonByText(rendered, 'Clear connection');
    expect(clear.disabled).toBe(false);
    await act(async () => {
      clear.click();
    });

    await act(async () => {
      resolveReport(mediaReport);
      await pendingReport;
    });

    expect(engineClient.clear).toHaveBeenCalledTimes(1);
    expect(rendered.querySelector('.agent-media-capability-result')).toBeNull();
    expect(rendered.textContent).not.toContain('Media support check complete');
    expect(rendered.textContent).toContain(
      'Connection cleared. Your API key was removed from this page session.',
    );
  });
});

describe('JOY Agent Settings custom provider acknowledgement', () => {
  const disclosureText =
    'I understand that custom services may log requests according to their own policy.';

  function providerSelect(rendered: HTMLElement): HTMLSelectElement {
    const select = [...rendered.querySelectorAll<HTMLSelectElement>('select')].find((candidate) =>
      [...candidate.options].some((option) => option.value === 'openrouter'),
    );
    if (select === undefined) throw new Error('Expected provider select dropdown');
    return select;
  }

  async function changeProvider(rendered: HTMLElement, provider: string): Promise<void> {
    await act(async () => {
      const select = providerSelect(rendered);
      select.value = provider;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it('shows the acknowledgement checkbox only for an OpenAI-compatible provider', async () => {
    const rendered = await render(client(), readyStatus);

    await selectCustomPreset(rendered);
    expect(rendered.textContent).not.toContain(disclosureText);
    await changeProvider(rendered, 'openai-compatible');
    expect(rendered.textContent).toContain(disclosureText);
    expect(rendered.querySelector('input[type="checkbox"]')).not.toBeNull();

    await changeProvider(rendered, 'openrouter');
    expect(rendered.textContent).not.toContain(disclosureText);
  });

  it('blocks custom provider connection until the acknowledgement is checked', async () => {
    const engineClient = client();
    const rendered = await render(engineClient, readyStatus);
    await selectCustomPreset(rendered);
    await changeProvider(rendered, 'openai-compatible');

    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    const baseUrl = rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]');
    if (baseUrl === null) throw new Error('Expected base URL field');
    await act(async () => {
      setInputValue(key, 'custom-provider-test-key');
      setInputValue(baseUrl, 'https://custom.example/v1');
      buttonByText(rendered, 'Connect model').click();
    });

    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain(
      'Enter the custom-provider acknowledgement before connecting.',
    );
    expect(rendered.querySelector<HTMLInputElement>('input[type="checkbox"]')).not.toBeNull();
  });

  it('requires consent for an OpenRouter label with a custom destination before connect', async () => {
    const engineClient = client();
    const rendered = await render(engineClient, readyStatus);
    await selectCustomPreset(rendered);
    await changeProvider(rendered, 'openrouter');
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    const baseUrl = rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]');
    if (!key || !baseUrl) throw new Error('Expected provider connection fields');
    setInputValue(baseUrl, 'https://openrouter.ai.evil.example/api/v1');
    setInputValue(key, 'openrouter-label-custom-destination-key');
    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });
    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain('custom-provider acknowledgement');
    expect(rendered.querySelector('input[type="checkbox"]')).not.toBeNull();
  });

  it('does not reuse an OpenRouter vault key for an acknowledged custom endpoint', async () => {
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list')
        return [
          {
            id: 'openrouter-1',
            provider: 'openrouter',
            name: 'Saved OpenRouter',
            baseUrl: 'https://openrouter.ai/api/v1',
            modelId: 'openrouter/auto',
            createdAt: '2026-09-15T00:00:00.000Z',
            updatedAt: '2026-09-15T00:00:00.000Z',
          },
        ];
      if (channel === 'desktop.provider-profile.begin-session')
        return { apiKey: 'vault-openrouter-secret' };
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.begin-session'],
      invoke,
    };
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await selectCustomPreset(rendered);
    await changeProvider(rendered, 'openai-compatible');
    const baseUrl = rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]');
    if (!baseUrl) throw new Error('Expected base URL field');
    setInputValue(baseUrl, 'https://custom.example/v1');
    const consent = rendered.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!consent) throw new Error('Expected endpoint acknowledgement');
    await act(async () => {
      consent.click();
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });
    expect(engineClient.configure).not.toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'vault-openrouter-secret' }),
    );
    expect(rendered.textContent).toContain(
      'a new API key because the saved key belongs to a different provider or service address',
    );
  });

  it('blocks OpenRouter-labeled custom model discovery before sending an entered key', async () => {
    const invoke = vi.fn().mockResolvedValue([]);
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider.models'],
      invoke,
    };
    const rendered = await render(client(), undefined);
    await selectCustomPreset(rendered);
    await changeProvider(rendered, 'openrouter');
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    const baseUrl = rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]');
    if (key === null || baseUrl === null) throw new Error('Expected custom endpoint fields');
    setInputValue(key, 'openrouter-custom-discovery-secret');
    setInputValue(baseUrl, 'https://other.example/api/v1');

    await act(async () => {
      const drawer = [...rendered.querySelectorAll('button')].find((button) =>
        button.textContent?.includes(SETTINGS_MODELS.modelsTitle),
      );
      drawer?.click();
      await Promise.resolve();
    });

    await act(async () => {
      const discover = [...rendered.querySelectorAll('button')].find((button) =>
        button.textContent?.includes(SETTINGS_MODELS.findModels),
      );
      discover?.click();
      await Promise.resolve();
    });

    expect(invoke).not.toHaveBeenCalledWith('desktop.provider.models', expect.anything());
    expect(rendered.textContent).toContain(
      'Enter the custom-provider acknowledgement before discovering models.',
    );
  });

  it('requires acknowledgement before connecting a custom endpoint', async () => {
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await selectCustomPreset(rendered);
    await changeProvider(rendered, 'openai-compatible');
    expect(buttonByText(rendered, SETTINGS_MODELS.presetTitle).className).toContain('is-active');

    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    const baseUrl = rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]');
    if (baseUrl === null) throw new Error('Expected base URL field');
    await act(async () => {
      setInputValue(key, 'custom-provider-test-key');
      setInputValue(baseUrl, 'https://custom.example/v1');
      buttonByText(rendered, 'Connect model').click();
    });

    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain(
      'Enter the custom-provider acknowledgement before connecting.',
    );
  });

  it('resets the acknowledgement whenever the provider changes', async () => {
    const rendered = await render(client(), readyStatus);
    await selectCustomPreset(rendered);
    await changeProvider(rendered, 'openai-compatible');

    const checkbox = rendered.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (checkbox === null) throw new Error('Expected custom provider acknowledgement checkbox');
    await act(async () => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);

    await changeProvider(rendered, 'openrouter');
    await changeProvider(rendered, 'openai-compatible');
    expect(rendered.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
  });

  it('reconnects a keyed local profile with its key field empty, without saving a second profile', async () => {
    const savedLocal = {
      id: 'prof-local',
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:1234/v1',
      modelId: 'llama3',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    };
    // The list reflects what was saved, as the desktop host reports it.
    let stored: readonly unknown[] = [];
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return stored;
      if (channel === 'desktop.provider-profile.save') {
        stored = [savedLocal];
        return savedLocal;
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.save'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await selectCustomPreset(rendered);
    await changeProvider(rendered, 'openai-compatible');
    const baseUrl = rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]');
    const model = rendered.querySelector<HTMLSelectElement>('select[aria-label="Model ID"]');
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    const consent = rendered.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!baseUrl || !model || !key || !consent)
      throw new Error('Expected the custom endpoint fields');
    await act(async () => {
      setInputValue(baseUrl, 'http://127.0.0.1:1234/v1');
      setModelSelectValue(model, 'llama3');
      setInputValue(key, 'local-key');
      consent.click();
    });
    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });
    const saves = () =>
      invoke.mock.calls.filter(([channel]) => channel === 'desktop.provider-profile.save');
    expect(saves()).toHaveLength(1);

    // Connect again with the key field empty: the saved profile is used, and nothing else is saved.
    const keyAgain = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    await act(async () => {
      if (keyAgain) setInputValue(keyAgain, '');
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });

    expect(saves()).toHaveLength(1);
    expect(engineClient.configure).toHaveBeenLastCalledWith(
      expect.objectContaining({ profileId: 'prof-local' }),
    );
  });

  it('finds models right after Connect saved the profile, without asking for the acknowledgement again', async () => {
    const savedLocal = {
      id: 'prof-local',
      provider: 'custom',
      baseUrl: 'https://custom.example/v1',
      modelId: 'llama3',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    };
    let stored: readonly unknown[] = [];
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return stored;
      if (channel === 'desktop.provider-profile.save') {
        stored = [savedLocal];
        return savedLocal;
      }
      if (channel === 'desktop.provider.models') return [{ id: 'llama3' }];
      return undefined;
    });
    window.joyDesktop = {
      channels: [
        'desktop.provider-profile.list',
        'desktop.provider-profile.save',
        'desktop.provider.models',
      ],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const rendered = await render(client(), undefined);
    await selectCustomPreset(rendered);
    await changeProvider(rendered, 'openai-compatible');
    const baseUrl = rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]');
    const model = rendered.querySelector<HTMLSelectElement>('select[aria-label="Model ID"]');
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    const consent = rendered.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!baseUrl || !model || !key || !consent)
      throw new Error('Expected the custom endpoint fields');
    await act(async () => {
      setInputValue(baseUrl, 'https://custom.example/v1');
      setModelSelectValue(model, 'llama3');
      setInputValue(key, 'local-key');
      consent.click();
    });
    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });

    await act(async () => {
      const drawer = [...rendered.querySelectorAll('button')].find((button) =>
        button.textContent?.includes(SETTINGS_MODELS.modelsTitle),
      );
      drawer?.click();
      await Promise.resolve();
    });
    await act(async () => {
      const discover = [...rendered.querySelectorAll('button')].find((button) =>
        button.textContent?.includes(SETTINGS_MODELS.findModels),
      );
      discover?.click();
      await Promise.resolve();
    });

    expect(rendered.textContent).not.toContain(
      'Enter the custom-provider acknowledgement before discovering models.',
    );
    expect(invoke).toHaveBeenCalledWith(
      'desktop.provider.models',
      expect.objectContaining({ id: 'prof-local' }),
    );
  });

  it('clears a key typed for one provider when the provider changes', async () => {
    const invoke = vi.fn().mockResolvedValue([]);
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider.models'],
      invoke,
    };
    const rendered = await render(client(), undefined);
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    await act(async () => {
      setInputValue(key, 'sk-or-typed-for-openrouter');
    });

    await changeProvider(rendered, 'openai-compatible');

    expect(rendered.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe('');
  });

  it('does not send a key typed for one endpoint to another endpoint', async () => {
    const invoke = vi.fn().mockResolvedValue([]);
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider.models'],
      invoke,
    };
    const rendered = await render(client(), undefined);
    // The acknowledgement permits discovery to reach the key-scope guard. Source: custom-endpoint-acknowledgement.ts.
    const firstEndpoint = 'http://127.0.0.1:1234/v1';
    const otherEndpoint = 'http://127.0.0.1:9999/v1';
    await changeProvider(rendered, 'openai-compatible');
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    const baseUrl = rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]');
    if (key === null || baseUrl === null) throw new Error('Expected key and endpoint fields');
    await act(async () => setInputValue(baseUrl, firstEndpoint));
    await act(async () => setInputValue(key, 'custom-key-for-the-first-endpoint'));
    await act(async () => setInputValue(baseUrl, otherEndpoint));
    const consent = rendered.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (consent === null) throw new Error('Expected custom endpoint acknowledgement');
    await act(async () => consent.click());

    await act(async () => {
      const drawer = [...rendered.querySelectorAll('button')].find((button) =>
        button.textContent?.includes(SETTINGS_MODELS.modelsTitle),
      );
      drawer?.click();
      await Promise.resolve();
    });
    await act(async () => {
      const discover = [...rendered.querySelectorAll('button')].find((button) =>
        button.textContent?.includes(SETTINGS_MODELS.findModels),
      );
      discover?.click();
      await Promise.resolve();
    });

    expect(invoke).not.toHaveBeenCalledWith('desktop.provider.models', expect.anything());
    expect(rendered.textContent).toContain(
      'The key was entered for a different provider or service address. Enter it again.',
    );
  });

  it('discovers models with the stored key of the bound profile for this endpoint, by its id', async () => {
    const saved = {
      id: 'prof-or-saved',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openrouter/free',
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
      bound: true,
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return [saved];
      if (channel === 'desktop.provider.models') return [];
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider.models'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const rendered = await render(client(), undefined);

    await act(async () => {
      const use = [...rendered.querySelectorAll('button')].find(
        (button) => button.textContent === 'Use',
      );
      use?.click();
      await Promise.resolve();
    });

    await act(async () => {
      const drawer = [...rendered.querySelectorAll('button')].find((button) =>
        button.textContent?.includes(SETTINGS_MODELS.modelsTitle),
      );
      drawer?.click();
      await Promise.resolve();
    });
    await act(async () => {
      const discover = [...rendered.querySelectorAll('button')].find((button) =>
        button.textContent?.includes(SETTINGS_MODELS.findModels),
      );
      discover?.click();
      await Promise.resolve();
    });

    expect(invoke).toHaveBeenCalledWith('desktop.provider.models', { id: 'prof-or-saved' });
  });

  it('asks for the key again before discovering with an endpoint whose key is not confirmed', async () => {
    const saved = {
      id: 'prof-or-unbound',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openrouter/free',
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
      bound: false,
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return [saved];
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider.models'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const rendered = await render(client(), undefined);

    await act(async () => {
      const use = [...rendered.querySelectorAll('button')].find(
        (button) => button.textContent === 'Use',
      );
      use?.click();
      await Promise.resolve();
    });

    await act(async () => {
      const drawer = [...rendered.querySelectorAll('button')].find((button) =>
        button.textContent?.includes(SETTINGS_MODELS.modelsTitle),
      );
      drawer?.click();
      await Promise.resolve();
    });
    await act(async () => {
      const discover = [...rendered.querySelectorAll('button')].find((button) =>
        button.textContent?.includes(SETTINGS_MODELS.findModels),
      );
      discover?.click();
      await Promise.resolve();
    });

    expect(invoke).not.toHaveBeenCalledWith('desktop.provider.models', expect.anything());
    expect(rendered.textContent).toContain('Enter the API key again to confirm this connection.');
  });

  it('shows an unconfirmed custom profile in the form, and a key entered there updates that profile', async () => {
    const legacy = {
      id: 'prof-custom',
      provider: 'custom',
      name: 'Local model',
      baseUrl: 'http://127.0.0.1:1234/v1',
      modelId: 'llama3',
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
      bound: false,
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return [legacy];
      if (channel === 'desktop.provider-profile.save') return { ...legacy, bound: true };
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.save'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);

    await act(async () => {
      buttonByText(rendered, 'Use').click();
      await Promise.resolve();
    });

    expect(
      rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]')?.value,
    ).toBe('http://127.0.0.1:1234/v1');
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    const consent = rendered.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (key === null || consent === null) throw new Error('Expected key and endpoint fields');
    await act(async () => {
      setInputValue(key, 'local-key');
      consent.click();
    });
    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });

    expect(invoke).toHaveBeenCalledWith(
      'desktop.provider-profile.save',
      expect.objectContaining({ id: 'prof-custom', apiKey: 'local-key' }),
    );
  });
});

describe('JOY Agent Settings saved profile connect', () => {
  it('connects a saved profile by its id, and the dialog never reads its key', async () => {
    const savedProfile = {
      id: 'prof-or-saved',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openrouter/free',
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
      bound: true,
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return [savedProfile];
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);

    await act(async () => {
      buttonByText(rendered, 'Use').click();
      await Promise.resolve();
    });

    expect(engineClient.configure).toHaveBeenCalledWith({
      provider: 'openrouter',
      providerId: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openrouter/free',
      profileId: 'prof-or-saved',
    });
    expect(invoke).not.toHaveBeenCalledWith(
      'desktop.provider-profile.begin-session',
      expect.anything(),
    );
    expect(JSON.stringify(vi.mocked(engineClient.configure).mock.calls)).not.toContain('apiKey');
  });

  it('records the consent a card confirms for the profile that card names, not another on the same endpoint', async () => {
    const endpoint = 'http://127.0.0.1:1234/v1';
    const shared = {
      provider: 'custom',
      baseUrl: endpoint,
      modelId: 'llama3',
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
      bound: true,
    };
    const first = { ...shared, id: 'prof-first', name: 'First' };
    const second = { ...shared, id: 'prof-second', name: 'Second', modelId: 'qwen3' };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return [first, second];
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    const useButtonFor = (name: string): HTMLButtonElement => {
      const card = [...rendered.querySelectorAll<HTMLElement>('.joy-settings-provider-card')].find(
        (candidate) => candidate.querySelector('strong')?.textContent?.trim() === name,
      );
      const use = [...(card?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        (button) => button.textContent?.trim() === 'Use',
      );
      if (use === undefined) throw new Error(`Expected a Use button on ${name}`);
      return use;
    };

    await act(async () => {
      useButtonFor('Second').click();
      await Promise.resolve();
    });
    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain('Acknowledge this custom connection before connecting.');
    const consent = rendered.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (consent === null) throw new Error('Expected the endpoint consent');
    await act(async () => {
      consent.click();
    });
    await act(async () => {
      useButtonFor('Second').click();
      await Promise.resolve();
    });

    expect(engineClient.configure).toHaveBeenCalledTimes(1);
    expect(engineClient.configure).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: endpoint, modelId: 'qwen3', profileId: 'prof-second' }),
    );
  });

  it('saves a new profile when the endpoint is edited away from the chosen one, and leaves the other profile alone', async () => {
    const [international, china] = findRegistryProvider('minimax')?.regions ?? [];
    if (international === undefined || china === undefined) throw new Error('Expected two regions');
    const base = {
      provider: 'minimax',
      modelId: 'MiniMax-M2',
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
      bound: true,
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        return [
          { ...base, id: 'prof-intl', name: 'International', baseUrl: international.baseUrl },
          { ...base, id: 'prof-china', name: 'China', baseUrl: china.baseUrl },
        ];
      }
      if (channel === 'desktop.provider-profile.save') {
        return { ...base, id: 'prof-new', name: 'New', baseUrl: china.baseUrl };
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.save'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    const useFor = (name: string): HTMLButtonElement => {
      const card = [...rendered.querySelectorAll<HTMLElement>('.joy-settings-provider-card')].find(
        (candidate) => candidate.querySelector('strong')?.textContent?.trim() === name,
      );
      const use = [...(card?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        (button) => button.textContent?.trim() === 'Use',
      );
      if (use === undefined) throw new Error(`Expected a Use button on ${name}`);
      return use;
    };

    await act(async () => {
      useFor('International').click();
      await Promise.resolve();
    });
    expect(engineClient.configure).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'prof-intl' }),
    );
    const regionSelect = [...rendered.querySelectorAll('label')]
      .find((label) => label.textContent?.includes('Region'))
      ?.querySelector('select');
    if (regionSelect === undefined || regionSelect === null) {
      throw new Error('Expected the region select');
    }
    await act(async () => {
      regionSelect.value = china.id;
      regionSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    await act(async () => {
      setInputValue(key, 'sk-typed-for-china');
    });
    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });

    const saves = invoke.mock.calls.filter(
      ([channel]) => channel === 'desktop.provider-profile.save',
    );
    expect(saves).toHaveLength(1);
    expect(saves[0]?.[1]).toEqual(
      expect.objectContaining({ provider: 'minimax', apiKey: 'sk-typed-for-china' }),
    );
    expect((saves[0]?.[1] as { id?: unknown }).id).toBeUndefined();
  });

  /** Lets pending reads and the state they set settle, as the dialog's own reads do. */
  async function settle(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  /** Fills the form for a local OpenAI-compatible endpoint with a typed key, and the consent the endpoint needs. */
  async function fillLocalEndpoint(rendered: HTMLElement): Promise<void> {
    await selectCustomPreset(rendered);
    const select = [...rendered.querySelectorAll<HTMLSelectElement>('select')].find((candidate) =>
      [...candidate.options].some((option) => option.value === 'openai-compatible'),
    );
    if (select === undefined) throw new Error('Expected the provider select');
    await act(async () => {
      select.value = 'openai-compatible';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const baseUrl = rendered.querySelector<HTMLInputElement>('input[placeholder="https://..."]');
    const model = rendered.querySelector<HTMLSelectElement>('select[aria-label="Model ID"]');
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    const consent = rendered.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!baseUrl || !model || !key || !consent)
      throw new Error('Expected the custom endpoint fields');
    await act(async () => {
      setInputValue(baseUrl, 'http://127.0.0.1:1234/v1');
      setModelSelectValue(model, 'llama3');
      setInputValue(key, 'local-key');
      consent.click();
    });
  }

  it('does not connect when the saved profile cannot be read back after it is saved', async () => {
    const savedLocal = {
      id: 'prof-local',
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:1234/v1',
      modelId: 'llama3',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    };
    let reads = 0;
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        reads += 1;
        if (reads === 1) return [];
        throw new Error('profile store unavailable');
      }
      if (channel === 'desktop.provider-profile.save') return savedLocal;
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.save'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await settle();
    await fillLocalEndpoint(rendered);

    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
    });
    await settle();

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.save', expect.anything());
    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain('could not be read back');
  });

  it('ignores a saved-profile read that finishes after a newer read started', async () => {
    const savedLocal = {
      id: 'prof-local',
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:1234/v1',
      modelId: 'llama3',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    };
    const old = {
      id: 'prof-old',
      provider: 'custom',
      baseUrl: 'http://10.0.0.5:8080/v1',
      modelId: 'old-model',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    };
    let reads = 0;
    let releaseRemovalRead: ((list: readonly unknown[]) => void) | undefined;
    let finishSave: ((profile: unknown) => void) | undefined;
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        reads += 1;
        // The read at mount lists the old profile. The read the removal starts is held until the test releases it,
        // so it finishes after the read the save starts. The reads after that list the saved profile.
        if (reads === 1) return [old];
        if (reads === 2) {
          return new Promise<readonly unknown[]>((resolve) => {
            releaseRemovalRead = resolve;
          });
        }
        return [savedLocal];
      }
      if (channel === 'desktop.provider-profile.save') {
        return new Promise((resolve) => {
          finishSave = resolve;
        });
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: [
        'desktop.provider-profile.list',
        'desktop.provider-profile.save',
        'desktop.provider-profile.delete',
      ],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await settle();
    await fillLocalEndpoint(rendered);

    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
    });
    await settle();
    const removeOld = [...rendered.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === '✕',
    );
    if (removeOld === undefined) throw new Error('Expected the remove button of the old profile');
    await act(async () => {
      removeOld.click();
    });
    await settle();
    await act(async () => {
      finishSave?.(savedLocal);
    });
    await settle();
    await act(async () => {
      releaseRemovalRead?.([old]);
    });
    await settle();

    // The saved profile is still the chosen one, so connecting again with the key field empty uses it. Its
    // acknowledgement is given again: the checkbox is unticked and ticked, which records it for the saved profile.
    const consent = rendered.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (consent === null) throw new Error('Expected the custom-provider acknowledgement');
    await act(async () => {
      consent.click();
    });
    await act(async () => {
      consent.click();
    });
    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
    });
    await settle();

    const connected = vi
      .mocked(engineClient.configure)
      .mock.calls.map(([config]) => (config as { profileId?: unknown }).profileId);
    expect(connected).toEqual(['prof-local', 'prof-local']);
  });

  it('does not connect when the saved profile is missing from the list read back after the save', async () => {
    const savedLocal = {
      id: 'prof-local',
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:1234/v1',
      modelId: 'llama3',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      // Every read succeeds, and none of them lists the profile that was just saved.
      if (channel === 'desktop.provider-profile.list') return [];
      if (channel === 'desktop.provider-profile.save') return savedLocal;
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.save'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await settle();
    await fillLocalEndpoint(rendered);

    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
    });
    await settle();

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.save', expect.anything());
    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain('could not be read back');
  });

  it('does not connect when the saved profile is read back unbound', async () => {
    const savedLocal = {
      id: 'prof-local',
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:1234/v1',
      modelId: 'llama3',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    };
    let reads = 0;
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        reads += 1;
        // The read at mount is empty. The read after the save lists the profile, but not bound to its key.
        return reads === 1 ? [] : [{ ...savedLocal, bound: false }];
      }
      if (channel === 'desktop.provider-profile.save') return savedLocal;
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.save'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await settle();
    await fillLocalEndpoint(rendered);

    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
    });
    await settle();

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.save', expect.anything());
    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain('could not be read back');
  });

  it('does not connect when the saved profile is read back at another endpoint', async () => {
    const savedLocal = {
      id: 'prof-local',
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:1234/v1',
      modelId: 'llama3',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    };
    let reads = 0;
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        reads += 1;
        // The read after the save lists the profile at an endpoint other than the one that was saved.
        return reads === 1 ? [] : [{ ...savedLocal, baseUrl: 'http://127.0.0.1:9999/v1' }];
      }
      if (channel === 'desktop.provider-profile.save') return savedLocal;
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.save'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await settle();
    await fillLocalEndpoint(rendered);

    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
    });
    await settle();

    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain('could not be read back');
  });

  it('does not carry a typed key onto another profile when the chosen profile leaves the list without its own delete', async () => {
    const profile = (id: string, name: string, provider: string, baseUrl: string) => ({
      id,
      name,
      provider,
      baseUrl,
      modelId: 'grok-model',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    });
    const alpha = profile('prof-alpha', 'Alpha', 'grok', 'https://api.x.ai/v1');
    const bravo = profile('prof-bravo', 'Bravo', 'grok', 'https://api.x.ai/v1');
    const charlie = profile('prof-charlie', 'Charlie', 'custom', 'http://127.0.0.1:9999/v1');
    let reads = 0;
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        reads += 1;
        // Alpha has left the store without its own delete. The read after Charlie's deletion lists only Bravo.
        return reads === 1 ? [alpha, bravo, charlie] : [bravo];
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: [
        'desktop.provider-profile.list',
        'desktop.provider-profile.save',
        'desktop.provider-profile.delete',
      ],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await settle();
    const cardButton = (name: string, text: string): HTMLButtonElement => {
      const card = [...rendered.querySelectorAll<HTMLElement>('.joy-settings-provider-card')].find(
        (candidate) => candidate.querySelector('strong')?.textContent?.trim() === name,
      );
      const button = [...(card?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        (candidate) => candidate.textContent?.trim() === text,
      );
      if (button === undefined) throw new Error(`Expected ${text} on ${name}`);
      return button;
    };
    const press = async (button: HTMLButtonElement): Promise<void> => {
      await act(async () => {
        button.click();
      });
      await settle();
    };

    // Alpha is chosen, so the form describes its endpoint, and a key is typed there.
    await press(cardButton('Alpha', 'Use'));
    const configuredForAlpha = vi.mocked(engineClient.configure).mock.calls.length;
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    await act(async () => {
      setInputValue(key, 'sk-replacement');
    });

    await press(cardButton('Charlie', '✕'));
    await press(buttonByText(rendered, 'Connect model'));

    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.save', expect.anything());
    expect(vi.mocked(engineClient.configure).mock.calls).toHaveLength(configuredForAlpha);
  });

  it('does not carry a typed key onto another profile on the same endpoint when the chosen profile is deleted', async () => {
    const profile = (id: string, name: string) => ({
      id,
      name,
      provider: 'grok',
      baseUrl: 'https://api.x.ai/v1',
      modelId: 'grok-model',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    });
    const alpha = profile('prof-alpha', 'Alpha');
    const bravo = profile('prof-bravo', 'Bravo');
    let reads = 0;
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        reads += 1;
        // After Alpha is deleted, Bravo is the only profile on the same endpoint.
        return reads === 1 ? [alpha, bravo] : [bravo];
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: [
        'desktop.provider-profile.list',
        'desktop.provider-profile.save',
        'desktop.provider-profile.delete',
      ],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await settle();
    const cardButton = (name: string, text: string): HTMLButtonElement => {
      const card = [...rendered.querySelectorAll<HTMLElement>('.joy-settings-provider-card')].find(
        (candidate) => candidate.querySelector('strong')?.textContent?.trim() === name,
      );
      const button = [...(card?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        (candidate) => candidate.textContent?.trim() === text,
      );
      if (button === undefined) throw new Error(`Expected ${text} on ${name}`);
      return button;
    };
    const press = async (button: HTMLButtonElement): Promise<void> => {
      await act(async () => {
        button.click();
      });
      await settle();
    };

    // Alpha is chosen, so the form describes its endpoint, and a key is typed there.
    await press(cardButton('Alpha', 'Use'));
    const configuredForAlpha = vi.mocked(engineClient.configure).mock.calls.length;
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    await act(async () => {
      setInputValue(key, 'sk-replacement');
    });

    await press(cardButton('Alpha', '✕'));
    await press(buttonByText(rendered, 'Connect model'));

    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.save', expect.anything());
    expect(vi.mocked(engineClient.configure).mock.calls).toHaveLength(configuredForAlpha);
  });

  it('does not carry a typed key onto another profile when the read after the chosen profile is deleted fails', async () => {
    const profile = (id: string, name: string, provider: string, baseUrl: string) => ({
      id,
      name,
      provider,
      baseUrl,
      modelId: 'grok-model',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    });
    const alpha = profile('prof-alpha', 'Alpha', 'grok', 'https://api.x.ai/v1');
    const bravo = profile('prof-bravo', 'Bravo', 'grok', 'https://api.x.ai/v1');
    const charlie = profile('prof-charlie', 'Charlie', 'custom', 'http://127.0.0.1:9999/v1');
    let reads = 0;
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        reads += 1;
        // The read that confirms Alpha's deletion fails. The read after Charlie's deletion lists only Bravo.
        if (reads === 2) throw new Error('The profile list is unavailable.');
        return reads === 1 ? [alpha, bravo, charlie] : [bravo];
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: [
        'desktop.provider-profile.list',
        'desktop.provider-profile.save',
        'desktop.provider-profile.delete',
      ],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await settle();
    const cardButton = (name: string, text: string): HTMLButtonElement => {
      const card = [...rendered.querySelectorAll<HTMLElement>('.joy-settings-provider-card')].find(
        (candidate) => candidate.querySelector('strong')?.textContent?.trim() === name,
      );
      const button = [...(card?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        (candidate) => candidate.textContent?.trim() === text,
      );
      if (button === undefined) throw new Error(`Expected ${text} on ${name}`);
      return button;
    };
    const press = async (button: HTMLButtonElement): Promise<void> => {
      await act(async () => {
        button.click();
      });
      await settle();
    };

    // Alpha is chosen, so the form describes its endpoint, and a key is typed there.
    await press(cardButton('Alpha', 'Use'));
    const configuredForAlpha = vi.mocked(engineClient.configure).mock.calls.length;
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    await act(async () => {
      setInputValue(key, 'sk-replacement');
    });

    // Alpha's removal read fails. Charlie's deletion reads the list again, and Alpha is gone from it.
    await press(cardButton('Alpha', '✕'));
    await press(cardButton('Charlie', '✕'));
    expect(rendered.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe('');
    await press(buttonByText(rendered, 'Connect model'));

    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.save', expect.anything());
    expect(vi.mocked(engineClient.configure).mock.calls).toHaveLength(configuredForAlpha);
  });

  it('keeps the profile chosen while an older removal read was still pending', async () => {
    const profile = (id: string, name: string) => ({
      id,
      name,
      provider: 'grok',
      baseUrl: 'https://api.x.ai/v1',
      modelId: 'grok-model',
      createdAt: '2026-10-28T00:00:00.000Z',
      updatedAt: '2026-10-28T00:00:00.000Z',
      bound: true,
    });
    const alpha = profile('prof-alpha', 'Alpha');
    const bravo = profile('prof-bravo', 'Bravo');
    const charlie = profile('prof-charlie', 'Charlie');
    let reads = 0;
    let releaseAlphaRemovalRead: ((list: readonly unknown[]) => void) | undefined;
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        reads += 1;
        // The read at mount lists all three. The read that starts the removal of Alpha is held until the test
        // releases it. The read that follows the removal of Charlie lists only Bravo, and finishes first.
        if (reads === 1) return [alpha, bravo, charlie];
        if (reads === 2) {
          return new Promise<readonly unknown[]>((resolve) => {
            releaseAlphaRemovalRead = resolve;
          });
        }
        return [bravo];
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.delete'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await settle();
    const card = (name: string): HTMLElement => {
      const found = [...rendered.querySelectorAll<HTMLElement>('.joy-settings-provider-card')].find(
        (candidate) => candidate.querySelector('strong')?.textContent?.trim() === name,
      );
      if (found === undefined) throw new Error(`Expected a card for ${name}`);
      return found;
    };
    const cardButton = (name: string, text: string): HTMLButtonElement => {
      const button = [...card(name).querySelectorAll<HTMLButtonElement>('button')].find(
        (candidate) => candidate.textContent?.trim() === text,
      );
      if (button === undefined) throw new Error(`Expected ${text} on ${name}`);
      return button;
    };
    const press = async (button: HTMLButtonElement): Promise<void> => {
      await act(async () => {
        button.click();
      });
      await settle();
    };

    await press(cardButton('Alpha', 'Use'));
    await press(cardButton('Alpha', '✕'));
    await press(cardButton('Charlie', '✕'));
    await press(cardButton('Bravo', 'Use'));
    await act(async () => {
      releaseAlphaRemovalRead?.([alpha, bravo, charlie]);
    });
    await settle();

    expect(
      rendered.querySelector('.joy-settings-provider-card.is-active strong')?.textContent?.trim(),
    ).toBe('Bravo');
  });

  it('refuses to connect a typed key while the saved profiles are still loading', async () => {
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return new Promise(() => undefined);
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    await act(async () => {
      setInputValue(key, 'sk-typed-while-loading');
    });

    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });

    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.save', expect.anything());
    expect(rendered.textContent).toContain('The saved profiles are still loading.');
  });

  it('refuses to connect a typed key until the saved profiles have been read, so it cannot save beside them', async () => {
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') throw new Error('profile store unavailable');
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    await act(async () => {
      setInputValue(key, 'sk-typed-while-unread');
    });

    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });

    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.save', expect.anything());
    expect(rendered.textContent).toContain('The saved profiles could not be read.');
  });

  it('does not pick one of several saved profiles on the same endpoint when the dialog opens', async () => {
    const shared = {
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openrouter/free',
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
      bound: true,
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        return [
          { ...shared, id: 'prof-work', name: 'Work' },
          { ...shared, id: 'prof-personal', name: 'Personal' },
        ];
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);

    expect(rendered.querySelectorAll('.joy-settings-provider-card.is-active')).toHaveLength(0);
    // The owner picks OpenRouter, so the form describes the endpoint the two saved profiles share.
    await chooseProvider(rendered, 'openrouter');
    await act(async () => {
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });

    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain('Choose one in the list first.');
  });

  it('asks for the key again, and does not connect, when its key is not confirmed for the endpoint', async () => {
    const savedProfile = {
      id: 'prof-or-unbound',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openrouter/free',
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
      bound: false,
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return [savedProfile];
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const engineClient = client();
    const rendered = await render(engineClient, undefined);

    expect(rendered.textContent).toContain('Enter the key again to confirm this connection.');
    await act(async () => {
      buttonByText(rendered, 'Use').click();
      await Promise.resolve();
    });

    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(rendered.textContent).toContain(
      'Enter the API key again to confirm this connection, then connect.',
    );
  });
});

describe('JOY Agent Settings desktop profile persistence', () => {
  it('lists a saved profile on mount without preselecting it', async () => {
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        return [
          {
            id: 'prof-or-1',
            provider: 'openrouter',
            baseUrl: 'https://openrouter.ai/api/v1',
            modelId: 'anthropic/claude-3.5-sonnet',
            createdAt: '2026-09-15T00:00:00.000Z',
            updatedAt: '2026-09-15T00:00:00.000Z',
          },
        ];
      }
      return undefined;
    });
    window.joyDesktop = { channels: ['desktop.provider-profile.list'], invoke };
    const engineClient = client();
    const rendered = await render(engineClient, undefined);

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.list');
    // Nothing is preselected (PLAN-v4 §6d-1 rule 3): the profile is listed, and the form waits for the user.
    expect(rendered.querySelector<HTMLSelectElement>('select[aria-label="Model ID"]')?.value).toBe(
      '',
    );
    expect(rendered.textContent).toContain('anthropic/claude-3.5-sonnet');
    await act(async () => {
      const use = [...rendered.querySelectorAll('button')].find(
        (button) => button.textContent === 'Use',
      );
      use?.click();
      await Promise.resolve();
    });
    expect(rendered.querySelector<HTMLSelectElement>('select[aria-label="Model ID"]')?.value).toBe(
      'anthropic/claude-3.5-sonnet',
    );
    expect(rendered.textContent).toContain('(Saved on this computer)');
  });

  it('asks for the key again when a saved profile key cannot be read', async () => {
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        return [
          {
            id: 'prof-or-unreadable',
            provider: 'openrouter',
            baseUrl: 'https://openrouter.ai/api/v1',
            modelId: 'anthropic/claude-3.5-sonnet',
            createdAt: '2026-09-15T00:00:00.000Z',
            updatedAt: '2026-09-15T00:00:00.000Z',
            state: 'credential-unavailable',
          },
        ];
      }
      return undefined;
    });
    window.joyDesktop = { channels: ['desktop.provider-profile.list'], invoke };
    const engineClient = client();
    const rendered = await render(engineClient, undefined);

    expect(rendered.textContent).toContain('Saved key could not be read. Enter it again.');
    expect(rendered.textContent).not.toContain('(Saved on this computer)');
  });

  it('saves profile to desktop DPAPI when user connects with a key', async () => {
    const savedProfile = {
      id: 'prof-or-1',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'anthropic/claude-3.5-sonnet',
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return [];
      if (channel === 'desktop.provider-profile.save') return savedProfile;
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.save'],
      invoke,
    };
    const engineClient = client();
    const rendered = await render(engineClient, undefined);
    await selectCustomPreset(rendered);
    // The form preselects no provider, so the owner picks one before connecting.
    await chooseProvider(rendered, 'openrouter');

    const key = rendered.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('Expected API key field');
    await act(async () => {
      setInputValue(key, 'sk-or-new-key');
      buttonByText(rendered, 'Connect model').click();
      await Promise.resolve();
    });

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.save', {
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openrouter/auto',
      apiKey: 'sk-or-new-key',
    });
  });

  it('shows legacy profiles as disabled and defers them without provider operations', async () => {
    let decision: 'later' | undefined;
    const legacyProfile = {
      id: 'legacy-kilo-profile',
      provider: 'kilo',
      name: 'Old Kilo profile',
      baseUrl: 'https://api.kilo.ai/v1',
      modelId: 'retired-model',
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
      state: 'disabled-legacy',
    };
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') {
        return [{ ...legacyProfile, ...(decision === undefined ? {} : { decision }) }];
      }
      if (channel === 'desktop.provider-profile.later') {
        decision = 'later';
        return { ok: true };
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.later'],
      invoke,
    };
    const engineClient = client();
    const rendered = await render(engineClient);
    await act(async () => {
      await Promise.resolve();
    });

    const card = [...rendered.querySelectorAll<HTMLElement>('.joy-settings-provider-card')].find(
      (candidate) => candidate.textContent?.includes('Old Kilo profile'),
    );
    expect(card?.textContent).toContain(SETTINGS_MODELS.legacyProfile);
    expect(
      [...(card?.querySelectorAll('button') ?? [])].map((button) => button.textContent?.trim()),
    ).toEqual(['Later']);

    await act(async () => {
      [...(card?.querySelectorAll('button') ?? [])]
        .find((button) => button.textContent?.trim() === 'Later')
        ?.click();
      await Promise.resolve();
    });

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.later', {
      id: 'legacy-kilo-profile',
    });
    expect(engineClient.configure).not.toHaveBeenCalled();
    expect(engineClient.testConnection).not.toHaveBeenCalled();
    for (const channel of [
      'desktop.provider-profile.begin-session',
      'desktop.provider.test',
      'desktop.provider.models',
      'desktop.provider-profile.save',
    ]) {
      expect(invoke).not.toHaveBeenCalledWith(channel, expect.anything());
    }
  });

  it('reauthorizes a saved ChatGPT profile in place with its profile ID', async () => {
    let stored = [
      {
        id: 'chatgpt-profile-1',
        provider: 'chatgpt',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-4o-mini',
        createdAt: '2026-10-29T00:00:00.000Z',
        updatedAt: '2026-10-29T00:00:00.000Z',
      },
    ];
    const invoke = vi.fn().mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === 'desktop.provider-profile.list') return stored;
      if (channel === 'desktop.provider-profile.sign-in') {
        expect(payload).toEqual({ provider: 'chatgpt', id: 'chatgpt-profile-1' });
        stored = [{ ...stored[0]!, modelId: 'gpt-4.1', updatedAt: '2026-10-30T00:00:00.000Z' }];
        return stored[0];
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list', 'desktop.provider-profile.sign-in'],
      invoke,
    };
    const rendered = await render(client());
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      buttonByText(rendered, SETTINGS_MODELS.signInAgain).click();
      await Promise.resolve();
    });

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.sign-in', {
      provider: 'chatgpt',
      id: 'chatgpt-profile-1',
    });
    expect(rendered.textContent).toContain('gpt-4.1');
  });

  it('keeps a ChatGPT profile after revocation fails when local-only removal is declined', async () => {
    let stored: readonly Record<string, unknown>[] = [
      {
        id: 'chatgpt-profile-1',
        provider: 'chatgpt',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-4o-mini',
        createdAt: '2026-10-29T00:00:00.000Z',
        updatedAt: '2026-10-29T00:00:00.000Z',
      },
    ];
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return stored;
      if (channel === 'desktop.provider-profile.sign-out') {
        throw new Error('ChatGPT could not confirm sign-out. The saved connection was kept.');
      }
      if (channel === 'desktop.provider-profile.delete') {
        stored = [];
        return undefined;
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: [
        'desktop.provider-profile.list',
        'desktop.provider-profile.sign-out',
        'desktop.provider-profile.delete',
      ],
      invoke,
    };
    const rendered = await render(client());
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      buttonByText(rendered, SETTINGS_MODELS.signOutAndRevoke).click();
      await Promise.resolve();
    });
    await answerDialog(rendered, 'Sign out');

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.sign-out', {
      id: 'chatgpt-profile-1',
    });
    // The revocation failed, so the local-only removal is offered in a second dialog and declined.
    expect(rendered.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'does not revoke',
    );
    await answerDialog(rendered, 'Cancel');
    expect(rendered.querySelector('[role="alertdialog"]')).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.delete', {
      id: 'chatgpt-profile-1',
    });
    expect(rendered.textContent).toContain('ChatGPT could not confirm sign-out');
    expect(rendered.textContent).toContain('gpt-4o-mini');
  });
});

describe('JOY Agent Settings sign-in state', () => {
  afterEach(() => {
    delete (window as { joyDesktop?: unknown }).joyDesktop;
  });

  it('shows Signed in. on the sign-in route whose provider has a saved profile', async () => {
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list'],
      invoke: vi.fn().mockImplementation(async (channel: string) => {
        if (channel === 'desktop.provider-profile.list') {
          return [
            {
              id: 'kimi-oauth-profile',
              provider: 'kimi',
              baseUrl: 'https://api.kimi.ai/coding/v1',
              modelId: 'kimi-coding-model',
              bound: true,
              createdAt: '2026-11-18T00:00:00.000Z',
              updatedAt: '2026-11-18T00:00:00.000Z',
            },
            {
              id: 'chatgpt-oauth-profile',
              provider: 'chatgpt',
              baseUrl: 'https://api.openai.com/v1',
              modelId: 'gpt-chatgpt-model',
              bound: true,
              createdAt: '2026-11-18T00:00:00.000Z',
              updatedAt: '2026-11-18T00:00:00.000Z',
            },
          ];
        }
        return undefined;
      }),
    } as unknown as NonNullable<typeof window.joyDesktop>;

    const rendered = await render(client());
    await act(async () => {
      await Promise.resolve();
    });
    // The connection and sign-in section is open when the dialog opens.
    expect(rendered.textContent).toContain(SETTINGS_MODELS.connectionTitle);
    for (const provider of ['Kimi', 'xAI']) {
      const toggle = rendered.querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle ' + provider + ' connection routes"]',
      );
      if (toggle === null) throw new Error('Expected the ' + provider + ' route toggle');
      await act(async () => {
        toggle.click();
        await Promise.resolve();
      });
    }

    const kimiRoute = rendered.querySelector<HTMLElement>('section[aria-label="Kimi OAuth route"]');
    expect(kimiRoute?.querySelector('.joy-provider-signed-in')?.textContent).toBe('Signed in.');
    expect(kimiRoute?.querySelector('button')?.textContent?.trim()).toBe('Sign in again');
    // ChatGPT sign-in lives in AgentSlotsSection (excluded from ProviderSignInPanel to avoid duplication).
    expect(rendered.textContent).toContain('ChatGPT is connected.');
  });

  it.each([
    { remainingMs: 60_000, active: true },
    { remainingMs: -1_000, active: false },
    { remainingMs: undefined, active: false },
  ])(
    'shows the saved xAI OAuth route according to credential expiry $remainingMs',
    async ({ remainingMs, active }) => {
      const profile = {
        id: 'xai-fixture',
        provider: 'xai',
        baseUrl: 'https://api.x.ai/v1',
        modelId: 'grok-synthetic',
        bound: true,
        createdAt: '2026-11-18T00:00:00.000Z',
        updatedAt: '2026-11-18T00:00:00.000Z',
        ...(remainingMs === undefined
          ? {}
          : { xaiAuthorizationExpiresAt: Date.now() + remainingMs }),
      };
      const invoke = vi
        .fn()
        .mockImplementation(async (channel: string) =>
          channel === 'desktop.provider-profile.list' ? [profile] : profile,
        );
      window.joyDesktop = {
        channels: ['desktop.provider-profile.list', 'desktop.provider-profile.sign-in'],
        invoke,
      } as unknown as NonNullable<typeof window.joyDesktop>;
      const rendered = await render(client());
      const toggle = rendered.querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle xAI connection routes"]',
      );
      expect(toggle).not.toBeNull();
      await act(async () => toggle!.click());
      const route = rendered.querySelector<HTMLElement>('section[aria-label="xAI OAuth route"]');
      expect(route).not.toBeNull();
      expect(route?.querySelector('.joy-provider-signed-in')?.textContent ?? '').toBe(
        active ? 'Signed in.' : '',
      );
      expect(route?.textContent?.includes('saved access token has expired')).toBe(
        remainingMs !== undefined && remainingMs < 0,
      );
      if (remainingMs !== undefined) {
        const action = route?.querySelector('button');
        expect(action?.textContent?.trim()).toBe('Sign in again');
        await act(async () => action?.click());
        expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.sign-in', {
          provider: 'xai',
          id: profile.id,
        });
      }
    },
  );

  it('does not show Signed in. for a saved Kimi API-key profile on the sign-in route', async () => {
    window.joyDesktop = {
      channels: ['desktop.provider-profile.list'],
      invoke: vi.fn().mockImplementation(async (channel: string) => {
        if (channel === 'desktop.provider-profile.list') {
          return [
            {
              id: 'kimi-api-key-profile',
              provider: 'kimi',
              baseUrl: 'https://api.moonshot.ai/v1',
              modelId: 'kimi-api-model',
              bound: true,
              createdAt: '2026-11-18T00:00:00.000Z',
              updatedAt: '2026-11-18T00:00:00.000Z',
            },
          ];
        }
        return undefined;
      }),
    } as unknown as NonNullable<typeof window.joyDesktop>;

    const rendered = await render(client());
    await act(async () => {
      await Promise.resolve();
    });
    const toggle = rendered.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Kimi connection routes"]',
    );
    if (toggle === null) throw new Error('Expected the Kimi route toggle');
    await act(async () => {
      toggle.click();
      await Promise.resolve();
    });

    const kimiRoute = rendered.querySelector<HTMLElement>('section[aria-label="Kimi OAuth route"]');
    expect(kimiRoute?.querySelector('.joy-provider-signed-in')).toBeNull();
    expect(rendered.textContent).not.toContain('Signed in.');
    expect(kimiRoute?.querySelector('button')?.textContent?.trim()).not.toBe('Sign in again');
  });

  it('says Usage limit reached in the status banner when the connection stopped on a provider usage limit', async () => {
    const limited: ByokSessionStatus = {
      provider: 'openrouter',
      modelId: 'openrouter/verified-model',
      capability: 'incompatible',
      message: 'The provider says the usage limit is reached. Try again later.',
      reason: 'rate-limited',
    };
    const rendered = await render(client(), limited);

    const banner = rendered.querySelector('.joy-settings-active-state');
    expect(banner?.textContent).toBe('Usage limit reached');
    expect(rendered.textContent).not.toContain('Connection failed. See the details below.');
  });

  it('keeps Connection failed in the status banner for a failure with no usage limit', async () => {
    const failed: ByokSessionStatus = {
      provider: 'openrouter',
      modelId: 'openrouter/verified-model',
      capability: 'incompatible',
      message: 'The provider responded with an error.',
    };
    const rendered = await render(client(), failed);

    expect(rendered.querySelector('.joy-settings-active-state')?.textContent).toBe(
      'Connection failed. See the details below.',
    );
  });

  it('renders Telegram Continuation closed and off by default beside Connections Hub without browser token entry', async () => {
    delete window.joyDesktop;
    const rendered = await render(client(), readyStatus);

    const trigger = rendered.querySelector<HTMLButtonElement>(
      '[data-testid="telegram-accordion-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(rendered.querySelector('[data-testid="telegram-connection-panel"]')).toBeNull();

    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });

    expect(rendered.querySelector('[data-testid="telegram-desktop-only-notice"]')).not.toBeNull();
    expect(rendered.querySelector('[data-testid="telegram-token-input"]')).toBeNull();
  });

  it('shows ACP override explanation for empty Active/Creative slots and shows active Qwen ACP route in Telegram Continuation with zero provider profiles', async () => {
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      writeApprovalPolicy: 'staged-proposal',
    });
    const emptySlots = [
      {
        id: 'workhorse',
        label: 'Workhorse',
        profileId: null,
        profileName: null,
        profileProvider: null,
        model: null,
        instructions: '',
        settings: {},
        ready: false,
      },
      {
        id: 'creative',
        label: 'Creative Brain',
        profileId: null,
        profileName: null,
        profileProvider: null,
        model: null,
        instructions: '',
        settings: {},
        ready: false,
      },
    ];
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return [];
      if (channel === 'desktop.agent-slots.list') return emptySlots;
      if (channel === 'desktop.acp.list-agents') {
        return [
          {
            id: 'qwen',
            name: 'Qwen Code',
            summary: 'Qwen Code local harness',
            installed: true,
            authReady: true,
            remoteCapability: {
              supportsRemotePlanOnly: true,
              exactResumeSupported: true,
              historyContinuationSupported: true,
              reason: 'Qwen Code supports restricted replies-only Telegram continuation.',
            },
          },
        ];
      }
      if (channel === 'desktop.telegram.status') {
        return {
          enabled: true,
          paused: false,
          connected: true,
          polling: true,
          localOnly: false,
          grantGeneration: 1,
          editorGeneration: 1,
          editorRegistered: true,
          bot: { id: '888', username: 'joy_acp_bot', firstName: 'JOY ACP Bot' },
          pairing: {
            confirmed: true,
            pairingId: 'pair-1',
            senderLabel: '@owner',
            challenge: { status: 'idle' },
          },
          activeGrantCount: 0,
        };
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: [
        'desktop.provider-profile.list',
        'desktop.agent-slots.list',
        'desktop.acp.list-agents',
        'desktop.telegram.status',
      ],
      invoke,
      onTelegramStatus: () => () => undefined,
    } as unknown as NonNullable<typeof window.joyDesktop>;

    const rendered = await render(client(), undefined);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Active/Creative slots stay empty ("Not set", zero fake provider slots), with subtle ACP override explanation
    const slotCards = [...rendered.querySelectorAll<HTMLElement>('.agent-slot-card')];
    expect(slotCards).toHaveLength(2);
    for (const card of slotCards) {
      expect(card.textContent).toContain('Not set');
    }
    const overrideNote = rendered.querySelector('[data-testid="agent-slots-acp-override-note"]');
    expect(overrideNote?.textContent).toContain('Qwen Code (ACP)');
    expect(overrideNote?.textContent).toContain('overrides these saved provider slots');

    // Expanding Telegram Continuation displays Qwen Code · Qwen3.8-Flash (ACP · replies-only) and Ready, NOT "no tested model selected yet"
    const tgTrigger = rendered.querySelector<HTMLButtonElement>(
      '[data-testid="telegram-accordion-trigger"]',
    );
    await act(async () => {
      tgTrigger?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const tgPanel = rendered.querySelector('[data-testid="telegram-connection-panel"]');
    expect(tgPanel?.textContent).toContain('Qwen Code · Qwen3.8-Flash (ACP)');
    expect(tgPanel?.querySelector('[data-testid="telegram-active-route"]')?.textContent).toContain(
      'Ready',
    );
    expect(tgPanel?.textContent).not.toContain('no tested model selected yet');
  });

  it('shows Checking readiness before ACP scan finishes and renders Unavailable with capability reason for installed signed-in unsupported harnesses', async () => {
    acpSelectionStore.select({
      agentId: 'grok',
      agentName: 'Grok Build',
      modelOptionId: 'grok-4.7',
      modelName: 'Grok 4.7',
      writeApprovalPolicy: 'staged-proposal',
    });

    let resolveScan!: (agents: readonly Record<string, unknown>[]) => void;
    const scanPromise = new Promise<readonly Record<string, unknown>[]>((resolve) => {
      resolveScan = resolve;
    });

    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return [];
      if (channel === 'desktop.agent-slots.list') return [];
      if (channel === 'desktop.acp.list-agents') return scanPromise;
      if (channel === 'desktop.telegram.status') {
        return {
          enabled: true,
          paused: false,
          connected: true,
          polling: true,
          localOnly: false,
          grantGeneration: 1,
          editorGeneration: 1,
          editorRegistered: true,
          bot: { id: '888', username: 'joy_acp_bot', firstName: 'JOY ACP Bot' },
          pairing: {
            confirmed: true,
            pairingId: 'pair-1',
            senderLabel: '@owner',
            challenge: { status: 'idle' },
          },
          activeGrantCount: 0,
        };
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: [
        'desktop.provider-profile.list',
        'desktop.agent-slots.list',
        'desktop.acp.list-agents',
        'desktop.telegram.status',
      ],
      invoke,
      onTelegramStatus: () => () => undefined,
    } as unknown as NonNullable<typeof window.joyDesktop>;

    const rendered = await render(client(), undefined);
    const tgTrigger = rendered.querySelector<HTMLButtonElement>(
      '[data-testid="telegram-accordion-trigger"]',
    );
    await act(async () => {
      tgTrigger?.click();
      await Promise.resolve();
    });

    // Before scan completes, never falsely report Ready
    const routeBeforeScan = rendered.querySelector('[data-testid="telegram-active-route"]');
    expect(routeBeforeScan?.textContent).toContain('Checking readiness');
    expect(routeBeforeScan?.textContent).not.toContain('· Ready');

    // Scan finishes: Grok is installed and authReady, but remoteCapability.supportsRemotePlanOnly is false
    await act(async () => {
      resolveScan([
        {
          id: 'grok',
          name: 'Grok Build',
          summary: 'Grok local harness',
          installed: true,
          authReady: true,
          remoteCapability: {
            supportsRemotePlanOnly: false,
            exactResumeSupported: false,
            historyContinuationSupported: false,
            reason: 'Grok Build cannot enforce replies-only tool restriction in remote mode.',
          },
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });

    const routeAfterScan = rendered.querySelector('[data-testid="telegram-active-route"]');
    expect(routeAfterScan?.textContent).toContain('Grok Build · Grok 4.7 (ACP)');
    expect(routeAfterScan?.textContent).toContain('Unavailable');
    expect(routeAfterScan?.textContent).toContain(
      'Grok Build cannot enforce replies-only tool restriction in remote mode.',
    );
    expect(routeAfterScan?.textContent).not.toContain('· Ready');
  });

  it('exposes standard InvokePattern button semantics on Use <Harness>, uses custom styled model pickers for small ACP catalogs, and reveals ACP from Connections quick-jump (BUG-P11-JC-02, BUG-P11-JC-03)', async () => {
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'desktop.provider-profile.list') return [];
      if (channel === 'desktop.agent-slots.list') return [];
      if (channel === 'desktop.acp.list-agents') {
        return [
          {
            id: 'qwen',
            name: 'Qwen Code',
            summary: 'Qwen coding harness',
            installed: true,
            authReady: true,
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                currentValue: 'qwen4-max',
                options: [
                  { value: 'qwen4-max', name: 'Qwen4-Max' },
                  { value: 'qwen3.8-max', name: 'Qwen3.8-Max' },
                  { value: 'qwen3.8-flash', name: 'Qwen3.8-Flash' },
                ],
              },
            ],
          },
          {
            id: 'grok',
            name: 'Grok Build',
            summary: 'Grok coding harness',
            installed: true,
            authReady: true,
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                currentValue: 'grok-4.7',
                options: [
                  { value: 'grok-4.7', name: 'Grok 4.7' },
                  { value: 'grok-4.6', name: 'Grok 4.6' },
                ],
              },
            ],
          },
        ];
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: [
        'desktop.provider-profile.list',
        'desktop.agent-slots.list',
        'desktop.acp.list-agents',
      ],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Fragment>
          <JoyAgentSettingsDialog
            policy={DEFAULT_AGENT_POLICY}
            onPolicyChange={vi.fn()}
            engineClient={client()}
            onOpenModelDrawer={vi.fn()}
            onClose={vi.fn()}
          />
          <AppDialogHost />
        </Fragment>,
      );
    });

    // Quick-jump action sits beside "Browse models and connections" and opens + scrolls to ACP.
    const jumpBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="joy-settings-jump-acp"]',
    );
    expect(jumpBtn).not.toBeNull();
    expect(jumpBtn?.textContent?.trim()).toBe('Local Harnesses (ACP)');

    await act(async () => {
      jumpBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const acpAccordion = container.querySelector('[data-testid="joy-acp-harnesses-accordion"]');
    expect(acpAccordion?.classList.contains('is-open')).toBe(true);

    // BUG-P11-JC-03: Use Qwen Code must NOT carry aria-pressed (which forces UIA TogglePattern instead of InvokePattern).
    const useQwenBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Use Qwen Code"]',
    );
    expect(useQwenBtn).not.toBeNull();
    expect(useQwenBtn?.getAttribute('aria-pressed')).toBeNull();
    expect(useQwenBtn?.getAttribute('data-acp-active')).toBe('false');

    // BUG-P11-JC-02: Qwen Code (3 models) & Grok Build (2 models) render the custom styled picker button, NOT raw native <select>.
    const qwenRow = container.querySelector('li[data-acp-agent-id="qwen"]');
    expect(qwenRow?.querySelector('select')).toBeNull();
    const qwenPickerBtn = qwenRow?.querySelector<HTMLButtonElement>(
      'button.joy-acp-model-picker-trigger[aria-label="Qwen Code model"]',
    );
    expect(qwenPickerBtn).not.toBeNull();
    expect(qwenPickerBtn?.textContent).toContain('Qwen4-Max');
    expect(qwenPickerBtn?.textContent).toContain('3 models');

    const grokRow = container.querySelector('li[data-acp-agent-id="grok"]');
    expect(grokRow?.querySelector('select')).toBeNull();
    expect(
      grokRow?.querySelector('button.joy-acp-model-picker-trigger[aria-label="Grok Build model"]'),
    ).not.toBeNull();

    // Opening Qwen's custom picker lets the user select another model cleanly.
    await act(async () => {
      qwenPickerBtn?.click();
    });
    const optionBtn = [
      ...(qwenRow?.querySelectorAll<HTMLButtonElement>('.joy-acp-model-option-btn') ?? []),
    ].find((btn) => btn.textContent?.includes('Qwen3.8-Max'));
    expect(optionBtn).not.toBeNull();
    await act(async () => {
      optionBtn?.click();
    });
    expect(qwenPickerBtn?.textContent).toContain('Qwen3.8-Max');

    // Clicking Use Qwen Code activates it and switches label cleanly without aria-pressed.
    await act(async () => {
      useQwenBtn?.click();
    });
    expect(acpSelectionStore.getSnapshot()?.agentId).toBe('qwen');
    expect(acpSelectionStore.getSnapshot()?.modelOptionId).toBe('qwen3.8-max');
    const deactivateBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Deactivate Qwen Code"]',
    );
    expect(deactivateBtn).not.toBeNull();
    expect(deactivateBtn?.getAttribute('aria-pressed')).toBeNull();
    expect(deactivateBtn?.getAttribute('data-acp-active')).toBe('true');
  });

  it('scrolls Privacy accordion into view when expanded under Safety and limits so Local-only mode clears the footer (BUG-P11-JC-06)', async () => {
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });
    try {
      const rendered = await render(client());
      await act(async () => buttonByText(rendered, 'Safety and limits').click());

      const privacyAccordion = rendered.querySelector<HTMLElement>(
        '[data-testid="joy-settings-privacy-accordion"]',
      );
      expect(privacyAccordion).not.toBeNull();
      const privacyTrigger =
        privacyAccordion?.querySelector<HTMLButtonElement>('.joy-accordion-trigger');
      expect(privacyTrigger?.getAttribute('aria-expanded')).toBe('false');

      await act(async () => {
        privacyTrigger?.click();
      });

      expect(privacyTrigger?.getAttribute('aria-expanded')).toBe('true');
      expect(
        privacyAccordion?.querySelector<HTMLInputElement>('input[type="checkbox"]'),
      ).not.toBeNull();
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'nearest' });
    } finally {
      rafSpy.mockRestore();
    }
  });
});
