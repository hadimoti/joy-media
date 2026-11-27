import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearAgentSlot, loadAgentSlot, saveAgentSlot } from '../agent/agent-slots.js';
import {
  getAiProvidersPath,
  getJoyMediaDir,
  loadAiProviders,
  openCredentialStore,
  saveAiProviders,
  type AiProviderConfig,
} from './config.js';
import { resolveByokConfig } from '../agent/provider.js';
import { createDpapiProtector, type SecretProtector } from './dpapi-protector.js';
import { DPAPI_UNAVAILABLE_REASON } from './test-dpapi-availability.js';
import {
  createCredentialStore,
  CredentialStoreVersionError,
  CredentialUnavailableError,
  migrateProviderFile,
  type OAuthCredential,
  type ProviderCredential,
} from './credential-store.js';

/** A reversible stand-in for DPAPI. The value is hidden in the file, so a test can prove it is not stored in clear. */
const testProtector: SecretProtector = {
  name: 'test-protector',
  protect: (plain) => `enc:${Buffer.from(plain, 'utf8').toString('base64')}`,
  unprotect: (cipher) => {
    if (!cipher.startsWith('enc:')) throw new Error('not protected');
    return Buffer.from(cipher.slice(4), 'base64').toString('utf8');
  },
};

const OPENROUTER: ProviderCredential = {
  apiKey: 'sk-or-test-0001',
  baseUrl: 'https://openrouter.ai/api/v1',
  defaultModel: 'openrouter/auto',
};
const CUSTOM: ProviderCredential = {
  apiKey: 'local-key-0002',
  baseUrl: 'http://127.0.0.1:1234/v1',
  defaultModel: 'local-model',
};
const MINIMAX_API_KEY: ProviderCredential = {
  apiKey: 'sk-cp-test-not-a-real-key',
  baseUrl: 'https://api.minimax.io/v1',
  defaultModel: 'MiniMax-M3.1-Flash',
};
const OAUTH_CREDENTIALS: readonly OAuthCredential[] = [
  {
    provider: 'chatgpt',
    tokenRecord: {
      version: 1,
      clientId: 'chatgpt-test-client',
      accountId: 'chatgpt-test-account',
      accessToken: 'synthetic-fixture-token-01-redacted',
      refreshToken: 'synthetic-fixture-token-02-redacted',
      accessExpiresAt: 1_798_000_000_000,
    },
  },
  {
    provider: 'kimi',
    tokenRecord: {
      version: 1,
      clientId: 'kimi-test-client',
      accessToken: 'synthetic-fixture-token-03-redacted',
      refreshToken: 'synthetic-fixture-token-04-redacted',
      accessExpiresAt: 1_798_000_000_000,
      scope: 'kimi-code',
    },
  },
  {
    provider: 'xai',
    tokenRecord: {
      version: 1,
      clientId: 'xai-test-client',
      accessToken: 'xai-access-token-secret',
      refreshToken: 'synthetic-fixture-token-05-redacted',
      accessExpiresAt: 1_798_000_000_000,
      scope: 'openid profile email offline_access grok-cli:access api:access',
    },
  },
];

let dir = '';
let storePath = '';
let providersPath = '';
const originalEnvironment = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  JOY_MEDIA_HOME: process.env.JOY_MEDIA_HOME,
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'joy-credentials-'));
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.JOY_MEDIA_HOME = join(dir, '.joy-media');
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.OPENAI_API_KEY;
  storePath = join(dir, 'credentials.json');
  providersPath = join(dir, 'ai-providers.json');
});

