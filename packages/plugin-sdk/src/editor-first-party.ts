import { decidePluginExecution, type PluginExecutionPolicy } from './policy.js';
import type { PluginManifestV1, PluginPermission } from './manifest.js';

/** The editor's shipped registry and grants; neither profile commands nor stored JSON can extend it. */
export const DEMO_PANEL_PLUGIN_ID = 'joy.first-party.demo-panel';
export const DEMO_PANEL_MANIFEST: PluginManifestV1 = {
  manifestVersion: 1,
  id: DEMO_PANEL_PLUGIN_ID,
  name: 'Demo Panel',
  version: '1.0.0',
  publisher: 'JOY',
  joyApi: '>=1.0.0 <2.0.0',
  entrypoints: { ui: 'ui/demo-panel.js' },
  contributes: { panels: ['joy.first-party.demo-panel.view'] },
  permissions: ['ui.panel', 'project.read.metadata'],
};

export function editorPluginPolicy(safeMode: boolean): PluginExecutionPolicy {
  return {
    safeMode,
    approvedPermissions: new Set<PluginPermission>(['ui.panel', 'project.read.metadata']),
  };
}

export function editorPluginEnablement(pluginId: string, safeMode: boolean) {
  if (pluginId !== DEMO_PANEL_PLUGIN_ID)
    return { allowed: false, reason: 'plugin/not-installed' } as const;
  return decidePluginExecution(DEMO_PANEL_MANIFEST, 'ui', editorPluginPolicy(safeMode));
}
