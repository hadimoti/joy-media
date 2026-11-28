// First-party plugin state shares the guarded authoritative Desktop profile storage.
import {
  FirstPartyPluginHost,
  createPluginSdkHost,
  DEMO_PANEL_MANIFEST,
  DEMO_PANEL_PLUGIN_ID,
  editorPluginPolicy,
  type FirstPartyInstalledPlugin,
} from '@joy-media/plugin-sdk/browser';
import {
  DEFAULT_PROFILE_EDITOR_PREFERENCES,
  DEFAULT_PROFILE_PLUGINS,
  PROFILE_PLUGIN_KEY,
  PROFILE_UI_KEY,
  profilePluginState,
  ProfileSettingsError,
  type BrowserKeyValueStore,
} from '@joy-media/project-persistence';
export { DEMO_PANEL_MANIFEST, DEMO_PANEL_PLUGIN_ID } from '@joy-media/plugin-sdk/browser';

export interface EditorPluginHost {
  readonly sdk: ReturnType<typeof createPluginSdkHost>;
  readonly host: FirstPartyPluginHost;
  list(): readonly FirstPartyInstalledPlugin[];
  isSafeMode(): boolean;
  setSafeMode(safeMode: boolean): void;
  enable(pluginId: string): { readonly ok: boolean; readonly issues?: readonly string[] };
  disable(pluginId: string): boolean;
  canMountDemoPanel(): boolean;
  getProjectData(pluginId: string): unknown;
  setProjectData(pluginId: string, value: unknown): void;
}
export function createEditorPluginHost(storage: BrowserKeyValueStore): EditorPluginHost {
  const load = () =>
    profilePluginState({
      schemaVersion: 1,
      revision: '',
      uiDefault: JSON.stringify(DEFAULT_PROFILE_EDITOR_PREFERENCES),
      values: { [PROFILE_UI_KEY]: null, [PROFILE_PLUGIN_KEY]: storage.getItem(PROFILE_PLUGIN_KEY) },
    });
  let persisted: ReturnType<typeof load>;
  try {
    persisted = load();
  } catch {
    persisted = structuredClone(DEFAULT_PROFILE_PLUGINS);
  }
  const host = new FirstPartyPluginHost(editorPluginPolicy(persisted.safeMode));
  host.register(DEMO_PANEL_MANIFEST);
  const sdk = createPluginSdkHost(['ui.panel']);
  function applyState(): void {
    // Retain any tightened in-memory grants; a refresh must never regrant a revoked permission.
    host.setPolicy({ ...host.getPolicy(), safeMode: persisted.safeMode });
    for (const plugin of host.list()) {
      if (persisted.enabledIds.includes(plugin.manifest.id)) host.enable(plugin.manifest.id, 'ui');
      else host.disable(plugin.manifest.id);
    }
  }
  applyState();
  function refresh(forWrite = false): boolean {
    try {
      persisted = load();
    } catch (error) {
      persisted = structuredClone(DEFAULT_PROFILE_PLUGINS);
      applyState();
      // An unreadable retained record stays disabled and intact. The editor
      // remains usable; writes cannot silently replace its private plugin data.
      if (forWrite && !(error instanceof ProfileSettingsError && error.code === 'PROFILE_INVALID'))
        throw error;
      return false;
    }
    applyState();
    return true;
  }
  function persist(): void {
    const registered = new Set(host.list().map((plugin) => plugin.manifest.id));
    persisted = {
      ...persisted,
      safeMode: host.getPolicy().safeMode,
      enabledIds: [
        ...persisted.enabledIds.filter((id) => !registered.has(id)),
        ...host
          .list()
          .filter((plugin) => plugin.state === 'enabled')
          .map((plugin) => plugin.manifest.id),
      ],
    };
    storage.setItem(PROFILE_PLUGIN_KEY, JSON.stringify(persisted));
  }
  return {
    sdk,
    host,
    list() {
      refresh();
      return host.list();
    },
    isSafeMode() {
      refresh();
      return host.getPolicy().safeMode;
    },
    setSafeMode(safeMode) {
      if (!refresh(true)) return;
      host.setPolicy(editorPluginPolicy(safeMode));
      if (safeMode) {
        persisted.enabledIds = [];
        for (const plugin of host.list()) host.disable(plugin.manifest.id);
      }
      persist();
    },
    enable(pluginId) {
      if (!refresh(true)) return { ok: false, issues: ['plugin/state-unreadable'] };
      const result = host.enable(pluginId, 'ui');
      if (result.state !== 'updated') return { ok: false, issues: result.issues };
      persist();
      return { ok: true };
    },
    disable(pluginId) {
      if (!refresh(true)) return false;
      const result = host.disable(pluginId);
      if (result) persist();
      return result;
    },
    canMountDemoPanel() {
      refresh();
      return host.canMount(DEMO_PANEL_PLUGIN_ID, 'ui');
    },
    getProjectData(pluginId) {
      refresh();
      return persisted.projectData[pluginId];
    },
    setProjectData(pluginId, value) {
      if (!refresh(true)) return;
      if (!host.canMount(pluginId, 'ui')) return;
      persisted.projectData = { ...persisted.projectData, [pluginId]: value };
      persist();
    },
  };
}
