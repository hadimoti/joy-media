import {
  DEFAULT_PROFILE_EDITOR_PREFERENCES,
  ProfileSettingsError,
} from '@joy-media/project-persistence';
import { hasSavedDockLayout, type EditorViewMode } from './dock-layout.js';
import type { WorkspacePresetId } from './panel-metadata.js';
import type { PreviewQuality } from './preview-quality.js';
import type { ShellDirectionPreference } from './shell-direction.js';
import {
  sanitizeMonitorViewOptions,
  mergeMonitorViewOptions,
  type MonitorViewOptions,
} from './monitor/monitor-view-options.js';

export const EDITOR_UI_PREFERENCES_KEY = 'joy-media.editor-ui-preferences.v2';

export interface EditorUiPreferencesV2 {
  readonly version: 2;
  readonly workspacePreset: WorkspacePresetId;
  readonly viewMode: EditorViewMode;
  readonly projectLibrary: {
    readonly view: 'grid' | 'list';
    readonly sort: 'updated-desc' | 'created-desc' | 'name-asc' | 'name-desc';
  };
  readonly assetLibrary: {
    readonly source: 'user' | 'cloud';
    /** Additive fields: legacy source/category keep their original meanings. */
    readonly location?: 'project' | 'library' | 'stock';
    readonly contentOrigin?: 'all' | 'user' | 'cloud';
    readonly mediaKind?: 'all' | 'video' | 'audio' | 'image' | '3d';
    readonly category: 'all' | 'video' | 'audio' | 'image';
    readonly view: 'large' | 'medium' | 'list';
    readonly sort: string;
    readonly collectionByCategory: Readonly<Record<string, string>>;
  };
  readonly audioStudio: {
    readonly workflowId?: string;
    readonly target?: 'browser' | 'worker' | 'cloud';
    readonly deviceId?: string;
    readonly cachePath?: string;
  };
  readonly processFilter: 'active' | 'attention' | 'completed' | 'all';
  readonly jobsFilter: string;
  readonly panelTabs: Readonly<Record<string, string>>;
  readonly disclosures: Readonly<Record<string, boolean>>;
  readonly monitorPreview?: {
    readonly quality: PreviewQuality;
    readonly showAgentStage?: boolean;
  };
  /** The Monitor's View menu (overlays, guides, background); per user, never project data. */
  readonly monitorView?: MonitorViewOptions;
  /** The timeline snapping switch (N). Missing means on. Per user, never project data. */
  readonly timelineSnapping?: boolean;
  /** Legacy field retained when reading and saving older profiles; the shell is always LTR. */
  readonly shellDirection?: ShellDirectionPreference;
}

export interface UiPreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export const DEFAULT_EDITOR_UI_PREFERENCES: EditorUiPreferencesV2 =
  DEFAULT_PROFILE_EDITOR_PREFERENCES;

export function loadEditorUiPreferences(storage: UiPreferenceStorage): EditorUiPreferencesV2 {
  const raw = storage.getItem(EDITOR_UI_PREFERENCES_KEY);
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isEditorUiPreferencesV2(parsed)) {
        const savedQuality = parsed.monitorPreview?.quality;
        // Only the retired renderer preference identifies the old Quarter default.
        // A current explicit Quarter choice must survive reopening and other edits.
        const legacyQuarter =
          savedQuality === 'quarter' &&
          parsed.monitorPreview !== undefined &&
          'renderer' in parsed.monitorPreview;
        const monitorPreview: Record<string, unknown> & { quality: PreviewQuality } = {
          ...parsed.monitorPreview,
          quality: savedQuality === undefined || legacyQuarter ? 'auto' : savedQuality,
        };
        // This known retired setting keeps its established migration; opaque
        // extension fields remain intact when another preference is changed.
        delete monitorPreview.renderer;
        return {
          ...parsed,
          monitorPreview,
          monitorView: sanitizeMonitorViewOptions(parsed.monitorView),
          // Only an explicit false turns snapping off; anything else is the default on.
          timelineSnapping: parsed.timelineSnapping !== false,
        };
      }
    } catch {
      // Fall through to a safe, non-destructive default.
    }
  }

  // A profile with no readable preferences: an older saved choice (the legacy key) is honoured; otherwise the
  // mode is inferred from the saved layouts, so a saved vertical layout is still used (T-D12 round 2).
  const legacyViewMode = storage.getItem('joy-media.view-mode.v1');
  return {
    ...DEFAULT_EDITOR_UI_PREFERENCES,
    viewMode:
      legacyViewMode === 'widescreen' || legacyViewMode === 'vertical'
        ? legacyViewMode
        : inferredViewMode(storage),
  };
}

/**
 * The mode a profile was using, from the layouts it saved: a vertical layout with no widescreen layout means
 * vertical. Otherwise the default (T-D12 round 2).
 */
