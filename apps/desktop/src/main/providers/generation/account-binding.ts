/**
 * PA-A-02: Native OAuth & secret binding to exact provider account generation.
 *
 * Main owns account binding, OAuth sign-in single-flight attempts, and OS-backed
 * secret storage. Fails closed whenever secure storage is unavailable. Renderer,
 * Worker, project documents, queue rows, and logs receive opaque references only;
 * no tokens, upload tickets, signed URLs, raw auth codes, or server arguments
 * can ever cross into public state.
 */

import { createHash } from 'node:crypto';
import type { SignInAttemptContext, SignInAttempts } from '../../oauth/sign-in-attempts.js';
import {
  findForbiddenSecretPaths,
  type GenerationAdapterResult,
  type GenerationConnectionStatus,
  type OpaqueGenerationAccountRef,
} from './adapter-contract.js';

export interface GenerationSecretVault {
  isAvailable(): boolean;
  setSecret(key: string, value: string): Promise<void>;
  getSecret(key: string): Promise<string | undefined>;
  deleteSecret(key: string): Promise<void>;
}

export interface GenerationOAuthTokens {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs?: number;
  readonly scopes?: readonly string[];
}

export interface GenerationAccountIdentityInput {
  readonly ownerProfileId: string;
  readonly providerId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly creditClass: OpaqueGenerationAccountRef['creditClass'];
}

export interface BoundGenerationAccountRecord {
  readonly accountRefId: string;
  readonly ownerProfileId: string;
  readonly providerId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly connectionGeneration: number;
  readonly creditClass: OpaqueGenerationAccountRef['creditClass'];
  readonly vaultKey: string;
  readonly active: boolean;
  readonly requiresReauth: boolean;
}

export interface GenerationInvalidationEvent {
  readonly reason: 'connect' | 'refresh' | 'switch' | 'disconnect';
  readonly ownerProfileId: string;
  readonly providerId: string;
  readonly accountRefId: string;
  readonly previousGeneration: number;
  readonly nextGeneration: number;
}

export interface GenerationAccountBindingStoreOptions {
  readonly vault: GenerationSecretVault;
  readonly signInAttempts?: SignInAttempts;
  readonly now?: () => number;
  readonly onInvalidateGeneration?: (event: GenerationInvalidationEvent) => void;
}

function stableAccountRefId(
  ownerProfileId: string,
  providerId: string,
  issuer: string,
  subject: string,
  workspaceId: string,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([ownerProfileId, providerId, issuer, subject, workspaceId]))
    .digest('hex')
    .slice(0, 24);
  return `genacct_${digest}`;
}

function vaultKeyFor(
  ownerProfileId: string,
  providerId: string,
  accountRefId: string,
  generation: number,
): string {
  return `joy.gen.v1:${ownerProfileId}:${providerId}:${accountRefId}:g${generation}`;
}

/** Project strictly opaque, secret-free account metadata for public/renderer/IPC state. */
export function projectPublicAccountRef(
  record: BoundGenerationAccountRecord,
): OpaqueGenerationAccountRef {
  const projected: OpaqueGenerationAccountRef = {
    accountRefId: record.accountRefId,
    ownerProfileId: record.ownerProfileId,
    providerId: record.providerId,
    issuer: record.issuer,
    subject: record.subject,
    workspaceId: record.workspaceId,
    workspaceLabel: record.workspaceLabel,
    connectionGeneration: record.connectionGeneration,
    creditClass: record.creditClass,
    active: record.active,
  };
  const leaks = findForbiddenSecretPaths(projected);
  if (leaks.length > 0) {
    throw new Error(`Refused to project secret fields: ${leaks.join(', ')}`);
  }
  return projected;
}

/**
 * Main-process account & secret binding registry for personal AI media providers.
 */
