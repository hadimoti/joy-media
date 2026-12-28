import { describe, expect, it } from 'vitest';
import {
  LOCAL_BRIDGES_CONFIG_VERSION,
  LOCAL_BRIDGES_STORAGE_KEY,
  STRATA_DEFAULT_ELASTIC_RESERVE_MIB,
  STRATA_DEFAULT_TIMEOUT_MS,
  createDefaultLocalBridgesConfig,
  createDefaultStrataBridgeConfig,
  createDefaultWanGpBridgeConfig,
  normalizeStrataBaseUrl,
  normalizeWanGpMcpUrl,
  parseLocalBridgesConfig,
  validateLocalBridgesConfig,
  validateStrataBridgeConfig,
  validateWanGpBridgeConfig,
} from './local-bridges.js';
import {
  STRATA_DEFAULT_BASE_URL,
  WANGP_DEFAULT_MCP_URL,
  WANGP_STANDALONE_MCP_URL,
} from './registry.js';
import { createMemorySecretStore } from './secrets.js';

describe('local bridges config contract (Strata + WanGP, v1.2.3)', () => {
  it('provides safe disabled loopback defaults matching the v1.2.3 plan', () => {
    const defaults = createDefaultLocalBridgesConfig();
    expect(LOCAL_BRIDGES_CONFIG_VERSION).toBe(1);
    expect(LOCAL_BRIDGES_STORAGE_KEY).toBe('joy-media.local-bridges.v1');
    expect(defaults.strata).toEqual({
      enabled: false,
      baseUrl: 'http://127.0.0.1:8080/v1',
      allowLan: false,
      profileId: '',
      defaultModelId: '',
      defaultEffort: 'medium',
      timeoutMs: 600_000,
      gpuCoexistenceMode: 'unload-during-visual',
      elasticReserveMib: 12_000,
    });
    expect(defaults.strata.baseUrl).toBe(STRATA_DEFAULT_BASE_URL);
    expect(defaults.strata.timeoutMs).toBe(STRATA_DEFAULT_TIMEOUT_MS);
    expect(defaults.strata.elasticReserveMib).toBe(STRATA_DEFAULT_ELASTIC_RESERVE_MIB);
    expect(defaults.wangp).toEqual({
      enabled: false,
      mcpUrl: 'http://127.0.0.1:8000/mcp',
      allowLan: false,
      authMode: 'none',
      workspaceMode: 'per-project',
    });
    expect(defaults.wangp.mcpUrl).toBe(WANGP_DEFAULT_MCP_URL);
    expect(WANGP_STANDALONE_MCP_URL).toBe('http://127.0.0.1:7866/mcp');
    expect(Object.isFrozen(defaults)).toBe(true);
    expect(Object.isFrozen(defaults.strata)).toBe(true);
    expect(Object.isFrozen(defaults.wangp)).toBe(true);
  });

  it('normalizes bare root origins for Strata (/v1) and WanGP (/mcp)', () => {
    expect(normalizeStrataBaseUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/v1');
    expect(normalizeStrataBaseUrl('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080/v1');
    expect(normalizeStrataBaseUrl('http://127.0.0.1:8080/v1/')).toBe('http://127.0.0.1:8080/v1');
    expect(normalizeStrataBaseUrl('http://127.0.0.1:8080/custom/v1/')).toBe(
      'http://127.0.0.1:8080/custom/v1',
    );
    expect(normalizeWanGpMcpUrl('http://127.0.0.1:8000')).toBe('http://127.0.0.1:8000/mcp');
    expect(normalizeWanGpMcpUrl('http://127.0.0.1:7866/')).toBe('http://127.0.0.1:7866/mcp');
    expect(normalizeWanGpMcpUrl('http://127.0.0.1:7866/mcp/')).toBe('http://127.0.0.1:7866/mcp');
  });

  it('validates complete Strata and WanGP configs including opt-in LAN and detectedMeta', () => {
    const valid = validateLocalBridgesConfig({
      version: 1,
      strata: {
        enabled: true,
        baseUrl: 'http://10.99.99.2:8080',
        allowLan: true,
        profileId: 'strata-main',
        defaultModelId: 'nemochonk-95b',
        defaultEffort: 'high',
        reasoningBudgetTokens: 4_096,
        timeoutMs: 900_000,
        gpuCoexistenceMode: 'elastic-vram',
        elasticReserveMib: 14_000,
        detectedMeta: {
          contextLength: 65_536,
          maxOutputTokens: 32_768,
          supportsTools: true,
          supportsParallelToolCalls: true,
          supportsVision: true,
          engineLoaded: true,
          isSleeping: false,
        },
      },
      wangp: {
        enabled: true,
        mcpUrl: 'http://192.168.1.50:7866',
        allowLan: true,
        authMode: 'mcp-oauth',
        defaultVideoModelId: 'wan2.2-t2v',
        defaultImageModelId: 'flux.2',
        defaultTemplateVideo: 'gen_video',
        defaultTemplateImage: 'gen_image',
        workspaceMode: 'selected',
      },
    });
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    expect(valid.value.strata.baseUrl).toBe('http://10.99.99.2:8080/v1');
    expect(valid.value.wangp.mcpUrl).toBe('http://192.168.1.50:7866/mcp');
    expect(valid.value.strata.detectedMeta?.maxOutputTokens).toBe(32_768);
  });

  it('rejects private LAN addresses unless allowLan is true, and always refuses unsafe hosts', () => {
    expect(
      validateStrataBridgeConfig({
        enabled: true,
        baseUrl: 'http://10.99.99.2:8080/v1',
        allowLan: false,
      }).ok,
    ).toBe(false);

    for (const badUrl of [
      'http://169.254.169.254:8080/v1',
      'http://0.0.0.0:8080/v1',
      'http://224.0.0.1:8080/v1',
      'http://user:pass@127.0.0.1:8080/v1',
      'http://127.0.0.1:8080/v1?foo=bar',
      'http://127.0.0.1:8080/v1#frag',
      'http://studio.local:8080/v1',
      'https://api.example.com/v1',
    ]) {
      expect(
        validateStrataBridgeConfig({ enabled: true, baseUrl: badUrl, allowLan: true }).ok,
        badUrl,
      ).toBe(false);
    }

    expect(
      validateWanGpBridgeConfig({
        enabled: true,
        mcpUrl: 'http://192.168.1.25:8000/mcp',
        allowLan: false,
      }).ok,
    ).toBe(false);
  });

  it('rejects forbidden secret fields and leaked credentials from SecretStore', async () => {
    const withSecretField = validateLocalBridgesConfig({
      version: 1,
      strata: { ...createDefaultStrataBridgeConfig(), apiKey: 'sk-should-not-be-here' },
      wangp: { ...createDefaultWanGpBridgeConfig(), bearerToken: 'tok-should-not-be-here' },
    });
    expect(withSecretField.ok).toBe(false);
    if (!withSecretField.ok) {
      expect(withSecretField.issues.map((i) => i.code)).toContain('SECRET_NOT_ALLOWED');
    }

    const store = createMemorySecretStore();
    await store.set('strata_key', 'super-secret-strata-value-999');
    const leaked = validateLocalBridgesConfig(
      {
        version: 1,
        strata: {
          ...createDefaultStrataBridgeConfig(),
          defaultModelId: 'super-secret-strata-value-999',
        },
        wangp: createDefaultWanGpBridgeConfig(),
      },
      store,
    );
    expect(leaked.ok).toBe(false);

    const parsedLeaked = parseLocalBridgesConfig(
      {
        version: 1,
        strata: {
          ...createDefaultStrataBridgeConfig(),
          enabled: true,
          defaultModelId: 'super-secret-strata-value-999',
        },
        wangp: { ...createDefaultWanGpBridgeConfig(), enabled: true },
      },
      store,
    );
    expect(parsedLeaked.degraded).toBe(true);
    expect(parsedLeaked.config.strata.enabled).toBe(false);
    expect(parsedLeaked.config.wangp.enabled).toBe(false);
  });

  it('rejects out-of-range numeric settings and degrades honestly on parseLocalBridgesConfig', () => {
    expect(validateStrataBridgeConfig({ timeoutMs: 1_000 }).ok).toBe(false);
    expect(validateStrataBridgeConfig({ reasoningBudgetTokens: 10 }).ok).toBe(false);
    expect(validateStrataBridgeConfig({ elasticReserveMib: 100 }).ok).toBe(false);
    expect(validateWanGpBridgeConfig({ authMode: 'oauth2' }).ok).toBe(false);

    const parsed = parseLocalBridgesConfig({
      version: 1,
      strata: { enabled: true, timeoutMs: 100 },
      wangp: { enabled: true, mcpUrl: 'http://127.0.0.1:7866' },
    });
    expect(parsed.degraded).toBe(true);
    expect(parsed.config.strata.enabled).toBe(false);
    expect(parsed.config.wangp.enabled).toBe(true);
    expect(parsed.config.wangp.mcpUrl).toBe('http://127.0.0.1:7866/mcp');
  });

  it('preserves a valid sibling section when SecretStore is passed and only non-secret validation fails', async () => {
    const store = createMemorySecretStore();
    await store.set('strata_key', 'secret-value-not-in-config-123');
    const parsed = parseLocalBridgesConfig(
      {
        version: 1,
        strata: { enabled: true, baseUrl: 'http://127.0.0.1:8080/v1', defaultModelId: 'strata-q4' },
        wangp: { enabled: true, authMode: 'invalid-auth-mode' },
      },
      store,
    );
    expect(parsed.degraded).toBe(true);
    expect(parsed.config.strata.enabled).toBe(true);
    expect(parsed.config.strata.defaultModelId).toBe('strata-q4');
    expect(parsed.config.wangp.enabled).toBe(false);
  });
});
