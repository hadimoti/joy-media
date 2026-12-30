import { describe, expect, it } from 'vitest';
import { REDACTED_SECRET_MARKER } from '@joy-media/provider-sdk';
import {
  createElectronSecretStore,
  diagnoseSafeStorage,
  getElectronSecretRevocation,
  scrubElectronProcessArgs,
} from './electron-secret-store.js';
import type { SafeStorageLike } from './electron-secret-store.js';
import { LocalDatabase } from '../../store/local-database.js';

/** A fake `safeStorage`: real base64-wraps the value with a fixed prefix so encryption is
 * observably happening (tests can assert the DB never sees plaintext) without depending on a
 * real OS keychain. */
function fakeSafeStorage(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptString: (encrypted) => encrypted.toString('utf8').replace(/^enc:/, ''),
  };
}

function setup(available = true) {
  const database = new LocalDatabase({ filePath: ':memory:' });
  const store = createElectronSecretStore(database, fakeSafeStorage(available));
  return { database, store };
}

describe('createElectronSecretStore', () => {
  it('stores and retrieves secrets', async () => {
    const { store } = setup();
    await store.set('handle-1', 'sk-my-real-key');
    expect(await store.get('handle-1')).toBe('sk-my-real-key');
  });

  it('never persists the plaintext value — only ciphertext reaches the database', async () => {
    const { database, store } = setup();
    await store.set('handle-1', 'sk-my-real-key');
    const stored = database.getSecretCiphertext('handle-1');
    expect(stored).toBeDefined();
    expect(stored).not.toContain('sk-my-real-key');
  });

  it('returns null for a non-existent secret', async () => {
    const { store } = setup();
    expect(await store.get('missing')).toBeNull();
  });

  it('deletes a secret', async () => {
    const { store } = setup();
    await store.set('handle-1', 'sk-my-real-key');
    await store.delete('handle-1');
    expect(await store.get('handle-1')).toBeNull();
  });

  it('overwrites an existing secret (key rotation)', async () => {
    const { store } = setup();
    await store.set('handle-1', 'old-key');
    await store.set('handle-1', 'new-key');
    expect(await store.get('handle-1')).toBe('new-key');
  });

  it('refuses to store a secret when OS-level encryption is unavailable', async () => {
    const { store } = setup(false);
    await expect(store.set('handle-1', 'sk-my-real-key')).rejects.toThrow(/encryption/i);
  });

  it('redacts a value it has set from a log line', async () => {
    const { store } = setup();
    await store.set('handle-1', 'sk-my-real-key');
    expect(store.redact('token was sk-my-real-key in the request', 'any')).toBe(
      'token was ***REDACTED*** in the request',
    );
  });

  it('redacts longer rotated keys before their prefixes, including after deletion', async () => {
    const { store } = setup();
    await store.set('handle-1', 'synthetic-key');
    await store.set('handle-1', 'synthetic-key-private');
    await store.delete('handle-1');
    expect(store.redact('synthetic-key-private synthetic-key', 'provider')).toBe(
      '***REDACTED*** ***REDACTED***',
    );
  });

  it('redacts a value it has read (get) even without a set in this instance', async () => {
    const database = new LocalDatabase({ filePath: ':memory:' });
    const safeStorage = fakeSafeStorage();
    database.setSecretCiphertext('handle-1', Buffer.from('enc:sk-preexisting').toString('base64'));
    const store = createElectronSecretStore(database, safeStorage);
    await store.get('handle-1');
    expect(store.redact('leaked sk-preexisting here', 'any')).toBe('leaked ***REDACTED*** here');
  });

  it('keeps redacting a value after it has been deleted (a log line written before deletion)', async () => {
    const { store } = setup();
    await store.set('handle-1', 'sk-my-real-key');
    await store.delete('handle-1');
    expect(store.redact('token was sk-my-real-key', 'any')).toBe('token was ***REDACTED***');
  });

  it('does not redact an empty string', async () => {
    const { store } = setup();
    await store.set('handle-1', '');
    expect(store.redact('nothing to see here', 'any')).toBe('nothing to see here');
  });

  it('persists SESSION_REVOKED and CREDENTIAL_DELETED tombstones, scrubs CLI args, and blocks post-revocation reuse across store reloads (AI-01 R2 Defect 2)', async () => {
    const database = new LocalDatabase({ filePath: ':memory:' });
    const safe = fakeSafeStorage(true);
    const store1 = createElectronSecretStore(database, safe);

    await store1.set('oauth-handle-xai', 'xai-oauth-token-1234567890');
    await store1.revokeSession('oauth-handle-xai', '2026-12-10T01:00:00.000Z');
    expect(getElectronSecretRevocation(database, 'oauth-handle-xai')).toBe('SESSION_REVOKED');

    // A newly instantiated ElectronSecretStore sharing the database cannot reuse the revoked session
    const store2 = createElectronSecretStore(database, safe);
    expect(await store2.get('oauth-handle-xai')).toBeNull();
    expect(await store2.acquireOrReason('oauth-handle-xai')).toMatchObject({
      ok: false,
      code: 'SESSION_REVOKED',
    });

    // Deleting a BYOK handle records CREDENTIAL_DELETED tombstone across store instances
    await store1.set('byok-handle-openai', 'sk-proj-openai-live-987654321');
    await store1.delete('byok-handle-openai');
    expect(await store2.acquireOrReason('byok-handle-openai')).toMatchObject({
      ok: false,
      code: 'CREDENTIAL_DELETED',
    });

    // Subprocess CLI args scrubbing via scrubElectronProcessArgs leaves zero raw secrets
    const scrubbed = scrubElectronProcessArgs(
      [
        'worker',
        '-H',
        'Authorization: Bearer xai-oauth-token-1234567890',
        '--api-key=sk-proj-openai-live-987654321',
      ],
      store1,
    );
    expect(scrubbed).toEqual([
      'worker',
      '-H',
      `Authorization: ${REDACTED_SECRET_MARKER}`,
      `--api-key=${REDACTED_SECRET_MARKER}`,
    ]);
  });

  it('diagnoses win32, darwin, and linux safeStorage backends consistently', () => {
    const noProbe = fakeSafeStorage(true);
    expect(diagnoseSafeStorage(noProbe, 'win32')).toEqual({
      platform: 'win32',
      available: true,
      strong: true,
    });
    expect(diagnoseSafeStorage(noProbe, 'darwin')).toEqual({
      platform: 'darwin',
      available: true,
      strong: true,
    });

    for (const backend of ['kwallet6', 'gnome_libsecret']) {
      const storage: SafeStorageLike = {
        ...fakeSafeStorage(true),
        getSelectedStorageBackend: () => backend,
      };
      expect(diagnoseSafeStorage(storage, 'linux')).toEqual({
        platform: 'linux',
        available: true,
        backend,
        strong: true,
      });
    }

    for (const backend of ['basic_text', 'unknown', '   ']) {
      const storage: SafeStorageLike = {
        ...fakeSafeStorage(true),
        getSelectedStorageBackend: () => backend,
      };
      const diag = diagnoseSafeStorage(storage, 'linux');
      expect(diag).toMatchObject({
        platform: 'linux',
        available: true,
        backend: backend.trim(),
        strong: false,
        reason: 'WEAK_BACKEND',
      });
      expect(diag.remediation).toMatch(/libsecret/i);
      expect(diag.remediation).toMatch(/gnome-keyring/i);
      expect(diag.remediation).toMatch(/kwallet6/i);
      expect(diag.remediation).toMatch(/--password-store/);
    }

    const throwingProbe: SafeStorageLike = {
      ...fakeSafeStorage(true),
      getSelectedStorageBackend: () => {
        throw new Error('dbus error');
      },
    };
    expect(diagnoseSafeStorage(throwingProbe, 'linux')).toMatchObject({
      platform: 'linux',
      available: true,
      backend: 'unknown',
      strong: false,
      reason: 'WEAK_BACKEND',
    });

    const unavailableLinux = diagnoseSafeStorage(fakeSafeStorage(false), 'linux');
    expect(unavailableLinux).toMatchObject({
      platform: 'linux',
      available: false,
      strong: false,
      reason: 'ENCRYPTION_UNAVAILABLE',
    });
    expect(unavailableLinux.remediation).toMatch(/--password-store/);
  });

  it('fails closed on Linux basic_text for set/get with remediation and accepts kwallet6/gnome_libsecret', async () => {
    const database = new LocalDatabase({ filePath: ':memory:' });
    const seen: string[] = [];
    const basicTextStorage: SafeStorageLike = {
      ...fakeSafeStorage(true),
      getSelectedStorageBackend: () => 'basic_text',
    };
    const weakStore = createElectronSecretStore(database, basicTextStorage, {
      platform: 'linux',
      onDiagnostic: (diag) =>
        seen.push(`${diag.platform}:${diag.backend ?? 'none'}:${diag.strong}`),
    });

    expect(weakStore.getBackendDiagnostic?.()).toMatchObject({
      platform: 'linux',
      backend: 'basic_text',
      strong: false,
      reason: 'WEAK_BACKEND',
    });
    await expect(weakStore.set('handle-linux', 'sk-secret')).rejects.toThrow(
      /basic_text.*libsecret.*gnome-keyring.*kwallet6.*--password-store/i,
    );

    // Pre-existing ciphertext must also refuse to read when backend degrades to basic_text.
    database.setSecretCiphertext('handle-linux', Buffer.from('enc:sk-secret').toString('base64'));
    await expect(weakStore.get('handle-linux')).rejects.toThrow(
      /basic_text.*libsecret.*gnome-keyring.*kwallet6.*--password-store/i,
    );
    expect(seen).toEqual([
      'linux:basic_text:false',
      'linux:basic_text:false',
      'linux:basic_text:false',
    ]);

    for (const backend of ['kwallet6', 'gnome_libsecret']) {
      const strongStorage: SafeStorageLike = {
        ...fakeSafeStorage(true),
        getSelectedStorageBackend: () => backend,
      };
      const strongStore = createElectronSecretStore(database, strongStorage, {
        platform: 'linux',
      });
      await strongStore.set(`handle-${backend}`, `val-${backend}`);
      expect(await strongStore.get(`handle-${backend}`)).toBe(`val-${backend}`);
    }
  });
});
