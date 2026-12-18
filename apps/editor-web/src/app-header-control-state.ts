export type DailyHeaderControlId =
  'undo' | 'redo' | 'command-palette' | 'workspace' | 'joy-code' | 'export' | 'settings';

export const DAILY_HEADER_CONTROL_ORDER: readonly DailyHeaderControlId[] = [
  'undo',
  'redo',
  'command-palette',
  'workspace',
  'joy-code',
  'export',
  'settings',
];

export interface HeaderProcessSnapshot {
  readonly activeExportCount: number;
  readonly activeExportPercent?: number;
  readonly activeBackgroundJobs?: number;
  readonly recentCompletedCount?: number;
  readonly recentFailedCount?: number;
}

export interface TruthfulHeaderProcessStatus {
  readonly activeCount: number;
  readonly failedCount: number;
  readonly percent?: number;
  /** Strictly false when idle so zero decorative idle badges appear. */
  readonly showBadge: boolean;
  readonly severity: 'idle' | 'active' | 'error';
  readonly badgeText: string;
  readonly accessibleLabel: string;
}

/**
 * Derives truthful process status from live export/background job counts.
 * When nothing is running and no recent failures exist, `showBadge` is strictly false.
 */
export function deriveHeaderProcessStatus(
  snapshot: HeaderProcessSnapshot,
): TruthfulHeaderProcessStatus {
  const activeExports = Math.max(0, Math.floor(snapshot.activeExportCount));
  const activeBg = Math.max(0, Math.floor(snapshot.activeBackgroundJobs ?? 0));
  const activeCount = activeExports + activeBg;
  const failedCount = Math.max(0, Math.floor(snapshot.recentFailedCount ?? 0));
  const clampedPercent =
    snapshot.activeExportPercent !== undefined && Number.isFinite(snapshot.activeExportPercent)
      ? Math.max(0, Math.min(100, Math.round(snapshot.activeExportPercent)))
      : undefined;

  if (activeCount > 0) {
    const label =
      activeExports > 0 && clampedPercent !== undefined
        ? `Exporting ${clampedPercent}%`
        : `${activeCount} active ${activeCount === 1 ? 'process' : 'processes'}`;
    return {
      activeCount,
      failedCount,
      ...(clampedPercent === undefined ? {} : { percent: clampedPercent }),
      showBadge: true,
      severity: 'active',
      badgeText:
        clampedPercent !== undefined && activeExports > 0
          ? `${clampedPercent}%`
          : String(activeCount),
      accessibleLabel: label,
    };
  }

  if (failedCount > 0) {
    return {
      activeCount: 0,
      failedCount,
      showBadge: true,
      severity: 'error',
      badgeText: '!',
      accessibleLabel: `${failedCount} recent process ${failedCount === 1 ? 'failure' : 'failures'}`,
    };
  }

  return {
    activeCount: 0,
    failedCount: 0,
    showBadge: false,
    severity: 'idle',
    badgeText: '',
    accessibleLabel: 'No active processes',
  };
}

export interface DailyHeaderControlSpec {
  readonly id: DailyHeaderControlId;
  readonly label: string;
  readonly shortcut?: string;
  readonly tooltip: string;
  readonly canRun: boolean;
  readonly active: boolean;
  readonly popupId?: string;
}

export interface DailyHeaderControlState {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly joyCodeOpen: boolean;
  readonly workspaceMenuOpen?: boolean;
  readonly exportDialogOpen?: boolean;
  readonly settingsDialogOpen?: boolean;
  readonly processSnapshot: HeaderProcessSnapshot;
}

export function buildDailyHeaderControls(
  state: DailyHeaderControlState,
): readonly DailyHeaderControlSpec[] {
  const process = deriveHeaderProcessStatus(state.processSnapshot);
  return [
    {
      id: 'undo',
      label: 'Undo',
      shortcut: 'Ctrl+Z',
      tooltip: 'Undo (Ctrl+Z)',
      canRun: state.canUndo,
      active: false,
    },
    {
      id: 'redo',
      label: 'Redo',
      shortcut: 'Ctrl+Shift+Z',
      tooltip: 'Redo (Ctrl+Shift+Z)',
      canRun: state.canRedo,
      active: false,
    },
    {
      id: 'command-palette',
      label: 'Command Palette',
      shortcut: 'Ctrl+K',
      tooltip: 'Command Palette (Ctrl+K)',
      canRun: true,
      active: false,
    },
    {
      id: 'workspace',
      label: 'Workspace',
      tooltip: 'Workspace presets and layout',
      canRun: true,
      active: state.workspaceMenuOpen === true,
      popupId: 'workspace-switcher',
    },
    {
      id: 'joy-code',
      label: 'Joy Code',
      tooltip: state.joyCodeOpen ? 'Hide Joy Code' : 'Show Joy Code',
      canRun: true,
      active: state.joyCodeOpen,
    },
    {
      id: 'export',
      label: process.showBadge ? `Export (${process.accessibleLabel})` : 'Export',
      shortcut: 'Ctrl+E',
      tooltip: process.showBadge
        ? `Export — ${process.accessibleLabel} (Ctrl+E)`
        : 'Export (Ctrl+E)',
      canRun: true,
      active: state.exportDialogOpen === true || process.severity === 'active',
    },
    {
      id: 'settings',
      label: 'Settings',
      shortcut: 'Ctrl+,',
      tooltip: 'Settings (Ctrl+,)',
      canRun: true,
      active: state.settingsDialogOpen === true,
    },
  ];
}