afterEach(() => {
  if (originalEnvironment.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = originalEnvironment.HOME;
  if (originalEnvironment.USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalEnvironment.USERPROFILE;
  if (originalEnvironment.JOY_MEDIA_HOME === undefined) delete process.env.JOY_MEDIA_HOME;
  else process.env.JOY_MEDIA_HOME = originalEnvironment.JOY_MEDIA_HOME;
  if (originalEnvironment.OPENROUTER_API_KEY === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = originalEnvironment.OPENROUTER_API_KEY;
  if (originalEnvironment.OPENAI_API_KEY === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalEnvironment.OPENAI_API_KEY;
  rmSync(dir, { recursive: true, force: true });
});

describe('JOY Media home resolution', () => {
  it('uses JOY_MEDIA_HOME when set', () => {
    const override = join(dir, 'custom-joy-media-home');
    process.env.JOY_MEDIA_HOME = override;

    expect(getJoyMediaDir()).toBe(override);
  });
});

function writeProviders(providers: Record<string, unknown>): void {
  writeFileSync(providersPath, JSON.stringify(providers, null, 2));
}

function writeVersionOneStore(entries: Record<string, ProviderCredential>): void {
  const encrypted = Object.fromEntries(
    Object.entries(entries).map(([name, credential]) => [
      name,
      { ciphertext: testProtector.protect(JSON.stringify(credential)) },
    ]),
  );
  writeFileSync(
    storePath,
    JSON.stringify({ version: 1, protector: testProtector.name, entries: encrypted }, null, 2),
  );
}

function listWithVersionOneReader(): string[] {
  const parsed = JSON.parse(readFileSync(storePath, 'utf8')) as {
    readonly version: number;
    readonly entries: Record<string, unknown>;
  };
  if (parsed.version !== 1) throw new CredentialStoreVersionError(parsed.version);
  return Object.keys(parsed.entries);
}

function readProviders(): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(providersPath, 'utf8')) as Record<string, Record<string, unknown>>;
}

describe('credential store', () => {
  it('stores a credential encrypted and reads it back exactly', () => {
    const store = createCredentialStore({ path: storePath, protector: testProtector });
    store.save('openrouter', OPENROUTER);

    expect(store.read('openrouter')).toEqual(OPENROUTER);
    expect(store.list()).toEqual(['openrouter']);
    expect(readFileSync(storePath, 'utf8')).not.toContain(OPENROUTER.apiKey);
  });

  it('keeps MiniMax API-key profiles in the existing version 2 credential format', () => {
    const store = createCredentialStore({ path: storePath, protector: testProtector });
    store.save('minimax-mplan-test', MINIMAX_API_KEY);

    expect(store.read('minimax-mplan-test')).toEqual(MINIMAX_API_KEY);
    expect(JSON.parse(readFileSync(storePath, 'utf8'))).toMatchObject({ version: 2 });
    expect(readFileSync(storePath, 'utf8')).not.toContain(MINIMAX_API_KEY.apiKey);
  });

  (DPAPI_UNAVAILABLE_REASON === undefined ? it : it.skip)(
    `keeps two profile keys separate when one of their agent bindings is cleared${DPAPI_UNAVAILABLE_REASON ? ` (skipped: ${DPAPI_UNAVAILABLE_REASON})` : ''}`,
    () => {
      const firstProfile = 'openrouter-profile';
      const secondProfile = 'claude-profile';
      saveAiProviders({
        [firstProfile]: { name: 'OpenRouter', provider: 'openrouter', ...OPENROUTER },
        [secondProfile]: {
          name: 'Claude',
          provider: 'claude',
          ...CUSTOM,
          baseUrl: 'https://api.anthropic.com/v1',
          defaultModel: 'claude-test-model',
        },
      });
      saveAgentSlot('workhorse', { profileId: firstProfile, model: 'openrouter-model' });
      saveAgentSlot('creative', { profileId: secondProfile, model: 'claude-test-model' });

      expect(resolveByokConfig({ slot: 'workhorse' })).toMatchObject({
        provider: 'openrouter',
        apiKey: OPENROUTER.apiKey,
        modelId: 'openrouter-model',
      });
      expect(resolveByokConfig({ slot: 'creative' })).toMatchObject({
        provider: 'anthropic-messages',
        apiKey: CUSTOM.apiKey,
        modelId: 'claude-test-model',
      });

      clearAgentSlot('workhorse');

      expect(loadAgentSlot('workhorse').profileId).toBeUndefined();
      expect(loadAgentSlot('creative')).toMatchObject({
        profileId: secondProfile,
        model: 'claude-test-model',
      });
      expect(resolveByokConfig({ slot: 'creative' })).toMatchObject({
        provider: 'anthropic-messages',
        apiKey: CUSTOM.apiKey,
        modelId: 'claude-test-model',
      });
      const store = openCredentialStore();
      expect(store.read(firstProfile)).toMatchObject({ apiKey: OPENROUTER.apiKey });
      expect(store.read(secondProfile)).toMatchObject({ apiKey: CUSTOM.apiKey });
      expect(loadAiProviders()).toMatchObject({
        [firstProfile]: { apiKey: OPENROUTER.apiKey },
        [secondProfile]: { apiKey: CUSTOM.apiKey },
      });
      expect(store.list()).toEqual([firstProfile, secondProfile]);
      const stored = readFileSync(join(getJoyMediaDir(), 'credentials.json'), 'utf8');
      // Non-Windows uses the documented owner-only plaintext fallback, not DPAPI encryption.
      if (process.platform === 'win32') {
        expect(stored).not.toContain(OPENROUTER.apiKey);
        expect(stored).not.toContain(CUSTOM.apiKey);
      }
      const providerMetadata = readFileSync(getAiProvidersPath(), 'utf8');
      expect(providerMetadata).not.toContain(OPENROUTER.apiKey);
      expect(providerMetadata).not.toContain(CUSTOM.apiKey);
    },
    30_000,
  );

  it('refuses a save whose value does not read back as the same credential', () => {
    const lying: SecretProtector = {
      ...testProtector,
      unprotect: () => JSON.stringify({ ...OPENROUTER, apiKey: 'a-different-key' }),
    };
    const store = createCredentialStore({ path: storePath, protector: lying });

    expect(() => store.save('openrouter', OPENROUTER)).toThrow(CredentialUnavailableError);
  });

  it('refuses a newer store format and leaves the file exactly as it was', () => {
    writeFileSync(
      storePath,
      JSON.stringify({ version: 3, protector: 'test-protector', entries: {} }),
    );
    const before = readFileSync(storePath, 'utf8');
    const store = createCredentialStore({ path: storePath, protector: testProtector });

    expect(() => store.list()).toThrow(CredentialStoreVersionError);
    expect(readFileSync(storePath, 'utf8')).toBe(before);
  });

  it('refuses a store that another protector wrote', () => {
    const other = createCredentialStore({ path: storePath, protector: testProtector });
    other.save('openrouter', OPENROUTER);
    const restricted = createCredentialStore({
      path: storePath,
      protector: { ...testProtector, name: 'restricted-file' },
    });

    expect(() => restricted.read('openrouter')).toThrow(CredentialUnavailableError);
  });

  it('reads a version 1 store without rewriting it', () => {
    writeVersionOneStore({ openrouter: OPENROUTER });
    const before = readFileSync(storePath, 'utf8');
    const store = createCredentialStore({ path: storePath, protector: testProtector });

    expect(store.list()).toEqual(['openrouter']);
    expect(store.read('openrouter')).toEqual(OPENROUTER);
    expect(readFileSync(storePath, 'utf8')).toBe(before);
  });

  it('upgrades every version 1 entry only when the first credential is saved', () => {
    writeVersionOneStore({ openrouter: OPENROUTER, custom: CUSTOM });
    const store = createCredentialStore({ path: storePath, protector: testProtector });
    const before = readFileSync(storePath, 'utf8');

    expect(store.read('openrouter')).toEqual(OPENROUTER);
    expect(readFileSync(storePath, 'utf8')).toBe(before);
    store.save('kimi-profile', OAUTH_CREDENTIALS[1]!);

    expect(JSON.parse(readFileSync(storePath, 'utf8'))).toMatchObject({ version: 2 });
    expect(store.read('openrouter')).toEqual(OPENROUTER);
    expect(store.read('custom')).toEqual(CUSTOM);
    expect(store.read('kimi-profile')).toEqual(OAUTH_CREDENTIALS[1]);
  });

  it('upgrades a version 1 store on an explicit credential removal', () => {
    writeVersionOneStore({ openrouter: OPENROUTER, custom: CUSTOM });
    const store = createCredentialStore({ path: storePath, protector: testProtector });

    store.remove('custom');

    expect(JSON.parse(readFileSync(storePath, 'utf8'))).toMatchObject({ version: 2 });
    expect(store.list()).toEqual(['openrouter']);
    expect(store.read('openrouter')).toEqual(OPENROUTER);
  });

  it('preserves a version 1 credential named __proto__ during upgrade', () => {
    const versionOneEntries = Object.create(null) as Record<string, ProviderCredential>;
    versionOneEntries['__proto__'] = CUSTOM;
    versionOneEntries.openrouter = OPENROUTER;
    writeVersionOneStore(versionOneEntries);
    const store = createCredentialStore({ path: storePath, protector: testProtector });

    store.save('kimi-profile', OAUTH_CREDENTIALS[1]!);

    expect(store.read('__proto__')).toEqual(CUSTOM);
    expect(store.list()).toContain('__proto__');
  });

  it.each(OAUTH_CREDENTIALS)(
    'round-trips a $provider OAuth token record without plaintext tokens',
    (credential) => {
      const store = createCredentialStore({ path: storePath, protector: testProtector });
      store.save(credential.provider, credential);

      expect(store.read(credential.provider)).toEqual(credential);
      expect(JSON.parse(readFileSync(storePath, 'utf8'))).toMatchObject({ version: 2 });
      const saved = readFileSync(storePath, 'utf8');
      expect(saved).not.toContain(credential.tokenRecord.accessToken);
      expect(saved).not.toContain(credential.tokenRecord.refreshToken);
    },
  );

  it('reports a stored MiniMax OAuth record as removed by D23 and asks for an API key', () => {
    const oldCredential = {
      provider: 'minimax',
      tokenRecord: {
        version: 1,
        clientId: 'test-client-id',
        region: 'global',
        accessToken: 'test-access-token',
        refreshToken: 'test-refresh-token',
        accessExpiresAt: 1_798_000_000_000,
      },
    };
    writeFileSync(
      storePath,
      JSON.stringify({
        version: 2,
        protector: testProtector.name,
        entries: {
          'minimax-profile': {
            ciphertext: testProtector.protect(JSON.stringify(oldCredential)),
          },
        },
      }),
    );
    const store = createCredentialStore({ path: storePath, protector: testProtector });

    let failure: unknown;
    try {
      store.read('minimax-profile');
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(CredentialUnavailableError);
    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw new Error('Expected the old credential to be refused');
    expect(failure.message).toMatch(/MiniMax OAuth.*D23.*API key/i);
  });

  it('refuses an OAuth record that its provider decoder cannot validate', () => {
    const store = createCredentialStore({ path: storePath, protector: testProtector });
    const invalid = {
      provider: 'kimi',
      tokenRecord: { ...OAUTH_CREDENTIALS[1]!.tokenRecord, scope: 'wrong-scope' },
    } as OAuthCredential;

    expect(() => store.save('kimi-profile', invalid)).toThrow(CredentialUnavailableError);
    expect(existsSync(storePath)).toBe(false);
  });

  it('preserves the original version 1 file when an entry cannot be converted', () => {
    writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        protector: testProtector.name,
        entries: {
          broken: { ciphertext: testProtector.protect(JSON.stringify({ apiKey: '' })) },
        },
      }),
    );
    const before = readFileSync(storePath, 'utf8');
    const store = createCredentialStore({ path: storePath, protector: testProtector });

    expect(() => store.save('custom', CUSTOM)).toThrow(CredentialUnavailableError);
    expect(readFileSync(storePath, 'utf8')).toBe(before);
  });

  it('preserves the original version 1 file when migrated ciphertext fails verification', () => {
    writeVersionOneStore({ openrouter: OPENROUTER });
    const before = readFileSync(storePath, 'utf8');
    const verificationFailure: SecretProtector = {
      name: testProtector.name,
      protect: (plain) => `v2:${Buffer.from(plain, 'utf8').toString('base64')}`,
      unprotect: (cipher) => {
        if (!cipher.startsWith('v2:')) return testProtector.unprotect(cipher);
        const plain = Buffer.from(cipher.slice(3), 'base64').toString('utf8');
        const credential = JSON.parse(plain) as ProviderCredential;
        return JSON.stringify({ ...credential, apiKey: 'verification-mismatch' });
      },
    };
    const store = createCredentialStore({ path: storePath, protector: verificationFailure });

    expect(() => store.save('custom', CUSTOM)).toThrow(CredentialUnavailableError);
    expect(readFileSync(storePath, 'utf8')).toBe(before);
  });

  it('simulates a version 1 reader refusing version 2 without rewriting it', () => {
    const store = createCredentialStore({ path: storePath, protector: testProtector });
    store.save('openrouter', OPENROUTER);
    const before = readFileSync(storePath, 'utf8');

    expect(() => listWithVersionOneReader()).toThrow(CredentialStoreVersionError);
    expect(readFileSync(storePath, 'utf8')).toBe(before);
  });
});

