import { redactDiagnosticText, scrubProcessArgs, type SecretStore } from '@joy-media/provider-sdk';
import type { LocalDatabase } from '../../store/local-database.js';

/**
 * The subset of Electron's `safeStorage` this module depends on. `safeStorage` wraps the OS's
 * own credential protection — DPAPI on Windows, Keychain on macOS, libsecret/KWallet on Linux —
 * which is exactly the "Windows-protected storage (DPAPI/Keychain equivalent)" the locked owner
 * decision requires for provider API keys. Kept as an injected interface (not a direct
 * `import { safeStorage } from 'electron'`) so this module is unit-testable without a real
 * Electron runtime, same pattern as every other `apps/desktop/src/main/*` module.
 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  /** Optional Electron Linux backend probe used to reject plaintext `basic_text` fallback. */
  getSelectedStorageBackend?: () => string;
}

export type SafeStorageWeakReason = 'ENCRYPTION_UNAVAILABLE' | 'WEAK_BACKEND';

export interface SafeStorageBackendDiagnostic {
  readonly platform: NodeJS.Platform;
  readonly available: boolean;
  readonly backend?: string;
  readonly strong: boolean;
  readonly reason?: SafeStorageWeakReason;
  readonly remediation?: string;
}

export interface ElectronSecretStoreOptions {
  readonly platform?: NodeJS.Platform;
  readonly onDiagnostic?: (diagnostic: SafeStorageBackendDiagnostic) => void;
}

export const LINUX_KEYRING_REMEDIATION =
  'Install and unlock a supported OS keyring backend (libsecret / gnome-keyring or KDE kwallet5 / kwallet6) ' +
  'and launch JOY Media with --password-store=gnome-libsecret or --password-store=kwallet6.';

const WEAK_STORAGE_BACKENDS = new Set(['basic_text', 'unknown']);

/**
 * Inspects Electron `safeStorage` availability and selected backend across platforms while
 * failing closed for `basic_text`, `unknown`, empty, or throwing backend probes.
 */
export function diagnoseSafeStorage(
  safeStorage: SafeStorageLike,
  platform: NodeJS.Platform = process.platform,
): SafeStorageBackendDiagnostic {
  const available = safeStorage.isEncryptionAvailable();
  const hasBackendProbe = typeof safeStorage.getSelectedStorageBackend === 'function';
  let backend: string | undefined;
  if (hasBackendProbe) {
    try {
      const raw = safeStorage.getSelectedStorageBackend!();
      backend = typeof raw === 'string' ? raw.trim() : 'unknown';
    } catch {
      backend = 'unknown';
    }
  }

  const isWeakBackend =
    hasBackendProbe &&
    (backend === undefined ||
      backend.length === 0 ||
      WEAK_STORAGE_BACKENDS.has(backend.toLowerCase()));

  if (!available) {
    return {
      platform,
      available: false,
      ...(backend !== undefined ? { backend } : {}),
      strong: false,
      reason: 'ENCRYPTION_UNAVAILABLE',
      ...(platform === 'linux' ? { remediation: LINUX_KEYRING_REMEDIATION } : {}),
    };
  }

  if (isWeakBackend) {
    return {
      platform,
      available: true,
      ...(backend !== undefined ? { backend } : {}),
      strong: false,
      reason: 'WEAK_BACKEND',
      ...(platform === 'linux' ? { remediation: LINUX_KEYRING_REMEDIATION } : {}),
    };
  }

  return {
    platform,
    available: true,
    ...(backend !== undefined ? { backend } : {}),
    strong: true,
  };
}