export function createGenerationAccountBindingStore(
  options: GenerationAccountBindingStoreOptions,
) {
  const { vault, signInAttempts, onInvalidateGeneration } = options;
  const recordsByRefId = new Map<string, BoundGenerationAccountRecord>();
  const activeRefByOwnerProvider = new Map<string, string>();
  const generationCounterByRefId = new Map<string, number>();
  const inflightRefreshByRefId = new Map<
    string,
    Promise<GenerationAdapterResult<OpaqueGenerationAccountRef>>
  >();

  const ownerProviderKey = (ownerProfileId: string, providerId: string) =>
    `${ownerProfileId}::${providerId}`;

  const failClosedVault = (): GenerationAdapterResult<never> => ({
    status: 'refused',
    code: 'AUTH_REQUIRED',
    message:
      'OS-backed secure storage is unavailable. Personal provider credentials cannot be stored or read safely.',
  });

  const listPublicAccounts = (
    ownerProfileId: string,
    providerId: string,
  ): readonly OpaqueGenerationAccountRef[] =>
    [...recordsByRefId.values()]
      .filter((r) => r.ownerProfileId === ownerProfileId && r.providerId === providerId)
      .map(projectPublicAccountRef);

  const buildPublicStatus = (
    ownerProfileId: string,
    providerId: string,
  ): GenerationConnectionStatus => {
    const accounts = listPublicAccounts(ownerProfileId, providerId);
    const activeId = activeRefByOwnerProvider.get(ownerProviderKey(ownerProfileId, providerId));
    const activeRecord = activeId ? recordsByRefId.get(activeId) : undefined;
    const activeAccount = activeRecord ? projectPublicAccountRef(activeRecord) : undefined;
    const status: GenerationConnectionStatus = {
      providerId,
      connected: activeAccount !== undefined && activeAccount.active && !activeRecord?.requiresReauth,
      ...(activeAccount === undefined ? {} : { activeAccount }),
      accounts,
      requiresReauth: activeRecord?.requiresReauth ?? false,
    };
    const leaks = findForbiddenSecretPaths(status);
    if (leaks.length > 0) {
      throw new Error(`Refused to emit secret fields in status: ${leaks.join(', ')}`);
    }
    return status;
  };

  async function bindConnectedAccount(
    identity: GenerationAccountIdentityInput,
    tokens: GenerationOAuthTokens,
  ): Promise<GenerationAdapterResult<GenerationConnectionStatus>> {
    if (!vault.isAvailable()) return failClosedVault();
    if (!tokens.accessToken || tokens.accessToken.trim().length === 0) {
      return {
        status: 'refused',
        code: 'AUTH_REQUIRED',
        message: 'Provider OAuth exchange returned no access token.',
      };
    }
    const accountRefId = stableAccountRefId(
      identity.ownerProfileId,
      identity.providerId,
      identity.issuer,
      identity.subject,
      identity.workspaceId,
    );
    const previous = recordsByRefId.get(accountRefId);
    const previousGeneration = generationCounterByRefId.get(accountRefId) ?? 0;
    const nextGeneration = previousGeneration + 1;
    const nextVaultKey = vaultKeyFor(
      identity.ownerProfileId,
      identity.providerId,
      accountRefId,
      nextGeneration,
    );

    await vault.setSecret(nextVaultKey, JSON.stringify(tokens));
    if (previous !== undefined && previous.vaultKey !== nextVaultKey) {
      await vault.deleteSecret(previous.vaultKey);
    }

    // Mark sibling accounts for the same owner+provider inactive so exactly one is active.
    for (const [id, existing] of recordsByRefId.entries()) {
      if (
        existing.ownerProfileId === identity.ownerProfileId &&
        existing.providerId === identity.providerId &&
        id !== accountRefId &&
        existing.active
      ) {
        recordsByRefId.set(id, { ...existing, active: false });
      }
    }

    generationCounterByRefId.set(accountRefId, nextGeneration);
    recordsByRefId.set(accountRefId, {
      accountRefId,
      ownerProfileId: identity.ownerProfileId,
      providerId: identity.providerId,
      issuer: identity.issuer,
      subject: identity.subject,
      workspaceId: identity.workspaceId,
      workspaceLabel: identity.workspaceLabel,
      connectionGeneration: nextGeneration,
      creditClass: identity.creditClass,
      vaultKey: nextVaultKey,
      active: true,
      requiresReauth: false,
    });
    activeRefByOwnerProvider.set(
      ownerProviderKey(identity.ownerProfileId, identity.providerId),
      accountRefId,
    );

    onInvalidateGeneration?.({
      reason: 'connect',
      ownerProfileId: identity.ownerProfileId,
      providerId: identity.providerId,
      accountRefId,
      previousGeneration,
      nextGeneration,
    });

    return {
      status: 'succeeded',
      data: buildPublicStatus(identity.ownerProfileId, identity.providerId),
    };
  }

  return {
    /**
     * Execute a main-owned native OAuth connect using the reviewed single-flight
     * `SignInAttempts` registry and persist tokens strictly inside OS vault storage.
     */
    async connectWithOAuth(
      providerId: string,
      runExchange: (
        context: SignInAttemptContext | undefined,
      ) => Promise<{
        readonly identity: GenerationAccountIdentityInput;
        readonly tokens: GenerationOAuthTokens;
      }>,
    ): Promise<GenerationAdapterResult<GenerationConnectionStatus>> {
      if (!vault.isAvailable()) return failClosedVault();
      const execute = async (context: SignInAttemptContext | undefined) => {
        const result = await runExchange(context);
        const bound = await bindConnectedAccount(result.identity, result.tokens);
        if (bound.status === 'succeeded') context?.markCommitted();
        return bound;
      };
      if (signInAttempts !== undefined) {
        return signInAttempts.start(providerId, (context) => execute(context));
      }
      return execute(undefined);
    },

    bindConnectedAccount,

    status(ownerProfileId: string, providerId: string): GenerationAdapterResult<GenerationConnectionStatus> {
      if (!vault.isAvailable()) return failClosedVault();
      return { status: 'succeeded', data: buildPublicStatus(ownerProfileId, providerId) };
    },

    /**
     * Serialize token refresh per exact `(accountRefId, connectionGeneration)`
     * binding, advance connection generation, and rotate vault keys atomically.
     */
    async refreshAccount(
      accountRefId: string,
      expectedGeneration: number,
      performRefresh: (currentTokens: GenerationOAuthTokens) => Promise<GenerationOAuthTokens>,
    ): Promise<GenerationAdapterResult<OpaqueGenerationAccountRef>> {
      if (!vault.isAvailable()) return failClosedVault();
      const existingFlight = inflightRefreshByRefId.get(accountRefId);
      if (existingFlight !== undefined) return existingFlight;

      const task = (async (): Promise<GenerationAdapterResult<OpaqueGenerationAccountRef>> => {
        const record = recordsByRefId.get(accountRefId);
        if (!record) {
          return {
            status: 'refused',
            code: 'ACCOUNT_MISMATCH',
            message: 'The requested provider account binding was not found.',
          };
        }
        if (record.connectionGeneration !== expectedGeneration) {
          return {
            status: 'refused',
            code: 'STALE_CONNECTION_GENERATION',
            message: 'The account binding changed before refresh started.',
          };
        }
        const raw = await vault.getSecret(record.vaultKey);
        if (!raw) {
          recordsByRefId.set(accountRefId, { ...record, requiresReauth: true });
          return {
            status: 'refused',
            code: 'AUTH_REQUIRED',
            message: 'Stored credentials are missing. Reconnect the account.',
          };
        }
        const currentTokens = JSON.parse(raw) as GenerationOAuthTokens;
        const nextTokens = await performRefresh(currentTokens);
        const latest = recordsByRefId.get(accountRefId);
        if (!latest || latest.connectionGeneration !== expectedGeneration) {
          return {
            status: 'refused',
            code: 'STALE_CONNECTION_GENERATION',
            message: 'The account changed while refreshing credentials; discarded stale tokens.',
          };
        }
        const nextGeneration = latest.connectionGeneration + 1;
        const nextVaultKey = vaultKeyFor(
          latest.ownerProfileId,
          latest.providerId,
          accountRefId,
          nextGeneration,
        );
        await vault.setSecret(nextVaultKey, JSON.stringify(nextTokens));
        await vault.deleteSecret(latest.vaultKey);
        generationCounterByRefId.set(accountRefId, nextGeneration);
        const updated: BoundGenerationAccountRecord = {
          ...latest,
          connectionGeneration: nextGeneration,
          vaultKey: nextVaultKey,
          requiresReauth: false,
        };
        recordsByRefId.set(accountRefId, updated);
        onInvalidateGeneration?.({
          reason: 'refresh',
          ownerProfileId: latest.ownerProfileId,
          providerId: latest.providerId,
          accountRefId,
          previousGeneration: expectedGeneration,
          nextGeneration,
        });
        return { status: 'succeeded', data: projectPublicAccountRef(updated) };
      })().finally(() => {
        inflightRefreshByRefId.delete(accountRefId);
      });

      inflightRefreshByRefId.set(accountRefId, task);
      return task;
    },

    /** Switch active account for an owner+provider and invalidate prior cached approvals/tools. */
    selectAccount(
      ownerProfileId: string,
      providerId: string,
      accountRefId: string,
    ): GenerationAdapterResult<GenerationConnectionStatus> {
      if (!vault.isAvailable()) return failClosedVault();
      const target = recordsByRefId.get(accountRefId);
      if (
        !target ||
        target.ownerProfileId !== ownerProfileId ||
        target.providerId !== providerId
      ) {
        return {
          status: 'refused',
          code: 'ACCOUNT_MISMATCH',
          message: 'Account does not belong to this owner profile and provider.',
        };
      }
      const key = ownerProviderKey(ownerProfileId, providerId);
      const priorActiveId = activeRefByOwnerProvider.get(key);
      if (priorActiveId && priorActiveId !== accountRefId) {
        const prior = recordsByRefId.get(priorActiveId);
        if (prior) {
          const priorNextGen =
            (generationCounterByRefId.get(priorActiveId) ?? prior.connectionGeneration) + 1;
          generationCounterByRefId.set(priorActiveId, priorNextGen);
          recordsByRefId.set(priorActiveId, {
            ...prior,
            active: false,
            connectionGeneration: priorNextGen,
          });
          onInvalidateGeneration?.({
            reason: 'switch',
            ownerProfileId,
            providerId,
            accountRefId: priorActiveId,
            previousGeneration: prior.connectionGeneration,
            nextGeneration: priorNextGen,
          });
        }
      }
      const nextGen = (generationCounterByRefId.get(accountRefId) ?? target.connectionGeneration) + 1;
      generationCounterByRefId.set(accountRefId, nextGen);
      recordsByRefId.set(accountRefId, { ...target, active: true, connectionGeneration: nextGen });
      activeRefByOwnerProvider.set(key, accountRefId);
      return { status: 'succeeded', data: buildPublicStatus(ownerProfileId, providerId) };
    },

    /** Disconnect an exact account generation, clear OS vault secrets, and notify invalidation. */
    async disconnectAccount(
      accountRefId: string,
      expectedGeneration: number,
      revokeRemotely?: (tokens: GenerationOAuthTokens) => Promise<boolean>,
    ): Promise<GenerationAdapterResult<{ readonly revokedRemotely: boolean }>> {
      if (!vault.isAvailable()) return failClosedVault();
      const record = recordsByRefId.get(accountRefId);
      if (!record) {
        return {
          status: 'refused',
          code: 'ACCOUNT_MISMATCH',
          message: 'Account binding was not found.',
        };
      }
      if (record.connectionGeneration !== expectedGeneration) {
        return {
          status: 'refused',
          code: 'STALE_CONNECTION_GENERATION',
          message: 'Account binding changed before disconnect.',
        };
      }
      let revokedRemotely = false;
      const raw = await vault.getSecret(record.vaultKey);
      if (raw && revokeRemotely) {
        try {
          revokedRemotely = await revokeRemotely(JSON.parse(raw) as GenerationOAuthTokens);
        } catch {
          revokedRemotely = false;
        }
      }
      await vault.deleteSecret(record.vaultKey);
      recordsByRefId.delete(accountRefId);
      const key = ownerProviderKey(record.ownerProfileId, record.providerId);
      if (activeRefByOwnerProvider.get(key) === accountRefId) {
        activeRefByOwnerProvider.delete(key);
      }
      const nextGen = expectedGeneration + 1;
      generationCounterByRefId.set(accountRefId, nextGen);
      onInvalidateGeneration?.({
        reason: 'disconnect',
        ownerProfileId: record.ownerProfileId,
        providerId: record.providerId,
        accountRefId,
        previousGeneration: expectedGeneration,
        nextGeneration: nextGen,
      });
      return { status: 'succeeded', data: { revokedRemotely } };
    },

    /**
     * Main-only internal credential reader for authorized network calls.
     * Requires exact `(accountRefId, connectionGeneration)` match and fails
     * closed if secure storage is unavailable or generation drifted.
     */
    async readSecretForMainNetworkCall(
      accountRefId: string,
      expectedGeneration: number,
    ): Promise<GenerationAdapterResult<GenerationOAuthTokens>> {
      if (!vault.isAvailable()) return failClosedVault();
      const record = recordsByRefId.get(accountRefId);
      if (!record) {
        return {
          status: 'refused',
          code: 'ACCOUNT_MISMATCH',
          message: 'No bound account exists for this job.',
        };
      }
      if (record.connectionGeneration !== expectedGeneration) {
        return {
          status: 'refused',
          code: 'STALE_CONNECTION_GENERATION',
          message: 'Job account generation is stale; reconnect the original account to resume.',
        };
      }
      const raw = await vault.getSecret(record.vaultKey);
      if (!raw) {
        return {
          status: 'refused',
          code: 'AUTH_REQUIRED',
          message: 'Stored credentials are no longer present in OS secure storage.',
        };
      }
      return { status: 'succeeded', data: JSON.parse(raw) as GenerationOAuthTokens };
    },
  };
}