function inferredViewMode(storage: UiPreferenceStorage): EditorViewMode {
  const hasVertical = hasSavedDockLayout(storage, 'vertical');
  const hasWidescreen = hasSavedDockLayout(storage, 'widescreen');
  return hasVertical && !hasWidescreen ? 'vertical' : DEFAULT_EDITOR_UI_PREFERENCES.viewMode;
}

export function saveEditorUiPreferences(
  storage: UiPreferenceStorage,
  preferences: EditorUiPreferencesV2,
): boolean {
  try {
    storage.setItem(EDITOR_UI_PREFERENCES_KEY, JSON.stringify(preferences));
    return true;
  } catch (error) {
    // Keep the prior Desktop fallback usable without overwriting malformed
    // imported bytes. This preference change is session-only in that case.
    // Stale authority, writer revocation and other storage failures still refuse.
    if (!(error instanceof ProfileSettingsError && error.code === 'PROFILE_INVALID')) throw error;
    return false;
  }
}

export function updateEditorUiPreferences(
  storage: UiPreferenceStorage,
  update: (current: EditorUiPreferencesV2) => EditorUiPreferencesV2,
): EditorUiPreferencesV2 {
  const next = update(loadEditorUiPreferences(storage));
  saveEditorUiPreferences(storage, next);
  return next;
}

export function updateMonitorViewPreferences(
  storage: UiPreferenceStorage,
  previous: MonitorViewOptions,
  requested: MonitorViewOptions,
): {
  readonly options: MonitorViewOptions;
  readonly baseline: MonitorViewOptions;
  readonly persisted: boolean;
} {
  const current = loadEditorUiPreferences(storage);
  const options = mergeMonitorViewOptions(current.monitorView!, previous, requested);
  const persisted = saveEditorUiPreferences(storage, { ...current, monitorView: options });
  // A refused save does not advance the baseline. The next Monitor action can
  // then carry every pending session change into the fresh authority snapshot.
  return { options, baseline: persisted ? options : current.monitorView!, persisted };
}

export function resetEditorUiPreferences(storage: UiPreferenceStorage): EditorUiPreferencesV2 {
  storage.removeItem?.(EDITOR_UI_PREFERENCES_KEY);
  return loadEditorUiPreferences(storage);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEditorUiPreferencesV2(value: unknown): value is EditorUiPreferencesV2 {
  if (!isRecord(value) || value.version !== 2) return false;
  if (
    value.workspacePreset !== 'edit' &&
    value.workspacePreset !== 'enhance' &&
    value.workspacePreset !== 'audio-captions' &&
    value.workspacePreset !== 'automate' &&
    value.workspacePreset !== 'custom'
  )
    return false;
  if (value.viewMode !== 'vertical' && value.viewMode !== 'widescreen') return false;
  if (!isRecord(value.projectLibrary) || !isRecord(value.assetLibrary)) return false;
  if (value.projectLibrary.view !== 'grid' && value.projectLibrary.view !== 'list') return false;
  if (
    value.projectLibrary.sort !== 'updated-desc' &&
    value.projectLibrary.sort !== 'created-desc' &&
    value.projectLibrary.sort !== 'name-asc' &&
    value.projectLibrary.sort !== 'name-desc'
  )
    return false;
  if (value.assetLibrary.source !== 'user' && value.assetLibrary.source !== 'cloud') return false;
  if (
    value.assetLibrary.category !== 'all' &&
    value.assetLibrary.category !== 'video' &&
    value.assetLibrary.category !== 'audio' &&
    value.assetLibrary.category !== 'image'
  )
    return false;
  if (
    value.assetLibrary.view !== 'large' &&
    value.assetLibrary.view !== 'medium' &&
    value.assetLibrary.view !== 'list'
  )
    return false;
  return (
    typeof value.assetLibrary.sort === 'string' &&
    isRecord(value.assetLibrary.collectionByCategory) &&
    isRecord(value.audioStudio) &&
    typeof value.processFilter === 'string' &&
    typeof value.jobsFilter === 'string' &&
    isRecord(value.panelTabs) &&
    isRecord(value.disclosures) &&
    (value.monitorPreview === undefined ||
      (isRecord(value.monitorPreview) &&
        (value.monitorPreview.quality === 'quarter' ||
          value.monitorPreview.quality === 'half' ||
          value.monitorPreview.quality === 'full' ||
          value.monitorPreview.quality === 'auto') &&
        (value.monitorPreview.renderer === undefined ||
          value.monitorPreview.renderer === 'auto' ||
          value.monitorPreview.renderer === 'gpu-worker' ||
          value.monitorPreview.renderer === 'local') &&
        (value.monitorPreview.showAgentStage === undefined ||
          typeof value.monitorPreview.showAgentStage === 'boolean')))
  );
}
