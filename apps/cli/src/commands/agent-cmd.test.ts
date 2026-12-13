import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyEditorProject,
  DEFAULT_TEXT_STYLE_V1,
  emptyLookInstancesDocument,
} from '@joy-media/project-schema';
import {
  createProjectFolder,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';
import { resolveAgentConfig } from '../agent/provider.js';
import { saveAgentSlot } from '../agent/agent-slots.js';
import { oauthProfileLockPath } from '../agent/oauth-runtime.js';
import type { OAuthCredential } from '../utils/credential-store.js';
import type * as ConfigModule from '../utils/config.js';
import {
  loadAiProviders,
  getAiProvidersPath,
  loadCliConfig,
  openCredentialStore,
  setAiProvider,
  updateCliConfig,
} from '../utils/config.js';

const { signInOAuthProfileMock, failPendingClear } = vi.hoisted(() => ({
  signInOAuthProfileMock: vi.fn(),
  failPendingClear: { on: false },
}));
vi.mock('../agent/oauth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  signInOAuthProfile: signInOAuthProfileMock,
}));
// Passes through to the real config, except that a test can make the pending-registration write fail.
vi.mock('../utils/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>();
  return {
    ...actual,
    clearPendingChatGptRegistrations: (profileId: string) => {
      if (failPendingClear.on) throw new Error('config write failed');
      return actual.clearPendingChatGptRegistrations(profileId);
    },
  };
});

/** The key the listing must never show, not even a part of one (PLAN-v4 §6d-1). */
const SECRET = 'sk-or-cli-secret-0123456789abcdef';

/** Each test runs against its own home directory, so the owner's real configuration is never read or written. */
const savedEnvironment = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  JOY_MEDIA_HOME: process.env.JOY_MEDIA_HOME,
};

