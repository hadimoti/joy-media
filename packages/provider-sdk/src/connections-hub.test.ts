import { describe, expect, it } from 'vitest';
import {
  HUB_MODALITY_CAPABILITIES,
  assertNotRemovedJoyAccount,
  categorizeConnections,
  classifyConnectionError,
  createConnectionDescriptor,
  inspectModalityCapabilities,
  loadConnectionsHubSnapshot,
  reopenConnectionsHub,
  routeModalityCapability,
  saveConnectionsHubSnapshot,
  type HubConnectionInput,
} from './connections-hub.js';
import {
  createConnectionCredentialManager,
  createMemoryCredentialStateStore,
  createMemorySecretStore,
  findLeakedCredentials,
} from './secrets.js';

describe('Connections Hub, Modality Routing & Zero Silent Paid Fallback (AI-01-T2)', () => {
  const sampleInputs = (): readonly HubConnectionInput[] => [
    {
      id: 'local-ollama',
      category: 'local-endpoint',
      routeKind: 'local-loopback',
      providerId: 'openai-compatible',
      displayName: 'Local Ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'qwen2.5:7b',
      availableModels: ['qwen2.5:7b', 'llama3.2:3b'],
      effort: 'medium',
      advertisedCapabilities: ['text', 'speech'],
    },
    {
      id: 'chatgpt-sub',
      category: 'subscription-oauth',
      routeKind: 'oauth',
      providerId: 'chatgpt',
      displayName: 'ChatGPT Subscription',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-5-codex',
      availableModels: ['gpt-5-codex', 'o3'],
      effort: 'high',
      advertisedCapabilities: ['text', 'search'],
    },
    {
      id: 'cli-claude',
      category: 'subscription-oauth',
      routeKind: 'cli-session',
      providerId: 'claude-code-cli',
      displayName: 'Claude Code CLI Session',
      baseUrl: 'local://claude-code-cli',
      modelId: 'claude-sonnet-4',
      effort: 'auto',
      advertisedCapabilities: ['text'],
    },
    {
      id: 'openai-byok',
      category: 'api-key',
      routeKind: 'api-key',
      providerId: 'openai',
      displayName: 'OpenAI BYOK',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-4o',
      availableModels: ['gpt-4o', 'gpt-4o-mini-tts'],
      effort: 'low',
      advertisedCapabilities: ['text', 'speech', 'image', 'search'],
    },
    {
      id: 'minimax-byok',
      category: 'api-key',
      routeKind: 'api-key',
      providerId: 'minimax',
      displayName: 'MiniMax BYOK',
      baseUrl: 'https://api.minimax.io/v1',
      modelId: 'MiniMax-H3',
      advertisedCapabilities: ['text', 'image', 'video', 'music_sfx'],
    },
  ];

  it('separates API-key BYOK, subscription/OAuth & CLI sessions, and local endpoints with disclosures (OF-030)', () => {
    const descriptors = sampleInputs().map(createConnectionDescriptor);
    const categories = categorizeConnections(descriptors);

    expect(categories.apiKey.map((c) => c.id)).toEqual(['openai-byok', 'minimax-byok']);
    expect(categories.subscriptionOAuth.map((c) => c.id)).toEqual(['chatgpt-sub', 'cli-claude']);
    expect(categories.localEndpoint.map((c) => c.id)).toEqual(['local-ollama']);

    const local = categories.localEndpoint[0]!;
    expect(local.localOnly).toBe(true);
    expect(local.billable).toBe(false);
    expect(local.dataEgressDisclosure.dataLeavesProject).toBe(false);
    expect(local.dataEgressDisclosure.defaultPayloadScope).toBe('none-local');

    const chatgpt = categories.subscriptionOAuth[0]!;
    expect(chatgpt.billable).toBe(false);
    expect(chatgpt.dataEgressDisclosure.dataLeavesProject).toBe(true);
    expect(chatgpt.dataEgressDisclosure.defaultPayloadScope).toBe('excerpt-only');
    expect(chatgpt.entitlement.separateBillingNotice).toContain('billed separately');
    expect(chatgpt.termsEvidence.source).toContain('PLAN-v4');

    const byok = categories.apiKey[0]!;
    expect(byok.billable).toBe(true);
    expect(byok.entitlement.billingModel).toBe('byok-metered');
    expect(byok.credentialBoundary).toContain('OS-keychain');
  });

  it('keeps JOY-owned Community / account logins removed (EXT-02)', () => {
    for (const removed of ['joy-hosted', 'joy-account', 'joy-community', 'kilo']) {
      expect(() => assertNotRemovedJoyAccount(removed)).toThrow(/removed/i);
      expect(() =>
        createConnectionDescriptor({
          id: `bad-${removed}`,
          category: 'subscription-oauth',
          routeKind: 'oauth',
          providerId: removed,
          displayName: removed,
          baseUrl: 'https://example.invalid/v1',
          modelId: 'none',
        }),
      ).toThrow(/removed/i);
    }
  });

  it('exposes all 6 modality capabilities with explicit unavailable reasons (OF-081)', () => {
    const descriptors = sampleInputs().map(createConnectionDescriptor);
    const matrix = inspectModalityCapabilities(descriptors);

    expect(Object.keys(matrix)).toEqual([...HUB_MODALITY_CAPABILITIES]);
    expect(matrix.text.available).toBe(true);
    expect(matrix.speech.available).toBe(true);
    expect(matrix.music_sfx.available).toBe(true);
    expect(matrix.image.available).toBe(true);
    expect(matrix.video.available).toBe(true);
    expect(matrix.search.available).toBe(true);

    // ChatGPT sign-in must advertise why image & video are unsupported
    const chatgpt = descriptors.find((c) => c.id === 'chatgpt-sub')!;
    expect(chatgpt.capabilities.image).toMatchObject({
      supported: false,
      reasonCode: 'CHATGPT_SIGNIN_NO_IMAGE_VIDEO',
    });
    expect(chatgpt.capabilities.video).toMatchObject({
      supported: false,
      reasonCode: 'CHATGPT_SIGNIN_NO_IMAGE_VIDEO',
    });

    // Local Ollama advertises why video is unavailable
    const local = descriptors.find((c) => c.id === 'local-ollama')!;
    expect(local.capabilities.video).toMatchObject({
      supported: false,
      reasonCode: 'NOT_SUPPORTED_BY_ROUTE',
    });
  });

  it('strictly forbids silent fallback from unavailable/failed local or subscription routes to paid routes (JOY-08)', () => {
    const inputs = sampleInputs();
    // Simulate local Ollama offline and ChatGPT subscription expired while OpenAI/MiniMax BYOK are connected
    const degraded = inputs.map((item) => {
      if (item.id === 'local-ollama') {
        return createConnectionDescriptor({
          ...item,
          authState: 'unavailable',
          failureReason: {
            code: 'UNAVAILABLE',
            message: 'Local Ollama not running',
            retryable: true,
          },
        });
      }
      if (item.id === 'chatgpt-sub') {
        return createConnectionDescriptor({
          ...item,
          authState: 'expired',
          failureReason: {
            code: 'TOKEN_EXPIRED',
            message: 'ChatGPT token expired',
            retryable: true,
          },
        });
      }
      return createConnectionDescriptor(item);
    });

    // Default routing for image/video/speech must NOT silently fall back to paid OpenAI/MiniMax BYOK
    const imageRoute = routeModalityCapability(degraded, { capability: 'image' });
    expect(imageRoute.ok).toBe(false);
    if (!imageRoute.ok) {
      expect(imageRoute.code).toBe('ROUTE_UNAVAILABLE_NO_PAID_FALLBACK');
      expect(imageRoute.fallbackBlocked).toBe(true);
      expect(imageRoute.candidatePaidRouteIds).toEqual(['openai-byok', 'minimax-byok']);
    }

    // Explicit local preference that is offline refuses silent paid fallback even when paid BYOK is ready
    const preferredLocal = routeModalityCapability(degraded, {
      capability: 'text',
      preferredConnectionId: 'local-ollama',
      allowPaidRoute: true,
    });
    expect(preferredLocal.ok).toBe(false);
    if (!preferredLocal.ok) {
      expect(preferredLocal.code).toBe('ROUTE_UNAVAILABLE_NO_PAID_FALLBACK');
      expect(preferredLocal.fallbackBlocked).toBe(true);
    }

    // Paid route succeeds ONLY when explicitly permitted/selected and connected
    const explicitPaid = routeModalityCapability(degraded, {
      capability: 'video',
      preferredConnectionId: 'minimax-byok',
      allowPaidRoute: true,
    });
    expect(explicitPaid.ok).toBe(true);
    if (explicitPaid.ok) {
      expect(explicitPaid.connection.id).toBe('minimax-byok');
      expect(explicitPaid.billable).toBe(true);
      expect(explicitPaid.fallbackUsed).toBe(false);
    }

    // Paid route without opt-in is blocked
    const paidWithoutOptIn = routeModalityCapability(degraded, {
      capability: 'video',
      preferredConnectionId: 'minimax-byok',
    });
    expect(paidWithoutOptIn.ok).toBe(false);
    if (!paidWithoutOptIn.ok) {
      expect(paidWithoutOptIn.code).toBe('PAID_ROUTE_OPT_IN_REQUIRED');
      expect(paidWithoutOptIn.fallbackBlocked).toBe(true);
    }
  });

  it('persists and reopens model/effort selections and surfaces typed auth/expiry/quota/cancel errors (OF-029)', async () => {
    const rawStorage = new Map<string, string>();
    const storage = {
      getItem: (k: string) => rawStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        rawStorage.set(k, v);
      },
    };
    const secretStore = createMemorySecretStore();
    const stateStore = createMemoryCredentialStateStore();
    let now = 5_000_000;
    const manager = createConnectionCredentialManager({
      secretStore,
      stateStore,
      now: () => now,
    });

    await manager.registerCredential({
      connectionId: 'chatgpt-sub',
      providerId: 'chatgpt',
      kind: 'oauth',
      secretValue: 'chatgpt-access-token-secret',
      expiresAtMs: now + 1_000,
    });
    await manager.registerCredential({
      connectionId: 'openai-byok',
      providerId: 'openai',
      kind: 'api-key',
      secretValue: 'sk-proj-openai-test-1234',
    });

    saveConnectionsHubSnapshot(
      storage,
      {
        version: 1,
        selectedConnectionId: 'chatgpt-sub',
        selections: {
          'chatgpt-sub': { connectionId: 'chatgpt-sub', modelId: 'o3', effort: 'high' },
          'openai-byok': { connectionId: 'openai-byok', modelId: 'gpt-4o', effort: 'low' },
        },
      },
      secretStore,
    );
    expect(
      findLeakedCredentials(
        JSON.parse(rawStorage.get('joy-media.connections-hub.v1')!),
        secretStore,
      ),
    ).toEqual([]);

    // Reopen while token is valid
    const initialReopen = await reopenConnectionsHub({
      storage,
      connections: sampleInputs(),
      credentialManager: manager,
    });
    expect(initialReopen.selectedConnectionId).toBe('chatgpt-sub');
    const reopenedChatGpt = initialReopen.connections.find((c) => c.id === 'chatgpt-sub')!;
    expect(reopenedChatGpt.modelId).toBe('o3');
    expect(reopenedChatGpt.effort).toBe('high');
    expect(reopenedChatGpt.authState).toBe('connected');

    // Advance clock past token expiry and reopen again -> typed failure surfaced
    now += 2_000;
    const expiredReopen = await reopenConnectionsHub({
      storage,
      connections: sampleInputs(),
      credentialManager: manager,
    });
    const expiredChatGpt = expiredReopen.connections.find((c) => c.id === 'chatgpt-sub')!;
    expect(expiredChatGpt.authState).toBe('expired');
    expect(expiredChatGpt.failureReason?.code).toBe('TOKEN_EXPIRED');
    expect(expiredChatGpt.capabilities.text.supported).toBe(false);

    // Typed failure classification redacts leaked keys
    expect(
      classifyConnectionError(
        { httpStatus: 401, message: 'Bad key sk-proj-openai-test-1234' },
        secretStore,
      ),
    ).toMatchObject({
      code: 'INVALID_KEY',
      authState: 'invalid-key',
    });
    expect(
      classifyConnectionError(
        { httpStatus: 401, message: 'Bad key sk-proj-openai-test-1234' },
        secretStore,
      ).message,
    ).not.toContain('sk-proj-openai-test-1234');
    expect(classifyConnectionError({ httpStatus: 402 }).code).toBe('CREDIT_EXHAUSTED');
    expect(classifyConnectionError({ httpStatus: 429 }).code).toBe('QUOTA_EXHAUSTED');
    expect(classifyConnectionError({ code: 'CANCELLED' }).code).toBe('CANCELLED');
  });

  it('rejects mismatched category/routeKind, preserves non-local cli-session over loopback, blocks silent paid fallback when a registered local/sub route failed, and surfaces corrupted snapshots (AI-01 R2 Defect 5)', async () => {
    // 1. Strict (category, routeKind) mismatch throws fail-closed
    expect(() =>
      createConnectionDescriptor({
        id: 'bad-pair',
        category: 'local-endpoint',
        routeKind: 'oauth',
        providerId: 'chatgpt',
        displayName: 'Invalid Pair',
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'm1',
      }),
    ).toThrow(/Invalid connection category\/routeKind/i);

    // 2. Loopback-bridged cli-session must NOT claim localOnly: true
    const bridgedCli = createConnectionDescriptor({
      id: 'cli-bridged',
      category: 'subscription-oauth',
      routeKind: 'cli-session',
      providerId: 'claude-code-cli',
      displayName: 'Bridged CLI',
      baseUrl: 'http://127.0.0.1:8787/v1',
      modelId: 'claude-sonnet-4',
    });
    expect(bridgedCli.localOnly).toBe(false);
    expect(bridgedCli.dataEgressDisclosure.dataLeavesProject).toBe(true);

    // 3. When preferredConnectionId is omitted and a local/subscription route for that modality is offline/expired,
    // allowPaidRoute: true STILL blocks fallback unless allowPaidFallback: true is explicitly requested!
    const failedSubPlusReadyPaid = [
      createConnectionDescriptor({
        id: 'local-offline',
        category: 'local-endpoint',
        routeKind: 'local-loopback',
        providerId: 'openai-compatible',
        displayName: 'Local Ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'qwen2.5:7b',
        advertisedCapabilities: ['text'],
        authState: 'unavailable',
      }),
      createConnectionDescriptor({
        id: 'openai-paid',
        category: 'api-key',
        routeKind: 'api-key',
        providerId: 'openai',
        displayName: 'OpenAI BYOK',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-4o',
        advertisedCapabilities: ['text'],
      }),
    ];
    const blockedFallback = routeModalityCapability(failedSubPlusReadyPaid, {
      capability: 'text',
      allowPaidRoute: true,
    });
    expect(blockedFallback.ok).toBe(false);
    if (!blockedFallback.ok) {
      expect(blockedFallback.code).toBe('ROUTE_UNAVAILABLE_NO_PAID_FALLBACK');
      expect(blockedFallback.fallbackBlocked).toBe(true);
    }

    const explicitOptInFallback = routeModalityCapability(failedSubPlusReadyPaid, {
      capability: 'text',
      allowPaidRoute: true,
      allowPaidFallback: true,
    });
    expect(explicitOptInFallback.ok).toBe(true);
    if (explicitOptInFallback.ok) {
      expect(explicitOptInFallback.connection.id).toBe('openai-paid');
      expect(explicitOptInFallback.fallbackUsed).toBe(true);
    }

    // 4. Corrupted JSON snapshot is surfaced honestly
    const brokenStorage = {
      getItem: () => '{corrupt-json',
      setItem: () => undefined,
    };
    const loaded = loadConnectionsHubSnapshot(brokenStorage);
    expect(loaded.corrupted).toBe(true);
    expect(loaded.diagnostic).toContain('Malformed');
    const reopened = await reopenConnectionsHub({
      storage: brokenStorage,
      connections: sampleInputs(),
    });
    expect(reopened.snapshotCorrupted).toBe(true);
    expect(reopened.snapshotDiagnostic).toContain('Malformed');
  });

  it('models Strata and WanGP loopback and opt-in LAN bridges with honest egress disclosures', () => {
    const strataLoopback = createConnectionDescriptor({
      id: 'strata-local',
      category: 'local-endpoint',
      routeKind: 'local-loopback',
      providerId: 'strata',
      displayName: 'Strata Local',
      baseUrl: 'http://127.0.0.1:8080/v1',
      modelId: 'nemochonk-95b',
    });
    expect(strataLoopback.localOnly).toBe(true);
    expect(strataLoopback.billable).toBe(false);
    expect(strataLoopback.advertisedCapabilities).toEqual(['text']);
    expect(strataLoopback.dataEgressDisclosure.dataLeavesProject).toBe(false);

    const wangpLoopback = createConnectionDescriptor({
      id: 'wangp-local',
      category: 'local-endpoint',
      routeKind: 'local-loopback',
      providerId: 'wangp',
      displayName: 'WanGP Local',
      baseUrl: 'http://127.0.0.1:8000/mcp',
      modelId: 'wan2.2-t2v',
    });
    expect(wangpLoopback.localOnly).toBe(true);
    expect(wangpLoopback.billable).toBe(false);
    expect(wangpLoopback.advertisedCapabilities).toEqual(['image', 'video']);

    expect(() =>
      createConnectionDescriptor({
        id: 'wangp-lan-denied',
        category: 'local-endpoint',
        routeKind: 'local-loopback',
        providerId: 'wangp',
        displayName: 'WanGP LAN',
        baseUrl: 'http://10.99.99.2:8000/mcp',
        modelId: 'wan2.2-t2v',
      }),
    ).toThrow(/Refused connection endpoint/i);

    const wangpLan = createConnectionDescriptor({
      id: 'wangp-lan-ok',
      category: 'local-endpoint',
      routeKind: 'local-loopback',
      providerId: 'wangp',
      displayName: 'WanGP LAN',
      baseUrl: 'http://10.99.99.2:8000/mcp',
      allowExplicitLanBridge: true,
      modelId: 'wan2.2-t2v',
    });
    expect(wangpLan.localOnly).toBe(false);
    expect(wangpLan.billable).toBe(false);
    expect(wangpLan.dataEgressDisclosure.dataLeavesProject).toBe(true);
    expect(wangpLan.dataEgressDisclosure.summary).toContain('LAN');
  });
});
