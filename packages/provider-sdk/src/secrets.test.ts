import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  REDACTED_SECRET_MARKER,
  createConnectionCredentialManager,
  createEncryptedSecretStore,
  createMemoryCredentialStateStore,
  createMemorySecretStore,
  createNodeAes256GcmKeychainBackend,
  createNodeAes256GcmSecretStore,
  createSecretHandle,
  createStorageCredentialStateStore,
  deleteConnectionCredentials,
  findLeakedCredentials,
  logoutConnection,
  redactDiagnosticText,
  redactDiagnostics,
  scrubProcessArgs,
  type KeychainBackend,
} from './secrets.js';

describe('createMemorySecretStore', () => {
  it('stores and retrieves secrets', async () => {
    const store = createMemorySecretStore();
    await store.set('handle-1', 'secret-value-1');
    const value = await store.get('handle-1');
    expect(value).toBe('secret-value-1');
  });

  it('returns null for non-existent secrets', async () => {
    const store = createMemorySecretStore();
    const value = await store.get('non-existent');
    expect(value).toBeNull();
  });

  it('deletes secrets', async () => {
    const store = createMemorySecretStore();
    await store.set('handle-1', 'secret-value-1');
    await store.delete('handle-1');
    const value = await store.get('handle-1');
    expect(value).toBeNull();
  });

  it('overwrites existing secrets', async () => {
    const store = createMemorySecretStore();
    await store.set('handle-1', 'old-value');
    await store.set('handle-1', 'new-value');
    const value = await store.get('handle-1');
    expect(value).toBe('new-value');
  });

  it('redacts secrets from log lines', async () => {
    const store = createMemorySecretStore();
    await store.set('handle-1', 'my-api-key');
    await store.set('handle-2', 'another-secret');

    const logLine = 'Error: Failed to authenticate with key my-api-key and token another-secret';
    const redacted = store.redact(logLine, 'any-provider');

    expect(redacted).not.toContain('my-api-key');
    expect(redacted).not.toContain('another-secret');
    expect(redacted).toContain('***REDACTED***');
  });

  it('does not redact empty strings', async () => {
    const store = createMemorySecretStore();
    await store.set('handle-1', '');

    const logLine = 'Log with no secrets';
    const redacted = store.redact(logLine, 'any-provider');

    expect(redacted).toBe(logLine);
  });

  it('handles multiple occurrences of the same secret', async () => {
    const store = createMemorySecretStore();
    await store.set('handle-1', 'secret');

    const logLine = 'First secret and second secret appear here';
    const redacted = store.redact(logLine, 'any-provider');

    expect(redacted).toBe('First ***REDACTED*** and second ***REDACTED*** appear here');
  });

  it('redacts longer keys before their prefixes regardless of insertion order', async () => {
    for (const values of [
      ['test-key', 'test-key-private'],
      ['test-key-private', 'test-key'],
    ]) {
      const store = createMemorySecretStore();
      await store.set('one', values[0]!);
      await store.set('two', values[1]!);
      expect(store.redact('test-key-private test-key', 'provider')).toBe(
        '***REDACTED*** ***REDACTED***',
      );
    }
  });

  it('redacts all secrets regardless of providerId', async () => {
    const store = createMemorySecretStore();
    await store.set('handle-1', 'secret1');
    await store.set('handle-2', 'secret2');

    const logLine = 'Contains secret1 and secret2';
    const redacted = store.redact(logLine, 'specific-provider');

    expect(redacted).not.toContain('secret1');
    expect(redacted).not.toContain('secret2');
  });
});

