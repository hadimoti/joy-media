import { WORKSPACE_PROFILE_PRESETS } from '@joy-media/project-persistence';
import { VIEW_MODE_KEY, type EditorViewMode, type ViewModeStorage } from './dock-layout.js';
import {
  collapseJoyCodeGroup,
  compactDockLayout,
  dockLayoutForReuse,
  dockLayoutKey,
  legacySeedDockLayout,
  migrateDockLayout,
  serializeDockLayout,
  seedDockLayout,
} from './dock-layout.js';
import type { WorkspacePresetId } from './panel-metadata.js';
import { DEFAULT_EDITOR_UI_PREFERENCES, EDITOR_UI_PREFERENCES_KEY } from './ui-preferences.js';

export interface WorkspacePresetSpec {
  readonly id: WorkspacePresetId;
  readonly label: string;
  readonly description: string;
}

export const WORKSPACE_PRESETS: readonly WorkspacePresetSpec[] = WORKSPACE_PROFILE_PRESETS;

export function workspacePresetLabel(id: WorkspacePresetId): string {
  return WORKSPACE_PRESETS.find((preset) => preset.id === id)?.label ?? 'Edit';
}

/**
 * Separate keys keep each preset and view mode independent.
 *
 * Edit keeps using its established dock-layout key so saved layouts continue
 * to work without copying or deleting them during this migration.
 */
export function workspacePresetLayoutKey(mode: EditorViewMode, preset: WorkspacePresetId): string {
  if (preset === 'edit') return dockLayoutKey(mode);
  return `joy-media.workspace.${preset}.${mode}.v2`;
}

/** Separate compact geometry from the user's full workspace. */
export function compactWorkspaceKeys(mode: EditorViewMode, preset: WorkspacePresetId) {
  const prefix = `joy-media.workspace.compact.${preset}.${mode}.v1`;
  return { backup: `${prefix}.full`, saved: `${prefix}.layout` };
}

export function isCompactWorkspace(
  storage: ViewModeStorage,
  preset: WorkspacePresetId,
  mode: EditorViewMode,
): boolean {
  return storage.getItem(compactWorkspaceKeys(mode, preset).backup) !== null;
}

export function enterCompactWorkspace(
  storage: ViewModeStorage,
  preset: WorkspacePresetId,
  mode: EditorViewMode,
  currentLayout: unknown,
  railVisible: boolean,
): void {
  const keys = compactWorkspaceKeys(mode, preset);
  if (storage.getItem(keys.backup) !== null) return;
  const original = serializeDockLayout(currentLayout);
  const compact = storage.getItem(keys.saved);
  const activeTool =
    preset === 'enhance'
      ? 'effects'
      : preset === 'audio-captions'
        ? 'audio'
        : preset === 'automate'
          ? 'workflows'
          : 'media';
  const seed = compactDockLayout(mode, activeTool, preset === 'automate');
  storage.setItem(keys.backup, original);
  storage.setItem(
    workspacePresetLayoutKey(mode, preset),
    compact ?? serializeDockLayout(railVisible ? seed : collapseJoyCodeGroup(seed)),
  );
}

export function leaveCompactWorkspace(
  storage: ViewModeStorage,
  preset: WorkspacePresetId,
  mode: EditorViewMode,
  currentLayout: unknown,
): boolean {
  const keys = compactWorkspaceKeys(mode, preset);
  const original = storage.getItem(keys.backup);
  if (original === null) return false;
  storage.setItem(keys.saved, serializeDockLayout(currentLayout));
  storage.setItem(workspacePresetLayoutKey(mode, preset), original);
  storage.removeItem(keys.backup);
  return true;
}

/** A closed rail's last measured width is retained for reopening. */
export function joyCodeWidthKey(
  mode: EditorViewMode,
  preset: WorkspacePresetId,
  compact = false,
): string {
  return `joy-media.joy-code-width.${preset}.${mode}.v1${compact ? '.compact' : ''}`;
}

/**
 * The mode and preset Reset Workspace applies. They are the preference defaults, so the layout on screen and
 * the saved preferences agree (T-D12 round 2).
 */
export function resetWorkspaceTarget(): {
  readonly mode: EditorViewMode;
  readonly preset: WorkspacePresetId;
} {
  return {
    mode: DEFAULT_EDITOR_UI_PREFERENCES.viewMode,
    preset: DEFAULT_EDITOR_UI_PREFERENCES.workspacePreset,
  };
}

/** One recoverable snapshot is retained before a reset. */
export const WORKSPACE_RESET_SNAPSHOT_KEY = 'joy-media.workspace.reset-snapshot.v1';

