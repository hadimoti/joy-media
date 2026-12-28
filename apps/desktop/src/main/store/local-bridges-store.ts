/**
 * Desktop persistence + atomic CLI/MCP mirror for local open-weight bridge config
 * (Strata LLM + WanGP visual generation, v1.2.3).
 *
 * Non-secret `LocalBridgesConfig` is stored in Desktop `LocalDatabase` (`app_settings` key
 * `joy-media.local-bridges.v1`) AND mirrored atomically (`.tmp` -> rename, mode `0o600` on POSIX)
 * to `~/.joy-media/local-bridges.json` (respecting `JOY_MEDIA_HOME`).
 *
 * Optional API keys and Bearer tokens are stored EXCLUSIVELY in `SecretStore` (OS DPAPI) under
 * stable handles and NEVER written to SQLite settings JSON or `local-bridges.json`.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { getJoyMediaHome } from '@joy-media/project-persistence/joy-media-home';
import {
  LOCAL_BRIDGES_STORAGE_KEY,
  createDefaultLocalBridgesConfig,
  parseLocalBridgesConfig,
  validateLocalBridgesConfig,
  type LocalBridgeValidationResult,
  type LocalBridgesConfig,
  type SecretStore,
} from '@joy-media/provider-sdk';

export const STRATA_API_KEY_SECRET_HANDLE = 'local-bridge:strata:api-key' as const;
export const WANGP_BEARER_TOKEN_SECRET_HANDLE = 'local-bridge:wangp:bearer-token' as const;
export const LOCAL_BRIDGES_MIRROR_FILENAME = 'local-bridges.json' as const;

const IS_POSIX = process.platform !== 'win32';
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export interface LocalBridgesSettingsDb {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
}

export interface LocalBridgesStoreOptions {
  readonly db: LocalBridgesSettingsDb;
  readonly secrets: SecretStore;
  /** Override for tests; defaults to `join(getJoyMediaHome(), 'local-bridges.json')`. */
  readonly mirrorPath?: string | undefined;
}

export interface LocalBridgesStore {
  readonly mirrorPath: string;
  getConfig(): LocalBridgesConfig;
  saveConfig(next: unknown): LocalBridgeValidationResult<LocalBridgesConfig>;
  getStrataApiKey(): Promise<string | undefined>;
  setStrataApiKey(apiKey: string | null | undefined): Promise<void>;
  hasStrataApiKey(): Promise<boolean>;
  getWanGpBearerToken(): Promise<string | undefined>;
  setWanGpBearerToken(token: string | null | undefined): Promise<void>;
  hasWanGpBearerToken(): Promise<boolean>;
}

export function resolveLocalBridgesMirrorPath(): string {
  return join(getJoyMediaHome(), LOCAL_BRIDGES_MIRROR_FILENAME);
}

function makePrivate(filePath: string, mode: number): void {
  if (!IS_POSIX) return;
  try {
    chmodSync(filePath, mode);
  } catch {
    // Best effort on filesystems that ignore POSIX mode bits.
  }
}

function writeMirrorAtomic(mirrorPath: string, config: LocalBridgesConfig): void {
  const dir = dirname(mirrorPath);
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  makePrivate(dir, PRIVATE_DIR_MODE);
  const tmp = `${mirrorPath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  const content = `${JSON.stringify(config, null, 2)}\n`;
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
    renameSync(tmp, mirrorPath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Temp file may not exist.
    }
    throw error;
  }
  makePrivate(mirrorPath, PRIVATE_FILE_MODE);
}

function readJsonSafely(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function normalizeSecretInput(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createLocalBridgesStore(options: LocalBridgesStoreOptions): LocalBridgesStore {
  const mirrorPath = options.mirrorPath ?? resolveLocalBridgesMirrorPath();

  const readSecret = async (handleId: string): Promise<string | undefined> => {
    const value = await options.secrets.get(handleId);
    return normalizeSecretInput(value);
  };

  const writeSecret = async (handleId: string, value: string | null | undefined): Promise<void> => {
    const normalized = normalizeSecretInput(value);
    if (normalized === undefined) {
      await options.secrets.delete(handleId);
      return;
    }
    await options.secrets.set(handleId, normalized);
  };

  return {
    mirrorPath,

    getConfig(): LocalBridgesConfig {
      const fromDb = options.db.getSetting(LOCAL_BRIDGES_STORAGE_KEY);
      if (fromDb !== undefined) {
        const parsed = readJsonSafely(fromDb);
        return parsed === undefined
          ? createDefaultLocalBridgesConfig()
          : parseLocalBridgesConfig(parsed).config;
      }
      if (existsSync(mirrorPath)) {
        try {
          const raw = readFileSync(mirrorPath, 'utf8');
          const parsed = readJsonSafely(raw);
          if (parsed !== undefined) {
            return parseLocalBridgesConfig(parsed).config;
          }
        } catch {
          // Fall back to disabled defaults if mirror file is unreadable.
        }
      }
      return createDefaultLocalBridgesConfig();
    },

    saveConfig(next: unknown): LocalBridgeValidationResult<LocalBridgesConfig> {
      const validation = validateLocalBridgesConfig(next, options.secrets);
      if (!validation.ok) return validation;
      const serialized = JSON.stringify(validation.value);
      options.db.setSetting(LOCAL_BRIDGES_STORAGE_KEY, serialized);
      writeMirrorAtomic(mirrorPath, validation.value);
      return validation;
    },

    getStrataApiKey(): Promise<string | undefined> {
      return readSecret(STRATA_API_KEY_SECRET_HANDLE);
    },

    setStrataApiKey(apiKey: string | null | undefined): Promise<void> {
      return writeSecret(STRATA_API_KEY_SECRET_HANDLE, apiKey);
    },

    async hasStrataApiKey(): Promise<boolean> {
      return (await readSecret(STRATA_API_KEY_SECRET_HANDLE)) !== undefined;
    },

    getWanGpBearerToken(): Promise<string | undefined> {
      return readSecret(WANGP_BEARER_TOKEN_SECRET_HANDLE);
    },

    setWanGpBearerToken(token: string | null | undefined): Promise<void> {
      return writeSecret(WANGP_BEARER_TOKEN_SECRET_HANDLE, token);
    },

    async hasWanGpBearerToken(): Promise<boolean> {
      return (await readSecret(WANGP_BEARER_TOKEN_SECRET_HANDLE)) !== undefined;
    },
  };
}