describe('AI-01-T2 encrypted secret store, diagnostic scrubbing, and revocation (OF-146)', () => {
  function fakeKeychain(available = true): {
    readonly backend: KeychainBackend;
    readonly ciphertexts: Map<string, string>;
  } {
    const ciphertexts = new Map<string, string>();
    return {
      ciphertexts,
      backend: {
        backendName: 'mock-os-keychain',
        isAvailable: () => available,
        protect: (plain) => `enc:${Buffer.from(plain, 'utf8').toString('base64')}`,
        unprotect: (cipher) => Buffer.from(cipher.slice(4), 'base64').toString('utf8'),
        writeCiphertext: (id, cipher) => {
          ciphertexts.set(id, cipher);
        },
        readCiphertext: (id) => ciphertexts.get(id) ?? null,
        deleteCiphertext: (id) => {
          ciphertexts.delete(id);
        },
      },
    };
  }

  it('encrypts secrets via KeychainBackend and fails closed when OS keychain is unavailable', async () => {
    const unavailable = fakeKeychain(false);
    const closedStore = createEncryptedSecretStore(unavailable.backend);
    await expect(closedStore.set('h-1', 'sk-test-secret-123456')).rejects.toThrow(
      /unavailable; refusing plaintext/,
    );
    expect(unavailable.ciphertexts.size).toBe(0);

    const keychain = fakeKeychain(true);
    const store = createEncryptedSecretStore(keychain.backend);
    const handle = createSecretHandle('openai', 'apiKey', 'sec-openai-main');
    await store.set(handle.handleId, 'sk-live-secret-abcdef123456');

    expect(keychain.ciphertexts.get(handle.handleId)?.startsWith('enc:')).toBe(true);
    expect(keychain.ciphertexts.get(handle.handleId)).not.toContain('sk-live-secret');
    expect(await store.get(handle.handleId)).toBe('sk-live-secret-abcdef123456');

    await store.delete(handle.handleId);
    expect(store.isRevoked(handle.handleId)).toBe(true);
    expect(await store.get(handle.handleId)).toBeNull();
    // Pre-deletion logs remain redacted even after deletion
    expect(store.redact('auth sk-live-secret-abcdef123456 failed', 'openai')).toBe(
      `auth ${REDACTED_SECRET_MARKER} failed`,
    );
  });

  it('scrubs logs, nested JSON/Error diagnostics, URLs, query params, and subprocess CLI args', async () => {
    const store = createMemorySecretStore();
    await store.set('k1', 'my-custom-bearer-val');

    const rawText =
      'POST https://user:pass@api.example.com/v1?api_key=querySecret99 Authorization: Bearer tokenXYZ999 sk-proj-abcd12345678 my-custom-bearer-val';
    const scrubbedText = redactDiagnosticText(rawText, [], store);
    expect(scrubbedText).not.toContain('user:pass');
    expect(scrubbedText).not.toContain('querySecret99');
    expect(scrubbedText).not.toContain('tokenXYZ999');
    expect(scrubbedText).not.toContain('sk-proj-abcd12345678');
    expect(scrubbedText).not.toContain('my-custom-bearer-val');
    expect(findLeakedCredentials({ message: scrubbedText }, store)).toEqual([]);

    const dirtyErr = Object.assign(new Error('Failed with apiKey="topsecretvalue123"'), {
      headers: { authorization: 'Bearer abcdef12345678' },
      refreshToken: 'rt-super-secret-value',
    });
    const cleanDiag = redactDiagnostics(dirtyErr, store);
    expect(JSON.stringify(cleanDiag)).not.toContain('topsecretvalue123');
    expect(JSON.stringify(cleanDiag)).not.toContain('abcdef12345678');
    expect(JSON.stringify(cleanDiag)).not.toContain('rt-super-secret-value');
    expect(findLeakedCredentials(cleanDiag, store)).toEqual([]);

    const args = scrubProcessArgs(
      [
        'node',
        'cli.js',
        '--api-key',
        'inline-secret-1',
        '--token=inline-secret-2',
        '--authorization=Bearer inline-secret-3',
        '--project',
        'p1',
      ],
      store,
    );
    expect(args).toEqual([
      'node',
      'cli.js',
      '--api-key',
      REDACTED_SECRET_MARKER,
      `--token=${REDACTED_SECRET_MARKER}`,
      `--authorization=${REDACTED_SECRET_MARKER}`,
      '--project',
      'p1',
    ]);
    expect(findLeakedCredentials({ args }, store)).toEqual([]);

    // Unredacted credential payload is caught by findLeakedCredentials
    expect(
      findLeakedCredentials({ project: { notes: 'Bearer leakedToken12345' } }, store).length,
    ).toBeGreaterThan(0);
  });

  it('revokes session on logout and deletes credentials so a newly spawned manager/process cannot reuse them', async () => {
    const rawStorage = new Map<string, string>();
    const storage = {
      getItem: (k: string) => rawStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        rawStorage.set(k, v);
      },
    };

    const keychain = fakeKeychain(true);
    const secretStoreProcess1 = createEncryptedSecretStore(keychain.backend);
    const stateStoreProcess1 = createStorageCredentialStateStore(storage);
    let now = 1_000_000;
    const manager1 = createConnectionCredentialManager({
      secretStore: secretStoreProcess1,
      stateStore: stateStoreProcess1,
      now: () => now,
    });

    await manager1.registerCredential({
      connectionId: 'conn-oauth-xai',
      providerId: 'xai',
      kind: 'oauth',
      secretValue: 'oauth-access-token-secret',
      expiresAtMs: now + 60_000,
    });
    await manager1.registerCredential({
      connectionId: 'conn-byok-openai',
      providerId: 'openai',
      kind: 'api-key',
      secretValue: 'sk-proj-openaikey123456',
    });

    // Persisted state store must hold zero raw secrets
    expect(
      findLeakedCredentials(JSON.parse(rawStorage.get('joy-media.connection-credentials.v1')!)),
    ).toEqual([]);

    const active = await manager1.acquireCredential('conn-oauth-xai');
    expect(active.ok).toBe(true);

    let remoteRevokedCalled = false;
    const logoutRes = await logoutConnection(manager1, 'conn-oauth-xai', {
      revokeRemote: async (secret) => {
        expect(secret).toBe('oauth-access-token-secret');
        remoteRevokedCalled = true;
      },
    });
    expect(logoutRes.loggedOut).toBe(true);
    expect(logoutRes.remoteRevoked).toBe(true);
    expect(remoteRevokedCalled).toBe(true);

    // Same process cannot reuse logged-out session
    const postLogout = await manager1.acquireCredential('conn-oauth-xai');
    expect(postLogout).toMatchObject({ ok: false, code: 'SESSION_REVOKED' });

    // Simulate brand-new spawned process reading same keychain backend + persisted state store
    const secretStoreProcess2 = createEncryptedSecretStore(keychain.backend);
    const stateStoreProcess2 = createStorageCredentialStateStore(storage);
    const manager2 = createConnectionCredentialManager({
      secretStore: secretStoreProcess2,
      stateStore: stateStoreProcess2,
      now: () => now,
    });
    expect(await manager2.acquireCredential('conn-oauth-xai')).toMatchObject({
      ok: false,
      code: 'SESSION_REVOKED',
    });

    // Delete BYOK credentials and confirm newly spawned process also sees deleted
    const delRes = await deleteConnectionCredentials(manager1, 'conn-byok-openai');
    expect(delRes.deleted).toBe(true);
    expect(await manager2.acquireCredential('conn-byok-openai')).toMatchObject({
      ok: false,
      code: 'CREDENTIAL_DELETED',
    });

    // Expired token is also refused on expiry
    const memState = createMemoryCredentialStateStore();
    const manager3 = createConnectionCredentialManager({
      secretStore: secretStoreProcess2,
      stateStore: memState,
      now: () => now,
    });
    await manager3.registerCredential({
      connectionId: 'conn-expiring',
      providerId: 'chatgpt',
      kind: 'oauth',
      secretValue: 'oauth-short-lived-token',
      expiresAtMs: now + 500,
    });
    now += 1_000;
    expect(await manager3.acquireCredential('conn-expiring')).toMatchObject({
      ok: false,
      code: 'TOKEN_EXPIRED',
    });
  });

  it('enforces fail-closed Node AES-256-GCM encryption, get/delete availability checks, tombstone preservation, and extended redaction (AI-01 R2 Defect 4)', async () => {
    // 1. Encrypted store get() and delete() fail closed when backend becomes unavailable
    let available = true;
    const toggleBackend = fakeKeychain(true);
    const dynamicBackend: KeychainBackend = {
      ...toggleBackend.backend,
      isAvailable: () => available,
    };
    const enc = createEncryptedSecretStore(dynamicBackend);
    await enc.set('h-dyn', 'sk-proj-toggle-secret-123456');
    available = false;
    await expect(enc.get('h-dyn')).rejects.toThrow(/unavailable; refusing/i);
    await expect(enc.delete('h-dyn')).rejects.toThrow(/unavailable; refusing/i);

    // 2. Real Node AES-256-GCM secret store encrypts with 96-bit IV + 128-bit authTag & fails closed on tamper/bad key
    const rawVault = new Map<string, string>();
    const vaultStorage = {
      getItem: (k: string) => rawVault.get(k) ?? null,
      setItem: (k: string, v: string) => {
        rawVault.set(k, v);
      },
    };
    let activeKey: Uint8Array | null = randomBytes(32);
    const aesBackend = createNodeAes256GcmKeychainBackend({
      masterKey: () => activeKey,
      storage: vaultStorage,
    });
    const aesStore = createNodeAes256GcmSecretStore({
      masterKey: () => activeKey,
      storage: vaultStorage,
    });
    await aesStore.set('sec_openai_aes', 'sk-proj-aesgcm-9999999999');
    const rawCipher = JSON.parse(rawVault.get('joy-media.aes256gcm-secrets.v1')!)[
      'sec_openai_aes'
    ] as string;
    expect(rawCipher.startsWith('aes256gcm:v1:')).toBe(true);
    expect(rawCipher).not.toContain('sk-proj-aesgcm');
    expect(await aesStore.get('sec_openai_aes')).toBe('sk-proj-aesgcm-9999999999');

    // Tamper ciphertext -> fail closed on authTag check
    const parts = rawCipher.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3]}:${parts[4]!.slice(0, -4)}AAAA`;
    expect(() => aesBackend.unprotect(tampered)).toThrow();

    // Unavailable key -> fail closed on get and delete
    activeKey = null;
    await expect(aesStore.get('sec_openai_aes')).rejects.toThrow(/unavailable/i);
    await expect(aesStore.delete('sec_openai_aes')).rejects.toThrow(/unavailable/i);

    // 3. Corrupted credential state storage refuses destructive tombstone reset and invalid expiresAtMs
    const stateMap = new Map<string, string>();
    const corruptedStateStorage = {
      getItem: (k: string) => stateMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        stateMap.set(k, v);
      },
    };
    stateMap.set('joy-media.connection-credentials.v1', '{broken-tombstone-json');
    const credStateStore = createStorageCredentialStateStore(corruptedStateStorage);
    expect(() => credStateStore.readAll()).toThrow(/corrupted/i);
    expect(() =>
      credStateStore.writeAll([
        {
          connectionId: 'c1',
          providerId: 'openai',
          handleId: 'sec_openai_c1',
          kind: 'api-key',
          status: 'active',
          sessionEpoch: 1,
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
      ]),
    ).toThrow();
    expect(stateMap.get('joy-media.connection-credentials.v1')).toBe('{broken-tombstone-json');

    // Invalid NaN/Infinity expiresAtMs serialized as null fails schema check
    stateMap.set(
      'joy-media.connection-credentials.v1',
      JSON.stringify([
        {
          connectionId: 'c1',
          providerId: 'openai',
          handleId: 'sec_openai_c1',
          kind: 'oauth',
          status: 'active',
          sessionEpoch: 1,
          expiresAtMs: null,
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
      ]),
    );
    expect(() => credStateStore.readAll()).toThrow(/corrupted/i);

    // 4. Unified longest-first variants (preventing prefix splitting), explicit-handle-only exemption, and extended headers/schemes/keys
    const memStore = createMemorySecretStore();
    await memStore.set('short', 'sk-prefix-abc');
    const longPlusEncoded = 'sk-prefix-abc/def+ghi=jkl';
    const textWithVariants = `raw=${longPlusEncoded} enc=${encodeURIComponent(longPlusEncoded)} json="${longPlusEncoded.replace('+', '\\u002b')}" Basic dXNlcjpzZWNyZXQ= Token tok_abc12345 ApiKey ak_test_999`;
    const scrubbed = redactDiagnosticText(textWithVariants, [longPlusEncoded], memStore);
    expect(scrubbed).not.toContain('def');
    expect(scrubbed).not.toContain(encodeURIComponent(longPlusEncoded));
    expect(scrubbed).not.toContain('dXNlcjpzZWNyZXQ=');
    expect(scrubbed).not.toContain('tok_abc12345');
    expect(scrubbed).not.toContain('ak_test_999');

    // Blanket `sec-` bypass on sensitive keys is gone; only explicit handleId/secretHandle stay visible
    const payload = redactDiagnostics(
      {
        handleId: 'sec_openai_main',
        secretHandle: 'sec-kimi-sub1',
        apiKey: 'sec-actually-a-leaked-token',
        'x-api-key': 'secret-header-value',
        'x-auth-token': 'auth-token-val',
        'proxy-authorization': 'Basic cHJveHk6c2VjcmV0',
        'private-key': '-----BEGIN KEY-----',
        cookie: 'session=abc123',
      },
      memStore,
    );
    expect(payload.handleId).toBe('sec_openai_main');
    expect(payload.secretHandle).toBe('sec-kimi-sub1');
    expect(payload.apiKey).toBe(REDACTED_SECRET_MARKER);
    expect(payload['x-api-key']).toBe(REDACTED_SECRET_MARKER);
    expect(payload['x-auth-token']).toBe(REDACTED_SECRET_MARKER);
    expect(payload['proxy-authorization']).toBe(REDACTED_SECRET_MARKER);
    expect(payload['private-key']).toBe(REDACTED_SECRET_MARKER);
    expect(payload.cookie).toBe(REDACTED_SECRET_MARKER);
    expect(findLeakedCredentials(payload, memStore)).toEqual([]);
    expect(
      findLeakedCredentials({ apiKey: 'sec-unredacted-bypass-attempt' }).length,
    ).toBeGreaterThan(0);

    // `-H` / `--header` and quoted KV args scrubbing
    const scrubbedArgs = scrubProcessArgs([
      'curl',
      '-H',
      'Authorization: Bearer my-secret-header',
      '--header=X-Api-Key: hidden-key',
      '--header=Content-Type: application/json',
      `--note=${redactDiagnosticText('api-key="quoted spaced secret"', [])}`,
    ]);
    expect(scrubbedArgs).toEqual([
      'curl',
      '-H',
      `Authorization: ${REDACTED_SECRET_MARKER}`,
      `--header=X-Api-Key: ${REDACTED_SECRET_MARKER}`,
      '--header=Content-Type: application/json',
      `--note=api-key="${REDACTED_SECRET_MARKER}"`,
    ]);
  });
});
