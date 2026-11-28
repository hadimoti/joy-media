import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROFILE_EDITOR_PREFERENCES,
  PROFILE_PLUGIN_KEY,
  PROFILE_UI_KEY,
} from '@joy-media/project-persistence';
import {
  dispatchProfileSettingsBridge,
  isProfileSettingsMainFrame,
} from './profile-settings-bridge.js';
describe('native profile bridge authority', () => {
  it('requires the actual main editor frame rather than a matching origin alone', () => {
    const frame = { url: 'joy-media-app://renderer/index.html' };
    const webContents = { mainFrame: frame };
    expect(
      isProfileSettingsMainFrame({ sender: webContents, senderFrame: frame }, { webContents }),
    ).toBe(true);
    expect(isProfileSettingsMainFrame({ sender: {}, senderFrame: frame }, { webContents })).toBe(
      false,
    );
    expect(
      isProfileSettingsMainFrame(
        { sender: webContents, senderFrame: { ...frame } },
        { webContents },
      ),
    ).toBe(false);
    expect(
      isProfileSettingsMainFrame({ sender: webContents, senderFrame: null }, { webContents }),
    ).toBe(false);
    expect(isProfileSettingsMainFrame({ sender: webContents, senderFrame: frame }, undefined)).toBe(
      false,
    );
    const remote = { url: 'https://example.invalid/' };
    const wrongOrigin = { mainFrame: remote };
    expect(
      isProfileSettingsMainFrame(
        { sender: wrongOrigin, senderFrame: remote },
        { webContents: wrongOrigin },
      ),
    ).toBe(false);
  });
  it('only exposes initialized profile rows and refuses arbitrary app_settings keys', () => {
    const profile = mkdtempSync(join(tmpdir(), 'joy-profile-ipc-evidence-'));
    const file = join(profile, 'joy-media.sqlite3');
    const db = new DatabaseSync(file);
    db.exec(
      'CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
    );
    db.close();
    dispatchProfileSettingsBridge(profile, {
      action: 'initialize',
      legacy: {
        uiDefault: JSON.stringify(DEFAULT_PROFILE_EDITOR_PREFERENCES),
        values: { [PROFILE_UI_KEY]: null, [PROFILE_PLUGIN_KEY]: null },
      },
    });
    const snapshot = dispatchProfileSettingsBridge(profile, { action: 'read' }) as {
      revision: string;
    };
    const bytes = readFileSync(file);
    expect(() =>
      dispatchProfileSettingsBridge(profile, {
        action: 'write',
        key: 'provider-secret',
        value: 'synthetic',
        expectedRevision: snapshot.revision,
      }),
    ).toThrow('two bounded');
    expect(() => dispatchProfileSettingsBridge(profile, { action: 'erase' })).toThrow('Unknown');
    expect(readFileSync(file)).toEqual(bytes);
  });
});