/** Formats a fail-closed secret storage error with Linux keyring remediation when applicable. */
export function formatSafeStorageUnavailableMessage(
  diagnostic: SafeStorageBackendDiagnostic,
  action: string,
): string {
  if (diagnostic.platform === 'linux') {
    const backendDetail =
      diagnostic.backend === undefined
        ? ''
        : diagnostic.backend.length === 0
          ? ' (selected backend: empty)'
          : ` (selected backend: ${diagnostic.backend})`;
    return (
      `OS-level secret encryption is unavailable on Linux${backendDetail}; ${action}. ` +
      LINUX_KEYRING_REMEDIATION
    );
  }
  const backendDetail =
    diagnostic.reason === 'WEAK_BACKEND' && diagnostic.backend !== undefined
      ? ` (selected backend: ${diagnostic.backend || 'empty'})`
      : '';
  return `OS-level secret encryption is unavailable on this machine${backendDetail}; ${action}.`;
}

export type ElectronCredentialRevocationCode = 'SESSION_REVOKED' | 'CREDENTIAL_DELETED';

export interface ElectronSecretRevocationRecord {
  readonly code: ElectronCredentialRevocationCode;
  readonly updatedAt: string;
}

export const ELECTRON_SECRET_REVOCATIONS_KEY = 'joy-media.secret-revocations.v1';

export type ElectronSecretAcquireResult =
  | { readonly ok: true; readonly secret: string }
  | {
      readonly ok: false;
      readonly code: ElectronCredentialRevocationCode | 'CREDENTIAL_UNAVAILABLE';
      readonly message: string;
    };

export interface ElectronSecretStore extends SecretStore {
  revokeSession(handleId: string, updatedAt?: string): Promise<void>;
  getRevocationStatus(handleId: string): ElectronCredentialRevocationCode | undefined;
  acquireOrReason(handleId: string): Promise<ElectronSecretAcquireResult>;
  getBackendDiagnostic?(): SafeStorageBackendDiagnostic;
}

function readRevocationMap(
  database: LocalDatabase,
): Record<string, ElectronSecretRevocationRecord> {
  const raw = database.getSetting(ELECTRON_SECRET_REVOCATIONS_KEY);
  if (raw === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Corrupted revocation settings record.');
    }
    const result: Record<string, ElectronSecretRevocationRecord> = {};
    for (const [handleId, entry] of Object.entries(parsed)) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        ((entry as Partial<ElectronSecretRevocationRecord>).code === 'SESSION_REVOKED' ||
          (entry as Partial<ElectronSecretRevocationRecord>).code === 'CREDENTIAL_DELETED') &&
        typeof (entry as Partial<ElectronSecretRevocationRecord>).updatedAt === 'string'
      ) {
        result[handleId] = entry as ElectronSecretRevocationRecord;
      } else {
        throw new Error(`Invalid revocation tombstone for handle '${handleId}'.`);
      }
    }
    return result;
  } catch (error) {
    throw new Error(
      `Persisted secret revocation metadata is corrupted; failing closed (${
        error instanceof Error ? error.message : 'parse error'
      }).`,
    );
  }
}

export function recordElectronSecretRevocation(
  database: LocalDatabase,
  handleId: string,
  code: ElectronCredentialRevocationCode,
  updatedAt = new Date().toISOString(),
): void {
  const map = readRevocationMap(database);
  map[handleId] = { code, updatedAt };
  database.setSetting(ELECTRON_SECRET_REVOCATIONS_KEY, JSON.stringify(map));
}

export function clearElectronSecretRevocation(database: LocalDatabase, handleId: string): void {
  const raw = database.getSetting(ELECTRON_SECRET_REVOCATIONS_KEY);
  if (raw === undefined) return;
  const map = readRevocationMap(database);
  if (!(handleId in map)) return;
  delete map[handleId];
  database.setSetting(ELECTRON_SECRET_REVOCATIONS_KEY, JSON.stringify(map));
}

export function getElectronSecretRevocation(
  database: LocalDatabase,
  handleId: string,
): ElectronCredentialRevocationCode | undefined {
  return readRevocationMap(database)[handleId]?.code;
}

