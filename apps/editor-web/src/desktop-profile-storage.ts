import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import {
  PROFILE_STORAGE_KEYS,
  PROFILE_UI_KEY,
  ProfileSettingsError,
  type ProfileSettingsBridgeRequest,
  type ProfileSettingsSnapshot,
  type ProfileStorageKey,
} from '@joy-media/project-persistence';
import { loadEditorUiPreferences } from './ui-preferences.js';

interface Storage extends BrowserKeyValueStore {
  peekItem?(key: string): string | null;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}
export interface DesktopProfileSettingsBridge {
  profileSettings?(request: ProfileSettingsBridgeRequest): ProfileSettingsSnapshot;
}
/** Construct only after the root writer gate grants its capability; guard the returned adapter too. */
export function createDesktopProfileStorage(
  storage: Storage,
  bridge?: DesktopProfileSettingsBridge,
): Storage {
  if (!bridge?.profileSettings) return storage;
  const send = bridge.profileSettings.bind(bridge);
  const invoke = (request: ProfileSettingsBridgeRequest): ProfileSettingsSnapshot => {
    try {
      return send(request);
    } catch (error) {
      // Reconstruct the typed refusal from the message that Electron transports.
      if (error instanceof Error) {
        const code = /^(PROFILE_[A-Z_]+): /u.exec(error.message)?.[1];
        if (code) throw new ProfileSettingsError(code, error.message.slice(code.length + 2));
      }
      throw error;
    }
  };
  let snapshot = invoke({
    action: 'initialize',
    legacy: {
      values: Object.fromEntries(
        PROFILE_STORAGE_KEYS.map((key) => [key, storage.getItem(key)]),
      ) as Record<ProfileStorageKey, string | null>,
      uiDefault: JSON.stringify(
        loadEditorUiPreferences({
          getItem: (key) => (key === PROFILE_UI_KEY ? null : storage.getItem(key)),
          setItem: (key, value) => storage.setItem(key, value),
        }),
      ),
    },
  });
  const isProfileKey = (key: string): key is ProfileStorageKey =>
    PROFILE_STORAGE_KEYS.includes(key as ProfileStorageKey);
  return {
    peekItem(key) {
      if (!isProfileKey(key)) return storage.getItem(key);
      return snapshot.values[key] ?? (key === PROFILE_UI_KEY ? snapshot.uiDefault : null);
    },
    getItem(key) {
      if (!isProfileKey(key)) return storage.getItem(key);
      snapshot = invoke({ action: 'read' });
      return snapshot.values[key] ?? (key === PROFILE_UI_KEY ? snapshot.uiDefault : null);
    },
    setItem(key, value) {
      if (!isProfileKey(key)) {
        storage.setItem(key, value);
        return;
      }
      snapshot = invoke({ action: 'write', key, value, expectedRevision: snapshot.revision });
    },
    removeItem(key) {
      if (!isProfileKey(key)) {
        storage.removeItem(key);
        return;
      }
      snapshot = invoke({ action: 'write', key, value: null, expectedRevision: snapshot.revision });
    },
    get length() {
      return storage.length ?? 0;
    },
    ...(storage.key === undefined ? {} : { key: (index: number) => storage.key!(index) }),
  };
}
