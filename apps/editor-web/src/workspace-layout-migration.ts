import {
  DOCK_LAYOUT_KEY,
  dockLayoutForReuse,
  dockLayoutKey,
  migrateDockLayout,
  type EditorViewMode,
  type ViewModeStorage,
} from './dock-layout.js';
import type { WorkspacePresetId } from './panel-metadata.js';
import {
  PANEL_IDS,
  recoverWorkspaceLayout,
  WORKSPACE_STORAGE_KEY,
  type PanelId,
} from './workspace.js';
import {
  compactWorkspaceKeys,
  WORKSPACE_PRESETS,
  WORKSPACE_RESET_SNAPSHOT_KEY,
  workspacePresetLayoutKey,
} from './workspace-presets.js';

export const WORKSPACE_MIGRATION_VERSION = 'v116-1' as const;
export const WORKSPACE_MIGRATION_STATE_KEY = 'joy-media.workspace.migration.v116.state';

const MODES: readonly EditorViewMode[] = ['widescreen', 'vertical'];
const LEGACY_EDIT_VERSIONS: readonly number[] = [11, 10, 9, 8];
const LEGACY_SINGLE_EDIT_KEYS: readonly string[] = [
  'joy-media.dockview.v11',
  'joy-media.dockview.v10',
  'joy-media.dockview.v9',
  DOCK_LAYOUT_KEY,
];

export type WorkspaceMigrationForm =
  | 'edit'
  | 'preset'
  | 'compact-backup'
  | 'compact-saved'
  | 'reset-snapshot'
  | 'workspace-preference'
  | 'legacy-edit'
  | 'legacy-preset';

export interface WorkspaceMigrationEntryRecord {
  readonly form: WorkspaceMigrationForm;
  readonly targetKey: string;
  readonly sourceKey: string;
  readonly backupKey: string;
  readonly migratedRaw: string;
  readonly retiredSourceKey: boolean;
}

export interface WorkspaceMigrationManifest {
  readonly version: typeof WORKSPACE_MIGRATION_VERSION;
  readonly entries: readonly WorkspaceMigrationEntryRecord[];
}

export interface WorkspaceMigrationFailure {
  readonly key: string;
  readonly form: WorkspaceMigrationForm;
  readonly reason: string;
  readonly recoveryKey?: string;
  readonly recoveryVerified?: boolean;
}

export interface WorkspaceMigrationReport {
  readonly version: typeof WORKSPACE_MIGRATION_VERSION;
  readonly changed: boolean;
  readonly migratedKeys: readonly string[];
  readonly retiredKeys: readonly string[];
  readonly skippedKeys: readonly string[];
  readonly recoveryKeys: readonly string[];
  readonly failures: readonly WorkspaceMigrationFailure[];
}

export interface WorkspaceMigrationRollbackReport {
  readonly rolledBack: boolean;
  readonly restoredKeys: readonly string[];
  readonly preservedPostMigrationKeys: readonly string[];
  readonly failures: readonly WorkspaceMigrationFailure[];
}

export function workspaceMigrationBackupKey(key: string): string {
  return `${key}.v116-backup`;
}

export function workspaceMigrationPostSaveKey(key: string): string {
  return `${key}.v116-post-save`;
}

export function workspaceRecoverySlotKey(key: string): string {
  return `${key}.unreadable`;
}