function resetSnapshotKeys(): string[] {
  return [
    EDITOR_UI_PREFERENCES_KEY,
    VIEW_MODE_KEY,
    ...(['vertical', 'widescreen'] as const).flatMap((mode) =>
      WORKSPACE_PRESETS.flatMap((preset) => [
        workspacePresetLayoutKey(mode, preset.id),
        joyCodeWidthKey(mode, preset.id),
        joyCodeWidthKey(mode, preset.id, true),
        compactWorkspaceKeys(mode, preset.id).backup,
        compactWorkspaceKeys(mode, preset.id).saved,
      ]),
    ),
  ];
}

export function restoreWorkspaceResetSnapshot(storage: ViewModeStorage): boolean {
  const raw = storage.getItem(WORKSPACE_RESET_SNAPSHOT_KEY);
  if (raw === null) return false;
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(raw);
  } catch {
    return false;
  }
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
  const values = snapshot as Record<string, unknown>;
  const keys = resetSnapshotKeys();
  if (!keys.every((key) => values[key] === null || typeof values[key] === 'string')) return false;
  // Restore the authority-backed preference first. A refusal leaves geometry untouched.
  const prefs = values[EDITOR_UI_PREFERENCES_KEY];
  if (typeof prefs === 'string') storage.setItem(EDITOR_UI_PREFERENCES_KEY, prefs);
  else storage.removeItem(EDITOR_UI_PREFERENCES_KEY);
  for (const key of keys.slice(1)) {
    const value = values[key];
    if (typeof value === 'string') storage.setItem(key, value);
    else storage.removeItem(key);
  }
  return true;
}

/** Commit actual defaults before clearing geometry; an authority refusal leaves all layouts intact. */
export function resetWorkspaceStorage(storage: ViewModeStorage): {
  readonly mode: EditorViewMode;
  readonly preset: WorkspacePresetId;
} {
  // Do not remove the authority record: its imported legacy default may differ
  // from Reset Workspace's deliberate widescreen/Edit target. This direct write
  // must succeed before any geometry is removed, including on a malformed profile.
  const previousSnapshot = storage.getItem(WORKSPACE_RESET_SNAPSHOT_KEY);
  const snapshot = Object.fromEntries(
    resetSnapshotKeys().map((key) => [
      key,
      key === EDITOR_UI_PREFERENCES_KEY && storage.peekItem !== undefined
        ? storage.peekItem(key)
        : storage.getItem(key),
    ]),
  );
  storage.setItem(WORKSPACE_RESET_SNAPSHOT_KEY, JSON.stringify(snapshot));
  try {
    storage.setItem(EDITOR_UI_PREFERENCES_KEY, JSON.stringify(DEFAULT_EDITOR_UI_PREFERENCES));
  } catch (error) {
    if (previousSnapshot === null) storage.removeItem(WORKSPACE_RESET_SNAPSHOT_KEY);
    else storage.setItem(WORKSPACE_RESET_SNAPSHOT_KEY, previousSnapshot);
    throw error;
  }
  for (const mode of ['vertical', 'widescreen'] as const) {
    for (const preset of WORKSPACE_PRESETS) {
      storage.removeItem(workspacePresetLayoutKey(mode, preset.id));
      storage.removeItem(joyCodeWidthKey(mode, preset.id));
      storage.removeItem(joyCodeWidthKey(mode, preset.id, true));
      storage.removeItem(compactWorkspaceKeys(mode, preset.id).backup);
      storage.removeItem(compactWorkspaceKeys(mode, preset.id).saved);
    }
  }
  storage.removeItem(VIEW_MODE_KEY);
  return resetWorkspaceTarget();
}

/** Persists one dock layout under the owning preset's key for that view mode. */
export function persistWorkspacePresetLayout(
  storage: ViewModeStorage,
  preset: WorkspacePresetId,
  mode: EditorViewMode,
  layout: unknown,
): string {
  const key = workspacePresetLayoutKey(mode, preset);
  storage.setItem(key, serializeDockLayout(layout));
  return key;
}

