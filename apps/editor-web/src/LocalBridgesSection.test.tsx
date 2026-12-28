// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultLocalBridgesConfig } from '@joy-media/provider-sdk';
import { LocalBridgesSection } from './LocalBridgesSection.js';
import { PersonalGenerationStudio } from './PersonalGenerationStudio.js';
import { saveDesktopLocalBridges } from './desktop-client.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('LocalBridgesSection (Strata LLM + WanGP Visuals)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let invokeMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const config = createDefaultLocalBridgesConfig();
    invokeMock = vi.fn(async (channel: string, payload?: unknown) => {
      switch (channel) {
        case 'desktop.personal-providers.list':
          return [];
        case 'desktop.personal-providers.connect':
          return {
            providerId: 'wangp',
            displayName: 'WanGP',
            status: 'connected',
            activeAccountRefId: 'wangp-oauth-1',
            accounts: [],
          };
        case 'desktop.personal-providers.disconnect':
          return {
            providerId: 'wangp',
            displayName: 'WanGP',
            status: 'disconnected',
            accounts: [],
          };
        case 'desktop.local-bridges.get':
          return {
            config,
            hasStrataApiKey: true,
            hasWangpBearerToken: false,
          };
        case 'desktop.local-bridges.save':
          return {
            config: payload,
            hasStrataApiKey: true,
            hasWangpBearerToken: false,
          };
        case 'desktop.local-bridges.inspect-strata':
          return {
            inspection: {
              ok: true,
              loaded: true,
              origin: 'http://127.0.0.1:8080',
              baseUrl: 'http://127.0.0.1:8080/v1',
              models: [
                {
                  id: 'nemochonk-95b',
                  name: 'NemoChonk 95B',
                  contextLength: 65536,
                  maxOutputTokens: 32768,
                  modalities: ['text', 'vision'],
                },
              ],
              capabilities: {
                supportsTools: true,
                supportsParallelToolCalls: true,
                supportsVision: true,
                isSleeping: false,
              },
            },
            config: {
              ...config,
              strata: {
                ...config.strata,
                defaultModelId: 'nemochonk-95b',
                detectedMeta: {
                  contextLength: 65536,
                  maxOutputTokens: 32768,
                  supportsTools: true,
                  supportsVision: true,
                  engineLoaded: true,
                  isSleeping: false,
                },
              },
            },
          };
        case 'desktop.local-bridges.control-strata':
          return {
            control: { ok: true, action: (payload as { action: string }).action, status: 200 },
            config: {
              ...config,
              strata: {
                ...config.strata,
                detectedMeta: {
                  contextLength: 65536,
                  supportsTools: true,
                  supportsVision: true,
                  engineLoaded: (payload as { action: string }).action === 'load',
                  isSleeping: false,
                },
              },
            },
          };
        case 'desktop.provider-profile.save':
          return { id: 'prof-strata-1', ...(payload as object) };
        case 'desktop.agent-slots.save':
          return { ok: true };
        case 'desktop.personal-generation.discover':
          return {
            providerId: 'wangp',
            accountRefId: 'local_wangp',
            connectionGeneration: 1,
            discoveredAt: new Date().toISOString(),
            eligibleBalanceKnown: true,
            eligibleBalanceUnits: 0,
            balanceUnitLabel: 'local GPU (0 credits)',
            models: [
              {
                modelId: 'wan2.2-i2v',
                displayName: 'Wan 2.2 I2V',
                mediaKind: 'video',
                supportsImageConditioning: true,
              },
              {
                modelId: 'flux-2',
                displayName: 'FLUX.2',
                mediaKind: 'image',
                supportsImageConditioning: true,
              },
            ],
          };
        default:
          return { ok: true };
      }
    });

    (window as unknown as { joyDesktop?: unknown }).joyDesktop = {
      channels: [
        'desktop.personal-providers.list',
        'desktop.personal-providers.connect',
        'desktop.personal-providers.disconnect',
        'desktop.local-bridges.get',
        'desktop.local-bridges.save',
        'desktop.local-bridges.set-secret',
        'desktop.local-bridges.clear-secret',
        'desktop.local-bridges.inspect-strata',
        'desktop.local-bridges.control-strata',
        'desktop.provider-profile.save',
        'desktop.agent-slots.save',
        'desktop.personal-generation.discover',
      ],
      invoke: invokeMock,
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (window as unknown as { joyDesktop?: unknown }).joyDesktop;
  });

  it('renders Strata & WanGP cards, syncs live telemetry, assigns Workhorse slot, toggles URL presets, and discloses WanGP Community License 2.0', async () => {
    const onSlotsChanged = vi.fn();
    await act(async () => {
      root.render(<LocalBridgesSection onSlotsChanged={onSlotsChanged} />);
      await flushMicrotasks();
    });

    // Both bridge cards and WanGP nominative license disclosure render immediately.
    expect(container.querySelector('[data-testid="strata-bridge-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="wangp-bridge-card"]')).not.toBeNull();
    const disclosure = container.querySelector('[data-testid="wangp-license-disclosure"]');
    expect(disclosure?.textContent).toContain('DeepBeepMeep');
    expect(disclosure?.textContent).toContain('WanGP Community License 2.0');
    expect(disclosure?.textContent).toContain('Made with WanGP');

    // Secret values are never shown in inputs; saved flag shows Clear button.
    const keyInput = container.querySelector<HTMLInputElement>(
      '[data-testid="strata-api-key-input"]',
    );
    expect(keyInput?.value).toBe('');
    expect(keyInput?.getAttribute('dir')).toBe('ltr');
    expect(container.querySelector('[data-testid="strata-clear-key-btn"]')).not.toBeNull();

    // Test & Sync Strata populates telemetry pill with Loaded · model · ctx · Tools · Vision.
    const syncStrataBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="strata-test-sync-btn"]',
    )!;
    await act(async () => {
      syncStrataBtn.click();
      await flushMicrotasks();
    });
    const pill = container.querySelector('[data-testid="strata-telemetry-pill"]');
    expect(pill?.textContent).toContain('Loaded');
    expect(pill?.textContent).toContain('nemochonk-95b');
    expect(pill?.textContent).toContain('66K ctx');
    expect(pill?.textContent).toContain('Tools');
    expect(pill?.textContent).toContain('Vision');

    // 1-click Set as JoyCode Workhorse saves Strata profile + updates workhorse slot.
    const setWorkhorseBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="strata-set-workhorse-btn"]',
    )!;
    await act(async () => {
      setWorkhorseBtn.click();
      await flushMicrotasks();
    });
    expect(invokeMock).toHaveBeenCalledWith(
      'desktop.provider-profile.save',
      expect.objectContaining({
        provider: 'strata',
        modelId: 'nemochonk-95b',
        baseUrl: 'http://127.0.0.1:8080/v1',
      }),
    );
    expect(invokeMock).toHaveBeenCalledWith(
      'desktop.agent-slots.save',
      expect.objectContaining({
        id: 'workhorse',
        draft: expect.objectContaining({
          profileId: 'prof-strata-1',
          model: 'nemochonk-95b',
        }),
      }),
    );
    expect(onSlotsChanged).toHaveBeenCalledTimes(1);

    // WanGP Standalone preset switches MCP URL cleanly.
    const standalonePreset = container.querySelector<HTMLButtonElement>(
      '[data-testid="wangp-preset-standalone"]',
    )!;
    await act(async () => {
      standalonePreset.click();
      await flushMicrotasks();
    });
    const mcpUrlInput = container.querySelector<HTMLInputElement>('[data-testid="wangp-mcp-url"]')!;
    expect(mcpUrlInput.value).toBe('http://127.0.0.1:7866/mcp');

    // Sync WanGP models populates video & image model selectors.
    const syncWangpBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="wangp-sync-models-btn"]',
    )!;
    await act(async () => {
      syncWangpBtn.click();
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="wangp-status-badge"]')?.textContent).toBe(
      '2 model(s)',
    );
    expect(container.querySelector('[data-testid="wangp-video-model-select"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="wangp-image-model-select"]')).not.toBeNull();

    // Switching authMode to mcp-oauth renders Connect OAuth 2.1 button and wires connect/disconnect.
    const authSelect = container.querySelector<HTMLSelectElement>(
      '[data-testid="wangp-auth-mode-select"]',
    )!;
    await act(async () => {
      authSelect.value = 'mcp-oauth';
      authSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await flushMicrotasks();
    });
    const connectBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="wangp-oauth-connect-btn"]',
    );
    expect(connectBtn).not.toBeNull();
    await act(async () => {
      connectBtn!.click();
      await flushMicrotasks();
    });
    expect(invokeMock).toHaveBeenCalledWith('desktop.personal-providers.connect', {
      providerId: 'wangp',
    });
    const disconnectBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="wangp-oauth-disconnect-btn"]',
    );
    expect(disconnectBtn).not.toBeNull();
    await act(async () => {
      disconnectBtn!.click();
      await flushMicrotasks();
    });
    expect(invokeMock).toHaveBeenCalledWith('desktop.personal-providers.disconnect', {
      providerId: 'wangp',
      accountRefId: 'wangp-oauth-1',
    });
  });

  it('refreshes active Workhorse slot after linked Strata settings update and inspect', async () => {
    const onSlotsChanged = vi.fn();
    const linkedConfig = {
      ...createDefaultLocalBridgesConfig(),
      strata: {
        ...createDefaultLocalBridgesConfig().strata,
        enabled: true,
        profileId: 'prof-strata-linked',
        defaultModelId: 'nemochonk-95b',
      },
    };
    const origInvoke = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === 'desktop.local-bridges.get') {
        return { config: linkedConfig, hasStrataApiKey: true, hasWangpBearerToken: false };
      }
      if (channel === 'desktop.local-bridges.inspect-strata') {
        return {
          inspection: {
            ok: true,
            loaded: true,
            origin: 'http://127.0.0.1:8080',
            baseUrl: 'http://127.0.0.1:8080/v1',
            models: [{ id: 'nemochonk-95b', name: 'NemoChonk 95B', maxOutputTokens: 32768 }],
            capabilities: {
              supportsTools: true,
              supportsParallelToolCalls: true,
              supportsVision: true,
              isSleeping: false,
            },
          },
          config: linkedConfig,
        };
      }
      return origInvoke(channel, payload);
    });

    await act(async () => {
      root.render(<LocalBridgesSection onSlotsChanged={onSlotsChanged} />);
      await flushMicrotasks();
    });

    const syncStrataBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="strata-test-sync-btn"]',
    )!;
    await act(async () => {
      syncStrataBtn.click();
      await flushMicrotasks();
    });
    expect(onSlotsChanged).toHaveBeenCalledTimes(1);

    const allowLanToggle = container.querySelector<HTMLInputElement>(
      '[data-testid="strata-allow-lan-toggle"]',
    )!;
    expect(allowLanToggle).not.toBeNull();
    await act(async () => {
      allowLanToggle.click();
      await flushMicrotasks();
    });
    expect(onSlotsChanged).toHaveBeenCalledTimes(2);
  });

  it('refreshes mounted PersonalGenerationStudio immediately when WanGP is enabled via saveDesktopLocalBridges', async () => {
    let currentConfig = createDefaultLocalBridgesConfig();
    const origInvoke = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === 'desktop.local-bridges.get') {
        return {
          config: currentConfig,
          hasStrataApiKey: false,
          hasWangpBearerToken: false,
        };
      }
      if (channel === 'desktop.local-bridges.save') {
        currentConfig = payload as typeof currentConfig;
        return {
          config: currentConfig,
          hasStrataApiKey: false,
          hasWangpBearerToken: false,
        };
      }
      if (channel === 'desktop.personal-generation.jobs') {
        return [];
      }
      if (channel === 'desktop.personal-generation.discover') {
        return {
          providerId: 'wangp',
          models: [{ modelId: 'wan2.1-t2v', displayName: 'Wan 2.1 T2V', mediaKind: 'video' }],
        };
      }
      return origInvoke(channel, payload);
    });

    await act(async () => {
      root.render(<PersonalGenerationStudio standalone projectId="p1" />);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="pa-generation-studio-empty"]')).not.toBeNull();

    await act(async () => {
      await saveDesktopLocalBridges({
        ...currentConfig,
        wangp: { ...currentConfig.wangp, enabled: true },
      });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="pa-generation-studio"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="pa-gen-select-wangp"]')).not.toBeNull();
  });
});