describe('the CLI provider listing', () => {
  let home = '';
  let printed: string[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'joy-provider-list-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.JOY_MEDIA_HOME = join(home, '.joy-media');
    printed = [];
    const record = (...args: unknown[]): void => {
      printed.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(record);
    vi.spyOn(console, 'warn').mockImplementation(record);
    vi.spyOn(console, 'error').mockImplementation(record);
    setAiProvider('openrouter', {
      name: 'openrouter',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: SECRET,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [name, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it('lists a provider with a key without printing any character of that key', async () => {
    const code = await runCli(['agent', 'provider', 'list']);
    expect(code).toBe(0);
    const output = printed.join('\n');
    // The provider is listed, and the key is reported as present, so this cannot pass vacuously.
    expect(output).toContain('openrouter');
    expect(output).toContain('API Key');
    expect(output).toContain('set (hidden)');
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain(SECRET.slice(0, 4));
    expect(output).not.toContain(SECRET.slice(-4));
    expect(signInOAuthProfileMock).not.toHaveBeenCalled();
  });
});

describe('OAuth provider profiles', () => {
  let home = '';
  let printed: string[] = [];
  let errors: string[] = [];
  let order: string[] = [];
  let terminalWrites: string[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'joy-oauth-profile-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.JOY_MEDIA_HOME = join(home, '.joy-media');
    printed = [];
    errors = [];
    order = [];
    terminalWrites = [];
    signInOAuthProfileMock.mockReset();
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(' ');
      printed.push(text);
      order.push(`stdout:${text}`);
    });
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(' ');
      errors.push(text);
      order.push(`stderr:${text}`);
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      terminalWrites.push(String(chunk));
      return true;
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('The OAuth profile command must not discover models.');
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [name, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it('creates a Kimi OAuth profile after the one approved notice and keeps tokens out of output', async () => {
    const accessToken = 'kimi-access-secret-for-cli-test';
    const refreshToken = 'kimi-refresh-secret-for-cli-test';
    const expiresAt = Date.UTC(2026, 10, 1, 12);
    signInOAuthProfileMock.mockImplementation(
      async (input: {
        readonly onAuthorization: (presentation: {
          readonly url: string;
          readonly userCode: string;
          readonly expiresAt: number;
        }) => void;
        readonly onSlowDown?: () => void;
      }) => {
        order.push('sign-in');
        input.onAuthorization({
          url: 'https://www.kimi.ai/code/authorize_device?user_code=KIMI-CODE-TEST',
          userCode: 'KIMI-CODE-TEST',
          expiresAt,
        });
        input.onSlowDown?.();
        return {
          provider: 'kimi',
          tokenRecord: {
            version: 1,
            clientId: 'kimi-client-test',
            accessToken,
            refreshToken,
            accessExpiresAt: Date.now() + 3_600_000,
            scope: 'kimi-code',
          },
        };
      },
    );

    const code = await runCli([
      'agent',
      'provider',
      'add',
      'kimi-profile',
      '--provider',
      'kimi',
      '--oauth',
      '--model',
      'kimi-code-model',
    ]);

    expect(code).toBe(0);
    expect(signInOAuthProfileMock).toHaveBeenCalledTimes(1);
    const notice =
      'Sign-in uses a public app ID from another tool, and the provider may stop it at any time. An API key is the dependable way to connect.';
    expect(errors).toEqual([notice]);
    expect(order.indexOf(`stderr:${notice}`)).toBeLessThan(order.indexOf('sign-in'));
    expect(printed.join('\n')).toContain(
      'Approval URL: https://www.kimi.ai/code/authorize_device?user_code=KIMI-CODE-TEST',
    );
    expect(printed.join('\n')).toContain('User code: KIMI-CODE-TEST');
    expect(printed.join('\n')).toContain(`Code expires at: ${new Date(expiresAt).toISOString()}`);
    expect(printed.join('\n')).toContain('Waiting for approval. Press Ctrl+C to cancel.');
    expect(printed.join('\n')).toContain(
      'Waiting for approval; the provider asked us to slow down. Press Ctrl+C to cancel.',
    );
    expect(printed.join('\n')).toContain('Provider "kimi-profile" configured successfully');
    expect(printed.join('\n')).toContain('Auth: OAuth (kimi)');
    expect(printed.join('\n')).toContain('kimi-code-model');
    expect(printed.join('\n')).not.toContain(accessToken);
    expect(printed.join('\n')).not.toContain(refreshToken);
    expect(errors.join('\n')).not.toContain('KIMI-CODE-TEST');
    expect(loadAiProviders()['kimi-profile']).toMatchObject({
      authKind: 'oauth',
      provider: 'kimi',
      defaultModel: 'kimi-code-model',
    });
    expect(openCredentialStore().read('kimi-profile')).toEqual({
      provider: 'kimi',
      tokenRecord: expect.objectContaining({ accessToken, refreshToken }),
    });
    expect(loadCliConfig().activeProvider).toBeUndefined();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it('creates an xAI OAuth profile with the verified base and keeps tokens out of output', async () => {
    const accessToken = 'xai-access-secret-for-cli-test';
    const refreshToken = 'xai-refresh-secret-for-cli-test';
    signInOAuthProfileMock.mockResolvedValue({
      provider: 'xai',
      tokenRecord: {
        version: 1,
        clientId: 'xai-client-test',
        accessToken,
        refreshToken,
        accessExpiresAt: Date.now() + 3_600_000,
        scope: 'openid profile api:access',
      },
    });

    expect(
      await runCli(['agent', 'provider', 'add', 'xai-profile', '--provider', 'xai', '--oauth']),
    ).toBe(0);
    expect(loadAiProviders()['xai-profile']).toMatchObject({
      provider: 'xai',
      authKind: 'oauth',
      baseUrl: 'https://api.x.ai/v1',
    });
    expect(printed.join('\n')).not.toContain(accessToken);
    expect(printed.join('\n')).not.toContain(refreshToken);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it('rejects missing provider, unsupported regions and mixed auth flags before sign-in', async () => {
    const cases = [
      {
        args: ['agent', 'provider', 'add', 'missing-provider', '--oauth'],
        message: '--provider',
      },
      {
        args: ['agent', 'provider', 'add', 'minimax-profile', '--provider', 'minimax', '--oauth'],
        message: 'Provider "minimax" does not offer OAuth sign-in.',
      },
      {
        args: [
          'agent',
          'provider',
          'add',
          'mixed-auth',
          '--provider',
          'kimi',
          '--oauth',
          '--api-key',
          'key-test',
        ],
        message: '--api-key',
      },
      {
        args: [
          'agent',
          'provider',
          'add',
          'mixed-auth-url',
          '--provider',
          'kimi',
          '--oauth',
          '--url',
          'https://provider.example/v1',
        ],
        message: '--url',
      },
    ];

    for (const testCase of cases) {
      errors = [];
      expect(await runCli(testCase.args)).toBe(1);
      expect(errors.join('\n')).toContain(testCase.message);
    }
    expect(signInOAuthProfileMock).not.toHaveBeenCalled();
    expect(errors.join('\n')).not.toContain('public app ID from another tool');
  });

  it('no longer accepts the MiniMax-only --region flag', async () => {
    expect(
      await runCli([
        'agent',
        'provider',
        'add',
        'region-removed',
        '--provider',
        'kimi',
        '--oauth',
        '--region',
        'global',
      ]),
    ).toBe(2);

    expect(errors.join('\n')).toContain('Unknown option --region');
    expect(signInOAuthProfileMock).not.toHaveBeenCalled();
  });

  it('reauthorizes the same OAuth provider and stores the replacement only after sign-in', async () => {
    const previous = {
      provider: 'kimi' as const,
      tokenRecord: {
        version: 1 as const,
        clientId: 'kimi-client-test',
        accessToken: 'kimi-old-access-secret',
        refreshToken: 'kimi-old-refresh-secret',
        accessExpiresAt: Date.now() + 60_000,
        scope: 'kimi-code',
      },
    };
    setAiProvider('kimi-profile', {
      name: 'kimi-profile',
      provider: 'kimi',
      authKind: 'oauth',
      defaultModel: 'old-model',
    });
    openCredentialStore().save('kimi-profile', previous);
    signInOAuthProfileMock.mockResolvedValue({
      provider: 'kimi',
      tokenRecord: {
        version: 1,
        clientId: 'kimi-client-test',
        accessToken: 'kimi-new-access-secret',
        refreshToken: 'kimi-new-refresh-secret',
        accessExpiresAt: Date.now() + 3_600_000,
        scope: 'kimi-code',
      },
    });

    expect(
      await runCli([
        'agent',
        'provider',
        'add',
        'kimi-profile',
        '--provider',
        'kimi',
        '--oauth',
        '--model',
        'new-model',
      ]),
    ).toBe(0);

    expect(openCredentialStore().read('kimi-profile')).toMatchObject({
      provider: 'kimi',
      tokenRecord: {
        accessToken: 'kimi-new-access-secret',
        refreshToken: 'kimi-new-refresh-secret',
      },
    });
    expect(loadAiProviders()['kimi-profile']?.defaultModel).toBe('new-model');
  });

  it('refuses to change an API-key profile into OAuth before making a provider request', async () => {
    setAiProvider('existing-key', {
      name: 'existing-key',
      provider: 'openrouter',
      authKind: 'api-key',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'api-key-secret-test',
    });

    expect(
      await runCli(['agent', 'provider', 'add', 'existing-key', '--provider', 'kimi', '--oauth']),
    ).toBe(1);
    expect(errors.join('\n')).toContain('remove it before changing authentication');
    expect(signInOAuthProfileMock).not.toHaveBeenCalled();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it('preserves an existing credential if saving reauthorization metadata fails', async () => {
    const oldCredential = {
      provider: 'chatgpt' as const,
      tokenRecord: {
        version: 1 as const,
        clientId: 'oaiapp_old',
        accountId: 'account-old',
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
        accessExpiresAt: Date.now() + 3600000,
      },
    };
    setAiProvider('chatgpt-profile', {
      name: 'chatgpt-profile',
      provider: 'chatgpt',
      authKind: 'oauth',
    });
    openCredentialStore().save('chatgpt-profile', oldCredential);
    signInOAuthProfileMock.mockImplementation(async () => {
      writeFileSync(getAiProvidersPath(), '{broken');
      return {
        provider: 'chatgpt',
        tokenRecord: { ...oldCredential.tokenRecord, accessToken: 'new-access' },
      };
    });
    expect(
      await runCli([
        'agent',
        'provider',
        'add',
        'chatgpt-profile',
        '--provider',
        'chatgpt',
        '--oauth',
      ]),
    ).toBe(1);
    expect(openCredentialStore().read('chatgpt-profile')).toEqual(oldCredential);
  });

  it('holds the profile lock from sign-in until the profile is stored, then releases it', async () => {
    const lockPath = oauthProfileLockPath('chatgpt-profile');
    let heldDuringSignIn = false;
    signInOAuthProfileMock.mockImplementation(async () => {
      heldDuringSignIn = existsSync(lockPath);
      return {
        provider: 'chatgpt',
        tokenRecord: {
          version: 1,
          clientId: 'oaiapp_locked',
          accountId: 'account-test',
          accessToken: 'access-test',
          refreshToken: 'refresh-test',
          accessExpiresAt: Date.now() + 3600000,
        },
      };
    });
    expect(
      await runCli([
        'agent',
        'provider',
        'add',
        'chatgpt-profile',
        '--provider',
        'chatgpt',
        '--oauth',
      ]),
    ).toBe(0);
    expect(heldDuringSignIn).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('restores the previous profile settings when the new credential cannot be saved', async () => {
    setAiProvider('chatgpt-profile', {
      name: 'chatgpt-profile',
      provider: 'chatgpt',
      authKind: 'oauth',
      defaultModel: 'old-model',
    });
    signInOAuthProfileMock.mockResolvedValue({
      provider: 'chatgpt',
      tokenRecord: { version: 1 },
    } as unknown as OAuthCredential);
    expect(
      await runCli([
        'agent',
        'provider',
        'add',
        'chatgpt-profile',
        '--provider',
        'chatgpt',
        '--oauth',
        '--model',
        'new-model',
      ]),
    ).toBe(1);
    expect(loadAiProviders()['chatgpt-profile']?.defaultModel).toBe('old-model');
  });

  it('a failed pending-registration clear is reported before the profile is removed', async () => {
    setAiProvider('chatgpt-profile', {
      name: 'chatgpt-profile',
      provider: 'chatgpt',
      authKind: 'oauth',
    });
    failPendingClear.on = true;
    try {
      expect(await runCli(['agent', 'provider', 'remove', 'chatgpt-profile'])).not.toBe(0);
    } finally {
      failPendingClear.on = false;
    }
    expect(loadAiProviders()['chatgpt-profile']?.authKind).toBe('oauth');
  });

  it('keeps the profile when its stored key cannot be deleted, so no orphaned key can reattach', async () => {
    setAiProvider('chatgpt-profile', {
      name: 'chatgpt-profile',
      provider: 'chatgpt',
      authKind: 'oauth',
    });
    writeFileSync(join(process.env.JOY_MEDIA_HOME!, 'credentials.json'), '{broken');
    expect(await runCli(['agent', 'provider', 'remove', 'chatgpt-profile'])).not.toBe(0);
    expect(loadAiProviders()['chatgpt-profile']?.authKind).toBe('oauth');
  });

  it('removing a name discards its kept ChatGPT registration even when no profile was saved', async () => {
    updateCliConfig((config) => ({
      ...config,
      chatgptPendingRegistrations: [
        { profileId: 'ghost', clientId: 'oaiapp_ghost' },
        { profileId: 'other', clientId: 'oaiapp_other' },
      ],
    }));
    expect(await runCli(['agent', 'provider', 'remove', 'ghost'])).toBe(0);
    expect(loadCliConfig().chatgptPendingRegistrations).toEqual([
      { profileId: 'other', clientId: 'oaiapp_other' },
    ]);
  });

  it('clears the matching pending ChatGPT registration only after storing the profile', async () => {
    updateCliConfig((config) => ({
      ...config,
      chatgptPendingRegistrations: [
        { profileId: 'chatgpt-profile', clientId: 'oaiapp_pending' },
        { profileId: 'other', clientId: 'oaiapp_other' },
      ],
    }));
    signInOAuthProfileMock.mockResolvedValue({
      provider: 'chatgpt',
      tokenRecord: {
        version: 1,
        clientId: 'oaiapp_pending',
        accountId: 'account-test',
        accessToken: 'access-test',
        refreshToken: 'refresh-test',
        accessExpiresAt: Date.now() + 3600000,
      },
    });
    expect(
      await runCli([
        'agent',
        'provider',
        'add',
        'chatgpt-profile',
        '--provider',
        'chatgpt',
        '--oauth',
      ]),
    ).toBe(0);
    expect(loadAiProviders()['chatgpt-profile']?.authKind).toBe('oauth');
    expect(loadCliConfig().chatgptPendingRegistrations).toEqual([
      { profileId: 'other', clientId: 'oaiapp_other' },
    ]);
  });

  it('explains the ChatGPT loopback and remote-machine limitation without launching a browser', async () => {
    const authorizationUrl = 'https://auth.openai.com/api/accounts/authorize?state=cli-test';
    signInOAuthProfileMock.mockImplementation(
      async (input: {
        readonly onAuthorization: (presentation: { readonly url: string }) => void;
      }) => {
        input.onAuthorization({ url: authorizationUrl });
        return {
          provider: 'chatgpt',
          tokenRecord: {
            version: 1,
            clientId: 'chatgpt-client-test',
            accountId: 'account-test',
            accessToken: 'chatgpt-access-secret',
            refreshToken: 'chatgpt-refresh-secret',
            accessExpiresAt: Date.now() + 3_600_000,
          },
        };
      },
    );

    expect(
      await runCli([
        'agent',
        'provider',
        'add',
        'chatgpt-profile',
        '--provider',
        'chatgpt',
        '--oauth',
      ]),
    ).toBe(0);
    expect(printed.join('\n')).toContain(`Approval URL: ${authorizationUrl}`);
    expect(printed.join('\n')).toContain(
      'A remote CLI with no browser on that machine cannot complete it.',
    );
    expect(errors.join('\n')).not.toContain('Sign-in uses a public app ID from another tool');
    expect(printed.join('\n')).not.toContain('chatgpt-access-secret');
    expect(printed.join('\n')).not.toContain('chatgpt-refresh-secret');
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it('lists xAI OAuth without displaying its base or token', async () => {
    setAiProvider('xai-profile', {
      name: 'xai-profile',
      provider: 'xai',
      authKind: 'oauth',
    });
    openCredentialStore().save('xai-profile', {
      provider: 'xai',
      tokenRecord: {
        version: 1,
        clientId: 'xai-client-test',
        accessToken: 'xai-access-secret',
        refreshToken: 'xai-refresh-secret',
        accessExpiresAt: Date.now() + 2_430_000,
        scope: 'openid profile api:access',
      },
    });

    expect(await runCli(['agent', 'provider', 'list'])).toBe(0);
    const output = printed.join('\n');
    expect(output).toContain('Auth: OAuth (xai)');
    expect(output).toContain('Access token: expires in 40 minutes');
    expect(output).not.toContain('Inference: needs attended verification');
    expect(output).not.toContain('https://api.x.ai/v1');
    expect(output).not.toContain('xai-access-secret');
    expect(output).not.toContain('xai-refresh-secret');
    expect(output).not.toContain('xai-access');
    expect(output).not.toContain('xai-refresh');
    expect(output).not.toContain('ess-secret');
    expect(output).not.toContain('esh-secret');
    expect(output).not.toContain('API Key');
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it('lists models with a Kimi bearer token from the OAuth profile', async () => {
    const accessToken = 'synthetic-fixture-token-01-redacted';
    setAiProvider('kimi-profile', {
      name: 'kimi-profile',
      provider: 'kimi',
      authKind: 'oauth',
      baseUrl: 'https://api.kimi.ai/coding/v1',
      defaultModel: 'kimi-model',
    });
    openCredentialStore().save('kimi-profile', {
      provider: 'kimi',
      tokenRecord: {
        version: 1,
        clientId: 'kimi-client-test',
        accessToken,
        refreshToken: 'synthetic-fixture-token-02-redacted',
        accessExpiresAt: Date.now() + 3_600_000,
        scope: 'kimi-code',
      },
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'kimi-code-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    expect(await runCli(['agent', 'models', 'kimi-profile'])).toBe(0);
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0]!;
    expect(url).toBe('https://api.kimi.ai/coding/v1/models');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${accessToken}`);
    expect(printed.join('\n')).toContain('kimi-code-model');
  });

  it('resolves a saved OAuth profile to a typed bearer token and rejects API-key override', async () => {
    const accessToken = 'kimi-chat-access-token';
    setAiProvider('kimi-profile', {
      name: 'kimi-profile',
      provider: 'kimi',
      authKind: 'oauth',
      baseUrl: 'https://api.kimi.ai/coding/v1',
      defaultModel: 'kimi-code-model',
    });
    openCredentialStore().save('kimi-profile', {
      provider: 'kimi',
      tokenRecord: {
        version: 1,
        clientId: 'kimi-client-test',
        accessToken,
        refreshToken: 'kimi-chat-refresh-token',
        accessExpiresAt: Date.now() + 3_600_000,
        scope: 'kimi-code',
      },
    });

    const config = await resolveAgentConfig({ provider: 'kimi-profile' });

    expect(config).toMatchObject({
      provider: 'openai-compatible',
      baseUrl: 'https://api.kimi.ai/coding/v1',
      modelId: 'kimi-code-model',
      auth: { kind: 'bearer-token', token: accessToken },
    });
    expect('apiKey' in config).toBe(false);
    await expect(
      resolveAgentConfig({
        provider: 'kimi-profile',
        apiKey: 'synthetic-fixture-token-03-redacted',
      }),
    ).rejects.toThrow('cannot use --api-key');
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it('resolves a ChatGPT OAuth profile to the fixed Responses bridge with typed bearer auth', async () => {
    const accessToken = 'synthetic-fixture-token-04-redacted';
    setAiProvider('chatgpt-profile', {
      name: 'chatgpt-profile',
      provider: 'chatgpt',
      authKind: 'oauth',
      defaultModel: 'gpt-test',
    });
    openCredentialStore().save('chatgpt-profile', {
      provider: 'chatgpt',
      tokenRecord: {
        version: 1,
        clientId: 'chatgpt-client-test',
        accountId: 'chatgpt-account-test',
        accessToken,
        refreshToken: 'synthetic-fixture-token-05-redacted',
        accessExpiresAt: Date.now() + 3_600_000,
      },
    });

    const config = await resolveAgentConfig({ provider: 'chatgpt-profile' });

    expect(config).toMatchObject({
      provider: 'chatgpt-responses',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-test',
      auth: { kind: 'bearer-token', token: accessToken },
    });
    expect('apiKey' in config).toBe(false);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(
      saveAgentSlot('workhorse', { profileId: 'chatgpt-profile', model: 'slot-model' }).ok,
    ).toBe(true);
    expect((await resolveAgentConfig()).modelId).toBe('slot-model');
    expect(await runCli(['agent', 'config', '--json'])).toBe(0);
    expect(JSON.parse(terminalWrites.join(''))).toMatchObject({
      activeProvider: null,
      effective: { provider: 'chatgpt-profile', model: 'slot-model', apiKeySource: 'oauth' },
    });
    terminalWrites.length = 0;
    updateCliConfig((current) => ({ ...current, activeProvider: 'chatgpt-profile' }));
    expect(await runCli(['agent', 'config', '--json'])).toBe(0);
    expect(JSON.parse(terminalWrites.join(''))).toMatchObject({
      effective: { provider: 'chatgpt-profile', model: 'gpt-test', apiKeySource: 'oauth' },
    });
    expect(terminalWrites.join('')).not.toContain(accessToken);
    expect(await runCli(['agent', 'config'])).toBe(0);
    expect(printed.join('\n')).toMatch(/Authentication.*OAuth configured/);
    expect(printed.join('\n')).not.toMatch(/MISSING|synthetic-fixture-token/);
  });

  it('shows expired OAuth route metadata offline without fetching or changing credentials', async () => {
    const name = 'expired-chatgpt';
    const credential: OAuthCredential = {
      provider: 'chatgpt',
      tokenRecord: {
        version: 1,
        clientId: 'offline-config-fixture',
        accountId: 'offline-config-fixture',
        accessToken: 'synthetic-expired-config-access',
        refreshToken: 'synthetic-expired-config-refresh',
        accessExpiresAt: Date.now() - 300_000,
      },
    };
    setAiProvider(name, {
      name,
      provider: 'chatgpt',
      authKind: 'oauth',
      defaultModel: 'profile-model',
    });
    openCredentialStore().save(name, credential);
    expect(saveAgentSlot('workhorse', { profileId: name, model: 'offline-slot-model' }).ok).toBe(
      true,
    );
    vi.mocked(globalThis.fetch).mockRejectedValue(new Error('offline fixture'));

    expect(await runCli(['agent', 'config', '--json'])).toBe(0);
    expect(JSON.parse(terminalWrites.join(''))).toMatchObject({
      activeProvider: null,
      effective: {
        provider: name,
        kind: 'chatgpt-responses',
        baseUrl: 'https://api.openai.com/v1',
        model: 'offline-slot-model',
        apiKeySource: 'oauth',
        apiKeySet: false,
      },
    });
    expect(terminalWrites.join('')).not.toContain('synthetic-expired-config');
    expect(await runCli(['agent', 'config'])).toBe(0);
    expect(printed.join('\n')).toMatch(/Authentication.*OAuth configured/);
    expect(printed.join('\n')).not.toContain('synthetic-expired-config');
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(openCredentialStore().read(name)).toEqual(credential);
  });

  it('reports an API key as hidden and explains a missing key', async () => {
    setAiProvider('local-profile', {
      name: 'local-profile',
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKey: 'synthetic-key-for-config-test',
      defaultModel: 'test-model',
    });
    updateCliConfig((current) => ({ ...current, activeProvider: 'local-profile' }));
    expect(await runCli(['agent', 'config'])).toBe(0);
    expect(printed.join('\n')).toMatch(/API Key.*set \(hidden\)/);
    expect(printed.join('\n')).not.toContain('synthetic-key-for-config-test');
    printed.length = 0;
    vi.stubEnv('OPENROUTER_API_KEY', '');
    setAiProvider('missing-key', {
      name: 'missing-key',
      provider: 'openrouter',
      defaultModel: 'test-model',
    });
    updateCliConfig(() => ({ activeProvider: 'missing-key' }));
    expect(await runCli(['agent', 'config'])).toBe(0);
    expect(printed.join('\n')).toMatch(/No API key configured/);
    vi.unstubAllEnvs();
  });

  it('retains a model selected before the first provider is activated', async () => {
    setAiProvider('chatgpt-profile', {
      name: 'chatgpt-profile',
      provider: 'chatgpt',
      authKind: 'oauth',
      defaultModel: 'profile-model',
    });
    expect(await runCli(['agent', 'model', 'set', 'chosen-model'])).toBe(0);
    expect(await runCli(['agent', 'provider', 'use', 'chatgpt-profile'])).toBe(0);
    expect(loadCliConfig().defaultModel).toBe('chosen-model');
  });

  it('lists the ChatGPT account models with the OAuth bearer route', async () => {
    const accessToken = 'chatgpt-model-access-test';
    setAiProvider('chatgpt-profile', {
      name: 'chatgpt-profile',
      provider: 'chatgpt',
      authKind: 'oauth',
      defaultModel: 'gpt-visible',
    });
    openCredentialStore().save('chatgpt-profile', {
      provider: 'chatgpt',
      tokenRecord: {
        version: 1,
        clientId: 'chatgpt-client-test',
        accountId: 'chatgpt-account-test',
        accessToken,
        refreshToken: 'chatgpt-model-refresh-test',
        accessExpiresAt: Date.now() + 3_600_000,
      },
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          models: [
            { slug: 'gpt-visible', display_name: 'Visible GPT', visibility: 'list' },
            { slug: 'gpt-hidden', display_name: 'Hidden GPT', visibility: 'hide' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    expect(await runCli(['agent', 'models', 'chatgpt-profile'])).toBe(0);
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/models');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${accessToken}`);
    expect(printed.join('\n')).toContain('gpt-visible');
    expect(printed.join('\n')).not.toContain('gpt-hidden');
  });

  it('gives up on a model list whose reply never arrives, after 30 seconds', async () => {
    setAiProvider('chatgpt-profile', {
      name: 'chatgpt-profile',
      provider: 'chatgpt',
      authKind: 'oauth',
      defaultModel: 'gpt-visible',
    });
    openCredentialStore().save('chatgpt-profile', {
      provider: 'chatgpt',
      tokenRecord: {
        version: 1,
        clientId: 'chatgpt-client-test',
        accountId: 'chatgpt-account-test',
        accessToken: 'chatgpt-stall-access-test',
        refreshToken: 'chatgpt-stall-refresh-test',
        accessExpiresAt: Date.now() + 3_600_000,
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
        // The clock runs 30 seconds while the list stays silent, as a stalled connection does.
        await vi.advanceTimersByTimeAsync(30_000);
        if (init?.signal?.aborted) throw new DOMException('The request was aborted.', 'AbortError');
        return new Response(
          JSON.stringify({ models: [{ slug: 'gpt-late', visibility: 'list' }] }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      });
      expect(await runCli(['agent', 'models', 'chatgpt-profile'])).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      provider: 'kimi',
      profile: 'kimi-profile',
      baseUrl: 'https://api.kimi.ai/coding/v1',
      scope: 'kimi-code',
    },
    {
      provider: 'xai',
      profile: 'xai-profile',
      baseUrl: 'https://api.x.ai/v1',
      scope: 'api:access',
    },
  ] as const)(
    'gives up on a $provider model list whose reply never arrives, after 30 seconds',
    async ({ provider, profile, scope }) => {
      setAiProvider(profile, { name: profile, provider, authKind: 'oauth' });
      openCredentialStore().save(profile, {
        provider,
        tokenRecord: {
          version: 1,
          clientId: `${provider}-client-test`,
          accessToken: `${provider}-stall-access-test`,
          refreshToken: `${provider}-stall-refresh-test`,
          accessExpiresAt: Date.now() + 3_600_000,
          scope,
        },
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
          // The clock runs 30 seconds while the list stays silent, as a stalled connection does.
          await vi.advanceTimersByTimeAsync(30_000);
          if (init?.signal?.aborted)
            throw new DOMException('The request was aborted.', 'AbortError');
          return new Response(JSON.stringify({ data: [{ id: `${provider}-late-model` }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        });
        expect(await runCli(['agent', 'models', profile])).toBe(1);
        expect(printed.join('\n')).not.toContain(`${provider}-late-model`);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('stores a rotated token before making the OAuth model-list request', async () => {
    const expired: OAuthCredential = {
      provider: 'kimi',
      tokenRecord: {
        version: 1,
        clientId: 'kimi-client-test',
        accessToken: 'synthetic-fixture-token-06-redacted',
        refreshToken: 'synthetic-fixture-token-07-redacted',
        accessExpiresAt: Date.now() + 1_000,
        scope: 'kimi-code',
      },
    };
    setAiProvider('kimi-profile', {
      name: 'kimi-profile',
      provider: 'kimi',
      authKind: 'oauth',
      baseUrl: 'https://api.kimi.ai/coding/v1',
      defaultModel: 'kimi-model',
    });
    openCredentialStore().save('kimi-profile', expired);
    const calls: Array<{ url: string; authorization: string | null }> = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        authorization: new Headers(init?.headers).get('authorization'),
      });
      if (url.includes('/api/oauth/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'synthetic-fixture-token-08-redacted',
            refresh_token: 'synthetic-fixture-token-09-redacted',
            expires_in: 1800,
            scope: 'kimi-code',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: [{ id: 'kimi-code-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    expect(await runCli(['agent', 'models', 'kimi-profile'])).toBe(0);
    expect(calls).toEqual([
      expect.objectContaining({ url: expect.stringContaining('/api/oauth/token') }),
      {
        url: 'https://api.kimi.ai/coding/v1/models',
        authorization: 'Bearer synthetic-fixture-token-08-redacted',
      },
    ]);
    expect(openCredentialStore().read('kimi-profile')).toMatchObject({
      provider: 'kimi',
      tokenRecord: {
        accessToken: 'synthetic-fixture-token-08-redacted',
        refreshToken: 'synthetic-fixture-token-09-redacted',
      },
    });
  });

  it('does not request models or fall back to a key when OAuth refresh fails', async () => {
    const expired: OAuthCredential = {
      provider: 'kimi',
      tokenRecord: {
        version: 1,
        clientId: 'kimi-client-test',
        accessToken: 'synthetic-fixture-token-10-redacted',
        refreshToken: 'synthetic-fixture-token-11-redacted',
        accessExpiresAt: Date.now() + 1_000,
        scope: 'kimi-code',
      },
    };
    setAiProvider('kimi-profile', {
      name: 'kimi-profile',
      provider: 'kimi',
      authKind: 'oauth',
      baseUrl: 'https://api.kimi.ai/coding/v1',
      defaultModel: 'kimi-model',
    });
    openCredentialStore().save('kimi-profile', expired);
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ error: 'invalid_grant', detail: 'provider-body-secret' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );

    expect(await runCli(['agent', 'models', 'kimi-profile'])).toBe(1);
    const message =
      'OAuth refresh failed for kimi-profile. No provider request was sent. Reauthorize with: joy-media agent provider add kimi-profile --provider kimi --oauth.';
    expect(errors[0]).toBe(`✖ ${message}`);
    expect(errors.join('\n')).not.toContain('provider-body-secret');
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(globalThis.fetch).mock.calls[0]?.[0])).toContain('/api/oauth/token');
    expect(String(vi.mocked(globalThis.fetch).mock.calls[0]?.[0])).not.toContain('/models');
    expect(openCredentialStore().read('kimi-profile')).toEqual(expired);
  });

  it('lists models with an xAI bearer token from the OAuth profile', async () => {
    const accessToken = 'synthetic-fixture-token-12-redacted';
    const refreshToken = 'synthetic-fixture-token-13-redacted';
    setAiProvider('xai-profile', {
      name: 'xai-profile',
      provider: 'xai',
      authKind: 'oauth',
    });
    openCredentialStore().save('xai-profile', {
      provider: 'xai',
      tokenRecord: {
        version: 1,
        clientId: 'xai-client-test',
        accessToken,
        refreshToken,
        accessExpiresAt: Date.now() + 3_600_000,
        scope: 'openid profile api:access',
      },
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'grok-test-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    expect(await runCli(['agent', 'models', 'xai-profile'])).toBe(0);
    expect(errors).toEqual([]);
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0]!;
    expect(url).toBe('https://api.x.ai/v1/models');
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${accessToken}`);
    const output = printed.join('\n');
    expect(output).toContain('grok-test-model');
    expect(output).not.toContain(accessToken);
    expect(output).not.toContain(refreshToken);
  });

  it('resolves an xAI OAuth profile to a bearer session config at the verified base', async () => {
    const accessToken = 'synthetic-fixture-token-14-redacted';
    setAiProvider('xai-profile', {
      name: 'xai-profile',
      provider: 'xai',
      authKind: 'oauth',
      defaultModel: 'grok-test',
    });
    openCredentialStore().save('xai-profile', {
      provider: 'xai',
      tokenRecord: {
        version: 1,
        clientId: 'xai-client-test',
        accessToken,
        refreshToken: 'synthetic-fixture-token-15-redacted',
        accessExpiresAt: Date.now() + 3_600_000,
        scope: 'openid profile api:access',
      },
    });

    const config = await resolveAgentConfig({ provider: 'xai-profile' });

    expect(config).toMatchObject({
      provider: 'openai-compatible',
      baseUrl: 'https://api.x.ai/v1',
      modelId: 'grok-test',
      auth: { kind: 'bearer-token', token: accessToken },
    });
    expect('apiKey' in config).toBe(false);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});

describe('KIT-01-T3 real joy-media mcp stdio child process', () => {
  const cliBin = fileURLToPath(new URL('../../bin/joy-media.mjs', import.meta.url));
  const tempRoots: string[] = [];

  afterEach(() => {
    while (tempRoots.length > 0) {
      rmSync(tempRoots.pop()!, { recursive: true, force: true });
    }
  });

  function spawnMcpProc(
    sandboxDir: string,
    projectsRoot: string,
    outputRoot: string,
    sqlitePath: string,
    mode: 'ndjson' | 'content-length' = 'ndjson',
  ) {
    const child = spawn(
      process.execPath,
      [
        cliBin,
        'mcp',
        '--projects-root',
        projectsRoot,
        '--output-root',
        outputRoot,
        '--sqlite-path',
        sqlitePath,
      ],
      {
        env: {
          ...process.env,
          HOME: sandboxDir,
          USERPROFILE: sandboxDir,
          APPDATA: join(sandboxDir, 'appdata'),
          LOCALAPPDATA: join(sandboxDir, 'localappdata'),
          JOY_MEDIA_HOME: join(sandboxDir, 'joy-home'),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    let rawBuf: Buffer = Buffer.alloc(0);
    const queued: Array<Record<string, unknown>> = [];
    const waiters: Array<(msg: Record<string, unknown>) => void> = [];
    const rl = mode === 'ndjson' ? createInterface({ input: child.stdout }) : undefined;

    const pushMessage = (parsed: Record<string, unknown>) => {
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else queued.push(parsed);
    };

    if (mode === 'ndjson' && rl !== undefined) {
      rl.on('line', (line) => {
        if (line.trim().length > 0) pushMessage(JSON.parse(line) as Record<string, unknown>);
      });
    } else {
      child.stdout.on('data', (chunk: Buffer) => {
        rawBuf = Buffer.concat([rawBuf, chunk]);
        while (true) {
          const sepIdx = rawBuf.indexOf('\r\n\r\n');
          if (sepIdx < 0) break;
          const header = rawBuf.subarray(0, sepIdx).toString('utf8');
          const m = /content-length:\s*(\d+)/iu.exec(header);
          if (!m?.[1]) break;
          const len = Number.parseInt(m[1], 10);
          const bodyEnd = sepIdx + 4 + len;
          if (rawBuf.length < bodyEnd) break;
          const body = rawBuf.subarray(sepIdx + 4, bodyEnd).toString('utf8');
          rawBuf = rawBuf.subarray(bodyEnd);
          pushMessage(JSON.parse(body) as Record<string, unknown>);
        }
      });
    }

    const send = (msg: unknown) => {
      const json = JSON.stringify(msg);
      if (mode === 'content-length') {
        child.stdin.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
      } else {
        child.stdin.write(`${json}\n`);
      }
    };

    const receive = async (): Promise<Record<string, unknown>> => {
      const next = queued.shift();
      if (next !== undefined) return next;
      return await new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
        const timer = setTimeout(
          () => rejectMsg(new Error(`Timed out waiting for MCP response (${stderr})`)),
          10_000,
        );
        waiters.push((msg) => {
          clearTimeout(timer);
          resolveMsg(msg);
        });
      });
    };

    const terminate = async () => {
      rl?.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
    };

    const close = async () => {
      rl?.close();
      child.stdin.end();
      const code = await new Promise<number | null>((resolveExit) => {
        if (child.exitCode !== null) resolveExit(child.exitCode);
        else child.once('exit', (exitCode) => resolveExit(exitCode));
      });
      return { code, stderr };
    };

    return { child, send, receive, terminate, close, getStderr: () => stderr };
  }

  function parseToolPayload(res: Record<string, unknown>) {
    const result = res.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    return {
      isError: result.isError === true,
      body: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
    };
  }

  async function seedProject(projectsRoot: string, sqlitePath: string) {
    const projectId = 'proj-kit01-proc';
    const pair = createEmptyEditorProject({
      projectId,
      title: 'KIT-01 E2E',
      now: '2026-12-10T00:00:00.000Z',
      width: 320,
      height: 180,
      fps: 30,
      durationUs: 10_000_000,
    });
    const visual = {
      ...pair.visual,
      visualObjects: {
        ...pair.visual.visualObjects,
        'title-1': {
          id: 'title-1',
          kind: 'text' as const,
          transform: {
            x: 160,
            y: 90,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            anchorX: 0.5,
            anchorY: 0.5,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
          text: 'Initial Title',
          textStyle: {
            ...DEFAULT_TEXT_STYLE_V1,
            fontFamily: 'Vazirmatn',
            fontSizePx: 24,
            fill: { kind: 'solid' as const, color: '#ffffff' },
          },
        },
      },
    };
    const bundle = {
      timeline: pair.timeline,
      visual,
      lookInstances: emptyLookInstancesDocument(projectId),
    };

    const store = new SqliteProjectHeadStore(sqlitePath);
    let rev1: string;
    try {
      const receipt = store.commit({
        projectId,
        requestKey: 'seed-kit01-1',
        expectedRevision: null,
        bundle,
        policyDigest: 'kit01-seed',
        operationDigest: 'seed-1',
      });
      rev1 = receipt.resultingRevision;
    } finally {
      store.close();
    }

    // Also seed a confined .joyproj folder under a distinct ID to verify path confinement + folder open
    const folderProjectId = 'proj-kit01-folder';
    const folderPair = createEmptyEditorProject({
      projectId: folderProjectId,
      title: 'Confined Folder',
      now: '2026-12-10T00:00:00.000Z',
      width: 320,
      height: 180,
      fps: 30,
      durationUs: 10_000_000,
    });
    const folderResult = await createProjectFolder(projectsRoot, 'Confined', folderProjectId);
    if (folderResult.ok) {
      const fStore = new SqliteProjectHeadStore(folderResult.value.databasePath);
      try {
        fStore.commit({
          projectId: folderProjectId,
          requestKey: 'seed-folder-1',
          expectedRevision: null,
          bundle: {
            timeline: folderPair.timeline,
            visual: folderPair.visual,
            lookInstances: emptyLookInstancesDocument(folderProjectId),
          },
          policyDigest: 'kit01-seed',
          operationDigest: 'seed-1',
        });
      } finally {
        fStore.close();
        await folderResult.value.close();
      }
    }

    return { projectId, rev1, folderPath: folderResult.ok ? folderResult.value.root : undefined };
  }

  it('enforces handshake/confinement, CAS races, reconnect idempotency replay, undo, cancel, and CLI render SHA parity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-kit01-e2e-'));
    tempRoots.push(root);
    const projectsRoot = join(root, 'projects');
    const outputRoot = join(root, 'outputs');
    const sqlitePath = join(root, 'profile.sqlite');
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(outputRoot, { recursive: true });

    const { projectId, rev1, folderPath } = await seedProject(projectsRoot, sqlitePath);

    const clientA = spawnMcpProc(root, projectsRoot, outputRoot, sqlitePath, 'ndjson');
    const clientB = spawnMcpProc(root, projectsRoot, outputRoot, sqlitePath, 'content-length');
    try {
      // 1. Fail-closed uninitialized & unsupported version on Client A
      clientA.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(await clientA.receive()).toMatchObject({
        id: 1,
        error: { code: -32002, data: { code: 'MCP_NOT_INITIALIZED' } },
      });
      clientA.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: {
          protocolVersion: '2099-01-01',
          capabilities: {},
          clientInfo: { name: 'kit01-a', version: '1.0' },
        },
      });
      expect(await clientA.receive()).toMatchObject({
        id: 2,
        error: { code: -32602, data: { code: 'MCP_PROTOCOL_UNSUPPORTED' } },
      });

      // Initialize Client A (ndjson, 2025-03-26) & Client B (Content-Length, 2024-11-05)
      clientA.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'kit01-a', version: '1.0' },
        },
      });
      expect(await clientA.receive()).toMatchObject({
        id: 3,
        result: {
          protocolVersion: '2025-03-26',
          serverInfo: { name: 'joy-media', version: '1.1.5' },
        },
      });
      clientA.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      clientB.send({
        jsonrpc: '2.0',
        id: 100,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'kit01-b', version: '1.0' },
        },
      });
      expect(await clientB.receive()).toMatchObject({
        id: 100,
        result: {
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'joy-media', version: '1.1.5' },
        },
      });
      clientB.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      // Traversal / symlink confinement checks
      clientA.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'joy_project_open',
          arguments: { projectPath: join(projectsRoot, '..', 'escape.joyproj') },
        },
      });
      expect(await clientA.receive()).toMatchObject({
        id: 4,
        error: { code: -32602, data: { code: 'MCP_PATH_CONFINEMENT_VIOLATION' } },
      });

      if (folderPath !== undefined) {
        clientA.send({
          jsonrpc: '2.0',
          id: 41,
          method: 'tools/call',
          params: { name: 'joy_project_open', arguments: { projectPath: folderPath } },
        });
        const folderOpen = parseToolPayload(await clientA.receive());
        expect(folderOpen.isError).toBe(false);
        expect(folderOpen.body.sourceKind).toBe('joyproj-folder');
      }

      const outsideTarget = join(root, 'outside-symlink-target');
      mkdirSync(outsideTarget, { recursive: true });
      const symlinkOut = join(outputRoot, 'sym-out');
      let symlinkCreated = false;
      try {
        symlinkSync(outsideTarget, symlinkOut, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        clientA.send({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'joy_render',
            arguments: {
              projectId,
              expectedRevision: rev1,
              idempotencyKey: 'sym-render',
              preset: 'png',
              outputPath: join(symlinkOut, 'escape.png'),
            },
          },
        });
        expect(await clientA.receive()).toMatchObject({
          id: 5,
          error: { code: -32602, data: { code: 'MCP_PATH_CONFINEMENT_VIOLATION' } },
        });
      }

      // 2. Discover target & execute CAS edit on Client A (rev1 -> rev2 with Persian RTL title)
      clientA.send({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'joy_targets_discover', arguments: { projectId, kind: 'objects' } },
      });
      const discovered = parseToolPayload(await clientA.receive());
      expect(discovered.isError).toBe(false);
      expect(discovered.body.objects).toEqual([
        { id: 'title-1', kind: 'text', text: 'Initial Title' },
      ]);

      clientA.send({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'joy_edit',
          arguments: {
            projectId,
            expectedRevision: rev1,
            idempotencyKey: 'kit01-race-edit',
            operation: { kind: 'text.setContent', objectId: 'title-1', content: 'سلام جوی' },
          },
        },
      });
      const editA = parseToolPayload(await clientA.receive());
      expect(editA.isError).toBe(false);
      const rev2 = String(editA.body.revision);
      expect(rev2).not.toBe(rev1);

      // Client B attempts stale edit at rev1 -> must fail closed with REVISION_CONFLICT + actualRevision
      clientB.send({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: {
          name: 'joy_edit',
          arguments: {
            projectId,
            expectedRevision: rev1,
            idempotencyKey: 'kit01-stale-b',
            operation: { kind: 'text.setContent', objectId: 'title-1', content: 'Stale B' },
          },
        },
      });
      const staleB = parseToolPayload(await clientB.receive());
      expect(staleB.isError).toBe(true);
      expect(staleB.body).toMatchObject({
        code: 'REVISION_CONFLICT',
        expectedRevision: rev1,
        actualRevision: rev2,
      });

      // 3. Kill Client A, spawn fresh reconnect Client C, replay idempotencyKey + conflict test
      await clientA.terminate();
      const clientC = spawnMcpProc(root, projectsRoot, outputRoot, sqlitePath, 'ndjson');
      try {
        clientC.send({
          jsonrpc: '2.0',
          id: 200,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'kit01-c', version: '1.0' },
          },
        });
        await clientC.receive();
        clientC.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

        clientC.send({
          jsonrpc: '2.0',
          id: 201,
          method: 'tools/call',
          params: {
            name: 'joy_edit',
            arguments: {
              projectId,
              expectedRevision: rev1,
              idempotencyKey: 'kit01-race-edit',
              operation: { kind: 'text.setContent', objectId: 'title-1', content: 'سلام جوی' },
            },
          },
        });
        const replayed = parseToolPayload(await clientC.receive());
        expect(replayed.isError).toBe(false);
        expect(replayed.body).toMatchObject({ revision: rev2, replayed: true });

        clientC.send({
          jsonrpc: '2.0',
          id: 202,
          method: 'tools/call',
          params: {
            name: 'joy_edit',
            arguments: {
              projectId,
              expectedRevision: rev1,
              idempotencyKey: 'kit01-race-edit',
              operation: { kind: 'text.setContent', objectId: 'title-1', content: 'Different' },
            },
          },
        });
        const conflict = parseToolPayload(await clientC.receive());
        expect(conflict.isError).toBe(true);
        expect(conflict.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

        // 4. Render via MCP at rev2 & compare SHA-256 byte-for-byte with independent CLI render
        const mcpPng = join(outputRoot, 'mcp-rev2.png');
        const cliPng = join(outputRoot, 'cli-rev2.png');
        clientC.send({
          jsonrpc: '2.0',
          id: 203,
          method: 'tools/call',
          params: {
            name: 'joy_render',
            arguments: {
              projectId,
              expectedRevision: rev2,
              idempotencyKey: 'render-rev2-png',
              preset: 'png',
              outputPath: mcpPng,
            },
          },
        });
        const mcpRender = parseToolPayload(await clientC.receive());
        expect(mcpRender.isError).toBe(false);
        expect(mcpRender.body.status).toBe('completed');

        const cliExit = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
          (resolveRun) => {
            const p = spawn(
              process.execPath,
              [
                cliBin,
                'render',
                'headless',
                '--project',
                projectId,
                '--out',
                cliPng,
                '--preset',
                'png',
                '--sqlite-path',
                sqlitePath,
                '--json',
              ],
              {
                env: { ...process.env, HOME: root, USERPROFILE: root },
                stdio: ['ignore', 'pipe', 'pipe'],
              },
            );
            let stdout = '';
            let stderr = '';
            p.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
            p.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
            p.once('exit', (code) => resolveRun({ code, stdout, stderr }));
          },
        );
        expect(cliExit.code).toBe(0);
        const mcpBytes = readFileSync(mcpPng);
        const cliBytes = readFileSync(cliPng);
        expect(mcpBytes.equals(cliBytes)).toBe(true);
        const shaMcp = createHash('sha256').update(mcpBytes).digest('hex');
        const shaCli = createHash('sha256').update(cliBytes).digest('hex');
        expect(shaMcp).toBe(shaCli);
        expect(mcpRender.body.sha256).toBe(shaMcp);

        // 5. Undo rev2 -> rev3 restores 'Initial Title'
        clientC.send({
          jsonrpc: '2.0',
          id: 204,
          method: 'tools/call',
          params: {
            name: 'joy_undo',
            arguments: {
              projectId,
              expectedRevision: rev2,
              idempotencyKey: 'undo-rev2',
            },
          },
        });
        const undone = parseToolPayload(await clientC.receive());
        expect(undone.isError).toBe(false);
        expect(undone.body.restoredRevision).toBe(rev1);

        clientC.send({
          jsonrpc: '2.0',
          id: 205,
          method: 'tools/call',
          params: { name: 'joy_targets_discover', arguments: { projectId, kind: 'objects' } },
        });
        const afterUndo = parseToolPayload(await clientC.receive());
        expect(afterUndo.body.objects).toEqual([
          { id: 'title-1', kind: 'text', text: 'Initial Title' },
        ]);

        // 6. Async render + joy_job_cancel guarantees canceled terminal status & zero partial file
        const canceledPng = join(outputRoot, 'canceled.png');
        clientC.send({
          jsonrpc: '2.0',
          id: 206,
          method: 'tools/call',
          params: {
            name: 'joy_render',
            arguments: {
              projectId,
              expectedRevision: String(undone.body.revision),
              idempotencyKey: 'render-cancel',
              preset: 'png',
              outputPath: canceledPng,
              async: true,
            },
          },
        });
        const started = parseToolPayload(await clientC.receive());
        expect(started.body.status).toBe('running');
        const jobId = String(started.body.jobId);

        clientC.send({
          jsonrpc: '2.0',
          id: 207,
          method: 'tools/call',
          params: { name: 'joy_job_cancel', arguments: { jobId } },
        });
        const canceled = parseToolPayload(await clientC.receive());
        expect(canceled.isError).toBe(false);
        expect(canceled.body).toMatchObject({
          jobId,
          status: 'canceled',
          partialFilePresent: false,
        });
        expect(existsSync(canceledPng)).toBe(false);

        const closedC = await clientC.close();
        expect(closedC.code).toBe(0);
        expect(closedC.stderr).toBe('');
      } finally {
        await clientC.terminate();
      }
      const closedB = await clientB.close();
      expect(closedB.code).toBe(0);
    } finally {
      await clientA.terminate();
      await clientB.terminate();
    }
  }, 30_000);

  it('opens, inspects, discovers, and renders a pristine .joyproj folder read-only without mutating its SQLite or creating mcp_* tables', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-kit01-pristine-'));
    tempRoots.push(root);
    const projectsRoot = join(root, 'projects');
    const outputRoot = join(root, 'outputs');
    const sqlitePath = join(root, 'profile.sqlite');
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(outputRoot, { recursive: true });

    const { folderPath } = await seedProject(projectsRoot, sqlitePath);
    if (folderPath === undefined) {
      throw new Error('Expected createProjectFolder to succeed on qualified local volume');
    }
    const folderProjectId = 'proj-kit01-folder';
    const folderDbPath = join(folderPath, 'project.sqlite');
    const beforeBytes = readFileSync(folderDbPath);
    const beforeSha256 = createHash('sha256').update(beforeBytes).digest('hex');
    const beforeMtimeMs = statSync(folderDbPath).mtimeMs;

    const folderDbImmutableUri = `${pathToFileURL(folderDbPath).href}?immutable=1`;
    const inspectDb = new DatabaseSync(folderDbImmutableUri, { readOnly: true });
    let initialRev: string;
    try {
      const mcpTablesBefore = inspectDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mcp_%'")
        .all();
      expect(mcpTablesBefore).toEqual([]);
      const row = inspectDb
        .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
        .get(folderProjectId) as { readonly revision: string };
      initialRev = row.revision;
    } finally {
      inspectDb.close();
    }

    // Exercise joy_project_open, joy_project_inspect, joy_targets_discover, and joy_render
    const mcp = spawnMcpProc(root, projectsRoot, outputRoot, sqlitePath, 'ndjson');
    try {
      mcp.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'pristine-ro', version: '1.0' },
        },
      });
      await mcp.receive();
      mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      mcp.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'joy_project_open', arguments: { projectPath: folderPath } },
      });
      const opened = parseToolPayload(await mcp.receive());
      expect(opened.isError).toBe(false);
      expect(opened.body).toMatchObject({
        projectId: folderProjectId,
        revision: initialRev,
        sourceKind: 'joyproj-folder',
      });

      mcp.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'joy_project_inspect', arguments: { projectId: folderProjectId } },
      });
      const inspected = parseToolPayload(await mcp.receive());
      expect(inspected.isError).toBe(false);
      expect(inspected.body.revision).toBe(initialRev);

      mcp.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'joy_targets_discover',
          arguments: { projectPath: folderPath, kind: 'tracks' },
        },
      });
      const discovered = parseToolPayload(await mcp.receive());
      expect(discovered.isError).toBe(false);
      expect(Array.isArray(discovered.body.tracks)).toBe(true);

      const outPng = join(outputRoot, 'pristine-ro.png');
      mcp.send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'joy_render',
          arguments: {
            projectId: folderProjectId,
            expectedRevision: initialRev,
            idempotencyKey: 'ro-render-1',
            preset: 'png',
            outputPath: outPng,
          },
        },
      });
      const rendered = parseToolPayload(await mcp.receive());
      expect(rendered.isError).toBe(false);
      expect(rendered.body.status).toBe('completed');
      expect(existsSync(outPng)).toBe(true);

      const closed = await mcp.close();
      expect(closed).toEqual({ code: 0, stderr: '' });
    } finally {
      await mcp.terminate();
    }

    const afterBytes = readFileSync(folderDbPath);
    const afterSha256 = createHash('sha256').update(afterBytes).digest('hex');
    const afterMtimeMs = statSync(folderDbPath).mtimeMs;
    expect(afterSha256).toBe(beforeSha256);
    expect(afterBytes.equals(beforeBytes)).toBe(true);
    expect(afterMtimeMs).toBe(beforeMtimeMs);
    expect(existsSync(`${folderDbPath}-wal`)).toBe(false);
    expect(existsSync(`${folderDbPath}-shm`)).toBe(false);

    const checkDb = new DatabaseSync(folderDbImmutableUri, { readOnly: true });
    try {
      const mcpTablesAfter = checkDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mcp_%'")
        .all();
      expect(mcpTablesAfter).toEqual([]);
    } finally {
      checkDb.close();
    }
  }, 30_000);
});