export function scrubElectronProcessArgs(
  args: readonly string[],
  store?: SecretStore,
  extraSecrets: readonly string[] = [],
): readonly string[] {
  return scrubProcessArgs(args, store, extraSecrets);
}

/**
 * Implements `@joy-media/provider-sdk`'s `SecretStore` contract over Electron's OS-level
 * encryption (`safeStorage`) plus `LocalDatabase`'s `secrets` table and persisted revocation
 * tombstones (`SESSION_REVOKED` / `CREDENTIAL_DELETED`) so neither logged-out nor deleted
 * handles can be reused across restarts or spawned processes.
 */
export function createElectronSecretStore(
  database: LocalDatabase,
  safeStorage: SafeStorageLike,
  options?: ElectronSecretStoreOptions,
): ElectronSecretStore {
  const knownPlaintextValues = new Set<string>();

  function inspectBackend(): SafeStorageBackendDiagnostic {
    const diagnostic = diagnoseSafeStorage(safeStorage, options?.platform);
    options?.onDiagnostic?.(diagnostic);
    return diagnostic;
  }

  return {
    getBackendDiagnostic() {
      return inspectBackend();
    },

    async set(handleId, value) {
      const diagnostic = inspectBackend();
      if (!diagnostic.strong) {
        throw new Error(
          formatSafeStorageUnavailableMessage(
            diagnostic,
            'refusing to store the provider key in plaintext',
          ),
        );
      }
      const ciphertext = safeStorage.encryptString(value);
      database.setSecretCiphertext(handleId, ciphertext.toString('base64'));
      clearElectronSecretRevocation(database, handleId);
      if (value.length > 0) knownPlaintextValues.add(value);
    },

    async get(handleId) {
      try {
        if (getElectronSecretRevocation(database, handleId) !== undefined) {
          return null;
        }
      } catch {
        // Corrupted revocation map fails closed.
        return null;
      }
      const ciphertextBase64 = database.getSecretCiphertext(handleId);
      if (ciphertextBase64 === undefined) return null;
      const diagnostic = inspectBackend();
      if (!diagnostic.strong) {
        throw new Error(formatSafeStorageUnavailableMessage(diagnostic, 'refusing secret read'));
      }
      const value = safeStorage.decryptString(Buffer.from(ciphertextBase64, 'base64'));
      if (value.length > 0) knownPlaintextValues.add(value);
      return value;
    },

    async delete(handleId) {
      database.deleteSecretCiphertext(handleId);
      recordElectronSecretRevocation(database, handleId, 'CREDENTIAL_DELETED');
    },

    async revokeSession(handleId, updatedAt) {
      database.deleteSecretCiphertext(handleId);
      recordElectronSecretRevocation(database, handleId, 'SESSION_REVOKED', updatedAt);
    },

    getRevocationStatus(handleId) {
      return getElectronSecretRevocation(database, handleId);
    },

    async acquireOrReason(handleId) {
      let tombstone: ElectronCredentialRevocationCode | undefined;
      try {
        tombstone = getElectronSecretRevocation(database, handleId);
      } catch {
        return {
          ok: false,
          code: 'CREDENTIAL_UNAVAILABLE',
          message: 'Persisted credential revocation state is corrupted.',
        };
      }
      if (tombstone === 'SESSION_REVOKED') {
        return {
          ok: false,
          code: 'SESSION_REVOKED',
          message: 'Session was logged out and revoked.',
        };
      }
      if (tombstone === 'CREDENTIAL_DELETED') {
        return {
          ok: false,
          code: 'CREDENTIAL_DELETED',
          message: 'Stored credentials were deleted.',
        };
      }
      const secret = await this.get(handleId);
      if (secret === null) {
        return {
          ok: false,
          code: 'CREDENTIAL_UNAVAILABLE',
          message: 'Stored credential is unavailable.',
        };
      }
      return { ok: true, secret };
    },

    redact(logLine, _providerId) {
      return redactDiagnosticText(logLine, [...knownPlaintextValues]);
    },
  };
}