export function readWorkspaceRecoverySlot(storage: ViewModeStorage, key: string): string | null {
  return storage.getItem(workspaceRecoverySlotKey(key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function legacyDockviewEditKey(mode: EditorViewMode, version: number): string {
  return `joy-media.dockview.${mode}.v${version}`;
}

function legacyEditLayoutKey(mode: EditorViewMode, version: number): string {
  return `joy-media.dock-layout.${mode}.v${version}`;
}

function legacyPresetLayoutKey(mode: EditorViewMode, preset: WorkspacePresetId): string {
  return `joy-media.workspace.${preset}.${mode}.v1`;
}

function writeAndVerify(storage: ViewModeStorage, key: string, value: string | null): void {
  if (value === null) storage.removeItem(key);
  else storage.setItem(key, value);
  const readBack = storage.getItem(key);
  if (readBack !== value) {
    throw new Error(`Storage readback verification failed for ${key}`);
  }
}

function archiveMalformedCompactLayout(
  storage: ViewModeStorage,
  key: string,
  raw: string,
): { readonly recoveryKey: string; readonly verified: boolean; readonly error?: string } {
  const recoveryKey = workspaceRecoverySlotKey(key);
  const existing = storage.getItem(recoveryKey);
  if (existing === raw) {
    return { recoveryKey, verified: true };
  }
  if (existing !== null) {
    return {
      recoveryKey,
      verified: false,
      error: `Verified recovery slot ${recoveryKey} already holds different saved bytes.`,
    };
  }
  try {
    writeAndVerify(storage, recoveryKey, raw);
    return { recoveryKey, verified: true };
  } catch (error) {
    return {
      recoveryKey,
      verified: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Retires a malformed compact layout slot ONLY after archiving and readback-verifying
 * the exact original bytes in its `.unreadable` recovery slot.
 */
export function retireMalformedCompactLayout(
  storage: ViewModeStorage,
  key: string,
): { readonly retired: boolean; readonly recoveryKey: string } {
  const recoveryKey = workspaceRecoverySlotKey(key);
  const raw = storage.getItem(key);
  if (raw === null) return { retired: false, recoveryKey };
  const archived = archiveMalformedCompactLayout(storage, key, raw);
  if (!archived.verified) {
    throw new Error(
      archived.error ?? `Unable to verify recovery slot ${recoveryKey} before retiring ${key}.`,
    );
  }
  writeAndVerify(storage, key, null);
  return { retired: true, recoveryKey };
}

function collectReachableViewIds(layout: unknown): Set<string> {
  const views = new Set<string>();
  const visitGroupData = (data: unknown): void => {
    if (!isRecord(data) || !Array.isArray(data.views)) return;
    for (const id of data.views) {
      if (typeof id === 'string') views.add(id);
    }
  };
  const visitGrid = (node: unknown): void => {
    if (!isRecord(node)) return;
    if (node.type === 'leaf') {
      visitGroupData(node.data);
      return;
    }
    if (node.type === 'branch' && Array.isArray(node.data)) {
      for (const child of node.data) visitGrid(child);
    }
  };
  if (!isRecord(layout)) return views;
  if (isRecord(layout.grid)) visitGrid(layout.grid.root);
  for (const field of ['floatingGroups', 'popoutGroups'] as const) {
    const groups = layout[field];
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (isRecord(group)) visitGroupData(group.data);
    }
  }
  return views;
}

/**
 * Migrates a single parsed Dockview layout object while preserving user proportions,
 * floating/popout groups, active tabs, and all reachable tabs (including jobs, flow,
 * workflows, automate, and unknown custom panels).
 */
export function migrateSavedWorkspaceLayout(parsed: unknown): unknown | undefined {
  if (!isRecord(parsed) || !isRecord(parsed.grid) || !isRecord(parsed.panels)) {
    return undefined;
  }
  const migrated = migrateDockLayout(structuredClone(parsed), true);
  if (!isRecord(migrated) || !isRecord(migrated.panels)) return undefined;

  // Ensure every non-retired panel entry referenced by any grid/floating/popout group
  // (including custom/unknown tabs or automation tabs) remains backed in panels.
  const originalPanels = parsed.panels;
  const nextPanels: Record<string, unknown> = { ...migrated.panels };
  for (const viewId of collectReachableViewIds(migrated)) {
    if (nextPanels[viewId] === undefined && isRecord(originalPanels[viewId])) {
      nextPanels[viewId] = structuredClone(originalPanels[viewId]);
    }
  }
  const candidate = { ...migrated, panels: nextPanels };
  if (dockLayoutForReuse(candidate) === undefined) return undefined;
  return candidate;
}

function isLayoutSnapshotKey(key: string): boolean {
  for (const mode of MODES) {
    for (const preset of WORKSPACE_PRESETS) {
      const compact = compactWorkspaceKeys(mode, preset.id);
      if (
        key === workspacePresetLayoutKey(mode, preset.id) ||
        key === compact.backup ||
        key === compact.saved
      ) {
        return true;
      }
    }
  }
  return false;
}

function isCompactLayoutKey(key: string): boolean {
  for (const mode of MODES) {
    for (const preset of WORKSPACE_PRESETS) {
      const compact = compactWorkspaceKeys(mode, preset.id);
      if (key === compact.backup || key === compact.saved) return true;
    }
  }
  return false;
}

interface ResetSnapshotMigrationResult {
  readonly payload: string;
  readonly migratedEmbeddedKeys: readonly string[];
  readonly recoveryKeys: readonly string[];
}

function migrateResetSnapshotPayload(
  raw: string,
  storage: ViewModeStorage,
): ResetSnapshotMigrationResult | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const next: Record<string, unknown> = { ...parsed };
  const migratedEmbeddedKeys: string[] = [];
  const recoveryKeys: string[] = [];

  for (const [key, value] of Object.entries(parsed)) {
    if (!isLayoutSnapshotKey(key) || typeof value !== 'string') continue;
    let parsedLayout: unknown;
    try {
      parsedLayout = JSON.parse(value);
    } catch {
      // Preserve unreadable embedded slot bytes intact; archive malformed compact slots to recovery.
      if (isCompactLayoutKey(key)) {
        const archived = archiveMalformedCompactLayout(storage, key, value);
        if (archived.verified) recoveryKeys.push(archived.recoveryKey);
      }
      continue;
    }
    const migratedLayout = migrateSavedWorkspaceLayout(parsedLayout);
    if (migratedLayout === undefined) {
      if (isCompactLayoutKey(key)) {
        const archived = archiveMalformedCompactLayout(storage, key, value);
        if (archived.verified) recoveryKeys.push(archived.recoveryKey);
      }
      continue;
    }
    next[key] = JSON.stringify(migratedLayout);
    migratedEmbeddedKeys.push(key);
  }
  return {
    payload: JSON.stringify(next),
    migratedEmbeddedKeys,
    recoveryKeys,
  };
}

function validateReadBackLayout(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw);
    return dockLayoutForReuse(parsed) !== undefined;
  } catch {
    return false;
  }
}

function isRecoverableWorkspacePreference(parsed: unknown): boolean {
  if (!isRecord(parsed)) return false;
  if ((parsed.version !== 1 && parsed.version !== 2) || !Array.isArray(parsed.panels)) {
    return false;
  }
  const panels = parsed.panels;
  const required = PANEL_IDS.filter(
    (id) => id !== 'shot-board' && (parsed.version === 2 || id !== 'scene3d'),
  );
  return (
    new Set(panels).size === panels.length &&
    required.every((id) => panels.includes(id)) &&
    panels.every(
      (id) =>
        id === 'motion' ||
        id === 'shot-board' ||
        required.includes(id as (typeof required)[number]),
    )
  );
}

function validateReadBackWorkspacePreference(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return false;
    return (
      parsed.version === 2 &&
      Array.isArray(parsed.panels) &&
      parsed.panels.length === PANEL_IDS.length &&
      new Set(parsed.panels).size === PANEL_IDS.length &&
      parsed.panels.every(
        (panel) => typeof panel === 'string' && PANEL_IDS.includes(panel as PanelId),
      )
    );
  } catch {
    return false;
  }
}

function validateReadBackSnapshot(raw: string, migratedEmbeddedKeys: readonly string[]): boolean {
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return false;
    const migratedSet = new Set(migratedEmbeddedKeys);
    for (const [key, value] of Object.entries(parsed)) {
      if (value !== null && typeof value !== 'string') return false;
      if (migratedSet.has(key)) {
        if (typeof value !== 'string' || !validateReadBackLayout(value)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function loadMigrationManifest(storage: ViewModeStorage): WorkspaceMigrationManifest | undefined {
  const raw = storage.getItem(WORKSPACE_MIGRATION_STATE_KEY);
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed.version !== WORKSPACE_MIGRATION_VERSION ||
      !Array.isArray(parsed.entries)
    ) {
      return undefined;
    }
    return parsed as unknown as WorkspaceMigrationManifest;
  } catch {
    return undefined;
  }
}

interface MigrationTarget {
  readonly form: WorkspaceMigrationForm;
  readonly sourceKey: string;
  readonly targetKey: string;
  readonly retireSource: boolean;
}

function enumerateMigrationTargets(): readonly MigrationTarget[] {
  const targets: MigrationTarget[] = [];

  // 1a. Real per-mode legacy Dockview edit keys (v11 -> v8) promoted to current v12 key when target is absent.
  for (const mode of MODES) {
    const targetKey = dockLayoutKey(mode);
    for (const version of LEGACY_EDIT_VERSIONS) {
      targets.push({
        form: 'legacy-edit',
        sourceKey: legacyDockviewEditKey(mode, version),
        targetKey,
        retireSource: true,
      });
    }
  }

  // 1b. Legacy single-key Dockview edit saves (joy-media.dockview.v11..v8) promoted to vertical when absent.
  for (const singleKey of LEGACY_SINGLE_EDIT_KEYS) {
    targets.push({
      form: 'legacy-edit',
      sourceKey: singleKey,
      targetKey: dockLayoutKey('vertical'),
      retireSource: true,
    });
  }

  // 1c. Legacy dock-layout alias keys (v11 -> v8) preserved for backward compatibility.
  for (const mode of MODES) {
    const targetKey = dockLayoutKey(mode);
    for (const version of LEGACY_EDIT_VERSIONS) {
      targets.push({
        form: 'legacy-edit',
        sourceKey: legacyEditLayoutKey(mode, version),
        targetKey,
        retireSource: true,
      });
    }
  }

  // 2. Legacy non-edit preset v1 keys promoted to current v2 key only when target is absent.
  for (const mode of MODES) {
    for (const preset of WORKSPACE_PRESETS) {
      if (preset.id === 'edit') continue;
      targets.push({
        form: 'legacy-preset',
        sourceKey: legacyPresetLayoutKey(mode, preset.id),
        targetKey: workspacePresetLayoutKey(mode, preset.id),
        retireSource: true,
      });
    }
  }

  // 3. Current edit + non-edit presets + compact backups + compact saved layouts.
  for (const mode of MODES) {
    for (const preset of WORKSPACE_PRESETS) {
      const key = workspacePresetLayoutKey(mode, preset.id);
      targets.push({
        form: preset.id === 'edit' ? 'edit' : 'preset',
        sourceKey: key,
        targetKey: key,
        retireSource: false,
      });
      const compact = compactWorkspaceKeys(mode, preset.id);
      targets.push({
        form: 'compact-backup',
        sourceKey: compact.backup,
        targetKey: compact.backup,
        retireSource: false,
      });
      targets.push({
        form: 'compact-saved',
        sourceKey: compact.saved,
        targetKey: compact.saved,
        retireSource: false,
      });
    }
  }

  // 4. Workspace panel-order preference key (workspace.ts:70-108).
  targets.push({
    form: 'workspace-preference',
    sourceKey: WORKSPACE_STORAGE_KEY,
    targetKey: WORKSPACE_STORAGE_KEY,
    retireSource: false,
  });

  // 5. Reset snapshot containing all workspace keys.
  targets.push({
    form: 'reset-snapshot',
    sourceKey: WORKSPACE_RESET_SNAPSHOT_KEY,
    targetKey: WORKSPACE_RESET_SNAPSHOT_KEY,
    retireSource: false,
  });

  return targets;
}

/**
 * Reversibly migrates every saved workspace form (both edit orientations, legacy single-key
 * and per-mode Dockview keys, non-edit presets, compact backups/saved layouts with verified
 * `.unreadable` recovery slots for malformed payloads, floating/popout groups, active tabs,
 * workspace panel-order preferences, and reset snapshots).
 *
 * - Writes + reads back and validates every migrated payload before retiring any legacy key.
 * - Strictly idempotent when run repeatedly.
 * - Preserves readable pre-migration state untouched on parse, write, or readback failure.
 */
export function migrateAllSavedWorkspaces(storage: ViewModeStorage): WorkspaceMigrationReport {
  const existingManifest = loadMigrationManifest(storage);
  const manifestByTarget = new Map<string, WorkspaceMigrationEntryRecord>(
    (existingManifest?.entries ?? []).map((entry) => [entry.targetKey, entry]),
  );

  const migratedKeys: string[] = [];
  const retiredKeys: string[] = [];
  const skippedKeys: string[] = [];
  const recoveryKeys: string[] = [];
  const failures: WorkspaceMigrationFailure[] = [];

  for (const target of enumerateMigrationTargets()) {
    const sourceRaw = storage.getItem(target.sourceKey);
    if (sourceRaw === null) continue;

    // Never clobber an existing target key when promoting a legacy key.
    if (target.retireSource && storage.getItem(target.targetKey) !== null) {
      skippedKeys.push(target.sourceKey);
      continue;
    }

    let nextRaw: string | undefined;
    let migratedEmbeddedKeys: readonly string[] = [];

    if (target.form === 'reset-snapshot') {
      const result = migrateResetSnapshotPayload(sourceRaw, storage);
      if (result === undefined) {
        failures.push({
          key: target.sourceKey,
          form: target.form,
          reason: 'Malformed reset snapshot JSON; original value preserved untouched.',
        });
        continue;
      }
      nextRaw = result.payload;
      migratedEmbeddedKeys = result.migratedEmbeddedKeys;
      for (const recKey of result.recoveryKeys) {
        if (!recoveryKeys.includes(recKey)) recoveryKeys.push(recKey);
      }
    } else if (target.form === 'workspace-preference') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(sourceRaw);
      } catch {
        failures.push({
          key: target.sourceKey,
          form: target.form,
          reason: 'Malformed workspace preference JSON; original value preserved untouched.',
        });
        continue;
      }
      if (!isRecoverableWorkspacePreference(parsed)) {
        failures.push({
          key: target.sourceKey,
          form: target.form,
          reason: 'Unrecognized workspace preference schema; original value preserved untouched.',
        });
        continue;
      }
      nextRaw = JSON.stringify(recoverWorkspaceLayout(parsed));
    } else {
      const isCompact = target.form === 'compact-backup' || target.form === 'compact-saved';
      let parsed: unknown;
      try {
        parsed = JSON.parse(sourceRaw);
      } catch {
        if (isCompact) {
          const archived = archiveMalformedCompactLayout(storage, target.sourceKey, sourceRaw);
          if (archived.verified && !recoveryKeys.includes(archived.recoveryKey)) {
            recoveryKeys.push(archived.recoveryKey);
          }
          failures.push({
            key: target.sourceKey,
            form: target.form,
            reason: archived.verified
              ? 'Malformed compact layout JSON; original value preserved and archived to verified recovery slot.'
              : `Malformed compact layout JSON; original value preserved (${archived.error ?? 'recovery slot unavailable'}).`,
            recoveryKey: archived.recoveryKey,
            recoveryVerified: archived.verified,
          });
        } else {
          failures.push({
            key: target.sourceKey,
            form: target.form,
            reason: 'Malformed layout JSON; original value preserved untouched.',
          });
        }
        continue;
      }
      const migratedObj = migrateSavedWorkspaceLayout(parsed);
      if (migratedObj === undefined) {
        if (isCompact) {
          const archived = archiveMalformedCompactLayout(storage, target.sourceKey, sourceRaw);
          if (archived.verified && !recoveryKeys.includes(archived.recoveryKey)) {
            recoveryKeys.push(archived.recoveryKey);
          }
          failures.push({
            key: target.sourceKey,
            form: target.form,
            reason: archived.verified
              ? 'Invalid compact Dockview layout structure; original value preserved and archived to verified recovery slot.'
              : `Invalid compact Dockview layout structure; original value preserved (${archived.error ?? 'recovery slot unavailable'}).`,
            recoveryKey: archived.recoveryKey,
            recoveryVerified: archived.verified,
          });
        } else {
          failures.push({
            key: target.sourceKey,
            form: target.form,
            reason: 'Invalid Dockview layout structure; original value preserved untouched.',
          });
        }
        continue;
      }
      nextRaw = JSON.stringify(migratedObj);
    }

    // Strict idempotency: skip if in-place value is already identical.
    if (!target.retireSource && nextRaw === sourceRaw) {
      skippedKeys.push(target.targetKey);
      continue;
    }

    const backupKey = workspaceMigrationBackupKey(target.sourceKey);
    const previousBackup = storage.getItem(backupKey);
    const previousTarget = storage.getItem(target.targetKey);

    try {
      // 1. Persist pre-migration backup first (preserve earliest backup if already recorded).
      if (previousBackup === null) {
        writeAndVerify(storage, backupKey, sourceRaw);
      }

      // 2. Write migrated payload to target key and immediately read back + validate.
      writeAndVerify(storage, target.targetKey, nextRaw);
      const readBack = storage.getItem(target.targetKey);
      const valid =
        readBack !== null &&
        (target.form === 'reset-snapshot'
          ? validateReadBackSnapshot(readBack, migratedEmbeddedKeys)
          : target.form === 'workspace-preference'
            ? validateReadBackWorkspacePreference(readBack)
            : validateReadBackLayout(readBack));
      if (!valid) {
        throw new Error(`Migrated readback validation failed for ${target.targetKey}`);
      }

      // 3. Only retire old source key after verified target write & readback succeed.
      if (target.retireSource) {
        writeAndVerify(storage, target.sourceKey, null);
        retiredKeys.push(target.sourceKey);
      }

      migratedKeys.push(target.targetKey);
      manifestByTarget.set(target.targetKey, {
        form: target.form,
        targetKey: target.targetKey,
        sourceKey: target.sourceKey,
        backupKey,
        migratedRaw: nextRaw,
        retiredSourceKey: target.retireSource,
      });
    } catch (error) {
      // Fail closed: restore target key so readable old state stays intact.
      try {
        if (storage.getItem(target.targetKey) !== previousTarget) {
          if (previousTarget === null) storage.removeItem(target.targetKey);
          else storage.setItem(target.targetKey, previousTarget);
        }
      } catch {
        // Best-effort rollback of partial write.
      }
      failures.push({
        key: target.sourceKey,
        form: target.form,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (migratedKeys.length > 0) {
    const nextManifest: WorkspaceMigrationManifest = {
      version: WORKSPACE_MIGRATION_VERSION,
      entries: [...manifestByTarget.values()],
    };
    try {
      writeAndVerify(storage, WORKSPACE_MIGRATION_STATE_KEY, JSON.stringify(nextManifest));
    } catch (error) {
      failures.push({
        key: WORKSPACE_MIGRATION_STATE_KEY,
        form: 'edit',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    version: WORKSPACE_MIGRATION_VERSION,
    changed: migratedKeys.length > 0,
    migratedKeys,
    retiredKeys,
    skippedKeys,
    recoveryKeys,
    failures,
  };
}

/**
 * Reversibly rolls back a v116 workspace migration.
 *
 * Restores every prior backup to its original key. If the user saved newer workspace data
 * after migration (current value differs from migrated bytes), those newer bytes are archived
 * under `workspaceMigrationPostSaveKey(targetKey)` instead of being dropped.
 */
export function rollbackWorkspaceMigration(
  storage: ViewModeStorage,
): WorkspaceMigrationRollbackReport {
  const manifest = loadMigrationManifest(storage);
  if (manifest === undefined || manifest.entries.length === 0) {
    return {
      rolledBack: false,
      restoredKeys: [],
      preservedPostMigrationKeys: [],
      failures: [],
    };
  }

  const restoredKeys: string[] = [];
  const preservedPostMigrationKeys: string[] = [];
  const failures: WorkspaceMigrationFailure[] = [];

  for (const entry of manifest.entries) {
    const backupRaw = storage.getItem(entry.backupKey);
    if (backupRaw === null) {
      failures.push({
        key: entry.sourceKey,
        form: entry.form,
        reason: `Backup key ${entry.backupKey} is missing.`,
      });
      continue;
    }

    try {
      const currentTargetRaw = storage.getItem(entry.targetKey);
      const userModifiedPostMigration =
        currentTargetRaw !== null && currentTargetRaw !== entry.migratedRaw;

      if (userModifiedPostMigration) {
        const postSaveKey = workspaceMigrationPostSaveKey(entry.targetKey);
        writeAndVerify(storage, postSaveKey, currentTargetRaw);
        preservedPostMigrationKeys.push(entry.targetKey);
      }

      if (entry.retiredSourceKey) {
        // Restore legacy source key; keep target key if user saved newer post-migration data,
        // otherwise clear the migration-created target key.
        writeAndVerify(storage, entry.sourceKey, backupRaw);
        if (!userModifiedPostMigration) {
          writeAndVerify(storage, entry.targetKey, null);
        }
      } else {
        writeAndVerify(storage, entry.targetKey, backupRaw);
      }

      restoredKeys.push(entry.sourceKey);
    } catch (error) {
      failures.push({
        key: entry.sourceKey,
        form: entry.form,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (failures.length === 0) {
    writeAndVerify(storage, WORKSPACE_MIGRATION_STATE_KEY, null);
  }

  return {
    rolledBack: restoredKeys.length > 0,
    restoredKeys,
    preservedPostMigrationKeys,
    failures,
  };
}

/** Reads any post-migration user save preserved during a rollback. */
export function readPreservedPostMigrationWorkspace(
  storage: ViewModeStorage,
  targetKey: string,
): string | null {
  return storage.getItem(workspaceMigrationPostSaveKey(targetKey));
}

if ((import.meta.env.DEV || import.meta.env.MODE === 'test') && typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__joyShellExportQualification = {
    async runFullMatrix() {
      const mod = await import('./workbench/c127-shell-export-qualification.js');
      return mod.runShellExportQualificationMatrix();
    },
  };
}
