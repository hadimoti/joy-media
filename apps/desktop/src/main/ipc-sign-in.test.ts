import { describe, expect, it, vi } from 'vitest';
import { createMemorySecretStore } from '@joy-media/provider-sdk';
import { createIpcHandlers, dispatchIpcRequest } from './ipc-handlers.js';
import { createFileRegistry } from './file-registry.js';
import { createWorkerSupervisor } from './worker-supervisor.js';
import type { SupervisedChild } from './worker-supervisor.js';
import { LocalDatabase } from '../store/local-database.js';
import { readAgentSlot, writeAgentSlot } from '../store/agent-slots.js';
import type { ProviderBroker } from './providers/provider-broker.js';
import { OAuthFlowError } from './oauth/errors.js';
import { encodeTokenRecord } from './oauth/chatgpt.js';
import type { ProviderSignInContext, SignInProvider, SignInResult } from './oauth/sign-in.js';

const ORIGIN = 'joy-media-app://renderer';
const CHATGPT_SECRET = 'signed-in-secret-value';
function harness(
  providerSignIn?: (
    provider: SignInProvider,
    context?: ProviderSignInContext,
  ) => Promise<SignInResult>,
) {
  const localDatabase = new LocalDatabase({
    filePath: ':memory:',
    idFactory: () => 'job-1',
    now: () => 'T0',
  });
  const secretStore = createMemorySecretStore();
  // The broker is not reached by a sign-in, so a stub stands in for it.
  const providerBroker = {
    complete: vi.fn(),
    probe: vi.fn(),
    listModels: vi.fn(),
  } as unknown as ProviderBroker;
  let idCount = 0;
  const handlers = createIpcHandlers({
    fileRegistry: createFileRegistry(() => 'ref-1'),
    workerSupervisor: createWorkerSupervisor({
      spawn: (): SupervisedChild => ({ once: () => {}, kill: () => true }),
      command: 'node',
      workerId: () => 'w-1',
    }),
    showOpenDialog: vi.fn(async () => ({ canceled: true, path: undefined })),
    localDatabase,
    probeMedia: vi.fn(async () => ({ checksum: 'sha', byteSize: 1, kind: 'video' as const })),
    secretStore,
    providerBroker,
    ...(providerSignIn === undefined ? {} : { providerSignIn }),
    now: () => 'T0',
    newId: () => `id-${++idCount}`,
  });
  return { handlers, localDatabase, secretStore };
}

describe('a first sign-in in the desktop', () => {
  it('reports the current ChatGPT authentication without contacting the provider or exposing a secret', async () => {
    const baseUrl = 'https://api.openai.com/v1';
    const modelId = 'gpt-fixture';
    const secret = encodeTokenRecord({
      version: 1,
      clientId: 'fixture-client',
      accountId: 'fixture-account',
      accessToken: 'fixture-access',
      refreshToken: 'fixture-refresh',
      accessExpiresAt: 1_234_567,
    });
    const { handlers, localDatabase, secretStore } = harness(async () => ({
      provider: 'chatgpt',
      baseUrl,
      modelId,
      secret,
    }));
    try {
      await expect(
        dispatchIpcRequest(handlers, {
          origin: ORIGIN,
          channel: 'desktop.provider-profile.sign-in',
          payload: { provider: 'chatgpt' },
        }),
      ).resolves.toMatchObject({ ok: true });
      const [profile] = localDatabase.listProviderProfiles();
      const config = { profileId: profile!.id, baseUrl, modelId };
      const capability = (payload: unknown = config) =>
        dispatchIpcRequest(handlers, {
          origin: ORIGIN,
          channel: 'desktop.agent-capability',
          payload,
        });
      const listed = () =>
        dispatchIpcRequest(handlers, { origin: ORIGIN, channel: 'desktop.provider-profile.list' });
      const ready = await capability();
      expect(ready).toMatchObject({ ok: true, data: { authentication: 'chatgpt-oauth' } });
      expect(await listed()).toMatchObject({
        ok: true,
        data: [{ id: profile!.id, authentication: 'chatgpt-oauth' }],
      });
      expect(JSON.stringify(ready)).not.toMatch(/fixture-account|fixture-access|fixture-refresh/);
      await expect(capability({ ...config, modelId: 'other-model' })).resolves.toEqual({
        ok: true,
        data: null,
      });
      await secretStore.set(profile!.secretHandleId, 'non-oauth-fixture');
      expect((await capability()).data).not.toHaveProperty('authentication');
      expect((await listed()).data).not.toEqual([
        expect.objectContaining({ authentication: 'chatgpt-oauth' }),
      ]);
    } finally {
      localDatabase.close();
    }
  });

  it('fills an empty Workhorse with the new profile and its model, and keeps the model list the sign-in read', async () => {
    const providerSignIn = vi.fn(async (): Promise<SignInResult> => ({
      provider: 'chatgpt',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-6-luna',
      cachedModels: ['gpt-6.1-sol', 'gpt-6-luna'],
      secret: CHATGPT_SECRET,
    }));
    const { handlers, localDatabase } = harness(providerSignIn);

    const result = await dispatchIpcRequest(handlers, {
      origin: ORIGIN,
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt' },
    });

    expect(result.ok).toBe(true);
    const [profile] = localDatabase.listProviderProfiles();
    expect(profile?.cachedModels).toEqual(['gpt-6.1-sol', 'gpt-6-luna']);
    expect(readAgentSlot(localDatabase, 'workhorse')).toMatchObject({
      profileId: profile?.id,
      model: 'gpt-6-luna',
    });
    expect(readAgentSlot(localDatabase, 'creative').profileId).toBeUndefined();
  });

  it('leaves a Workhorse that already names a profile as it is', async () => {
    const providerSignIn = vi.fn(async (): Promise<SignInResult> => ({
      provider: 'chatgpt',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-6-luna',
      secret: CHATGPT_SECRET,
    }));
    const { handlers, localDatabase } = harness(providerSignIn);
    writeAgentSlot(localDatabase, 'workhorse', { profileId: 'kept-profile', model: 'kept-model' });

    const result = await dispatchIpcRequest(handlers, {
      origin: ORIGIN,
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt' },
    });

    expect(result.ok).toBe(true);
    expect(readAgentSlot(localDatabase, 'workhorse')).toMatchObject({
      profileId: 'kept-profile',
      model: 'kept-model',
    });
  });
});

