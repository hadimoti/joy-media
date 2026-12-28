import { describe, expect, it } from 'vitest';
import {
  CUSTOM_PROVIDER_AUTH,
  CUSTOM_PROVIDER_ID,
  LOCAL_BRIDGE_PROVIDER_IDS,
  PROVIDER_REGISTRY,
  REGISTRY_PROVIDER_IDS,
  STRATA_DEFAULT_BASE_URL,
  STRATA_PROVIDER_ID,
  WANGP_DEFAULT_MCP_URL,
  WANGP_PROVIDER_ID,
  WANGP_STANDALONE_MCP_URL,
  XAI_OAUTH_INFERENCE_BASE_URL,
  defaultBaseUrl,
  endpointUrl,
  evaluateEndpoint,
  findRegistryProvider,
  findRegistryRegion,
  getProviderThinkingMode,
  isAuthGated,
  isAuthMethodPermitted,
  isLocalBridgeProviderId,
  isRfc1918Ipv4,
  isSignInProvider,
  normalizeStrataBaseUrl,
  normalizeWanGpMcpUrl,
  offeredAuthMethods,
  permittedAuthMethods,
  signInProviders,
} from './registry.js';

describe('provider registry', () => {
  it('lists each provider id once, with a fixed API style and at least one region', () => {
    expect(PROVIDER_REGISTRY.map((provider) => provider.id)).toEqual([...REGISTRY_PROVIDER_IDS]);
    for (const provider of PROVIDER_REGISTRY) {
      expect(provider.regions.length).toBeGreaterThan(0);
      expect(['chat-completions', 'anthropic-messages', 'chatgpt-responses']).toContain(
        provider.api,
      );
    }
  });

  it('speaks Anthropic Messages only for Claude', () => {
    const apis = Object.fromEntries(PROVIDER_REGISTRY.map((p) => [p.id, p.api]));
    expect(apis.claude).toBe('anthropic-messages');
    expect(apis.openai).toBe('chat-completions');
    expect(apis.kimi).toBe('chat-completions');
  });

  it('keeps the ChatGPT API and sign-in routes while adding xAI and DeepSeek', () => {
    expect(REGISTRY_PROVIDER_IDS).toEqual([
      'openai',
      'grok',
      'claude',
      'minimax',
      'gemini',
      'kimi',
      'openrouter',
      'chatgpt',
      'xai',
      'deepseek',
    ]);
    expect(findRegistryProvider('openai')?.auth.methods).toEqual(['api-key']);
    expect(findRegistryProvider('chatgpt')?.auth.methods).toEqual(['subscription-sign-in']);
    expect(findRegistryProvider('chatgpt')?.signInOnly).toBe(true);
    expect(findRegistryProvider('claude')?.api).toBe('anthropic-messages');
    expect(findRegistryProvider('minimax')?.auth).toMatchObject({
      methods: ['api-key'],
      sourceDate: '2026-11-01',
    });
    expect(findRegistryProvider('minimax')?.auth.gated).toBeUndefined();
    expect(findRegistryProvider('minimax')?.auth.unverified).toBeUndefined();
    expect(findRegistryProvider('kimi')?.auth).toMatchObject({ gated: true, unverified: true });
  });

  it('registers exact D22 API and OAuth bases that pass the endpoint policy', () => {
    const bases = [
      ['openai', 'https://api.openai.com/v1'],
      ['kimi', 'https://api.moonshot.ai/v1'],
      ['minimax', 'https://api.minimax.io/v1'],
      ['minimax', 'https://api.minimax.cn/v1'],
      ['xai', 'https://api.x.ai/v1'],
      ['kimi', 'https://api.kimi.ai/coding/v1'],
      ['deepseek', 'https://api.deepseek.com'],
    ] as const;
    for (const [provider, baseUrl] of bases) {
      expect(findRegistryRegion(provider, baseUrl)?.baseUrl).toBe(baseUrl);
      expect(evaluateEndpoint(provider, baseUrl)).toMatchObject({
        allowed: true,
        kind: 'registry',
      });
    }
    expect(defaultBaseUrl('xai')).toBe('https://api.x.ai/v1');
    expect(defaultBaseUrl('deepseek')).toBe('https://api.deepseek.com');
  });

  it('disables DeepSeek thinking from its documented request setting only', () => {
    const deepseek = findRegistryProvider('deepseek');
    expect(deepseek?.requestSettings?.thinkingMode).toMatchObject({
      value: 'disabled',
      source: expect.stringContaining('https://api-docs.deepseek.com/guides/thinking_mode'),
      sourceDate: '2026-10-31',
    });
    expect(getProviderThinkingMode('deepseek')).toBe('disabled');
    expect(getProviderThinkingMode('deepseek', 'probe')).toBe('disabled');
    expect(getProviderThinkingMode('deepseek', 'turn')).toBeUndefined();
    expect(
      PROVIDER_REGISTRY.filter((provider) => provider.id !== 'deepseek').every(
        (provider) => getProviderThinkingMode(provider.id) === undefined,
      ),
    ).toBe(true);
    expect(getProviderThinkingMode('openai-compatible')).toBeUndefined();
  });

  it('uses the verified xAI base for both routes and resolves the API-key region first', () => {
    const xai = findRegistryProvider('xai');
    expect(XAI_OAUTH_INFERENCE_BASE_URL).toBe('https://api.x.ai/v1');
    expect(xai?.regions.map(({ id, baseUrl }) => [id, baseUrl])).toEqual([
      ['international', 'https://api.x.ai/v1'],
      ['oauth-international', 'https://api.x.ai/v1'],
    ]);
    expect(xai?.regions[1]).toMatchObject({
      label: 'OAuth inference (xAI API)',
      docsUrl: 'https://docs.x.ai/docs/api-reference',
      route: 'oauth',
    });
    expect(findRegistryRegion('xai', 'https://api.x.ai/v1')?.id).toBe('international');
  });

  it('offers ChatGPT for sign-in only, over the Responses API at its own origin', () => {
    const chatgpt = findRegistryProvider('chatgpt');
    expect(chatgpt?.api).toBe('chatgpt-responses');
    expect(chatgpt?.signInOnly).toBe(true);
    expect(evaluateEndpoint('chatgpt', 'https://api.openai.com/v1')).toMatchObject({
      allowed: true,
      kind: 'registry',
    });
    expect(evaluateEndpoint('chatgpt', 'http://127.0.0.1:1234/v1').allowed).toBe(false);
  });

  it('finds a region by its exact base URL, ignoring a trailing slash', () => {
    expect(findRegistryRegion('kimi', 'https://api.moonshot.cn/v1/')?.id).toBe('china');
    expect(findRegistryRegion('kimi', 'https://api.moonshot.ai/v1')?.id).toBe('international');
    expect(findRegistryRegion('kimi', 'https://api.moonshot.ai/v2')).toBeUndefined();
    expect(findRegistryRegion('kimi', 'https://api.kimi.ai/coding/v1')?.id).toBe(
      'code-international',
    );
    expect(evaluateEndpoint('kimi', 'https://api.kimi.ai/coding/v1')).toMatchObject({
      allowed: true,
      kind: 'registry',
    });
  });

  it('gives a registry provider its first region as the default, and no default to any other id', () => {
    expect(defaultBaseUrl('openrouter')).toBe('https://openrouter.ai/api/v1');
    expect(defaultBaseUrl('minimax')).toBe('https://api.minimax.io/v1');
    expect(defaultBaseUrl('kilo')).toBeUndefined();
    expect(defaultBaseUrl(CUSTOM_PROVIDER_ID)).toBeUndefined();
  });

  it('joins an endpoint path without a double slash', () => {
    expect(endpointUrl('https://openrouter.ai/api/v1/', 'chat/completions')).toBe(
      'https://openrouter.ai/api/v1/chat/completions',
    );
  });
});

