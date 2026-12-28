import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LOCAL_BRIDGES_STORAGE_KEY,
  createDefaultLocalBridgesConfig,
  createMemorySecretStore,
} from '@joy-media/provider-sdk';
import {
  STRATA_API_KEY_SECRET_HANDLE,
  WANGP_BEARER_TOKEN_SECRET_HANDLE,
  createLocalBridgesStore,
  type LocalBridgesSettingsDb,
} from './local-bridges-store.js';

function createFakeDb(): LocalBridgesSettingsDb & { readonly values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getSetting: (key) => values.get(key),
    setSetting: (key, value) => {
      values.set(key, value);
    },
  };
}

describe('local-bridges-store', () => {
  let tempDir: string;
  const originalHome = process.env.JOY_MEDIA_HOME;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'joy-local-bridges-'));
    process.env.JOY_MEDIA_HOME = tempDir;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.JOY_MEDIA_HOME;
    else process.env.JOY_MEDIA_HOME = originalHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('persists non-secret config to SQLite settings and mirrors atomically to JOY_MEDIA_HOME/local-bridges.json', () => {
    const db = createFakeDb();
    const secrets = createMemorySecretStore();
    const store = createLocalBridgesStore({ db, secrets });

    expect(store.mirrorPath).toBe(join(tempDir, 'local-bridges.json'));
    expect(store.getConfig()).toEqual(createDefaultLocalBridgesConfig());

    const result = store.saveConfig({
      version: 1,
      strata: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:8080',
        allowLan: false,
        profileId: 'strata-local',
        defaultModelId: 'nemochonk-95b',
        defaultEffort: 'high',
        reasoningBudgetTokens: 4096,
        timeoutMs: 600_000,
        gpuCoexistenceMode: 'elastic-vram',
        elasticReserveMib: 12_000,
      },
      wangp: {
        enabled: true,
        mcpUrl: 'http://127.0.0.1:8000',
        allowLan: false,
        authMode: 'none',
        workspaceMode: 'per-project',
      },
    });

    expect(result.ok).toBe(true);
    const fromDb = JSON.parse(db.values.get(LOCAL_BRIDGES_STORAGE_KEY) ?? '{}');
    const fromMirror = JSON.parse(readFileSync(store.mirrorPath, 'utf8'));
    expect(fromDb).toEqual(fromMirror);
    expect(fromMirror.strata.baseUrl).toBe('http://127.0.0.1:8080/v1');
    expect(fromMirror.wangp.mcpUrl).toBe('http://127.0.0.1:8000/mcp');
    if (process.platform !== 'win32') {
      expect(statSync(store.mirrorPath).mode & 0o077).toBe(0);
    }
  });

  it('stores Strata API key and WanGP Bearer token solely in SecretStore and blocks secret leaks into config', async () => {
    const db = createFakeDb();
    const secrets = createMemorySecretStore();
    const store = createLocalBridgesStore({ db, secrets });

    await store.setStrataApiKey('sk-strata-live-secret-123');
    await store.setWanGpBearerToken('wgp-bearer-secret-456');

    expect(await store.hasStrataApiKey()).toBe(true);
    expect(await store.getStrataApiKey()).toBe('sk-strata-live-secret-123');
    expect(await secrets.get(STRATA_API_KEY_SECRET_HANDLE)).toBe('sk-strata-live-secret-123');

    expect(await store.hasWanGpBearerToken()).toBe(true);
    expect(await store.getWanGpBearerToken()).toBe('wgp-bearer-secret-456');
    expect(await secrets.get(WANGP_BEARER_TOKEN_SECRET_HANDLE)).toBe('wgp-bearer-secret-456');

    const leaked = store.saveConfig({
      version: 1,
      strata: {
        ...createDefaultLocalBridgesConfig().strata,
        defaultModelId: 'sk-strata-live-secret-123',
      },
      wangp: createDefaultLocalBridgesConfig().wangp,
    });
    expect(leaked.ok).toBe(false);
    expect(db.values.has(LOCAL_BRIDGES_STORAGE_KEY)).toBe(false);

    const forbiddenKey = store.saveConfig({
      version: 1,
      strata: {
        ...createDefaultLocalBridgesConfig().strata,
        apiKey: 'should-fail',
      },
      wangp: createDefaultLocalBridgesConfig().wangp,
    });
    expect(forbiddenKey.ok).toBe(false);

    await store.setStrataApiKey('   ');
    expect(await store.hasStrataApiKey()).toBe(false);
    expect(await secrets.get(STRATA_API_KEY_SECRET_HANDLE)).toBeNull();
  });

  it('hydrates config from mirror file when SQLite setting is absent', () => {
    const mirrorPath = join(tempDir, 'local-bridges.json');
    writeFileSync(
      mirrorPath,
      JSON.stringify({
        version: 1,
        strata: {
          enabled: true,
          baseUrl: 'http://127.0.0.1:8080/v1',
          defaultModelId: 'muse-30b',
        },
        wangp: { enabled: false, mcpUrl: 'http://127.0.0.1:8000/mcp' },
      }),
      'utf8',
    );
    const store = createLocalBridgesStore({
      db: createFakeDb(),
      secrets: createMemorySecretStore(),
      mirrorPath,
    });

    const config = store.getConfig();
    expect(config.strata.enabled).toBe(true);
    expect(config.strata.defaultModelId).toBe('muse-30b');
  });
});