describe('desktop.provider-profile.sign-in', () => {
  it('saves the signed-in profile through the save route, and never returns its secret', async () => {
    const providerSignIn = vi.fn(async (): Promise<SignInResult> => ({
      provider: 'chatgpt',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-6.1-sol',
      secret: CHATGPT_SECRET,
    }));
    const { handlers, localDatabase, secretStore } = harness(providerSignIn);

    const result = await dispatchIpcRequest(handlers, {
      origin: ORIGIN,
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt' },
    });

    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain(CHATGPT_SECRET);
    expect(providerSignIn).toHaveBeenCalledWith('chatgpt', undefined, undefined);
    const [profile] = localDatabase.listProviderProfiles();
    expect(profile).toMatchObject({
      provider: 'chatgpt',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-6.1-sol',
    });
    expect(await secretStore.get(profile?.secretHandleId ?? '')).toBe(CHATGPT_SECRET);
  });

  it('rejects a removed region field on sign-in requests before sign-in starts', async () => {
    const providerSignIn = vi.fn();
    const { handlers, localDatabase } = harness(providerSignIn);

    const result = await dispatchIpcRequest(handlers, {
      origin: ORIGIN,
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt', region: 'global' },
    });

    expect(result).toMatchObject({ ok: false, error: 'Invalid sign-in request' });
    expect(providerSignIn).not.toHaveBeenCalled();
    expect(localDatabase.listProviderProfiles()).toHaveLength(0);
  });

  it.each(['openrouter', 'minimax'])(
    'refuses the API-key provider %s before any sign-in starts',
    async (provider) => {
      const providerSignIn = vi.fn();
      const { handlers, localDatabase } = harness(providerSignIn);
      const result = await dispatchIpcRequest(handlers, {
        origin: ORIGIN,
        channel: 'desktop.provider-profile.sign-in',
        payload: { provider },
      });
      expect(result).toMatchObject({ ok: false, error: 'Invalid sign-in request' });
      expect(providerSignIn).not.toHaveBeenCalled();
      expect(localDatabase.listProviderProfiles()).toHaveLength(0);
    },
  );

  it('refuses a sign-in result that names another provider, and saves nothing', async () => {
    const providerSignIn = vi.fn(async (): Promise<SignInResult> => ({
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openrouter/auto',
      secret: CHATGPT_SECRET,
    }));
    const { handlers, localDatabase } = harness(providerSignIn);
    const result = await dispatchIpcRequest(handlers, {
      origin: ORIGIN,
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt' },
    });
    expect(result).toMatchObject({
      ok: false,
      error: 'The sign-in did not return a provider that can be signed in to',
    });
    expect(localDatabase.listProviderProfiles()).toHaveLength(0);
  });

  it('refuses a request that names no provider it can sign in to, before any sign-in starts', async () => {
    const providerSignIn = vi.fn();
    const { handlers } = harness(providerSignIn);
    const result = await dispatchIpcRequest(handlers, {
      origin: ORIGIN,
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'grok' },
    });
    expect(result).toMatchObject({ ok: false, error: 'Invalid sign-in request' });
    expect(providerSignIn).not.toHaveBeenCalled();
  });

  it('refuses to sign a profile in again when it is not a profile of that provider', async () => {
    const providerSignIn = vi.fn();
    const { handlers } = harness(providerSignIn);
    const result = await dispatchIpcRequest(handlers, {
      origin: ORIGIN,
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt', id: 'missing-profile' },
    });
    expect(result).toMatchObject({
      ok: false,
      error: 'That profile cannot be signed in again',
    });
    expect(providerSignIn).not.toHaveBeenCalled();
  });

  it('shows a sign-in failure as its own message, and saves nothing', async () => {
    const { handlers, localDatabase } = harness(async () => {
      throw new OAuthFlowError(
        'NOT_CONFIGURED',
        'ChatGPT sign-in is not configured in this build yet.',
      );
    });
    const result = await dispatchIpcRequest(handlers, {
      origin: ORIGIN,
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt' },
    });
    expect(result).toMatchObject({
      ok: false,
      error: 'ChatGPT sign-in is not configured in this build yet.',
    });
    expect(localDatabase.listProviderProfiles()).toHaveLength(0);
  });

  it('refuses when no sign-in runner is wired into this build', async () => {
    const { handlers } = harness();
    const result = await dispatchIpcRequest(handlers, {
      origin: ORIGIN,
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt' },
    });
    expect(result).toMatchObject({
      ok: false,
      error: 'Sign-in is not available in this build',
    });
  });
});