describe('permitted authentication (PLAN-v4 §6d-1)', () => {
  it('gives every provider a permitted authentication, with its source and a date', () => {
    for (const provider of PROVIDER_REGISTRY) {
      expect(provider.auth.methods.length, provider.id).toBeGreaterThan(0);
      expect(provider.auth.source, provider.id).not.toBe('');
      expect(provider.auth.sourceDate, provider.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(provider.auth.note, provider.id).not.toBe('');
    }
  });

  it('keeps permitted sign-in methods separate from gated generic auth methods', () => {
    const withSignIn = PROVIDER_REGISTRY.filter((provider) =>
      provider.auth.methods.includes('subscription-sign-in'),
    ).map((provider) => provider.id);
    expect(withSignIn).toEqual(['kimi', 'chatgpt', 'xai']);
    expect(permittedAuthMethods('chatgpt')).toEqual(['subscription-sign-in']);
    expect(isAuthGated('chatgpt')).toBe(true);
    expect(offeredAuthMethods('chatgpt')).toEqual([]);
    expect(permittedAuthMethods('minimax')).toEqual(['api-key']);
    expect(isAuthGated('minimax')).toBe(false);
    expect(offeredAuthMethods('minimax')).toEqual(['api-key']);
    expect(permittedAuthMethods('kimi')).toEqual(['api-key', 'subscription-sign-in']);
    expect(isAuthGated('kimi')).toBe(true);
    expect(offeredAuthMethods('kimi')).toEqual([]);
    expect(permittedAuthMethods('xai')).toEqual(['api-key', 'subscription-sign-in']);
    expect(isSignInProvider('xai')).toBe(true);
    const xaiAuth = findRegistryProvider('xai')?.auth;
    expect(xaiAuth?.gated).toBeUndefined();
    expect(xaiAuth?.unverified).toBeUndefined();
    expect(xaiAuth?.note).toMatch(/base.*entitlement.*model access/i);
    expect(offeredAuthMethods('xai')).toEqual(['api-key', 'subscription-sign-in']);
  });

  it('lists only ChatGPT, Kimi and xAI on the sign-in surface', () => {
    // The registry lists them in its own order; the settings panel decides the order of its buttons.
    expect(signInProviders()).toEqual(['kimi', 'chatgpt', 'xai']);
    expect(isSignInProvider('chatgpt')).toBe(true);
    expect(isSignInProvider('kimi')).toBe(true);
    expect(isSignInProvider('minimax')).toBe(false);
    expect(isSignInProvider('xai')).toBe(true);
  });

  it('never offers a sign-in for a provider that is set up with an API key', () => {
    for (const provider of PROVIDER_REGISTRY) {
      if (provider.id === 'chatgpt' || provider.id === 'kimi' || provider.id === 'xai') continue;
      expect(isSignInProvider(provider.id), provider.id).toBe(false);
    }
    expect(isSignInProvider('openrouter')).toBe(false);
    expect(isSignInProvider('claude')).toBe(false);
    expect(isSignInProvider('gemini')).toBe(false);
    expect(isSignInProvider('deepseek')).toBe(false);
    expect(isSignInProvider(CUSTOM_PROVIDER_ID)).toBe(false);
    expect(isSignInProvider('kilo')).toBe(false);
  });

  it('offers an API key to all providers that use APIs, including Kimi alongside OAuth', () => {
    for (const provider of PROVIDER_REGISTRY) {
      const expected = provider.id !== 'chatgpt';
      expect(provider.auth.methods.includes('api-key'), provider.id).toBe(expected);
      expect(isAuthMethodPermitted(provider.id, 'api-key'), provider.id).toBe(expected);
    }
  });

  it('records the D23 API-key decision and the closure of its eligibility gate', () => {
    const minimax = PROVIDER_REGISTRY.find((provider) => provider.id === 'minimax');
    expect(minimax?.auth.methods).toEqual(['api-key']);
    expect(minimax?.auth.gated).toBeUndefined();
    expect(minimax?.auth.unverified).toBeUndefined();
    expect(minimax?.auth.source).toContain('D23');
    expect(minimax?.auth.note).toContain('2026-10-31');
    expect(minimax?.auth.note).toContain('M Plan');
  });

  it('marks the rows the plan leaves unverified as unverified', () => {
    const unverified = PROVIDER_REGISTRY.filter(
      (provider) => provider.auth.unverified === true,
    ).map((provider) => provider.id);
    expect(unverified).toEqual(['kimi']);
  });

  it('permits a key or nothing for a custom endpoint, and nothing for an unknown provider', () => {
    expect(CUSTOM_PROVIDER_AUTH.methods).toEqual(['api-key', 'none']);
    expect(permittedAuthMethods(CUSTOM_PROVIDER_ID)).toEqual(['api-key', 'none']);
    expect(offeredAuthMethods(CUSTOM_PROVIDER_ID)).toEqual(['api-key', 'none']);
    expect(permittedAuthMethods('not-a-provider')).toEqual([]);
    expect(offeredAuthMethods('not-a-provider')).toEqual([]);
    expect(isAuthMethodPermitted('not-a-provider', 'api-key')).toBe(false);
    expect(permittedAuthMethods('deepseek')).toEqual(['api-key']);
    expect(permittedAuthMethods('kilo')).toEqual([]);
  });
});

describe('evaluateEndpoint', () => {
  it('allows a registry region and reports its origin and base path', () => {
    expect(evaluateEndpoint('openrouter', 'https://openrouter.ai/api/v1')).toEqual({
      allowed: true,
      kind: 'registry',
      origin: 'https://openrouter.ai',
      basePath: '/api/v1',
    });
  });

  it('allows a loopback custom endpoint and reports it as loopback', () => {
    expect(evaluateEndpoint(CUSTOM_PROVIDER_ID, 'http://127.0.0.1:1234/v1')).toEqual({
      allowed: true,
      kind: 'loopback',
      origin: 'http://127.0.0.1:1234',
      basePath: '/v1',
    });
  });

  it('refuses a public custom endpoint, a foreign origin and a local address for a provider', () => {
    expect(evaluateEndpoint(CUSTOM_PROVIDER_ID, 'https://api.example.com/v1').allowed).toBe(false);
    expect(evaluateEndpoint('grok', 'https://api.example.com/v1').allowed).toBe(false);
    expect(evaluateEndpoint('grok', 'http://localhost:8080/v1').allowed).toBe(false);
  });

  it('refuses http for every remote host, even a registry origin', () => {
    expect(evaluateEndpoint('grok', 'http://api.x.ai/v1')).toMatchObject({
      allowed: false,
      code: 'BASE_URL_INSECURE',
    });
  });

  it('refuses an unparseable URL and any URL with credentials', () => {
    expect(evaluateEndpoint(CUSTOM_PROVIDER_ID, 'localhost:1234')).toMatchObject({
      allowed: false,
      code: 'BASE_URL_REFUSED',
    });
    expect(evaluateEndpoint(CUSTOM_PROVIDER_ID, 'http://a:b@127.0.0.1/v1').allowed).toBe(false);
  });

  it('supports Strata and WanGP local bridges on loopback and opt-in RFC1918 LAN IPv4 only', () => {
    expect(LOCAL_BRIDGE_PROVIDER_IDS).toEqual(['strata', 'wangp']);
    expect(isLocalBridgeProviderId(STRATA_PROVIDER_ID)).toBe(true);
    expect(isLocalBridgeProviderId(WANGP_PROVIDER_ID)).toBe(true);
    expect(isLocalBridgeProviderId('openai')).toBe(false);
    expect(STRATA_DEFAULT_BASE_URL).toBe('http://127.0.0.1:8080/v1');
    expect(WANGP_DEFAULT_MCP_URL).toBe('http://127.0.0.1:8000/mcp');
    expect(WANGP_STANDALONE_MCP_URL).toBe('http://127.0.0.1:7866/mcp');
    expect(normalizeStrataBaseUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/v1');
    expect(normalizeWanGpMcpUrl('http://127.0.0.1:8000')).toBe('http://127.0.0.1:8000/mcp');
    expect(permittedAuthMethods(STRATA_PROVIDER_ID)).toEqual(['api-key', 'none']);
    expect(permittedAuthMethods(WANGP_PROVIDER_ID)).toEqual(['api-key', 'none']);
    expect(isAuthGated(STRATA_PROVIDER_ID)).toBe(false);
    expect(isSignInProvider(STRATA_PROVIDER_ID)).toBe(false);
    expect(isSignInProvider(WANGP_PROVIDER_ID)).toBe(false);

    // Loopback allowed keyless
    expect(evaluateEndpoint(STRATA_PROVIDER_ID, 'http://127.0.0.1:8080/v1')).toEqual({
      allowed: true,
      kind: 'loopback',
      origin: 'http://127.0.0.1:8080',
      basePath: '/v1',
    });
    expect(evaluateEndpoint(WANGP_PROVIDER_ID, 'http://localhost:8000/mcp')).toEqual({
      allowed: true,
      kind: 'loopback',
      origin: 'http://localhost:8000',
      basePath: '/mcp',
    });

    // RFC1918 refused without opt-in, allowed with allowExplicitLanBridge === true
    expect(evaluateEndpoint(STRATA_PROVIDER_ID, 'http://10.99.99.2:8080/v1').allowed).toBe(false);
    expect(
      evaluateEndpoint(STRATA_PROVIDER_ID, 'http://10.99.99.2:8080/v1', {
        allowExplicitLanBridge: true,
      }),
    ).toEqual({
      allowed: true,
      kind: 'lan-bridge',
      origin: 'http://10.99.99.2:8080',
      basePath: '/v1',
      localOnly: false,
      dataLeavesDevice: true,
    });
    expect(
      evaluateEndpoint(WANGP_PROVIDER_ID, 'http://172.16.5.10:7866/mcp', {
        allowExplicitLanBridge: true,
      }),
    ).toMatchObject({
      allowed: true,
      kind: 'lan-bridge',
      localOnly: false,
      dataLeavesDevice: true,
    });
    expect(
      evaluateEndpoint(WANGP_PROVIDER_ID, 'http://192.168.1.42:8000/mcp', {
        allowExplicitLanBridge: true,
      }),
    ).toMatchObject({
      allowed: true,
      kind: 'lan-bridge',
      localOnly: false,
      dataLeavesDevice: true,
    });

    // Non-bridge providers never gain LAN access even with allowExplicitLanBridge
    expect(
      evaluateEndpoint(CUSTOM_PROVIDER_ID, 'http://192.168.1.42:8080/v1', {
        allowExplicitLanBridge: true,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateEndpoint('openai', 'https://192.168.1.42:8080/v1', {
        allowExplicitLanBridge: true,
      }).allowed,
    ).toBe(false);

    // Link-local, unspecified, multicast, userinfo, query/fragment, and DNS names stay refused
    expect(isRfc1918Ipv4('169.254.169.254')).toBe(false);
    expect(isRfc1918Ipv4('0.0.0.0')).toBe(false);
    expect(isRfc1918Ipv4('224.0.0.1')).toBe(false);
    expect(isRfc1918Ipv4('172.32.0.1')).toBe(false);
    expect(isRfc1918Ipv4('012.0.0.1')).toBe(false);
    expect(isRfc1918Ipv4('lan-host.local')).toBe(false);
    for (const url of [
      'http://169.254.169.254:8080/v1',
      'http://0.0.0.0:8080/v1',
      'http://224.0.0.1:8080/v1',
      'http://100.64.0.1:8080/v1',
      'http://172.32.0.1:8080/v1',
      'http://u:p@10.99.99.2:8080/v1',
      'http://10.99.99.2:8080/v1?x=1',
      'http://10.99.99.2:8080/v1#top',
      'http://rebind.example.com:8080/v1',
      'https://rebind.example.com/v1',
    ]) {
      expect(
        evaluateEndpoint(STRATA_PROVIDER_ID, url, { allowExplicitLanBridge: true }).allowed,
        url,
      ).toBe(false);
    }
  });
});
