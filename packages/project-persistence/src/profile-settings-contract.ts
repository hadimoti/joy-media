import {
  DEMO_PANEL_MANIFEST,
  DEMO_PANEL_PLUGIN_ID,
  editorPluginEnablement,
} from '@joy-media/plugin-sdk/browser';

export const PROFILE_UI_KEY = 'joy-media.editor-ui-preferences.v2';
export const PROFILE_PLUGIN_KEY = 'joy-media.plugin-host.v1';
export const PROFILE_STORAGE_KEYS = [PROFILE_UI_KEY, PROFILE_PLUGIN_KEY] as const;
export type ProfileStorageKey = (typeof PROFILE_STORAGE_KEYS)[number];
export const PROFILE_ROW_KEYS = {
  [PROFILE_UI_KEY]: 'joy-media.profile-ui-authority.v1',
  [PROFILE_PLUGIN_KEY]: 'joy-media.profile-plugin-authority.v1',
} as const;
export const WORKSPACE_PROFILE_PRESETS = [
  { id: 'edit', label: 'Edit', description: 'Assets, Monitor, Inspector, and Timeline' },
  { id: 'enhance', label: 'Enhance', description: 'Animate, Effects, Transitions, and Color' },
  {
    id: 'audio-captions',
    label: 'Audio & Captions',
    description: 'Audio, Captions, Monitor, and Timeline',
  },
  { id: 'automate', label: 'Automate', description: 'Joy Code, Workflows, and Jobs' },
  { id: 'custom', label: 'Custom', description: 'Your manually docked layout' },
] as const;
export const PROFILE_MONITOR_SWITCHES = [
  'titleSafe',
  'actionSafe',
  'grid',
  'centreMarks',
  'rulers',
  'canvasBorder',
  'pixelGrid',
  'showPerformanceStats',
] as const;
export const DEFAULT_PROFILE_MONITOR_VIEW = {
  titleSafe: false,
  actionSafe: false,
  grid: false,
  centreMarks: false,
  rulers: false,
  canvasBorder: false,
  pixelGrid: true,
  showPerformanceStats: false,
  background: 'checkerboard' as const,
  previewAspect: 'none' as const,
  guides: [],
};
export const DEFAULT_PROFILE_EDITOR_PREFERENCES = {
  version: 2 as const,
  workspacePreset: 'edit' as const,
  viewMode: 'widescreen' as const,
  projectLibrary: { view: 'grid' as const, sort: 'updated-desc' as const },
  assetLibrary: {
    source: 'cloud' as const,
    category: 'all' as const,
    view: 'medium' as const,
    sort: 'name',
    collectionByCategory: {},
  },
  audioStudio: {},
  processFilter: 'all' as const,
  jobsFilter: 'all',
  panelTabs: {},
  disclosures: {},
  monitorPreview: { quality: 'auto' as const },
  monitorView: DEFAULT_PROFILE_MONITOR_VIEW,
  timelineSnapping: true,
};
export const DEFAULT_PROFILE_PLUGINS = { safeMode: true, enabledIds: [], projectData: {} };
export const PROFILE_SETTING_KEYS = [
  'timelineSnapping',
  'monitorPreview.quality',
  ...PROFILE_MONITOR_SWITCHES.map((key) => `monitorView.${key}`),
  'monitorView.background',
  'monitorView.previewAspect',
  'plugin.safeMode',
] as const;
export class ProfileSettingsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly currentRevision?: string,
  ) {
    super(message);
    this.name = 'ProfileSettingsError';
  }
}
export interface ProfileSettingsSnapshot {
  readonly schemaVersion: 1;
  readonly revision: string;
  readonly values: Readonly<Record<ProfileStorageKey, string | null>>;
  readonly uiDefault: string;
}
export interface ProfileSettingsLegacy {
  readonly values: Readonly<Record<ProfileStorageKey, string | null>>;
  /** The existing editor's resolved default, including its legacy view-mode inference. */
  readonly uiDefault: string;
}
export type ProfileSettingsBridgeRequest =
  | { readonly action: 'initialize'; readonly legacy: ProfileSettingsLegacy }
  | { readonly action: 'read' }
  | {
      readonly action: 'write';
      readonly key: ProfileStorageKey;
      readonly value: string | null;
      readonly expectedRevision: string;
    };