describe('provider metadata', () => {
  // This path invokes several real Windows DPAPI subprocesses; allow for full-suite CPU load.
  (DPAPI_UNAVAILABLE_REASON === undefined ? it : it.skip)(
    `keeps authKind as metadata and excludes access and refresh tokens${DPAPI_UNAVAILABLE_REASON ? ` (skipped: ${DPAPI_UNAVAILABLE_REASON})` : ''}`,
    () => {
      const credential = OAUTH_CREDENTIALS[1]!;
      openCredentialStore().save('kimi-profile', credential);
      const unsafeMetadata = {
        'kimi-profile': {
          name: 'Kimi',
          provider: 'kimi',
          authKind: 'oauth',
          accessToken: credential.tokenRecord.accessToken,
          refreshToken: credential.tokenRecord.refreshToken,
          tokenRecord: credential.tokenRecord,
        },
        legacy: { name: 'Custom', provider: 'custom', ...CUSTOM },
      } as unknown as Record<string, AiProviderConfig>;

      saveAiProviders(unsafeMetadata);

      const metadata = readFileSync(getAiProvidersPath(), 'utf8');
      const stored = readFileSync(join(getJoyMediaDir(), 'credentials.json'), 'utf8');
      expect(metadata).toContain('"authKind": "oauth"');
      expect(metadata).not.toContain(credential.tokenRecord.accessToken);
      expect(metadata).not.toContain(credential.tokenRecord.refreshToken);
      // Non-Windows uses the documented owner-only plaintext fallback, not DPAPI encryption.
      if (process.platform === 'win32') {
        expect(stored).not.toContain(credential.tokenRecord.accessToken);
        expect(stored).not.toContain(credential.tokenRecord.refreshToken);
      }
      expect(loadAiProviders()['kimi-profile']).not.toHaveProperty('apiKey');
      expect(loadAiProviders()['kimi-profile']?.authKind).toBe('oauth');
      expect(loadAiProviders().legacy).toMatchObject({ apiKey: CUSTOM.apiKey });
      expect(loadAiProviders().legacy?.authKind).toBeUndefined();
    },
    15_000,
  );
});