function workspacePresetLayoutFromSeed(
  preset: WorkspacePresetId,
  mode: EditorViewMode,
  legacy: boolean,
): unknown {
  const layout = structuredClone(legacy ? legacySeedDockLayout(mode) : seedDockLayout(mode));
  if (preset === 'edit' || preset === 'custom') return layout;

  const activeByGroup: Record<string, string> =
    preset === 'enhance'
      ? {
          browser: 'effects',
          context: 'inspector',
          'monitor-row': 'monitor',
          'monitor-col': 'monitor',
        }
      : preset === 'audio-captions'
        ? {
            browser: 'captions',
            context: 'audio',
            'monitor-row': 'monitor',
            'monitor-col': 'monitor',
          }
        : {
            browser: 'media',
            // Automate is Joy Code, Workflows and Jobs: Workflows comes up first, Joy Code sits beside it.
            context: 'workflows',
            'monitor-row': 'monitor',
            'monitor-col': 'monitor',
            'agent-col': 'agent',
          };

  const visit = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const record = value as Record<string, unknown>;
    const data = record.data;
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      const group = data as Record<string, unknown>;
      // The Automate workspace names Workflows, so it carries a Workflows tab next to Jobs (the default dock keeps
      // it out, as an on-demand panel in the View menu).
      if (
        preset === 'automate' &&
        group.id === 'context' &&
        Array.isArray(group.views) &&
        !group.views.includes('workflows')
      ) {
        const jobsIndex = group.views.indexOf('jobs');
        const at = jobsIndex < 0 ? group.views.length : jobsIndex;
        group.views = [...group.views.slice(0, at), 'workflows', ...group.views.slice(at)];
      }
      if (typeof group.id === 'string' && activeByGroup[group.id] !== undefined) {
        const requested = activeByGroup[group.id];
        const views = Array.isArray(group.views) ? group.views : [];
        if (views.includes(requested)) group.activeView = requested;
      }
    }
    Object.values(record).forEach(visit);
  };
  visit(layout);
  return layout;
}

export function workspacePresetLayout(preset: WorkspacePresetId, mode: EditorViewMode): unknown {
  return workspacePresetLayoutFromSeed(preset, mode, false);
}

/** New workspaces begin with Joy Code visible; saved closures remain durable. */
export function firstRunWorkspaceLayout(preset: WorkspacePresetId, mode: EditorViewMode): unknown {
  return preset === 'edit' ? seedDockLayout(mode) : workspacePresetLayout(preset, mode);
}

export interface WorkspaceLayoutPlan {
  /** The layout to hand to Dockview. */
  readonly layout: unknown;
  /** True when the layout came from the user's own saved dock layout. */
  readonly restored: boolean;
  /** The storage key the layout is saved under. */
  readonly key: string;
}

type JsonObject = Record<string, unknown>;
function jsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameJson(value, b[index]))
    );
  }
  if (jsonObject(a) || jsonObject(b)) {
    if (!jsonObject(a) || !jsonObject(b)) return false;
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    return (
      ak.length === bk.length &&
      ak.every((key, index) => key === bk[index] && sameJson(a[key], b[key]))
    );
  }
  return a === b;
}

/**
 * Match the old Dockview factory serialization, not just its visual shape.
 * Runtime dimensions are generated by Dockview's per-sibling rounding and
 * final residual distribution. Constraint-clamped or unknown states fail closed.
 */
