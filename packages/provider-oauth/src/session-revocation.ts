import {
  type ConnectionCredentialManager,
  type LogoutConnectionResult,
  type OAuthClientProviderId,
} from '@joy-media/provider-sdk';
import {
  decodeTokenRecord,
  revokeChatGptRefreshToken,
  type ChatGptTokenRecord,
} from './chatgpt.js';
import { type FetchLike } from './http.js';
import { decodeKimiTokenRecord, type KimiTokenRecord } from './kimi.js';
import { decodeXaiTokenRecord, type XaiTokenRecord } from './xai.js';

export type ProviderOAuthTokenRecord = ChatGptTokenRecord | KimiTokenRecord | XaiTokenRecord;

export function decodeOAuthTokenRecord(
  provider: OAuthClientProviderId,
  rawSecret: string,
): ProviderOAuthTokenRecord | undefined {
  switch (provider) {
    case 'chatgpt':
      return decodeTokenRecord(rawSecret);
    case 'kimi':
      return decodeKimiTokenRecord(rawSecret);
    case 'xai':
      return decodeXaiTokenRecord(rawSecret);
  }
}

export function isOAuthTokenRecordExpired(
  record: ProviderOAuthTokenRecord,
  nowMs = Date.now(),
  marginMs = 0,
): boolean {
  return !Number.isFinite(record.accessExpiresAt) || record.accessExpiresAt - nowMs <= marginMs;
}

/**
 * Revokes an active third-party OAuth session (calling the ChatGPT OIDC
 * revocation endpoint when applicable) and atomically invalidates the local
 * secret handle and persisted session metadata so a newly spawned process
 * cannot reuse the revoked session.
 */
export async function revokeOAuthConnection(input: {
  readonly provider: OAuthClientProviderId;
  readonly connectionId: string;
  readonly credentialManager: ConnectionCredentialManager;
  readonly fetch?: FetchLike;
}): Promise<LogoutConnectionResult> {
  return input.credentialManager.logoutConnection(input.connectionId, {
    revokeRemote: async (rawSecret) => {
      if (input.provider === 'chatgpt' && rawSecret !== null && input.fetch !== undefined) {
        const record = decodeTokenRecord(rawSecret);
        if (record !== undefined) {
          await revokeChatGptRefreshToken({ record, fetch: input.fetch });
        }
      }
    },
  });
}