export type ProfileOperation =
  | { readonly kind: 'settings.set'; readonly key: string; readonly value: unknown }
  | { readonly kind: 'workspace.restore'; readonly preset: string }
  | {
      readonly kind: 'guide.add';
      readonly axis: 'x' | 'y';
      readonly position: number;
      readonly extent: number;
    }
  | {
      readonly kind: 'guide.move';
      readonly index: number;
      readonly position: number;
      readonly extent: number;
    }
  | { readonly kind: 'guide.remove'; readonly index: number }
  | { readonly kind: 'guide.clear' }
  | { readonly kind: 'plugin.enable' | 'plugin.disable'; readonly pluginId: string };
type JsonRecord = Record<string, unknown>;
export function profileRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function stringChoice(value: unknown, choices: readonly string[]): value is string {
  return typeof value === 'string' && choices.includes(value);
}
function invalid(message: string): never {
  throw new ProfileSettingsError('PROFILE_INVALID', message);
}
function parsed(raw: string | null, fallback: unknown): JsonRecord {
  if (raw === null) return structuredClone(fallback) as JsonRecord;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return invalid('The saved profile value is malformed; its original bytes were preserved.');
  }
  if (!profileRecord(value)) return invalid('The saved profile value is not an object.');
  return value;
}
export function profileEditorPreferences(snapshot: ProfileSettingsSnapshot): JsonRecord {
  const ui = parsed(
    snapshot.values[PROFILE_UI_KEY],
    parsed(snapshot.uiDefault, DEFAULT_PROFILE_EDITOR_PREFERENCES),
  );
  if (
    ui.version !== 2 ||
    !WORKSPACE_PROFILE_PRESETS.some((p) => p.id === ui.workspacePreset) ||
    !stringChoice(ui.viewMode, ['widescreen', 'vertical']) ||
    !profileRecord(ui.projectLibrary) ||
    !stringChoice(ui.projectLibrary.view, ['grid', 'list']) ||
    !stringChoice(ui.projectLibrary.sort, [
      'updated-desc',
      'created-desc',
      'name-asc',
      'name-desc',
    ]) ||
    !profileRecord(ui.assetLibrary) ||
    !stringChoice(ui.assetLibrary.source, ['user', 'cloud']) ||
    !stringChoice(ui.assetLibrary.category, ['all', 'video', 'audio', 'image']) ||
    !stringChoice(ui.assetLibrary.view, ['large', 'medium', 'list']) ||
    typeof ui.assetLibrary.sort !== 'string' ||
    !profileRecord(ui.assetLibrary.collectionByCategory) ||
    !profileRecord(ui.audioStudio) ||
    !profileRecord(ui.panelTabs) ||
    !profileRecord(ui.disclosures) ||
    typeof ui.processFilter !== 'string' ||
    typeof ui.jobsFilter !== 'string'
  )
    return invalid('The saved editor preferences are not supported; they were preserved.');
  const preview = ui.monitorPreview;
  if (
    preview !== undefined &&
    (!profileRecord(preview) ||
      !stringChoice(preview.quality, ['auto', 'full', 'half', 'quarter']) ||
      (preview.renderer !== undefined &&
        !stringChoice(preview.renderer, ['auto', 'gpu-worker', 'local'])))
  )
    return invalid('The saved preview quality is malformed.');
  const view = ui.monitorView;
  if (view !== undefined && !profileRecord(view))
    return invalid('The saved Monitor view is malformed.');
  const monitor = { ...DEFAULT_PROFILE_MONITOR_VIEW, ...(view as JsonRecord | undefined) };
  for (const key of PROFILE_MONITOR_SWITCHES)
    if (typeof monitor[key] !== 'boolean') return invalid('The saved Monitor switch is malformed.');
  if (
    !stringChoice(monitor.background, ['checkerboard', 'black', 'grey']) ||
    !stringChoice(monitor.previewAspect, ['none', '9:16', '1:1', '4:5', '16:9']) ||
    !Array.isArray(monitor.guides) ||
    monitor.guides.length > 64 ||
    !monitor.guides.every(
      (g: unknown) =>
        profileRecord(g) &&
        (g.axis === 'x' || g.axis === 'y') &&
        typeof g.position === 'number' &&
        Number.isFinite(g.position),
    )
  )
    return invalid('The saved Monitor guides or view options are malformed.');
  if (ui.timelineSnapping !== undefined && typeof ui.timelineSnapping !== 'boolean')
    return invalid('The saved snapping preference is malformed.');
  return ui;
}
export function profilePluginState(snapshot: ProfileSettingsSnapshot): {
  safeMode: boolean;
  enabledIds: string[];
  projectData: JsonRecord;
  [key: string]: unknown;
} {
  const plugins = parsed(snapshot.values[PROFILE_PLUGIN_KEY], DEFAULT_PROFILE_PLUGINS);
  if (
    typeof plugins.safeMode !== 'boolean' ||
    !Array.isArray(plugins.enabledIds) ||
    !plugins.enabledIds.every((id) => typeof id === 'string') ||
    !profileRecord(plugins.projectData)
  )
    return invalid('The saved plugin state is malformed; it was preserved.');
  return plugins as ReturnType<typeof profilePluginState>;
}
export function profileSettingsView(snapshot: ProfileSettingsSnapshot) {
  const ui = profileEditorPreferences(snapshot);
  const plugins = profilePluginState(snapshot);
  const monitor = {
    ...DEFAULT_PROFILE_MONITOR_VIEW,
    ...(ui.monitorView as JsonRecord | undefined),
  };
  const preview = ui.monitorPreview as JsonRecord | undefined;
  return {
    scope: 'desktop-profile' as const,
    revision: snapshot.revision,
    settings: {
      timelineSnapping: ui.timelineSnapping !== false,
      'monitorPreview.quality':
        preview?.quality === 'quarter' ? 'auto' : (preview?.quality ?? 'auto'),
      ...Object.fromEntries(
        PROFILE_MONITOR_SWITCHES.map((key) => [`monitorView.${key}`, monitor[key]]),
      ),
      'monitorView.background': monitor.background,
      'monitorView.previewAspect': monitor.previewAspect,
      'plugin.safeMode': plugins.safeMode,
    },
    workspace: { preset: ui.workspacePreset, viewMode: ui.viewMode, restoreOnDesktopReload: true },
    guides: {
      rulers: monitor.rulers,
      coordinates: 'authored-frame-pixels',
      items: (monitor.guides as { axis: 'x' | 'y'; position: number }[]).map((guide, index) => ({
        index,
        axis: guide.axis,
        position: guide.position,
      })),
    },
    plugins: [
      {
        id: DEMO_PANEL_PLUGIN_ID,
        name: DEMO_PANEL_MANIFEST.name,
        version: DEMO_PANEL_MANIFEST.version,
        permissions: DEMO_PANEL_MANIFEST.permissions,
        safeMode: plugins.safeMode,
        state: plugins.enabledIds.includes(DEMO_PANEL_PLUGIN_ID) ? 'enabled' : 'disabled',
        allowed: editorPluginEnablement(DEMO_PANEL_PLUGIN_ID, plugins.safeMode).allowed,
        retainedProjectData: Object.hasOwn(plugins.projectData, DEMO_PANEL_PLUGIN_ID),
      },
    ],
  };
}
export function validateProfilePluginTransition(
  before: ProfileSettingsSnapshot,
  after: ProfileSettingsSnapshot,
): void {
  const current = profilePluginState(before);
  const next = profilePluginState(after);
  for (const id of next.enabledIds) {
    if (!current.enabledIds.includes(id) || next.safeMode !== current.safeMode) {
      const decision = editorPluginEnablement(id, next.safeMode);
      if (!decision.allowed)
        throw new ProfileSettingsError(
          'PROFILE_PLUGIN_DENIED',
          'The current first-party plugin policy refuses this enablement.',
        );
    }
  }
  for (const id of new Set([
    ...Object.keys(current.projectData),
    ...Object.keys(next.projectData),
  ])) {
    if (
      JSON.stringify(current.projectData[id]) !== JSON.stringify(next.projectData[id]) &&
      (!current.enabledIds.includes(id) || !editorPluginEnablement(id, current.safeMode).allowed)
    )
      throw new ProfileSettingsError(
        'PROFILE_PLUGIN_DENIED',
        'The retained plugin callback no longer has permission to write.',
      );
  }
}
export function applyProfileOperation(
  snapshot: ProfileSettingsSnapshot,
  operation: ProfileOperation,
): ProfileSettingsSnapshot {
  const ui = structuredClone(profileEditorPreferences(snapshot));
  const plugins = structuredClone(profilePluginState(snapshot));
  const monitor = {
    ...DEFAULT_PROFILE_MONITOR_VIEW,
    ...(ui.monitorView as JsonRecord | undefined),
  };
  const guides = [...(monitor.guides as { axis: 'x' | 'y'; position: number }[])];
  const key =
    operation.kind.startsWith('plugin.') ||
    (operation.kind === 'settings.set' && operation.key === 'plugin.safeMode')
      ? PROFILE_PLUGIN_KEY
      : PROFILE_UI_KEY;
  if (operation.kind === 'settings.set') {
    const { key: setting, value } = operation;
    if (!PROFILE_SETTING_KEYS.includes(setting))
      return invalid('That setting is not an allowlisted local preference.');
    if (
      setting === 'timelineSnapping' ||
      setting === 'plugin.safeMode' ||
      PROFILE_MONITOR_SWITCHES.some((name) => setting === `monitorView.${name}`)
    ) {
      if (typeof value !== 'boolean') return invalid('This setting requires a boolean.');
      if (setting === 'timelineSnapping') ui.timelineSnapping = value;
      else if (setting === 'plugin.safeMode') {
        plugins.safeMode = value;
        if (value) plugins.enabledIds = [];
      } else {
        (monitor as JsonRecord)[setting.slice('monitorView.'.length)] = value;
        ui.monitorView = monitor;
      }
    } else if (setting === 'monitorPreview.quality') {
      if (!stringChoice(value, ['auto', 'full', 'half']))
        return invalid('Preview quality must be auto, full or half.');
      ui.monitorPreview = { ...(ui.monitorPreview as JsonRecord | undefined), quality: value };
    } else {
      const member = setting.slice('monitorView.'.length);
      const choices =
        member === 'background'
          ? ['checkerboard', 'black', 'grey']
          : ['none', '9:16', '1:1', '4:5', '16:9'];
      if (!stringChoice(value, choices)) return invalid('The Monitor option is not supported.');
      (monitor as JsonRecord)[member] = value;
      ui.monitorView = monitor;
    }
  } else if (operation.kind === 'workspace.restore') {
    if (!WORKSPACE_PROFILE_PRESETS.some((p) => p.id === operation.preset))
      return invalid('Unknown workspace preset.');
    ui.workspacePreset = operation.preset;
  } else if (operation.kind === 'plugin.enable' || operation.kind === 'plugin.disable') {
    if (operation.pluginId !== DEMO_PANEL_PLUGIN_ID)
      return invalid('The plugin is not in the shipped first-party registry.');
    if (operation.kind === 'plugin.enable') {
      if (!editorPluginEnablement(operation.pluginId, plugins.safeMode).allowed)
        throw new ProfileSettingsError(
          'PROFILE_PLUGIN_DENIED',
          'The current plugin policy refuses enablement; inspect safe mode first.',
        );
      if (!plugins.enabledIds.includes(operation.pluginId))
        plugins.enabledIds.push(operation.pluginId);
    } else plugins.enabledIds = plugins.enabledIds.filter((id) => id !== operation.pluginId);
  } else {
    if (operation.kind === 'guide.move' || operation.kind === 'guide.remove') {
      if (
        !Number.isSafeInteger(operation.index) ||
        operation.index < 0 ||
        operation.index >= guides.length
      )
        return invalid('The guide index is outside this reviewed profile revision.');
    }
    if (operation.kind === 'guide.add' || operation.kind === 'guide.move') {
      if (
        !Number.isFinite(operation.extent) ||
        operation.extent <= 0 ||
        !Number.isFinite(operation.position) ||
        operation.position < 0 ||
        operation.position > operation.extent
      )
        return invalid('The guide coordinate must be inside the explicitly supplied frame extent.');
      if (operation.kind === 'guide.add') {
        if ((operation.axis !== 'x' && operation.axis !== 'y') || guides.length >= 64)
          return invalid('The guide axis or count is invalid.');
        guides.push({ axis: operation.axis, position: operation.position });
      } else
        guides[operation.index] = { ...guides[operation.index]!, position: operation.position };
    } else if (operation.kind === 'guide.remove') guides.splice(operation.index, 1);
    else if (operation.kind === 'guide.clear') guides.length = 0;
    else return invalid('Unknown profile operation.');
    ui.monitorView = { ...monitor, guides };
  }
  const values = {
    ...snapshot.values,
    [key]: JSON.stringify(key === PROFILE_UI_KEY ? ui : plugins),
  };
  const after = { ...snapshot, values };
  profileEditorPreferences(after);
  validateProfilePluginTransition(snapshot, after);
  return after;
}