describe('provider migration', () => {
  it('moves each plaintext key, keeps its metadata, and keeps legacy profiles disabled', () => {
    writeProviders({
      openrouter: { ...OPENROUTER },
      custom: { ...CUSTOM },
      kilo: { apiKey: 'kilo-legacy' },
    });
    const store = createCredentialStore({ path: storePath, protector: testProtector });

    const outcome = migrateProviderFile({ providersPath, store });

    expect([...outcome.moved].sort()).toEqual(['custom', 'openrouter']);
    expect(outcome.disabled).toEqual(['kilo']);
    expect(outcome.unavailable).toEqual([]);
    expect(store.read('openrouter')).toEqual(OPENROUTER);
    expect(store.read('custom')).toEqual(CUSTOM);
    const remaining = readProviders();
    expect(remaining.openrouter).toEqual({
      baseUrl: OPENROUTER.baseUrl,
      defaultModel: OPENROUTER.defaultModel,
    });
    expect(remaining.custom).not.toHaveProperty('apiKey');
    expect(remaining.kilo).toEqual({ apiKey: 'kilo-legacy' });
    expect(readFileSync(storePath, 'utf8')).not.toContain(OPENROUTER.apiKey);
  });

  it('an interrupted migration keeps the plaintext key, and the next run completes it', () => {
    writeProviders({ openrouter: { ...OPENROUTER } });
    const store = createCredentialStore({ path: storePath, protector: testProtector });

    const interrupted = migrateProviderFile({
      providersPath,
      store,
      beforeRemove: () => {
        throw new Error('simulated crash after the store write');
      },
    });
    expect(interrupted.unavailable).toEqual(['openrouter']);
    expect(store.read('openrouter')).toEqual(OPENROUTER);
    expect(readProviders().openrouter).toHaveProperty('apiKey', OPENROUTER.apiKey);

    const completed = migrateProviderFile({ providersPath, store });
    expect(completed.moved).toEqual(['openrouter']);
    expect(readProviders().openrouter).not.toHaveProperty('apiKey');
    expect(store.read('openrouter')).toEqual(OPENROUTER);
  });

  it('running the migration twice changes nothing the second time', () => {
    writeProviders({ openrouter: { ...OPENROUTER } });
    const store = createCredentialStore({ path: storePath, protector: testProtector });
    migrateProviderFile({ providersPath, store });
    const storeAfterFirst = readFileSync(storePath, 'utf8');
    const providersAfterFirst = readFileSync(providersPath, 'utf8');

    const second = migrateProviderFile({ providersPath, store });

    expect(second).toEqual({ moved: [], disabled: [], unavailable: [] });
    expect(readFileSync(storePath, 'utf8')).toBe(storeAfterFirst);
    expect(readFileSync(providersPath, 'utf8')).toBe(providersAfterFirst);
    expect(store.list()).toEqual(['openrouter']);
  });

  it('a protector failure keeps the plaintext key and reports it unavailable', () => {
    writeProviders({ openrouter: { ...OPENROUTER } });
    const failing: SecretProtector = {
      ...testProtector,
      protect: () => {
        throw new Error('DPAPI is unavailable');
      },
    };
    const store = createCredentialStore({ path: storePath, protector: failing });

    const outcome = migrateProviderFile({ providersPath, store });

    expect(outcome.unavailable).toEqual(['openrouter']);
    expect(outcome.moved).toEqual([]);
    expect(readProviders()).toEqual({ openrouter: { ...OPENROUTER } });
    expect(existsSync(storePath)).toBe(false);
  });

  const nativeDpapiSkipReason =
    process.platform !== 'win32' ? 'Windows DPAPI requires Windows' : DPAPI_UNAVAILABLE_REASON;
  (nativeDpapiSkipReason === undefined ? it : it.skip)(
    `the Windows DPAPI protector round-trips a secret and never writes it in clear${nativeDpapiSkipReason ? ` (skipped: ${nativeDpapiSkipReason})` : ''}`,
    () => {
      const protector = createDpapiProtector();
      const cipher = protector.protect(OPENROUTER.apiKey);

      expect(cipher).not.toContain(OPENROUTER.apiKey);
      expect(protector.unprotect(cipher)).toBe(OPENROUTER.apiKey);
    },
    60_000,
  );
});