export function matchesSerializedLegacyFactory(
  saved: unknown,
  seed: unknown,
  preset: WorkspacePresetId,
  mode: EditorViewMode,
): boolean {
  const expected = dockLayoutForReuse(migrateDockLayout(seed, true));
  if (
    !jsonObject(saved) ||
    !jsonObject(expected) ||
    !jsonObject(saved.grid) ||
    !jsonObject(expected.grid) ||
    !jsonObject(saved.panels) ||
    !jsonObject(expected.panels)
  )
    return false;
  const savedTop = { ...saved };
  const expectedTop = { ...expected };
  delete savedTop.grid;
  delete savedTop.panels;
  delete expectedTop.grid;
  delete expectedTop.panels;
  if (!sameJson(savedTop, expectedTop) || !sameJson(saved.panels, expected.panels)) return false;
  const gridKeys = Object.keys(saved.grid).sort();
  if (!sameJson(gridKeys, Object.keys(expected.grid).sort())) return false;
  const width = saved.grid.width;
  const height = saved.grid.height;
  const orientation = saved.grid.orientation;
  if (
    orientation !== expected.grid.orientation ||
    (orientation !== 'HORIZONTAL' && orientation !== 'VERTICAL') ||
    typeof width !== 'number' ||
    !Number.isSafeInteger(width) ||
    width < 256 ||
    typeof height !== 'number' ||
    !Number.isSafeInteger(height) ||
    height < 216
  )
    return false;
  const actualRoot = saved.grid.root;
  const expectedRoot = expected.grid.root;
  if (
    !jsonObject(actualRoot) ||
    !jsonObject(expectedRoot) ||
    actualRoot.size !== (orientation === 'HORIZONTAL' ? height : width)
  )
    return false;

  // Dockview 4.13.1 Splitview.layout uses saved proportions, Math.round and
  // last-sibling residual distribution. Reopening a factory save can therefore
  // differ from a direct factory seed by a pixel. Replay only exact,
  // characterized factory resize origins; do not accept a general tolerance.
  const scaleNode = (
    reference: unknown,
    w: number,
    h: number,
    horizontal: boolean,
  ): JsonObject | undefined => {
    if (
      !jsonObject(reference) ||
      !Number.isSafeInteger(w) ||
      !Number.isSafeInteger(h) ||
      w <= 0 ||
      h <= 0
    )
      return undefined;
    const size = horizontal ? h : w;
    if (reference.type === 'leaf') return { ...reference, size };
    if (
      reference.type !== 'branch' ||
      !Array.isArray(reference.data) ||
      reference.data.length === 0
    )
      return undefined;
    const dimension = horizontal ? w : h;
    const children = reference.data;
    const sizes = children.map((child) => (jsonObject(child) ? child.size : undefined));
    if (!sizes.every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0))
      return undefined;
    const total = (sizes as number[]).reduce((sum, value) => sum + value, 0);
    const rounded = (sizes as number[]).map((value) => Math.round((value * dimension) / total));
    const last = rounded.length - 1;
    rounded[last] = rounded[last]! + dimension - rounded.reduce((sum, value) => sum + value, 0);
    const scaled: JsonObject[] = [];
    for (const [index, child] of children.entries()) {
      const extent = rounded[index]!;
      // A constraint-clamped layout is not proven to be a factory save.
      if (extent <= (horizontal ? 64 : 72)) return undefined;
      const next = scaleNode(child, horizontal ? extent : w, horizontal ? h : extent, !horizontal);
      if (next === undefined) return undefined;
      scaled.push(next);
    }
    return { ...reference, size, data: scaled };
  };
  const horizontal = orientation === 'HORIZONTAL';
  const directlyScaled = scaleNode(expectedRoot, width, height, horizontal);
  if (directlyScaled !== undefined && sameJson(actualRoot, directlyScaled)) return true;

  // These two-step paths are restricted to exact preset/mode and target
  // dimensions captured from the installed legacy factory, not a tolerance
  // or general replay across all monitor sizes. Legacy saves have no factory
  // provenance bit; byte-identical factory and manual geometry cannot be
  // distinguished. Keep the exact original in the recovery slot and do not
  // widen recognition beyond these characterized signatures.
  const characterizedOrigins: readonly (readonly [number, number])[] =
    mode === 'vertical' &&
    width === 1332 &&
    height === 704 &&
    (preset === 'edit' || preset === 'enhance' || preset === 'audio-captions')
      ? [[1506, 762]]
      : mode === 'widescreen' && preset === 'automate' && width === 1518 && height === 774
        ? [[1332, 704]]
        : [];
  for (const [originWidth, originHeight] of characterizedOrigins) {
    if (originWidth === width && originHeight === height) continue;
    const intermediate = scaleNode(expectedRoot, originWidth, originHeight, horizontal);
    if (intermediate === undefined) continue;
    const replayed = scaleNode(intermediate, width, height, horizontal);
    if (replayed !== undefined && sameJson(actualRoot, replayed)) return true;
  }
  return false;
}

/**
 * Which layout the editor opens with.
 *
 * A saved layout always wins: the user's own docking is never replaced by the
 * first-run default. Only when nothing is saved does the first-run layout apply.
 */
export function planWorkspaceLayout(
  storage: ViewModeStorage,
  preset: WorkspacePresetId,
  mode: EditorViewMode,
): WorkspaceLayoutPlan {
  const key = workspacePresetLayoutKey(mode, preset);
  const saved = storage.getItem(key);
  if (saved === null)
    return { key, layout: firstRunWorkspaceLayout(preset, mode), restored: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(saved);
  } catch {
    // If the recovery copy cannot be written, keep the original and surface
    // the storage error instead of destroying the only remaining bytes.
    const recoveryKey = `${key}.unreadable`;
    if (storage.getItem(recoveryKey) === null) storage.setItem(recoveryKey, saved);
    storage.removeItem(key);
    return { key, layout: firstRunWorkspaceLayout(preset, mode), restored: false };
  }

  const oldSeed = workspacePresetLayoutFromSeed(preset, mode, true);
  const legacy = preset === 'automate' ? oldSeed : collapseJoyCodeGroup(oldSeed);
  // Exact matching is intentionally conservative until real legacy
  // Dockview serializations have been independently characterized.
  if (preset !== 'custom' && matchesSerializedLegacyFactory(parsed, legacy, preset, mode)) {
    const backupKey = `${key}.pre-ui01`;
    const previousBackup = storage.getItem(backupKey);
    if (previousBackup !== null && previousBackup !== saved)
      return { key, layout: migrateDockLayout(parsed, true), restored: true };
    if (previousBackup === null) storage.setItem(backupKey, saved);
    const replacement = firstRunWorkspaceLayout(preset, mode);
    return {
      key,
      layout: preset === 'automate' ? replacement : collapseJoyCodeGroup(replacement),
      restored: true,
    };
  }
  // Keep the saved geometry for classification and recovery. The editor
  // applies current constraints only when it loads the layout into Dockview.
  return { key, layout: migrateDockLayout(parsed, true), restored: true };
}
