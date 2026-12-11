import { describe, expect, it, vi } from 'vitest';
import {
  createConnectionCredentialManager,
  createMemoryCredentialStateStore,
  createMemorySecretStore,
} from '@joy-media/provider-sdk';
import { CHATGPT_ISSUER, encodeTokenRecord, type ChatGptTokenRecord } from './chatgpt.js';
import {
  decodeOAuthTokenRecord,
  isOAuthTokenRecordExpired,
  revokeOAuthConnection,
} from './session-revocation.js';

describe('OAuth session revocation & expiry (AI-01-T2)', () => {
  it('decodes, checks expiry, and revokes ChatGPT OAuth sessions cleanly across process reloads', async () => {
    const secretStore = createMemorySecretStore();
    const stateStore = createMemoryCredentialStateStore();
    const now = 10_000;
    const manager = createConnectionCredentialManager({
      secretStore,
      stateStore,
      now: () => now,
    });

    const record: ChatGptTokenRecord = {
      version: 1,
      clientId: 'client-123',
      accountId: 'sub-user-1',
      accessToken: 'at-chatgpt-secret',
      refreshToken: 'rt-chatgpt-secret',
      accessExpiresAt: now + 30_000,
    };

    const raw = encodeTokenRecord(record);
    expect(decodeOAuthTokenRecord('chatgpt', raw)).toEqual(record);
    expect(isOAuthTokenRecordExpired(record, now)).toBe(false);
    expect(isOAuthTokenRecordExpired(record, now + 30_000)).toBe(true);

    await manager.registerCredential({
      connectionId: 'chatgpt-main',
      providerId: 'chatgpt',
      kind: 'oauth',
      secretValue: raw,
      expiresAtMs: record.accessExpiresAt,
    });

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/.well-known/openid-configuration')) {
        return new Response(
          JSON.stringify({
            issuer: CHATGPT_ISSUER,
            revocation_endpoint: `${CHATGPT_ISSUER}/oauth/revoke`,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    const result = await revokeOAuthConnection({
      provider: 'chatgpt',
      connectionId: 'chatgpt-main',
      credentialManager: manager,
      fetch: fetchMock,
    });

    expect(result.loggedOut).toBe(true);
    expect(result.remoteRevoked).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Newly constructed manager on same stateStore & secretStore cannot reuse the session
    const reloadedManager = createConnectionCredentialManager({
      secretStore,
      stateStore,
      now: () => now,
    });
    expect(await reloadedManager.acquireCredential('chatgpt-main')).toMatchObject({
      ok: false,
      code: 'SESSION_REVOKED',
    });
  });
});
